const assert = require('assert');
const { test } = require('node:test');

function stubModule(modulePath, exports) {
  require.cache[modulePath] = {
    id: modulePath,
    filename: modulePath,
    loaded: true,
    exports
  };
}

function loadProviderWithMocks({
  dbCredential = { token: 'ghp_secretToken12345678901234567890', credentialFingerprint: 'sha256:abc12345' },
  dbError = null,
  existingCodespaces = [],
  createdCodespaceName = 'new-codespace-123',
  cliListError = null,
  cliCreateError = null,
  getCodespaceResult = null,
  getCodespaceError = null,
  deleteCodespaceError = null,
  listCodespacesResult = null,
  listCodespacesError = null,
  dbGetResult = null,
  dbGetError = null,
  dbRunError = null,
  dbAllResult = [],
  dbAllError = null
} = {}) {
  const calls = {
    cliList: [],
    cliCreate: [],
    getCodespace: [],
    deleteCodespace: [],
    invalidateCache: [],
    listCodespaces: [],
    dbGet: [],
    dbRun: [],
    dbAll: [],
    dbClientQuery: [],
    loadCredentialByRef: []
  };

  const dbPath = require.resolve('../src/db/db');
  const dbLoaderPath = require.resolve('../src/services/db-credentials-loader');
  const cliExecutorPath = require.resolve('../src/services/providers/codespaces/cli-executor');
  const clientPath = require.resolve('../src/services/providers/codespaces/client');
  const statusCachePath = require.resolve('../src/services/status-cache');
  const providerPath = require.resolve('../src/services/providers/codespaces-provider');

  delete require.cache[providerPath];

  stubModule(dbPath, {
    get: async (query, params) => {
      calls.dbGet.push({ query, params });
      if (dbGetError) throw dbGetError;
      return typeof dbGetResult === 'function'
        ? dbGetResult(query, params)
        : dbGetResult;
    },
    run: async (query, params) => {
      calls.dbRun.push({ query, params });
      const error = typeof dbRunError === 'function'
        ? dbRunError(query, params)
        : dbRunError;
      if (error) throw error;
      return undefined;
    },
    all: async (query, params) => {
      calls.dbAll.push({ query, params });
      if (dbAllError) throw dbAllError;
      return typeof dbAllResult === 'function'
        ? dbAllResult(query, params)
        : dbAllResult;
    },
    pool: {
      end: async () => undefined,
      connect: async () => ({
        query: async (query, params) => {
          calls.dbClientQuery.push({ query, params });
          if (query.includes('FROM sessions')) {
            if (dbGetError) throw dbGetError;
            const result = typeof dbGetResult === 'function'
              ? await dbGetResult(query, params)
              : dbGetResult;
            return { rows: result ? [result] : [] };
          }
          if (query.includes('UPDATE sessions')) {
            const error = typeof dbRunError === 'function'
              ? dbRunError(query, params)
              : dbRunError;
            if (error) throw error;
          }
          return { rows: [] };
        },
        release: () => undefined
      })
    },
    ready: Promise.resolve()
  });

  stubModule(dbLoaderPath, {
    loadCredentialByRef: async (provider, ref) => {
      calls.loadCredentialByRef.push({ provider, ref });
      if (dbError) throw dbError;
      return {
        ...(typeof dbCredential === 'function'
          ? await dbCredential(provider, ref)
          : dbCredential),
        credentialRef: ref
      };
    }
  });

  stubModule(cliExecutorPath, {
    listCodespacesViaCli: async (token, opts) => {
      calls.cliList.push({ token, opts });
      if (cliListError) throw cliListError;
      return existingCodespaces;
    },
    createCodespaceViaCli: async (options, token) => {
      calls.cliCreate.push({ options, token });
      if (cliCreateError) throw cliCreateError;
      existingCodespaces.push({ name: createdCodespaceName });
      return createdCodespaceName;
    },
    executeInCodespace: async () => ({ output: '' }),
    GEO_TO_CLI_LOCATION: {
      UsEast: 'EastUs',
      UsWest: 'WestUs2',
      EuropeWest: 'WestEurope',
      SoutheastAsia: 'SouthEastAsia'
    },
    BOOT_TIMEOUT_MS: 90000,
    COMMAND_TIMEOUT_MS: 30000
  });

  stubModule(clientPath, {
    getCodespace: async (token, name, opts) => {
      calls.getCodespace.push({ token, name, opts });
      if (getCodespaceError) throw getCodespaceError;
      return (
        getCodespaceResult || {
          name,
          display_name: 'Display ' + name,
          state: 'Available',
          machine: { name: 'basicLinux32gb' },
          location: 'WestUs2',
          web_url: `https://${name}.github.dev`
        }
      );
    },
    deleteCodespace: async (token, name) => {
      calls.deleteCodespace.push({ token, name });
      const error = typeof deleteCodespaceError === 'function'
        ? deleteCodespaceError(token, name)
        : deleteCodespaceError;
      if (error) throw error;
      return {};
    },
    invalidateCodespace: () => {},
    listCodespaces: async (token) => {
      calls.listCodespaces.push({ token });
      const error = typeof listCodespacesError === 'function'
        ? listCodespacesError(token)
        : listCodespacesError;
      if (error) throw error;
      if (typeof listCodespacesResult === 'function') {
        return listCodespacesResult(token);
      }
      return listCodespacesResult === null ? [] : listCodespacesResult;
    },
    validateToken: async () => ({ login: 'testuser' })
  });

  stubModule(statusCachePath, {
    cacheKey: (provider, fp) => `${provider}:${fp}`,
    invalidateCache: (key) => {
      calls.invalidateCache.push(key);
    }
  });

  const CodespacesProvider = require('../src/services/providers/codespaces-provider');
  const provider = new CodespacesProvider();

  return { provider, calls };
}

