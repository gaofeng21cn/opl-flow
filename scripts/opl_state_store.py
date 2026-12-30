"""ACID SQLite (WAL mode) state stores with automatic legacy JSON migration.

Zero Fleet imports. Backs OPL Flow event inbox, Fleet lease store, and Fleet
attempt store with busy_timeout, WAL journaling, 0600 file permissions,
tenacity lock-contention retries, and lossless legacy JSON migration.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import gzip
import hashlib
import json
import os
import re
import sqlite3
import threading
from pathlib import Path
from typing import Any, Callable, Iterator

try:
    from . import opl_runtime as runtime
except ImportError:  # Direct script execution.
    import opl_runtime as runtime


BUSY_TIMEOUT_MS = 5_000
_THREAD_LOCAL = threading.local()


def _check_mode_0600(path: Path, *, error_cls: type[Exception], label: str) -> None:
    if os.name == "nt":
        return
    if path.stat().st_mode & 0o077:
        runtime.chmod_best_effort(path, 0o600)


def _enforce_sqlite_perms(db_path: Path) -> None:
    runtime.chmod_best_effort(db_path, 0o600)
    for suffix in ("-wal", "-shm"):
        sidecar = Path(f"{db_path}{suffix}")
        if sidecar.exists():
            runtime.chmod_best_effort(sidecar, 0o600)


def _open_sqlite(db_path: Path, *, private_dir: bool = False) -> sqlite3.Connection:
    if private_dir:
        runtime.ensure_private_dir(db_path.parent)
    else:
        db_path.parent.mkdir(parents=True, exist_ok=True)
    # Pre-create with 0600 permissions before sqlite3 opens the file so there is
    # never a window where the database file is world- or group-readable.
    if not db_path.exists():
        fd = os.open(db_path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
        runtime.chmod_best_effort(db_path, 0o600)
    conn = sqlite3.connect(
        str(db_path),
        timeout=BUSY_TIMEOUT_MS / 1000.0,
        isolation_level=None,
    )
    conn.row_factory = sqlite3.Row
    conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA foreign_keys = ON")
    _enforce_sqlite_perms(db_path)
    return conn


def _acquire_thread_local_sqlite(
    db_path: Path,
    *,
    private_dir: bool = False,
) -> tuple[sqlite3.Connection, set[object]]:
    resolved = str(db_path.expanduser().resolve())
    pid = os.getpid()
    pool: dict[tuple[str, int], tuple[sqlite3.Connection, tuple[int, int], set[object]]] | None = getattr(
        _THREAD_LOCAL, "conns", None
    )
    if pool is None:
        pool = {}
        _THREAD_LOCAL.conns = pool

    key = (resolved, pid)
    cached = pool.get(key)
    if cached is not None:
        conn, cached_ident, schemas = cached
        try:
            st = os.stat(db_path)
            if (st.st_dev, st.st_ino) == cached_ident and not conn.in_transaction:
                return conn, schemas
        except OSError:
            pass
        pool.pop(key, None)
        with contextlib.suppress(Exception):
            conn.close()

    if len(pool) >= 32:
        oldest_key = next(iter(pool))
        old_conn, _, _ = pool.pop(oldest_key)
        with contextlib.suppress(Exception):
            old_conn.close()

    conn = _open_sqlite(db_path, private_dir=private_dir)
    st = os.stat(db_path)
    schemas = set()
    pool[key] = (conn, (st.st_dev, st.st_ino), schemas)
    return conn, schemas


def close_thread_local_connections() -> None:
    pool: dict[tuple[str, int], tuple[sqlite3.Connection, tuple[int, int], set[object]]] | None = getattr(
        _THREAD_LOCAL, "conns", None
    )
    if not pool:
        return
    for conn, _, _ in list(pool.values()):
        with contextlib.suppress(Exception):
            conn.close()
    pool.clear()


@contextlib.contextmanager
def sqlite_transaction(
    db_path: Path,
    *,
    write: bool = False,
    private_dir: bool = False,
    init_schema: Callable[[sqlite3.Connection], None] | None = None,
) -> Iterator[sqlite3.Connection]:
    """Reuse a thread-local WAL SQLite connection and wrap work in an explicit transaction."""
    conn, initialized_schemas = _acquire_thread_local_sqlite(db_path, private_dir=private_dir)
    schema_token = getattr(init_schema, "__qualname__", init_schema)
    if init_schema is not None and schema_token not in initialized_schemas:
        init_schema(conn)
        initialized_schemas.add(schema_token)
    conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
    try:
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            with contextlib.suppress(sqlite3.Error):
                conn.execute("ROLLBACK")
        raise
    if write:
        _enforce_sqlite_perms(db_path)


def _archive_legacy_json(legacy_path: Path) -> None:
    migrated = legacy_path.with_name(f"{legacy_path.name}.migrated")
    try:
        os.replace(legacy_path, migrated)
        runtime.chmod_best_effort(migrated, 0o600)
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Event Inbox Store (inbox.sqlite3 <- legacy inbox.json)
# ---------------------------------------------------------------------------

INBOX_SCHEMA = "opl_workflow_event_inbox.v1"


def _init_inbox_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS inbox_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT NOT NULL UNIQUE,
            idempotency_key TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL,
            objective_id TEXT NOT NULL,
            parent_objective_id TEXT,
            record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_events_status ON events(status);
        CREATE INDEX IF NOT EXISTS idx_events_objective ON events(objective_id);
        """
    )


def inbox_db_paths(state_dir: Path) -> tuple[Path, Path, Path]:
    root = state_dir.expanduser().resolve()
    return root / "inbox.sqlite3", root / "inbox.lock", root / "inbox.json"


def inbox_exists(state_dir: Path) -> bool:
    db_path, _, legacy_path = inbox_db_paths(state_dir)
    return db_path.is_file() or legacy_path.is_file()


