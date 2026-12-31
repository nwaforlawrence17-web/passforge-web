const {
  deriveReferralCodeForProductKey,
  licenseRedisKey,
  loadPricingConfig,
  normalizeProduct,
  normalizeProductKey,
  normalizeReferralCode,
  utcDateKey,
} = require('./passforge');
const { getRedisConfig, redisCommand: defaultRedisCommand, redisPipeline: defaultRedisPipeline } = require('./redis');

function createFulfillmentRecorder({
  redisCommand = defaultRedisCommand,
  redisPipeline = defaultRedisPipeline,
  hasRedisConfig = () => Boolean(getRedisConfig()),
  nowFn = () => Date.now(),
} = {}) {
  async function recordConfirmedSinglePurchase({
    product = 'utme',
    productKey,
    activationPin,
    reference,
    paidAt,
    referralCode,
    referralReward = 500,
    amountNaira,
  }) {
    if (!hasRedisConfig()) return { recorded: false, referralCredited: false };

    const normalizedProduct = normalizeProduct(product);
    const normalizedKey = normalizeProductKey(productKey);
    if (!normalizedKey || !activationPin || !reference) {
      return { recorded: false, referralCredited: false };
    }

    const paidAtIso = paidAt || new Date(nowFn()).toISOString();
    const licenseKey = licenseRedisKey(normalizedKey, normalizedProduct);
    const licensePayload = JSON.stringify({
      product: normalizedProduct,
      productKey: normalizedKey,
      activationPin,
      reference,
      paidAt: paidAtIso,
    });
    await redisCommand(['SET', licenseKey, licensePayload]);

    const refMarker = `stats:paid:ref:${reference}`;
    const marked = await redisCommand(['SET', refMarker, '1', 'EX', 7776000, 'NX']);
    if (marked !== 'OK') {
      return { recorded: true, referralCredited: false };
    }

    const pricing = loadPricingConfig();
    const normalizedRef = normalizeReferralCode(referralCode);
    const ownCode = deriveReferralCodeForProductKey(normalizedKey, normalizedProduct);
    const hasValidRef = Boolean(normalizedRef && normalizedRef !== ownCode);
    const stdPrice = normalizedProduct === 'waec'
      ? (pricing.waecStandardPrice || 3500)
      : normalizedProduct === 'bece'
        ? (pricing.beceStandardPrice || 2500)
        : normalizedProduct === 'ke_cbc'
          ? (pricing.kecbcStandardPrice || 2500)
          : pricing.standardPrice;
    const refPrice = normalizedProduct === 'waec'
      ? (pricing.waecReferredPrice || 3000)
      : normalizedProduct === 'bece'
        ? (pricing.beceReferredPrice || 2000)
        : normalizedProduct === 'ke_cbc'
          ? (pricing.kecbcReferredPrice || 2000)
          : pricing.referredPrice;
    const fallbackAmount = hasValidRef ? refPrice : stdPrice;
    const revenueNaira =
      Number(amountNaira) > 0 ? Math.round(Number(amountNaira)) : Math.round(Number(fallbackAmount) || 0);

    const day = utcDateKey(nowFn());
    await redisPipeline([
      ['INCR', 'stats:activations:total'],
      ['INCR', `stats:activations:${day}`],
      ['INCR', `stats:activations:${normalizedProduct}:total`],
      ['INCR', `stats:activations:${normalizedProduct}:${day}`],
      ...(revenueNaira > 0
        ? [
          ['INCRBY', 'stats:revenue:single:naira', revenueNaira],
          ['INCRBY', `stats:revenue:single:${day}`, revenueNaira],
          ['INCRBY', `stats:revenue:single:${normalizedProduct}:naira`, revenueNaira],
          ['INCRBY', `stats:revenue:single:${normalizedProduct}:${day}`, revenueNaira],
        ]
        : []),
    ]);

    let referralCredited = false;
    const rewardAmount = Number(referralReward) > 0 ? Math.round(Number(referralReward)) : 0;

    if (normalizedRef && normalizedRef !== ownCode && rewardAmount > 0) {
      // Allow at most one referral bonus per activated buyer Product Key.
      const buyerClaimed = await redisCommand([
        'SET',
        `referral:buyer:${normalizedKey}`,
        normalizedRef,
        'NX',
      ]);

      if (buyerClaimed === 'OK') {
        const balanceKey = `referral:balance:${normalizedRef}`;
        const countKey = `referral:count:${normalizedRef}`;
        const txKey = `referral:txs:${normalizedRef}`;

        const newBalance = Number(await redisCommand(['INCRBY', balanceKey, rewardAmount]));
        const maskedBuyer = `${normalizedKey.slice(0, 3)}-***-${normalizedKey.slice(7)}`;
        const txEntry = JSON.stringify({
          id: `ref_${reference}`,
          title: 'Referral Bonus Earned',
          subtitle: `Friend activated (${maskedBuyer})`,
          amount: rewardAmount,
          closingBalance: Number.isFinite(newBalance) ? newBalance : rewardAmount,
          timestamp: new Date(nowFn()).toISOString(),
          isSuccessful: true,
          status: 'CONFIRMED',
        });

        await redisPipeline([
          ['INCR', countKey],
          ['INCR', 'stats:activations:referred:total'],
          ['INCRBY', 'stats:referrals:credited:naira', rewardAmount],
          ['INCR', `stats:activations:${normalizedProduct}:referred:total`],
          ['INCRBY', `stats:referrals:credited:${normalizedProduct}:naira`, rewardAmount],
          ['LPUSH', txKey, txEntry],
          ['LTRIM', txKey, 0, 49],
        ]);
        referralCredited = true;
      }
    }

    return { recorded: true, referralCredited };
  }

  async function recordConfirmedAiUpgrade({
    product = 'utme',
    productKey,
    reference,
    paidAt,
    amountNaira,
    durationDays = 30,
    buyerContact = '',
  }) {
    if (!hasRedisConfig()) return { recorded: false, expiresAtMs: null };

    const normalizedProduct = normalizeProduct(product);
    const normalizedKey = normalizeProductKey(productKey);
    if (!normalizedKey || !reference) {
      return { recorded: false, expiresAtMs: null };
    }

    const upgradeKey = `jarvis:upgrade:${normalizedKey}`;
    const existingRaw = await redisCommand(['GET', upgradeKey]);
    let existing = null;
    if (typeof existingRaw === 'string' && existingRaw.length > 0) {
      try {
        existing = JSON.parse(existingRaw);
      } catch (_) {
        existing = null;
      }
    }

    // Idempotent per Paystack reference: return already-recorded expiry without double-extending.
    const refMarker = `stats:upgrades:paid:${reference}`;
    const marked = await redisCommand(['SET', refMarker, '1', 'EX', 7776000, 'NX']);
    if (marked !== 'OK') {
      const existingExp = Number(existing?.expiresAtMs);
      return {
        recorded: true,
        alreadyProcessed: true,
        expiresAtMs: Number.isFinite(existingExp) ? existingExp : null,
      };
    }

    const pricing = loadPricingConfig();
    const nowMs = nowFn();
    const days = Number(durationDays) > 0 ? Number(durationDays) : Number(pricing.aiUpgradeDays || 30);
    const prevExpiry = Number(existing?.expiresAtMs);
    const anchorMs = Number.isFinite(prevExpiry) && prevExpiry > nowMs ? prevExpiry : nowMs;
    const expiresAtMs = anchorMs + days * 24 * 60 * 60 * 1000;
    const fallbackUpgradePrice =
      normalizedProduct === 'waec'
        ? Number(pricing.waecAiUpgradePrice || 1000)
        : normalizedProduct === 'bece'
          ? Number(pricing.beceAiUpgradePrice || 1000)
          : normalizedProduct === 'ke_cbc'
            ? Number(pricing.kecbcAiUpgradePrice || 1000)
            : Number(pricing.aiUpgradePrice || 750);
    const revenueNaira =
      Number(amountNaira) > 0 ? Math.round(Number(amountNaira)) : Math.round(fallbackUpgradePrice || 750);
    const paidAtIso = paidAt || new Date(nowMs).toISOString();

    const payload = JSON.stringify({
      planId: 'boost',
      product: normalizedProduct,
      productKey: normalizedKey,
      turnsLimit: 30,
      voiceLimit: 12,
      imageLimit: 10,
      maxHistory: 20,
      thinkingAllowed: true,
      textReasoning: 'medium',
      textMaxTokens: 2500,
      imageReasoning: 'high',
      imageMaxTokens: 4096,
      amountNaira: revenueNaira,
      reference,
      buyerContact: buyerContact || null,
      paidAt: paidAtIso,
      activatedAtMs: nowMs,
      expiresAtMs,
    });

    const day = utcDateKey(nowMs);
    await redisPipeline([
      ['SET', upgradeKey, payload],
      ['INCR', 'stats:upgrades:total'],
      ['INCR', `stats:upgrades:${day}`],
      ['INCR', `stats:upgrades:${normalizedProduct}:total`],
      ['INCR', `stats:upgrades:${normalizedProduct}:${day}`],
      ...(revenueNaira > 0
        ? [
          ['INCRBY', 'stats:revenue:upgrades:naira', revenueNaira],
          ['INCRBY', `stats:revenue:upgrades:${day}`, revenueNaira],
          ['INCRBY', `stats:revenue:upgrades:${normalizedProduct}:naira`, revenueNaira],
          ['INCRBY', `stats:revenue:upgrades:${normalizedProduct}:${day}`, revenueNaira],
        ]
        : []),
    ]);

    return {
      recorded: true,
      alreadyProcessed: false,
      expiresAtMs,
      durationDays: days,
    };
  }

  recordConfirmedSinglePurchase.recordConfirmedSinglePurchase = recordConfirmedSinglePurchase;
  recordConfirmedSinglePurchase.recordConfirmedAiUpgrade = recordConfirmedAiUpgrade;
  return recordConfirmedSinglePurchase;
}

const recordConfirmedSinglePurchase = createFulfillmentRecorder();
const recordConfirmedAiUpgrade = recordConfirmedSinglePurchase.recordConfirmedAiUpgrade;

module.exports = {
  createFulfillmentRecorder,
  recordConfirmedSinglePurchase,
  recordConfirmedAiUpgrade,
};

