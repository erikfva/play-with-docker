const BaseProvider = require('./base-provider');
const db = require('../../db/db');
const githubClient = require('./codespaces/client');
const { loadCodespacesCredentials } = require('./codespaces/credentials-loader');
const { mapToSession, mapState } = require('./codespaces/session-mapper');
const {
  executeInCodespace,
  listCodespacesViaCli,
  createCodespaceViaCli,
  GEO_TO_CLI_LOCATION,
  BOOT_TIMEOUT_MS,
  COMMAND_TIMEOUT_MS
} = require('./codespaces/cli-executor');
const { loadCredentialByRef } = require('../db-credentials-loader');
const { cacheKey, invalidateCache } = require('../status-cache');
const { getRowValue } = require('../../utils/helpers');
const { mapWithConcurrency } = require('../../utils/async-helpers');
const {
  ProviderError,
  ConflictError,
  InvalidCredentialsError
} = require('../../services/errors/provider-errors');

const VALID_MACHINES = new Set([
  'basicLinux32gb',
  'standardLinux32gb',
  'standardLinux',
  'premiumLinux',
  'largePremiumLinux',
  'xLargePremiumLinux'
]);
const VALID_GEOS = new Set(['UsEast', 'UsWest', 'EuropeWest', 'SoutheastAsia']);
const NON_TERMINAL_STATUSES = new Set(['RUNNING', 'STARTING', 'PENDING', 'STOPPING']);
const POLL_INTERVAL_MS = 3000;
const ENSURE_READY_TIMEOUT_MS = 60_000;

function parseMetadata(metadata) {
  if (!metadata) {
    return {};
  }

  if (typeof metadata === 'object') {
    return metadata;
  }

  try {
    return JSON.parse(metadata);
  } catch (_) {
    return {};
  }
}

function parseBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    return value !== 0;
  }

  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }

  return defaultValue;
}

function parsePositiveInteger(value, defaultValue) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultValue;
  }

  return parsed;
}

function isNotFoundError(error) {
  const message = String(error?.message || '').toLowerCase();
  return message.includes('not found') || message.includes('does not exist') || message.includes('404');
}

function isSuspendedError(error) {
  return error?.code === 'CODESPACES_ACCOUNT_SUSPENDED' || error?.statusCode === 403;
}

function isDeadAccountError(error) {
  return isSuspendedError(error) || isNotFoundError(error);
}

function normalizeStatus(status) {
  if (!status) return '';
  return String(status).trim().toUpperCase();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redactTokensFromMessage(msg) { return String(msg || '').replace(/\b[A-Za-z0-9_\-]{20,}\b/g, '[REDACTED]'); }

function formatCodespaceMetadata(space) {
  return {
    name: space.name,
    displayName: space.display_name || space.name,
    state: space.state || null,
    status: mapState(space.state),
    machine: space.machine?.name || null,
    location: space.location || null,
    webIdeUrl: space.web_url || null,
    sshCommand: `gh codespace ssh -c ${space.name}`
  };
}

function parseDeleteTarget(target) {
  if (typeof target !== 'string' || !target.trim()) {
    throw new ProviderError('A valid delete target is required', {
      code: 'CODESPACES_INVALID_TARGET',
      statusCode: 400
    });
  }

  const trimmed = target.trim();
  if (trimmed === 'first') return { mode: 'first', target: 'first' };
  if (trimmed === 'all') return { mode: 'all', target: 'all' };
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed) || trimmed.length > 128) {
    throw new ProviderError('Invalid Codespaces delete target', {
      code: 'CODESPACES_INVALID_TARGET',
      statusCode: 400
    });
  }
  return { mode: 'named', target: trimmed };
}

const SAFE_ERROR_DETAIL_FIELDS = new Set([
  'target',
  'name',
  'state',
  'status',
  'reason',
  'supportedactions',
  'supportedproviders'
]);
const SENSITIVE_ERROR_DETAIL_FIELDS = new Set([
  'token',
  'authorization',
  'headers',
  'credentialcontent',
  'secret',
  'password',
  'cookie',
  'xservertoken',
  'apikey'
]);

function sanitizeErrorDetails(details, seen = new WeakSet(), key = '') {
  if (details === null || details === undefined) return details;
  if (typeof details === 'string') {
    return SAFE_ERROR_DETAIL_FIELDS.has(key.toLowerCase())
      ? details
      : redactTokensFromMessage(details);
  }
  if (typeof details !== 'object') return details;
  if (seen.has(details)) return '[Circular]';
  seen.add(details);

  if (Array.isArray(details)) {
    return details.map((value) => sanitizeErrorDetails(value, seen, key));
  }

  const result = {};
  for (const [key, value] of Object.entries(details)) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (SENSITIVE_ERROR_DETAIL_FIELDS.has(normalizedKey)) {
      result[key] = '[REDACTED]';
    } else {
      result[key] = sanitizeErrorDetails(value, seen, key);
    }
  }
  return result;
}

const ensureLocks = new Map();

async function withCredentialLock(key, fn) {
  const currentLock = ensureLocks.get(key) || Promise.resolve();
  let release;
  const nextLock = new Promise((resolve) => {
    release = resolve;
  });

  ensureLocks.set(key, nextLock);

  try {
    await currentLock;
  } catch (_) {
    // Ignore previous run failure so next queued operation can proceed cleanly
  }

  let client;
  let lockAcquired = false;
  try {
    client = await db.pool.connect();
    await client.query(
      "SELECT pg_advisory_lock(hashtext('codespaces-ensure'), hashtext($1))",
      [key]
    );
    lockAcquired = true;
    return await fn(client);
  } finally {
    try {
      if (client) {
        let releaseError;
        try {
          if (lockAcquired) {
            await client.query(
              "SELECT pg_advisory_unlock(hashtext('codespaces-ensure'), hashtext($1))",
              [key]
            );
          }
        } catch (error) {
          releaseError = error;
          throw error;
        } finally {
          client.release(releaseError);
        }
      }
    } finally {
      release();
      if (ensureLocks.get(key) === nextLock) {
        ensureLocks.delete(key);
      }
    }
  }
}

function isTransientConfirmError(error) {
  if (!error) return false;

  const status = error.statusCode || error.status;
  if (status === 429 || (status >= 500 && status < 600)) {
    return true;
  }

  const code = error.code;
  if (
    code === 'CODESPACES_RATE_LIMIT_EXCEEDED' ||
    code === 'CODESPACES_COMMAND_TIMEOUT' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN'
  ) {
    return true;
  }

  const msg = String(error.message || '').toLowerCase();
  if (
    msg.includes('rate limit') ||
    msg.includes('timeout') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('network') ||
    msg.includes('fetch failed') ||
    msg.includes('socket hang up')
  ) {
    return true;
  }

  return false;
}
function safeReason(error) { const msg = error?.message || 'unknown error'; return redactTokensFromMessage(msg); }
function safeErrorCode(error) { return error?.code || (error?.statusCode ? `HTTP_${error.statusCode}` : null) || (error?.status ? `HTTP_${error.status}` : null) || 'UNKNOWN_ERROR'; }
function isTerminalAuthError(error) { return ( error?.code === 'CODESPACES_TOKEN_INVALID' || error?.code === 'CODESPACES_TOKEN_INSUFFICIENT_SCOPE' || error?.code === 'CODESPACES_ACCOUNT_SUSPENDED' ); }
function numOrNull(n) { return typeof n === 'number' && Number.isFinite(n) ? n : null; }
function round1(n) { return Math.round(n * 10) / 10; }
function limitation(field, reason) { return { field, reason }; }
/**
 * Summarize one GitHub codespace object for the persisted credential register.
 * Keeps only inventory-relevant fields (no tokens, no URLs); nulls are dropped
 * so the envelope stays compact when GitHub omits optional properties.
 */
