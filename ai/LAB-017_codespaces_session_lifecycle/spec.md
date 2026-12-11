# LAB-017: Manage GitHub Codespace resources with the Codespaces session lifecycle

**Issue Type**: Story  
**Priority**: High  
**Component**: Codespaces Provider, Sessions API, Codespaces RPC API  
**Labels**: codespaces, provider, sessions, rpc, lifecycle, cleanup  
**Epic**: Multi-Provider VM Orchestration  
**Related**: [LAB-014 (`ensure` RPC)](../LAB-014_codespaces_rpc/spec.md), [LAB-015 (`list` RPC)](../LAB-015_codespaces_rpc_list/spec.md), [LAB-016 (`delete` RPC)](../LAB-016_codespaces_rpc_delete/spec.md)

## User Story

**As an** API client creating and deleting a Codespaces provider environment  
**I want** session creation to ensure a GitHub Codespace exists for the registered account before provisioning the environment, and session termination to delete that Codespace from GitHub after environment cleanup  
**So that** environment creation always has a backing Codespace and deleting an environment releases its Codespace resources instead of leaving stopped Codespaces behind.

## Background

The Codespaces RPC operations already provide the required GitHub resource operations:

- `POST /api/v1/rpc/ensure` checks an account and creates a Codespace only if none exists, using its registered `credentialRef`.
- `POST /api/v1/rpc/delete` deletes an inactive Codespace using a named target and registered `credentialRef`; LAB-016 also checks for an active local session before deletion.
- `POST /api/v1/sessions` currently adopts an existing Codespace, wakes it when stopped, initializes it, and persists a session. It fails if the account has no Codespace.
- Codespaces session termination currently stops the remote Codespace and retains the local session row as `TERMINATED`. It does not delete the GitHub resource.

This story connects those capabilities to the Codespaces session lifecycle. The ensure operation must complete before a Codespaces environment is created. On teardown, the environment must first stop using the remote VM; then the named Codespace must be deleted through the same provider deletion behavior as the `delete` RPC, including LAB-016 safety checks, token handling, cache invalidation, and local status reconciliation.

The lifecycle integration must avoid recursive HTTP calls from the server to its own RPC endpoint. Reuse a shared provider operation (or an equivalent internal service boundary) so direct RPC requests and session lifecycle requests enforce the same validation and deletion rules.

## User Flows

### Create a Codespaces environment

1. Client sends `POST /api/v1/sessions` with `provider: "codespaces"` and a registered `credentialRef` (header or body).
2. The route/provider resolves the credential reference and invokes the ensure operation before attempting environment initialization or persistence.
3. If an account already has a Codespace, ensure returns it without creating a duplicate; session creation adopts that resource and continues the existing startup and environment initialization flow.
4. If the account has no Codespace, ensure creates one and confirms its GitHub state. Session creation then adopts that resource and continues.
5. If ensure fails, session creation fails with the mapped provider error and does not create a session row or partially provision an environment.

### Delete a Codespaces environment

1. Client deletes a Codespaces session through the existing sessions termination endpoint.
2. The orchestrator stops workload/environment processes and makes the Codespace inactive as needed.
3. After the environment is no longer using the VM, the orchestrator invokes the shared named-delete operation for that `providerSessionId` and credential.
4. The shared deletion logic verifies the live GitHub state and absence of another active local session, deletes the Codespace, invalidates status cache, and reconciles the terminating session row to `TERMINATED`.
5. A repeated delete of an already removed remote Codespace is handled idempotently according to the GitHub client behavior. The API returns a terminal result without exposing credentials.

## Scope

- Integrate the LAB-014 ensure behavior into Codespaces session creation so a Codespace is guaranteed before the environment startup flow proceeds.
- Integrate the LAB-016 named-delete behavior into Codespaces session termination after environment cleanup and remote stop have made the resource inactive.
- Reuse provider/service logic directly; do not make internal HTTP requests to `/api/v1/rpc/ensure` or `/api/v1/rpc/delete`.
- Preserve all existing GCS, CodeSandbox, and PWD session lifecycle behavior.
- Preserve server-token authorization, DB-only credential resolution, token redaction, Codespaces credential locking, and error mapping.
- Update API and project documentation to describe that Codespaces session creation may provision a GitHub Codespace and termination deletes it.

## Out of Scope

- Changing the public request or response contract of the RPC `ensure`, `list`, or `delete` actions except where required to share internal provider behavior.
- Deleting active Codespaces that are still in use by another non-terminal local session.
- Deleting unrelated Codespaces from the same GitHub account; lifecycle termination targets only the Codespace recorded by that session.
- Changing non-Codespaces provider lifecycle semantics.
- Automatically retrying ambiguous resource creation or deletion operations in a way that could create duplicates or obscure partial failures.

