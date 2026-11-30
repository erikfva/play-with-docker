# LAB-016 Implementation Plan: Codespaces RPC `delete` Action

**Status: Implemented** (2026-11-29; focused RPC tests pass; full suite has unrelated failures)
**Related**: [LAB-016 Spec](file:///config/workspace/play-with-docker/ai/LAB-016_codespaces_rpc_delete/spec.md), [LAB-015 Spec](file:///config/workspace/play-with-docker/ai/LAB-015_codespaces_rpc_list/spec.md), [LAB-014 Spec](file:///config/workspace/play-with-docker/ai/LAB-014_codespaces_rpc/spec.md)

## Goal

Add the `delete` action under `POST /api/v1/rpc/:action` (`POST /api/v1/rpc/delete`) to safely delete inactive (stopped) GitHub Codespaces for a single registered `vps` credential (`target: "<codespace-name>"` or `"first"`), or clean all stopped (inactive) Codespaces across every `vps` row belonging to the `codespaces` provider or scoped strictly to a single credential account if specified (`target: "all"`), while reconciling matching local `STOPPED` `sessions` rows to `'TERMINATED'` and invalidating the status cache.

## Code Reuse & Anti-Duplication Strategy

1. **RPC Route & Parameter Parsing ([src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js))**:
   - Register `'delete'` directly in the existing `ACTIONS` `Map` alongside `'ensure'` and `'list'`.
   - Reuse existing `getCodespacesCredentialRef(req)` for `'delete'` rather than `requireCodespacesCredentialRef(req)` at route dispatch so `target: "all"` works without `X-Codespaces-Credentials` (or forwards it when provided to scope the deletion to that account), while `CodespacesProvider.deleteCodespaces` enforces `401 CODESPACES_NO_CREDENTIAL` whenever `target` is a named Codespace or `"first"`.
   - Keep existing `requireServerToken`, `req.body?.provider === 'codespaces'` validation, `getProvider('codespaces')`, and `mapErrorToHttp` error serialization unchanged. Forward a supplied reference for `target: "all"`; reject non-string references instead of accidentally broadening the sweep.

2. **DB-Only Credential Resolution & Locking**:
   - Reuse `loadCredentialByRef('codespaces', name)` from [src/services/db-credentials-loader.js](file:///config/workspace/play-with-docker/src/services/db-credentials-loader.js) for both single-credential modes (`named`, `first`) and per-row credential loading in `all` mode.
   - Reuse `withCredentialLock` in [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js) so concurrent `ensure` and `delete` operations on the same credential serialize via both the in-process queue and PostgreSQL advisory lock.

3. **GitHub REST Client, State Mapping & Payload Formatting**:
   - Reuse `githubClient.getCodespace(token, name, { nocache: true })`, `githubClient.listCodespaces(token)`, and `githubClient.deleteCodespace(token, name)` from [src/services/providers/codespaces/client.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/client.js).
   - Reuse `mapState` from [src/services/providers/codespaces/session-mapper.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/session-mapper.js) and `formatCodespaceMetadata(space)` from [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js) so deleted Codespace objects match the exact 8-field shape returned by `ensure` and `list`.

4. **Shared Inactivity Guard, Cache Invalidation, Concurrency & Redaction**:
   - Share a single inactivity-check helper and a single delete-and-sync helper across all three `target` modes (`named`, `first`, `all`) so GitHub state checks, local `sessions` active guards, `STOPPED` → `'TERMINATED'` DB reconciliation, and `invalidateCache(cacheKey('codespaces', credentialFingerprint))` ([src/services/status-cache.js](file:///config/workspace/play-with-docker/src/services/status-cache.js)) are never duplicated.
   - Reuse `mapWithConcurrency` from [src/utils/async-helpers.js](file:///config/workspace/play-with-docker/src/utils/async-helpers.js) (concurrency limit `4`, matching [src/services/vps-status-service.js](file:///config/workspace/play-with-docker/src/services/vps-status-service.js)) for `target: "all"`.
   - Reuse `redactTokensFromMessage` and `this.translateError` in [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js), plus a `sanitizeErrorDetails(details)` helper so tokens never leak into error messages, `error.details`, responses, or logs.

---

## Detailed Step-by-Step Plan

### Phase 1: Provider Implementation (`src/services/providers/codespaces-provider.js`)

1. **Import `mapWithConcurrency`**:
   - Add `const { mapWithConcurrency } = require('../../utils/async-helpers');` at the top of `src/services/providers/codespaces-provider.js`.

2. **Add target parsing & validation helper (`parseDeleteTarget(target)`)**:
   - Require `typeof target === 'string'` and `target.trim().length > 0`; otherwise throw `ProviderError` (`400 CODESPACES_INVALID_TARGET`).
   - Normalize `const trimmed = target.trim()`.
   - Explicitly reserve selectors:
     - `trimmed === 'first'` → `{ mode: 'first', target: 'first' }`
     - `trimmed === 'all'` → `{ mode: 'all', target: 'all' }`
   - Otherwise validate named target: must match `/^[a-zA-Z0-9_-]+$/` and `trimmed.length <= 128`; throw `400 CODESPACES_INVALID_TARGET` if invalid. Return `{ mode: 'named', target: trimmed }`.

3. **Add shared inactivity guard helper (`checkCodespaceInactive(space, credentialFingerprint)`)**:
   - Compute `const status = mapState(space.state)`.
   - If `status !== 'STOPPED'`:
     - Determine `reason = ['RUNNING', 'STARTING', 'STOPPING', 'PENDING'].includes(status) ? 'CODESPACE_ACTIVE' : 'CODESPACE_NOT_STOPPED'`.
     - Return `{ inactive: false, status, reason }`.
   - Query `sessions` for any non-stopped local session referencing this Codespace:
     ```sql
     SELECT id, status
     FROM sessions
     WHERE provider = 'codespaces'
       AND providerSessionId = ?
       AND UPPER(COALESCE(status, '')) NOT IN ('STOPPED', 'TERMINATED', 'DELETED', 'FAILED')
       AND (?::text IS NULL OR credentialFingerprint = ?::text)
     LIMIT 1
     ```
     - If a matching row exists, return `{ inactive: false, status, reason: 'SESSION_ACTIVE' }`.
   - Otherwise return `{ inactive: true, status, reason: null }`.
   - Run this query on the PostgreSQL client already holding the credential advisory lock, avoiding a second pool checkout during GitHub calls.

4. **Add shared delete + local session reconciliation helper (`deleteAndReconcileCodespace(token, space, credentialFingerprint)`)**:
   - Call `await githubClient.deleteCodespace(token, space.name)`.
   - If `credentialFingerprint`, invalidate status cache: `invalidateCache(cacheKey('codespaces', credentialFingerprint))`.
   - Attempt local `STOPPED` → `'TERMINATED'` reconciliation:
     ```sql
     UPDATE sessions
     SET status = 'TERMINATED'
     WHERE provider = 'codespaces'
       AND providerSessionId = ?
       AND UPPER(COALESCE(status, '')) = 'STOPPED'
       AND (?::text IS NULL OR credentialFingerprint = ?::text)
     ```
   - Wrap only the DB `UPDATE` in `try/catch`: if it fails, log a warning passing the message through `redactTokensFromMessage` and return `syncError: { scope: 'session-sync', code: err?.code || 'DB_ERROR', message: redactTokensFromMessage(err?.message || 'Session status could not be synchronized') }`.
   - Return `{ codespace: formatCodespaceMetadata(space), syncError: null }` (or the captured `syncError`).
   - Reuse the advisory-lock client for the reconciliation update.

5. **Add `async deleteCodespaces(options = {})` on `CodespacesProvider`**:
   - Parse `const parsed = parseDeleteTarget(options.target)`.
   - If `parsed.mode === 'all'`, return `this._deleteAllStoppedCodespaces(options.credentialRef)`.
   - For `named` / `first`:
     - Validate `options.credentialRef` is a non-empty string (`401 CODESPACES_NO_CREDENTIAL` if missing/blank).
     - Trim `const credentialRef = options.credentialRef.trim()`.
     - Resolve DB credential strictly via `const { token, credentialFingerprint } = await loadCredentialByRef('codespaces', credentialRef)`.
     - Acquire `withCredentialLock(\`codespaces:${credentialFingerprint || credentialRef}\`, async (queryClient) => { ... })`:
       - **`mode === 'named'`**:
         - Fetch live uncached state via `const space = await githubClient.getCodespace(token, parsed.target, { nocache: true })` (naturally propagates `404 CODESPACES_NOT_FOUND`).
         - Run `checkCodespaceInactive(space, credentialFingerprint, queryClient)`. If `!inactive`, throw `ProviderError` (`409 CODESPACES_NOT_INACTIVE`) with `details: { target: parsed.target, state: space.state || null, status, reason }`.
         - Run `deleteAndReconcileCodespace(token, space, credentialFingerprint, true, queryClient)`.
         - Return `{ credentialRef, target: parsed.target, deleted: true, warnings: syncError ? [syncError] : [], codespace }`.
       - **`mode === 'first'`**:
         - Fetch live list via `const spaces = await githubClient.listCodespaces(token)` (`const items = Array.isArray(spaces) ? spaces : []`).
         - If `items.length === 0`, return `{ credentialRef, target: 'first', deleted: false, reason: 'NO_CODESPACES', codespace: null }`.
         - Inspect `const firstSpace = items[0]` only (never skip to `items[1]`).
         - Run `checkCodespaceInactive(firstSpace, credentialFingerprint, queryClient)`. If `!inactive`, throw `ProviderError` (`409 CODESPACES_NOT_INACTIVE`) with `details: { target: 'first', name: firstSpace.name, state: firstSpace.state || null, status, reason }`.
         - Run `deleteAndReconcileCodespace(token, firstSpace, credentialFingerprint, true, queryClient)`.
         - Return `{ credentialRef, target: 'first', deleted: true, warnings: syncError ? [syncError] : [], codespace }`.
     - Catch unexpected errors:
       - If `error instanceof ProviderError`, rethrow a new `ProviderError` with `redactTokensFromMessage(error.message)`, preserving `code` and `statusCode`, and sanitizing `error.details` via `sanitizeErrorDetails(error.details)`.
       - Otherwise translate via `this.translateError(new Error(redactTokensFromMessage(error.message)), 'delete')`.

6. **Add batch helper `_deleteAllStoppedCodespaces(credentialRef)` (and status/summary aggregators)**:
   - Reject a non-string `credentialRef` with `400 VPS_INVALID_PARAM`; treat omitted, `null`, or blank references as an unscoped sweep.
   - If `credentialRef` is a non-empty string after trimming:
     - Query `SELECT name FROM vps WHERE provider = 'codespaces' AND name = ? ORDER BY createdat ASC, id ASC` with `[credentialRef.trim()]`.
     - If no matching row exists, throw `ProviderError` (`404 VPS_NOT_FOUND`).
   - If `credentialRef` is omitted, `null`, or blank:
     - Query `SELECT name FROM vps WHERE provider = 'codespaces' ORDER BY createdat ASC, id ASC`.
     - If `rows.length === 0`, return `{ target: 'all', summary: { vpsProcessed: 0, vpsSucceeded: 0, vpsPartial: 0, vpsFailed: 0, totalInspected: 0, deletedCount: 0, skippedCount: 0, errorCount: 0 }, results: [] }`.
   - Process `rows` with `mapWithConcurrency(rows, 4, async (row) => ...)`:
     - Initialize `{ credentialRef: row.name, status: 'ok', deleted: [], skipped: [], errors: [] }`.
     - In `try/catch`:
       - Load `{ token, credentialFingerprint } = await loadCredentialByRef('codespaces', row.name)`.
       - Inside `withCredentialLock(\`codespaces:${credentialFingerprint || row.name}\`, async (queryClient) => ...)`:
         - `const spaces = await githubClient.listCodespaces(token)`.
         - For each `space` in `Array.isArray(spaces) ? spaces : []`:
           - Evaluate `checkCodespaceInactive(space, credentialFingerprint, queryClient)` inside `try/catch` (if the local `sessions` check throws, push `{ scope: 'codespace', name: space.name, code: err?.code || 'DB_ERROR', message: redactTokensFromMessage(err.message) }` into `errors` and continue).
           - If `!inactive`, push `{ name: space.name, state: space.state || null, status, reason }` into `skipped`.
           - If `inactive`, run `deleteAndReconcileCodespace(token, space, credentialFingerprint, false, queryClient)` inside `try/catch`:
             - On remote delete error: push `{ scope: 'codespace', name: space.name, code: err?.code || 'CODESPACES_API_ERROR', message: redactTokensFromMessage(err.message) }` into `errors`.
             - On remote delete success: push `codespace` into `deleted`; if `syncError` is non-null, push `{ ...syncError, name: space.name }` into `errors`.
         - After the lock callback, invalidate this credential's cache once if `deleted.length > 0`.
     - On VPS-level failure (`loadCredentialByRef`, lock acquisition, or `listCodespaces` throws):
       - Push `{ scope: 'vps', name: null, code: err?.code || 'CODESPACES_API_ERROR', message: redactTokensFromMessage(err.message) }` into `errors`.
     - Compute per-VPS `status`:
       - `'ok'` if `errors.length === 0`
       - `'partial'` if `errors.length > 0 && (deleted.length > 0 || skipped.length > 0)`
       - `'failed'` otherwise (`errors.length > 0 && deleted.length === 0 && skipped.length === 0`)
     - Note: because `mapWithConcurrency` preserves input `rows` order in `settled`, unwrap `r.value` directly (all per-VPS errors are caught inside the mapper so each row yields a structured result).
   - Aggregate `summary`:
     - `vpsProcessed = results.length`
     - `vpsSucceeded` / `vpsPartial` / `vpsFailed` counted from `r.status` (`vpsSucceeded + vpsPartial + vpsFailed === vpsProcessed`)
     - `totalInspected = sum(r.deleted.length + r.skipped.length + r.errors.filter(e => e.scope === 'codespace').length)`
     - `deletedCount = sum(r.deleted.length)`
     - `skippedCount = sum(r.skipped.length)`
     - `errorCount = sum(r.errors.length)`
   - Return `{ target: 'all', summary, results }`.

---

### Phase 2: Route Registration (`src/routes/codespaces-rpc.js`)

1. **Register `'delete'` in `ACTIONS` `Map`**:
   ```js
   [
     'delete',
     async (provider, req) => {
       const credentialRef = getCodespacesCredentialRef(req);
       const payload = {
         ...(req.body || {}),
         credentialRef
       };
       const result = await provider.deleteCodespaces(payload);
       return {
         statusCode: 200,
         data: {
           action: 'delete',
           provider: 'codespaces',
           ...result
         }
       };
     }
   ]
   ```
   - Keeps `requireServerToken`, `ACTIONS` allowlist (`['ensure', 'list', 'delete']`), `req.body?.provider === 'codespaces'` validation, and `mapErrorToHttp` intact.
   - Because `getCodespacesCredentialRef(req)` returns `null` when omitted rather than throwing `401`, `target: "all"` sweeps all accounts without a reference and scopes to a single account when one is supplied; reject non-string references with `400 VPS_INVALID_PARAM`. `provider.deleteCodespaces` enforces `401 CODESPACES_NO_CREDENTIAL` for named and `"first"` targets.

---

### Phase 3: Test Suite Updates

1. **Route tests ([tests/codespaces-rpc-route.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-route.test.js))**:
   - Update existing `supportedActions` assertions from `['ensure', 'list']` to `['ensure', 'list', 'delete']`.
   - Add route tests for `POST /api/v1/rpc/delete`:
     - Protected by `requireServerToken` (`401` on missing/invalid token).
     - Rejects missing/unsupported `provider` with `400 CODESPACES_INVALID_PROVIDER`.
     - Forwards `credentialRef` (header precedence over body) and `target` to `provider.deleteCodespaces` and returns `200 OK` with `action: 'delete'`, `provider: 'codespaces'`.
     - Allows `target: 'all'` without `X-Codespaces-Credentials` or body `credentialRef` (`credentialRef: null` forwarded for an all-account sweep) and verifies a supplied credential reference scopes the operation.
     - Rejects a non-string supplied credential reference with `400 VPS_INVALID_PARAM`.
     - Maps `400 CODESPACES_INVALID_TARGET`, `401 CODESPACES_NO_CREDENTIAL`, `404 CODESPACES_NOT_FOUND`, and `409 CODESPACES_NOT_INACTIVE` cleanly via `mapErrorToHttp`.

2. **Provider unit tests ([tests/codespaces-rpc-provider.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-provider.test.js))**:
   - Extend `loadProviderWithMocks` to record `db.get`, `db.run`, and `db.all` queries/params alongside `calls`.
   - Add unit tests for `deleteCodespaces`:
     - **Validation & reservation**: rejects missing, non-string, blank, and invalid-slug `target` (e.g., `'a/b'`, `'../x'`, `'a b'`) with `400 CODESPACES_INVALID_TARGET`; treats `'first'` and `'all'` as reserved selectors; rejects missing/blank `credentialRef` with `401 CODESPACES_NO_CREDENTIAL` for named and `'first'`.
     - **Named target**:
       - Uses `getCodespace(token, name, { nocache: true })`.
       - Propagates `404 CODESPACES_NOT_FOUND`.
       - Rejects active GitHub states (`Available`, `Starting`, `ShuttingDown`, `Provisioning`) and `FAILED`/`TERMINATED` with `409 CODESPACES_NOT_INACTIVE` without calling `deleteCodespace`.
       - Rejects `Shutdown` Codespace when local `sessions` has a non-stopped row (`RUNNING`/`STARTING`/`PENDING`/`STOPPING`) with `409 CODESPACES_NOT_INACTIVE`.
       - Deletes `Shutdown` / `Archived` Codespace, reconciles matching local `STOPPED` `sessions` row to `'TERMINATED'`, invalidates `status-cache`, and returns `{ deleted: true, warnings: [], codespace }`.
       - Returns `deleted: true` with a redacted `session-sync` warning in `warnings` if local DB reconciliation fails after remote deletion.
     - **`"first"` target**:
       - Returns `{ deleted: false, reason: 'NO_CODESPACES', codespace: null }` when `listCodespaces` returns `[]`.
       - Rejects with `409 CODESPACES_NOT_INACTIVE` when `codespaces[0]` is active even if `codespaces[1]` is `Shutdown` (does not skip to index 1).
       - Deletes `codespaces[0]` when inactive, reconciles `STOPPED` local session to `'TERMINATED'`, invalidates `status-cache`, and returns `{ deleted: true, warnings: [], codespace }`.
     - **Provider error & redaction**: verifies `ProviderError` messages and `details` (including upstream `details` with token-bearing diagnostic strings) are sanitized via `redactTokensFromMessage` / `sanitizeErrorDetails` before returning.
     - **`"all"` target**:
       - Queries `vps` for `provider = 'codespaces'`; returns zeroed summary when none exist (or `404 VPS_NOT_FOUND` if a specific `credentialRef` was provided that is not found).
       - Scopes to a single credential row when `credentialRef` is passed, or sweeps across multiple `codespaces` VPS rows when omitted.
       - Deletes all stopped Codespaces, skips active GitHub states (`CODESPACE_ACTIVE`), non-stopped (`CODESPACE_NOT_STOPPED`), and locally active sessions (`SESSION_ACTIVE`), reconciling `STOPPED` → `'TERMINATED'`, and invalidating `status-cache` only for rows with deletions.
       - Verifies per-VPS `status` (`'ok'`, `'partial'`, `'failed'`) and `summary` invariants (`vpsSucceeded + vpsPartial + vpsFailed === vpsProcessed`, `totalInspected`, `deletedCount`, `skippedCount`, `errorCount`), plus token redaction in `errors` and warnings.

---

### Phase 4: Verification, HTTP Requests & Documentation

1. **Run test suite**:
   - Run `node --test tests/codespaces-rpc-route.test.js tests/codespaces-rpc-provider.test.js` and the full repository test suite (`npm test` / `node --test tests/*.test.js`).
2. **Manual HTTP requests**:
   - Update [tests/http/LAB-014-codespaces-rpc.http](file:///config/workspace/play-with-docker/tests/http/LAB-014-codespaces-rpc.http) (or create `tests/http/LAB-016-codespaces-rpc-delete.http`) documenting `POST {{baseUrl}}/rpc/delete` for named target, `"first"`, and `"all"`.
3. **Documentation updates**:
   - Update [ai/project-overview.md](file:///config/workspace/play-with-docker/ai/project-overview.md) Section 8 (Dedicated RPC Endpoint) to include `delete`.
   - Update [README.md](file:///config/workspace/play-with-docker/README.md) Codespaces RPC API section with `POST /api/v1/rpc/delete` examples for named, `"first"`, and `"all"`.

---

## Files to Modify

| File | Changes |
|---|---|
| `src/routes/codespaces-rpc.js` | Register `'delete'` action in `ACTIONS` using optional `getCodespacesCredentialRef(req)` |
| `src/services/providers/codespaces-provider.js` | Add `deleteCodespaces(options)` and shared helpers for target parsing, inactivity guard, delete + `STOPPED` → `'TERMINATED'` reconciliation, `status-cache` invalidation, and `all`-VPS batch sweep |
| `tests/codespaces-rpc-route.test.js` | Update `supportedActions` (`['ensure', 'list', 'delete']`) and add route tests for `POST /api/v1/rpc/delete` |
| `tests/codespaces-rpc-provider.test.js` | Add unit tests for `deleteCodespaces` (`named`, `"first"`, `"all"`, `409` active guard, `STOPPED` reconciliation, batch outcome/summary invariants, cache invalidation, and token redaction) |
| `tests/http/LAB-014-codespaces-rpc.http` | Document/finalize `POST {{baseUrl}}/rpc/delete` requests (`named`, `"first"`, `"all"`) |
| `ai/project-overview.md` | Document `delete` action under Dedicated RPC Endpoint |
| `README.md` | Document `POST /api/v1/rpc/delete` endpoint and target modes |