test('ensureCodespace rejects invalid repository upfront', async () => {
  const { provider } = loadProviderWithMocks();
  await assert.rejects(
    () => provider.ensureCodespace({ credentialRef: 'ref1', repository: 'invalid-repo' }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_INVALID_REPOSITORY');
      assert.strictEqual(err.statusCode, 400);
      return true;
    }
  );
});

test('ensureCodespace validates CODESPACES_DEFAULT_REPOSITORY from env and rejects invalid format with 500', async () => {
  const originalEnv = process.env.CODESPACES_DEFAULT_REPOSITORY;
  process.env.CODESPACES_DEFAULT_REPOSITORY = 'not-owner-repo';
  try {
    const { provider } = loadProviderWithMocks();
    await assert.rejects(
      () => provider.ensureCodespace({ credentialRef: 'ref1' }),
      (err) => {
        assert.strictEqual(err.code, 'CODESPACES_REPOSITORY_NOT_CONFIGURED');
        assert.strictEqual(err.statusCode, 500);
        return true;
      }
    );
  } finally {
    if (originalEnv === undefined) {
      delete process.env.CODESPACES_DEFAULT_REPOSITORY;
    } else {
      process.env.CODESPACES_DEFAULT_REPOSITORY = originalEnv;
    }
  }
});

test('ensureCodespace rejects invalid or wrongly typed branch values with 400', async () => {
  const { provider } = loadProviderWithMocks();
  for (const badBranch of [{}, 123, true, '', 'branch with spaces', 'a'.repeat(256)]) {
    await assert.rejects(
      () => provider.ensureCodespace({ credentialRef: 'ref1', branch: badBranch }),
      (err) => {
        assert.strictEqual(err.code, 'CODESPACES_INVALID_BRANCH');
        assert.strictEqual(err.statusCode, 400);
        return true;
      }
    );
  }
});

test('ensureCodespace rejects invalid or wrongly typed displayName values with 400', async () => {
  const { provider } = loadProviderWithMocks();
  for (const badName of [{}, 123, true, '', 'a'.repeat(49)]) {
    await assert.rejects(
      () => provider.ensureCodespace({ credentialRef: 'ref1', displayName: badName }),
      (err) => {
        assert.strictEqual(err.code, 'CODESPACES_INVALID_DISPLAY_NAME');
        assert.strictEqual(err.statusCode, 400);
        return true;
      }
    );
  }
});

test('ensureCodespace rejects invalid machine upfront', async () => {
  const { provider } = loadProviderWithMocks();
  await assert.rejects(
    () => provider.ensureCodespace({ credentialRef: 'ref1', machine: 'invalidMachine' }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_INVALID_MACHINE');
      assert.strictEqual(err.statusCode, 400);
      return true;
    }
  );
});

test('ensureCodespace rejects wrongly typed machine values (number, object, boolean) with 400 without falling back to env', async () => {
  const originalEnv = process.env.CODESPACES_DEFAULT_MACHINE;
  process.env.CODESPACES_DEFAULT_MACHINE = 'basicLinux32gb'; // valid default
  try {
    const { provider } = loadProviderWithMocks();
    for (const badMachine of [123, {}, true, '']) {
      await assert.rejects(
        () => provider.ensureCodespace({ credentialRef: 'ref1', machine: badMachine }),
        (err) => {
          assert.strictEqual(err.code, 'CODESPACES_INVALID_MACHINE');
          assert.strictEqual(err.statusCode, 400);
          return true;
        }
      );
    }
  } finally {
    if (originalEnv === undefined) {
      delete process.env.CODESPACES_DEFAULT_MACHINE;
    } else {
      process.env.CODESPACES_DEFAULT_MACHINE = originalEnv;
    }
  }
});