def _migrate_legacy_inbox_if_needed(
    state_dir: Path,
    *,
    error_cls: type[Exception],
) -> None:
    db_path, _, legacy_path = inbox_db_paths(state_dir)
    if db_path.is_file() or not legacy_path.is_file():
        return
    try:
        payload = json.loads(legacy_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise error_cls(f"event inbox is unreadable: {legacy_path}") from exc
    if (
        not isinstance(payload, dict)
        or payload.get("schema") != INBOX_SCHEMA
        or not isinstance(payload.get("events"), list)
    ):
        raise error_cls(f"event inbox schema is invalid: {legacy_path}")

    def _do_migrate() -> None:
        with sqlite_transaction(
            db_path,
            write=True,
            private_dir=True,
            init_schema=_init_inbox_schema,
        ) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO inbox_meta(key, value) VALUES('schema', ?)",
                (INBOX_SCHEMA,),
            )
            for item in payload["events"]:
                if not isinstance(item, dict) or not item.get("event_id") or not item.get("idempotency_key"):
                    raise error_cls(f"event inbox schema is invalid: {legacy_path}")
                conn.execute(
                    """
                    INSERT OR IGNORE INTO events(
                        event_id, idempotency_key, status, objective_id, parent_objective_id, record_json
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        str(item["event_id"]),
                        str(item["idempotency_key"]),
                        str(item.get("status") or "pending"),
                        str(item.get("objective_id") or ""),
                        item.get("parent_objective_id"),
                        json.dumps(item, ensure_ascii=False, sort_keys=True),
                    ),
                )

    runtime.run_with_retry(_do_migrate)
    _archive_legacy_json(legacy_path)


def read_inbox_store(
    state_dir: Path,
    *,
    error_cls: type[Exception],
) -> dict[str, Any]:
    db_path, _, legacy_path = inbox_db_paths(state_dir)
    if not db_path.is_file() and legacy_path.is_file():
        _migrate_legacy_inbox_if_needed(state_dir, error_cls=error_cls)
    if not db_path.is_file():
        return {"schema": INBOX_SCHEMA, "events": []}

    def _do_read() -> dict[str, Any]:
        try:
            with sqlite_transaction(db_path, write=False, private_dir=True, init_schema=_init_inbox_schema) as conn:
                meta = conn.execute("SELECT value FROM inbox_meta WHERE key = 'schema'").fetchone()
                if meta is not None and meta["value"] != INBOX_SCHEMA:
                    raise error_cls(f"event inbox schema is invalid: {db_path}")
                rows = conn.execute("SELECT record_json FROM events ORDER BY seq ASC").fetchall()
                events = [json.loads(row["record_json"]) for row in rows]
                return {"schema": INBOX_SCHEMA, "events": events}
        except (sqlite3.DatabaseError, json.JSONDecodeError) as exc:
            if isinstance(exc, sqlite3.OperationalError) and "locked" in str(exc).lower():
                raise
            raise error_cls(f"event inbox is unreadable: {db_path}") from exc

    return runtime.run_with_retry(_do_read)


def write_inbox_store(
    state_dir: Path,
    payload: dict[str, Any],
    *,
    max_retained_terminal: int,
    error_cls: type[Exception],
) -> None:
    db_path, _, legacy_path = inbox_db_paths(state_dir)
    if not db_path.is_file() and legacy_path.is_file():
        _migrate_legacy_inbox_if_needed(state_dir, error_cls=error_cls)

    events = list(payload.get("events") or [])
    active = [e for e in events if e.get("status") not in {"acked", "dead_letter"}]
    terminal = [e for e in events if e.get("status") in {"acked", "dead_letter"}][-max_retained_terminal:]
    retained = [*active, *terminal]

    def _do_write() -> None:
        with sqlite_transaction(db_path, write=True, private_dir=True, init_schema=_init_inbox_schema) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO inbox_meta(key, value) VALUES('schema', ?)",
                (INBOX_SCHEMA,),
            )
            conn.execute("DELETE FROM events")
            for item in retained:
                conn.execute(
                    """
                    INSERT INTO events(
                        event_id, idempotency_key, status, objective_id, parent_objective_id, record_json
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        str(item["event_id"]),
                        str(item["idempotency_key"]),
                        str(item.get("status") or "pending"),
                        str(item.get("objective_id") or ""),
                        item.get("parent_objective_id"),
                        json.dumps(item, ensure_ascii=False, sort_keys=True),
                    ),
                )

    runtime.run_with_retry(_do_write)


# ---------------------------------------------------------------------------
# Fleet Lease Store (controller/leases.sqlite3 <- legacy controller/leases.json)
# ---------------------------------------------------------------------------

LEASE_SCHEMA_V3 = "codex_fleet_leases.v3"
LEASE_SCHEMA_V2 = "codex_fleet_leases.v2"
LEASE_SCHEMA_V1 = "codex_fleet_leases.v1"


