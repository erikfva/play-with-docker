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

function withCodespacesEnv(fn) {
  const previousEnv = {
    CODESPACES_KEEP_ALIVE_ENABLED: process.env.CODESPACES_KEEP_ALIVE_ENABLED,
    CODESPACES_KEEP_ALIVE_INTERVAL_MINUTES: process.env.CODESPACES_KEEP_ALIVE_INTERVAL_MINUTES,
    CODESPACES_DEFAULT_IDLE_TIMEOUT_MINUTES: process.env.CODESPACES_DEFAULT_IDLE_TIMEOUT_MINUTES
  };

  delete process.env.CODESPACES_KEEP_ALIVE_ENABLED;
  delete process.env.CODESPACES_KEEP_ALIVE_INTERVAL_MINUTES;
  delete process.env.CODESPACES_DEFAULT_IDLE_TIMEOUT_MINUTES;

  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function loadProvider() {
  const dbPath = require.resolve('../src/db/db');
  const providerPath = require.resolve('../src/services/providers/codespaces-provider');

  delete require.cache[providerPath];
  stubModule(dbPath, {
    get: async () => null,
    run: async () => undefined,
    all: async () => [],
    pool: { end: async () => undefined },
    ready: Promise.resolve()
  });

  const CodespacesProvider = require('../src/services/providers/codespaces-provider');
  return new CodespacesProvider();
}

test('getKeepAliveConfig: enabled by default with a 20-minute interval and runOnStart false', () => {
  withCodespacesEnv(() => {
    const provider = loadProvider();
    const config = provider.getKeepAliveConfig({ metadata: '{}' });

    assert.equal(config.enabled, true);
    assert.equal(config.intervalMinutes, 20);
    assert.equal(config.strategy, 'gh-cli-command');
    assert.equal(config.runOnStart, false);
  });
});

test('getKeepAliveConfig: per-session disable override wins over env var default', () => {
  withCodespacesEnv(() => {
    process.env.CODESPACES_KEEP_ALIVE_ENABLED = 'true';
    const provider = loadProvider();
    const config = provider.getKeepAliveConfig({
      metadata: JSON.stringify({ keepAlive: { enabled: false } })
    });

    assert.equal(config.enabled, false);
    assert.equal(config.intervalMinutes, null);
    assert.equal(config.strategy, 'none');
  });
});

test('getKeepAliveConfig: env var default enables keep-alive when no per-session value', () => {
  withCodespacesEnv(() => {
    process.env.CODESPACES_KEEP_ALIVE_ENABLED = 'false';
    const provider = loadProvider();
    const config = provider.getKeepAliveConfig({ metadata: '{}' });

    assert.equal(config.enabled, false);
  });
});

test('getKeepAliveConfig: effective interval is min(configured, idleTimeout - 10)', () => {
  withCodespacesEnv(() => {
    const provider = loadProvider();
    const config = provider.getKeepAliveConfig({
      metadata: JSON.stringify({ idleTimeoutMinutes: 60 })
    });

    assert.equal(config.intervalMinutes, 20);
  });
});

test('getKeepAliveConfig: interval respects a short custom idle timeout', () => {
  withCodespacesEnv(() => {
    const provider = loadProvider();
    const config = provider.getKeepAliveConfig({
      metadata: JSON.stringify({ idleTimeoutMinutes: 25 })
    });

    assert.equal(config.intervalMinutes, 15);
  });
});

test('getKeepAliveConfig: effective interval is floored at 1 when idleTimeout - 10 <= 0', () => {
  withCodespacesEnv(() => {
    const provider = loadProvider();
    const config = provider.getKeepAliveConfig({
      metadata: JSON.stringify({ idleTimeoutMinutes: 5 })
    });

    assert.equal(config.intervalMinutes, 1);
  });
});

test('getKeepAliveConfig: runOnStart is always false', () => {
  withCodespacesEnv(() => {
    const provider = loadProvider();
    for (const metadata of ['{}', JSON.stringify({ idleTimeoutMinutes: 5 }), JSON.stringify({ keepAlive: { enabled: true } })]) {
      assert.equal(provider.getKeepAliveConfig({ metadata }).runOnStart, false);
    }
  });
});

test('executeKeepAlive: returns success true for skipped terminal/stopped states', async () => {
  const provider = loadProvider();
  for (const status of ['STOPPED', 'STOPPING', 'TERMINATED', 'FAILED']) {
    const result = await provider.executeKeepAlive({ id: 'session-1', status });

    assert.equal(result.success, true, `status ${status} must be success:true`);
    assert.equal(result.action, 'skipped');
    assert.match(result.message, new RegExp(status));
    assert.deepEqual(result.updates, {});
  }
});

test('executeKeepAlive: returns success false for missing providerSessionId', async () => {
  const provider = loadProvider();
  const result = await provider.executeKeepAlive({
    id: 'session-1',
    status: 'RUNNING',
    credentialRef: 'codespaces/account.json'
  });

  assert.equal(result.success, false);
  assert.equal(result.action, 'missing-session-data');
  assert.match(result.message, /providerSessionId|credentialRef/);
});

test('executeKeepAlive: returns success false for missing credentialRef', async () => {
  const provider = loadProvider();
  const result = await provider.executeKeepAlive({
    id: 'session-1',
    status: 'RUNNING',
    providerSessionId: 'octocat-code-abc'
  });

  assert.equal(result.success, false);
  assert.equal(result.action, 'missing-session-data');
});

function loadProviderWithMocks({ clientOverrides = {}, loaderOverrides = {}, dbRunSpy = null, cliExecutorOverrides = {} } = {}) {
  const dbPath = require.resolve('../src/db/db');
  const providerPath = require.resolve('../src/services/providers/codespaces-provider');
  const clientPath = require.resolve('../src/services/providers/codespaces/client');
  const loaderPath = require.resolve('../src/services/providers/codespaces/credentials-loader');
  const dbLoaderPath = require.resolve('../src/services/db-credentials-loader');
  const executorPath = require.resolve('../src/services/providers/codespaces/cli-executor');

  delete require.cache[providerPath];

  stubModule(dbPath, {
    get: async () => null,
    run: async (...args) => {
      if (dbRunSpy) {
        dbRunSpy(...args);
      }
      return undefined;
    },
    all: async () => [],
    pool: {
      end: async () => undefined,
      connect: async () => ({
        query: async () => ({ rows: [] }),
        release: () => undefined
      })
    },
    ready: Promise.resolve()
  });

  stubModule(loaderPath, {
    loadCodespacesCredentials: async () => ({
      token: 'ghp_test',
      credentialRef: 'codespaces/token.json',
      credentialFingerprint: 'sha256:test'
    }),
    ...loaderOverrides
  });

  stubModule(dbLoaderPath, {
    loadCredentialByRef: async (_provider, ref) => ({
      token: 'ghp_test',
      credentialRef: ref,
      credentialFingerprint: 'sha256:test'
    })
  });

  stubModule(clientPath, {
    validateToken: async () => ({ login: 'octocat' }),
    createCodespace: async () => ({ name: 'octocat-test-1', state: 'Created' }),
    listCodespaces: async () => [{ name: 'octocat-test-1', state: 'Available', machine_name: 'basicLinux32gb' }],
    deleteCodespace: async () => undefined,
    getCodespace: async (_token, name) => ({
      name,
      display_name: name,
      state: 'Available',
      machine: { name: 'basicLinux32gb' },
      location: 'WestUs2',
      web_url: `https://${name}.github.dev`
    }),
    startCodespace: async () => ({ state: 'Starting' }),
    stopCodespace: async () => ({ state: 'Shutdown' }),
    ...clientOverrides
  });
  stubModule(executorPath, {
    executeInCodespace: async () => ({ output: 'ok' }),
    listCodespacesViaCli: async () => {
      if (typeof clientOverrides.listCodespaces === 'function') {
        return await clientOverrides.listCodespaces('ghp_test');
      }
      return [{ name: 'octocat-test-1', state: 'Available' }];
    },
    createCodespaceViaCli: async () => 'octocat-test-1',
    GEO_TO_CLI_LOCATION: {
      UsEast: 'EastUs',
      UsWest: 'UsWest',
      EuropeWest: 'WestEurope',
      SoutheastAsia: 'SoutheastAsia'
    },
    BOOT_TIMEOUT_MS: 90000,
    COMMAND_TIMEOUT_MS: 30000,
    ...cliExecutorOverrides
  });

  const CodespacesProvider = require('../src/services/providers/codespaces-provider');
  const provider = new CodespacesProvider();
  provider.__dbRunSpy = dbRunSpy;
  return provider;
}

test('createSession: reuses the first existing codespace for the credential', async () => {
  let listed = 0;
  const provider = loadProviderWithMocks({
    clientOverrides: {
      createCodespace: async () => {
        throw new Error('createCodespace should not be called when adopting an existing codespace');
      },
      listCodespaces: async (token) => {
        listed += 1;
        return [
          { name: 'first-codespace', state: 'Available', machine_name: 'basicLinux32gb' },
          { name: 'second-codespace', state: 'Available', machine_name: 'basicLinux32gb' }
        ];
      }
    }
  });

  const session = await provider.createSession({ credentialRef: 'codespaces/token.json' });

  assert.equal(listed, 1);
  assert.equal(session.providerSessionId, 'first-codespace');
  assert.equal(session.status, 'RUNNING');
  assert.equal(session.provider, 'codespaces');
});

test('executeCommand: boot poll exits early when the codespace enters a terminal state', async () => {
  let getCodespaceCalls = 0;
  const provider = loadProviderWithMocks({
    clientOverrides: {
      getCodespace: async () => {
        getCodespaceCalls += 1;
        return { state: 'Failed' };
      }
    }
  });

  await assert.rejects(
    () => provider.executeCommand({
      id: 'session-1',
      status: 'STOPPED',
      providerSessionId: 'octocat-code-abc',
      credentialRef: 'codespaces/token.json'
    }, 'docker ps'),
    (error) => {
      assert.equal(error.code, 'CODESPACES_START_FAILED');
      assert.equal(error.statusCode, 409);
      assert.match(error.message, /Failed/);
      return true;
    }
  );

  assert.equal(getCodespaceCalls, 1);
});

test('executeCommand: auto-started stopped codespaces are marked RUNNING before executing the command', async () => {
  const dbRuns = [];
  let executeCalls = 0;
  const provider = loadProviderWithMocks({
    clientOverrides: {
      startCodespace: async () => ({ state: 'Starting' }),
      getCodespace: async () => ({ state: 'Available' })
    },
    cliExecutorOverrides: {
      executeInCodespace: async () => {
        executeCalls += 1;
        return { output: 'command-output' };
      }
    },
    dbRunSpy: (sql, params) => {
      dbRuns.push({ sql, params });
    }
  });

  const result = await provider.executeCommand({
    id: 'session-1',
    status: 'STOPPED',
    providerSessionId: 'octocat-code-abc',
    credentialRef: 'codespaces/token.json'
  }, 'docker ps');

  assert.equal(result.output, 'command-output');
  assert.deepEqual(result.updates, { status: 'RUNNING' });
  assert.equal(executeCalls, 1);
  assert.equal(dbRuns.length, 1);
  assert.match(dbRuns[0].sql, /UPDATE sessions SET status = 'RUNNING'/);
  assert.deepEqual(dbRuns[0].params, ['session-1']);
});
