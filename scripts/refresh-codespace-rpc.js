#!/usr/bin/env node
'use strict';

/**
 * scripts/refresh-codespace-rpc.js
 *
 * Refreshes the Codespace VM for a single registered VPS credential by
 * orchestrating two RPC calls against the backend:
 *
 *   1. POST /api/v1/rpc/delete  { provider: "codespaces", target: "all" }
 *      — scoped to the given credential via X-Codespaces-Credentials header.
 *        Deletes every stopped (inactive) codespace on that account. Active
 *        codespaces are skipped (the RPC enforces an inactive-only safety
 *        guard) and reported in the response.
 *
 *   2. POST /api/v1/rpc/ensure   { provider: "codespaces", machine: "..." }
 *      — Checks whether a codespace exists for the account. If one already
 *        exists (e.g. an active one that survived step 1), returns it with
 *        created:false. If none exists, provisions a new codespace from
 *        CODESPACES_DEFAULT_REPOSITORY (default vm-manager235-1/test) and
 *        polls until it becomes active or the 60s readiness window expires.
 *
 * The credential must be registered in the backend `vps` table
 * (provider = 'codespaces', name = <credentialRef>). Tokens are resolved
 * server-side from the database — this script never handles GitHub tokens.
 *
 * Usage:
 *   node scripts/refresh-codespace-rpc.js --credential-ref <name> [options]
 *
 * Options:
 *   --credential-ref <name>   VPS credential name (required).
 *   --machine <name>          Machine type for ensure (default: basicLinux32gb).
 *   --repository <owner/repo> Repository for ensure (default: server's
 *                             CODESPACES_DEFAULT_REPOSITORY).
 *   --skip-delete             Skip the delete step; only run ensure.
 *   --skip-ensure             Skip the ensure step; only run delete.
 *   --dry-run                 Print what would be done without calling the API.
 *   --url <url>               API base URL (default: $PWD_API_URL or
 *                             http://localhost:$PORT).
 *   --token <tok>             Server token (default: $SERVER_TOKEN).
 *   --json                    Print raw API responses as JSON.
 *   --help                    Show this help.
 *
 * Examples:
 *   node scripts/refresh-codespace-rpc.js --credential-ref vm-manager234
 *   node scripts/refresh-codespace-rpc.js --credential-ref vm-manager234 --machine largeLinux32gb
 *   SERVER_TOKEN=xxx PWD_API_URL=http://localhost:3200 node scripts/refresh-codespace-rpc.js --credential-ref etecnologysys1alwaysdata
 */

const fs = require('fs');
const path = require('path');

// ── Env loading ──────────────────────────────────────────────────────────────

function loadEnvFile(filePath, override = false) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return;
  }

  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!match) continue;

    const key = match[1];
    if (!override && process.env[key] !== undefined) continue;

    let value = match[2].trim();
    if (
      value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }

    process.env[key] = value;
  }
}

loadEnvFile(path.resolve(__dirname, '..', '.env'), true);
loadEnvFile(path.resolve(__dirname, '.env'), true);

const { resolveApiBase, ApiBaseConfigError } = require('./lib/api-base');

// ── Args ─────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);

function getArg(flag, defaultValue) {
  const index = args.indexOf(flag);
  if (index !== -1 && args[index + 1] && !args[index + 1].startsWith('--')) {
    return args[index + 1];
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : defaultValue;
}

function hasFlag(flag) {
  return args.includes(flag);
}

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`Usage: node scripts/refresh-codespace-rpc.js --credential-ref <name> [options]

Options:
  --credential-ref <name>   VPS credential name registered in the backend (required).
  --machine <name>          Machine type for ensure (default: basicLinux32gb).
  --repository <owner/repo> Repository for ensure (default: server's
                            CODESPACES_DEFAULT_REPOSITORY).
  --skip-delete             Skip the delete step; only run ensure.
  --skip-ensure             Skip the ensure step; only run delete.
  --dry-run                 Print what would be done without calling the API.
  --url <url>               API base URL (default: $PWD_API_URL or http://localhost:$PORT).
  --token <tok>             Server token (default: $SERVER_TOKEN).
  --json                    Print raw API responses as JSON.
  --help                    Show this help.

Flow:
  1. POST /api/v1/rpc/delete  (target: "all", scoped to credential-ref)
     Deletes all stopped codespaces on the account. Active codespaces are skipped.
  2. POST /api/v1/rpc/ensure  (machine, repository)
     Creates a new codespace if none exists, or returns the existing one.

The credential must be registered in the backend vps table (provider=codespaces).
Tokens are resolved server-side from the database.

Examples:
  node scripts/refresh-codespace-rpc.js --credential-ref vm-manager234
  node scripts/refresh-codespace-rpc.js --credential-ref vm-manager234 --machine largeLinux32gb
  SERVER_TOKEN=xxx PWD_API_URL=http://localhost:3200 node scripts/refresh-codespace-rpc.js --credential-ref etecnologysys1alwaysdata`);
  process.exit(0);
}

