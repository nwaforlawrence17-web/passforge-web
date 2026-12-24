const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveCheckoutOrder } = require('../lib/passforge');
const { createAgentHandler } = require('../api/agent');

function createMemoryRedis() {
  const store = new Map();
  async function exec(cmd) {
    const [op, ...args] = cmd;
    if (op === 'GET') return store.get(args[0]) ?? null;
    if (op === 'SET') {
      store.set(args[0], String(args[1]));
      return 'OK';
    }
    if (op === 'INCR') {
      const next = Number(store.get(args[0]) || 0) + 1;
      store.set(args[0], String(next));
      return next;
    }
    throw new Error(`Unsupported redis op: ${op}`);
  }
  return {
    store,
    redisCommand: exec,
    redisPipeline: async (cmds) => Promise.all(cmds.map(exec)),
  };
}

function createMockReqRes({ method = 'POST', url = '/api/agent', body = null } = {}) {
  const req = {
    method,
    url,
    body,
    headers: { host: 'passforge-utme.vercel.app', 'x-forwarded-proto': 'https' },
  };
  let statusCode = 200;
  let rawBody = '';
  const headers = {};
  const res = {
    get statusCode() { return statusCode; },
    set statusCode(v) { statusCode = v; },
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk = '') { rawBody += chunk; },
    json() { return JSON.parse(rawBody || '{}'); },
  };
  return { req, res };
}

test('resolveCheckoutOrder applies ₦500 agent discount and sets ₦1,000 agent split for AG-XXXXXX', () => {
  const utmeDirect = resolveCheckoutOrder({
    mode: 'single',
    product: 'utme',
    productKey: 'K8M-4P2-9X7',
  });
  assert.equal(utmeDirect.ok, true);
  assert.equal(utmeDirect.amountNaira, 3000);
  assert.equal(utmeDirect.agentCommission, 0);

  const utme = resolveCheckoutOrder({
    mode: 'single',
    product: 'utme',
    productKey: 'K8M-4P2-9X7',
    referralCode: 'ag-4f9k2p',
  });
  assert.equal(utme.ok, true);
  assert.equal(utme.amountNaira, 2500);
  assert.equal(utme.amountKobo, 250000);
  assert.equal(utme.referralCode, null);
  assert.equal(utme.referralReward, 0);
  assert.equal(utme.agentCode, 'AG-4F9K2P');
  assert.equal(utme.agentCommission, 1000);

  const waecDirect = resolveCheckoutOrder({
    mode: 'single',
    product: 'waec',
    productKey: 'K8M-4P2-9X7',
  });
  assert.equal(waecDirect.ok, true);
  assert.equal(waecDirect.amountNaira, 3500);

  const waecAgent = resolveCheckoutOrder({
    mode: 'single',
    product: 'waec',
    productKey: 'K8M-4P2-9X7',
    referralCode: 'AG-4F9K2P',
  });
  assert.equal(waecAgent.ok, true);
  assert.equal(waecAgent.amountNaira, 3000);
  assert.equal(waecAgent.amountKobo, 300000);
  assert.equal(waecAgent.agentCode, 'AG-4F9K2P');
  assert.equal(waecAgent.agentCommission, 1000);
});

test('agent handler resolves bank account, creates subaccount idempotently, and supports lookup', async () => {
  const redis = createMemoryRedis();
  let subaccountCalls = 0;

  const handler = createAgentHandler({
    redisCommand: redis.redisCommand,
    redisPipeline: redis.redisPipeline,
    hasRedisConfig: () => true,
    env: { PAYSTACK_SECRET_KEY: 'sk_test_mock' },
    paystackRequest: async (endpoint, { method }) => {
      if (endpoint.startsWith('/bank/resolve') && method === 'GET') {
        return { data: { account_number: '0123456789', account_name: 'CHINEDUM OKAFOR' } };
      }
      if (endpoint === '/subaccount' && method === 'POST') {
        subaccountCalls += 1;
        return { data: { subaccount_code: 'ACCT_sub123' } };
      }
      throw new Error(`Unexpected Paystack call: ${method} ${endpoint}`);
    },
  });

  // 1. Register agent
  const first = createMockReqRes({
    method: 'POST',
    body: { action: 'register', bankCode: '058', bankName: 'GTBank', accountNumber: '0123456789' },
  });
  await handler(first.req, first.res);
  const firstData = first.res.json();
  assert.equal(first.res.statusCode, 200);
  assert.equal(firstData.ok, true);
  assert.equal(firstData.alreadyRegistered, false);
  assert.match(firstData.agentCode, /^AG-[A-Z0-9]{6}$/);
  assert.equal(firstData.accountName, 'CHINEDUM OKAFOR');
  assert.equal(subaccountCalls, 1);

  // 2. Idempotent repeat registration returns same code without creating another subaccount
  const second = createMockReqRes({
    method: 'POST',
    body: { action: 'register', bankCode: '058', bankName: 'GTBank', accountNumber: '0123456789' },
  });
  await handler(second.req, second.res);
  const secondData = second.res.json();
  assert.equal(second.res.statusCode, 200);
  assert.equal(secondData.alreadyRegistered, true);
  assert.equal(secondData.agentCode, firstData.agentCode);
  assert.equal(subaccountCalls, 1);

  // 3. Lookup by agent code
  const lookup = createMockReqRes({
    method: 'GET',
    url: `/api/agent?action=lookup&code=${firstData.agentCode}`,
  });
  await handler(lookup.req, lookup.res);
  const lookupData = lookup.res.json();
  assert.equal(lookup.res.statusCode, 200);
  assert.equal(lookupData.ok, true);
  assert.equal(lookupData.accountName, 'CHINEDUM OKAFOR');
});