def _project_primary_leases_from_records(
    records: list[dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    grouped: dict[str, list[dict[str, Any]]] = {}
    for rec in records:
        if not isinstance(rec, dict):
            continue
        nid = str(rec.get("node_id") or "")
        if nid:
            grouped.setdefault(nid, []).append(rec)
    projected: dict[str, dict[str, Any]] = {}
    for nid, node_recs in sorted(grouped.items()):
        projected[nid] = min(
            node_recs,
            key=lambda item: (
                0 if item.get("exclusive_node", True) else 1,
                -int(item.get("priority") or 0),
                int(item.get("generation") or 0),
                str(item.get("lease_id") or ""),
            ),
        )
    return projected


def _init_lease_schema(conn: sqlite3.Connection) -> None:
    cols = conn.execute("PRAGMA table_info(leases)").fetchall()
    legacy_node_pk = any(
        str(col["name"]) == "node_id" and int(col["pk"]) == 1 for col in cols
    )
    if legacy_node_pk:
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute(
                """
                CREATE TABLE leases_v3 (
                    lease_id TEXT PRIMARY KEY,
                    node_id TEXT NOT NULL,
                    generation INTEGER NOT NULL,
                    slots INTEGER NOT NULL DEFAULT 1,
                    exclusive_node INTEGER NOT NULL DEFAULT 1,
                    exclusive_tags_json TEXT NOT NULL DEFAULT '[]',
                    record_json TEXT NOT NULL
                )
                """
            )
            old_rows = conn.execute(
                "SELECT node_id, lease_id, generation, record_json FROM leases"
            ).fetchall()
            for row in old_rows:
                rec = json.loads(row["record_json"])
                if isinstance(rec, dict):
                    rec.setdefault("slots", 1)
                    rec.setdefault("exclusive_node", True)
                    rec.setdefault("exclusive_tags", [])
                slots_val = int(rec.get("slots", 1)) if isinstance(rec, dict) else 1
                excl_val = 1 if (not isinstance(rec, dict) or rec.get("exclusive_node", True)) else 0
                raw_tags = list(rec.get("exclusive_tags") or []) if isinstance(rec, dict) else []
                tags_json = json.dumps(sorted({str(t) for t in raw_tags}), ensure_ascii=True)
                conn.execute(
                    """
                    INSERT INTO leases_v3(
                        lease_id, node_id, generation, slots, exclusive_node, exclusive_tags_json, record_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        str(row["lease_id"]),
                        str(row["node_id"]),
                        int(row["generation"]),
                        slots_val,
                        excl_val,
                        tags_json,
                        json.dumps(rec, ensure_ascii=True, sort_keys=True),
                    ),
                )
            conn.execute("DROP TABLE leases")
            conn.execute("ALTER TABLE leases_v3 RENAME TO leases")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_leases_node_gen ON leases(node_id, generation ASC)"
            )
            meta_tables = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='lease_meta'"
            ).fetchone()
            if meta_tables is not None:
                conn.execute(
                    "UPDATE lease_meta SET schema_version = ? WHERE id = 1 AND schema_version = ?",
                    (LEASE_SCHEMA_V3, LEASE_SCHEMA_V2),
                )
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                with contextlib.suppress(sqlite3.Error):
                    conn.execute("ROLLBACK")
            raise

    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS lease_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            schema_version TEXT NOT NULL,
            generation INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS leases (
            lease_id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            slots INTEGER NOT NULL DEFAULT 1,
            exclusive_node INTEGER NOT NULL DEFAULT 1,
            exclusive_tags_json TEXT NOT NULL DEFAULT '[]',
            record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_leases_node_gen ON leases(node_id, generation ASC);
        CREATE TABLE IF NOT EXISTS lease_audit (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            record_json TEXT NOT NULL
        );
        """
    )


def lease_db_paths(state_root: Path) -> tuple[Path, Path, Path]:
    return (
        state_root / "controller/leases.sqlite3",
        state_root / "controller/leases.lock",
        state_root / "controller/leases.json",
    )


def _extract_lease_records_for_persist(validated: dict[str, Any]) -> list[dict[str, Any]]:
    raw_records = validated.get("lease_records")
    if isinstance(raw_records, dict):
        records = [rec for rec in raw_records.values() if isinstance(rec, dict)]
    else:
        records = [rec for rec in (validated.get("leases") or {}).values() if isinstance(rec, dict)]
    records.sort(
        key=lambda item: (
            str(item.get("node_id") or ""),
            int(item.get("generation") or 0),
            str(item.get("lease_id") or ""),
        )
    )
    return records


def _persist_lease_payload(db_path: Path, validated: dict[str, Any]) -> None:
    records = _extract_lease_records_for_persist(validated)
    schema_ver = str(validated.get("schema") or LEASE_SCHEMA_V3)
    if schema_ver == LEASE_SCHEMA_V2:
        schema_ver = LEASE_SCHEMA_V3

    def _do_write() -> None:
        with sqlite_transaction(db_path, write=True, init_schema=_init_lease_schema) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO lease_meta(id, schema_version, generation) VALUES(1, ?, ?)",
                (schema_ver, int(validated["generation"])),
            )
            conn.execute("DELETE FROM leases")
            for lease in records:
                slots_val = int(lease.get("slots", 1))
                excl_val = 1 if lease.get("exclusive_node", True) else 0
                tags_json = json.dumps(
                    sorted({str(t) for t in (lease.get("exclusive_tags") or [])}),
                    ensure_ascii=True,
                )
                conn.execute(
                    """
                    INSERT INTO leases(
                        lease_id, node_id, generation, slots, exclusive_node, exclusive_tags_json, record_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        str(lease["lease_id"]),
                        str(lease["node_id"]),
                        int(lease["generation"]),
                        slots_val,
                        excl_val,
                        tags_json,
                        json.dumps(lease, ensure_ascii=True, sort_keys=True),
                    ),
                )
            conn.execute("DELETE FROM lease_audit")
            for event in validated["audit"][-200:]:
                conn.execute(
                    "INSERT INTO lease_audit(record_json) VALUES (?)",
                    (json.dumps(event, ensure_ascii=True, sort_keys=True),),
                )

    runtime.run_with_retry(_do_write)


def _migrate_legacy_leases_if_needed(
    state_root: Path,
    *,
    validator: Callable[[dict[str, Any]], dict[str, Any]],
    error_cls: type[Exception],
) -> dict[str, Any] | None:
    db_path, _, legacy_path = lease_db_paths(state_root)
    if db_path.is_file() or not legacy_path.is_file():
        return None
    _check_mode_0600(legacy_path, error_cls=error_cls, label="lease store")
    payload = runtime.read_json_object(legacy_path, error_cls=error_cls, label="lease store")
    if payload.get("schema") == LEASE_SCHEMA_V1:
        if payload.get("leases"):
            raise error_cls("active lease v1 state requires explicit release before upgrade")
        payload["schema"] = LEASE_SCHEMA_V3
    elif payload.get("schema") == LEASE_SCHEMA_V2:
        payload["schema"] = LEASE_SCHEMA_V3
    validated = validator(payload)
    validated["schema"] = LEASE_SCHEMA_V3
    _persist_lease_payload(db_path, validated)
    _archive_legacy_json(legacy_path)
    return validated


def read_lease_sqlite_store(
    state_root: Path,
    *,
    empty_factory: Callable[[], dict[str, Any]],
    validator: Callable[[dict[str, Any]], dict[str, Any]],
    error_cls: type[Exception],
) -> dict[str, Any]:
    db_path, _, legacy_path = lease_db_paths(state_root)
    if not db_path.is_file():
        if legacy_path.is_file():
            migrated = _migrate_legacy_leases_if_needed(
                state_root, validator=validator, error_cls=error_cls
            )
            assert migrated is not None
            return migrated
        return empty_factory()

    _check_mode_0600(db_path, error_cls=error_cls, label="lease store")

    def _do_read() -> dict[str, Any]:
        try:
            with sqlite_transaction(db_path, write=False, init_schema=_init_lease_schema) as conn:
                meta = conn.execute(
                    "SELECT schema_version, generation FROM lease_meta WHERE id = 1"
                ).fetchone()
                if meta is None:
                    return empty_factory()
                lease_records: dict[str, Any] = {}
                for row in conn.execute(
                    "SELECT lease_id, node_id, record_json FROM leases ORDER BY node_id ASC, generation ASC, lease_id ASC"
                ):
                    rec = json.loads(row["record_json"])
                    if isinstance(rec, dict):
                        rec.setdefault("slots", 1)
                        rec.setdefault("exclusive_node", True)
                        rec.setdefault("exclusive_tags", [])
                    lease_records[str(row["lease_id"])] = rec
                leases = _project_primary_leases_from_records(list(lease_records.values()))
                audit = [
                    json.loads(row["record_json"])
                    for row in conn.execute("SELECT record_json FROM lease_audit ORDER BY seq ASC")
                ]
                raw_schema = str(meta["schema_version"])
                effective_schema = LEASE_SCHEMA_V3 if raw_schema == LEASE_SCHEMA_V2 else raw_schema
                return {
                    "schema": effective_schema,
                    "generation": int(meta["generation"]),
                    "leases": leases,
                    "lease_records": lease_records,
                    "audit": audit,
                }
        except (sqlite3.DatabaseError, json.JSONDecodeError) as exc:
            if isinstance(exc, sqlite3.OperationalError) and "locked" in str(exc).lower():
                raise
            raise error_cls(f"lease store is unreadable: {db_path}") from exc

    payload = runtime.run_with_retry(_do_read)
    return validator(payload)


def write_lease_sqlite_store(
    state_root: Path,
    payload: dict[str, Any],
    *,
    validator: Callable[[dict[str, Any]], dict[str, Any]],
    error_cls: type[Exception],
) -> None:
    db_path, _, legacy_path = lease_db_paths(state_root)
    validated = validator(payload)
    _persist_lease_payload(db_path, validated)
    if legacy_path.is_file():
        _archive_legacy_json(legacy_path)


# ---------------------------------------------------------------------------
# Fleet Attempt Store (controller/attempts.sqlite3 <- legacy controller/attempts.json)
# ---------------------------------------------------------------------------

ATTEMPTS_SCHEMA = "opl_fleet_attempts.v1"


def _init_attempts_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS attempts_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS attempts (
            attempt_id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            objective_id TEXT NOT NULL,
            group_id TEXT,
            state TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_attempts_state ON attempts(state);
        CREATE INDEX IF NOT EXISTS idx_attempts_node ON attempts(node_id);
        """
    )


def attempt_db_paths(state_root: Path) -> tuple[Path, Path, Path]:
    return (
        state_root / "controller/attempts.sqlite3",
        state_root / "controller/attempts.lock",
        state_root / "controller/attempts.json",
    )


def _persist_attempts(db_path: Path, attempts: dict[str, Any]) -> None:
    def _do_write() -> None:
        with sqlite_transaction(db_path, write=True, private_dir=True, init_schema=_init_attempts_schema) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO attempts_meta(key, value) VALUES('schema', ?)",
                (ATTEMPTS_SCHEMA,),
            )
            conn.execute("DELETE FROM attempts")
            for attempt_id, record in sorted(attempts.items()):
                conn.execute(
                    """
                    INSERT INTO attempts(
                        attempt_id, node_id, objective_id, group_id, state, updated_at, record_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        str(attempt_id),
                        str(record.get("node_id") or ""),
                        str(record.get("objective_id") or ""),
                        record.get("group_id"),
                        str(record.get("state") or ""),
                        str(record.get("updated_at") or ""),
                        json.dumps(record, ensure_ascii=True, sort_keys=True),
                    ),
                )

    runtime.run_with_retry(_do_write)


def _migrate_legacy_attempts_if_needed(
    state_root: Path,
    *,
    error_cls: type[Exception],
) -> dict[str, Any] | None:
    db_path, _, legacy_path = attempt_db_paths(state_root)
    if db_path.is_file() or not legacy_path.is_file():
        return None
    payload = runtime.read_json_object(legacy_path, error_cls=error_cls, label="attempt store")
    if (
        not isinstance(payload, dict)
        or payload.get("schema") != ATTEMPTS_SCHEMA
        or not isinstance(payload.get("attempts"), dict)
    ):
        raise error_cls(f"attempt store schema is invalid: {legacy_path}")
    _persist_attempts(db_path, payload["attempts"])
    _archive_legacy_json(legacy_path)
    return {"schema": ATTEMPTS_SCHEMA, "attempts": dict(payload["attempts"])}


def read_attempt_sqlite_store(
    state_root: Path,
    *,
    error_cls: type[Exception],
) -> dict[str, Any]:
    db_path, _, legacy_path = attempt_db_paths(state_root)
    if not db_path.is_file():
        if legacy_path.is_file():
            migrated = _migrate_legacy_attempts_if_needed(state_root, error_cls=error_cls)
            assert migrated is not None
            return migrated
        return {"schema": ATTEMPTS_SCHEMA, "attempts": {}}

    def _do_read() -> dict[str, Any]:
        try:
            with sqlite_transaction(db_path, write=False, private_dir=True, init_schema=_init_attempts_schema) as conn:
                meta = conn.execute("SELECT value FROM attempts_meta WHERE key = 'schema'").fetchone()
                if meta is not None and meta["value"] != ATTEMPTS_SCHEMA:
                    raise error_cls(f"attempt store schema is invalid: {db_path}")
                attempts = {
                    row["attempt_id"]: json.loads(row["record_json"])
                    for row in conn.execute("SELECT attempt_id, record_json FROM attempts ORDER BY attempt_id ASC")
                }
                return {"schema": ATTEMPTS_SCHEMA, "attempts": attempts}
        except (sqlite3.DatabaseError, json.JSONDecodeError) as exc:
            if isinstance(exc, sqlite3.OperationalError) and "locked" in str(exc).lower():
                raise
            raise error_cls(f"attempt store is unreadable: {db_path}") from exc

    return runtime.run_with_retry(_do_read)


def write_attempt_sqlite_store(
    state_root: Path,
    payload: dict[str, Any],
    *,
    active_states: frozenset[str],
    max_retained_terminal: int,
    error_cls: type[Exception],
) -> None:
    db_path, _, legacy_path = attempt_db_paths(state_root)
    if not db_path.is_file() and legacy_path.is_file():
        _migrate_legacy_attempts_if_needed(state_root, error_cls=error_cls)

    attempts = dict(payload.get("attempts") or {})
    active = {k: v for k, v in attempts.items() if v.get("state") in active_states}
    terminal = [
        (k, v) for k, v in attempts.items() if v.get("state") not in active_states
    ]
    terminal.sort(key=lambda item: str(item[1].get("updated_at") or ""))
    merged = {**dict(terminal[-max_retained_terminal:]), **active}
    _persist_attempts(db_path, merged)
    if legacy_path.is_file():
        _archive_legacy_json(legacy_path)


# ---------------------------------------------------------------------------
# Worktree Custody Ledger Store (*.sqlite3 + JSON projection compatibility)
# ---------------------------------------------------------------------------

WORKTREE_LEDGER_SCHEMA = "opl_flow_worktree_ownership_ledger.v2"


def _init_worktree_ledger_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS worktree_ledger_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS worktree_entries (
            worktree TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            objective_ref TEXT NOT NULL,
            custody_thread_id TEXT NOT NULL,
            record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_worktree_entries_status ON worktree_entries(status);
        """
    )


