# LAB-016 Tasks: Codespaces RPC `delete` Action (`POST /api/v1/rpc/delete`)

**Epic**: Multi-Provider VM Orchestration  
**Related Specs & Plans**: [spec.md](file:///config/workspace/play-with-docker/ai/LAB-016_codespaces_rpc_delete/spec.md), [plan.md](file:///config/workspace/play-with-docker/ai/LAB-016_codespaces_rpc_delete/plan.md)

---

## Task Checklist

### Phase 1: Provider Implementation (`src/services/providers/codespaces-provider.js`)
- [x] **TASK-016-01**: Import `mapWithConcurrency` from `../../utils/async-helpers` and add `parseDeleteTarget(target)` helper in `src/services/providers/codespaces-provider.js`:
  - Reject missing, non-string, or blank `target` with `400 CODESPACES_INVALID_TARGET`.
  - Explicitly reserve `'first'` and `'all'` selector keywords.
  - Validate named targets against `/^[a-zA-Z0-9_-]+$/` (`length <= 128`), throwing `400 CODESPACES_INVALID_TARGET` otherwise.
- [x] **TASK-016-02**: Add `sanitizeErrorDetails(details)` helper in `src/services/providers/codespaces-provider.js` to recursively redact string values via `redactTokensFromMessage` and redact sensitive keys (`token`, `authorization`, `headers`, `credentialContent`) before returning `ProviderError.details`.
- [x] **TASK-016-03**: Add shared `checkCodespaceInactive(space, credentialFingerprint)` helper in `src/services/providers/codespaces-provider.js`:
  - Require `mapState(space.state) === 'STOPPED'` (distinguishing `'CODESPACE_ACTIVE'` for `RUNNING`/`STARTING`/`STOPPING`/`PENDING` vs `'CODESPACE_NOT_STOPPED'` for `FAILED`/`TERMINATED`).
  - Query `sessions` for any non-stopped local row (`provider = 'codespaces'`, `providerSessionId = space.name`, optional `credentialFingerprint` with `?::text` cast, `UPPER(COALESCE(status, '')) NOT IN ('STOPPED', 'TERMINATED', 'DELETED', 'FAILED')`), returning `'SESSION_ACTIVE'` if found.
  - Reuse the advisory-lock PostgreSQL client for this query.
- [x] **TASK-016-04**: Add shared `deleteAndReconcileCodespace(token, space, credentialFingerprint)` helper in `src/services/providers/codespaces-provider.js`:
  - Call `githubClient.deleteCodespace(token, space.name)`.
  - Invalidate `status-cache.js` via `invalidateCache(cacheKey('codespaces', credentialFingerprint))` when `credentialFingerprint` is present.
  - Reconcile matching local `STOPPED` `sessions` rows (`UPPER(COALESCE(status, '')) = 'STOPPED'`) to `'TERMINATED'` (using `?::text` nullable fingerprint filter); on DB error, log redacted warning and return `{ scope: 'session-sync', code, message }` without failing or rolling back the completed remote deletion.
  - Reuse the advisory-lock PostgreSQL client; invalidate the batch cache once per credential after any deletion.
- [x] **TASK-016-05**: Implement `CodespacesProvider.deleteCodespaces(options)` for single-credential modes (`named` and `first`):
  - Validate non-empty `credentialRef` (`401 CODESPACES_NO_CREDENTIAL` on missing/blank).
  - Resolve token strictly via `loadCredentialByRef('codespaces', credentialRef.trim())` (`404 VPS_NOT_FOUND` / `400 VPS_CONTENT_INVALID`).
  - Serialize via `withCredentialLock`.
  - For `named`: fetch live uncached Codespace (`githubClient.getCodespace(token, target, { nocache: true })`), enforce `checkCodespaceInactive` (`409 CODESPACES_NOT_INACTIVE`), delete + reconcile, and return `{ credentialRef, target, deleted: true, warnings, codespace }`.
  - For `first`: fetch `githubClient.listCodespaces(token)`, return `{ credentialRef, target: 'first', deleted: false, reason: 'NO_CODESPACES', codespace: null }` if empty, inspect `items[0]` only (`409 CODESPACES_NOT_INACTIVE` if not inactive), delete + reconcile, and return `{ credentialRef, target: 'first', deleted: true, warnings, codespace }`.
  - Sanitize both `error.message` and `error.details` (`redactTokensFromMessage` + `sanitizeErrorDetails`) on caught errors.
- [x] **TASK-016-06**: Implement `_deleteAllStoppedCodespaces(credentialRef)` for `target: "all"` in `src/services/providers/codespaces-provider.js`:
  - Query matching `vps` rows with `provider = 'codespaces'` (scoped by `name = ?` when `credentialRef` is provided, returning `404 VPS_NOT_FOUND` if not found; or all rows when omitted, returning zeroed `summary` and `results: []` when empty).
  - Process rows with `mapWithConcurrency(rows, 4, ...)` and per-row `withCredentialLock`, isolating `scope: 'vps'`, `scope: 'codespace'`, and `scope: 'session-sync'` errors with token redaction.
  - Skip active/non-stopped Codespaces (`CODESPACE_ACTIVE`, `CODESPACE_NOT_STOPPED`, `SESSION_ACTIVE`), delete all stopped Codespaces, reconcile `STOPPED` → `'TERMINATED'`, and invalidate `status-cache.js` whenever `deleted.length > 0`.
  - Compute deterministic per-VPS `status` (`'ok'`, `'partial'`, `'failed'`) and `summary` counters (`vpsProcessed`, `vpsSucceeded`, `vpsPartial`, `vpsFailed`, `totalInspected`, `deletedCount`, `skippedCount`, `errorCount`).

### Phase 2: Route Registration (`src/routes/codespaces-rpc.js`)
- [x] **TASK-016-07**: Register `'delete'` in the `ACTIONS` `Map` in `src/routes/codespaces-rpc.js`:
  - Extract optional `credentialRef` via `getCodespacesCredentialRef(req)` so `target: "all"` scopes to that registered account when provided, sweeps all accounts when omitted, and `named`/`first` enforce `401 CODESPACES_NO_CREDENTIAL` in `deleteCodespaces`.
  - Delegate to `provider.deleteCodespaces({ ...(req.body || {}), credentialRef })`.
  - Return `{ statusCode: 200, data: { action: 'delete', provider: 'codespaces', ...result } }`.

### Phase 3: Test Suite Updates
- [x] **TASK-016-08**: Update route tests in `tests/codespaces-rpc-route.test.js`:
  - Update `supportedActions` assertions to `['ensure', 'list', 'delete']`.
  - Add route tests for `POST /api/v1/rpc/delete`: `requireServerToken` auth (`401`), `provider` validation (`400 CODESPACES_INVALID_PROVIDER`), `credentialRef` forwarding (header vs body, scoped vs unscoped `target: "all"`), non-string reference rejection (`400 VPS_INVALID_PARAM`), `200 OK` success responses, and `mapErrorToHttp` mapping for `400`/`401`/`404`/`409`.
- [x] **TASK-016-09**: Add provider unit tests for `deleteCodespaces` in `tests/codespaces-rpc-provider.test.js`:
  - Target validation (`400 CODESPACES_INVALID_TARGET`), reserved `"first"`/`"all"` behavior, and missing `credentialRef` (`401 CODESPACES_NO_CREDENTIAL`).
  - `named` mode: `getCodespace` with `{ nocache: true }`, `404 CODESPACES_NOT_FOUND`, `409 CODESPACES_NOT_INACTIVE` for active GitHub states and active local `sessions` rows, deletion + `STOPPED` → `'TERMINATED'` reconciliation + `status-cache` invalidation, and `session-sync` warning fallback (`deleted: true`).
  - `first` mode: empty account (`deleted: false`, `reason: 'NO_CODESPACES'`), `codespaces[0]` active `409` without falling through to `codespaces[1]`, and `codespaces[0]` inactive deletion + reconciliation + cache invalidation.
  - `all` mode: empty `vps` table, scoped single-credential sweep (including `404 VPS_NOT_FOUND`), multi-VPS sweep with active/non-stopped/session-active skipping, `STOPPED` → `'TERMINATED'` reconciliation, conditional `status-cache` invalidation, `ok`/`partial`/`failed` status and `summary` invariants, and per-VPS error isolation.
  - Token redaction across `error.message`, `error.details` (upstream diagnostic text), `warnings`, and batch `errors`.

### Phase 4: Verification, HTTP Tests & Documentation
- [x] **TASK-016-10**: Run unit/route tests (`node --test tests/codespaces-rpc-route.test.js tests/codespaces-rpc-provider.test.js`) and the full test suite. Targeted files pass; the full suite has unrelated failures, including DB-dependent tests blocked by `ECONNREFUSED localhost:5432` and an existing `codespaces-session-delete-route` assertion.
- [x] **TASK-016-11**: Update manual HTTP requests in `tests/http/LAB-014-codespaces-rpc.http` (or add `tests/http/LAB-016-codespaces-rpc-delete.http`) covering `named`, `"first"`, and `"all"` `POST {{baseUrl}}/rpc/delete` calls.
- [x] **TASK-016-12**: Update `ai/project-overview.md` (Section 8, Dedicated RPC Endpoint) and `README.md` (Codespaces RPC API) to document `POST /api/v1/rpc/delete`.
