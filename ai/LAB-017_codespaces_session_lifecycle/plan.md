# LAB-017 Implementation Plan: Codespaces Session Resource Lifecycle

**Status: Implementation complete** (Codespaces-focused review and tests passed; two lifecycle integration test gaps remain unchecked in `tasks.md`; full-suite failures are noted below.)

## Goal

Connect the existing Codespaces GitHub resource operations to `POST /api/v1/sessions` creation and session termination. Reuse `CodespacesProvider.ensureCodespace()` and `CodespacesProvider.deleteCodespaces()` rather than implementing another GitHub create/delete path or calling the server's RPC routes over HTTP.

## Existing Code to Reuse

| Existing code | Current responsibility | Plan |
|---|---|---|
| `src/services/providers/codespaces-provider.js:ensureCodespace()` | DB credential lookup, per-credential lock, GitHub existence check/create, confirmation polling, cache invalidation, orphan cleanup | Use it as the single ensure implementation. Adapt its result or add a small internal helper so session startup can adopt the exact ensured Codespace without listing and selecting a potentially different one. |
| `src/services/providers/codespaces-provider.js:deleteCodespaces()` | Named/first/all deletion, per-credential lock, inactivity checks, GitHub deletion, cache invalidation, session reconciliation, redacted errors | Route lifecycle deletion through the named-target mode and extend only the local-session guard/reconciliation interface needed by teardown. Do not add a second `githubClient.deleteCodespace()` path. |
| `checkCodespaceInactive()` and `deleteAndReconcileCodespace()` | LAB-016 deletion safety and cleanup | Reuse for lifecycle deletion. Add an optional current session ID exclusion so the session being terminated does not block its own deletion; keep every other active session a blocker. |
| `withCredentialLock()` | Serializes Codespaces work by token fingerprint/reference | Reuse existing lock for ensure/delete. Avoid introducing another lock mechanism. Review lock boundaries to avoid nested acquisition/deadlock when methods call one another. |
| `loadCredentialByRef()` | Loads registered credentials from the `vps` table | Use for the ensure/lifecycle operations to maintain the RPC's DB-only credential semantics. Do not duplicate token parsing or use file-backed loaders in this lifecycle path. |
| `src/routes/codespaces-rpc.js` | Thin action dispatcher for `ensure`, `list`, and `delete` | Keep it thin and preserve the public RPC contracts. Both RPC and session routes call provider methods directly. |
| `src/routes/sessions.js` | Session create persistence, termination and retained Codespaces row transition | Keep provider-specific resource work in the provider; preserve current row semantics and make the Codespaces terminal transition conditional on successful/confirmed resource teardown. |
| `githubClient` in `src/services/providers/codespaces/client.js` | REST list/get/start/stop/delete behavior and idempotent not-found handling | Continue using this existing client via the provider helpers. |
| `status-cache.js` | VPS status cache keyed by credential fingerprint | Reuse existing invalidation in ensure/delete helpers. |

## Implementation Phases

### Phase 1: Define an exact ensured-resource handoff

1. Inspect the complete return contract of `ensureCodespace()` and the create path in `CodespacesProvider.createSession()`.
2. Refactor `createSession()` to call `ensureCodespace()` before waking/initializing/persisting a session.
3. Ensure the subsequent adoption uses the exact `codespace.name` returned by ensure, rather than independently calling `listCodespaces()` and selecting index zero.
4. Obtain fresh GitHub state for that exact name using the existing `githubClient.getCodespace()` method. Reuse the registered credential and mapped session helpers already used by `createSession()`.
5. Preserve the current wake-if-stopped, boot polling, initialization, keep-alive metadata, and session mapping behavior.
6. If the ensured Codespace was just created and a fatal startup failure occurs before session persistence, call the shared named deletion path as safe rollback. Never delete a Codespace for which ensure returned `created: false`.
7. Preserve the current policy for non-fatal initialization errors unless requirements are deliberately revised; do not broaden this story into an initialization behavior change.

**Locking note:** `ensureCodespace()` already acquires `withCredentialLock()`. Do not wrap it in the same lock from `createSession()` or call another lock-taking operation while retaining that lock. If atomic ensure-to-adopt behavior is needed, extract the existing ensure body into a private helper that accepts the already resolved credential and lock client; keep one public lock boundary shared by the RPC and session call paths.

### Phase 2: Share named deletion with session teardown

