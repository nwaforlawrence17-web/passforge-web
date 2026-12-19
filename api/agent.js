const crypto = require('crypto');
const {
  getSiteOrigin,
  paystackRequest: defaultPaystackRequest,
  readJsonBody,
  sendJson,
} = require('../lib/passforge');
const {
  getRedisConfig,
  redisCommand: defaultRedisCommand,
  redisPipeline: defaultRedisPipeline,
} = require('../lib/redis');

const AGENT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BANKS_CACHE_KEY = 'paystack:banks:nigeria:v1';

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function generateAgentCode() {
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += AGENT_ALPHABET[bytes[i] % AGENT_ALPHABET.length];
  }
  return `AG-${suffix}`;
}

function safeJsonParse(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function createAgentHandler({
  paystackRequest = defaultPaystackRequest,
  redisCommand = defaultRedisCommand,
  redisPipeline = defaultRedisPipeline,
  hasRedisConfig = () => Boolean(getRedisConfig()),
  env = process.env,
  nowFn = () => Date.now(),
} = {}) {
  return async function handler(req, res) {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const secretKey = (env.PAYSTACK_SECRET_KEY || '').trim();
    if (!secretKey) {
      return sendJson(res, 503, {
        error: 'PAYSTACK_NOT_CONFIGURED',
        message: 'Paystack API keys are not configured yet on Vercel.',
      });
    }

    if (req.method === 'GET') {
      let action = 'banks';
      let code = '';
      if (req.query) {
        if (req.query.action) action = String(req.query.action);
        if (req.query.code) code = String(req.query.code);
      } else if (req.url) {
        try {
          const url = new URL(req.url, 'http://localhost');
          action = url.searchParams.get('action') || 'banks';
          code = url.searchParams.get('code') || '';
        } catch (_) {}
      }

      if (action === 'lookup' && code) {
        if (!hasRedisConfig()) {
          return sendJson(res, 503, { error: 'REDIS_NOT_CONFIGURED', message: 'Upstash Redis is not configured.' });
        }
        const normalized = code.trim().toUpperCase();
        const raw = await redisCommand(['GET', `agent:code:${normalized}`]);
        const record = safeJsonParse(raw);
        if (!record) {
          return sendJson(res, 404, { ok: false, error: 'AGENT_NOT_FOUND', message: 'Agent code not found.' });
        }
        return sendJson(res, 200, {
          ok: true,
          agentCode: record.agentCode,
          accountName: record.accountName,
          bankName: record.bankName,
        });
      }

      // Default GET: return Nigerian banks list (cached 24h in Redis)
      try {
        if (hasRedisConfig()) {
          const cached = safeJsonParse(await redisCommand(['GET', BANKS_CACHE_KEY]));
          if (Array.isArray(cached) && cached.length > 0) {
            return sendJson(res, 200, { ok: true, banks: cached });
          }
        }

        const result = await paystackRequest('/bank?country=nigeria&perPage=100', {
          method: 'GET',
          secretKey,
        });
        const banks = Array.isArray(result.data)
          ? result.data
              .filter((b) => b && b.active !== false && b.code && b.name)
              .map((b) => ({ name: b.name, code: String(b.code) }))
              .sort((a, b) => a.name.localeCompare(b.name))
          : [];

        if (hasRedisConfig() && banks.length > 0) {
          await redisCommand(['SET', BANKS_CACHE_KEY, JSON.stringify(banks), 'EX', 86400]).catch(() => {});
        }

        return sendJson(res, 200, { ok: true, banks });
      } catch (err) {
        return sendJson(res, 502, {
          ok: false,
          error: 'BANKS_FETCH_FAILED',
          message: err.message || 'Unable to load Nigerian banks list right now.',
        });
      }
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED', message: 'Use GET or POST.' });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (_) {
      return sendJson(res, 400, { error: 'INVALID_JSON', message: 'Malformed JSON request body.' });
    }

    const action = typeof body.action === 'string' ? body.action.trim() : '';
    const bankCode = typeof body.bankCode === 'string' ? body.bankCode.trim() : '';
    const bankName = typeof body.bankName === 'string' ? body.bankName.trim() : '';
    const accountNumber = typeof body.accountNumber === 'string' ? body.accountNumber.replace(/\D/g, '') : '';

    if (!bankCode || !/^\d{10}$/.test(accountNumber)) {
      return sendJson(res, 400, {
        ok: false,
        error: 'INVALID_BANK_DETAILS',
        message: 'Select a bank and enter a valid 10-digit Nigerian account number.',
      });
    }

    if (action === 'resolve') {
      try {
        const result = await paystackRequest(
          `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
          { method: 'GET', secretKey }
        );
        return sendJson(res, 200, {
          ok: true,
          accountNumber: result.data.account_number,
          accountName: result.data.account_name,
        });
      } catch (err) {
        return sendJson(res, 400, {
          ok: false,
          error: 'BANK_RESOLVE_FAILED',
          message: err.message || 'Could not verify this bank account number. Double-check the bank and account number.',
        });
      }
    }

    if (action === 'register') {
      if (!hasRedisConfig()) {
        return sendJson(res, 503, { error: 'REDIS_NOT_CONFIGURED', message: 'Upstash Redis is not configured.' });
      }

      const acctLookupKey = `agent:acct:${bankCode}:${accountNumber}`;
      const existingCode = await redisCommand(['GET', acctLookupKey]);
      const siteOrigin = getSiteOrigin(req);

      if (existingCode) {
        const existingRecord = safeJsonParse(await redisCommand(['GET', `agent:code:${existingCode}`]));
        if (existingRecord && existingRecord.subaccountCode) {
          return sendJson(res, 200, {
            ok: true,
            alreadyRegistered: true,
            agentCode: existingRecord.agentCode,
            accountName: existingRecord.accountName,
            bankName: existingRecord.bankName,
            accountNumber: existingRecord.accountNumber,
            shareUrl: `${siteOrigin}/?agent=${encodeURIComponent(existingRecord.agentCode)}`,
          });
        }
      }

      // Always verify account name directly with Paystack before creating subaccount
      let resolvedAccountName = '';
      try {
        const resolved = await paystackRequest(
          `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
          { method: 'GET', secretKey }
        );
        resolvedAccountName = resolved.data.account_name;
      } catch (err) {
        return sendJson(res, 400, {
          ok: false,
          error: 'BANK_RESOLVE_FAILED',
          message: err.message || 'Could not verify this bank account number.',
        });
      }

      let subaccountCode = '';
      try {
        const subResult = await paystackRequest('/subaccount', {
          method: 'POST',
          secretKey,
          body: {
            business_name: `PassForge Agent - ${resolvedAccountName}`.slice(0, 100),
            settlement_bank: bankCode,
            account_number: accountNumber,
            percentage_charge: 60, // Overridden by flat transaction_charge on each checkout (₦1,000 agent share)
            description: `PassForge Single-PIN Agent (${resolvedAccountName})`,
          },
        });
        subaccountCode = subResult.data.subaccount_code;
      } catch (err) {
        return sendJson(res, 502, {
          ok: false,
          error: 'SUBACCOUNT_CREATE_FAILED',
          message: err.message || 'Unable to register Paystack payout subaccount right now.',
        });
      }

      let agentCode = generateAgentCode();
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const taken = await redisCommand(['GET', `agent:code:${agentCode}`]);
        if (!taken) break;
        agentCode = generateAgentCode();
      }

      const record = {
        agentCode,
        subaccountCode,
        accountName: resolvedAccountName,
        accountNumber,
        bankCode,
        bankName: bankName || bankCode,
        createdAt: new Date(nowFn()).toISOString(),
      };

      await redisPipeline([
        ['SET', `agent:code:${agentCode}`, JSON.stringify(record)],
        ['SET', acctLookupKey, agentCode],
        ['INCR', 'stats:agents:total'],
      ]);

      return sendJson(res, 200, {
        ok: true,
        alreadyRegistered: false,
        agentCode,
        accountName: record.accountName,
        bankName: record.bankName,
        accountNumber: record.accountNumber,
        shareUrl: `${siteOrigin}/?agent=${encodeURIComponent(agentCode)}`,
      });
    }

    return sendJson(res, 400, {
      ok: false,
      error: 'UNKNOWN_ACTION',
      message: 'Unsupported action. Use resolve or register.',
    });
  };
}

const handler = createAgentHandler();
handler.createAgentHandler = createAgentHandler;
module.exports = handler;
