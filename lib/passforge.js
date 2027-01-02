const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_PRICING = {
  standardPrice: 3000,
  referredPrice: 2500,
  referralReward: 500,
  resellerPrice: 1500,
  waecStandardPrice: 3500,
  waecReferredPrice: 3000,
  waecReferralReward: 500,
  waecResellerPrice: 2000,
  beceStandardPrice: 2500,
  beceReferredPrice: 2000,
  beceReferralReward: 500,
  beceResellerPrice: 2000,
  kecbcStandardPrice: 2500,
  kecbcReferredPrice: 2000,
  kecbcReferralReward: 500,
  kecbcResellerPrice: 2000,
  aiUpgradePrice: 750,
  waecAiUpgradePrice: 1000,
  beceAiUpgradePrice: 1000,
  kecbcAiUpgradePrice: 1000,
  aiUpgradeDays: 30,
  minWithdrawalAmount: 500,
  websiteUrl: 'https://passforge-utme.vercel.app',
};

const RESELLER_PACK_SIZE = 10;
const RESELLER_PACK_SIZES = [5, 10, 25, 50];
const VOUCHER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function normalizeProduct(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'waec') return 'waec';
  if (val === 'bece') return 'bece';
  if (val === 'ke_cbc' || val === 'kecbc' || val === 'kpsea' || val === 'kjsea' || val === 'kpsea_kjsea') return 'ke_cbc';
  return 'utme';
}

function licenseRedisKey(productKey, product = 'utme') {
  const normalizedKey = normalizeProductKey(productKey);
  if (!normalizedKey) return null;
  const p = normalizeProduct(product);
  if (p === 'waec') return `license:waec:key:${normalizedKey}`;
  if (p === 'bece') return `license:bece:key:${normalizedKey}`;
  if (p === 'ke_cbc') return `license:ke_cbc:key:${normalizedKey}`;
  return `license:key:${normalizedKey}`;
}

function loadPricingConfig() {
  try {
    const configPath = path.join(process.cwd(), 'pricing-config.json');
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_PRICING,
      ...parsed,
    };
  } catch (_) {
    return { ...DEFAULT_PRICING };
  }
}

/**
 * Normalizes a 9-character product key (`XXX-XXX-XXX`). Returns null if invalid.
 */
