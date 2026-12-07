# HiTrack Blaster

Full-stack cricket platform with authoritative server-side live scoring, an admin scoring console, and real-time viewer updates.

## Project structure

```text
hitrack/
|-- client/              React and Vite frontend
|-- server/              Express, Mongoose, and Socket.IO backend
|-- package.json         Workspace commands
`-- .env.example         Safe environment template
```

## Local setup

1. Install all dependencies:

   ```powershell
   npm run install-all
   ```

2. Copy an environment template and replace every secret placeholder:

   ```powershell
   Copy-Item server/.env.example server/.env
   ```

   The server loads `server/.env` first and then the root `.env` for values that are still unset. Real `.env` files are ignored by Git. At minimum, configure `MONGO_URI` and a unique `JWT_SECRET` of at least 32 characters. `SETUP_SECRET` is required before the first admin can be created. Never put server secrets in `client/.env` or any `VITE_*` variable because Vite values are shipped to browsers.

3. Start the API and frontend in separate terminals:

   ```powershell
   npm run dev
   ```

   ```powershell
   npm run dev:client
   ```

   The defaults are `http://localhost:5000` for the API and `http://localhost:5173` for the frontend.
   The Vite development server binds to the local machine only and permits its two local origins (`localhost` and `127.0.0.1`).

4. Visit `/admin/setup` once to create the initial superadmin. Setup fails closed if `SETUP_SECRET` is missing and cannot be repeated after an admin exists.

## Production configuration

- Set `NODE_ENV=production`.
- Set `CLIENT_URL` and/or `ALLOWED_ORIGINS` to a comma-separated list of exact HTTPS origins. Production startup rejects wildcard origins and does not inherit localhost.
- Generate independent values for `JWT_SECRET` and `SETUP_SECRET`; rotate any value that has ever appeared in source control or logs.
- Production rejects short/example secret values and rejects reuse of one value across multiple secret settings. `SETUP_SECRET` may be omitted to disable first-run admin setup.
- Configure `VITE_API_URL` in the frontend deployment to the backend origin only, without `/api`.
- Configure `MEMORY_WARNING_LIMIT_MB` if the default 512 MiB RSS warning threshold is unsuitable.
- Configure `GENERAL_RATE_LIMIT_MAX` if the default 2,000 API requests per IP per 15 minutes does not fit expected viewer traffic. Registration and authentication endpoints are capped at 10 attempts per IP per 15 minutes.
- Configure `UPLOAD_S3_BUCKET` and `AWS_REGION` when deployed on an ephemeral filesystem. The server can use its runtime IAM role; if static AWS credentials are used, set both `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. A partial S3 configuration fails at startup instead of silently using local disk. With all S3-related settings unset, local disk storage remains available for development.
- Keep the S3 bucket private. The server returns backend `/uploads/...` image URLs and streams only objects from the bucket's `uploads/` prefix. Grant the server identity only the required `s3:PutObject` and `s3:GetObject` access for that prefix; do not enable bucket-wide public access. `UPLOAD_S3_ACL` is unsupported. Existing regional virtual-host URLs in the historical `https://<bucket>.s3.<region>.amazonaws.com/uploads/<timestamp>-<random>.<image extension>` format are converted to backend delivery URLs in API responses and by the client image helper. Other S3 URL formats are treated as unsupported image references. When an S3 key is missing, an existing same-name local upload is still checked by static serving.

The CORS debug route is disabled by default and is never registered in production. For temporary local troubleshooting only, set `ENABLE_CORS_DEBUG=true` and request `/api/debug/cors`; turn it off afterward.

## Verification

From the repository root:

```powershell
npm test
npm run build
```

The root test command runs both server and client tests. The build command produces the Vite production bundle.

## Scoring-data migration

The event-history migration is dry-run by default:

```powershell
npm run migrate:scoring
```

Review the output and create a verified database backup before explicitly applying it:

```powershell
npm run migrate:scoring -- --apply
```

The migration preserves legacy innings as immutable replay baselines; it does not make old deliveries undoable if no historical delivery events exist.

## Tournament player leaderboard eligibility

Tournament player leaderboards include completed matches unless the match is marked no-result, abandoned, or cancelled. Legacy result strings, phases, and structured result types are normalized for case and punctuation. Live and upcoming matches are excluded; a cancelled status is not currently supported by the match schema. The same eligibility cases are tested against the server and client helpers. Tournament standings retain their existing, separate result and no-result rules. Stale cross-tournament and deleted references are excluded from tournament detail results.