test('ensureCodespace rejects wrongly typed geo values (number, object, boolean) with 400 without falling back to env', async () => {
  const originalEnv = process.env.CODESPACES_DEFAULT_GEO;
  process.env.CODESPACES_DEFAULT_GEO = 'UsWest'; // valid default
  try {
    const { provider } = loadProviderWithMocks();
    for (const badGeo of [123, {}, true, '']) {
      await assert.rejects(
        () => provider.ensureCodespace({ credentialRef: 'ref1', geo: badGeo }),
        (err) => {
          assert.strictEqual(err.code, 'CODESPACES_INVALID_GEO');
          assert.strictEqual(err.statusCode, 400);
          return true;
        }
      );
    }
  } finally {
    if (originalEnv === undefined) {
      delete process.env.CODESPACES_DEFAULT_GEO;
    } else {
      process.env.CODESPACES_DEFAULT_GEO = originalEnv;
    }
  }
});

test('ensureCodespace rejects invalid geo upfront', async () => {
  const { provider } = loadProviderWithMocks();
  await assert.rejects(
    () => provider.ensureCodespace({ credentialRef: 'ref1', geo: 'invalidGeo' }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_INVALID_GEO');
      assert.strictEqual(err.statusCode, 400);
      return true;
    }
  );
});

test('ensureCodespace validates CODESPACES_DEFAULT_MACHINE from env when options.machine is omitted', async () => {
  const originalEnv = process.env.CODESPACES_DEFAULT_MACHINE;
  process.env.CODESPACES_DEFAULT_MACHINE = 'invalidEnvMachine';
  try {
    const { provider } = loadProviderWithMocks();
    await assert.rejects(
      () => provider.ensureCodespace({ credentialRef: 'ref1' }),
      (err) => {
        assert.strictEqual(err.code, 'CODESPACES_INVALID_MACHINE');
        assert.strictEqual(err.statusCode, 400);
        return true;
      }
    );
  } finally {
    if (originalEnv === undefined) {
      delete process.env.CODESPACES_DEFAULT_MACHINE;
    } else {
      process.env.CODESPACES_DEFAULT_MACHINE = originalEnv;
    }
  }
});

test('ensureCodespace validates CODESPACES_DEFAULT_GEO from env when options.geo is omitted', async () => {
  const originalEnv = process.env.CODESPACES_DEFAULT_GEO;
  process.env.CODESPACES_DEFAULT_GEO = 'invalidEnvGeo';
  try {
    const { provider } = loadProviderWithMocks();
    await assert.rejects(
      () => provider.ensureCodespace({ credentialRef: 'ref1' }),
      (err) => {
        assert.strictEqual(err.code, 'CODESPACES_INVALID_GEO');
        assert.strictEqual(err.statusCode, 400);
        return true;
      }
    );
  } finally {
    if (originalEnv === undefined) {
      delete process.env.CODESPACES_DEFAULT_GEO;
    } else {
      process.env.CODESPACES_DEFAULT_GEO = originalEnv;
    }
  }
});

test('ensureCodespace returns existing codespace without calling create when found', async () => {
  const { provider, calls } = loadProviderWithMocks({
    existingCodespaces: [{ name: 'existing-vm-1' }]
  });

  const result = await provider.ensureCodespace({
    credentialRef: 'etecnologysys1alwaysdata'
  });

  assert.strictEqual(result.created, false);
  assert.strictEqual(result.providerSessionId, 'existing-vm-1');
  assert.strictEqual(result.codespace.status, 'RUNNING');
  assert.strictEqual(calls.cliList.length, 1);
  assert.strictEqual(calls.cliCreate.length, 0); // Must NOT create
  assert.strictEqual(calls.invalidateCache.length, 0); // No status cache invalidation when existing
});