1. Inspect `terminateSession()` and both single-delete and terminate-all routes in `src/routes/sessions.js`, including when their DB status updates occur.
2. Keep `terminateSession()` responsible for provider teardown and make the final GitHub delete happen only after the Codespace has stopped / the environment is no longer using it.
3. Invoke `deleteCodespaces({ target: providerSessionId, credentialRef, ... })` or a shared private named-delete helper from `terminateSession()`. Prefer a private helper if it avoids repeating request validation while keeping the RPC method as the public wrapper.
4. Make the LAB-016 active-session query exclude the exact row currently being terminated (by session row ID). Continue to block deletion if any *other* non-terminal local session references that Codespace. Do not disable the guard generally.
5. Handle remote not-found using the GitHub client's existing idempotent delete behavior. Invalidate the status cache and allow the route to mark the retained session row `TERMINATED`.
6. On any other delete failure, propagate a structured error. Confirm the route does not mark the session `TERMINATED` as if cleanup succeeded; preserve/update state so deletion can be retried or reconciled.
7. Check terminate-all semantics: one failed Codespaces delete should be recorded for that item without preventing cleanup of other sessions, following the existing per-session error aggregation pattern.

**Status nuance:** LAB-016 reconciliation updates matching local `STOPPED` rows to `TERMINATED`, while session deletion routes may update the current row only after `terminateSession()` succeeds. Adjust shared reconciliation so it can include the current session ID, or have the route own that row's final transition. Avoid having the same row updated by multiple competing paths with inconsistent failure handling.

### Phase 3: Tests using existing test harnesses

Extend existing tests rather than creating parallel suites where the current files already cover the behavior:

- `tests/codespaces-rpc-provider.test.js`: ensure return/adoption handoff, named delete reuse, current-session exclusion, other-active-session blocking, and cache/reconciliation outcomes.
- `tests/codespaces-session-create-route.test.js` and/or provider create tests: ensure happens before persistence, exact ensured name is adopted, ensure error prevents persistence, and new-resource rollback does not delete pre-existing resources.
- `tests/codespaces-session-delete-route.test.js`: termination failure semantics and retained-row transition, plus terminate-all continues across per-session failures.
- `tests/codespaces-rpc-route.test.js`: keep RPC actions and public response contracts unchanged; add only if shared helper extraction affects delegation.

Mock the existing provider and GitHub client boundaries. Assert call ordering and that no duplicate CLI/REST create or delete implementation is introduced.

### Phase 4: Documentation and verification

1. Update `ai/project-overview.md` Codespaces lifecycle description: session creation ensures a resource; session termination deletes the exact backing Codespace after teardown.
2. Update `README.md` Codespaces session behavior and note that termination now deletes the GitHub resource rather than merely stopping it.
3. Review RPC docs for consistency: `ensure` and `delete` remain callable independently, while the session lifecycle reuses their provider behavior internally.
4. Run focused Codespaces provider/session/RPC tests, then the repository suite if the focused tests pass.

## Files Expected to Change

| File | Planned changes |
|---|---|
| `src/services/providers/codespaces-provider.js` | Reuse ensure result for exact adoption; reuse named delete path; support excluding the terminating session from LAB-016's active-session guard; preserve one lock boundary and existing helpers. |
| `src/routes/sessions.js` | Adjust Codespaces termination status/error handling only if needed so a failed remote delete is not reported as successful; leave other providers unchanged. |
| `tests/codespaces-rpc-provider.test.js` | Cover provider-helper reuse, exact target, safety exclusion, and no duplicate resource operations. |
| `tests/codespaces-session-create-route.test.js` and provider create test file(s) | Cover ensure-before-persistence and exact resource adoption/rollback. |
| `tests/codespaces-session-delete-route.test.js` | Cover delete ordering and status retention under success/failure. |
| `ai/project-overview.md` | Document the integrated lifecycle. |
| `README.md` | Document changed Codespaces session create/terminate semantics. |

No new RPC endpoint or generic lifecycle service is planned unless code inspection shows the existing provider methods cannot be safely shared without one.

## Risks / Decisions to Resolve During Implementation

- Ensure and delete both acquire credential locks. Refactor to a single lock boundary if composing these methods would otherwise create nested locks.
- The current create path's Codespaces credential loader differs from the RPC DB-only loader. Choose a consistent registered-credential path for lifecycle calls without changing unrelated credential flows.
- The deletion guard sees the current session's persisted active status during `terminateSession()`. Exclude only that row while holding the same credential lock; tests must show another active row still prevents deletion.
- If stop is accepted asynchronously, verify that the GitHub API reports an inactive state before deletion. Use bounded polling only if the existing delete helper cannot safely handle the transition; do not add unbounded waits.
- A route may currently mark rows terminal after provider return. Keep exactly one owner for the current row's final DB transition and define remote-delete failure behavior before implementation.

## Completion Review

- The RPC delete route forwards only `target` and `credentialRef`; request bodies cannot set the internal `excludeSessionId` used by session teardown.
- Focused Codespaces provider, RPC provider, RPC route, session-create route, and session-delete route tests pass.
- `npm test` was run. It reports failures outside this lifecycle change, including credential-loader tests and database-backed tests that cannot connect to `localhost:5432` (`ECONNREFUSED`).
