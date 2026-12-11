# LAB-017 Tasks: Codespaces Session Resource Lifecycle

## 1. Reuse ensure logic during session creation

- [ ] Review `ensureCodespace()` result shape and `createSession()` startup behavior in `src/services/providers/codespaces-provider.js`.
- [ ] Refactor Codespaces `createSession()` to invoke the existing ensure implementation before adoption and environment initialization.
- [ ] Adopt the exact ensured Codespace name; remove the independent list-and-select-first logic from this lifecycle path.
- [ ] Re-fetch the ensured Codespace's live state with the existing GitHub client and preserve current wake, boot-polling, initialization, mapping, and keep-alive behavior.
- [ ] Use DB-registered credentials consistently for this lifecycle path; retain per-credential locking without nested-lock deadlocks.
- [ ] On fatal startup failure after a newly created Codespace, attempt cleanup through the shared named-delete behavior. Never rollback-delete a Codespace that existed before this request.
- [ ] Preserve current handling of tolerated non-fatal initialization failures.

## 2. Reuse delete logic during session termination

- [ ] Review `terminateSession()` and the single-session and terminate-all flows in `src/routes/sessions.js`, including DB status update timing.
- [ ] Stop/tear down the Codespaces environment before requesting GitHub deletion.
- [ ] Invoke the existing LAB-016 named-delete implementation for the session's exact `providerSessionId` and `credentialRef`; do not use `first` or `all` selectors.
- [ ] Extend the inactive-session guard to exclude only the session row being terminated; confirm any other active local session still blocks deletion.
- [ ] Keep credential locking, token redaction, cache invalidation, and not-found idempotency through the shared deletion code.
- [ ] Ensure a remote delete failure is surfaced and the session is not marked `TERMINATED` as if cleanup succeeded; preserve a retry/reconciliation path.
- [ ] Ensure a successful or already-absent remote deletion results in one consistent local `TERMINATED` transition, with no competing duplicate reconciliation.
- [ ] Verify terminate-all records a per-session failure and continues processing other sessions.

## 3. Provider and route tests

- [ ] Extend `tests/codespaces-rpc-provider.test.js` to cover exact ensured-resource handoff and reuse of named deletion.
- [ ] Test create ordering: ensure precedes adoption/initialization and session persistence; failure prevents persistence.
- [ ] Test existing Codespace reuse without duplicate creation.
- [ ] Test safe rollback after fatal startup failure only when ensure created the Codespace.
- [ ] Test deletion ordering after teardown, exclusion of the current session row, and blocking when another active row references the same Codespace.
- [ ] Test already-absent deletion, remote delete failure, cache invalidation, and local terminal status behavior.
- [ ] Extend `tests/codespaces-session-delete-route.test.js` for failure/status semantics and terminate-all continuation.
- [ ] Keep `tests/codespaces-rpc-route.test.js` public RPC behavior unchanged; update only if provider delegation or response wiring changes.
- [ ] Confirm GCS and CodeSandbox lifecycle behavior remains unchanged with existing regression coverage.

## 4. Documentation

- [ ] Update `ai/project-overview.md` to say Codespaces session creation ensures a backing Codespace and termination deletes that exact resource after teardown.
- [ ] Update `README.md` Codespaces session lifecycle documentation to describe create and delete behavior.
- [ ] Check LAB-014/015/016 references remain accurate and RPC actions remain independently usable.

## 5. Verification and completion

- [ ] Run focused Codespaces provider, session-create, session-delete, and RPC tests.
- [ ] Run the full repository test suite after focused tests pass.
- [ ] Review the diff for duplicate GitHub create/delete logic, nested credential locks, token leakage, and unintended changes to other providers.