test('ensureCodespace creates codespace with default repository vm-manager235-1/test when list is empty', async () => {
  const { provider, calls } = loadProviderWithMocks({
    existingCodespaces: [],
    createdCodespaceName: 'brand-new-codespace'
  });

  const result = await provider.ensureCodespace({
    credentialRef: 'etecnologysys1alwaysdata',
    geo: 'UsWest',
    branch: 'feature/rpc',
    displayName: 'My-Codespace'
  });

  assert.strictEqual(result.created, true);
  assert.strictEqual(result.providerSessionId, 'brand-new-codespace');
  assert.strictEqual(calls.cliList.length, 1);
  assert.strictEqual(calls.cliCreate.length, 1);
  assert.strictEqual(calls.cliCreate[0].options.repo, 'vm-manager235-1/test');
  assert.strictEqual(calls.cliCreate[0].options.location, 'WestUs2');
  assert.strictEqual(calls.cliCreate[0].options.branch, 'feature/rpc');
  assert.strictEqual(calls.cliCreate[0].options.displayName, 'My-Codespace');
  assert.strictEqual(calls.getCodespace.length, 1);
  assert.strictEqual(calls.getCodespace[0].name, 'brand-new-codespace');
  assert.strictEqual(calls.invalidateCache.length, 1);
  assert.strictEqual(calls.invalidateCache[0], 'codespaces:sha256:abc12345');
});

test('concurrent ensureCodespace requests for one credential only create one VM', async () => {
  const { provider, calls } = loadProviderWithMocks({
    existingCodespaces: [],
    createdCodespaceName: 'one-created-codespace'
  });

  const results = await Promise.all([
    provider.ensureCodespace({ credentialRef: 'etecnologysys1alwaysdata' }),
    provider.ensureCodespace({ credentialRef: 'etecnologysys1alwaysdata' })
  ]);

  assert.strictEqual(calls.cliCreate.length, 1);
  assert.deepStrictEqual(results.map((result) => result.created).sort(), [false, true]);
});

test('ensureCodespace cleans up orphan when post-create confirmation fails', async () => {
  const confirmErr = new Error('Codespace unreachable after create');
  confirmErr.statusCode = 400;

  const { provider, calls } = loadProviderWithMocks({
    existingCodespaces: [],
    createdCodespaceName: 'orphan-codespace',
    getCodespaceError: confirmErr
  });

  await assert.rejects(
    () => provider.ensureCodespace({ credentialRef: 'etecnologysys1alwaysdata' }),
    (err) => {
      assert.strictEqual(err.message, 'Codespace unreachable after create');
      return true;
    }
  );

  assert.strictEqual(calls.cliCreate.length, 1);
  assert.strictEqual(calls.deleteCodespace.length, 1);
  assert.strictEqual(calls.deleteCodespace[0].name, 'orphan-codespace');
});

test('ensureCodespace leaves the new VM intact when confirmation fails transiently', async () => {
  const confirmErr = new Error('GitHub API rate limit exceeded');
  confirmErr.statusCode = 429;

  const { provider, calls } = loadProviderWithMocks({
    existingCodespaces: [],
    createdCodespaceName: 'created-but-unconfirmed',
    getCodespaceError: confirmErr
  });

  await assert.rejects(
    () => provider.ensureCodespace({ credentialRef: 'etecnologysys1alwaysdata' }),
    (err) => {
      assert.strictEqual(err, confirmErr);
      return true;
    }
  );

  assert.strictEqual(calls.cliCreate.length, 1);
  assert.strictEqual(calls.deleteCodespace.length, 0);
});

test('ensureCodespace propagates VPS_NOT_FOUND when credentialRef is not in vps table', async () => {
  const { ProviderError } = require('../src/services/errors/provider-errors');
  const notFoundErr = new ProviderError('VPS not found: codespaces/nonexistent', {
    code: 'VPS_NOT_FOUND',
    statusCode: 404
  });

  const { provider } = loadProviderWithMocks({
    dbError: notFoundErr
  });

  await assert.rejects(
    () => provider.ensureCodespace({ credentialRef: 'nonexistent' }),
    (err) => {
      assert.strictEqual(err.code, 'VPS_NOT_FOUND');
      assert.strictEqual(err.statusCode, 404);
      return true;
    }
  );
});

test('ensureCodespace redacts tokens from confirmation failure warning log', async () => {
  const secretToken = 'ghp_secretToken12345678901234567890';
  const confirmErr = new Error(`Authentication failure using ${secretToken}`);
  confirmErr.statusCode = 401;

  const warned = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warned.push(args.join(' '));
  };

  try {
    const { provider } = loadProviderWithMocks({
      existingCodespaces: [],
      createdCodespaceName: 'orphan-codespace',
      getCodespaceError: confirmErr
    });

    await assert.rejects(
      () => provider.ensureCodespace({ credentialRef: 'etecnologysys1alwaysdata' }),
      (err) => {
        assert.match(err.message, /Authentication failure/);
        return true;
      }
    );

    // Verify token was redacted in console.warn log
    assert.strictEqual(warned.length > 0, true);
    for (const log of warned) {
      assert.strictEqual(log.includes(secretToken), false, `Token leaked in log: ${log}`);
      assert.strictEqual(log.includes('[REDACTED]'), true, `Expected [REDACTED] in log: ${log}`);
    }
  } finally {
    console.warn = originalWarn;
  }
});

