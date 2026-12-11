# LAB-017 Tasks: Codespaces Session Resource Lifecycle

## 1. Reuse ensure logic during session creation

- [x] Review `ensureCodespace()` result shape and `createSession()` startup behavior in `src/services/providers/codespaces-provider.js`.
- [x] Refactor Codespaces `createSession()` to invoke the existing ensure implementation before adoption and environment initialization.
- [x] Adopt the exact ensured Codespace name; remove the independent list-and-select-first logic from this lifecycle path.
- [x] Re-fetch the ensured Codespace's live state with the existing GitHub client and preserve current wake, boot-polling, initialization, mapping, and keep-alive behavior.
- [x] Use DB-registered credentials consistently for this lifecycle path; retain per-credential locking without nested-lock deadlocks.
- [x] On fatal startup initialization failure after a newly created Codespace, attempt cleanup through the shared named-delete behavior. Never rollback-delete a Codespace that existed before this request.
- [x] Preserve current handling of tolerated non-fatal initialization failures.

## 2. Reuse delete logic during session termination

- [x] Review `terminateSession()` and the single-session and terminate-all flows in `src/routes/sessions.js`, including DB status update timing.
- [x] Stop/tear down the Codespaces environment before requesting GitHub deletion.
- [x] Invoke the existing LAB-016 named-delete implementation for the session's exact `providerSessionId` and `credentialRef`; do not use `first` or `all` selectors.
- [x] Extend the inactive-session guard to exclude only the session row being terminated; confirm any other active local session still blocks deletion.
- [x] Keep credential locking, token redaction, cache invalidation, and not-found idempotency through the shared deletion code.
- [x] Ensure a remote delete failure is surfaced and the session is not marked `TERMINATED` as if cleanup succeeded; preserve a retry/reconciliation path.
- [x] Ensure a successful or already-absent remote deletion results in one consistent local `TERMINATED` transition, with no competing duplicate reconciliation.
- [x] Verify terminate-all records a per-session failure and continues processing other sessions.

## 3. Provider and route tests

- [x] Extend `tests/codespaces-rpc-provider.test.js` for named deletion safety, already-absent deletion, and cache/reconciliation behavior.
- [ ] Add explicit integration tests for ensure-before-adoption/persistence ordering, ensure failure, and rollback of newly created versus pre-existing Codespaces.
- [x] Existing provider tests cover reuse of an existing Codespace and ensure does not create a duplicate.
- [ ] Add a provider-level lifecycle test that verifies stop → inactive check → named delete ordering and that only the terminating session is excluded.
- [x] Existing tests cover blocking deletion for an active local session, handling an already-absent Codespace, and preserving the local row when cleanup fails.
- [x] `tests/codespaces-session-delete-route.test.js` covers failure/status semantics and terminate-all continuation.
- [x] `tests/codespaces-rpc-route.test.js` verifies the RPC body cannot forward the internal `excludeSessionId` field.
- [x] Existing regression coverage for GCS and CodeSandbox lifecycle behavior passes.

## 4. Documentation

- [x] Update `ai/project-overview.md` to say Codespaces session creation ensures a backing Codespace and termination deletes that exact resource after teardown.
- [x] Update `README.md` Codespaces session lifecycle documentation to describe create and delete behavior.
- [x] Check LAB-014/015/016 references remain accurate and RPC actions remain independently usable.

## 5. Verification and completion

- [x] Run focused Codespaces provider, session-create, session-delete, and RPC tests; all focused suites passed.
- [x] Run the full repository test suite. It completed with failures outside the lifecycle change, including credential-loader failures and database connection failures (`ECONNREFUSED` on `localhost:5432`); details are recorded in `plan.md`.
- [x] Review the diff for duplicate GitHub create/delete logic, nested credential locks, token leakage, and unintended changes to other providers.