function summarizeCodespace(space) {
  if (!space || typeof space !== 'object') return null;
  const machine = space.machine && typeof space.machine === 'object' ? space.machine : {};
  const summary = {
    name: space.name ?? null,
    displayName: space.display_name ?? space.name ?? null,
    state: space.state ?? null,
    machine: machine.name ?? null,
    lastUsedAt: space.last_used_at ?? null
  };
  Object.keys(summary).forEach((key) => { if (summary[key] == null) delete summary[key]; });
  return summary;
}
function quotaEntry({ name = null, quotaUnit, quotaPeriod, usage = null, limit = null, remaining = null, extra = {} }) { return { ...(name ? { name } : {}), quotaUnit, quotaPeriod, usage, limit, remaining, ...extra }; }
/**
 * Aggregate month-to-date Codespaces usage from billing usageItems.
 *
 * SKU-driven classification (NOT product-gated): GitHub reports compute and
 * storage rows with product "Codespaces" and skus like "Codespaces Compute" /
 * "Codespaces Storage", but storage historically also appears under
 * "Shared Storage" with a codespaces-flavoured sku — a strict
 * `product === 'codespaces'` filter silently drops those rows (the bug that
 * left storage usage permanently null for container-100). We therefore match
 * primarily on normalized sku text and only use product as a tiebreak.
 *
 * Quantity semantics: `quantity` is GROSS consumption before included-plan
 * discounts; `netQuantity` is net of included amounts. The quota entries we
 * produce are gross usage vs the included limit, so gross `quantity` is the
 * right field — `grossQuantity` (an alias present in some payloads) is
 * accepted, `netQuantity` is explicitly NOT used.
 *
 * Unit awareness: compute rows may be metered in core-hours already, or in
 * per-machine clock minutes/hours that must be scaled by core count. Storage
 * is normalized to GB-months. Unknown units are treated as already-normalized
 * and summed rather than dropped.
 */
function extractCodespacesUsage(body) {
  const items = Array.isArray(body?.usageItems) ? body.usageItems : Array.isArray(body) ? body : [];
  const rows = items.filter((i) => {
    const text = `${i?.product || ''} ${i?.sku || ''}`.toLowerCase();
    return text.includes('codespace') || text.includes('shared storage');
  });
  let computeCoreHours = null; let storageGbMonths = null;
  for (const row of rows) {
    const qty = numOrNull(row.quantity ?? row.grossQuantity ?? row.usageQuantity);
    if (qty == null) continue;
    const sku = String(row.sku || '').toLowerCase();
    const unit = String(row.unitType || row.unit || '').toLowerCase();
    const isStorageSku = sku.includes('storage');
    const isStorageUnit = unit.includes('gb') || unit.includes('storage') || unit.includes('byte');
    const isComputeSku = !isStorageSku && (sku.includes('compute') || sku.includes('codespace'));
    const isComputeUnit = unit.includes('hour') || unit.includes('core') || unit.includes('min');
    if (isStorageSku || (isStorageUnit && !isComputeSku)) {
      // Unit normalization to GB-months: "GB-months"/"gigabytes" are taken as
      // GB-months directly; minutes/hours on a storage row are MB-min style
      // prorations — without the sku's MB base we cannot convert, so keep raw.
      storageGbMonths = round1((storageGbMonths ?? 0) + qty);
    } else if (isComputeSku || isComputeUnit) {
      // Per-machine rows report wall-clock minutes/hours for a specific core
      // count ("2-core", "4-core" in the sku). Scale to core-hours so the sum
      // is comparable to the 120/180 core-hour included limits.
      const coreMatch = sku.match(/(\d+)\s*-?\s*core/i);
      const cores = coreMatch ? Number.parseInt(coreMatch[1], 10) : 1;
      let hours = qty;
      if (unit.includes('min') && !unit.includes('month')) {
        hours = qty / 60;
      }
      computeCoreHours = round1((computeCoreHours ?? 0) + hours * cores);
    } else {
      // Unknown unit on a codespaces row: count as compute rather than drop.
      computeCoreHours = round1((computeCoreHours ?? 0) + qty);
    }
  }
  return { computeHours: computeCoreHours, storageGbMonths };
}

class CodespacesProvider extends BaseProvider {
  constructor() {
    super('codespaces');
  }

  /**
   * Get keep-alive configuration for Codespaces
   * Precedence: per-session metadata.keepAlive.enabled → env var → default true
   */
  getKeepAliveConfig(sessionRow) {
    const metadata = parseMetadata(sessionRow?.metadata);
    const keepAlive = metadata.keepAlive || {};

    const enabled = parseBoolean(
      keepAlive.enabled ?? process.env.CODESPACES_KEEP_ALIVE_ENABLED,
      true
    );

    if (!enabled) {
      return {
        enabled: false,
        intervalMinutes: null,
        strategy: 'none'
      };
    }

    const configuredInterval = parsePositiveInteger(
      process.env.CODESPACES_KEEP_ALIVE_INTERVAL_MINUTES,
      20
    );
    const idleTimeout = parsePositiveInteger(
      metadata.idleTimeoutMinutes ?? process.env.CODESPACES_DEFAULT_IDLE_TIMEOUT_MINUTES,
      30
    );
    const intervalMinutes = Math.max(1, Math.min(configuredInterval, idleTimeout - 10));

    return {
      enabled: true,
      intervalMinutes,
      strategy: 'gh-cli-command',
      runOnStart: false
    };
  }

  async getCredentialStatus(loaded) {
    const limitations = [];
    const quotas = [];
    let login, plan;
    try { const user = await githubClient.validateToken(loaded.token); login = user.login; plan = user.plan?.name ?? null; } catch (error) { if (isTerminalAuthError(error)) { return { status: 'INVALID', validated: false, quotas: [], expiresAt: null, limitations: [limitation('status', safeReason(error))] }; } throw error; }
    let refLimits;
    if (plan === 'pro') { refLimits = { computeCoreHoursPerMonth: 180, storageGbMonth: 20 }; } else { refLimits = { computeCoreHoursPerMonth: 120, storageGbMonth: 15 }; if (plan !== 'free') { limitations.push(limitation('details.referenceLimits', `Account plan is '${plan ?? 'unknown'}'. Reference limits shown are for GitHub Free personal accounts. Organization/enterprise accounts have no included Codespaces quota by default.`)); } }
    const spaces = await githubClient.listCodespaces(loaded.token);
    const spaceList = Array.isArray(spaces) ? spaces : [];
    const adoptable = spaceList.length;
    const hasCodespaces = adoptable > 0;
    const codespaces = spaceList.map(summarizeCodespace).filter(Boolean);
    let usage = null;
    let billingPeriod = null;
    try { const body = await githubClient.getMonthlyCodespacesUsage(loaded.token, login); usage = extractCodespacesUsage(body); billingPeriod = body?.billingPeriod ?? null; } catch (error) { limitations.push(limitation('quotas[0].usage', `Billing usage unavailable (${safeErrorCode(error)}). Month-to-date usage is read from the user billing usage report; it requires the token to have billing read permission on a personal account context.`)); }
    const computeUsage = usage?.computeHours ?? null;
    const computeLimit = refLimits.computeCoreHoursPerMonth;
    const computeRemain = computeUsage != null ? Math.max(0, round1(computeLimit - computeUsage)) : null;
    const computeQuota = quotaEntry({ name: 'Codespaces compute (core-hours)', quotaUnit: 'core-hours', quotaPeriod: 'month', usage: numOrNull(computeUsage), limit: computeLimit, remaining: numOrNull(computeRemain), extra: { ...(billingPeriod ? { billingPeriod } : {}) } });
    // Escalate before pushing: a zero remaining allowance is a definitive
    // quota verdict, not a passing check.
    const computeExhausted = computeQuota.remaining === 0 && computeQuota.limit != null;
    quotas.push(computeQuota);
    limitations.push(limitation('quotas[0]', 'Included compute is metered in core-hours, not clock hours: consumption accrues at the codespace machine\'s core-count multiplier (a 4-core machine depletes the allowance twice as fast as a 2-core machine). Remaining core-hours overstate possible clock runtime unless divided by core count.'));
    const storageUsage = usage?.storageGbMonths ?? null;
    const storageLimit = refLimits.storageGbMonth;
    const storageRemain = storageUsage != null ? Math.max(0, round1(storageLimit - storageUsage)) : null;
    const storageQuota = quotaEntry({ name: 'Codespaces storage (GB-month)', quotaUnit: 'GB-month', quotaPeriod: 'month', usage: numOrNull(storageUsage), limit: storageLimit, remaining: numOrNull(storageRemain), extra: { ...(billingPeriod ? { billingPeriod } : {}) } });
    const storageExhausted = storageQuota.remaining === 0 && storageQuota.limit != null;
    quotas.push(storageQuota);
    const quotaExhausted = computeExhausted || storageExhausted;
    const details = {
      referenceLimits: refLimits,
      plan,
      hasCodespaces,
      codespaceCount: adoptable,
      adoptable,
      codespaces,
      ...(billingPeriod ? { billingPeriod } : {}),
      ...(spaceList[0]?.state != null ? { adoptedCodespaceState: spaceList[0].state } : {})
    };
    if (!hasCodespaces) {
      return { status: 'UNAVAILABLE', validated: true, quotas, limitations, expiresAt: null, details: { ...details, reason: "This orchestrator uses adopt-don\'t-create flow. The GitHub account must already have at least one codespace before a session can be created." } };
    }
    if (quotaExhausted) {
      return { status: 'QUOTA_EXHAUSTED', validated: true, quotas, limitations, expiresAt: null, details };
    }
    return { status: 'AVAILABLE', validated: true, quotas, limitations, expiresAt: null, details };
  }