Persisted leaderboard writes use a database revision compare-and-set to prevent an older rebuild from replacing a newer projection. Source match versions and timestamps are checked separately before and after publication; detected changes invalidate the just-published hash and trigger a bounded retry. Missing or invalid source markers disable cache reuse and projection publication. Source data and its projection are not written in one transaction, so a source mutation after the final verification can briefly race a response; a later read detects changes reflected in version metadata. Out-of-band writes that bypass both `__v` and `updatedAt` cannot be detected by this mechanism. `Match.tournament` is the only association that new application writes create or change; `Tournament.matches` is retained as a read-only compatibility index for legacy matches whose persisted `tournament` field is absent. Match reassignment uses Mongoose optimistic concurrency on the single Match document. If deletion wins before a previously loaded reassignment saves, the stale save fails because the Match document no longer exists; if reassignment saves first, deletion reads that authoritative tournament and removes the Match. There is no post-save array append that can recreate a reference to a deleted Match. Match deletion still sweeps old array references and reports cleanup or verification failures as pending. Transaction-capable MongoDB topology has not been verified, and the application does not use multi-document transactions.

Tournament assignment uses durable, operation-owned claim records on each affected Tournament document. Match creation claims its destination; reassignment claims source and destination in sorted ID order; detachment claims the source. A claim contains an operation UUID, type, match ID, source/destination IDs, acquisition time, process instance ID, PID, and state. Each acquisition is a conditional single-document `$push` with majority write concern. Release matches the exact operation UUID and is idempotent only after that UUID is confirmed absent. Reassignment also requires the expected Match `__v`; Mongoose optimistic concurrency protects the document save. Creation derives its Match `_id` from the operation UUID and persists that UUID, making a retry of a confirmed create return the existing match rather than create a duplicate. An uncertain Match write retains the claims and returns HTTP 202 with the operation ID. No automatic expiry is used.

Create and assignment idempotency is also recorded in the durable `match_operation_ledger` collection. Its `_id` is the operation UUID, so MongoDB's required unique `_id` index provides one global namespace for `match-create`, `match-reassign`, and `match-detach`; a UUID reused for a different payload, Match, or operation type conflicts. Tournament deletion lifecycle IDs are scoped to their Tournament document and are not client retry IDs in this ledger namespace; live-scoring action receipts use a separate route-specific idempotency key. Records are reserved with majority write concern before assignment claims or Match writes and are retained without TTL. Create records move through pending, creating, completed, uncertain, deleting, failed, and deleted states. A deleted Match's creation record becomes a tombstone; replaying the same operation cannot recreate it. The immutable request hash and private `creationIdentityHashes` are established at initial create reservation; raw-order and prior canonical compatibility hashes are retained only when they came from that original create payload or a verified legacy `creationRequestHash`. Deletion never derives or adds accepted hashes from the current Match document. A legacy Match without a ledger record is adopted using its persisted `creationRequestHash` when present; if it is absent, a tombstone-specific fallback is recorded and create replay requires manual reconciliation. For pre-existing ledger rows without `creationIdentityHashes`, replay validation trusts the primary `requestHash` and accepts a stored legacy alias only when it matches a supported raw/canonical hash derived from the incoming payload. It never trusts an old alias merely because it matches the incoming full hash, since an earlier deletion attempt may have added a current-document hash. If a legacy payload cannot be matched through those supported forms, reconcile it manually rather than widening its identity. The status endpoint `GET /matches/operations/:operationId` is admin-authenticated and returns only public identifiers and state, never hashes.

Create and delete coordinate through a conditional ledger state transition. Create reserves `pending`, then must own a unique `creating` state token before acquiring assignment claims or writing the Match. A duplicate request that sees an existing `pending` or `creating` operation stays blocked; it does not take over another request's work. Delete must own `deleting` before removing a Match; a live create/delete token blocks the other operation. A legacy Match with a creation operation ID but no ledger record gets a `deleting` record before its Match is removed. After deletion, the owner changes that record to `deleted`. If a write acknowledgement is uncertain, the token remains and status is pending until reconciliation; it is never expired automatically. This is a sequence of conditional single-document writes, not a multi-document transaction. A crash can leave `pending`, `creating`, or `deleting` indefinitely; after confirming all possible owners are stopped, an operator must reconcile the Match and ledger before retrying or releasing claims.