def worktree_ledger_paths(ledger_path: Path) -> tuple[Path, Path]:
    """Return (sqlite_db_path, json_projection_path) for any ledger path argument."""
    resolved = ledger_path.expanduser().resolve()
    if resolved.suffix == ".sqlite3":
        return resolved, resolved.with_suffix(".json")
    return resolved.with_suffix(".sqlite3"), resolved


def _active_worktree_txns() -> dict[Path, sqlite3.Connection]:
    txns = getattr(_THREAD_LOCAL, "worktree_txns", None)
    if txns is None:
        txns = {}
        _THREAD_LOCAL.worktree_txns = txns
    return txns


@contextlib.contextmanager
def worktree_ledger_transaction(ledger_path: Path) -> Iterator[None]:
    """Serialize worktree custody mutations via SQLite WAL BEGIN IMMEDIATE."""
    db_path, _ = worktree_ledger_paths(ledger_path)
    txns = _active_worktree_txns()
    if db_path in txns:
        yield
        return

    conn = _open_sqlite(db_path, private_dir=False)
    try:
        _init_worktree_ledger_schema(conn)

        def _begin() -> None:
            conn.execute("BEGIN IMMEDIATE")

        runtime.run_with_retry(_begin)
        txns[db_path] = conn
        try:
            yield
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            txns.pop(db_path, None)
        _enforce_sqlite_perms(db_path)
    finally:
        conn.close()