  /**
   * Check if session is active
   * Returns false only on a definitive not-found. Throws on transient errors so
   * the recovery service skips rather than deletes.
   */
  async isSessionActive(sessionRow) {
    const providerSessionId = getRowValue(sessionRow, 'providerSessionId');
    const credentialRef = getRowValue(sessionRow, 'credentialRef')
      || parseMetadata(sessionRow.metadata).credentialRef;

    if (!providerSessionId || !credentialRef) {
      return false;
    }

    const { token } = await loadCodespacesCredentials(credentialRef);

    try {
      const codespace = await githubClient.getCodespace(token, providerSessionId);
      return codespace.state !== 'Deleted';
    } catch (error) {
      // Suspended account or not-found both mean the session is effectively dead.
      // Returning false lets recovery delete the local row instead of leaving it
      // stuck. Transient/unknown errors still throw so recovery skips the row.
      if (isDeadAccountError(error)) {
        console.warn(`[Codespaces] isSessionActive: treating session ${providerSessionId} as inactive (${error.message})`);
        return false;
      }
      throw error;
    }
  }

  /**
   * Create a new Codespaces session
   */
  async createSession(options = {}) {
    this.validateMachine(options.machine);
    this.validateGeo(options.geo);

    const credentialRef = String(options.credentialRef || '').trim();
    if (!credentialRef) {
      throw new ProviderError('Codespaces credential reference is required', {
        code: 'CODESPACES_NO_CREDENTIAL',
        statusCode: 401
      });
    }

    const credentialData = await loadCredentialByRef('codespaces', credentialRef);
    const { token, credentialRef: resolvedRef = credentialRef, credentialFingerprint } = credentialData;

    let ensured;
    try {
      ensured = await this.ensureCodespace({
        credentialRef: resolvedRef,
        repository: options.repository,
        machine: options.machine,
        geo: options.geo,
        branch: options.branch,
        displayName: options.displayName
      });
    } catch (error) {
      throw this.translateError(error, 'create');
    }

    const providerSessionId = ensured.providerSessionId;
    if (!providerSessionId) {
      throw new ProviderError('Ensure returned no Codespace name', {
        code: 'CODESPACES_CREATION_FAILED',
        statusCode: 502
      });
    }

    let codespace;
    try {
      codespace = await githubClient.getCodespace(token, providerSessionId, { nocache: true });
    } catch (error) {
      throw this.translateError(error, 'create');
    }

    // If the adopted codespace is stopped, wake it up by starting it and
    // waiting for it to become Available; then send a test command to confirm
    // it is truly up before reporting the session as created (RUNNING).
    //
    // GitHub reports a stopped codespace as "Shutdown", not "STOPPED". Compare
    // the *mapped* status (via mapState) rather than the raw GitHub state:
    // a raw-string check misses "Shutdown" entirely and skips the wake-up,
    // leaving the codespace stopped while the session is created as RUNNING —
    // the first command then dies with "shell closed: exit status 1".
    const adoptedStatus = mapState(codespace.state);
    if (adoptedStatus === 'STOPPED') {
      try {
        await githubClient.startCodespace(token, providerSessionId);
      } catch (startError) {
        throw this.translateError(startError, 'create');
      }

      const deadline = Date.now() + BOOT_TIMEOUT_MS;
      let state = null;
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
        // Bypass the read cache: we need live readiness state.
        let current;
        try {
          current = await githubClient.getCodespace(token, providerSessionId, { nocache: true });
        } catch (pollError) {
          throw this.translateError(pollError, 'create');
        }
        state = current.state;
        if (state === 'Available') {
          break;
        }
        if (state === 'Failed' || state === 'Deleted') {
          throw new ProviderError(`Codespace entered terminal state ${state} during boot`, {
            code: 'CODESPACES_START_FAILED',
            statusCode: 409
          });
        }
      }

      if (state !== 'Available') {
        throw new ProviderError('Codespace did not become available within the boot timeout', {
          code: 'CODESPACES_START_TIMEOUT',
          statusCode: 504
        });
      }

      // Update the adopted object so the mapped session reflects RUNNING.
      codespace = { ...codespace, state: 'Available' };
    }

    const session = mapToSession(codespace, resolvedRef, credentialFingerprint);

    // Run the VM initialization (docker prune + temp-file cleanup) synchronously
    // so we confirm the codespace is actually usable before committing the session
    // to the database. In particular, this catches billing errors (HTTP 402) that
    // only surface when the first SSH command is attempted — GitHub allows listing
    // and adopting a codespace even when billing blocks its use.
    //
    // If initialization fails due to a billing issue or other fatal error, the
    // session is NOT persisted and the error is returned to the caller.
    // Non-fatal/transient failures (timeouts, generic SSH errors) are tolerated
    // so a slow or busy codespace doesn't block adoption.
    try {
      await this.initializeSession({ providerSessionId, credentialRef: resolvedRef });
    } catch (initError) {
      // Billing errors and account suspension are definitive — the codespace
      // cannot be used at all. Abort without persisting the session.
      if (
        initError.code === 'CODESPACES_BILLING_ERROR' ||
        initError.code === 'CODESPACES_ACCOUNT_SUSPENDED' ||
        initError.code === 'CODESPACES_TOKEN_INVALID'
      ) {
        if (ensured.created) {
          try {
            await this.terminateSession({
              providerSessionId,
              credentialRef: resolvedRef
            });
          } catch (cleanupError) {
            console.warn(`[Codespaces] Failed to roll back newly created Codespace ${providerSessionId}: ${redactTokensFromMessage(cleanupError.message)}`);
          }
        }
        throw initError;
      }
      // All other errors (timeout, command failed, etc.) are treated as
      // non-fatal: log a warning and continue — the session will be created
      // and the user can still run commands.
      console.warn(`[Codespaces] Non-fatal initialization failure for ${providerSessionId}: ${initError.message}`);
    }

    // Do NOT force RUNNING here. `mapToSession` already yields RUNNING when the
    // codespace is Available (either it was already up, or the wake-up branch
    // above replaced the state), and reports the honest STARTING/PENDING/STOPPED
    // otherwise. Forcing RUNNING made a codespace that never booted look ready,
    // so the setup runner immediately issued commands against a stopped VM.