`GET /matches/operations/:operationId` performs limited reconciliation: a matching Match found under `creating` or `uncertain` can complete that create; an absent Match under `deleting` can complete the tombstone; a Match that exists under a deleted tombstone returns a conflict. A pending/creating operation with no Match and a deleting operation whose Match still exists remain blocked. A missing ledger record or failed read is not proof that no earlier write happened. Status reconciliation checks whether assignment claims remain but does not automatically release a claim owned by a possibly live process; claim release and owner-state recovery remain manual after the writer is drained.

Before rollout, verify through the deployment's approved database procedure that the ledger collection has its unique `_id` index and accepts majority-acknowledged writes; the application does not attempt production index creation. Pause Match create, delete, and assignment writes, then drain every pre-1.27 application writer. Earlier ledger-aware versions can still add current-document hashes during deletion, so they must be stopped too. Deploy and verify the updated version while writes remain paused, then resume writes only when every active writer uses immutable create identities. Drain old clients that omit operation IDs as well. Do not run mixed old/new writers: the fence only coordinates participating instances. A schema declaration or local mock does not verify production index, write concern, failover, or cross-instance behavior.

The admin create page stores only the pending operation UUID, optional Match ID, and timestamp in browser local storage before sending a create. The key is scoped to the stable administrator database ID supplied by the authenticated context; it does not contain an email, credential, or token. Reloading as the same administrator restores the pending operation and blocks a new create until the server confirms a terminal outcome. Logging out or switching accounts does not delete the first administrator's pending record, and another administrator does not inherit or clear it. Returning to the original administrator restores it. If identity or local storage is unavailable or malformed, creation fails closed; unresolved server operations must be reconciled before retry. Local storage is not an authority: a missing server operation record or unavailable status endpoint remains unresolved and requires reconciliation.

Tournament deletion first atomically marks the same Tournament document `assignmentLifecycle.status: "deleting"` only when no active new claims or legacy claim counter exists. New claims require that lifecycle not be deleting. While marked, deletion checks `Match.tournament`; if any explicit matches remain, it clears its own lifecycle marker and returns HTTP 409 instructing the administrator to reassign or detach them. If none remain, it deletes only while still owning the lifecycle marker and while the claim array remains empty. This avoids deleting a tournament under an in-flight new-code reassignment and avoids leaving authoritative explicit Match references to a successfully deleted tournament. A crash or uncertain write during deletion can leave the lifecycle marked and block new assignments/deletion; it is intentionally not cleared by timeout. Legacy `Tournament.matches` references are not authoritative and may disappear with the tournament.

### Assignment and deletion reconciliation runbook

1. Put match and tournament writes into maintenance mode and drain all application instances. Use startup logs to map each `ownerInstanceId` and `ownerProcessId` to its host/process; confirm that owner process has exited and cannot resume before touching a record. Do not infer inactivity from claim age.
2. Read the relevant Tournament's `assignmentClaims` and `assignmentLifecycle` plus the referenced Match. For create, check both `_id` and `creationOperationId`; for reassignment/detach, check `Match.tournament`, `lastTournamentAssignmentOperationId`, and the recorded source/destination. Confirm whether the Match exists and whether each claim copy has the same operation metadata/state.
3. Record the operation ID, inspected documents, chosen outcome, operator, and timestamp in the deployment incident/change record. If a live owner cannot be conclusively ruled out, leave the claim/lifecycle untouched and keep the affected operation blocked.
4. For a confirmed terminal assignment operation, remove only that exact `operationId` from each Tournament that still contains it, using a conditional `$pull` matched by `_id` and `assignmentClaims.operationId`, with majority write concern; verify acknowledged `matchedCount`/`modifiedCount` and then read the documents back. For a stranded deletion lifecycle, clear only the exact `assignmentLifecycle.operationId` after confirming the owner is stopped and the actual match assignment condition; never clear another operation's marker. If the assignment outcome is not determinable, do not release the barrier—reconcile Match data under an approved maintenance procedure first.
5. Resume writers only after verifying there are no unresolved active assignment claims or deletion lifecycle markers for the affected tournaments and any required standings/statistics recovery has been recorded.

