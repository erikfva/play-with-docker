# LAB-015 Implementation Plan: Codespaces RPC `list` Action

**Status: Ready for Implementation**  
**Related**: [LAB-015 Spec](file:///config/workspace/play-with-docker/ai/LAB-015_codespaces_rpc_list/spec.md), [LAB-014 Spec](file:///config/workspace/play-with-docker/ai/LAB-014_codespaces_rpc/spec.md)

## Goal

Add support for the `list` action under `POST /api/v1/rpc/:action` (`POST /api/v1/rpc/list`) to retrieve live Codespaces available on a registered GitHub Codespaces credential (`codespacesCredentialRef`).

The implementation must strictly reuse existing components and utilities without duplicating validation, credential loading, token redaction, state mapping, or error handling routines.

## Code Reuse & Anti-Duplication Strategy

To ensure zero duplicate code and maximize reuse of existing modules:

1. **RPC Route & Parameter Parsing**:
   - Reuse `getCodespacesCredentialRef(req)` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js) to resolve the credential reference from either `x-codespaces-credentials` or `req.body.credentialRef`.
   - Extract a shared validation function in `src/routes/codespaces-rpc.js` (e.g. `requireCodespacesCredentialRef(req)`) so both `ensure` and `list` actions use the exact same logic and error code (`401 CODESPACES_NO_CREDENTIAL`).
   - Register `'list'` directly in the existing `ACTIONS` `Map` in `src/routes/codespaces-rpc.js`.
   - Maintain the existing provider validation check (`req.body?.provider === 'codespaces'`) and `mapErrorToHttp` handler.