test('listCodespaces rejects missing credentialRef', async () => {
  const { provider } = loadProviderWithMocks();
  await assert.rejects(
    () => provider.listCodespaces({ credentialRef: '   ' }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_NO_CREDENTIAL');
      assert.strictEqual(err.statusCode, 401);
      return true;
    }
  );
});

test('listCodespaces returns empty array for an account with no Codespaces', async () => {
  const { provider, calls } = loadProviderWithMocks({ listCodespacesResult: [] });
  const result = await provider.listCodespaces({ credentialRef: '  ref1  ' });

  assert.deepStrictEqual(result, { count: 0, codespaces: [] });
  assert.strictEqual(calls.listCodespaces.length, 1);
  assert.strictEqual(calls.listCodespaces[0].token, 'ghp_secretToken12345678901234567890');
});

test('listCodespaces returns exact normalized 8-field payload', async () => {
  const { provider } = loadProviderWithMocks({
    listCodespacesResult: [{
      name: 'test-vm',
      display_name: 'Test VM',
      state: 'Available',
      machine: { name: 'basicLinux32gb' },
      location: 'WestUs2',
      web_url: 'https://test-vm.github.dev',
      repository: { full_name: 'owner/repo' },
      last_used_at: '2026-11-28T00:00:00Z'
    }]
  });

  const result = await provider.listCodespaces({ credentialRef: 'ref1' });
  assert.deepStrictEqual(result, {
    count: 1,
    codespaces: [{
      name: 'test-vm',
      displayName: 'Test VM',
      state: 'Available',
      status: 'RUNNING',
      machine: 'basicLinux32gb',
      location: 'WestUs2',
      webIdeUrl: 'https://test-vm.github.dev',
      sshCommand: 'gh codespace ssh -c test-vm'
    }]
  });
});

test('listCodespaces propagates VPS_NOT_FOUND', async () => {
  const { ProviderError } = require('../src/services/errors/provider-errors');
  const { provider } = loadProviderWithMocks({
    dbError: new ProviderError('VPS not found: codespaces/nonexistent', {
      code: 'VPS_NOT_FOUND',
      statusCode: 404
    })
  });

  await assert.rejects(
    () => provider.listCodespaces({ credentialRef: 'nonexistent' }),
    (err) => {
      assert.strictEqual(err.code, 'VPS_NOT_FOUND');
      assert.strictEqual(err.statusCode, 404);
      return true;
    }
  );
});

test('listCodespaces propagates GitHub auth and rate-limit errors', async () => {
  const { ProviderError } = require('../src/services/errors/provider-errors');
  for (const error of [
    new ProviderError('GitHub token is invalid or expired', { code: 'CODESPACES_TOKEN_INVALID', statusCode: 401 }),
    new ProviderError('GitHub account is suspended', { code: 'CODESPACES_ACCOUNT_SUSPENDED', statusCode: 403 }),
    new ProviderError('GitHub API rate limit exceeded', { code: 'CODESPACES_RATE_LIMIT_EXCEEDED', statusCode: 429 })
  ]) {
    const { provider } = loadProviderWithMocks({ listCodespacesError: error });
    await assert.rejects(
      () => provider.listCodespaces({ credentialRef: 'ref1' }),
      (err) => {
        assert.strictEqual(err.code, error.code);
        assert.strictEqual(err.statusCode, error.statusCode);
        return true;
      }
    );
  }
});

test('deleteCodespaces validates targets and credentialRef', async () => {
  const { provider } = loadProviderWithMocks();
  for (const target of [undefined, null, '', '  ', 'bad target', 'a'.repeat(129)]) {
    await assert.rejects(
      () => provider.deleteCodespaces({ credentialRef: 'ref1', target }),
      (err) => {
        assert.strictEqual(err.code, 'CODESPACES_INVALID_TARGET');
        assert.strictEqual(err.statusCode, 400);
        return true;
      }
    );
  }

  const tokenLikeTarget = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789 invalid';
  await assert.rejects(
    () => provider.deleteCodespaces({ credentialRef: 'ref1', target: tokenLikeTarget }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_INVALID_TARGET');
      assert.strictEqual(err.details, undefined);
      return true;
    }
  );

  await assert.rejects(
    () => provider.deleteCodespaces({ credentialRef: '  ', target: 'first' }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_NO_CREDENTIAL');
      assert.strictEqual(err.statusCode, 401);
      return true;
    }
  );
});

