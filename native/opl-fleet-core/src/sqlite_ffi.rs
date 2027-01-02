use std::ffi::{CStr, CString};
use std::fs::{self, OpenOptions};
use std::os::raw::{c_char, c_int, c_void};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process;
use std::ptr;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[repr(C)]
pub struct sqlite3 {
    _private: [u8; 0],
}

#[repr(C)]
pub struct sqlite3_stmt {
    _private: [u8; 0],
}

pub const SQLITE_OK: c_int = 0;
pub const SQLITE_BUSY: c_int = 5;
pub const SQLITE_LOCKED: c_int = 6;
pub const SQLITE_ROW: c_int = 100;
pub const SQLITE_DONE: c_int = 101;

pub const SQLITE_OPEN_READWRITE: c_int = 0x0000_0002;
pub const SQLITE_OPEN_CREATE: c_int = 0x0000_0004;
pub const SQLITE_OPEN_NOMUTEX: c_int = 0x0000_8000;

pub type SqliteDestructor = Option<unsafe extern "C" fn(*mut c_void)>;

#[link(name = "sqlite3")]
extern "C" {
    pub fn sqlite3_open_v2(
        filename: *const c_char,
        pp_db: *mut *mut sqlite3,
        flags: c_int,
        z_vfs: *const c_char,
    ) -> c_int;
    pub fn sqlite3_close_v2(db: *mut sqlite3) -> c_int;
    pub fn sqlite3_busy_timeout(db: *mut sqlite3, ms: c_int) -> c_int;
    pub fn sqlite3_exec(
        db: *mut sqlite3,
        sql: *const c_char,
        callback: Option<unsafe extern "C" fn(*mut c_void, c_int, *mut *mut c_char, *mut *mut c_char) -> c_int>,
        arg: *mut c_void,
        errmsg: *mut *mut c_char,
    ) -> c_int;
    pub fn sqlite3_free(ptr: *mut c_void);
    pub fn sqlite3_errmsg(db: *mut sqlite3) -> *const c_char;
    pub fn sqlite3_prepare_v2(
        db: *mut sqlite3,
        z_sql: *const c_char,
        n_byte: c_int,
        pp_stmt: *mut *mut sqlite3_stmt,
        pz_tail: *mut *const c_char,
    ) -> c_int;
    pub fn sqlite3_bind_int64(stmt: *mut sqlite3_stmt, idx: c_int, val: i64) -> c_int;
    pub fn sqlite3_bind_text(
        stmt: *mut sqlite3_stmt,
        idx: c_int,
        val: *const c_char,
        n: c_int,
        destructor: SqliteDestructor,
    ) -> c_int;
    pub fn sqlite3_step(stmt: *mut sqlite3_stmt) -> c_int;
    pub fn sqlite3_column_int64(stmt: *mut sqlite3_stmt, col: c_int) -> i64;
    pub fn sqlite3_column_text(stmt: *mut sqlite3_stmt, col: c_int) -> *const u8;
    pub fn sqlite3_column_bytes(stmt: *mut sqlite3_stmt, col: c_int) -> c_int;
    pub fn sqlite3_finalize(stmt: *mut sqlite3_stmt) -> c_int;
}

#[inline]
fn sqlite_transient() -> SqliteDestructor {
    unsafe { std::mem::transmute::<isize, SqliteDestructor>(-1) }
}