// ── Config ───────────────────────────────────────────────────────────────────

const credentialRef = getArg('--credential-ref', null);
if (!credentialRef) {
  console.error('ERROR: --credential-ref <name> is required.');
  console.error('       Pass the VPS credential name registered in the backend.');
  process.exit(2);
}

const rawBase = getArg(
  '--url',
  process.env.PWD_API_URL
    || process.env.API_BASE_URL
    || `http://localhost:${process.env.PORT || 3000}`
);
let baseUrl;
try {
  baseUrl = resolveApiBase(rawBase);
} catch (err) {
  if (err instanceof ApiBaseConfigError) {
    console.error(`ERROR: ${err.code ? `${err.code} ` : ''}${err.message}`);
  } else {
    console.error(`ERROR: ${err.message}`);
  }
  process.exit(1);
}

const serverToken = getArg('--token', process.env.SERVER_TOKEN || '');
if (!serverToken) {
  console.error('ERROR: Server token is required. Set SERVER_TOKEN env var or pass --token <token>');
  process.exit(1);
}

const machine = getArg('--machine', 'basicLinux32gb');
const repository = getArg('--repository', null);
const skipDelete = hasFlag('--skip-delete');
const skipEnsure = hasFlag('--skip-ensure');
const dryRun = hasFlag('--dry-run');
const jsonOutput = hasFlag('--json');

// ── API helpers ──────────────────────────────────────────────────────────────

async function rpcCall(action, body, extraHeaders = {}) {
  const url = `${baseUrl}/api/v1/rpc/${action}`;
  const headers = {
    'Content-Type': 'application/json',
    'x-server-token': serverToken,
    'x-codespaces-credentials': credentialRef,
    ...extraHeaders,
  };

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  let payload;
  const text = await response.text();
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text };
  }

  return { status: response.status, ok: response.ok, data: payload };
}

// ── Step 1: Delete all stopped codespaces ────────────────────────────────────

async function runDelete() {
  console.log(`\n── Step 1: Delete all stopped codespaces for "${credentialRef}" ──\n`);

  if (dryRun) {
    console.log('[dry-run] Would call:');
    console.log(`  POST ${baseUrl}/api/v1/rpc/delete`);
    console.log(`  x-codespaces-credentials: ${credentialRef}`);
    console.log(`  body: { "provider": "codespaces", "target": "all" }`);
    return { skipped: true };
  }

  const body = { provider: 'codespaces', target: 'all' };

  let result;
  try {
    result = await rpcCall('delete', body);
  } catch (err) {
    console.error(`Network error during delete: ${err.message}`);
    console.error(`Is the server running at ${baseUrl}?`);
    return { error: err.message };
  }

  if (jsonOutput) {
    console.log(JSON.stringify(result.data, null, 2));
  }

  if (!result.ok) {
    const code = result.data?.code || 'UNKNOWN';
    const message = result.data?.error || result.data?.raw || `HTTP ${result.status}`;
    console.error(`✗ Delete failed: HTTP ${result.status} (${code})`);
    console.error(`  ${message}`);
    return { error: message, code, status: result.status };
  }

  const data = result.data;
  const summary = data.summary;

  if (summary) {
    console.log(`  VPS processed    : ${summary.vpsProcessed}`);
    console.log(`  VPS succeeded    : ${summary.vpsSucceeded}`);
    console.log(`  VPS partial      : ${summary.vpsPartial}`);
    console.log(`  VPS failed       : ${summary.vpsFailed}`);
    console.log(`  Codespaces inspected : ${summary.totalInspected}`);
    console.log(`  Deleted          : ${summary.deletedCount}`);
    console.log(`  Skipped (active) : ${summary.skippedCount}`);
    console.log(`  Errors           : ${summary.errorCount}`);

    const results = data.results || [];
    for (const r of results) {
      const statusIcon = r.status === 'ok' ? '✓' : r.status === 'partial' ? '!' : '✗';
      console.log(`\n  ${statusIcon} ${r.credentialRef} (${r.status})`);
      for (const d of (r.deleted || [])) {
        console.log(`    deleted: ${d.name} (${d.state} → ${d.status})`);
      }
      for (const s of (r.skipped || [])) {
        console.log(`    skipped: ${s.name} — ${s.reason} (${s.state}/${s.status})`);
      }
      for (const e of (r.errors || [])) {
        console.log(`    error  : [${e.scope}] ${e.code || ''} ${e.message || ''}`);
      }
    }
  } else {
    // Single-credential response (named/first target) — not expected for target:all,
    // but handle gracefully.
    console.log(`  deleted: ${data.deleted}`);
    if (data.codespace) {
      console.log(`  codespace: ${data.codespace.name} (${data.codespace.state})`);
    }
  }

  return { ok: true, summary };
}