function normalizeProductKey(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z0-9]{9}$/.test(cleaned)) return null;
  return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 6)}-${cleaned.slice(6, 9)}`;
}

const REFERRAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Matches AntiPiracyService.getUniqueReferralCode() in Dart:
 * UTME: SHA-256('REFERRAL_' + productKey) -> JAMB-XXXXXX
 * WAEC: SHA-256('WAEC_REFERRAL_' + productKey) -> WAEC-XXXXXX
 * BECE: SHA-256('BECE_REFERRAL_' + productKey) -> BECE-XXXXXX
 * KE_CBC: SHA-256('KECBC_REFERRAL_' + productKey) -> KECBC-XXXXXX
 */
function deriveReferralCodeForProductKey(productKey, product = 'utme') {
  const normalizedKey = normalizeProductKey(productKey);
  if (!normalizedKey) return null;
  const p = normalizeProduct(product);
  const seed = p === 'waec'
    ? `WAEC_REFERRAL_${normalizedKey}`
    : p === 'bece'
      ? `BECE_REFERRAL_${normalizedKey}`
      : p === 'ke_cbc'
        ? `KECBC_REFERRAL_${normalizedKey}`
        : `REFERRAL_${normalizedKey}`;
  const prefix = p === 'waec' ? 'WAEC' : p === 'bece' ? 'BECE' : p === 'ke_cbc' ? 'KECBC' : 'JAMB';
  const digest = crypto
    .createHash('sha256')
    .update(seed, 'utf8')
    .digest();
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += REFERRAL_ALPHABET[digest[i] % REFERRAL_ALPHABET.length];
  }
  return `${prefix}-${suffix}`;
}

const AGENT_COMMISSION_NAIRA = 1000;

/**
 * Normalizes an agent split code (`AG-XXXXXX`). Returns null if blank or invalid.
 */
function normalizeAgentCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase();
  if (!/^AG-[A-Z0-9]{6}$/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Normalizes a referral code (`JAMB-XXXXXX` or `WAEC-XXXXXX`). Returns null if blank or invalid.
 */
function normalizeReferralCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase();
  if (!/^(JAMB|WAEC|BECE|KECBC)-[A-Z0-9]{6}$/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Converts a student email or Nigerian phone/WhatsApp number into a Paystack-valid email.
 */
function toPaystackEmail(rawContact) {
  if (typeof rawContact !== 'string') return null;
  const trimmed = rawContact.trim();
  if (!trimmed) return null;

  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  let digits = trimmed.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = `234${digits.slice(1)}`;
  }
  if (/^\d{10,15}$/.test(digits)) {
    return `wa.${digits}@passforge.ng`;
  }
  return null;
}

/**
 * Computes expected checkout mode, pricing (in Naira and kobo), and validated metadata.
 */
function resolveCheckoutOrder({ mode, product, productKey, referralCode, units }) {
  const pricing = loadPricingConfig();
  const normalizedProduct = normalizeProduct(product);
  const isWaec = normalizedProduct === 'waec';
  const normalizedMode =
    mode === 'reseller' ? 'reseller' : mode === 'ai_upgrade' ? 'ai_upgrade' : 'single';
  const normalizedAgent = normalizeAgentCode(referralCode);
  const normalizedRef = normalizedAgent ? null : normalizeReferralCode(referralCode);

  if (normalizedMode === 'ai_upgrade') {
    const normalizedKey = normalizeProductKey(productKey);
    if (!normalizedKey) {
      return {
        ok: false,
        error: 'INVALID_PRODUCT_KEY',
        message: 'Enter your 9-character App Product Key from PassForge to upgrade Jarvis AI (e.g. K8M-4P2-9X7).',
      };
    }
    const normalizedProduct = normalizeProduct(product);
    const amountNaira = Number(
      normalizedProduct === 'waec'
        ? pricing.waecAiUpgradePrice || DEFAULT_PRICING.waecAiUpgradePrice
        : normalizedProduct === 'bece'
          ? pricing.beceAiUpgradePrice || DEFAULT_PRICING.beceAiUpgradePrice
          : normalizedProduct === 'ke_cbc'
            ? pricing.kecbcAiUpgradePrice || DEFAULT_PRICING.kecbcAiUpgradePrice
            : pricing.aiUpgradePrice || DEFAULT_PRICING.aiUpgradePrice
    );
    const durationDays = Number(pricing.aiUpgradeDays) || DEFAULT_PRICING.aiUpgradeDays;
    return {
      ok: true,
      mode: 'ai_upgrade',
      product: normalizedProduct,
      units: 1,
      durationDays,
      amountNaira,
      amountKobo: Math.round(amountNaira * 100),
      productKey: normalizedKey,
      referralCode: null,
      referralReward: 0,
    };
  }

  if (normalizedMode === 'reseller') {
    const requestedUnits =
      units === undefined || units === null || units === ''
        ? RESELLER_PACK_SIZE
        : Number(units);
    if (!Number.isInteger(requestedUnits) || !RESELLER_PACK_SIZES.includes(requestedUnits)) {
      return {
        ok: false,
        error: 'INVALID_RESELLER_UNITS',
        message: 'Choose a valid reseller pack size (5, 10, 25, or 50 PINs).',
      };
    }
    const unitPrice = normalizedProduct === 'waec'
      ? (Number(pricing.waecResellerPrice) || DEFAULT_PRICING.waecResellerPrice)
      : normalizedProduct === 'bece'
        ? (Number(pricing.beceResellerPrice) || DEFAULT_PRICING.beceResellerPrice)
        : normalizedProduct === 'ke_cbc'
          ? (Number(pricing.kecbcResellerPrice) || DEFAULT_PRICING.kecbcResellerPrice)
          : (Number(pricing.resellerPrice) || DEFAULT_PRICING.resellerPrice);
    const amountNaira = unitPrice * requestedUnits;
    return {
      ok: true,
      mode: 'reseller',
      product: normalizedProduct,
      units: requestedUnits,
      unitPrice,
      amountNaira,
      amountKobo: Math.round(amountNaira * 100),
      productKey: null,
      referralCode: null,
    };
  }

  const normalizedKey = normalizeProductKey(productKey);
  if (!normalizedKey) {
    return {
      ok: false,
      error: 'INVALID_PRODUCT_KEY',
      message: 'Enter a valid 9-character App Product Key from Activation Hub (e.g. K8M-4P2-9X7).',
    };
  }

  const ownReferralCode = deriveReferralCodeForProductKey(normalizedKey, normalizedProduct);
  if (normalizedRef && ownReferralCode && normalizedRef === ownReferralCode) {
    return {
      ok: false,
      error: 'SELF_REFERRAL_NOT_ALLOWED',
      message: "You cannot use your own referral code. Enter a friend's referral code or leave it blank.",
    };
  }

  const hasReferral = Boolean(normalizedRef);
  const hasAgent = Boolean(normalizedAgent);
  const standardPrice = normalizedProduct === 'waec'
    ? (Number(pricing.waecStandardPrice) || DEFAULT_PRICING.waecStandardPrice)
    : normalizedProduct === 'bece'
      ? (Number(pricing.beceStandardPrice) || DEFAULT_PRICING.beceStandardPrice)
      : normalizedProduct === 'ke_cbc'
        ? (Number(pricing.kecbcStandardPrice) || DEFAULT_PRICING.kecbcStandardPrice)
        : (Number(pricing.standardPrice) || DEFAULT_PRICING.standardPrice);
  const referredPrice = normalizedProduct === 'waec'
    ? (Number(pricing.waecReferredPrice) || DEFAULT_PRICING.waecReferredPrice)
    : normalizedProduct === 'bece'
      ? (Number(pricing.beceReferredPrice) || DEFAULT_PRICING.beceReferredPrice)
      : normalizedProduct === 'ke_cbc'
        ? (Number(pricing.kecbcReferredPrice) || DEFAULT_PRICING.kecbcReferredPrice)
        : (Number(pricing.referredPrice) || DEFAULT_PRICING.referredPrice);
  const rewardAmount = normalizedProduct === 'waec'
    ? (Number(pricing.waecReferralReward) || DEFAULT_PRICING.waecReferralReward)
    : normalizedProduct === 'bece'
      ? (Number(pricing.beceReferralReward) || DEFAULT_PRICING.beceReferralReward)
      : normalizedProduct === 'ke_cbc'
        ? (Number(pricing.kecbcReferralReward) || DEFAULT_PRICING.kecbcReferralReward)
        : (Number(pricing.referralReward) || DEFAULT_PRICING.referralReward);

  const amountNaira = (hasReferral || hasAgent) ? referredPrice : standardPrice;

  return {
    ok: true,
    mode: 'single',
    product: normalizedProduct,
    units: 1,
    amountNaira,
    amountKobo: Math.round(amountNaira * 100),
    productKey: normalizedKey,
    referralCode: normalizedRef,
    referralReward: hasReferral ? rewardAmount : 0,
    agentCode: normalizedAgent,
    agentCommission: hasAgent ? AGENT_COMMISSION_NAIRA : 0,
  };
}

/**
 * Matches AntiPiracyService.generateExpectedPinForDeviceKey in Flutter:
 * UTME: SHA-256(deviceKey + PIN_SECRET_SALT)
 * WAEC: SHA-256('WAEC_PIN_V2|' + deviceKey + '|' + PIN_SECRET_SALT)
 * BECE: SHA-256('BECE_PIN_V2|' + deviceKey + '|' + PIN_SECRET_SALT)
 * KE_CBC: SHA-256('KECBC_PIN_V2|' + deviceKey + '|' + PIN_SECRET_SALT)
 */
function generateActivationPin(productKey, secretSalt, product = 'utme') {
  const normalizedKey = normalizeProductKey(productKey);
  if (!normalizedKey) {
    throw new Error('Cannot generate PIN without a valid Product Key.');
  }
  if (!secretSalt) {
    throw new Error('PIN_SECRET_SALT is not configured.');
  }
  const p = normalizeProduct(product);
  const canonical = p === 'waec'
    ? `WAEC_PIN_V2|${normalizedKey}|${secretSalt}`
    : p === 'bece'
      ? `BECE_PIN_V2|${normalizedKey}|${secretSalt}`
      : p === 'ke_cbc'
        ? `KECBC_PIN_V2|${normalizedKey}|${secretSalt}`
        : `${normalizedKey}${secretSalt}`;
  return crypto
    .createHash('sha256')
    .update(canonical, 'utf8')
    .digest('hex')
    .toUpperCase()
    .slice(0, 10);
}

function formatDisplayPin(pin) {
  if (!pin || pin.length !== 10) return pin || '';
  return `${pin.slice(0, 4)}-${pin.slice(4, 8)}-${pin.slice(8, 10)}`;
}

function generateResellerOrderCode(reference, secretSalt) {
  const digest = crypto
    .createHmac('sha256', secretSalt || 'passforge-reseller')
    .update(String(reference || ''))
    .digest('hex')
    .toUpperCase()
    .slice(0, 12);
  return `RES-${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}`;
}

/**
 * Normalizes a 12-char Reseller Order Code (`RES-XXXX-XXXX-XXXX`). Returns null if invalid.
 */
function normalizeResellerOrderCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^RES[A-Z0-9]{12}$/.test(cleaned)) return null;
  const body = cleaned.slice(3);
  return `RES-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