def _read_worktree_rows(conn: sqlite3.Connection) -> tuple[dict[str, str], list[dict[str, Any]]]:
    meta = {
        str(row["key"]): str(row["value"])
        for row in conn.execute("SELECT key, value FROM worktree_ledger_meta")
    }
    entries = [
        json.loads(row["record_json"])
        for row in conn.execute("SELECT record_json FROM worktree_entries ORDER BY worktree ASC")
    ]
    return meta, entries


def read_worktree_ledger_sqlite(
    ledger_path: Path,
    *,
    error_cls: type[Exception],
) -> tuple[dict[str, Any] | None, str | None]:
    """Read normalized worktree custody ledger from SQLite without mutating disk.

    Returns (payload_or_None, projected_json_sha256_or_None).
    """
    db_path, _ = worktree_ledger_paths(ledger_path)
    txns = _active_worktree_txns()
    active_conn = txns.get(db_path)

    def _assemble(meta: dict[str, str], entries: list[dict[str, Any]]) -> tuple[dict[str, Any] | None, str | None]:
        if not meta:
            return None, None
        payload = {
            "schema": meta.get("schema", WORKTREE_LEDGER_SCHEMA),
            "authority": meta.get("authority", "worktree_custody"),
            "machine": meta.get("machine", ""),
            "recorded_at": meta.get("recorded_at", ""),
            "entries": entries,
        }
        return payload, meta.get("projected_json_sha256")

    if active_conn is not None:
        try:
            meta, entries = _read_worktree_rows(active_conn)
            return _assemble(meta, entries)
        except (sqlite3.DatabaseError, json.JSONDecodeError) as exc:
            raise error_cls(f"worktree custody store is unreadable: {db_path}") from exc

    if not db_path.is_file():
        return None, None

    def _do_read() -> tuple[dict[str, Any] | None, str | None]:
        try:
            conn = sqlite3.connect(
                f"file:{db_path}?mode=ro",
                uri=True,
                timeout=BUSY_TIMEOUT_MS / 1000.0,
                isolation_level=None,
            )
            conn.row_factory = sqlite3.Row
            try:
                conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
                tables = {
                    str(row[0])
                    for row in conn.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    )
                }
                if "worktree_ledger_meta" not in tables or "worktree_entries" not in tables:
                    return None, None
                meta, entries = _read_worktree_rows(conn)
                return _assemble(meta, entries)
            finally:
                conn.close()
        except (sqlite3.DatabaseError, json.JSONDecodeError) as exc:
            if isinstance(exc, sqlite3.OperationalError) and "locked" in str(exc).lower():
                raise
            raise error_cls(f"worktree custody store is unreadable: {db_path}") from exc

    return runtime.run_with_retry(_do_read)


