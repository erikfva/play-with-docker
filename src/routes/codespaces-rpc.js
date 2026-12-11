const express = require('express');
const { getProvider } = require('../services/provider-factory');
const { ProviderError } = require('../services/errors/provider-errors');
const { mapErrorToHttp } = require('../utils/http-helpers');

const router = express.Router();

function getCodespacesCredentialRef(req) {
  const headerRef = req.headers['x-codespaces-credentials'];
  return typeof headerRef === 'string' && headerRef.trim()
    ? headerRef.trim()
    : typeof req.body?.credentialRef === 'string' && req.body.credentialRef.trim()
      ? req.body.credentialRef.trim()
      : null;
}

function requireCodespacesCredentialRef(req) {
  const credentialRef = getCodespacesCredentialRef(req);
  if (!credentialRef) {
    throw new ProviderError(
      'Codespaces credential reference is required in x-codespaces-credentials header or credentialRef in body',
      { code: 'CODESPACES_NO_CREDENTIAL', statusCode: 401 }
    );
  }
  return credentialRef;
}

const ACTIONS = new Map([
  [
    'ensure',
    async (provider, req) => {
      const credentialRef = requireCodespacesCredentialRef(req);
      const payload = {
        ...(req.body || {}),
        credentialRef
      };

      const result = await provider.ensureCodespace(payload);
      return {
        statusCode: result.created ? 201 : 200,
        data: {
          action: 'ensure',
          provider: 'codespaces',
          credentialRef,
          ...result
        }
      };
    }
  ],
  [
    'list',
    async (provider, req) => {
      const credentialRef = requireCodespacesCredentialRef(req);
      const payload = {
        ...(req.body || {}),
        credentialRef
      };
      const result = await provider.listCodespaces(payload);
      return {
        statusCode: 200,
        data: {
          action: 'list',
          provider: 'codespaces',
          credentialRef,
          ...result
        }
      };
    }
  ],
  [
    'delete',
    async (provider, req) => {
      const headerRef = req.headers['x-codespaces-credentials'];
      const bodyRef = req.body?.credentialRef;
      if ((headerRef !== undefined && typeof headerRef !== 'string') ||
          (!(typeof headerRef === 'string' && headerRef.trim()) &&
            bodyRef !== undefined && bodyRef !== null && typeof bodyRef !== 'string')) {
        throw new ProviderError('Invalid Codespaces credential reference', {
          code: 'VPS_INVALID_PARAM',
          statusCode: 400
        });
      }

      const credentialRef = getCodespacesCredentialRef(req);
      const payload = {
        target: req.body?.target,
        credentialRef
      };
      const result = await provider.deleteCodespaces(payload);
      return {
        statusCode: 200,
        data: {
          action: 'delete',
          provider: 'codespaces',
          ...result
        }
      };
    }
  ]
]);

router.post('/:action', async (req, res) => {
  const action = req.params.action;
  const handler = ACTIONS.get(action);

  if (!handler) {
    return res.status(400).json({
      error: `Unsupported Codespaces RPC action: ${action}`,
      code: 'CODESPACES_UNSUPPORTED_ACTION',
      details: {
        action,
        supportedActions: Array.from(ACTIONS.keys())
      }
    });
  }

  try {
    if (req.body?.provider !== 'codespaces') {
      throw new ProviderError('RPC provider must be "codespaces"', {
        code: 'CODESPACES_INVALID_PROVIDER',
        statusCode: 400,
        details: { provider: req.body?.provider, supportedProviders: ['codespaces'] }
      });
    }

    const provider = getProvider(req.body.provider);
    const response = await handler(provider, req);
    return res.status(response.statusCode).json(response.data);
  } catch (error) {
    return mapErrorToHttp(res, error, 'Codespaces RPC action failed');
  }
});

module.exports = router;
