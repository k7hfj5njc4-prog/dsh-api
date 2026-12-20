# dsh-model-fetch v2.5

Paste an API base and key in Settings → Model auto-fetch, pull every model the endpoint
serves, and write the channel with 1M context and 128K max output. No manual model ids.

## What changed in 2.4.0

Both automatic mechanisms were removed on request:

- **auto-sync** — the timer, `POST /auto`, the state file `storages/dsh-model-fetch/channels.json`,
  the per-channel toggle and the auto badge are gone;
- **one-click enrich** — `POST /enrich`, `planEnrich()`, the enrich-all button and the pending
  counter are gone.

Four manual operations remain: fetch, select, apply, delete. Sync was removed on request:
models are picked by hand and written, never refreshed from the endpoint listing.
Every write still runs the full guard set: field whitelist, dual-channel audit, pre-write
backup, backup rotation, host hot reload.

Pipeline: probe, normalize, drop non-chat models, merge (capacities only go up, custom fields
preserved), text-surgical write of the target block only, timestamped backup, audit, hot reload.

Guards: only contextWindow / maxTokens / input / reasoningEfforts are ever written; id and
name never enter the file; every write is re-checked and a mismatch rejects the whole batch.

Endpoints (loopback only): /status, /fetch, /apply, /delete, /self-disable.

Install: run install.ps1 (copies the package, links it into the profile node_modules, repairs
package.json, appends one loader entry to the profile patch layer, all with backups).
