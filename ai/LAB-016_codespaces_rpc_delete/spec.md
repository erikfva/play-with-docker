# LAB-016: Codespaces RPC `delete` action (`POST /api/v1/rpc/delete`)

**Issue Type**: Story  
**Priority**: High  
**Component**: Codespaces Provider, Codespaces RPC API, Credential Registry  
**Labels**: codespaces, provider, rpc, credentials, delete, cleanup  
**Epic**: Multi-Provider VM Orchestration  
**Related**: [LAB-014 (`POST /api/v1/rpc/:action` & `ensure`)](file:///config/workspace/play-with-docker/ai/LAB-014_codespaces_rpc/spec.md), [LAB-015 (`POST /api/v1/rpc/list`)](file:///config/workspace/play-with-docker/ai/LAB-015_codespaces_rpc_list/spec.md)

## User Story

**As an** API client managing registered GitHub Codespaces credentials  
**I want** to call `POST /api/v1/rpc/delete` with `provider: "codespaces"` and a `target` (`"<codespace-name>"`, `"first"`, or `"all"`), optionally scoping `"all"` by providing `X-Codespaces-Credentials` (or `credentialRef`)
**So that** I can safely delete a specific inactive Codespace, delete the first Codespace on a credential if inactive, or clean all stopped (inactive) Codespaces (either across all `codespaces` rows in the `vps` registry or scoped strictly to a single credential when specified) without ever deleting an active Codespace.

## Background

[LAB-014](file:///config/workspace/play-with-docker/ai/LAB-014_codespaces_rpc/spec.md) and [LAB-015](file:///config/workspace/play-with-docker/ai/LAB-015_codespaces_rpc_list/spec.md) established the allowlisted RPC router `POST /api/v1/rpc/:action` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js) (behind `requireServerToken` in [src/server.js](file:///config/workspace/play-with-docker/src/server.js)):

- Currently, `ACTIONS` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js) supports `'ensure'` and `'list'`. Calling `POST /api/v1/rpc/delete` (already sketched in [tests/http/LAB-014-codespaces-rpc.http](file:///config/workspace/play-with-docker/tests/http/LAB-014-codespaces-rpc.http#L37-L45)) returns `400 CODESPACES_UNSUPPORTED_ACTION`.
- Normal session termination (`POST /api/v1/sessions/:id/terminate` via `CodespacesProvider.terminateSession`) intentionally **stops** a Codespace (`stopCodespace`) rather than deleting it, leaving stopped Codespaces on GitHub consuming storage quota until retention expires.
- [src/services/providers/codespaces/client.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/client.js) already provides:
  - `getCodespace(token, name, { nocache: true })` (uncached live inspection),
  - `listCodespaces(token)` (live `GET /user/codespaces`), and
  - `deleteCodespace(token, name)` (`DELETE /user/codespaces/{name}` with 429/5xx retry, `read-cache.js` invalidation, and idempotent 404 handling).
- [src/services/providers/codespaces/session-mapper.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/session-mapper.js) maps raw GitHub Codespace states via `mapState(state)` (`Available`/`Awaiting`/`Exporting` → `'RUNNING'`, `Starting` → `'STARTING'`, `ShuttingDown` → `'STOPPING'`, `Shutdown`/`Archived`/`Unavailable`/`Moved` → `'STOPPED'`, `Created`/`Provisioning`/`Queued`/`Unknown`/`Updating`/`Rebuilding` → `'PENDING'`, `Failed` → `'FAILED'`, `Deleted` → `'TERMINATED'`).
- [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js) already implements `withCredentialLock`, `formatCodespaceMetadata`, `redactTokensFromMessage`, and `invalidateCache(cacheKey('codespaces', credentialFingerprint))` ([src/services/status-cache.js](file:///config/workspace/play-with-docker/src/services/status-cache.js)).
- [src/services/db-credentials-loader.js](file:///config/workspace/play-with-docker/src/services/db-credentials-loader.js) resolves DB-registered credentials (`vps` table in [src/db/db.js](file:///config/workspace/play-with-docker/src/db/db.js)) via `loadCredentialByRef('codespaces', name)`.

## Example Flow

### 1. Delete a specific Codespace by name (`target: "<name>"`)

1. Client sends:
   ```http
   POST {{baseUrl}}/rpc/delete
   Content-Type: application/json
   X-Server-Token: {{serverToken}}
   X-Codespaces-Credentials: {{codespacesCredentialRef}}

   {
     "provider": "codespaces",
     "target": "fictional-broccoli-rrgwj7gvj76cvp9"
   }
   ```
2. `POST /api/v1/rpc/:action` matches `action = "delete"` in `ACTIONS`, verifies `req.body?.provider === "codespaces"`, extracts `credentialRef` (header `X-Codespaces-Credentials` or `req.body.credentialRef`), and delegates to `CodespacesProvider.deleteCodespaces({ ...(req.body || {}), credentialRef })`.
3. `CodespacesProvider` resolves the GitHub token strictly from `vps` via `loadCredentialByRef('codespaces', credentialRef)` and acquires `withCredentialLock`.
4. It fetches live Codespace metadata via `githubClient.getCodespace(token, target, { nocache: true })` and verifies that the Codespace is inactive (`mapState(space.state) === 'STOPPED'` and no active non-stopped `sessions` row is using it).
5. If active, it refuses deletion with `409 CODESPACES_NOT_INACTIVE`. If inactive, it calls `githubClient.deleteCodespace(token, space.name)`, transitions any matching local `STOPPED` `sessions` row for that `providerSessionId` to `'TERMINATED'`, invalidates `status-cache.js` for `('codespaces', credentialFingerprint)`, and returns `200 OK` with `deleted: true`.

### 2. Delete the first Codespace on a credential (`target: "first"`)

1. Client sends `POST {{baseUrl}}/rpc/delete` with `X-Codespaces-Credentials: {{codespacesCredentialRef}}` and `{ "provider": "codespaces", "target": "first" }`.
2. After loading the credential from `vps` and acquiring `withCredentialLock`, `CodespacesProvider` fetches the live list via `githubClient.listCodespaces(token)`.
3. If the list is empty (`[]`), it returns `200 OK` with `deleted: false`, `reason: "NO_CODESPACES"`, and `codespace: null`.
4. Otherwise it inspects `items[0]` (`firstSpace`). If `firstSpace` is not inactive, it refuses deletion with `409 CODESPACES_NOT_INACTIVE` (without falling through to `items[1]`). If `firstSpace` is inactive, it calls `githubClient.deleteCodespace(token, firstSpace.name)`, marks any matching local `STOPPED` `sessions` row `'TERMINATED'`, invalidates `status-cache.js`, and returns `200 OK` with `deleted: true` and `codespace: formatCodespaceMetadata(firstSpace)`.

### 3. Delete all stopped (inactive) Codespaces across all `codespaces` VPS rows, or scoped to a single credential (`target: "all"`)

1. Client sends `POST {{baseUrl}}/rpc/delete` with `X-Server-Token: {{serverToken}}` and `{ "provider": "codespaces", "target": "all" }`:
   - If `X-Codespaces-Credentials` (or `credentialRef`) is provided: the operation scopes strictly to that single specified credential row in `vps` (`WHERE provider = 'codespaces' AND name = ?`). If the credential is not registered in `vps`, it fails with `404 VPS_NOT_FOUND`.
   - If `X-Codespaces-Credentials` (or `credentialRef`) is omitted: the sweep queries PostgreSQL for all rows in `vps` where `provider = 'codespaces'`.
2. `CodespacesProvider` queries PostgreSQL for the target rows in `vps`.
3. Using bounded concurrency (e.g. `mapWithConcurrency(..., 4, ...)` from [src/utils/async-helpers.js](file:///config/workspace/play-with-docker/src/utils/async-helpers.js)), for each `vps` row it loads the credential via `loadCredentialByRef('codespaces', row.name)`, acquires `withCredentialLock`, and calls `githubClient.listCodespaces(token)`.
4. Only Codespaces verified as inactive (`mapState(space.state) === 'STOPPED'` and not backing an active non-stopped `sessions` row) are deleted via `githubClient.deleteCodespace(token, space.name)` (and any matching local `STOPPED` `sessions` row is marked `'TERMINATED'`); active Codespaces are skipped and reported in `skipped`.
5. For every `vps` row where at least one Codespace was deleted, `status-cache.js` is invalidated for `('codespaces', row.credentialFingerprint)`.
6. Per-VPS or per-Codespace errors (invalid token, suspended account, rate limit, etc.) are captured in that VPS entry's `errors` with tokens redacted without aborting remaining VPS rows, and the endpoint returns `200 OK` with the aggregated `summary` (`vpsProcessed`, `vpsSucceeded`, `vpsPartial`, `vpsFailed`, `totalInspected`, `deletedCount`, `skippedCount`, `errorCount`) and per-VPS `results`.

## Scope

- Register `'delete'` in the explicit `ACTIONS` allowlist `Map` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js) (updating `supportedActions` to `['ensure', 'list', 'delete']`).
- Implement `CodespacesProvider.deleteCodespaces(options)` in [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js) supporting all three `target` modes:
  - named Codespace (`"<codespace-name>"`),
  - `"first"` (the first Codespace returned by GitHub for the specified credential), and
  - `"all"` (every stopped/inactive Codespace across every `vps` row where `provider = 'codespaces'`, or scoped strictly to a single credential account if `X-Codespaces-Credentials` / `credentialRef` is provided).
- Enforce the inactive-only safety guard across **all three** `target` modes so running, starting, pending, or stopping Codespaces are never deleted.
- Resolve all credentials strictly from the `vps` database table via `loadCredentialByRef('codespaces', name)` (no fallback to filesystem, S3, or `process.env.GH_TOKEN`).
- Acquire `withCredentialLock` per credential before inspecting and deleting Codespaces, reconcile any local `STOPPED` `sessions` row for the deleted `providerSessionId` to `'TERMINATED'` (matching `codespaces` terminal-retention semantics in `src/routes/sessions.js`), and invalidate `status-cache.js` (`invalidateCache(cacheKey('codespaces', credentialFingerprint))`) whenever a Codespace is deleted.
- Reuse `mapErrorToHttp` ([src/utils/http-helpers.js](file:///config/workspace/play-with-docker/src/utils/http-helpers.js)), `formatCodespaceMetadata`, and `redactTokensFromMessage`, ensuring GitHub tokens never appear in responses or logs.
- Add route and provider unit tests, update `supportedActions` assertions in [tests/codespaces-rpc-route.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-route.test.js), finalize the `delete` requests in [tests/http/LAB-014-codespaces-rpc.http](file:///config/workspace/play-with-docker/tests/http/LAB-014-codespaces-rpc.http) (or a dedicated `LAB-016` HTTP file), and update [ai/project-overview.md](file:///config/workspace/play-with-docker/ai/project-overview.md) and [README.md](file:///config/workspace/play-with-docker/README.md).

## Out of Scope

- Force-deleting active/running/starting/pending/stopping Codespaces (`force: true` or auto-stopping before delete).
- Implementing other future RPC actions (`start`, `stop`, etc.).
- Changing `POST /api/v1/rpc/ensure`, `POST /api/v1/rpc/list`, `POST /api/v1/sessions`, `CodespacesProvider.terminateSession`, or `BaseProvider`.
- Creating or hard-deleting rows in the `sessions` table, or mutating active (`RUNNING`, `STARTING`, `PENDING`, `STOPPING`) session rows.
- Targeting a Codespace literally named `"first"` or `"all"` by name (`"first"` and `"all"` are explicitly reserved selector keywords).
- Directly rewriting `vps.status` JSONB in PostgreSQL (callers refresh persisted VPS status via `POST /api/v1/vps/status/refresh`; the RPC invalidates the in-memory `status-cache.js` entry as in LAB-014).
- Multi-page pagination beyond `githubClient.listCodespaces(token)`'s single-page GitHub response (up to 30 items per account).

## Functional Requirements

### FR-1: Register `delete` in `POST /api/v1/rpc/:action`

- Add `'delete'` to the `ACTIONS` `Map` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js).
- Preserve existing route validation order:
  1. `requireServerToken` middleware protects `/api/v1/rpc` (`401` on missing/invalid server token).
  2. Unknown `:action` fails immediately with `400 CODESPACES_UNSUPPORTED_ACTION` and `details: { action, supportedActions: ['ensure', 'list', 'delete'] }`.
  3. Missing or non-`'codespaces'` `req.body?.provider` fails with `400 CODESPACES_INVALID_PROVIDER` before credential lookup.
- Credential extraction for `delete`:
  - Extract optional `credentialRef` via `getCodespacesCredentialRef(req)` (preferring `x-codespaces-credentials` header, then `req.body.credentialRef`).
  - Do **not** reject a missing `credentialRef` at the route level before inspecting `target`, because `target: "all"` can operate across all `codespaces` rows in `vps` when `credentialRef` is omitted.
  - Forward `{ ...(req.body || {}), credentialRef }` to `provider.deleteCodespaces(payload)` and respond with `200 OK`:
    `{ action: 'delete', provider: 'codespaces', ...result }`.
- Forward all thrown errors through `mapErrorToHttp(res, error, 'Codespaces RPC action failed')`.

### FR-2: Validate `target` and conditional `credentialRef`

- Validate `options.target` upfront in `CodespacesProvider.deleteCodespaces(options)`:
  - `target` must be a non-empty string after trimming. Missing, non-string, or whitespace-only `target` throws `ProviderError` (`400 CODESPACES_INVALID_TARGET`).
  - Normalize `trimmedTarget = options.target.trim()`.
  - **`"first"` and `"all"` are explicitly reserved selector keywords** (exact match on `trimmedTarget`):
    - If `trimmedTarget === 'first'`: mode is **`first`**.
    - Else if `trimmedTarget === 'all'`: mode is **`all`**.
    - Else: mode is **`named`**, and `trimmedTarget` must match `/^[a-zA-Z0-9_-]+$/` with length `<= 128` (rejecting slashes, spaces, `..`, query strings, or control characters with `400 CODESPACES_INVALID_TARGET`). Because `"first"` and `"all"` are reserved selectors, a Codespace literally named `"first"` or `"all"` cannot be addressed as a `named` target via this endpoint.
- Conditional `credentialRef` validation:
  - When mode is **`named`** or **`first`**, `credentialRef` must be a non-empty string (`401 CODESPACES_NO_CREDENTIAL` if missing/blank).
  - When mode is **`all`**, `credentialRef` is **optional**:
    - If provided (`X-Codespaces-Credentials` header or body `credentialRef`), deletion is scoped strictly to that single specified credential account. If the credential is not registered in `vps`, it throws `ProviderError` (`404 VPS_NOT_FOUND`).
    - If omitted / null / blank, deletion sweeps across every `vps` row where `provider = 'codespaces'`.
    - A non-string `credentialRef` is rejected with `400 VPS_INVALID_PARAM`; malformed input must not broaden a scoped deletion into an account-wide sweep.
- Strict DB-only credential resolution:
  - Single-credential modes (`named`, `first`) call `loadCredentialByRef('codespaces', credentialRef.trim())` (`404 VPS_NOT_FOUND` if missing; `400 VPS_CONTENT_INVALID` / `400 CODESPACES_NO_CREDENTIAL` if malformed).
  - `all` mode selects only `name` from matching `vps` rows (`WHERE provider = 'codespaces'`, and `AND name = ?` if `credentialRef` is provided; ordered by `createdat`, then `id`) and resolves each row's token and fingerprint via `loadCredentialByRef('codespaces', row.name)`.
  - Never fall back to filesystem (`credentials-loader.js`), S3, or `process.env.GH_TOKEN` / `process.env.GITHUB_TOKEN`.
  - Never expose `credentialcontent` or GitHub tokens in API responses, error details, or logs.

### FR-3: Inactive-only safety rule & local `sessions` reconciliation

A Codespace is eligible for deletion **only** when **both** of the following checks confirm it is inactive:

1. **Live GitHub state is stopped/inactive**:
   - Inspect live uncached state from GitHub (`githubClient.getCodespace(token, name, { nocache: true })` for `named`, or `githubClient.listCodespaces(token)` for `first` and `all`).
   - Compute `const status = mapState(space.state)` via [src/services/providers/codespaces/session-mapper.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/session-mapper.js).
   - A Codespace is considered **inactive (stopped)** only when `status === 'STOPPED'` (GitHub states `Shutdown`, `Archived`, `Unavailable`, `Moved`).
   - Any Codespace whose mapped status is `'RUNNING'` (`Available`, `Awaiting`, `Exporting`), `'STARTING'` (`Starting`), `'STOPPING'` (`ShuttingDown`), `'PENDING'` (`Created`, `Provisioning`, `Queued`, `Unknown`, `Updating`, `Rebuilding`), `'FAILED'`, or `'TERMINATED'` is **not** deleted by the `STOPPED` check (and specifically active states `RUNNING`, `STARTING`, `STOPPING`, `PENDING` must never be deleted).
2. **Local active-session guard (`sessions` table)**:
   - Query `sessions` for any row matching `provider = 'codespaces'` and `providerSessionId = space.name` (and `credentialFingerprint` when available) whose status is actively non-stopped: `UPPER(COALESCE(status, '')) NOT IN ('STOPPED', 'TERMINATED', 'DELETED', 'FAILED')` (i.e., local status is `RUNNING`, `STARTING`, `PENDING`, `STOPPING`, or null/unknown).
   - If such an active local session row exists, treat the Codespace as **active** and do **not** delete it, even if GitHub briefly reports a transitional or stale state.
3. **Post-delete reconciliation of local `STOPPED` `sessions` rows**:
   - In [src/db/db.js](file:///config/workspace/play-with-docker/src/db/db.js) (`idx_sessions_codespaces_active_token`) and [src/services/session-in-use.js](file:///config/workspace/play-with-docker/src/services/session-in-use.js) (`TERMINAL_SESSION_STATUSES.codespaces = ['TERMINATED', 'FAILED']`), a local `STOPPED` session row still counts as occupying the credential (`sessionActive = true`) until transitioned to `'TERMINATED'`.
   - Therefore, immediately after `githubClient.deleteCodespace(token, space.name)` succeeds, `deleteCodespaces` **must** update any matching local `STOPPED` session row(s) to `'TERMINATED'` (matching the retention convention in [src/routes/sessions.js](file:///config/workspace/play-with-docker/src/routes/sessions.js#L509-L510)):
     ```sql
     UPDATE sessions
     SET status = 'TERMINATED'
     WHERE provider = 'codespaces'
       AND providerSessionId = ?
       AND UPPER(COALESCE(status, '')) = 'STOPPED'
       AND (?::text IS NULL OR credentialFingerprint = ?::text)
     ```
   - This frees the credential for future `POST /api/v1/vps/available-credential` selection and `POST /api/v1/sessions` adoption after `POST /api/v1/rpc/ensure`, while leaving `RUNNING`/`STARTING`/`PENDING`/`STOPPING` rows untouched (blocked by step 2) and already-terminal (`TERMINATED`/`FAILED`/`DELETED`) rows untouched.

### FR-4: Execution semantics per `target` mode

- **Locking**: Every credential inspection + deletion + local `STOPPED` session reconciliation step runs inside `withCredentialLock(\`codespaces:${credentialFingerprint || credentialRef}\`, ...)` so concurrent `ensure` and `delete` operations on the same credential serialize cleanly.
- **Mode `named` (`target = "<codespace-name>"`)**:
  - Call `githubClient.getCodespace(token, trimmedTarget, { nocache: true })` (propagating `404 CODESPACES_NOT_FOUND` if the Codespace does not exist on that account).
  - Verify inactivity per FR-3. If active, throw `ProviderError` (`409 CODESPACES_NOT_INACTIVE`) with `details: { target: trimmedTarget, state: space.state, status: mapState(space.state), reason }`.
  - If inactive, call `githubClient.deleteCodespace(token, space.name)`, then attempt to reconcile any matching local `STOPPED` `sessions` rows to `'TERMINATED'`. If reconciliation fails after GitHub deletion succeeds, log a warning with the error message passed through `redactTokensFromMessage`, and still return `200 OK` with `deleted: true`, `codespace: formatCodespaceMetadata(space)`, and a `warnings` array containing `{ scope: 'session-sync', code, message }`. If reconciliation succeeds, return `warnings: []`. In either case, invalidate `status-cache.js` for `('codespaces', credentialFingerprint)`; the remote deletion remains successful and is not retried or rolled back.
- **Mode `first` (`target = "first"`)**:
  - Call `githubClient.listCodespaces(token)`.
  - If `items.length === 0`, return `200 OK` with `{ credentialRef, target: 'first', deleted: false, reason: 'NO_CODESPACES', codespace: null }` without calling `deleteCodespace`.
  - Inspect `items[0]` specifically (do **not** skip to `items[1]` if `items[0]` is active).
  - Verify inactivity of `items[0]` per FR-3. If active, throw `ProviderError` (`409 CODESPACES_NOT_INACTIVE`) with `details: { target: 'first', name: items[0].name, state: items[0].state, status: mapState(items[0].state), reason }`.
  - If inactive, call `githubClient.deleteCodespace(token, items[0].name)`, then attempt to reconcile any matching local `STOPPED` `sessions` rows to `'TERMINATED'`. If reconciliation fails after GitHub deletion succeeds, log a warning with the error message passed through `redactTokensFromMessage`, and still return `200 OK` with `deleted: true`, `codespace: formatCodespaceMetadata(items[0])`, and a `warnings` array containing `{ scope: 'session-sync', code, message }`. If reconciliation succeeds, return `warnings: []`. In either case, invalidate `status-cache.js` for `('codespaces', credentialFingerprint)`; the remote deletion remains successful and is not retried or rolled back.
- **Mode `all` (`target = "all"`)**:
  - If `credentialRef` is provided, query `SELECT name FROM vps WHERE provider = 'codespaces' AND name = ? ORDER BY createdat ASC, id ASC`. If no row matches, throw `ProviderError` (`404 VPS_NOT_FOUND`).
  - If `credentialRef` is omitted, query all `vps` rows with `provider = 'codespaces'` (`SELECT name FROM vps WHERE provider = 'codespaces' ORDER BY createdat ASC, id ASC`). If none exist, return `200 OK` with zeroed `summary` and `results: []`.
  - Process matched row(s) with bounded concurrency (`mapWithConcurrency(rows, 4, ...)`), acquiring `withCredentialLock` per row.
  - For each row, initialize `{ credentialRef: row.name, status: 'ok', deleted: [], skipped: [], errors: [] }`:
    - Load token via `loadCredentialByRef('codespaces', row.name)` and fetch `githubClient.listCodespaces(token)`.
    - If loading credentials, acquiring the lock, or calling `listCodespaces` throws (e.g., `401 CODESPACES_TOKEN_INVALID`, `403 CODESPACES_ACCOUNT_SUSPENDED`, `429 CODESPACES_RATE_LIMIT_EXCEEDED`, `400 VPS_CONTENT_INVALID`), push `{ scope: 'vps', name: null, code, message: redactTokensFromMessage(err.message) }` into `errors` and set `status: 'failed'` (no Codespaces inspected for this row).
    - Otherwise, for each `space` returned by `listCodespaces`:
      - Check inactivity per FR-3. If checking the local `sessions` guard throws, push `{ scope: 'codespace', name: space.name, code, message }` into `errors` and skip deletion for safety.
      - If not eligible (GitHub state not `STOPPED` or active local session row), push `{ name: space.name, state: space.state, status: mapState(space.state), reason }` into `skipped` (where `reason` is `'CODESPACE_ACTIVE'` for `RUNNING`/`STARTING`/`STOPPING`/`PENDING`, `'CODESPACE_NOT_STOPPED'` for `FAILED`/`TERMINATED`, or `'SESSION_ACTIVE'` when blocked by an active local `sessions` row).
      - If inactive, call `githubClient.deleteCodespace(token, space.name)`. On error, push `{ scope: 'codespace', name: space.name, code, message: redactTokensFromMessage(err.message) }` into `errors`. On success, push `formatCodespaceMetadata(space)` into `deleted`, and reconcile matching local `STOPPED` `sessions` rows to `'TERMINATED'` (if local DB reconciliation fails after remote deletion, log a redacted warning and push `{ scope: 'session-sync', name: space.name, code, message }` into `errors` without removing the item from `deleted`).
    - Invalidate `status-cache.js` (`invalidateCache(cacheKey('codespaces', row.credentialFingerprint))`) if `deleted.length > 0`.
  - **Deterministic per-VPS `status` classification**:
    - `'ok'`: `errors.length === 0` (including rows with `0` Codespaces or only `skipped` active Codespaces).
    - `'partial'`: `errors.length > 0` **and** (`deleted.length > 0 || skipped.length > 0`) (the account was listed and at least one Codespace was deleted or safely skipped, while at least one Codespace delete or `session-sync` failed).
    - `'failed'`: `errors.length > 0` **and** `deleted.length === 0` **and** `skipped.length === 0` (either a `scope: 'vps'` failure prevented listing, or every inspected Codespace failed deletion).
  - **Deterministic `summary` aggregation** across `results`:
    - `vpsProcessed = results.length`
    - `vpsSucceeded` = count of `results` with `status === 'ok'`
    - `vpsPartial` = count of `results` with `status === 'partial'`
    - `vpsFailed` = count of `results` with `status === 'failed'` (invariant: `vpsSucceeded + vpsPartial + vpsFailed === vpsProcessed`)
    - `totalInspected` = sum across `results` of `(r.deleted.length + r.skipped.length + count(r.errors where scope === 'codespace'))` (`0` for `scope: 'vps'` failures; `session-sync` errors occur on already-deleted items so they are not double-counted in `totalInspected`)
    - `deletedCount` = sum across `results` of `r.deleted.length`
    - `skippedCount` = sum across `results` of `r.skipped.length`
    - `errorCount` = sum across `results` of `r.errors.length` (counts all `vps`, `codespace`, and `session-sync` errors).
  - Return `200 OK` with `{ target: 'all', summary, results }`.

### FR-5: Error Handling & Token Redaction

- Wrap single-credential errors with `redactTokensFromMessage` on `error.message` **and** sanitize `error.details` (recursively redacting string values with `redactTokensFromMessage` and redacting/omitting sensitive keys such as `token`, `authorization`, `headers`, or `credentialContent`, while preserving structured `ProviderError` codes, HTTP statuses, and known-safe fields like `target`, `name`, `state`, `status`, `reason` — covering `401 CODESPACES_TOKEN_INVALID`, `403 CODESPACES_ACCOUNT_SUSPENDED`, `403 CODESPACES_TOKEN_INSUFFICIENT_SCOPE`, `404 VPS_NOT_FOUND`, `404 CODESPACES_NOT_FOUND`, `409 CODESPACES_NOT_INACTIVE`, `429 CODESPACES_RATE_LIMIT_EXCEEDED`, `502 CODESPACES_API_ERROR`).
- Never log raw tokens, `credentialcontent`, or unredacted upstream error messages or diagnostic details.

## Acceptance Criteria

1. `POST /api/v1/rpc/delete` requires valid server token auth (`requireServerToken`); missing or invalid server tokens return `401`.
2. `POST /api/v1/rpc/:action` accepts `'ensure'`, `'list'`, and `'delete'`; unsupported actions (and `Object.prototype` property names) return `400 CODESPACES_UNSUPPORTED_ACTION` with `details.supportedActions` equal to `['ensure', 'list', 'delete']`.
3. `POST /api/v1/rpc/delete` requires `provider: "codespaces"`; missing or unsupported `provider` returns `400 CODESPACES_INVALID_PROVIDER` before credential lookup.
4. Missing, non-string, blank, or invalidly formatted `target` returns `400 CODESPACES_INVALID_TARGET` before credential lookup or GitHub API calls; `"first"` and `"all"` are strictly reserved selector keywords.
5. When `target` is a Codespace name or `"first"`, `X-Codespaces-Credentials` or body `credentialRef` is required (`401 CODESPACES_NO_CREDENTIAL` if missing/blank; `404 VPS_NOT_FOUND` if unregistered in `vps`).
6. When `target` is `"all"`:
   - `X-Codespaces-Credentials` / `credentialRef` is optional.
   - If provided, the endpoint scopes deletion strictly to that specific credential account (returning `404 VPS_NOT_FOUND` if the credential is not registered in `vps`).
   - If omitted, the endpoint iterates over every `vps` row where `provider = 'codespaces'`.
7. For `target: "<codespace-name>"`:
   - Inspects live uncached state (`getCodespace(..., { nocache: true })`).
   - Returns `404 CODESPACES_NOT_FOUND` if the Codespace does not exist.
   - Returns `409 CODESPACES_NOT_INACTIVE` without deleting if the Codespace is active (on GitHub or via an active non-stopped `sessions` row).
   - Deletes the Codespace via `githubClient.deleteCodespace`, reconciles any matching local `STOPPED` `sessions` row to `'TERMINATED'`, invalidates `status-cache.js`, and returns `200 OK` (`deleted: true`, `warnings: []`, or a redacted `session-sync` warning if local reconciliation fails) when inactive.
8. For `target: "first"`:
   - Fetches live Codespaces (`githubClient.listCodespaces`).
   - Returns `200 OK` with `deleted: false` (`reason: "NO_CODESPACES"`) when the account has zero Codespaces.
   - Inspects `codespaces[0]`: returns `409 CODESPACES_NOT_INACTIVE` without deleting if `codespaces[0]` is active (and never skips to `codespaces[1]`).
   - Deletes `codespaces[0]`, reconciles any matching local `STOPPED` `sessions` row to `'TERMINATED'`, invalidates `status-cache.js`, and returns `200 OK` (`deleted: true`, `warnings: []`, or a redacted `session-sync` warning if local reconciliation fails) when `codespaces[0]` is inactive.
9. For `target: "all"`:
   - Queries `vps` for `provider = 'codespaces'` (scoped by `name = ?` when `credentialRef` is provided, or all rows when omitted).
   - Deletes every stopped (inactive) Codespace across all targeted VPS rows, marks matching local `STOPPED` `sessions` rows `'TERMINATED'`, skips all active Codespaces, invalidates `status-cache.js` for modified credentials, isolates per-VPS/per-Codespace errors with token redaction, and returns `200 OK` with deterministic per-VPS `status` (`'ok' | 'partial' | 'failed'`) and `summary` counts (`vpsSucceeded + vpsPartial + vpsFailed === vpsProcessed`).
10. Credential resolution is strictly DB-only (`loadCredentialByRef` / `vps` table) with no fallback to files, S3, or `process.env.GH_TOKEN`, and all existing `/api/v1/rpc/ensure`, `/api/v1/rpc/list`, `/api/v1/sessions`, and `BaseProvider` behaviors remain unchanged.

## API Contract Proposal

### Endpoint

```http
POST /api/v1/rpc/delete
Content-Type: application/json
X-Server-Token: <SERVER_TOKEN>
X-Codespaces-Credentials: <codespacesCredentialRef>   # Required for named target and "first"; optional for "all"
```

### Request Bodies

**Named target:**
```json
{
  "provider": "codespaces",
  "target": "fictional-broccoli-rrgwj7gvj76cvp9"
}
```

**First Codespace target:**
```json
{
  "provider": "codespaces",
  "target": "first"
}
```

**All stopped Codespaces across all `codespaces` VPS rows (or scoped by credential header/field):**
```json
{
  "provider": "codespaces",
  "target": "all"
}
```

- `provider`: required, must be `"codespaces"`.
- `target`: required non-empty string — `"first"`, `"all"`, or a Codespace name (`[a-zA-Z0-9_-]+`, max 128 chars, excluding the reserved keywords `"first"` and `"all"`).
- `credentialRef`: accepted via `X-Codespaces-Credentials` header or `req.body.credentialRef` (header takes precedence). Required for named targets and `"first"`; optional for `"all"` (when provided for `"all"`, scopes deletion strictly to that credential's account).

### Success Responses (`200 OK`)

**Named target or `"first"` deleted (`deleted: true`):**
```json
{
  "action": "delete",
  "provider": "codespaces",
  "credentialRef": "vm-manager234",
  "target": "fictional-broccoli-rrgwj7gvj76cvp9",
  "deleted": true,
  "warnings": [],
  "codespace": {
    "name": "fictional-broccoli-rrgwj7gvj76cvp9",
    "displayName": "My Codespace",
    "state": "Shutdown",
    "status": "STOPPED",
    "machine": "basicLinux32gb",
    "location": "WestUs2",
    "webIdeUrl": "https://fictional-broccoli-rrgwj7gvj76cvp9.github.dev",
    "sshCommand": "gh codespace ssh -c fictional-broccoli-rrgwj7gvj76cvp9"
  }
}
```

If remote deletion succeeds but local session reconciliation fails, the response remains `200 OK` with `deleted: true` and includes the redacted sync warning, for example `"warnings": [{ "scope": "session-sync", "code": "DB_ERROR", "message": "Session status could not be synchronized" }]`. This communicates that the Codespace is gone while local cleanup needs attention.

**`"first"` when account has zero Codespaces (`deleted: false`):**
```json
{
  "action": "delete",
  "provider": "codespaces",
  "credentialRef": "vm-manager234",
  "target": "first",
  "deleted": false,
  "reason": "NO_CODESPACES",
  "codespace": null
}
```

**`"all"` batch cleanup across every `codespaces` VPS row:**
```json
{
  "action": "delete",
  "provider": "codespaces",
  "target": "all",
  "summary": {
    "vpsProcessed": 2,
    "vpsSucceeded": 2,
    "vpsPartial": 0,
    "vpsFailed": 0,
    "totalInspected": 3,
    "deletedCount": 2,
    "skippedCount": 1,
    "errorCount": 0
  },
  "results": [
    {
      "credentialRef": "vm-manager234",
      "status": "ok",
      "deleted": [
        {
          "name": "fictional-broccoli-rrgwj7gvj76cvp9",
          "displayName": "My Codespace",
          "state": "Shutdown",
          "status": "STOPPED",
          "machine": "basicLinux32gb",
          "location": "WestUs2",
          "webIdeUrl": "https://fictional-broccoli-rrgwj7gvj76cvp9.github.dev",
          "sshCommand": "gh codespace ssh -c fictional-broccoli-rrgwj7gvj76cvp9"
        }
      ],
      "skipped": [
        {
          "name": "active-codespace-xyz",
          "state": "Available",
          "status": "RUNNING",
          "reason": "CODESPACE_ACTIVE"
        }
      ],
      "errors": []
    },
    {
      "credentialRef": "etecnologysys1alwaysdata",
      "status": "ok",
      "deleted": [
        {
          "name": "stopped-codespace-123",
          "displayName": "Stopped VM",
          "state": "Archived",
          "status": "STOPPED",
          "machine": "basicLinux32gb",
          "location": "EastUs",
          "webIdeUrl": "https://stopped-codespace-123.github.dev",
          "sshCommand": "gh codespace ssh -c stopped-codespace-123"
        }
      ],
      "skipped": [],
      "errors": []
    }
  ]
}
```

Each entry in `results[].errors` has the shape `{ "scope": "vps" | "codespace" | "session-sync", "name": string | null, "code": string, "message": string }`. Per-VPS `status` is `'ok'` (`errors.length === 0`), `'partial'` (`errors.length > 0` and `deleted.length > 0 || skipped.length > 0`), or `'failed'` (`errors.length > 0` and `deleted.length === 0` and `skipped.length === 0`).

### Error Responses

| Scenario | HTTP Status | `code` |
|---|---|---|
| Missing/invalid server token | `401` | — (`requireServerToken`) |
| Unknown `:action` | `400` | `CODESPACES_UNSUPPORTED_ACTION` |
| Missing/unsupported `provider` | `400` | `CODESPACES_INVALID_PROVIDER` |
| Missing/blank/invalid `target` | `400` | `CODESPACES_INVALID_TARGET` |
| Missing/blank `credentialRef` (for named or `"first"`) | `401` | `CODESPACES_NO_CREDENTIAL` |
| Non-string `credentialRef` | `400` | `VPS_INVALID_PARAM` |
| Malformed credential content stored in `vps` | `400` | `VPS_CONTENT_INVALID` / `CODESPACES_NO_CREDENTIAL` |
| Unregistered credential in `vps` | `404` | `VPS_NOT_FOUND` |
| Named Codespace not found on GitHub | `404` | `CODESPACES_NOT_FOUND` |
| Target Codespace is active / not inactive (for named or `"first"`) | `409` | `CODESPACES_NOT_INACTIVE` |
| Invalid/expired GitHub token (single-credential mode) | `401` | `CODESPACES_TOKEN_INVALID` |
| Suspended GitHub account (single-credential mode) | `403` | `CODESPACES_ACCOUNT_SUSPENDED` |
| Insufficient token scope (single-credential mode) | `403` | `CODESPACES_TOKEN_INSUFFICIENT_SCOPE` |
| GitHub rate limit exceeded (single-credential mode) | `429` | `CODESPACES_RATE_LIMIT_EXCEEDED` |
| Upstream GitHub API failure (single-credential mode) | `502` | `CODESPACES_API_ERROR` |

## Architecture Notes

- [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js):
  - Register `'delete'` in `ACTIONS` `Map`, using `getCodespacesCredentialRef(req)` (not `requireCodespacesCredentialRef(req)` at route dispatch) so `target: "all"` works without `X-Codespaces-Credentials`, while delegating credential requirement checks for non-`"all"` targets cleanly.
  - Return HTTP `200` with `{ action: 'delete', provider: 'codespaces', ...result }`.
- [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js):
  - Add `async deleteCodespaces(options = {})` and focused private helpers (e.g., target parser/validator, inactivity classifier `isCodespaceInactive` + local `sessions` active check, single-credential delete helper, and `all`-VPS batch helper).
  - Reuse `loadCredentialByRef('codespaces', ...)`, `withCredentialLock`, `githubClient.getCodespace(..., { nocache: true })`, `githubClient.listCodespaces`, `githubClient.deleteCodespace`, `mapState`, `formatCodespaceMetadata`, `invalidateCache(cacheKey('codespaces', credentialFingerprint))`, `mapWithConcurrency`, and `redactTokensFromMessage`.
- [src/services/providers/base-provider.js](file:///config/workspace/play-with-docker/src/services/providers/base-provider.js):
  - No changes required (`deleteCodespaces` is a Codespaces-specific RPC method on `CodespacesProvider`).
- [src/services/providers/codespaces/client.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/client.js):
  - Reuse existing `getCodespace`, `listCodespaces`, and `deleteCodespace` directly.
- Tests & Docs:
  - Update [tests/codespaces-rpc-route.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-route.test.js) (`supportedActions` expectation `['ensure', 'list', 'delete']`, plus route tests for `POST /api/v1/rpc/delete` across `named`, `first`, and `all`).
  - Add provider unit tests in [tests/codespaces-rpc-provider.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-provider.test.js) covering `deleteCodespaces` (`named` inactive vs active vs 404, `first` inactive vs active vs empty `[]`, `all` across multiple `vps` rows with active skipping, `ok`/`partial`/`failed` status + `summary` invariants, DB active-session guard, local `STOPPED` → `'TERMINATED'` reconciliation, `status-cache` invalidation, per-VPS error isolation, and token redaction).
  - Update [tests/http/LAB-014-codespaces-rpc.http](file:///config/workspace/play-with-docker/tests/http/LAB-014-codespaces-rpc.http) (or add `tests/http/LAB-016-codespaces-rpc-delete.http`) with named, `"first"`, and `"all"` examples, and update [ai/project-overview.md](file:///config/workspace/play-with-docker/ai/project-overview.md) and [README.md](file:///config/workspace/play-with-docker/README.md).

## Decisions

1. **`FAILED` Codespaces vs strictly `STOPPED`**:
   - **Decided**: Only `mapState(space.state) === 'STOPPED'` (`Shutdown`, `Archived`, `Unavailable`, `Moved`) is deletable. GitHub `Failed` (`mapState === 'FAILED'`) remains protected as not stopped.
2. **Local `STOPPED` `sessions` rows reconciled to `'TERMINATED'` (Decided)**:
   - **Resolved**: Because `idx_sessions_codespaces_active_token` ([src/db/db.js](file:///config/workspace/play-with-docker/src/db/db.js)) and [src/services/session-in-use.js](file:///config/workspace/play-with-docker/src/services/session-in-use.js) treat `STOPPED` rows as non-terminal (`sessionActive = true`), `deleteCodespaces` reconciles matching local `STOPPED` `sessions` rows to `'TERMINATED'` immediately after `githubClient.deleteCodespace` succeeds. Active rows (`RUNNING`, `STARTING`, `PENDING`, `STOPPING`) remain blocked by the FR-3 guard and are never mutated.
3. **Empty account on `target: "first"` (`200` `deleted: false` vs `404 CODESPACES_NOT_FOUND`)**:
   - **Decided**: Return `200 OK` with `{ deleted: false, reason: 'NO_CODESPACES', codespace: null }` for an empty list; an explicitly named target that does not exist returns `404 CODESPACES_NOT_FOUND`.
   - **Clarification**: `"first"` inspects `items[0]` only and never searches for the first stopped Codespace.
4. **Reserved target keywords `"first"` and `"all"` (Decided)**:
   - **Resolved**: `"first"` and `"all"` are explicitly reserved selector keywords; named targets cannot use those exact strings.
5. **Rate limits during `target: "all"` across many VPS rows**:
   - Processing `vps` rows with bounded concurrency (`4`) and relying on `githubClient`'s built-in `429` retry/backoff mitigates bursts; per-row error isolation ensures one rate-limited or invalid credential does not fail the entire sweep.

## Implementation Checklist

- [x] Register `'delete'` in `ACTIONS` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js) with optional `credentialRef` extraction at the route level so `target: "all"` does not require `X-Codespaces-Credentials`.
- [x] Implement `CodespacesProvider.deleteCodespaces(options)` in [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js) supporting `named` (excluding reserved `"first"`/`"all"`), `"first"`, and `"all"` targets, strict DB credential resolution, `withCredentialLock`, inactive-only verification (GitHub `STOPPED` + local `sessions` active check), local `STOPPED` → `'TERMINATED'` reconciliation, `status-cache` invalidation, deterministic `ok`/`partial`/`failed` batch reporting, and token redaction.
- [x] Keep `POST /api/v1/rpc/ensure`, `POST /api/v1/rpc/list`, `POST /api/v1/sessions`, and `BaseProvider` unchanged.
- [x] Update [tests/codespaces-rpc-route.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-route.test.js) (`supportedActions` `['ensure', 'list', 'delete']` and route tests for `delete`).
- [x] Add unit tests for `deleteCodespaces` in [tests/codespaces-rpc-provider.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-provider.test.js) covering `named`, `"first"`, `"all"`, active-protection `409`, `404`, `ok`/`partial`/`failed` summary rules, local `STOPPED` → `'TERMINATED'` reconciliation, `status-cache` invalidation, per-VPS error isolation, and token redaction.
- [x] Document `POST {{baseUrl}}/rpc/delete` (`named`, `"first"`, `"all"`) in [tests/http/LAB-016-codespaces-rpc-delete.http](file:///config/workspace/play-with-docker/tests/http/LAB-016-codespaces-rpc-delete.http), [ai/project-overview.md](file:///config/workspace/play-with-docker/ai/project-overview.md), and [README.md](file:///config/workspace/play-with-docker/README.md).