fn random_jitter_ms(max_jitter_ms: u64) -> u64 {
    if max_jitter_ms == 0 {
        return 0;
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let mut x = nanos ^ ((process::id() as u64) << 16);
    x ^= x >> 30;
    x = x.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^= x >> 31;
    x % (max_jitter_ms + 1)
}

pub fn enforce_mode_0600(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        if meta.permissions().mode() & 0o077 != 0 {
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
    }
}

pub fn enforce_sqlite_perms(db_path: &Path) {
    enforce_mode_0600(db_path);
    for suffix in ["-wal", "-shm"] {
        let mut s = db_path.as_os_str().to_os_string();
        s.push(suffix);
        let sidecar = PathBuf::from(s);
        if sidecar.exists() {
            enforce_mode_0600(&sidecar);
        }
    }
}

pub struct FileFlock {
    file: fs::File,
}

impl FileFlock {
    pub fn try_acquire_exclusive(lock_path: &Path) -> Result<Option<Self>, String> {
        if let Some(parent) = lock_path.parent() {
            if !parent.is_dir() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create lock directory {}: {e}", parent.display()))?;
            }
        }
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(lock_path)
            .map_err(|e| format!("failed to open lock file {}: {e}", lock_path.display()))?;
        enforce_mode_0600(lock_path);
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            Ok(Some(Self { file }))
        } else {
            Ok(None)
        }
    }

    pub fn acquire_exclusive(lock_path: &Path, timeout: Duration) -> Result<Self, String> {
        if let Some(parent) = lock_path.parent() {
            if !parent.is_dir() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create lock directory {}: {e}", parent.display()))?;
            }
        }
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(lock_path)
            .map_err(|e| format!("failed to open lock file {}: {e}", lock_path.display()))?;
        enforce_mode_0600(lock_path);
        let fd = file.as_raw_fd();
        let deadline = Instant::now() + timeout;
        let mut backoff_ms: u64 = 2;
        loop {
            let rc = unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) };
            if rc == 0 {
                return Ok(Self { file });
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(format!("Timed out acquiring lock {}", lock_path.display()));
            }
            let jitter_ms = random_jitter_ms((backoff_ms / 2).max(2).min(12));
            let remaining = deadline.saturating_duration_since(now);
            let sleep_dur = Duration::from_millis(backoff_ms + jitter_ms).min(remaining);
            thread::sleep(sleep_dur);
            backoff_ms = (backoff_ms * 2).min(50);
        }
    }
}

impl Drop for FileFlock {
    fn drop(&mut self) {
        unsafe {
            let _ = libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

pub struct SqliteConn {
    raw: *mut sqlite3,
    pub path: PathBuf,
    in_txn: bool,
}

impl SqliteConn {
    pub fn open(db_path: &Path, create_writable: bool, private_dir: bool) -> Result<Self, String> {
        if create_writable {
            if let Some(parent) = db_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create db dir {}: {e}", parent.display()))?;
                if private_dir {
                    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
                }
            }
            if !db_path.exists() {
                let _f = OpenOptions::new()
                    .create(true)
                    .read(true)
                    .write(true)
                    .mode(0o600)
                    .open(db_path)
                    .map_err(|e| format!("failed to create db file {}: {e}", db_path.display()))?;
            }
        }
        enforce_mode_0600(db_path);

        let c_path = CString::new(
            db_path
                .to_str()
                .ok_or_else(|| format!("non-utf8 db path: {}", db_path.display()))?,
        )
        .map_err(|_| "invalid db path".to_string())?;

        let flags = if create_writable {
            SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX
        } else {
            SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOMUTEX
        };

        let mut raw: *mut sqlite3 = ptr::null_mut();
        let rc = unsafe { sqlite3_open_v2(c_path.as_ptr(), &mut raw, flags, ptr::null()) };
        if rc != SQLITE_OK || raw.is_null() {
            if !raw.is_null() {
                unsafe {
                    let _ = sqlite3_close_v2(raw);
                }
            }
            return Err(format!("sqlite open failed ({rc}): {}", db_path.display()));
        }

        let conn = Self {
            raw,
            path: db_path.to_path_buf(),
            in_txn: false,
        };
        unsafe {
            let _ = sqlite3_busy_timeout(conn.raw, 5000);
        }
        conn.exec_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;",
        )?;
        if create_writable {
            enforce_sqlite_perms(db_path);
        }
        Ok(conn)
    }

    fn last_error(&self) -> String {
        unsafe {
            let ptr = sqlite3_errmsg(self.raw);
            if ptr.is_null() {
                "sqlite error".to_string()
            } else {
                CStr::from_ptr(ptr).to_string_lossy().into_owned()
            }
        }
    }

    pub fn exec_batch(&self, sql: &str) -> Result<(), String> {
        let c_sql = CString::new(sql).map_err(|_| "invalid SQL string".to_string())?;
        for attempt in 0..4 {
            let mut errmsg: *mut c_char = ptr::null_mut();
            let rc = unsafe { sqlite3_exec(self.raw, c_sql.as_ptr(), None, ptr::null_mut(), &mut errmsg) };
            if rc == SQLITE_OK {
                return Ok(());
            }
            let detail = if !errmsg.is_null() {
                let msg = unsafe { CStr::from_ptr(errmsg).to_string_lossy().into_owned() };
                unsafe { sqlite3_free(errmsg as *mut c_void) };
                msg
            } else {
                self.last_error()
            };
            if (rc == SQLITE_BUSY || rc == SQLITE_LOCKED) && attempt < 3 {
                let jitter_ms = random_jitter_ms(15);
                thread::sleep(Duration::from_millis(20 * (1 << attempt) + jitter_ms));
                continue;
            }
            return Err(format!("sqlite exec error ({rc}): {detail}"));
        }
        Err("sqlite busy after retries".to_string())
    }

    pub fn begin(&mut self, immediate: bool) -> Result<(), String> {
        self.exec_batch(if immediate { "BEGIN IMMEDIATE" } else { "BEGIN" })?;
        self.in_txn = true;
        Ok(())
    }

    pub fn commit(&mut self) -> Result<(), String> {
        let res = self.exec_batch("COMMIT");
        if res.is_ok() {
            self.in_txn = false;
            enforce_sqlite_perms(&self.path);
        }
        res
    }

    pub fn rollback_best_effort(&mut self) {
        if self.in_txn {
            let _ = self.exec_batch("ROLLBACK");
            self.in_txn = false;
        }
    }

    pub fn prepare(&self, sql: &str) -> Result<SqliteStmt<'_>, String> {
        let c_sql = CString::new(sql).map_err(|_| "invalid SQL string".to_string())?;
        let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
        let rc = unsafe { sqlite3_prepare_v2(self.raw, c_sql.as_ptr(), -1, &mut stmt, ptr::null_mut()) };
        if rc != SQLITE_OK || stmt.is_null() {
            return Err(format!("sqlite prepare error ({rc}): {}", self.last_error()));
        }
        Ok(SqliteStmt {
            conn: self,
            raw: stmt,
        })
    }
}