The application exposes pending operation IDs and owner metadata in deletion-conflict responses; it does not provide an authenticated automatic recovery endpoint. Old application instances that do not check `assignmentLifecycle` can bypass the new deletion fence, so deployments must drain/stop them before enabling this protocol. MongoDB atomic single-document conditional updates, majority acknowledgement, and cross-instance behavior are design assumptions from the query shape; no live MongoDB integration, failover, or multi-instance concurrency test was run here. Multi-document transactions are not used and deployment transaction support is unverified.

### Create-operation ledger reconciliation

1. Put create, match assignment, and deletion writers into maintenance mode and drain every application instance. A ledger timestamp is not proof that its owner is dead. If the request may still be active, leave the operation pending and do not release its claims or state token.
2. Read the ledger record by exact operation UUID, then inspect the Match by recorded `matchId`, its `creationOperationId` and private request hash, and all Tournament claim records with that UUID. Record operation type, payload-hash comparison, Match assignment/existence, claim owners/states, operator, and timestamp in the incident/change record. Do not copy private hashes or credentials into ordinary logs or tickets.
3. If the Match exists and its creation ID/hash agree with a non-deleted ledger state, preserve the Match and reconcile its record to completed; release only claims with that exact operation ID after confirming the writer is stopped. If the ledger is `deleted` but the Match exists, treat it as a contradiction and keep the operation blocked: do not replay, delete the Match, or rewrite the tombstone without an approved, audited decision based on the actual Match and claim records. If a completed create's Match is absent, retain or repair the deleted tombstone. If a pending/uncertain/creating create's Match is absent after every writer is drained, mark it terminal failed only when evidence establishes no successful create; otherwise keep it blocked for further investigation. A `deleting` record with an absent Match can be completed as deleted only after confirming its owning process cannot resume; if the Match remains, do not declare deletion complete.
4. Verify acknowledged majority writes and read the ledger and affected Tournament documents back. A pending operation is not cleared because it is old or because a status lookup returned not-found. This process is manual and audited; the application has no automatic timeout, TTL, or claim-release endpoint. Do not edit or release a claim while its operation owner may resume. Never delete an operation record to unblock a retry: that would remove the durable idempotency and tombstone boundary.

### Rollback and deployment recovery

Rollback to a version that does not understand or reserve the operation ledger is unsafe while Match creation or deletion writes remain enabled: it can bypass the create/delete fence, reuse an operation ID, or create a Match that contradicts a tombstone. Before rollout, verify the unique ledger `_id` index and majority-acknowledged writes through the deployment's approved database procedure; no index creation or database command is supplied by this README. Roll forward only after the ledger-aware version is deployed and older writers are drained. Rollback is permitted only to a ledger-aware version that preserves operation IDs, state-token checks, and tombstones, or after Match writes are disabled, all writers are drained, and an audited recovery plan has accounted for every pending/uncertain/creating/deleting record and assignment claim. If those conditions cannot be established, keep writes disabled and do not roll back to a ledger-unaware release. After rollback or recovery, verify the ledger and affected Match/Tournament records with acknowledged reads and writes before re-enabling writes.

Admin match create requests include `assignmentOperationId`; tournament reassignment/detachment also includes the loaded `stateVersion` as `expectedStateVersion`. A create retry reuses its ID and resolves to the existing match; a stale reassignment receives HTTP 409 and must be reloaded before a new operation. Older clients that omit the operation ID or expected version cannot use the new assignment path and must be drained during rollout. Admin response classification has utility tests; the repository's client test dependencies do not include a mounted React renderer, so rendered component interaction is not covered by those tests.

Tournament detail, list counts, points-table rebuilding, player-leaderboard rebuilding, and `GET /matches?tournament=ID` use the same ownership resolver: a valid explicit `Match.tournament` assignment wins; a missing persisted field may use `Tournament.matches` only when exactly one distinct tournament references that match. Explicit null is detached, duplicate references in one tournament count once, and multiple legacy owners are excluded from counts/standings/list results and exposed as `ambiguousLegacyMatchIds` by tournament counts/detail for reconciliation. A completed match missing from the array is recovered by querying its current `Match.tournament`. A saved match whose projection rebuild is pending is reported as saved with HTTP 202 and explicit status fields; a save failure remains an error.

