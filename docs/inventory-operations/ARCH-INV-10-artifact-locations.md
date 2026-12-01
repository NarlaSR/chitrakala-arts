# Where generated testing and operational artifacts live (standard, 2026-12-01)

Source code and project documentation stay in this Git repository. **Everything the tools generate** (database backups, reconciliation worksheets, fingerprints and audit reports, schema snapshots, browser screenshots, test logs) goes to one structured folder outside Git and outside any cloud-synced folder:

```
C:\Development\Testing\Chitrakala Arts\Claude-Testing\
  ARCH-INV-10\                    one folder per project / feature
    ARTIFACT-INDEX.md             what is where, purpose, date, gate, retention, backup checksums (regenerate, see below)
    Backups\                      database dumps, their .sha256, backup baselines/results.   USER-ONLY Windows permissions
    Worksheets\                   reconciliation worksheets (.xlsx), availability-impact and template CSVs, first-shipment reports
    Reports\                      read-only audit output, fingerprints, preflight, schema diff, A2/A3 results
    Working\                      intermediate files: schema snapshots and diffs, schema-only dump, migration simulation
    Logs\                         browser-suite and gate run logs
    Evidence\                     screenshots and walkthrough documents, one subfolder per gate/run
```

A future project or feature gets its own sibling folder (`Claude-Testing\<FEATURE>\` with the same six subfolders); set `CHITRAKALA_ARTIFACT_FEATURE=<FEATURE>` or create it by running a tool with that variable.

## How the tools find the location

`server\scripts\lib\artifactPaths.js` is the single place that decides it. Defaults: root `C:\Development\Testing\Chitrakala Arts\Claude-Testing`, feature `ARCH-INV-10`. No Windows username is hardcoded.

| Override | Effect |
|---|---|
| `CHITRAKALA_ARTIFACT_ROOT` | replaces the root (use a path outside Git and outside OneDrive) |
| `CHITRAKALA_ARTIFACT_FEATURE` | replaces the feature folder |
| a tool's own `--out-dir` | puts that tool's output in one folder (unchanged old behaviour) |
| `E2E_EVIDENCE_DIR` | browser-suite screenshots (unchanged old behaviour) |

| Tool | Writes to |
|---|---|
| `server\scripts\gate3b\run_production_backup.js` | `Backups` (dump, sha256, baseline, results), `Working` (schema JSON used for the comparison) |
| `run_a2_staging.js` | `Backups` (dump), `Reports` |
| `run_a3_staging.js` | `Reports`, `Logs`, `Evidence\Gate3B_A3_<staging or rehearsal>_<stamp>` (and reads the A2 results and dump from `Reports` and `Backups`) |
| `run_preflight.js` | `Reports` (preflight and fingerprint) |
| `run_production_audit.js` | `Reports` (audit text), `Worksheets` (CSV), `Working` (schema JSON, schema-only dump) |
| `run_schema_snapshot.js`, `simulate_migration.js` | `Working` |
| `tools\worksheet\build_worksheet.js` | `Worksheets` |
| `server\scripts\reconciliation\first_shipment_report.js` | `Worksheets` (was `.\reconciliation-output`) |
| `e2e\run-all.js` and the browser tests | `Logs`, `Evidence\Gate3A_Automated_Evidence_<date>` |

Regenerate the index after a run: `node server\scripts\lib\build_artifact_index.js` (it only reads file names, dates and the dump checksums).

## What is deliberately not stored here

* **Credentials and database config files** (`server\.env.production.local`, `.env.staging.local`, anything with a password or `DATABASE_URL`): they stay Git-ignored in `server\` and are deleted after use.
* **Test-environment state** (`%USERPROFILE%\.chitrakala-gate3a-*`, `.chitrakala-gate3b-staging`): temporary tokens and generated throwaway passwords for scratch environments; removed with the environment's own `cleanup`.
* Application source code and documentation (this repository).

## Rules

* Backups stay until final business sign-off after the production launch; they are deleted only on separate approval. The `Backups` folder is restricted to the owner's Windows account; never copy it to a synced or shared folder (they hold real customer data).
* Never overwrite or edit a worksheet the owner is filling in; tools write a new timestamped file.
* The three-line recipe to verify a backup copy: `Get-FileHash <dump> -Algorithm SHA256` equals the `.sha256` file and the index.
* The first-shipment reconciliation worksheet (owner's working file): see `ARTIFACT-INDEX.md` for its current location.

## History

2026-12-01: artifacts that had accumulated in `C:\Users\sanja\gate3b` (Windows profile) and `C:\Development\Testing\Chitrakala Arts` were **copied** here with checksums and timestamps verified; the originals were left in place pending a separate cleanup approval. The first-shipment worksheet was open in Excel and was **not** moved. An untracked 13.7 MB production JSON backup from 2026-07-31 found in the repository root was copied to `Backups` (original left; `*.backup.json` is now Git-ignored).