impl Drop for SqliteConn {
    fn drop(&mut self) {
        self.rollback_best_effort();
        if !self.raw.is_null() {
            unsafe {
                let _ = sqlite3_close_v2(self.raw);
            }
            self.raw = ptr::null_mut();
        }
    }
}

pub struct SqliteStmt<'a> {
    conn: &'a SqliteConn,
    raw: *mut sqlite3_stmt,
}

impl<'a> SqliteStmt<'a> {
    pub fn bind_i64(&self, idx: i32, val: i64) -> Result<(), String> {
        let rc = unsafe { sqlite3_bind_int64(self.raw, idx, val) };
        if rc != SQLITE_OK {
            return Err(format!("sqlite bind_int64 error ({rc}): {}", self.conn.last_error()));
        }
        Ok(())
    }

    pub fn bind_str(&self, idx: i32, val: &str) -> Result<(), String> {
        let rc = unsafe {
            sqlite3_bind_text(
                self.raw,
                idx,
                val.as_ptr() as *const c_char,
                val.len() as c_int,
                sqlite_transient(),
            )
        };
        if rc != SQLITE_OK {
            return Err(format!("sqlite bind_text error ({rc}): {}", self.conn.last_error()));
        }
        Ok(())
    }

    pub fn step_row(&self) -> Result<bool, String> {
        for attempt in 0..4 {
            let rc = unsafe { sqlite3_step(self.raw) };
            if rc == SQLITE_ROW {
                return Ok(true);
            }
            if rc == SQLITE_DONE {
                return Ok(false);
            }
            if (rc == SQLITE_BUSY || rc == SQLITE_LOCKED) && attempt < 3 {
                let jitter_ms = random_jitter_ms(15);
                thread::sleep(Duration::from_millis(20 * (1 << attempt) + jitter_ms));
                continue;
            }
            return Err(format!("sqlite step error ({rc}): {}", self.conn.last_error()));
        }
        Err("sqlite step busy after retries".to_string())
    }

    pub fn col_i64(&self, col: i32) -> i64 {
        unsafe { sqlite3_column_int64(self.raw, col) }
    }

    pub fn col_str(&self, col: i32) -> Result<String, String> {
        unsafe {
            let ptr = sqlite3_column_text(self.raw, col);
            let len = sqlite3_column_bytes(self.raw, col);
            if ptr.is_null() || len <= 0 {
                return Ok(String::new());
            }
            let slice = std::slice::from_raw_parts(ptr, len as usize);
            std::str::from_utf8(slice)
                .map(|s| s.to_string())
                .map_err(|e| format!("invalid utf8 in sqlite column: {e}"))
        }
    }
}

impl Drop for SqliteStmt<'_> {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe {
                let _ = sqlite3_finalize(self.raw);
            }
            self.raw = ptr::null_mut();
        }
    }
}