def write_worktree_ledger_sqlite(
    ledger_path: Path,
    payload: dict[str, Any],
    *,
    projected_json_sha256: str | None = None,
) -> Path:
    """Persist normalized worktree custody ledger into ACID SQLite WAL."""
    db_path, _ = worktree_ledger_paths(ledger_path)
    txns = _active_worktree_txns()
    active_conn = txns.get(db_path)

    def _write_on(conn: sqlite3.Connection) -> None:
        meta_rows = [
            ("schema", str(payload.get("schema") or WORKTREE_LEDGER_SCHEMA)),
            ("authority", str(payload.get("authority") or "worktree_custody")),
            ("machine", str(payload.get("machine") or "")),
            ("recorded_at", str(payload.get("recorded_at") or "")),
        ]
        if projected_json_sha256:
            meta_rows.append(("projected_json_sha256", projected_json_sha256))
        conn.executemany(
            "INSERT OR REPLACE INTO worktree_ledger_meta(key, value) VALUES (?, ?)",
            meta_rows,
        )
        conn.execute("DELETE FROM worktree_entries")
        for entry in payload.get("entries", []):
            conn.execute(
                """
                INSERT INTO worktree_entries(
                    worktree, status, objective_ref, custody_thread_id, record_json
                ) VALUES (?, ?, ?, ?, ?)
                """,
                (
                    str(entry["worktree"]),
                    str(entry["status"]),
                    str(entry["objective_ref"]),
                    str(entry["custody_thread_id"]),
                    json.dumps(entry, ensure_ascii=True, sort_keys=True),
                ),
            )

    if active_conn is not None:
        _write_on(active_conn)
        return db_path

    def _do_write() -> None:
        with sqlite_transaction(
            db_path, write=True, private_dir=False, init_schema=_init_worktree_ledger_schema
        ) as conn:
            _write_on(conn)

    runtime.run_with_retry(_do_write)
    return db_path


def sha256_file_if_exists(path: Path) -> str | None:
    if not path.is_file():
        return None
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


# ---------------------------------------------------------------------------
# Fleet Run History Store (controller/run_history.sqlite3 + cold JSONL archive)
# ---------------------------------------------------------------------------

RUN_HISTORY_SCHEMA = "opl_fleet_run_history.v2"
LEGACY_RUN_HISTORY_SCHEMAS = frozenset({"opl_fleet_run_history.v1"})
DEFAULT_RUN_HISTORY_MAX_RETAINED = 10_000
MAX_RUN_HISTORY_RETENTION_CAP = 100_000

_RUN_HISTORY_EXTRA_COLUMNS: tuple[tuple[str, str], ...] = (
    ("task_category", "TEXT"),
    ("origin_carrier", "TEXT"),
    ("route_channel", "TEXT"),
    ("duration_ms", "INTEGER NOT NULL DEFAULT 0"),
    ("woken", "INTEGER NOT NULL DEFAULT 0"),
    ("blocked_reason", "TEXT"),
)