test('deleteCodespaces named target deletes stopped Codespace and reconciles cache', async () => {
  const { provider, calls } = loadProviderWithMocks({
    getCodespaceResult: {
      name: 'stopped-vm',
      display_name: 'Stopped VM',
      state: 'Shutdown',
      machine: { name: 'basicLinux32gb' },
      location: 'WestUs2',
      web_url: 'https://stopped-vm.github.dev'
    }
  });

  const result = await provider.deleteCodespaces({
    credentialRef: 'ref1',
    target: 'stopped-vm'
  });

  assert.strictEqual(result.deleted, true);
  assert.strictEqual(result.target, 'stopped-vm');
  assert.strictEqual(result.codespace.status, 'STOPPED');
  assert.strictEqual(calls.getCodespace.length, 1);
  assert.strictEqual(calls.getCodespace[0].name, 'stopped-vm');
  assert.deepStrictEqual(calls.getCodespace[0].opts, { nocache: true });
  assert.strictEqual(calls.deleteCodespace.length, 1);
  assert.strictEqual(calls.invalidateCache.length, 1);
  const reconciliationQuery = calls.dbClientQuery.find((call) =>
    call.query.includes('UPDATE sessions')
  );
  assert.match(reconciliationQuery.query, /SET status = 'TERMINATED'/);
  assert.deepStrictEqual(reconciliationQuery.params, [
    'stopped-vm',
    'sha256:abc12345',
    'sha256:abc12345'
  ]);
});

test('deleteCodespaces preserves safe structured fields in active-state errors', async () => {
  const { provider } = loadProviderWithMocks({
    getCodespaceResult: {
      name: 'fictional-broccoli-rrgwj7gvj76cvp9',
      state: 'Failed'
    }
  });

  await assert.rejects(
    () => provider.deleteCodespaces({
      credentialRef: 'ref1',
      target: 'fictional-broccoli-rrgwj7gvj76cvp9'
    }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_NOT_INACTIVE');
      assert.deepStrictEqual(err.details, {
        target: 'fictional-broccoli-rrgwj7gvj76cvp9',
        state: 'Failed',
        status: 'FAILED',
        reason: 'CODESPACE_NOT_STOPPED'
      });
      return true;
    }
  );
});

test('deleteCodespaces named target rejects active Codespace', async () => {
  const { provider, calls } = loadProviderWithMocks({
    getCodespaceResult: {
      name: 'active-vm',
      state: 'Available'
    }
  });

  await assert.rejects(
    () => provider.deleteCodespaces({ credentialRef: 'ref1', target: 'active-vm' }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_NOT_INACTIVE');
      assert.strictEqual(err.statusCode, 409);
      assert.strictEqual(err.details.reason, 'CODESPACE_ACTIVE');
      return true;
    }
  );
  assert.strictEqual(calls.deleteCodespace.length, 0);
});

test('deleteCodespaces blocks a stopped Codespace used by a locally active session', async () => {
  const { provider, calls } = loadProviderWithMocks({
    getCodespaceResult: { name: 'locally-active-vm', state: 'Shutdown' },
    dbGetResult: { id: 'session-1', status: 'RUNNING' }
  });

  await assert.rejects(
    () => provider.deleteCodespaces({
      credentialRef: 'ref1',
      target: 'locally-active-vm'
    }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_NOT_INACTIVE');
      assert.strictEqual(err.details.reason, 'SESSION_ACTIVE');
      return true;
    }
  );
  assert.strictEqual(calls.deleteCodespace.length, 0);
  assert.strictEqual(
    calls.dbClientQuery.some((call) => call.query.includes('UPDATE sessions')),
    false
  );
});

test('deleteCodespaces cannot exclude an active session via caller options', async () => {
  const { provider, calls } = loadProviderWithMocks({
    getCodespaceResult: { name: 'locally-active-vm', state: 'Shutdown' },
    dbGetResult: { id: 'session-1', status: 'RUNNING' }
  });

  await assert.rejects(
    () => provider.deleteCodespaces({
      credentialRef: 'ref1',
      target: 'locally-active-vm',
      excludeSessionId: 'session-1'
    }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_NOT_INACTIVE');
      assert.strictEqual(err.details.reason, 'SESSION_ACTIVE');
      return true;
    }
  );
  assert.strictEqual(calls.deleteCodespace.length, 0);
});

test('deleteCodespaces reports a redacted warning when session reconciliation fails', async () => {
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const { provider, calls } = loadProviderWithMocks({
      getCodespaceResult: { name: 'sync-failure-vm', state: 'Shutdown' },
      dbRunError: new Error(`database failure ${secret}`)
    });
    const result = await provider.deleteCodespaces({
      credentialRef: 'ref1',
      target: 'sync-failure-vm'
    });

    assert.strictEqual(result.deleted, true);
    assert.strictEqual(calls.deleteCodespace.length, 1);
    assert.deepStrictEqual(result.warnings, [{
      scope: 'session-sync',
      code: 'DB_ERROR',
      message: 'database failure [REDACTED]'
    }]);
  } finally {
    console.warn = originalWarn;
  }
});