`rebuildAllPlayerStats()` returns `true` only after every required player write completes; empty player/match input is a successful no-op. It catches source-read and write errors and returns `false`; a failure partway through player writes may leave some player documents updated. Match update and deletion keep a successfully persisted match deletion/update and return HTTP 202 with `playerStatistics.status: "pending"` when the rebuild returns false or throws. Live scoring and startup rebuilds log a false result instead of silently treating it as success; they do not run an automatic retry loop.

Each `GET /api/tournaments/:id` refreshes the points table from a completed-match snapshot before returning tournament details. The points-table query includes matches assigned to the tournament even when their IDs are missing from `Tournament.matches`; its compatibility branch accepts array-referenced matches only when the stored `tournament` field is absent. Explicit nulls and matches assigned elsewhere are excluded. A successful response includes `tournament.pointsTableStatus: "rebuilt"`. If rebuilding or saving standings fails, detail returns HTTP 503 with `standings.status: "stale"` and withholds the tournament payload; a later request makes one new rebuild attempt. A completed-match reassignment returns HTTP 200 when its requested projections rebuild, or HTTP 202 with per-projection statuses and affected tournament IDs when a refresh is pending. The saved match is retained in either case. These are snapshot rebuilds, not transactions or source/projection compare-and-set operations: a concurrent source change can still race a points-table write or response, and no latest-read guarantee is made. Detail reads therefore scan completed tournament matches and have work proportional to the tournament size.

Leaderboard reads scan all completed match metadata associated with a tournament; the scan is O(number of tournament matches) and intentionally has no result limit. The `{ tournament: 1, status: 1 }` match index supports the association/status branch, while match IDs use MongoDB's `_id` index. A synthetic 1,000-match regression test verifies that the complete set is aggregated; it is not a MongoDB query-plan or latency benchmark. The normal rebuild query loads only leaderboard statistics and innings player rows, not scoring events or full match history. Commentary is fetched only for legacy matches whose player statistics need to be reconstructed, because the finisher-points calculation depends on recent deliveries.

Server and client leaderboard calculations require a stable `playerId` and a nonblank display name; rows missing either are omitted. Names, teams, and statistic-row `_id` values are not safe substitutes because they may be duplicated or identify only a row rather than a player. The persisted `average` category is batting average (runs per dismissal, with not-outs using runs), qualified at 20 runs and sorted highest first. Players without reliable dismissal counts are omitted from that category. `bowlingAverage` is separate (runs conceded per wicket), requires at least one wicket, and is sorted lowest first.

The Tournament Detail page derives its batting and bowling lists from innings scorecards; persisted leaderboard endpoints aggregate `statistics.players` (or reconstruct those rows for legacy matches). They share eligibility, player identity, and numeric scorecard metrics for equivalent source data, but they are different projections. The page lists categories such as most runs and best economy, while persisted `overall` ranks by points, including scoring bonuses not displayed in the page lists. The page shows strike rate to one decimal place; the persisted value is rounded to a whole number. The UI does not present its category lists as the persisted `overall` leaderboard.

Leaderboard rebuild responses report publication separately from calculated values. A rebuild is `published` only after the projection write and source recheck succeed; invalid source markers return calculated values with publication status `skipped`, and rebuild errors return `failed`. Match reassignment responses keep the match save successful but report a leaderboard as pending unless publication is confirmed. The manual rebuild endpoint returns HTTP 202 for calculated-but-unpublished results and HTTP 503 for rebuild failures. A leaderboard read may return calculated values with an explicit skipped publication status; this does not certify a persisted or latest snapshot.

## Backup and restore

Create a local database backup manually (requires `MONGO_URI` and MongoDB Database Tools):

```powershell
npm run backup:db -- --output server/backups/latest
```

Automatic local backups are disabled in this safety phase. An S3 bucket setting does not enable cloud backups; no off-site backup service is implemented.

Validate a dump before restoring it to a separately named recovery database:

```powershell
npm run restore:db -- --dump server/backups/latest --target-db hitrack_recovery --dry-run --allow-unverified
npm run restore:db -- --dump server/backups/latest --target-db hitrack_recovery --confirm --allow-unverified
```