def _init_run_history_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS run_history_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS run_history (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL UNIQUE,
            started_at TEXT NOT NULL,
            finished_at TEXT NOT NULL,
            executed_on TEXT,
            status TEXT NOT NULL,
            fallback INTEGER NOT NULL DEFAULT 0,
            task_category TEXT,
            origin_carrier TEXT,
            route_channel TEXT,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            woken INTEGER NOT NULL DEFAULT 0,
            blocked_reason TEXT,
            record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_run_history_started ON run_history(started_at DESC);
        """
    )
    existing_cols = {
        str(row[1])
        for row in conn.execute("PRAGMA table_info(run_history)").fetchall()
    }
    for col_name, col_type in _RUN_HISTORY_EXTRA_COLUMNS:
        if col_name not in existing_cols:
            conn.execute(f"ALTER TABLE run_history ADD COLUMN {col_name} {col_type}")
    conn.executescript(
        """
        CREATE INDEX IF NOT EXISTS idx_run_history_node ON run_history(executed_on);
        CREATE INDEX IF NOT EXISTS idx_run_history_category ON run_history(task_category);
        CREATE INDEX IF NOT EXISTS idx_run_history_status ON run_history(status);
        """
    )


def run_history_db_paths(state_root: Path) -> tuple[Path, Path]:
    return (
        state_root / "controller/run_history.sqlite3",
        state_root / "controller/run_history.lock",
    )


DEFAULT_ARCHIVE_RETENTION_MONTHS = 3
_ARCHIVE_BUCKET_RE = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])$")


def run_history_archive_dir(state_root: Path) -> Path:
    return state_root / "controller/run_history_archive"


def _archive_month_bucket(started_at: str) -> str:
    candidate = str(started_at or "").strip()
    if len(candidate) >= 7 and _ARCHIVE_BUCKET_RE.fullmatch(candidate[:7]):
        return candidate[:7]
    return "unknown"


def _resolve_archive_retention_months(explicit: int | None = None) -> int:
    if explicit is not None:
        return max(1, int(explicit))
    raw = os.environ.get("OPL_FLEET_ARCHIVE_RETENTION_MONTHS", "").strip()
    if raw:
        try:
            return max(1, int(raw))
        except ValueError:
            pass
    return DEFAULT_ARCHIVE_RETENTION_MONTHS


def compress_and_prune_run_history_archives(
    state_root: Path,
    *,
    now: dt.datetime | None = None,
    retention_months: int | None = None,
) -> dict[str, Any]:
    """Gzip non-current-month `YYYY-MM.jsonl` archives to `.jsonl.gz` and prune expired months."""
    observed = (now or dt.datetime.now(dt.timezone.utc)).astimezone(dt.timezone.utc)
    eff_retention = _resolve_archive_retention_months(retention_months)
    current_bucket = f"{observed.year:04d}-{observed.month:02d}"
    cur_idx = observed.year * 12 + (observed.month - 1)
    cutoff_idx = cur_idx - eff_retention
    archive_dir = run_history_archive_dir(state_root)
    if not archive_dir.is_dir():
        return {
            "current_month": current_bucket,
            "retention_months": eff_retention,
            "compressed": [],
            "pruned": [],
        }

    compressed: list[str] = []
    pruned: list[str] = []

    # 1. Prune expired monthly archives (.jsonl and .jsonl.gz) older than retention window.
    for fp in sorted(archive_dir.iterdir()):
        if not fp.is_file() or fp.is_symlink():
            continue
        name = fp.name
        if name.endswith(".jsonl.gz"):
            bucket = name[:-9]
        elif name.endswith(".jsonl"):
            bucket = name[:-6]
        else:
            continue
        m = _ARCHIVE_BUCKET_RE.fullmatch(bucket)
        if not m:
            continue
        b_idx = int(m.group(1)) * 12 + (int(m.group(2)) - 1)
        if b_idx < cutoff_idx:
            with contextlib.suppress(OSError):
                fp.unlink()
                pruned.append(name)

    # 2. Gzip remaining non-current-month plain .jsonl files atomically with readback verification.
    for plain_fp in sorted(archive_dir.glob("*.jsonl")):
        if not plain_fp.is_file() or plain_fp.is_symlink():
            continue
        bucket = plain_fp.name[:-6]
        if bucket == current_bucket or not _ARCHIVE_BUCKET_RE.fullmatch(bucket):
            continue
        gz_fp = archive_dir / f"{bucket}.jsonl.gz"
        tmp_gz = archive_dir / f".{bucket}.jsonl.gz.{os.getpid()}.tmp"
        try:
            existing_bytes = b""
            if gz_fp.is_file():
                with gzip.open(gz_fp, "rb") as gzr:
                    existing_bytes = gzr.read()
                    if existing_bytes and not existing_bytes.endswith(b"\n"):
                        existing_bytes += b"\n"
            new_bytes = plain_fp.read_bytes()
            combined_payload = existing_bytes + new_bytes
            fd = os.open(tmp_gz, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "wb") as raw_out:
                with gzip.GzipFile(filename=f"{bucket}.jsonl", mode="wb", fileobj=raw_out, mtime=0) as gzw:
                    gzw.write(combined_payload)
                raw_out.flush()
                os.fsync(raw_out.fileno())
            os.replace(tmp_gz, gz_fp)
            runtime.chmod_best_effort(gz_fp, 0o600)
            with gzip.open(gz_fp, "rb") as verify_fh:
                verified_len = len(verify_fh.read())
            if verified_len == len(combined_payload):
                plain_fp.unlink(missing_ok=True)
                compressed.append(gz_fp.name)
        except OSError:
            with contextlib.suppress(OSError):
                tmp_gz.unlink(missing_ok=True)

    return {
        "current_month": current_bucket,
        "retention_months": eff_retention,
        "compressed": compressed,
        "pruned": pruned,
    }


def _append_cold_archive_records(state_root: Path, raw_json_rows: list[tuple[str, str]]) -> None:
    if not raw_json_rows:
        return
    archive_dir = run_history_archive_dir(state_root)
    runtime.ensure_private_dir(archive_dir)
    grouped: dict[str, list[str]] = {}
    for started_at, raw_json in raw_json_rows:
        bucket = _archive_month_bucket(started_at)
        grouped.setdefault(bucket, []).append(raw_json)
    for bucket, lines in grouped.items():
        archive_file = archive_dir / f"{bucket}.jsonl"
        fd = os.open(archive_file, os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o600)
        try:
            with os.fdopen(fd, "a", encoding="utf-8") as handle:
                for line in lines:
                    handle.write(line.rstrip("\n") + "\n")
                handle.flush()
                os.fsync(handle.fileno())
        except BaseException:
            with contextlib.suppress(OSError):
                os.close(fd)
            raise
        runtime.chmod_best_effort(archive_file, 0o600)
    with contextlib.suppress(Exception):
        compress_and_prune_run_history_archives(state_root)


def append_run_history_sqlite(
    state_root: Path,
    record: dict[str, Any],
    *,
    max_retained: int = DEFAULT_RUN_HISTORY_MAX_RETAINED,
    archive_evicted: bool = True,
    error_cls: type[Exception] = RuntimeError,
) -> None:
    """Append one sanitized opl-fleet run record into ACID SQLite WAL store with cold JSONL rollover."""
    if not isinstance(record, dict) or not record.get("run_id"):
        raise error_cls("run history record is invalid")
    db_path, lock_path = run_history_db_paths(state_root)
    retention = max(1, min(MAX_RUN_HISTORY_RETENTION_CAP, int(max_retained)))
    serialized = json.dumps(record, ensure_ascii=False, sort_keys=True)
    evicted_payloads: list[tuple[str, str]] = []

    def _do_append() -> None:
        nonlocal evicted_payloads
        evicted_payloads = []
        with sqlite_transaction(
            db_path, write=True, private_dir=True, init_schema=_init_run_history_schema
        ) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO run_history_meta(key, value) VALUES('schema', ?)",
                (RUN_HISTORY_SCHEMA,),
            )
            duration_val = record.get("duration_ms")
            safe_duration = int(duration_val) if isinstance(duration_val, int) and not isinstance(duration_val, bool) else 0
            conn.execute(
                """
                INSERT OR REPLACE INTO run_history(
                    run_id, started_at, finished_at, executed_on, status, fallback,
                    task_category, origin_carrier, route_channel, duration_ms, woken, blocked_reason, record_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(record["run_id"]),
                    str(record.get("started_at") or ""),
                    str(record.get("finished_at") or ""),
                    str(record["executed_on"]) if record.get("executed_on") is not None else None,
                    str(record.get("status") or ""),
                    1 if record.get("fallback") else 0,
                    str(record["task_category"]) if record.get("task_category") else None,
                    str(record["origin_carrier"]) if record.get("origin_carrier") else None,
                    str(record["route_channel"]) if record.get("route_channel") else None,
                    max(0, safe_duration),
                    1 if record.get("woken") else 0,
                    str(record["blocked_reason"]) if record.get("blocked_reason") else None,
                    serialized,
                ),
            )
            overflow = conn.execute(
                """
                SELECT seq, started_at, record_json FROM run_history
                WHERE seq NOT IN (
                    SELECT seq FROM run_history ORDER BY seq DESC LIMIT ?
                )
                ORDER BY seq ASC
                """,
                (retention,),
            ).fetchall()
            if overflow:
                evicted_payloads = [(str(r["started_at"]), str(r["record_json"])) for r in overflow]
                if archive_evicted:
                    _append_cold_archive_records(state_root, evicted_payloads)
                conn.executemany(
                    "DELETE FROM run_history WHERE seq = ?",
                    [(int(r["seq"]),) for r in overflow],
                )

    with runtime.file_lock(lock_path, private_dir=True, mode=0o600):
        try:
            runtime.run_with_retry(_do_append)
        except sqlite3.DatabaseError as exc:
            raise error_cls(f"run history store write failed: {db_path}") from exc