// ── Step 2: Ensure a codespace exists (create if none) ───────────────────────

async function runEnsure() {
  console.log(`\n── Step 2: Ensure a codespace exists for "${credentialRef}" ──\n`);

  const ensureBody = { provider: 'codespaces', machine };
  if (repository) {
    ensureBody.repository = repository;
  }

  if (dryRun) {
    console.log('[dry-run] Would call:');
    console.log(`  POST ${baseUrl}/api/v1/rpc/ensure`);
    console.log(`  x-codespaces-credentials: ${credentialRef}`);
    console.log(`  body: ${JSON.stringify(ensureBody)}`);
    return { skipped: true };
  }

  let result;
  try {
    result = await rpcCall('ensure', ensureBody);
  } catch (err) {
    console.error(`Network error during ensure: ${err.message}`);
    console.error(`Is the server running at ${baseUrl}?`);
    return { error: err.message };
  }

  if (jsonOutput) {
    console.log(JSON.stringify(result.data, null, 2));
  }

  if (!result.ok) {
    const code = result.data?.code || 'UNKNOWN';
    const message = result.data?.error || result.data?.raw || `HTTP ${result.status}`;
    console.error(`✗ Ensure failed: HTTP ${result.status} (${code})`);
    console.error(`  ${message}`);
    return { error: message, code, status: result.status };
  }

  const data = result.data;
  const created = data.created;
  const codespace = data.codespace;

  if (created) {
    console.log(`  ✓ Created new codespace: ${codespace.name}`);
  } else {
    console.log(`  ✓ Existing codespace found: ${codespace.name}`);
  }

  console.log(`    state      : ${codespace.state}`);
  console.log(`    status     : ${codespace.status}`);
  console.log(`    machine    : ${codespace.machine}`);
  console.log(`    location   : ${codespace.location || 'n/a'}`);
  console.log(`    webIdeUrl  : ${codespace.webIdeUrl || 'n/a'}`);
  console.log(`    sshCommand : ${codespace.sshCommand}`);

  return { ok: true, created, codespace };
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const overallStart = Date.now();

  console.log(`Credential : ${credentialRef}`);
  console.log(`API base   : ${baseUrl}`);
  console.log(`Machine    : ${machine}`);
  if (repository) console.log(`Repository : ${repository}`);
  console.log(`Steps      : ${[
    !skipDelete ? 'delete-all' : null,
    !skipEnsure ? 'ensure' : null,
  ].filter(Boolean).join(' → ')}`);

  const deleteResult = !skipDelete ? await runDelete() : { skipped: true };
  const ensureResult = !skipEnsure ? await runEnsure() : { skipped: true };

  const totalMs = Date.now() - overallStart;

  console.log(`\n${'═'.repeat(60)}`);
  console.log('SUMMARY');
  console.log('═'.repeat(60));

  if (deleteResult.skipped) {
    console.log('  Delete : skipped');
  } else if (deleteResult.ok) {
    const s = deleteResult.summary;
    if (s) {
      console.log(`  Delete : ✓ ${s.deletedCount} deleted, ${s.skippedCount} skipped, ${s.errorCount} errors`);
    } else {
      console.log('  Delete : ✓ done');
    }
  } else {
    console.log(`  Delete : ✗ failed — ${deleteResult.error || 'unknown'}`);
  }

  if (ensureResult.skipped) {
    console.log('  Ensure : skipped');
  } else if (ensureResult.ok) {
    const action = ensureResult.created ? 'created' : 'existing';
    const cs = ensureResult.codespace;
    console.log(`  Ensure : ✓ ${action} — ${cs.name} (${cs.state}/${cs.status})`);
  } else {
    console.log(`  Ensure : ✗ failed — ${ensureResult.error || 'unknown'}`);
  }

  console.log(`  Time   : ${totalMs}ms`);
  console.log('═'.repeat(60));

  const deleteOk = deleteResult.skipped || deleteResult.ok;
  const ensureOk = ensureResult.skipped || ensureResult.ok;
  const overallOk = deleteOk && ensureOk;

  if (jsonOutput) {
    console.log('\n' + JSON.stringify({
      ok: overallOk,
      credentialRef,
      delete: deleteResult,
      ensure: ensureResult,
      totalMs,
    }, null, 2));
  }

  process.exit(overallOk ? 0 : 1);
}

main().catch((err) => {
  console.error('Unexpected error:', err.message);
  if (err.stack && process.env.DEBUG) console.error(err.stack);
  process.exit(1);
});