/**
 * Generates a cryptographically random, unambiguous 8-char scratch voucher (`PF-XXXX-XXXX`).
 */
function generateVoucherCode() {
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i += 1) {
    code += VOUCHER_ALPHABET[bytes[i] % VOUCHER_ALPHABET.length];
  }
  return `PF-${code.slice(0, 4)}-${code.slice(4, 8)}`;
}

/**
 * Normalizes a Scratch PIN (`PF-XXXX-XXXX`). Returns null if invalid.
 */
function normalizeVoucherCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^PF[A-Z0-9]{8}$/.test(cleaned)) return null;
  const body = cleaned.slice(2);
  return `PF-${body.slice(0, 4)}-${body.slice(4, 8)}`;
}

function generateBoostVoucherCode() {
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i += 1) {
    code += VOUCHER_ALPHABET[bytes[i] % VOUCHER_ALPHABET.length];
  }
  return `PFB-${code.slice(0, 4)}-${code.slice(4, 8)}`;
}

function normalizeBoostVoucherCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^PFB[A-Z0-9]{8}$/.test(cleaned)) return null;
  const body = cleaned.slice(3);
  return `PFB-${body.slice(0, 4)}-${body.slice(4, 8)}`;
}

/**
 * Computes an HMAC-SHA256 signature binding an offline 72h trial window to [deviceId].
 * Must match AntiPiracyService.signTrialPayload in Flutter.
 */
