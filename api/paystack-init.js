const {
  getSiteOrigin,
  paystackRequest,
  readJsonBody,
  resolveCheckoutOrder,
  sendJson,
  toPaystackEmail,
} = require('../lib/passforge');
const { getRedisConfig, redisCommand } = require('../lib/redis');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED', message: 'Use POST.' });
  }

  const secretKey = process.env.PAYSTACK_SECRET_KEY;
  if (!secretKey) {
    return sendJson(res, 503, {
      error: 'PAYSTACK_NOT_CONFIGURED',
      message: 'Paystack API keys are not configured yet on Vercel. Set PAYSTACK_SECRET_KEY and PIN_SECRET_SALT in Vercel Environment Variables.',
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (_) {
    return sendJson(res, 400, { error: 'INVALID_JSON', message: 'Invalid JSON request body.' });
  }

  const { normalizeDeliverableEmail } = require('../lib/mailer');
  const rawEmail = typeof body.email === 'string' && body.email.trim()
    ? body.email.trim()
    : (typeof body.buyerContact === 'string' ? body.buyerContact.trim() : '');
  const buyerContact = normalizeDeliverableEmail(rawEmail);
  const paystackEmail = buyerContact;
  if (!paystackEmail) {
    return sendJson(res, 400, {
      error: 'INVALID_EMAIL',
      message: 'Enter a valid email address so we can automatically send your Activation PIN or Reseller Code.',
    });
  }

  const order = resolveCheckoutOrder({
    mode: body.mode,
    product: body.product,
    productKey: body.productKey,
    referralCode: body.referralCode,
    units: body.units,
  });

  if (!order.ok) {
    return sendJson(res, 400, { error: order.error, message: order.message });
  }

  let agentSubaccount = null;
  if (order.agentCode) {
    if (!getRedisConfig()) {
      return sendJson(res, 503, { error: 'REDIS_NOT_CONFIGURED', message: 'Upstash Redis is not configured.' });
    }
    const rawAgent = await redisCommand(['GET', `agent:code:${order.agentCode}`]);
    let parsedAgent = null;
    try {
      parsedAgent = typeof rawAgent === 'string' ? JSON.parse(rawAgent) : rawAgent;
    } catch (_) {}
    if (!parsedAgent || !parsedAgent.subaccountCode) {
      return sendJson(res, 400, {
        error: 'INVALID_AGENT_CODE',
        message: `Agent code ${order.agentCode} was not found. Register your bank account on the Single-PIN Agent tab first.`,
      });
    }
    agentSubaccount = parsedAgent;
  }

  const siteOrigin = getSiteOrigin(req);
  const appTitle = order.product === 'waec' ? 'Passforge WAEC/NECO' : 'PassForge UTME';

  try {
    const paystackPayload = {
      email: paystackEmail,
      amount: order.amountKobo,
      currency: 'NGN',
      callback_url: `${siteOrigin}/?paystack_callback=1&product=${encodeURIComponent(order.product)}`,
      ...(agentSubaccount
        ? {
            subaccount: agentSubaccount.subaccountCode,
            transaction_charge: Math.max(0, order.amountKobo - (order.agentCommission * 100)),
            bearer: 'account',
          }
        : {}),
      metadata: {
        mode: order.mode,
        product: order.product,
        units: order.units,
        productKey: order.productKey,
        referralCode: order.referralCode,
        referralReward: order.referralReward || 0,
        agentCode: order.agentCode || null,
        agentCommission: order.agentCommission || 0,
        buyerContact,
        custom_fields: [
          {
            display_name: 'App Product',
            variable_name: 'product',
            value: appTitle,
          },
          {
            display_name: 'Order Type',
            variable_name: 'order_type',
            value:
              order.mode === 'reseller'
                ? `${appTitle} Reseller ${order.units}-PIN Pack`
                : order.mode === 'ai_upgrade'
                  ? `Jarvis Thinking Boost (${order.durationDays || 30} Days)`
                  : `${appTitle} Single Student License`,
          },
          ...(order.productKey
            ? [{ display_name: 'App Product Key', variable_name: 'product_key', value: order.productKey }]
            : []),
          ...(order.referralCode
            ? [{ display_name: 'Referral Code', variable_name: 'referral_code', value: order.referralCode }]
            : []),
          ...(order.agentCode
            ? [{ display_name: 'Agent Split Code', variable_name: 'agent_code', value: order.agentCode }]
            : []),
          {
            display_name: 'Buyer Contact',
            variable_name: 'buyer_contact',
            value: buyerContact,
          },
        ],
      },
    };

    const result = await paystackRequest('/transaction/initialize', {
      method: 'POST',
      body: paystackPayload,
      secretKey,
    });

    return sendJson(res, 200, {
      ok: true,
      authorizationUrl: result.data.authorization_url,
      accessCode: result.data.access_code,
      reference: result.data.reference,
      amountNaira: order.amountNaira,
      units: order.units,
      mode: order.mode,
      productKey: order.productKey,
      referralCode: order.referralCode,
    });
  } catch (err) {
    return sendJson(res, 502, {
      error: 'PAYSTACK_INIT_FAILED',
      message: err.message || 'Unable to start Paystack checkout right now.',
    });
  }
};