2. **Credential Resolution**:
   - Reuse `loadCredentialByRef('codespaces', credentialRef)` from [src/services/db-credentials-loader.js](file:///config/workspace/play-with-docker/src/services/db-credentials-loader.js) inside `CodespacesProvider.listCodespaces`.
   - Do not re-implement DB queries or file/env fallbacks.

3. **Codespaces State & Representation**:
   - Reuse `mapState` from [src/services/providers/codespaces/session-mapper.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/session-mapper.js) for mapping raw GitHub Codespace states (`Available`, `Shutdown`, etc.) to application statuses (`RUNNING`, `STOPPED`, etc.).
   - Extract a shared formatter helper in [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js) (e.g. `formatCodespaceMetadata(space)`) and reuse it across both `ensureCodespace` and `listCodespaces` so the returned codespace payload format matches the exact 8 fields across both operations:
     ```js
     function formatCodespaceMetadata(space) {
       return {
         name: space.name,
         displayName: space.display_name || space.name,
         state: space.state,
         status: mapState(space.state),
         machine: space.machine?.name || null,
         location: space.location || null,
         webIdeUrl: space.web_url || null,
         sshCommand: `gh codespace ssh -c ${space.name}`
       };
     }
     ```

4. **GitHub Live Listing**:
   - Reuse `githubClient.listCodespaces(token)` from [src/services/providers/codespaces/client.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/client.js).
   - This directly reuses the existing live REST client with automatic 429/5xx retries, structured `ProviderError` classification, and live responses. Note that while GitHub's raw response contains additional fields (`repository`, `last_used_at`, `created_at`), the RPC formatter intentionally drops them to output the exact 8-field format.

5. **Error Handling & Security**:
   - Reuse `redactTokensFromMessage` in `src/services/providers/codespaces-provider.js` to ensure tokens are never leaked in error messages.
   - Rely on `mapErrorToHttp` in `src/utils/http-helpers.js` to serialize all `ProviderError` codes (`VPS_NOT_FOUND`, `CODESPACES_NO_CREDENTIAL`, `CODESPACES_TOKEN_INVALID`, `CODESPACES_ACCOUNT_SUSPENDED`, `CODESPACES_RATE_LIMIT_EXCEEDED`, etc.) to proper HTTP statuses.

---

## Detailed Step-by-Step Plan

### Phase 1: Provider Implementation (`src/services/providers/codespaces-provider.js`)

1. **Extract `formatCodespaceMetadata` helper**:
   - Refactor the codespace object construction in `ensureCodespace` (lines 1106–1116 and lines 1187–1197) to call `formatCodespaceMetadata(space)`.
2. **Implement `listCodespaces(options = {})`**:
   - Validate `options.credentialRef` (throw `CODESPACES_NO_CREDENTIAL`, `401` if missing or whitespace-only).
   - Load token via `const { token } = await loadCredentialByRef('codespaces', options.credentialRef.trim());`.
   - Call `const spaces = await githubClient.listCodespaces(token);`.
   - Handle empty/falsy cases gracefully (`const items = Array.isArray(spaces) ? spaces : [];`).
   - Format results:
     ```js
     return {
       count: items.length,
       codespaces: items.map(formatCodespaceMetadata)
     };
     ```
   - Wrap with try/catch to ensure errors are translated via `this.translateError(error, 'list')` if needed, and tokens are redacted.

### Phase 2: Route Registration (`src/routes/codespaces-rpc.js`)

1. **Extract `requireCodespacesCredentialRef(req)`**:
   - Unify credential reference retrieval and `401 CODESPACES_NO_CREDENTIAL` assertion.
2. **Register `'list'` in `ACTIONS` `Map`**:
   ```js
   ACTIONS.set('list', async (provider, req) => {
     const credentialRef = requireCodespacesCredentialRef(req);
     const payload = {
       ...(req.body || {}),
       credentialRef
     };
     const result = await provider.listCodespaces(payload);
     return {
       statusCode: 200,
       data: {
         action: 'list',
         provider: 'codespaces',
         credentialRef,
         ...result
       }
     };
   });
   ```

### Phase 3: Update Test Suite

1. **Route tests (`tests/codespaces-rpc-route.test.js`)**:
   - Update `supportedActions` expectation to `['ensure', 'list']`.
   - Add test: `POST /api/v1/rpc/list` requires server token auth.
   - Add test: `POST /api/v1/rpc/list` requires `x-codespaces-credentials` or `credentialRef`.
   - Add test: `POST /api/v1/rpc/list` rejects invalid provider (`req.body.provider !== 'codespaces'`).
   - Add test: `POST /api/v1/rpc/list` returns 200 and list payload on success.
2. **Provider tests (`tests/codespaces-rpc-provider.test.js` or new test file)**:
   - Add unit tests for `CodespacesProvider.listCodespaces`:
     - Empty list returns `{ count: 0, codespaces: [] }`.
     - Non-empty list maps state, display name, and metadata properly.
     - Handles DB missing credential (`VPS_NOT_FOUND`).
     - Propagates GitHub errors (invalid token, suspended account, rate limits).

### Phase 4: Verification & Documentation

1. **Manual HTTP requests**:
   - Update `tests/http/LAB-014-codespaces-rpc.http` or create `tests/http/LAB-015-codespaces-rpc-list.http` confirming the exact request contract:
     ```http
     POST {{baseUrl}}/rpc/list
     Content-Type: application/json
     X-Server-Token: {{serverToken}}
     X-Codespaces-Credentials: {{codespacesCredentialRef}}

     {
       "provider": "codespaces"
     }
     ```
2. **Docs update**:
   - Update `ai/project-overview.md` under Section 8 (RPC API) to document the `list` action.
   - Update `README.md` Codespaces RPC API section.

---

## Files to Modify

| File | Changes |
|---|---|
| `src/routes/codespaces-rpc.js` | Deduplicate credential extraction; register `list` action in `ACTIONS` |
| `src/services/providers/codespaces-provider.js` | Extract `formatCodespaceMetadata`; add `listCodespaces` method reusing `githubClient.listCodespaces` and `mapState` |
| `tests/codespaces-rpc-route.test.js` | Update `supportedActions` assertions (`['ensure', 'list']`); add route tests for `list` |
| `tests/codespaces-rpc-provider.test.js` | Add provider unit tests for `listCodespaces` |
| `tests/http/LAB-014-codespaces-rpc.http` | Update comments/requests for `POST /api/v1/rpc/list` |
| `ai/project-overview.md` | Document `list` action under Dedicated RPC Endpoint |
| `README.md` | Document `POST /api/v1/rpc/list` endpoint |
