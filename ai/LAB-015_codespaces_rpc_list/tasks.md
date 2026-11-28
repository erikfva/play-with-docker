# LAB-015 Tasks: Codespaces RPC `list` Action (`POST /api/v1/rpc/list`)

**Epic**: Multi-Provider VM Orchestration  
**Related Specs & Plans**: [spec.md](file:///config/workspace/play-with-docker/ai/LAB-015_codespaces_rpc_list/spec.md), [plan.md](file:///config/workspace/play-with-docker/ai/LAB-015_codespaces_rpc_list/plan.md)

---

## Task Checklist

### Phase 1: Provider Implementation (`src/services/providers/codespaces-provider.js`)
- [x] **TASK-015-01**: Extract `formatCodespaceMetadata(space)` helper in `src/services/providers/codespaces-provider.js` to deduplicate codespace payload formatting.
- [x] **TASK-015-02**: Refactor existing `ensureCodespace` in `src/services/providers/codespaces-provider.js` to reuse `formatCodespaceMetadata(space)`.
- [x] **TASK-015-03**: Implement `CodespacesProvider.listCodespaces(options)` in `src/services/providers/codespaces-provider.js`:
  - Validate non-empty `credentialRef` (`401 CODESPACES_NO_CREDENTIAL` on missing/blank).
  - Resolve token strictly via `loadCredentialByRef('codespaces', credentialRef)`.
  - Fetch live Codespaces via `githubClient.listCodespaces(token)`.
  - Return `{ count: items.length, codespaces: items.map(formatCodespaceMetadata) }` with the exact 8 fields (omitting `repository`, `lastUsedAt`, `createdAt`).
  - Ensure token redaction and provider error propagation (`401`, `403`, `404`, `429`).

### Phase 2: Route Registration (`src/routes/codespaces-rpc.js`)
- [x] **TASK-015-04**: Extract `requireCodespacesCredentialRef(req)` in `src/routes/codespaces-rpc.js` to deduplicate credential reference extraction and 401 assertion.
- [x] **TASK-015-05**: Register `'list'` in the `ACTIONS` `Map` in `src/routes/codespaces-rpc.js`:
  - Extract credential ref via `requireCodespacesCredentialRef(req)`.
  - Delegate to `provider.listCodespaces({ ...(req.body || {}), credentialRef })`.
  - Return `{ statusCode: 200, data: { action: 'list', provider: 'codespaces', credentialRef, ...result } }`.

### Phase 3: Test Suite Updates
- [x] **TASK-015-06**: Update existing route tests in `tests/codespaces-rpc-route.test.js`:
  - Update `supportedActions` allowlist assertion to `['ensure', 'list']`.
  - Add route test: `POST /api/v1/rpc/list` requires server token auth.
  - Add route test: `POST /api/v1/rpc/list` requires credential reference.
  - Add route test: `POST /api/v1/rpc/list` validates `provider === 'codespaces'`.
  - Add route test: `POST /api/v1/rpc/list` returns 200 with mapped list response.
- [x] **TASK-015-07**: Add provider unit tests for `listCodespaces` in `tests/codespaces-rpc-provider.test.js`:
  - Returns empty list (`{ count: 0, codespaces: [] }`) when account has no Codespaces.
  - Returns formatted list when account has active/stopped Codespaces.
  - Propagates `VPS_NOT_FOUND` when credential is not registered.
  - Propagates GitHub API errors (invalid token, account suspended, rate limit) with token redaction.

### Phase 4: HTTP Tests & Documentation
- [x] **TASK-015-08**: Update manual HTTP test requests in `tests/http/LAB-014-codespaces-rpc.http` (or create `tests/http/LAB-015-codespaces-rpc-list.http`) for `POST {{baseUrl}}/rpc/list`.
- [x] **TASK-015-09**: Update `ai/project-overview.md` under Section 8 (Codespaces RPC API) documenting the `list` action.
- [x] **TASK-015-10**: Update `README.md` documenting `POST /api/v1/rpc/list` contract, headers, and responses.