Restore requires an explicit `--target-db` and `--confirm`; non-production target names must identify a recovery, staging, or test database. The manual backup command currently does not generate checksum manifests, so those backups require `--allow-unverified` to restore. Any dump without a checksum manifest requires that explicit override and is reported as unverified. A malformed manifest or checksum mismatch is always fatal; the override does not bypass path or symlink checks. The restore uses `MONGO_URI` only for connection settings and replaces matching collections in the explicitly named database. Restoring to the database named in `MONGO_URI` is blocked unless both `--allow-production` and `--confirm-production` are supplied; avoid production restores unless a separately approved recovery procedure requires one.

The operator may select any accessible local dump file or directory; there is no fixed backup-root allowlist. The selected root itself must not be a symlink, and dump contents, manifest paths, and resolved data directories are checked for traversal and symlink escapes. A restore copies the selected input to a uniquely named temporary snapshot, verifies copied file hashes, validates that snapshot, and passes only that snapshot path to `mongorestore`. It requires temporary free space roughly equal to the selected dump size. Snapshots are retained with a marker rather than recursively deleted: portable Node filesystem APIs cannot safely remove a directory tree against same-account path replacement races. Operators must remove retained snapshots only after verifying the exact directory. Snapshot modes are restrictive on POSIX; Windows inherits the temporary directory ACL, and same-account processes remain in the trust boundary.

Archive input is limited to 512 MiB by default, counting both the compressed input file and decompressed stream. Configure `HITRACK_MAX_ARCHIVE_VALIDATION_BYTES` to a positive integer up to 8 GiB. The 120-second default timeout, configurable with `HITRACK_ARCHIVE_VALIDATION_TIMEOUT_MS` up to 600 seconds, applies only to streaming archive-structure validation; it does not cover snapshot copying, file/manifest hashing, or `mongorestore`. Both the byte and archive-stream time limits fail closed. Gzip decompression is streamed, so memory use is bounded by the 16 MiB prelude limit and stream buffers; oversized or slow archive streams are rejected. Dry-run validates manifest checksums when present. For MongoDB archives it checks the signature, declared BSON prelude length, and the prelude's terminating byte. Gzip archives are streamed to EOF so decompression and trailer/CRC errors are detected; an uncompressed archive is only required to have at least one byte after the prelude. Archive sections and BSON element contents are not fully parsed, and later truncation of an uncompressed archive may go undetected. These checks do not establish full archive integrity or restorability. Archive restores should be rehearsed against an isolated recovery database.

MongoDB Database Tools currently receive `MONGO_URI` through their `--uri` process argument. The application does not log the URI, but local process-inspection tools may expose arguments to users with sufficient host access; run manual backup/restore commands only on a trusted host. Backup publication reserves the destination before copying and verifies the published files before removing `.backup-incomplete`; it is not an atomic directory rename and temporarily requires space for both copies. Uniquely named staging dumps are retained with `.backup-incomplete`; restore rejects staging names and markers. Automatic recursive cleanup and backup retention pruning are disabled to avoid deleting a path replaced by another process; manually remove retained staging data only after verifying its exact path. Staging modes are restrictive on POSIX; Windows inherits the temporary directory ACL. On Windows, symlinks/junctions and paths whose resolved path differs are rejected, but Node cannot identify every filesystem-specific reparse tag; do not treat these checks as comprehensive protection against hostile same-account processes or reparse-point providers.

Backups and uploaded runtime files are ignored by Git. Do not commit database dumps or credentials. Off-site storage is not configured or verified, and restore drills have not been performed.

## Security notes

- Admin authentication is required for score mutations, match lifecycle changes, uploads, and management endpoints.
- JSON and URL-encoded bodies are limited to 1 MiB. Image uploads are limited to 5 MiB by Multer.
- Login, setup, and secret-unlock endpoints have stricter rate limits.
- Helmet, explicit CORS checks, MongoDB operator sanitization, payload-depth limits, and Mongoose validation are enabled.
- The API returns generic messages for unexpected server errors; detailed stacks stay in server logs.
- React escapes rendered text. Do not introduce `dangerouslySetInnerHTML` for names, commentary, news, or other stored content without a dedicated HTML sanitizer.

## Tech stack

- Frontend: React 18, Vite, Tailwind CSS, Axios, and Socket.IO Client
- Backend: Node.js, Express, MongoDB/Mongoose, Socket.IO, and JWT