function signTrialToken({ deviceId, trialStartedAtMs, trialExpiresAtMs, secretSalt }) {
  if (!secretSalt) {
    throw new Error('PIN_SECRET_SALT is not configured.');
  }
  const canonical = `PF_TRIAL_V1|${String(deviceId).toLowerCase()}|${trialStartedAtMs}|${trialExpiresAtMs}`;
  return crypto
    .createHmac('sha256', secretSalt)
    .update(canonical, 'utf8')
    .digest('hex');
}

function utcDateKey(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseMetadata(rawMetadata) {
  if (!rawMetadata) return {};
  if (typeof rawMetadata === 'object') return rawMetadata;
  if (typeof rawMetadata === 'string') {
    try {
      return JSON.parse(rawMetadata);
    } catch (_) {
      return {};
    }
  }
  return {};
}

function getSiteOrigin(req) {
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'passforge-utme.vercel.app';
  return `${proto}://${host}`;
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const raw = await readRawBody(req);
  if (!raw.length) return {};
  return JSON.parse(raw.toString('utf8'));
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    if (Buffer.isBuffer(req.rawBody)) return resolve(req.rawBody);
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function verifyPaystackSignature(rawBody, signatureHeader, secretKey) {
  if (!secretKey || typeof signatureHeader !== 'string' || !signatureHeader) {
    return false;
  }
  const expected = crypto.createHmac('sha512', secretKey).update(rawBody).digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(signatureHeader.trim().toLowerCase(), 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

async function paystackRequest(endpoint, { method = 'GET', body, secretKey }) {
  const response = await fetch(`https://api.paystack.co${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.status === false) {
    const message = payload.message || `Paystack API request failed (${response.status})`;
    const err = new Error(message);
    err.statusCode = response.status;
    err.payload = payload;
    throw err;
  }
  return payload;
}

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function signWalletRequest({ referralCode, productKey, ts, secretSalt }) {
  return crypto
    .createHmac('sha256', secretSalt)
    .update(`PF_WALLET_V1|${String(referralCode).toUpperCase()}|${String(productKey).toUpperCase()}|${ts}`, 'utf8')
    .digest('hex');
}

module.exports = {
  AGENT_COMMISSION_NAIRA,
  RESELLER_PACK_SIZE,
  RESELLER_PACK_SIZES,
  deriveReferralCodeForProductKey,
  formatDisplayPin,
  generateActivationPin,
  generateBoostVoucherCode,
  generateResellerOrderCode,
  generateVoucherCode,
  getSiteOrigin,
  loadPricingConfig,
  licenseRedisKey,
  normalizeAgentCode,
  normalizeBoostVoucherCode,
  normalizeProduct,
  normalizeProductKey,
  normalizeReferralCode,
  normalizeResellerOrderCode,
  normalizeVoucherCode,
  parseMetadata,
  paystackRequest,
  readJsonBody,
  readRawBody,
  resolveCheckoutOrder,
  sendJson,
  signTrialToken,
  signWalletRequest,
  toPaystackEmail,
  utcDateKey,
  verifyPaystackSignature,
};