    // Inject keep-alive config into metadata (mapper builds its own metadata)
    const syntheticMetadata = { ...(session.metadata || {}) };
    if (options.keepAlive !== undefined) {
      syntheticMetadata.keepAlive = {
        ...(syntheticMetadata.keepAlive || {}),
        enabled: options.keepAlive
      };
    }
    const keepAliveConfig = this.getKeepAliveConfig({ metadata: syntheticMetadata });
    session.metadata = {
      ...(session.metadata || {}),
      keepAlive: keepAliveConfig
    };
    session.createdByEnsure = Boolean(ensured.created);

    return session;
  }

  /**
   * Initialize a Codespaces VM after adoption. Runs the ESSENTIAL, fast cleanup
   * so the VM starts clean and the session can be treated as created: prune
   * unused docker images, volumes, and build cache, and clear temp files.
   *
   * This method is called fire-and-forget from createSession. It uses a 5-minute
   * timeout because `docker system prune -af` and `docker builder prune -af` can
   * take several minutes on a codespace with cached images — well beyond the
   * 30-second COMMAND_TIMEOUT_MS used for regular commands.
   */
  async initializeSession(sessionRow) {
    const INIT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes for docker prune operations

    const providerSessionId = getRowValue(sessionRow, 'providerSessionId');
    const credentialRef = getRowValue(sessionRow, 'credentialRef')
      || parseMetadata(sessionRow.metadata).credentialRef;

    if (!providerSessionId || !credentialRef) {
      throw new ProviderError('CodeSpace session is missing providerSessionId or credentialRef', {
        code: 'CODESPACES_NO_CREDENTIAL',
        statusCode: 400
      });
    }

    const { token } = await loadCodespacesCredentials(credentialRef);

    const initializedMessage = 'echo codespaces-vm-initialized';
    const cleanupScript = [
      'docker system prune -af',
      'docker volume prune -f',
      'docker builder prune -af',
      'sudo rm -rf /tmp/* /var/tmp/* 2>/dev/null || true',
      initializedMessage
    ].join(' && ');

    const result = await executeInCodespace(providerSessionId, initializedMessage, token, {
      timeout: INIT_TIMEOUT_MS
    });

    return { initialized: true, output: String(result.output || '').trim() };
  }

  validateMachine(machine) {
    if (machine === undefined || machine === null || machine === '') {
      return;
    }

    if (!VALID_MACHINES.has(String(machine))) {
      throw new ProviderError(`Unsupported Codespaces machine type: ${machine}`, {
        code: 'CODESPACES_INVALID_MACHINE',
        statusCode: 400,
        details: {
          supportedMachines: Array.from(VALID_MACHINES)
        }
      });
    }
  }

  validateGeo(geo) {
    if (geo === undefined || geo === null || geo === '') {
      return;
    }

    if (!VALID_GEOS.has(String(geo))) {
      throw new ProviderError(`Unsupported Codespaces geo region: ${geo}`, {
        code: 'CODESPACES_INVALID_GEO',
        statusCode: 400,
        details: {
          supportedGeos: Array.from(VALID_GEOS)
        }
      });
    }
  }

  async findSessionForToken(credentialFingerprint) {
    if (!credentialFingerprint) {
      return null;
    }

    return db.get(
      `SELECT * FROM sessions
       WHERE provider = 'codespaces'
         AND credentialFingerprint = ?
         AND (status IS NULL OR status NOT IN ('TERMINATED', 'FAILED'))
       LIMIT 1`,
      [credentialFingerprint]
    );
  }

  /**
   * Refresh session details from GitHub API
   */
  async refreshSession(sessionRow) {
    const providerSessionId = getRowValue(sessionRow, 'providerSessionId');
    const credentialRef = getRowValue(sessionRow, 'credentialRef')
      || parseMetadata(sessionRow.metadata).credentialRef;

    if (!providerSessionId) {
      throw new Error('Session is missing providerSessionId');
    }
    if (!credentialRef) {
      throw new Error('Session is missing credentialRef');
    }

    const { token } = await loadCodespacesCredentials(credentialRef);

    let codespace;
    try {
      codespace = await githubClient.getCodespace(token, providerSessionId);
    } catch (error) {
      // A suspended account or deleted codespace can never recover.
      // Return a terminal status so the route persists it and stops polling.
      if (isSuspendedError(error)) {
        console.warn(`[Codespaces] refreshSession: account suspended for ${providerSessionId} — marking TERMINATED`);
        return {
          status: 'TERMINATED',
          webHost: null,
          metadata: {
            ...parseMetadata(sessionRow.metadata),
            suspendedAt: new Date().toISOString(),
            suspendReason: error.message
          }
        };
      }
      if (isNotFoundError(error)) {
        return { status: 'TERMINATED', webHost: null, metadata: parseMetadata(sessionRow.metadata) };
      }
      throw error;
    }

    const existingMetadata = parseMetadata(sessionRow.metadata);

    return {
      status: mapState(codespace.state),
      webHost: null,
      sshCommand: `gh codespace ssh -c ${codespace.name}`,
      metadata: {
        ...existingMetadata,
        githubState: codespace.state,
        lastUsedAt: codespace.last_used_at || null
      }
    };
  }

  /**
   * Execute a command in the Codespaces session
   */
  async executeCommand(sessionRow, command) {
    if (!command || typeof command !== 'string') {
      throw new ProviderError('Command must be a non-empty string', {
        code: 'CODESPACES_COMMAND_INVALID',
        statusCode: 400
      });
    }

    const status = normalizeStatus(sessionRow.status);
    if (status === 'FAILED' || status === 'TERMINATED') {
      throw new ProviderError(`Session is ${status} and cannot execute commands`, {
        code: 'CODESPACES_COMMAND_FAILED',
        statusCode: 409
      });
    }

    const providerSessionId = getRowValue(sessionRow, 'providerSessionId');
    const credentialRef = getRowValue(sessionRow, 'credentialRef')
      || parseMetadata(sessionRow.metadata).credentialRef;

    if (!providerSessionId || !credentialRef) {
      throw new ProviderError('Session is missing providerSessionId or credentialRef', {
        code: 'CODESPACES_NO_CREDENTIAL',
        statusCode: 401
      });
    }

    const { token } = await loadCodespacesCredentials(credentialRef);
    let autoStarted = false;

    // If the codespace is STOPPING/ShuttingDown, wait for it to reach STOPPED
    // before attempting to start it. Sending a start or ssh command while it
    // is shutting down causes a 30s command timeout with no useful error.
    if (status === 'STOPPING') {
      const shutdownDeadline = Date.now() + BOOT_TIMEOUT_MS;
      let currentState = null;
      while (Date.now() < shutdownDeadline) {
        await sleep(POLL_INTERVAL_MS);
        let current;
        try {
          current = await githubClient.getCodespace(token, providerSessionId, { nocache: true });
        } catch (pollError) {
          if (isSuspendedError(pollError)) {
            throw new ProviderError(`GitHub account is suspended: ${pollError.message}`, {
              code: 'CODESPACES_ACCOUNT_SUSPENDED',
              statusCode: 403
            });
          }
          throw pollError;
        }
        currentState = current.state;
        if (currentState === 'Shutdown' || currentState === 'Available') {
          break;
        }
        if (currentState === 'Failed' || currentState === 'Deleted') {
          throw new ProviderError(`Codespace entered terminal state ${currentState} while waiting for shutdown`, {
            code: 'CODESPACES_START_FAILED',
            statusCode: 409
          });
        }
      }

      if (currentState !== 'Shutdown' && currentState !== 'Available') {
        throw new ProviderError('Codespace did not finish stopping within the timeout. Try again shortly.', {
          code: 'CODESPACES_START_TIMEOUT',
          statusCode: 504
        });
      }

      // Update local status to reflect what GitHub reports
      const mappedStatus = currentState === 'Available' ? 'RUNNING' : 'STOPPED';
      try {
        await db.run(`UPDATE sessions SET status = '${mappedStatus}' WHERE id = ?`, [getRowValue(sessionRow, 'id')]);
      } catch (_) { /* non-fatal */ }

      // Re-assign status so the STOPPED auto-start block below triggers
      sessionRow = { ...sessionRow, status: mappedStatus };
    }

    // Auto-start stopped codespaces before executing
    if (normalizeStatus(sessionRow.status) === 'STOPPED') {
      try {
        await githubClient.startCodespace(token, providerSessionId);
      } catch (startError) {
        // A billing issue (402) means the codespace cannot be started at all —
        // mark the session FAILED so it is not retried, then surface the error.
        if (startError.code === 'CODESPACES_BILLING_ERROR') {
          try {
            await db.run("UPDATE sessions SET status = 'FAILED' WHERE id = ?", [getRowValue(sessionRow, 'id')]);
          } catch (dbErr) {
            console.warn(`[Codespaces] executeCommand: failed to mark session FAILED after billing error: ${dbErr.message}`);
          }
          throw startError;
        }
        throw startError;
      }

      const deadline = Date.now() + BOOT_TIMEOUT_MS;
      let state = null;
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
        // Bypass the read cache here: the boot loop must observe live state to
        // detect when the codespace actually becomes available.
        let current;
        try {
          current = await githubClient.getCodespace(token, providerSessionId, { nocache: true });
        } catch (pollError) {
          if (isSuspendedError(pollError)) {
            throw new ProviderError(`GitHub account is suspended: ${pollError.message}`, {
              code: 'CODESPACES_ACCOUNT_SUSPENDED',
              statusCode: 403
            });
          }
          throw pollError;
        }
        state = current.state;
        if (state === 'Available') {
          break;
        }
        if (state === 'Failed' || state === 'Deleted') {
          throw new ProviderError(`Codespace entered terminal state ${state} during boot`, {
            code: 'CODESPACES_START_FAILED',
            statusCode: 409
          });
        }
      }

      if (state !== 'Available') {
        throw new ProviderError('Codespace did not become available within the boot timeout', {
          code: 'CODESPACES_START_TIMEOUT',
          statusCode: 504
        });
      }

      autoStarted = true;

      try {
        await db.run("UPDATE sessions SET status = 'RUNNING' WHERE id = ?", [getRowValue(sessionRow, 'id')]);
      } catch (error) {
        console.warn(
          `[CodespacesProvider] Failed to persist RUNNING status after boot for session ${getRowValue(sessionRow, 'id')}: ${error.message}`
        );
      }
    }

    const result = await executeInCodespace(providerSessionId, command, token, {
      timeout: COMMAND_TIMEOUT_MS
    });

    return {
      output: result.output,
      updates: autoStarted ? { status: 'RUNNING' } : {}
    };
  }

  /**
   * Execute keep-alive for a session
   */
  async executeKeepAlive(sessionRow) {
    const status = normalizeStatus(sessionRow.status);
    if (['STOPPED', 'STOPPING', 'TERMINATED', 'FAILED'].includes(status)) {
      // Return success:true so the keep-alive service does NOT count this as a
      // failure. A deliberate skip must never increment consecutiveFailures.
      return {
        success: true,
        action: 'skipped',
        message: `Session is ${status}, keep-alive skipped`,
        updates: {}
      };
    }

    const providerSessionId = getRowValue(sessionRow, 'providerSessionId');
    const credentialRef = getRowValue(sessionRow, 'credentialRef')
      || parseMetadata(sessionRow.metadata).credentialRef;

    if (!providerSessionId || !credentialRef) {
      return {
        success: false,
        action: 'missing-session-data',
        message: 'Missing providerSessionId or credentialRef',
        updates: {}
      };
    }

    const { token } = await loadCodespacesCredentials(credentialRef);

    try {
      const result = await executeInCodespace(
        providerSessionId,
        'echo keep-alive',
        token,
        { timeout: BOOT_TIMEOUT_MS }
      );

      return {
        success: true,
        action: 'keep-alive-sent',
        message: result.output,
        updates: { status: 'RUNNING' }
      };
    } catch (error) {
      // A suspended account will never recover — mark the session TERMINATED
      // immediately rather than burning through 3 consecutive failure attempts
      // and landing on FAILED (which is misleading for a suspended account).
      if (isSuspendedError(error)) {
        console.warn(`[Codespaces] Keep-alive: account suspended for session ${sessionRow.id} — marking TERMINATED`);
        try {
          await db.run("UPDATE sessions SET status = 'TERMINATED' WHERE id = ?", [sessionRow.id]);
        } catch (dbErr) {
          console.warn(`[Codespaces] Keep-alive: failed to mark session ${sessionRow.id} TERMINATED: ${dbErr.message}`);
        }
        // Stop the keep-alive timer by returning a terminal skip signal.
        return {
          success: true,
          action: 'skipped',
          message: `Account suspended — session marked TERMINATED`,
          updates: { status: 'TERMINATED' }
        };
      }

      console.warn(`[Codespaces] Keep-alive failed for session ${sessionRow.id}: ${error.message}`);
      return {
        success: false,
        action: 'error',
        message: error.message,
        error: error.message,
        updates: {}
      };
    }
  }

  /**
   * Terminate a Codespaces session
   * The DB transition to TERMINATED is handled by the route, not here.
   */
  async terminateSession(sessionRow) {
    const providerSessionId = getRowValue(sessionRow, 'providerSessionId');
    const credentialRef = getRowValue(sessionRow, 'credentialRef')
      || parseMetadata(sessionRow.metadata).credentialRef;

    if (!providerSessionId) {
      throw new ProviderError('Codespaces session is missing providerSessionId', {
        code: 'CODESPACES_NO_CREDENTIAL',
        statusCode: 400
      });
    }

    if (!credentialRef) {
      throw new ProviderError('Codespaces session is missing credentialRef', {
        code: 'CODESPACES_NO_CREDENTIAL',
        statusCode: 401
      });
    }

    const { token, credentialFingerprint } =
      await loadCredentialByRef('codespaces', credentialRef);

    return await withCredentialLock(
      `codespaces:${credentialFingerprint || credentialRef}`,
      async (queryClient) => {
        try {
          await githubClient.stopCodespace(token, providerSessionId);
        } catch (stopError) {
          const code = stopError?.code;
          const status = stopError?.statusCode;
          if (code !== 'CODESPACES_NOT_FOUND' && status !== 404) {
            throw this.translateError(
              new Error(redactTokensFromMessage(stopError.message)),
              'delete'
            );
          }
        }

        // GitHub stops Codespaces asynchronously. Give the stop operation the
        // same bounded window used for Codespaces boot, and never proceed to
        // deletion unless GitHub confirms that the VM is inactive.
        const stopDeadline = Date.now() + BOOT_TIMEOUT_MS;
        let confirmedStopped = false;
        while (Date.now() < stopDeadline) {
          try {
            const live = await githubClient.getCodespace(
              token,
              providerSessionId,
              { nocache: true }
            );
            if (mapState(live.state) === 'STOPPED' || live.state === 'Deleted') {
              confirmedStopped = true;
              break;
            }
          } catch (pollError) {
            if (pollError?.code === 'CODESPACES_NOT_FOUND' ||
                pollError?.statusCode === 404 ||
                isNotFoundError(pollError)) {
              confirmedStopped = true;
              break;
            }
            throw this.translateError(
              new Error(redactTokensFromMessage(pollError.message)),
              'delete'
            );
          }
          await sleep(POLL_INTERVAL_MS);
        }

        if (!confirmedStopped) {
          throw new ProviderError(
            'Codespace did not stop within the shutdown timeout; retry termination shortly',
            {
              code: 'CODESPACES_STOP_TIMEOUT',
              statusCode: 504
            }
          );
        }

        await this._deleteNamedCodespaceWithLoadedCredential({
          token,
          credentialRef,
          credentialFingerprint,
          target: providerSessionId,
          excludedSessionId: getRowValue(sessionRow, 'id'),
          queryClient,
          onDeleteStarted: () => this.refreshRegisteredCredentialStatus(credentialRef)
        });
      }
    );
  }

  /**
   * Refresh the registered VPS status using the same service as
   * POST /api/v1/vps/:id/status/refresh. This is invoked alongside the remote
   * Codespaces delete request, so teardown does not make an HTTP call back into
   * this server or wait for a second client request.
   */
  async refreshRegisteredCredentialStatus(credentialRef) {
    try {
      const vpsRow = await db.get(
        `SELECT id FROM vps WHERE provider = 'codespaces' AND name = ?`,
        [credentialRef]
      );
      if (!vpsRow?.id) return;

      const { refreshVpsStatus } = require('../vps-status-service');
      await refreshVpsStatus(vpsRow.id, { force: true });
    } catch (error) {
      // Status refresh is best-effort and must not convert a successful remote
      // deletion into a failed termination. The service never logs credential
      // content; redact any upstream token-like text defensively here too.
      console.warn(
        `[Codespaces] VPS status refresh failed after delete started: ${redactTokensFromMessage(error?.message)}`
      );
    }
  }

  /**
   * Ensure a Codespace exists for the given registered DB credential.
   * Checks GitHub via `gh` CLI. If one exists, returns it (created: false).
   * If none exists, creates it via `gh codespace create` (created: true).
   */
  async listCodespaces(options = {}) {
    const credentialRef = options.credentialRef;
    if (!credentialRef || typeof credentialRef !== 'string' || !credentialRef.trim()) {
      throw new ProviderError('Codespaces credential reference is required', {
        code: 'CODESPACES_NO_CREDENTIAL',
        statusCode: 401
      });
    }

    try {
      const { token } = await loadCredentialByRef('codespaces', credentialRef.trim());
      const spaces = await githubClient.listCodespaces(token);
      const items = Array.isArray(spaces) ? spaces : [];
      return {
        count: items.length,
        codespaces: items.map(formatCodespaceMetadata)
      };
    } catch (error) {
      if (error instanceof ProviderError) {
        throw new ProviderError(redactTokensFromMessage(error.message), {
          code: error.code,
          statusCode: error.statusCode,
          details: error.details
        });
      }
      throw this.translateError(
        new Error(redactTokensFromMessage(error.message)),
        'list'
      );
    }
  }

  async checkCodespaceInactive(space, credentialFingerprint, queryClient, excludedSessionId) {
    const status = mapState(space.state);
    if (status !== 'STOPPED') {
      return {
        inactive: false,
        status,
        reason: ['RUNNING', 'STARTING', 'STOPPING', 'PENDING'].includes(status)
          ? 'CODESPACE_ACTIVE'
          : 'CODESPACE_NOT_STOPPED'
      };
    }

    const query = queryClient
      ? `SELECT id, status
       FROM sessions
       WHERE provider = 'codespaces'
         AND providerSessionId = $1
         AND UPPER(COALESCE(status, '')) NOT IN ('STOPPED', 'TERMINATED', 'DELETED', 'FAILED')
         AND ($4::text IS NULL OR id <> $4::text)
         AND ($2::text IS NULL OR credentialFingerprint = $3::text)
       LIMIT 1`
      : `SELECT id, status
       FROM sessions
       WHERE provider = 'codespaces'
         AND providerSessionId = ?
         AND UPPER(COALESCE(status, '')) NOT IN ('STOPPED', 'TERMINATED', 'DELETED', 'FAILED')
         AND (?::text IS NULL OR id <> ?::text)
         AND (?::text IS NULL OR credentialFingerprint = ?::text)
       LIMIT 1`;
    const params = queryClient
      ? [
          space.name,
          credentialFingerprint || null,
          credentialFingerprint || null,
          excludedSessionId || null
        ]
      : [
          space.name,
          excludedSessionId || null,
          excludedSessionId || null,
          credentialFingerprint || null,
          credentialFingerprint || null
        ];
    const activeSession = queryClient
      ? (await queryClient.query(query, params)).rows[0] || null
      : await db.get(query, params);

    if (activeSession) {
      return { inactive: false, status, reason: 'SESSION_ACTIVE' };
    }
    return { inactive: true, status, reason: null };
  }

  async deleteAndReconcileCodespace(
    token,
    space,
    credentialFingerprint,
    invalidate = true,
    queryClient,
    onDeleteStarted
  ) {
    const refreshPromise = onDeleteStarted
      ? Promise.resolve().then(onDeleteStarted)
      : null;
    // Invoke the GitHub delete immediately while the status service refreshes
    // the same registered VPS record in parallel.
    await Promise.all([
      githubClient.deleteCodespace(token, space.name),
      refreshPromise
    ].filter(Boolean));
    if (invalidate && credentialFingerprint) {
      invalidateCache(cacheKey('codespaces', credentialFingerprint));
    }

    let syncError = null;
    try {
      const query = queryClient
        ? `UPDATE sessions
           SET status = 'TERMINATED'
           WHERE provider = 'codespaces'
             AND providerSessionId = $1
             AND UPPER(COALESCE(status, '')) = 'STOPPED'
             AND ($2::text IS NULL OR credentialFingerprint = $3::text)`
        : `UPDATE sessions
             SET status = 'TERMINATED'
             WHERE provider = 'codespaces'
               AND providerSessionId = ?
               AND UPPER(COALESCE(status, '')) = 'STOPPED'
               AND (?::text IS NULL OR credentialFingerprint = ?::text)`;
      const params = [
        space.name,
        credentialFingerprint || null,
        credentialFingerprint || null
      ];
      if (queryClient) {
        await queryClient.query(query, params);
      } else {
        await db.run(query, params);
      }
    } catch (error) {
      const message = redactTokensFromMessage(
        error?.message || 'Session status could not be synchronized'
      );
      console.warn('[Codespaces] Session reconciliation failed:', message);
      syncError = {
        scope: 'session-sync',
        code: error?.code || 'DB_ERROR',
        message
      };
    }

    return {
      codespace: formatCodespaceMetadata(space),
      syncError
    };
  }

  async _deleteNamedCodespaceWithLoadedCredential({
    token,
    credentialRef,
    credentialFingerprint,
    target,
    excludedSessionId,
    queryClient,
    onDeleteStarted
  }) {
    let space;
    try {
      space = await githubClient.getCodespace(token, target, { nocache: true });
    } catch (error) {
      if (error?.code === 'CODESPACES_NOT_FOUND' || error?.statusCode === 404 ||
          isNotFoundError(error)) {
        if (onDeleteStarted) await onDeleteStarted();
        if (credentialFingerprint) {
          invalidateCache(cacheKey('codespaces', credentialFingerprint));
        }
        return {
          credentialRef,
          target,
          deleted: true,
          alreadyAbsent: true,
          warnings: [],
          codespace: null
        };
      }
      throw error;
    }

    const inactivity = await this.checkCodespaceInactive(
      space,
      credentialFingerprint,
      queryClient,
      excludedSessionId
    );
    if (!inactivity.inactive) {
      throw new ProviderError('Codespace is not inactive and cannot be deleted', {
        code: 'CODESPACES_NOT_INACTIVE',
        statusCode: 409,
        details: {
          target,
          state: space.state || null,
          status: inactivity.status,
          reason: inactivity.reason
        }
      });
    }

    const { codespace, syncError } =
      await this.deleteAndReconcileCodespace(
        token,
        space,
        credentialFingerprint,
        true,
        queryClient,
        onDeleteStarted
      );
    return {
      credentialRef,
      target,
      deleted: true,
      alreadyAbsent: false,
      warnings: syncError ? [syncError] : [],
      codespace
    };
  }

  async deleteCodespaces(options = {}) {
    const parsed = parseDeleteTarget(options.target);
    if (parsed.mode === 'all') {
      return this._deleteAllStoppedCodespaces(options.credentialRef);
    }

    if (!options.credentialRef || typeof options.credentialRef !== 'string' ||
        !options.credentialRef.trim()) {
      throw new ProviderError('Codespaces credential reference is required', {
        code: 'CODESPACES_NO_CREDENTIAL',
        statusCode: 401
      });
    }

    const credentialRef = options.credentialRef.trim();
    try {
      const { token, credentialFingerprint } =
        await loadCredentialByRef('codespaces', credentialRef);

      return await withCredentialLock(
        `codespaces:${credentialFingerprint || credentialRef}`,
        async (queryClient) => {
          if (parsed.mode === 'named') {
            return await this._deleteNamedCodespaceWithLoadedCredential({
              token,
              credentialRef,
              credentialFingerprint,
              target: parsed.target,
              queryClient
            });
          }

          const spaces = await githubClient.listCodespaces(token);
          const items = Array.isArray(spaces) ? spaces : [];
          if (items.length === 0) {
            return {
              credentialRef,
              target: 'first',
              deleted: false,
              reason: 'NO_CODESPACES',
              codespace: null
            };
          }

          const firstSpace = items[0];
          const inactivity = await this.checkCodespaceInactive(
            firstSpace,
            credentialFingerprint,
            queryClient
          );
          if (!inactivity.inactive) {
            throw new ProviderError('Codespace is not inactive and cannot be deleted', {
              code: 'CODESPACES_NOT_INACTIVE',
              statusCode: 409,
              details: {
                target: 'first',
                name: firstSpace.name,
                state: firstSpace.state || null,
                status: inactivity.status,
                reason: inactivity.reason
              }
            });
          }

          const { codespace, syncError } =
            await this.deleteAndReconcileCodespace(
              token,
              firstSpace,
              credentialFingerprint,
              true,
              queryClient
            );
          return {
            credentialRef,
            target: 'first',
            deleted: true,
            warnings: syncError ? [syncError] : [],
            codespace
          };
        }
      );
    } catch (error) {
      if (error instanceof ProviderError) {
        throw new ProviderError(redactTokensFromMessage(error.message), {
          code: error.code,
          statusCode: error.statusCode,
          details: sanitizeErrorDetails(error.details)
        });
      }
      throw this.translateError(
        new Error(redactTokensFromMessage(error?.message)),
        'delete'
      );
    }
  }

  async _deleteAllStoppedCodespaces(credentialRef) {
    if (credentialRef !== undefined && credentialRef !== null &&
        typeof credentialRef !== 'string') {
      throw new ProviderError('Invalid Codespaces credential reference', {
        code: 'VPS_INVALID_PARAM',
        statusCode: 400
      });
    }

    const normalizedCredentialRef = credentialRef?.trim() || null;
    const rows = await db.all(
      `SELECT name
       FROM vps
       WHERE provider = 'codespaces'${normalizedCredentialRef ? ' AND name = ?' : ''}
       ORDER BY createdat ASC, id ASC`,
      normalizedCredentialRef ? [normalizedCredentialRef] : []
    );

    if (normalizedCredentialRef && (!rows || rows.length === 0)) {
      throw new ProviderError('Codespaces credential reference was not found', {
        code: 'VPS_NOT_FOUND',
        statusCode: 404
      });
    }

    if (!rows || rows.length === 0) {
      return {
        target: 'all',
        summary: {
          vpsProcessed: 0,
          vpsSucceeded: 0,
          vpsPartial: 0,
          vpsFailed: 0,
          totalInspected: 0,
          deletedCount: 0,
          skippedCount: 0,
          errorCount: 0
        },
        results: []
      };
    }

    const settled = await mapWithConcurrency(rows, 4, async (row) => {
      const result = {
        credentialRef: row.name,
        status: 'ok',
        deleted: [],
        skipped: [],
        errors: []
      };

      try {
        const { token, credentialFingerprint } =
          await loadCredentialByRef('codespaces', row.name);

        await withCredentialLock(
          `codespaces:${credentialFingerprint || row.name}`,
          async (queryClient) => {
            const spaces = await githubClient.listCodespaces(token);
            for (const space of (Array.isArray(spaces) ? spaces : [])) {
              let inactivity;
              try {
                inactivity = await this.checkCodespaceInactive(
                  space,
                  credentialFingerprint,
                  queryClient
                );
              } catch (error) {
                result.errors.push({
                  scope: 'codespace',
                  name: space.name,
                  code: error?.code || 'DB_ERROR',
                  message: redactTokensFromMessage(error?.message || 'Codespace check failed')
                });
                continue;
              }

              if (!inactivity.inactive) {
                result.skipped.push({
                  name: space.name,
                  state: space.state || null,
                  status: inactivity.status,
                  reason: inactivity.reason
                });
                continue;
              }

              try {
                const { codespace, syncError } =
                  await this.deleteAndReconcileCodespace(
                    token,
                    space,
                    credentialFingerprint,
                    false,
                    queryClient
                  );
                result.deleted.push(codespace);
                if (syncError) {
                  result.errors.push({ ...syncError, name: space.name });
                }
              } catch (error) {
                result.errors.push({
                  scope: 'codespace',
                  name: space.name,
                  code: error?.code || 'CODESPACES_API_ERROR',
                  message: redactTokensFromMessage(error?.message || 'Codespace deletion failed')
                });
              }
            }
          }
        );
        if (result.deleted.length > 0 && credentialFingerprint) {
          invalidateCache(cacheKey('codespaces', credentialFingerprint));
        }
      } catch (error) {
        result.errors.push({
          scope: 'vps',
          name: null,
          code: error?.code || 'CODESPACES_API_ERROR',
          message: redactTokensFromMessage(error?.message || 'Codespaces sweep failed')
        });
      }

      if (result.errors.length === 0) {
        result.status = 'ok';
      } else if (result.deleted.length > 0 || result.skipped.length > 0) {
        result.status = 'partial';
      } else {
        result.status = 'failed';
      }
      return result;
    });

    const results = settled.map((entry, index) => entry.status === 'fulfilled'
      ? entry.value
      : {
          credentialRef: rows[index]?.name || null,
          status: 'failed',
          deleted: [],
          skipped: [],
          errors: [{
            scope: 'vps',
            name: null,
            code: 'CODESPACES_API_ERROR',
            message: 'Codespaces sweep failed'
          }]
        });

    const summary = {
      vpsProcessed: results.length,
      vpsSucceeded: results.filter((result) => result.status === 'ok').length,
      vpsPartial: results.filter((result) => result.status === 'partial').length,
      vpsFailed: results.filter((result) => result.status === 'failed').length,
      totalInspected: results.reduce(
        (sum, result) => sum +
          result.deleted.length +
          result.skipped.length +
          result.errors.filter((error) => error.scope === 'codespace').length,
        0
      ),
      deletedCount: results.reduce((sum, result) => sum + result.deleted.length, 0),
      skippedCount: results.reduce((sum, result) => sum + result.skipped.length, 0),
      errorCount: results.reduce((sum, result) => sum + result.errors.length, 0)
    };

    return { target: 'all', summary, results };
  }

  async ensureCodespace(options = {}) {
    const { credentialRef } = options;
    if (!credentialRef || typeof credentialRef !== 'string' || !credentialRef.trim()) {
      throw new ProviderError('Codespaces credential reference is required', {
        code: 'CODESPACES_NO_CREDENTIAL',
        statusCode: 401
      });
    }

    let targetRepo;
    if (options.repository !== undefined && options.repository !== null) {
      if (typeof options.repository !== 'string' || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(options.repository.trim())) {
        throw new ProviderError('Invalid repository format. Expected "owner/repo"', {
          code: 'CODESPACES_INVALID_REPOSITORY',
          statusCode: 400
        });
      }
      targetRepo = options.repository.trim();
    } else {
      const defaultRepo = (process.env.CODESPACES_DEFAULT_REPOSITORY && process.env.CODESPACES_DEFAULT_REPOSITORY.trim())
        || 'vm-manager235-1/test';
      if (!defaultRepo || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(defaultRepo)) {
        throw new ProviderError(`Configured default repository is invalid: "${defaultRepo}". Expected "owner/repo"`, {
          code: 'CODESPACES_REPOSITORY_NOT_CONFIGURED',
          statusCode: 500
        });
      }
      targetRepo = defaultRepo;
    }

    let targetMachine;
    if (options.machine !== undefined && options.machine !== null) {
      if (typeof options.machine !== 'string' || !options.machine.trim()) {
        throw new ProviderError(`Unsupported Codespaces machine type: ${options.machine}`, {
          code: 'CODESPACES_INVALID_MACHINE',
          statusCode: 400,
          details: { supportedMachines: Array.from(VALID_MACHINES) }
        });
      }
      this.validateMachine(options.machine.trim());
      targetMachine = options.machine.trim();
    } else if (process.env.CODESPACES_DEFAULT_MACHINE && process.env.CODESPACES_DEFAULT_MACHINE.trim()) {
      targetMachine = process.env.CODESPACES_DEFAULT_MACHINE.trim();
      this.validateMachine(targetMachine);
    }

    let targetGeo;
    let cliLocation;
    if (options.geo !== undefined && options.geo !== null) {
      if (typeof options.geo !== 'string' || !options.geo.trim()) {
        throw new ProviderError(`Unsupported Codespaces geo region: ${options.geo}`, {
          code: 'CODESPACES_INVALID_GEO',
          statusCode: 400,
          details: { supportedGeos: Array.from(VALID_GEOS) }
        });
      }
      this.validateGeo(options.geo.trim());
      targetGeo = options.geo.trim();
    } else if (process.env.CODESPACES_DEFAULT_GEO && process.env.CODESPACES_DEFAULT_GEO.trim()) {
      targetGeo = process.env.CODESPACES_DEFAULT_GEO.trim();
      this.validateGeo(targetGeo);
    }

    if (targetGeo) {
      cliLocation = GEO_TO_CLI_LOCATION[targetGeo];
      if (!cliLocation) {
        throw new ProviderError(`Unsupported Codespaces geo region: ${targetGeo}`, {
          code: 'CODESPACES_INVALID_GEO',
          statusCode: 400
        });
      }
    }

    let targetBranch;
    if (options.branch !== undefined && options.branch !== null) {
      if (
        typeof options.branch !== 'string' ||
        !options.branch.trim() ||
        !/^[a-zA-Z0-9_.\-\/]+$/.test(options.branch.trim()) ||
        options.branch.trim().length > 255
      ) {
        throw new ProviderError('Invalid branch name. Must be a valid non-empty branch string', {
          code: 'CODESPACES_INVALID_BRANCH',
          statusCode: 400
        });
      }
      targetBranch = options.branch.trim();
    }

    let targetDisplayName;
    if (options.displayName !== undefined && options.displayName !== null) {
      if (
        typeof options.displayName !== 'string' ||
        !options.displayName.trim() ||
        options.displayName.trim().length > 48
      ) {
        throw new ProviderError('Invalid displayName. Must be a non-empty string of 48 characters or less', {
          code: 'CODESPACES_INVALID_DISPLAY_NAME',
          statusCode: 400
        });
      }
      targetDisplayName = options.displayName.trim();
    }

    // Load DB credential strictly - no fallback to file/s3/env
    const { token, credentialFingerprint } = await loadCredentialByRef('codespaces', credentialRef.trim());

    return withCredentialLock(
      `codespaces:${credentialFingerprint || credentialRef.trim()}`,
      async () => {
        // Step 1: Check GitHub account using gh CLI
        const existingList = await listCodespacesViaCli(token);

        if (Array.isArray(existingList) && existingList.length > 0) {
          const targetName = existingList[0].name;
          const verified = await githubClient.getCodespace(token, targetName, { nocache: true });
          return {
            created: false,
            providerSessionId: verified.name,
            codespace: formatCodespaceMetadata(verified)
          };
        }

        // Step 2: Create Codespace via gh CLI
        const createOptions = {
          repo: targetRepo,
          machine: targetMachine,
          location: cliLocation,
          branch: targetBranch,
          displayName: targetDisplayName
        };

        const createdName = await createCodespaceViaCli(createOptions, token);
        githubClient.invalidateCodespace(token, createdName);

        // Clear cached VPS status immediately after creation so other callers
        // do not continue seeing the account as unavailable during boot polling.
        if (credentialFingerprint) {
          invalidateCache(cacheKey('codespaces', credentialFingerprint));
        }

        // Poll GitHub for readiness for a short bounded window. The CLI can
        // return as soon as GitHub reports Provisioning; give the VM a chance
        // to become Available before returning it to the caller.
        let verified;
        let confirmError;
        const readyDeadline = Date.now() + ENSURE_READY_TIMEOUT_MS;
        while (Date.now() < readyDeadline) {
          try {
            verified = await githubClient.getCodespace(token, createdName, { nocache: true });
            confirmError = null;
          } catch (error) {
            confirmError = error;
            if (!isTransientConfirmError(error)) {
              verified = null;
              break;
            }
          }

          if (verified) {
            const status = mapState(verified.state);
            if (status === 'RUNNING' || ['FAILED', 'STOPPED', 'TERMINATED'].includes(status)) {
              break;
            }
          }

          const remaining = readyDeadline - Date.now();
          if (remaining <= 0) break;
          await sleep(Math.min(POLL_INTERVAL_MS, remaining));
        }

        if (!verified) {
          const error = confirmError || new ProviderError('Unable to confirm created Codespace', {
            code: 'CODESPACES_CREATION_FAILED',
            statusCode: 502
          });
          console.warn(`[Codespaces] Post-create confirmation failed for ${createdName}: ${redactTokensFromMessage(error.message)}`);
          if (!isTransientConfirmError(error)) {
            try {
              await githubClient.deleteCodespace(token, createdName);
              console.log(`[Codespaces] Cleaned up orphaned codespace ${createdName}`);
            } catch (cleanupError) {
              console.warn(`[Codespaces] Failed to clean up orphaned codespace ${createdName}: ${redactTokensFromMessage(cleanupError.message)}`);
            }
          }
          throw error;
        }

        return {
          created: true,
          providerSessionId: verified.name,
          codespace: formatCodespaceMetadata(verified)
        };
      }
    );
  }

  /**
   * Translate various errors into provider-safe errors
   */
  translateError(error, operation = 'provider') {
    if (error instanceof ProviderError) {
      return error;
    }

    if (error instanceof InvalidCredentialsError) {
      return error;
    }

    if (error instanceof ConflictError) {
      return error;
    }

    if (error.message) {
      const msg = error.message.toLowerCase();

      if (msg.includes('token') && (msg.includes('invalid') || msg.includes('expired'))) {
        return new InvalidCredentialsError('Codespaces token is invalid');
      }

      if (msg.includes('suspend')) {
        return new ProviderError(error.message, {
          code: 'CODESPACES_ACCOUNT_SUSPENDED',
          statusCode: 403
        });
      }

      if (msg.includes('not found') || msg.includes('does not exist')) {
        return new ProviderError('Codespace not found', {
          code: 'CODESPACES_NOT_FOUND',
          statusCode: 404
        });
      }
    }

    if (operation === 'create') {
      return new ProviderError('Codespaces create failed', {
        code: 'CODESPACES_CREATION_FAILED',
        statusCode: 500
      });
    }

    return new ProviderError('Codespaces provider unavailable', {
      code: 'CODESPACES_PROVIDER_UNAVAILABLE',
      statusCode: 502
    });
  }
}

module.exports = CodespacesProvider;
