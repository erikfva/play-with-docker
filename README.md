# play-with-docker

This is a **multi-provider VPS orchestrator** that exposes a unified API to manage temporary virtual development environments.

> **Note:** The `pwd` (Play with Docker) provider is a demo stub only. The Play with Docker service ([labs.play-with-docker.com](https://labs.play-with-docker.com)) has been deprecated and is no longer available as of March 2026. The `pwd` provider will not be implemented and exists solely as a template reference for adding new providers.

## Requirements

- Docker + Docker Compose
- S3-compatible bucket credentials (for `s3fs` mount mode and/or S3 API credential loading)
- Google service account JSON for Cloud Shell API access

## Quick Start

1. Copy env file:
```bash
cp .env.example .env
```

2. Edit `.env` values.

3. Run:
```bash
docker compose up --build
```

4. Health check:
```bash
curl http://localhost:3000/health
```

## Credential Modes

The app supports two modes controlled by `S3FS_ENABLED`.

Provider credentials are stored under provider-specific folders in the S3 bucket
or local mount:
- Google Cloud Shell (`gcs`): `gcloud/`
- CodeSandbox (`codesandbox`): `codesandbox/`
- GitHub Codespaces (`codespaces`): `codespaces/`

### Mode A: `s3fs` enabled (`S3FS_ENABLED=1`)

- Entrypoint mounts `S3_BUCKET` to `S3_MOUNT_DIR` using `s3fs`.
- Request credential references should point to files inside the mounted credential folders.

### Mode B: `s3fs` disabled (`S3FS_ENABLED=0`)

- No FUSE mount is attempted.
- Per-request credential references are downloaded from S3 using the SDK and written to temp files in `/tmp`.
- GCS credential references can be:
  - `s3://bucket/gcloud/key.json`, or
  - `gcloud/key.json` (uses `S3_BUCKET`)

Startup logs show active mode:
- `Credential mode: s3fs ...`
- `Credential mode: s3-api ...`

### Local development override (`NODE_ENV=local`)

When `NODE_ENV=local`, the app reads provider credential files from the local folder configured by `S3_MOUNT_DIR` instead of downloading them from S3.

In this mode, request credential references can be:
- `gcloud/key.json` under `S3_MOUNT_DIR`
- `s3://bucket/gcloud/key.json`, which resolves to `S3_MOUNT_DIR/gcloud/key.json`

Startup logs show:
- `Credential mode: local ...`

## Environment Variables

Core:
- `PORT`
- `SERVER_TOKEN`

Google credentials:
- `GOOGLE_APPLICATION_CREDENTIALS_FILE` (compose-only host bind source for `s3fs` mode)
- `GOOGLE_APPLICATION_CREDENTIALS` is deprecated for provider selection. New GCS create requests must send `x-google-credentials` or body `credentialRef`/`googleCredentialRef`.

CodeSandbox credentials:
- New CodeSandbox create requests must send `x-codesandbox-credentials` or body `credentialRef`.

Codespaces credentials:
- New Codespaces create requests must send `x-codespaces-credentials` or body `credentialRef`.
- The credential file must contain a GitHub Personal Access Token with the `codespace` scope.
- Accepted formats (any of the following, stored under `codespaces/`):
  - JSON with a `token` field, e.g. `{"token":"ghp_..."}`
  - Plain text containing only the token, e.g. `ghp_...`
- GitHub REST API versioning uses header `X-GitHub-Api-Version: 2026-03-10`.

Codespaces provider options:
- `CODESPACES_DEFAULT_REPOSITORY` (default `vm-manager235-1/test` for RPC creation via `gh`)
- `CODESPACES_DEFAULT_REPOSITORY_ID` (template repo ID)
- `CODESPACES_DEFAULT_MACHINE` (default `basicLinux32gb`)
- `CODESPACES_DEFAULT_GEO` (default `UsEast`)
- `CODESPACES_DEFAULT_IDLE_TIMEOUT_MINUTES` (default `30`)
- `CODESPACES_DEFAULT_RETENTION_PERIOD_MINUTES` (default `1440`)
- `CODESPACES_KEEP_ALIVE_ENABLED` (default `true`)
- `CODESPACES_KEEP_ALIVE_INTERVAL_MINUTES` (default `20`)

S3:
- `S3FS_ENABLED` (`1` or `0`)
- `S3_BUCKET`
- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `AWS_SESSION_TOKEN` (optional)
- `S3_REGION` (optional)
- `S3_ENDPOINT` (optional for S3-compatible providers)
- `S3_MOUNT_DIR` (`s3fs` mode)
- `S3FS_EXTRA_OPTS` (`s3fs` mode)

## API

All `/api/v1/sessions/*` endpoints require:
- Header `x-server-token: <SERVER_TOKEN>` or `Authorization: Bearer <SERVER_TOKEN>`

Examples:

Create session:
```bash
curl -X POST http://localhost:3000/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -H "x-google-credentials: gcloud/key.json" \
  -d '{"provider":"gcs"}'
```

Create CodeSandbox session:
```bash
curl -X POST http://localhost:3000/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -H "x-codesandbox-credentials: codesandbox/account.json" \
  -d '{"provider":"codesandbox"}'
```

Create GitHub Codespaces session:
```bash
curl -X POST http://localhost:3000/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -H "x-codespaces-credentials: codespaces/token.json" \
  -d '{"provider":"codespaces"}'
```
Before creating the session, the Codespaces provider ensures that the registered
account has a backing Codespace, reusing an existing one or creating one when
needed. Deleting the session stops it and deletes that exact Codespace from
GitHub; after successful remote cleanup, the local session row is deleted. If remote cleanup fails, the row remains so termination can be retried.

The GitHub PAT must have the `codespace` scope. Create one at
https://github.com/settings/tokens (fine-grained tokens need
`Codespaces: read/write`). The token is never stored or logged; only a
`sha256` fingerprint is persisted in the DB.

List available Codespaces credentials:
```bash
curl http://localhost:3000/api/v1/sessions/codespaces-credentials \
  -H "x-server-token: $SERVER_TOKEN"
```

Run command in a Codespaces session:
```bash
curl -X POST http://localhost:3000/api/v1/sessions/<SESSION_ID>/command \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -H "x-codespaces-credentials: codespaces/token.json" \
  -d '{"command":"docker ps"}'
```

List supported providers:
```bash
curl http://localhost:3000/api/v1/sessions/providers/supported \
  -H "x-server-token: $SERVER_TOKEN"
```

List available Google credentials:
```bash
curl http://localhost:3000/api/v1/sessions/google-credentials \
  -H "x-server-token: $SERVER_TOKEN"
```

Run command in session:
```bash
curl -X POST http://localhost:3000/api/v1/sessions/<SESSION_ID>/command \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -d '{"command":"echo hello"}'
```

### Codespaces RPC API

The dedicated Codespaces RPC endpoint allows executing provider-level actions, such as ensuring a Codespace exists on a registered VPS account before starting a session:

```bash
POST /api/v1/rpc/:action
```

Supported actions:
- `ensure`: Checks GitHub via `gh` CLI whether a Codespace already exists for the account. If none exists, creates one using `CODESPACES_DEFAULT_REPOSITORY` (`vm-manager235-1/test`).
- `list`: Lists live Codespaces for one DB-registered Codespaces credential without creating, starting, stopping, deleting, or persisting any session.
- `delete`: Deletes inactive Codespaces for a named target or `first`. With `target: "all"`, sweeps every registered Codespaces credential unless a credential reference is supplied to scope the sweep to one account.

List example:
```bash
curl -X POST http://localhost:3000/api/v1/rpc/list \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -H "x-codespaces-credentials: etecnologysys1alwaysdata" \
  -d '{"provider":"codespaces"}'
```

Delete examples:
```bash
# Delete one named Codespace
curl -X POST http://localhost:3000/api/v1/rpc/delete \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -H "x-codespaces-credentials: etecnologysys1alwaysdata" \
  -d '{"provider":"codespaces","target":"octocat-test-abc123"}'

# Delete the first Codespace returned by GitHub (it must be stopped)
curl -X POST http://localhost:3000/api/v1/rpc/delete \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -H "x-codespaces-credentials: etecnologysys1alwaysdata" \
  -d '{"provider":"codespaces","target":"first"}'

# Delete stopped Codespaces for one registered account
curl -X POST http://localhost:3000/api/v1/rpc/delete \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -H "x-codespaces-credentials: etecnologysys1alwaysdata" \
  -d '{"provider":"codespaces","target":"all"}'

# Delete every stopped Codespace across registered accounts (no credential header)
curl -X POST http://localhost:3000/api/v1/rpc/delete \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -d '{"provider":"codespaces","target":"all"}'
```

Example:
```bash
curl -X POST http://localhost:3000/api/v1/rpc/ensure \
  -H "Content-Type: application/json" \
  -H "x-server-token: $SERVER_TOKEN" \
  -H "x-codespaces-credentials: etecnologysys1alwaysdata" \
  -d '{
    "provider": "codespaces",
    "repository": "vm-manager235-1/test",
    "machine": "basicLinux32gb"
  }'
```

Response when created (`201 Created`):
```json
{
  "action": "ensure",
  "provider": "codespaces",
  "credentialRef": "etecnologysys1alwaysdata",
  "created": true,
  "providerSessionId": "octocat-test-abc123",
  "codespace": {
    "name": "octocat-test-abc123",
    "displayName": "Test Codespace",
    "state": "Available",
    "status": "RUNNING",
    "machine": "basicLinux32gb",
    "location": "WestUs2",
    "webIdeUrl": "https://octocat-test-abc123.github.dev",
    "sshCommand": "gh codespace ssh -c octocat-test-abc123"
  }
}
```

If a Codespace already exists on the account, it returns `200 OK` with `"created": false` without provisioning a duplicate.

## Render Notes

Render does not provide privileged container features required for FUSE mounting (`/dev/fuse`, `SYS_ADMIN`), so `s3fs` mode is not suitable there.

Use:
- `S3FS_ENABLED=0`
- S3 API credential loading mode
- No FUSE mount expectations