## Functional Requirements

### FR-1: Ensure the Codespace before creating a session environment

- For `provider: "codespaces"`, resolve `credentialRef` using the existing header/body rules and registered VPS credential loader.
- Invoke the same ensure operation and validation used by `POST /api/v1/rpc/ensure` before `createSession` adopts the Codespace or begins environment initialization.
- If the account already has a Codespace, use the ensured Codespace name as the target to adopt. Do not select a different Codespace between ensure and session creation.
- If no Codespace exists, create one with the established repository, machine, and location defaults, then use the confirmed name as the target.
- Keep ensure idempotent: an existing resource is reused; no duplicate Codespace is created.
- If ensure fails, propagate the structured error. Do not persist a session row or report a successfully created environment.
- Preserve the existing Codespaces one-active-session-per-credential constraint and concurrency locking. Concurrent create attempts must not create duplicate Codespaces or duplicate active session rows.
- If ensure creates a Codespace but subsequent session initialization fails, clean up the newly created Codespace when safe; do not delete a Codespace that predated the request.

### FR-2: Delete the Codespace after environment teardown

- When deleting/terminating a Codespaces session, stop the environment workload and make the corresponding GitHub Codespace inactive before deletion.
- Call the shared named-delete operation for the session's exact `providerSessionId` and credential reference. Do not use `first` or `all` selectors from session teardown.
- Apply LAB-016's live-state and local-session safety checks. Never delete a Codespace while another active, non-terminal local session references it.
- Upon successful remote deletion, invalidate the Codespaces status cache and transition the local row to `TERMINATED` (retaining the row, consistent with Codespaces session history behavior).
- If GitHub reports the Codespace already absent, treat it as deleted and complete local termination idempotently.
- If the remote deletion fails, return/report the failure clearly and retain enough local state to permit safe retry or reconciliation. Do not claim successful remote cleanup when deletion is unconfirmed.
- Do not perform the lifecycle delete for a session that has no `providerSessionId` or cannot resolve its registered credential.

### FR-3: Shared provider operation and security

- RPC actions and session lifecycle integration must call shared provider methods/services, not route handlers and not self-directed HTTP requests.
- Resolve tokens only from registered Codespaces credentials in the `vps` table. Never fall back to filesystem, S3, inherited `GH_TOKEN`, or request-supplied token content.
- Pass tokens only to the GitHub client/CLI operation in memory. Never return or log tokens; redact upstream diagnostics.
- Preserve per-credential locking across ensure/delete and session creation/termination to avoid races with RPC actions.
- Use existing provider error codes and HTTP mapping for RPC/client-visible errors.

### FR-4: Non-Codespaces compatibility

- GCS, CodeSandbox, and PWD create and termination flows retain their existing behavior.
- Codespaces RPC `list` remains read-only.
- The public RPC ensure and delete contracts remain independently usable by API clients.

## Acceptance Criteria

1. Creating a Codespaces session for an account with no Codespace first creates and confirms one through the established ensure logic, then adopts that exact Codespace.
2. Creating a Codespaces session for an account with an existing Codespace reuses it and does not create a duplicate.
3. An ensure failure prevents environment initialization and session-row creation and returns a structured error.
4. If initialization fails after this request created a new Codespace, cleanup is attempted safely; a pre-existing Codespace is never removed as rollback.
5. Deleting a Codespaces session stops/tears down its environment and then deletes the exact backing Codespace from GitHub through shared LAB-016 deletion logic.
6. Lifecycle deletion refuses to remove a Codespace still referenced by another active local session.
7. Successful or already-absent remote deletion leaves the local Codespaces session row in `TERMINATED` and invalidates cached account status.
8. A failed or unconfirmed remote deletion is not reported as successful cleanup, and local state supports retry/reconciliation.
9. Credentials remain DB-resolved and redacted, and the implementation does not call its own RPC endpoints over HTTP.
10. GCS and CodeSandbox create/termination behavior is unchanged.

## Verification Expectations

- Add/adjust provider and route tests for ensure-before-create ordering, reuse of an existing Codespace, ensure failure, rollback after initialization failure, delete-after-teardown ordering, active-session protection, already-absent deletion, remote-delete failure, and non-Codespaces regression coverage.
- Verify concurrent create/terminate and RPC operations respect per-credential locks and active-token constraints.
- Update manual HTTP/API documentation and `ai/project-overview.md` to state the revised Codespaces lifecycle behavior.