test('deleteCodespaces treats named Codespace not found as already deleted', async () => {
  const { ProviderError } = require('../src/services/errors/provider-errors');
  const { provider, calls } = loadProviderWithMocks({
    getCodespaceError: new ProviderError('Codespace not found', {
      code: 'CODESPACES_NOT_FOUND',
      statusCode: 404
    })
  });

  const result = await provider.deleteCodespaces({
    credentialRef: 'ref1',
    target: 'missing-vm'
  });
  assert.equal(result.deleted, true);
  assert.equal(result.alreadyAbsent, true);
  assert.strictEqual(calls.deleteCodespace.length, 0);
});

test('deleteCodespaces redacts credential content from error details', async () => {
  const { ProviderError } = require('../src/services/errors/provider-errors');
  const secret = 'credential-secret-value';
  const circularDetails = { message: 'safe diagnostic' };
  circularDetails.self = circularDetails;
  const { provider } = loadProviderWithMocks({
    getCodespaceError: new ProviderError('Upstream error', {
      code: 'UPSTREAM_ERROR',
      statusCode: 500,
      details: {
        target: 'fictional-broccoli-rrgwj7gvj76cvp9',
        name: 'fictional-broccoli-rrgwj7gvj76cvp9',
        state: 'Shutdown',
        status: 'STOPPED',
        reason: 'CODESPACE_NOT_STOPPED',
        diagnostic: 'upstream ghp_abcdefghijklmnopqrstuvwxyz0123456789',
        nested: circularDetails,
        credentialContent: secret,
        credentialcontent: secret,
        password: secret,
        'x-server-token': secret,
        apiKey: secret
      }
    })
  });

  await assert.rejects(
    () => provider.deleteCodespaces({ credentialRef: 'ref1', target: 'test-vm' }),
    (err) => {
      assert.deepStrictEqual(err.details, {
        target: 'fictional-broccoli-rrgwj7gvj76cvp9',
        name: 'fictional-broccoli-rrgwj7gvj76cvp9',
        state: 'Shutdown',
        status: 'STOPPED',
        reason: 'CODESPACE_NOT_STOPPED',
        diagnostic: 'upstream [REDACTED]',
        nested: { message: 'safe diagnostic', self: '[Circular]' },
        credentialContent: '[REDACTED]',
        credentialcontent: '[REDACTED]',
        password: '[REDACTED]',
        'x-server-token': '[REDACTED]',
        apiKey: '[REDACTED]'
      });
      return true;
    }
  );
});

test('deleteCodespaces first inspects only first item', async () => {
  const { provider, calls } = loadProviderWithMocks({
    listCodespacesResult: [{
      name: 'first-active-vm',
      state: 'Available'
    }, {
      name: 'second-stopped-vm',
      state: 'Shutdown'
    }]
  });

  await assert.rejects(
    () => provider.deleteCodespaces({ credentialRef: 'ref1', target: 'first' }),
    (err) => {
      assert.strictEqual(err.code, 'CODESPACES_NOT_INACTIVE');
      assert.strictEqual(err.details.name, 'first-active-vm');
      return true;
    }
  );
  assert.strictEqual(calls.deleteCodespace.length, 0);
});

test('deleteCodespaces first returns an empty result or deletes the first inactive item', async () => {
  const empty = loadProviderWithMocks({ listCodespacesResult: [] });
  const emptyResult = await empty.provider.deleteCodespaces({
    credentialRef: 'ref1',
    target: 'first'
  });
  assert.strictEqual(emptyResult.deleted, false);
  assert.strictEqual(emptyResult.reason, 'NO_CODESPACES');
  assert.strictEqual(empty.calls.deleteCodespace.length, 0);

  const first = loadProviderWithMocks({
    listCodespacesResult: [{ name: 'first-stopped-vm', state: 'Shutdown' }]
  });
  const result = await first.provider.deleteCodespaces({
    credentialRef: 'ref1',
    target: 'first'
  });
  assert.strictEqual(result.deleted, true);
  assert.strictEqual(result.codespace.name, 'first-stopped-vm');
  assert.strictEqual(
    first.calls.dbClientQuery.filter((call) => call.query.includes('UPDATE sessions')).length,
    1
  );
  assert.strictEqual(first.calls.invalidateCache.length, 1);
});