def read_run_history_sqlite(
    state_root: Path,
    *,
    limit: int = 20,
    executed_on: str | None = None,
    task_category: str | None = None,
    status: str | None = None,
    since: str | None = None,
    include_archive: bool = False,
    error_cls: type[Exception] = RuntimeError,
) -> list[dict[str, Any]]:
    """Read newest sanitized opl-fleet run records without creating missing DB files."""
    db_path, _ = run_history_db_paths(state_root)
    capped = max(1, min(MAX_RUN_HISTORY_RETENTION_CAP, int(limit)))
    hot_rows: list[dict[str, Any]] = []

    if db_path.is_file():
        _check_mode_0600(db_path, error_cls=error_cls, label="run history store")

        def _do_read() -> list[dict[str, Any]]:
            try:
                with sqlite_transaction(
                    db_path, write=False, private_dir=True, init_schema=_init_run_history_schema
                ) as conn:
                    meta = conn.execute(
                        "SELECT value FROM run_history_meta WHERE key = 'schema'"
                    ).fetchone()
                    if meta is not None and meta["value"] not in {RUN_HISTORY_SCHEMA, *LEGACY_RUN_HISTORY_SCHEMAS}:
                        raise error_cls(f"run history store schema is invalid: {db_path}")
                    clauses: list[str] = []
                    params: list[Any] = []
                    if executed_on:
                        clauses.append("executed_on = ?")
                        params.append(executed_on)
                    if status:
                        clauses.append("status = ?")
                        params.append(status)
                    if since:
                        clauses.append("started_at >= ?")
                        params.append(since)
                    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
                    rows = conn.execute(
                        f"SELECT record_json FROM run_history {where_sql} ORDER BY seq DESC LIMIT ?",
                        (*params, capped if not task_category else MAX_RUN_HISTORY_RETENTION_CAP),
                    ).fetchall()
                    parsed = [json.loads(row["record_json"]) for row in rows]
                    if task_category:
                        parsed = [
                            item for item in parsed
                            if str(item.get("task_category") or "") == task_category
                        ][:capped]
                    return parsed
            except (sqlite3.DatabaseError, json.JSONDecodeError) as exc:
                if isinstance(exc, sqlite3.OperationalError) and "locked" in str(exc).lower():
                    raise
                raise error_cls(f"run history store is unreadable: {db_path}") from exc

        hot_rows = runtime.run_with_retry(_do_read)

    if not include_archive or len(hot_rows) >= capped:
        return hot_rows[:capped]

    archive_dir = run_history_archive_dir(state_root)
    if not archive_dir.is_dir():
        return hot_rows

    seen_ids = {str(item.get("run_id") or "") for item in hot_rows}
    remaining = capped - len(hot_rows)
    archived_matches: list[dict[str, Any]] = []
    archive_candidates: list[tuple[str, int, Path]] = []
    for cand in archive_dir.iterdir():
        if not cand.is_file() or cand.is_symlink():
            continue
        if cand.name.endswith(".jsonl"):
            archive_candidates.append((cand.name[:-6], 1, cand))
        elif cand.name.endswith(".jsonl.gz"):
            archive_candidates.append((cand.name[:-9], 0, cand))
    archive_candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    for _bucket, _is_plain, archive_file in archive_candidates:
        try:
            if archive_file.name.endswith(".jsonl.gz"):
                with gzip.open(archive_file, "rt", encoding="utf-8") as gz_fh:
                    raw_lines = gz_fh.read().splitlines()
            else:
                raw_lines = archive_file.read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in reversed(raw_lines):
            stripped = line.strip()
            if not stripped:
                continue
            try:
                rec = json.loads(stripped)
            except json.JSONDecodeError:
                continue
            rid = str(rec.get("run_id") or "")
            if not rid or rid in seen_ids:
                continue
            if executed_on and rec.get("executed_on") != executed_on:
                continue
            if status and rec.get("status") != status:
                continue
            if since and str(rec.get("started_at") or "") < since:
                continue
            if task_category and str(rec.get("task_category") or "") != task_category:
                continue
            seen_ids.add(rid)
            archived_matches.append(rec)
            if len(archived_matches) >= remaining:
                break
        if len(archived_matches) >= remaining:
            break

    combined = [*hot_rows, *archived_matches]
    combined.sort(key=lambda item: str(item.get("started_at") or ""), reverse=True)
    return combined[:capped]

