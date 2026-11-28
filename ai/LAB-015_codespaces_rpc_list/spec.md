# LAB-015: Codespaces RPC `list` action (`POST /api/v1/rpc/list`)

**Issue Type**: Story  
**Priority**: High  
**Component**: Codespaces Provider, Codespaces RPC API, Credential Registry  
**Labels**: codespaces, provider, rpc, credentials, list  
**Epic**: Multi-Provider VM Orchestration  
**Related**: [LAB-014 (`POST /api/v1/rpc/:action` & `ensure`)](file:///config/workspace/play-with-docker/ai/LAB-014_codespaces_rpc/spec.md)

## User Story

**As an** API client with a registered GitHub Codespaces credential (for example, `vm-manager235` or `etecnologysys1alwaysdata`)  
**I want** to call `POST /api/v1/rpc/list` with `provider: "codespaces"` and `X-Codespaces-Credentials: <codespacesCredentialRef>` (or `credentialRef` in the body)  
**So that** I can retrieve the live list of GitHub Codespaces available for that registered credential directly from GitHub without creating a Codespace, starting a VM, or mutating any `sessions` rows.

## Background

[LAB-014](file:///config/workspace/play-with-docker/ai/LAB-014_codespaces_rpc/spec.md) introduced the action-routed RPC endpoint `POST /api/v1/rpc/:action` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js), mounted behind `requireServerToken` in [src/server.js](file:///config/workspace/play-with-docker/src/server.js):

- Currently, `ACTIONS` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js) only allows `ensure` (`POST /api/v1/rpc/ensure`), and unsupported actions (including `list`) return `400 CODESPACES_UNSUPPORTED_ACTION`.
- Calling `POST /api/v1/rpc/list` is already sketched in [tests/http/LAB-014-codespaces-rpc.http](file:///config/workspace/play-with-docker/tests/http/LAB-014-codespaces-rpc.http), but not yet implemented.
- Existing `CodespacesProvider` (`src/services/providers/codespaces-provider.js`) already resolves DB-registered credentials via `loadCredentialByRef('codespaces', name)` (`src/services/db-credentials-loader.js`), normalizes states via `mapState` (`src/services/providers/codespaces/session-mapper.js`), and has both:
  - `githubClient.listCodespaces(token)` (`src/services/providers/codespaces/client.js`, calling `GET /user/codespaces` live without read-cache, with 429/5xx retry and `ProviderError` translation), and
  - `listCodespacesViaCli(token)` (`src/services/providers/codespaces/cli-executor.js`, calling `gh codespace list --json name,state,displayName,machineName,lastUsedAt`).
- Unlike `GET /api/v1/vps` (which reads cached `vps.status` inventory from PostgreSQL until `/api/v1/vps/status/refresh` is called), `POST /api/v1/rpc/list` queries GitHub live for a single `codespacesCredentialRef` and returns normalized Codespace metadata on demand.

## Example Flow

1. Client sends:
   ```http
   POST {{baseUrl}}/rpc/list
   Content-Type: application/json
   X-Server-Token: {{serverToken}}
   X-Codespaces-Credentials: {{codespacesCredentialRef}}

   {
     "provider": "codespaces"
   }
   ```
   (where `{{baseUrl}}` is `http://localhost:3200/api/v1`, or `credentialRef` is supplied in the JSON body instead of `X-Codespaces-Credentials`).
2. `POST /api/v1/rpc/:action` matches `action = "list"` in the `ACTIONS` allowlist map, verifies `req.body?.provider === "codespaces"`, extracts `credentialRef`, resolves `getProvider('codespaces')`, and delegates to `provider.listCodespaces({ ...(req.body || {}), credentialRef })`.
3. `CodespacesProvider.listCodespaces(options)` loads the GitHub token strictly from the `vps` database table via `loadCredentialByRef('codespaces', credentialRef)`.
4. The provider fetches the account's live Codespaces from GitHub (`githubClient.listCodespaces(token)`).
5. The provider maps each Codespace to a consistent normalized object (`name`, `displayName`, `state`, `status`, `machine`, `location`, `webIdeUrl`, `sshCommand`) matching the exact 8 fields from `ensureCodespace` without creating, starting, stopping, or deleting any Codespace and without touching `sessions`.
6. The endpoint returns `200 OK` with `{ action: "list", provider: "codespaces", credentialRef, count, codespaces }`, returning `count: 0` and `codespaces: []` when the account has no Codespaces.

## Scope

- Register `'list'` in the explicit `ACTIONS` allowlist map in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js) (updating `supportedActions` to `['ensure', 'list']`).
- Implement `CodespacesProvider.listCodespaces(options)` in [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js) with DB-only credential resolution via `loadCredentialByRef('codespaces', credentialRef)`.
- Fetch live Codespaces for the resolved token from GitHub and return a normalized array (`codespaces`) plus `count` with HTTP `200 OK`.
- Reuse existing error mapping (`mapErrorToHttp` in `src/utils/http-helpers.js`) and token redaction (`redactTokensFromMessage`), ensuring tokens never appear in responses or logs.
- Add route and provider unit tests, update existing `supportedActions` assertions in [tests/codespaces-rpc-route.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-route.test.js), finalize the `list` request in [tests/http/LAB-014-codespaces-rpc.http](file:///config/workspace/play-with-docker/tests/http/LAB-014-codespaces-rpc.http) (or a dedicated `LAB-015` HTTP file), and update `ai/project-overview.md` and `README.md`.

## Out of Scope

- Implementing other future RPC actions (`start`, `stop`, `delete`, etc.).
- Changing `POST /api/v1/rpc/ensure`, `POST /api/v1/sessions`, `GET /api/v1/vps`, or `BaseProvider`.
- Creating, waking, stopping, or deleting Codespaces during `list`.
- Creating, updating, or querying rows in the `sessions` table or mutating `vps.status` in PostgreSQL.
- Cross-account listing across multiple `vps` rows in a single call (callers specify one `codespacesCredentialRef`).
- Pagination parameters, server-side caching of `list` results, or arbitrary `gh` flags/filters. Results and `count` are explicitly limited to a single page from GitHub (up to GitHub's default page limit of 30 items).

## Functional Requirements

### FR-1: Register `list` in `POST /api/v1/rpc/:action`

- Add `'list'` to the `ACTIONS` `Map` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js).
- Preserve existing route validation order:
  1. `requireServerToken` middleware protects `/api/v1/rpc` (`401` on missing/invalid server token).
  2. Unknown `:action` fails immediately with `400 CODESPACES_UNSUPPORTED_ACTION` and `details: { action, supportedActions: ['ensure', 'list'] }` before checking `provider` or loading credentials.
  3. Missing or non-`'codespaces'` `req.body?.provider` fails with `400 CODESPACES_INVALID_PROVIDER` before credential lookup.
  4. Missing `credentialRef` (neither `x-codespaces-credentials` header nor `req.body.credentialRef`) fails with `401 CODESPACES_NO_CREDENTIAL`.
- Invoke `provider.listCodespaces({ ...(req.body || {}), credentialRef })` and respond with `200 OK`:
  `{ action: 'list', provider: 'codespaces', credentialRef, ...result }`.
- Forward all errors through `mapErrorToHttp(res, error, 'Codespaces RPC action failed')`.

### FR-2: Strict DB-only credential resolution

- Validate `credentialRef` is a non-empty string (`401 CODESPACES_NO_CREDENTIAL` if missing/blank).
- Resolve the GitHub token strictly from the `vps` table (`provider = 'codespaces'`, `name = credentialRef.trim()`) via `loadCredentialByRef('codespaces', credentialRef.trim())` in [src/services/db-credentials-loader.js](file:///config/workspace/play-with-docker/src/services/db-credentials-loader.js).
- Missing DB registrations propagate `404 VPS_NOT_FOUND`; malformed stored content propagates `400 VPS_CONTENT_INVALID` / `400 CODESPACES_NO_CREDENTIAL`.
- Must **not** fall back to filesystem (`credentials-loader.js`), S3, or `process.env.GH_TOKEN` / `process.env.GITHUB_TOKEN`.
- The resolved token stays in memory for the request only and must never be returned in API responses or written to logs/error messages.

### FR-3: Fetch and normalize live GitHub Codespaces (`listCodespaces`)

- Call `githubClient.listCodespaces(token)` (`GET /user/codespaces` in [src/services/providers/codespaces/client.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/client.js)) so every request reflects live GitHub state and benefits from built-in 429/5xx GET retry and structured error classification (`401 CODESPACES_TOKEN_INVALID`, `403 CODESPACES_ACCOUNT_SUSPENDED`, `403 CODESPACES_TOKEN_INSUFFICIENT_SCOPE`, `429 CODESPACES_RATE_LIMIT_EXCEEDED`, `502 CODESPACES_API_ERROR`).
- If `githubClient.listCodespaces(token)` returns an empty array `[]` (or non-array fallback treated as `[]`), return `{ count: 0, codespaces: [] }` with HTTP `200 OK` (not `404` or `409`).
- Map each returned GitHub Codespace object into a consistent shape identical to `ensureCodespace`'s 8-field `codespace` summary:
  - `name`: `space.name`
  - `displayName`: `space.display_name || space.name`
  - `state`: `space.state || null`
  - `status`: `mapState(space.state)` (from [src/services/providers/codespaces/session-mapper.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/session-mapper.js))
  - `machine`: `space.machine?.name || null`
  - `location`: `space.location || null`
  - `webIdeUrl`: `space.web_url || null`
  - `sshCommand`: `` `gh codespace ssh -c ${space.name}` ``
- Omit `repository`, `lastUsedAt`, and `createdAt` to keep the item shape strictly aligned with `ensureCodespace`.
- Pass any unexpected error messages through `redactTokensFromMessage` before logging or rethrowing so token strings are never leaked.
- Do **not** acquire `withCredentialLock` for `list` (read-only) and do **not** call `gh codespace create`, `startCodespace`, `stopCodespace`, or `deleteCodespace`.

## Acceptance Criteria

1. `POST /api/v1/rpc/list` requires valid server token auth (`requireServerToken`); missing or invalid tokens return `401`.
2. `POST /api/v1/rpc/:action` accepts `ensure` and `list`; unknown actions (and inherited `Object.prototype` keys) fail with `400 CODESPACES_UNSUPPORTED_ACTION` and `details.supportedActions` equal to `['ensure', 'list']`.
3. `POST /api/v1/rpc/list` requires `provider: "codespaces"` in the JSON body; missing or unsupported `provider` returns `400 CODESPACES_INVALID_PROVIDER` before credential lookup.
4. `POST /api/v1/rpc/list` accepts `X-Codespaces-Credentials` header or body `credentialRef`; missing/blank values return `401 CODESPACES_NO_CREDENTIAL`, and unregistered credentials return `404 VPS_NOT_FOUND`.
5. Credential resolution uses `loadCredentialByRef('codespaces', credentialRef)` (DB-only, no fallback to files, S3, or `process.env.GH_TOKEN`).
6. When the GitHub account has one or more Codespaces, `POST /api/v1/rpc/list` returns `200 OK` with `action: "list"`, `provider: "codespaces"`, `credentialRef`, `count`, and the mapped `codespaces` array containing up to GitHub's single-page limit (30 items).
7. When the GitHub account has zero Codespaces, `POST /api/v1/rpc/list` returns `200 OK` with `count: 0` and `codespaces: []`.
8. Invalid/expired tokens (`401 CODESPACES_TOKEN_INVALID`), insufficient scopes (`403 CODESPACES_TOKEN_INSUFFICIENT_SCOPE`), suspended accounts (`403 CODESPACES_ACCOUNT_SUSPENDED`), and rate limits (`429 CODESPACES_RATE_LIMIT_EXCEEDED`) propagate as structured `ProviderError` responses without leaking tokens.
9. `POST /api/v1/rpc/list` is strictly read-only: it never creates/starts/stops/deletes a Codespace and never creates or modifies `sessions` rows.
10. `POST /api/v1/rpc/ensure`, `POST /api/v1/sessions`, and `BaseProvider` remain unchanged.

## API Contract Proposal

### Endpoint

```http
POST /api/v1/rpc/list
Content-Type: application/json
X-Server-Token: <SERVER_TOKEN>
X-Codespaces-Credentials: <codespacesCredentialRef>

{
  "provider": "codespaces"
}
```

- `provider` is required and must be `"codespaces"`.
- `credentialRef` may be passed in `X-Codespaces-Credentials` header or `req.body.credentialRef` (header takes precedence, matching `getCodespacesCredentialRef(req)`).

### Success Response (`200 OK`, non-empty)

```json
{
  "action": "list",
  "provider": "codespaces",
  "credentialRef": "vm-manager235",
  "count": 1,
  "codespaces": [
    {
      "name": "octocat-test-abc123",
      "displayName": "My Codespace",
      "state": "Available",
      "status": "RUNNING",
      "machine": "basicLinux32gb",
      "location": "WestUs2",
      "webIdeUrl": "https://octocat-test-abc123.github.dev",
      "sshCommand": "gh codespace ssh -c octocat-test-abc123"
    }
  ]
}
```

### Success Response (`200 OK`, no Codespaces)

```json
{
  "action": "list",
  "provider": "codespaces",
  "credentialRef": "vm-manager235",
  "count": 0,
  "codespaces": []
}
```

### Error Responses

| Scenario | HTTP Status | `code` |
|---|---|---|
| Missing/invalid server token | `401` | — (`requireServerToken`) |
| Unknown `:action` | `400` | `CODESPACES_UNSUPPORTED_ACTION` |
| Missing/unsupported `provider` | `400` | `CODESPACES_INVALID_PROVIDER` |
| Missing/blank `credentialRef` | `401` | `CODESPACES_NO_CREDENTIAL` |
| Unregistered credential in `vps` | `404` | `VPS_NOT_FOUND` |
| Invalid/expired GitHub token | `401` | `CODESPACES_TOKEN_INVALID` |
| Suspended GitHub account | `403` | `CODESPACES_ACCOUNT_SUSPENDED` |
| Insufficient token scope | `403` | `CODESPACES_TOKEN_INSUFFICIENT_SCOPE` |
| GitHub rate limit exceeded | `429` | `CODESPACES_RATE_LIMIT_EXCEEDED` |

## Architecture Notes

- [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js):
  - Keep `ACTIONS` as a `Map` and add `'list'`, delegating to `provider.listCodespaces({ ...(req.body || {}), credentialRef })` and returning HTTP `200`.
  - Extract shared credentialRef check into a small helper used by both `ensure` and `list` handlers to avoid duplication.
- [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js):
  - Add `async listCodespaces(options = {})` on `CodespacesProvider`.
  - Extract a shared codespace formatter helper (e.g., `formatRpcCodespace(codespace)`) used by both `ensureCodespace` and `listCodespaces` returning the exact 8 fields (`name`, `displayName`, `state`, `status`, `machine`, `location`, `webIdeUrl`, `sshCommand`) so the item shape is identical across both actions without extra or omitted fields.
- [src/services/providers/base-provider.js](file:///config/workspace/play-with-docker/src/services/providers/base-provider.js):
  - No changes required (`listCodespaces` is a Codespaces-specific RPC method on `CodespacesProvider`).
- [src/services/providers/codespaces/client.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces/client.js):
  - Reuse existing `listCodespaces(token)` (`GET /user/codespaces`).
- Tests & Docs:
  - Update [tests/codespaces-rpc-route.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-route.test.js) (`supportedActions` expectation `['ensure', 'list']`, plus route tests for `POST /api/v1/rpc/list`).
  - Add provider unit tests in [tests/codespaces-rpc-provider.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-provider.test.js) for `listCodespaces` (non-empty, empty `[]`, missing credential, DB lookup failure, GitHub auth/rate-limit errors, token redaction).
  - Document the `list` section in [tests/http/LAB-014-codespaces-rpc.http](file:///config/workspace/play-with-docker/tests/http/LAB-014-codespaces-rpc.http) (or add `tests/http/LAB-015-codespaces-rpc-list.http`) and update [ai/project-overview.md](file:///config/workspace/play-with-docker/ai/project-overview.md) and [README.md](file:///config/workspace/play-with-docker/README.md).

## Risks and Decisions to Resolve During Implementation

1. **REST `githubClient.listCodespaces(token)` vs `gh` CLI `listCodespacesViaCli(token)`**:
   - **Proposed**: Use `githubClient.listCodespaces(token)` (`GET /user/codespaces`), which is already implemented, uncached (live), retries transient 429/5xx, translates GitHub errors cleanly, and includes necessary metadata (`location`, `web_url`, `machine.name`) in a single call. Note that while GitHub's raw REST response includes additional properties (`repository.full_name`, `last_used_at`, `created_at`), the RPC formatter intentionally drops those extra fields to keep the external API contract strictly uniform with `ensure`.
   - **Alternative**: Use `listCodespacesViaCli(token)` (`gh codespace list --json ...`) for `gh` CLI parity, but it lacks `location` / `webIdeUrl` without additional queries. Therefore, `githubClient.listCodespaces(token)` is selected.
2. **Item shape compatibility with `ensure`**:
   - **Resolved**: Matches `ensure`'s exact 8-field `codespace` object verbatim (`name`, `displayName`, `state`, `status`, `machine`, `location`, `webIdeUrl`, `sshCommand`). Additional fields (`repository`, `lastUsedAt`, `createdAt`) are omitted to keep the contract uniform and avoid unused fields.
3. **Single-page boundary & Pagination limitation**:
   - `POST /api/v1/rpc/list` calls `githubClient.listCodespaces(token)` (`GET /user/codespaces`), which retrieves a single page of results from GitHub (up to GitHub's default page limit of 30 codespaces). The returned `count` and `codespaces` array are explicitly limited to this single page. For the orchestrator's managed personal accounts (which typically hold 1–2 codespaces), this single-page query is sufficient; multi-page cursor/link pagination is out of scope for LAB-015.
4. **Existing test expectation**:
   - [tests/codespaces-rpc-route.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-route.test.js#L123) currently asserts `supportedActions` is `['ensure']`; this must be updated to `['ensure', 'list']` when `list` is added.

## Implementation Checklist

- [ ] Register `list` in `ACTIONS` in [src/routes/codespaces-rpc.js](file:///config/workspace/play-with-docker/src/routes/codespaces-rpc.js) and share credential extraction between `ensure` and `list`.
- [ ] Implement `CodespacesProvider.listCodespaces(options)` in [src/services/providers/codespaces-provider.js](file:///config/workspace/play-with-docker/src/services/providers/codespaces-provider.js) with strict DB credential lookup (`loadCredentialByRef`), live GitHub fetch, normalized response mapping, and token redaction.
- [ ] Keep `POST /api/v1/rpc/ensure`, `POST /api/v1/sessions`, and `BaseProvider` unchanged.
- [ ] Add route and provider tests in [tests/codespaces-rpc-route.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-route.test.js) and [tests/codespaces-rpc-provider.test.js](file:///config/workspace/play-with-docker/tests/codespaces-rpc-provider.test.js), updating `supportedActions` expectations to `['ensure', 'list']`.
- [ ] Organize/document the `POST {{baseUrl}}/rpc/list` request in [tests/http/LAB-014-codespaces-rpc.http](file:///config/workspace/play-with-docker/tests/http/LAB-014-codespaces-rpc.http) (or a dedicated LAB-015 `.http` file).
- [ ] Update [ai/project-overview.md](file:///config/workspace/play-with-docker/ai/project-overview.md) and [README.md](file:///config/workspace/play-with-docker/README.md) with the `list` RPC action.
