# Evidence-Bound Artifact Closeout

Use when the task explicitly requires exact-byte artifact fingerprinting or QA evidence bound to unchanged final file bytes.

1. Finish the final build or export.
2. Fingerprint the final artifact.
3. Run QA after fingerprinting and confirm the artifact did not change during QA.
4. If QA changes the file, rerun QA against the new fingerprint.

Resolve `scripts/fresh_artifact_closeout.py` relative to the `software-development` skill root:

```bash
python3 <software-development-skill-dir>/scripts/fresh_artifact_closeout.py fingerprint <artifact>
python3 <software-development-skill-dir>/scripts/fresh_artifact_closeout.py verify --artifact <artifact> -- <qa command...>
```

Report the exact path, size, SHA-256, QA command, exit code, and whether the fingerprint stayed unchanged.

This proves only that QA ran against unchanged bytes. It does not prove semantic correctness, source authority, owner acceptance, runtime readiness, release readiness, or Git lane absorption.