test('deleteCodespaces all returns zeroed summary for empty VPS table', async () => {
  const { provider } = loadProviderWithMocks();
  const result = await provider.deleteCodespaces({ target: 'all' });
  assert.strictEqual(result.target, 'all');
  assert.strictEqual(result.summary.vpsProcessed, 0);
  assert.deepStrictEqual(result.results, []);
});

test('deleteCodespaces all scopes to a registered credential when credentialRef is supplied', async () => {
  const { provider, calls } = loadProviderWithMocks({
    dbAllResult: [{ name: 'selected-ref' }],
    listCodespacesResult: [{ name: 'selected-stopped-vm', state: 'Shutdown' }],
    dbGetResult: null
  });

  const result = await provider.deleteCodespaces({
    target: 'all',
    credentialRef: ' selected-ref '
  });

  assert.strictEqual(result.summary.vpsProcessed, 1);
  assert.deepStrictEqual(calls.dbAll[0].params, ['selected-ref']);
  assert.match(calls.dbAll[0].query, /provider = 'codespaces' AND name = \?/);
  assert.deepStrictEqual(calls.loadCredentialByRef, [{
    provider: 'codespaces',
    ref: 'selected-ref'
  }]);

  const { provider: missingProvider, calls: missingCalls } = loadProviderWithMocks({
    dbAllResult: []
  });
  await assert.rejects(
    () => missingProvider.deleteCodespaces({
      target: 'all',
      credentialRef: 'not-registered'
    }),
    (error) => {
      assert.strictEqual(error.code, 'VPS_NOT_FOUND');
      assert.strictEqual(error.statusCode, 404);
      return true;
    }
  );
  assert.strictEqual(missingCalls.listCodespaces.length, 0);

  await assert.rejects(
    () => provider.deleteCodespaces({ target: 'all', credentialRef: 42 }),
    (error) => {
      assert.strictEqual(error.code, 'VPS_INVALID_PARAM');
      assert.strictEqual(error.statusCode, 400);
      return true;
    }
  );
});

test('deleteCodespaces all isolates VPS errors and invalidates cache once per changed credential', async () => {
  const { provider, calls } = loadProviderWithMocks({
    dbAllResult: [
      { id: 1, name: 'good-ref' },
      { id: 2, name: 'bad-ref' },
      { id: 3, name: 'partial-ref' }
    ],
    dbCredential: (_provider, ref) => ({
      token: `${ref}-token`,
      credentialFingerprint: `sha256:${ref}`
    }),
    listCodespacesResult: (token) => {
      if (token === 'bad-ref-token') {
        throw new Error('GitHub request failed ghp_abcdefghijklmnopqrstuvwxyz0123456789');
      }
      if (token === 'partial-ref-token') {
        return [{ name: 'partial-stopped-vm', state: 'Shutdown' }];
      }
      return [
        { name: 'stopped-vm-one', state: 'Shutdown' },
        { name: 'stopped-vm-two', state: 'Archived' },
        { name: 'active-vm', state: 'Available' },
        { name: 'failed-vm', state: 'Failed' },
        { name: 'locally-active-stopped-vm', state: 'Shutdown' }
      ];
    },
    dbRunError: (_query, params) => params[1] === 'sha256:partial-ref'
      ? new Error('session sync failed')
      : null,
    dbGetResult: (_query, params) => [
      'stopped-vm-one',
      'stopped-vm-two',
      'partial-stopped-vm'
    ].includes(params[0])
      ? null
      : { id: 'active-session', status: 'RUNNING' }
  });

  const result = await provider.deleteCodespaces({ target: 'all' });
  assert.deepStrictEqual(result.summary, {
    vpsProcessed: 3,
    vpsSucceeded: 1,
    vpsPartial: 1,
    vpsFailed: 1,
    totalInspected: 6,
    deletedCount: 3,
    skippedCount: 3,
    errorCount: 2
  });
  assert.strictEqual(result.results[0].status, 'ok');
  assert.strictEqual(result.results[1].status, 'failed');
  assert.strictEqual(result.results[2].status, 'partial');
  assert.deepStrictEqual(
    result.results[0].deleted.map((space) => space.name).sort(),
    ['stopped-vm-one', 'stopped-vm-two']
  );
  assert.deepStrictEqual(result.results[0].skipped.map((space) => space.reason), [
    'CODESPACE_ACTIVE',
    'CODESPACE_NOT_STOPPED',
    'SESSION_ACTIVE'
  ]);
  assert.strictEqual(result.results[1].errors[0].message.includes('ghp_'), false);
  assert.deepStrictEqual(calls.invalidateCache.sort(), [
    'codespaces:sha256:good-ref',
    'codespaces:sha256:partial-ref'
  ]);
  assert.match(calls.dbAll[0].query, /SELECT name/);
});

