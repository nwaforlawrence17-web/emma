import crypto from 'node:crypto';
import { getRedisConfig, redisCommand as defaultRedisCommand } from './redis.js';

export const DEFAULT_LIMITS = Object.freeze({
  trialTurns: 5,
  trialVoice: 3,
  trialImages: 4,
  paidTurns: 20,
  paidVoice: 7,
  paidImages: 4,
  boostTurns: 30,
  boostVoice: 12,
  boostImages: 10,
  previewAudio: 8,
  grantChunks: 8,
});

export const BOOST_POLICY = Object.freeze({
  planId: 'boost',
  turnsLimit: DEFAULT_LIMITS.boostTurns,
  voiceLimit: DEFAULT_LIMITS.boostVoice,
  imageLimit: DEFAULT_LIMITS.boostImages,
  maxHistory: 20,
  thinkingAllowed: true,
  textReasoningEffort: 'medium',
  textMaxTokens: 2500,
  imageReasoningEffort: 'high',
  imageMaxTokens: 4096,
});

export const STANDARD_HISTORY_LIMIT = 10;
const WEBSITE_AI_UPGRADE_URL = 'https://passforge-utme.vercel.app/?open_checkout=ai_upgrade';

const CLOCK_SKEW_TOLERANCE_MS = 48 * 60 * 60 * 1000;
const USAGE_SIG_TOLERANCE_MS = 5 * 60 * 1000;
const GRANT_TTL_MS = 3 * 60 * 1000;
const DAY_KEY_TTL_SECONDS = 48 * 60 * 60;
const GLOBAL_STATS_DAY_TTL_SECONDS = 14 * 24 * 60 * 60;
const GRANT_KEY_TTL_SECONDS = 240;
const PREVIEW_MAX_CHARS = 220;
const WEBSITE_UNLOCK_URL = 'https://passforge-utme.vercel.app/?open_checkout=single';

export const JARVIS_CORS_HEADERS =
  'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization, X-Jarvis-Device, X-Jarvis-Ts, X-Jarvis-Tier, X-Jarvis-Product-Key, X-Jarvis-Pin, X-Jarvis-Paid-Proof, X-Jarvis-Sig, X-Jarvis-Grant, X-Jarvis-Kind';

export function setCorsHeaders(res, methods = 'GET,OPTIONS,POST') {
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', JARVIS_CORS_HEADERS);
}

/**
 * Returns YYYY-MM-DD in West Africa Time (UTC+1) so daily limits reset cleanly
 * at midnight Nigerian local time.
 */
export function watDateKey(nowMs = Date.now()) {
  return new Date(nowMs + 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function normalizeProductKey(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z0-9]{9}$/.test(cleaned)) return '';
  return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 6)}-${cleaned.slice(6, 9)}`;
}

export function timingSafeHexEqual(expectedHex, actualHex) {
  if (typeof expectedHex !== 'string' || typeof actualHex !== 'string') return false;
  const a = expectedHex.trim().toLowerCase();
  const b = actualHex.trim().toLowerCase();
  if (!a || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function expectedPinForProductKey(productKey, secretSalt) {
  return crypto
    .createHash('sha256')
    .update(`${productKey}${secretSalt}`, 'utf8')
    .digest('hex')
    .toUpperCase()
    .slice(0, 10);
}

export function expectedWaecPinForProductKey(productKey, secretSalt) {
  return crypto
    .createHash('sha256')
    .update(`WAEC_PIN_V2|${productKey}|${secretSalt}`, 'utf8')
    .digest('hex')
    .toUpperCase()
    .slice(0, 10);
}

export function signPaidProof({ deviceId, productKey, secretSalt }) {
  return crypto
    .createHmac('sha256', secretSalt)
    .update(`PF_JARVIS_PAID_V1|${deviceId.toLowerCase()}|${productKey}`, 'utf8')
    .digest('hex');
}

export function signRequest({ deviceId, tier, productKey, ts, secretSalt }) {
  const keyPart = productKey || '-';
  return crypto
    .createHmac('sha256', secretSalt)
    .update(`PF_JARVIS_REQ_V1|${deviceId.toLowerCase()}|${tier}|${keyPart}|${ts}`, 'utf8')
    .digest('hex');
}

export function signAdminUsageRequest({ ts, secretSalt }) {
  return crypto
    .createHmac('sha256', secretSalt)
    .update(`PF_AI_USAGE_V1|${String(ts)}`, 'utf8')
    .digest('hex');
}

export function verifyAdminUsageRequest({ ts, sig, secretSalt, nowMs = Date.now() }) {
  const parsedTs = Number(ts);
  if (!secretSalt || !Number.isFinite(parsedTs)) return false;
  if (Math.abs(nowMs - parsedTs) > USAGE_SIG_TOLERANCE_MS) return false;
  const expected = signAdminUsageRequest({ ts: String(ts), secretSalt });
  return timingSafeHexEqual(expected, String(sig || '').toLowerCase());
}

export function mintTtsGrant({ deviceId, secretSalt, nowMs = Date.now() }) {
  const grantId = crypto.randomBytes(8).toString('hex');
  const expMs = nowMs + GRANT_TTL_MS;
  const sig = crypto
    .createHmac('sha256', secretSalt)
    .update(`PF_TTS_GRANT_V1|${deviceId.toLowerCase()}|${grantId}|${expMs}`, 'utf8')
    .digest('hex');
  return `${grantId}.${expMs}.${sig}`;
}

export function verifyTtsGrantToken({ grantToken, deviceId, secretSalt, nowMs = Date.now() }) {
  if (typeof grantToken !== 'string' || !grantToken.trim()) return null;
  const parts = grantToken.trim().split('.');
  if (parts.length !== 3) return null;
  const [grantId, expRaw, sig] = parts;
  if (!/^[a-f0-9]{16}$/.test(grantId)) return null;
  const expMs = Number(expRaw);
  if (!Number.isFinite(expMs) || expMs <= nowMs) return null;

  const expected = crypto
    .createHmac('sha256', secretSalt)
    .update(`PF_TTS_GRANT_V1|${deviceId.toLowerCase()}|${grantId}|${expMs}`, 'utf8')
    .digest('hex');
  if (!timingSafeHexEqual(expected, sig)) return null;
  return { grantId, expMs };
}

function readEnvInt(env, name, fallback) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveLimits(env = process.env) {
  return {
    trialTurns: readEnvInt(env, 'TRIAL_DAILY_TURNS', DEFAULT_LIMITS.trialTurns),
    trialVoice: readEnvInt(env, 'TRIAL_DAILY_VOICE', DEFAULT_LIMITS.trialVoice),
    trialImages: readEnvInt(env, 'TRIAL_DAILY_IMAGES', DEFAULT_LIMITS.trialImages),
    paidTurns: readEnvInt(env, 'PAID_DAILY_TURNS', DEFAULT_LIMITS.paidTurns),
    paidVoice: readEnvInt(env, 'PAID_DAILY_VOICE', DEFAULT_LIMITS.paidVoice),
    paidImages: readEnvInt(env, 'PAID_DAILY_IMAGES', DEFAULT_LIMITS.paidImages),
    previewAudio: readEnvInt(env, 'PREVIEW_DAILY_AUDIO', DEFAULT_LIMITS.previewAudio),
    grantChunks: readEnvInt(env, 'TTS_GRANT_MAX_CHUNKS', DEFAULT_LIMITS.grantChunks),
  };
}

function pickField(req, headerName, bodyName, queryName = bodyName) {
  const headers = req.headers || {};
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const query = req.query && typeof req.query === 'object' ? req.query : {};
  const hVal = headers[headerName.toLowerCase()];
  if (hVal !== undefined && hVal !== null && String(hVal).trim() !== '') {
    return String(hVal).trim();
  }
  if (body[bodyName] !== undefined && body[bodyName] !== null && String(body[bodyName]).trim() !== '') {
    return String(body[bodyName]).trim();
  }
  if (query[queryName] !== undefined && query[queryName] !== null && String(query[queryName]).trim() !== '') {
    return String(query[queryName]).trim();
  }
  return '';
}

export function extractAuthEnvelope(req) {
  const rawTier = pickField(req, 'x-jarvis-tier', 'tier').toLowerCase();
  const tier = rawTier === 'paid' ? 'paid' : 'trial';
  return {
    deviceId: pickField(req, 'x-jarvis-device', 'deviceId').toLowerCase(),
    tsRaw: pickField(req, 'x-jarvis-ts', 'ts'),
    tier,
    productKey: normalizeProductKey(pickField(req, 'x-jarvis-product-key', 'productKey')),
    activationPin: pickField(req, 'x-jarvis-pin', 'activationPin')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, ''),
    paidProof: pickField(req, 'x-jarvis-paid-proof', 'paidProof').toLowerCase(),
    sig: pickField(req, 'x-jarvis-sig', 'sig').toLowerCase(),
    ttsGrant: pickField(req, 'x-jarvis-grant', 'ttsGrant'),
    kind: pickField(req, 'x-jarvis-kind', 'kind').toLowerCase(),
  };
}

export function createJarvisGuard({
  redisCommand = defaultRedisCommand,
  hasRedisConfig = () => Boolean(getRedisConfig()),
  env = process.env,
  nowFn = () => Date.now(),
} = {}) {
  async function incrementCappedCounter(key, limit, ttlSeconds) {
    const newCount = Number(await redisCommand(['INCR', key]));
    if (newCount === 1) {
      await redisCommand(['EXPIRE', key, ttlSeconds]);
    }
    if (newCount > limit) {
      await redisCommand(['DECR', key]).catch(() => {});
      return { allowed: false, used: limit, limit, remaining: 0 };
    }
    return {
      allowed: true,
      used: newCount,
      limit,
      remaining: Math.max(0, limit - newCount),
      key,
    };
  }

  async function readQuotaBucket(key, limit) {
    const raw = await redisCommand(['GET', key]);
    const parsed = Number.parseInt(String(raw ?? '0'), 10);
    const used = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, limit) : 0;
    const remaining = Math.max(0, limit - used);
    return {
      used,
      limit,
      remaining,
      exhausted: remaining <= 0,
    };
  }

  async function adjustGlobalAiStat(metric, watDay, delta = 1) {
    const totalKey = `stats:ai:${metric}:total`;
    const dayKey = `stats:ai:${metric}:${watDay}`;
    try {
      if (delta > 0) {
        await redisCommand(['INCRBY', totalKey, delta]);
        const dayVal = Number(await redisCommand(['INCRBY', dayKey, delta]));
        if (dayVal === delta) {
          await redisCommand(['EXPIRE', dayKey, GLOBAL_STATS_DAY_TTL_SECONDS]);
        }
      } else if (delta < 0) {
        const abs = Math.abs(delta);
        await redisCommand(['DECRBY', totalKey, abs]);
        await redisCommand(['DECRBY', dayKey, abs]);
      }
    } catch (_) {
      // Never block student requests if aggregate telemetry fails.
    }
  }

  async function authorize({ req, quotaType, textLength = 0, hasImage = false }) {
    const secretSalt = (env.PIN_SECRET_SALT || '').trim();
    if (!secretSalt) {
      return {
        ok: false,
        status: 503,
        body: {
          error: 'AUTH_NOT_CONFIGURED',
          message: 'PIN_SECRET_SALT is not configured on this server.',
        },
      };
    }

    if (!hasRedisConfig()) {
      return {
        ok: false,
        status: 503,
        body: {
          error: 'REDIS_NOT_CONFIGURED',
          message: 'Upstash Redis environment variables are not configured on this server.',
        },
      };
    }

    const auth = extractAuthEnvelope(req);
    if (!/^[a-f0-9]{32,128}$/.test(auth.deviceId)) {
      return {
        ok: false,
        status: 401,
        body: {
          error: 'UNAUTHORIZED_CLIENT',
          message: 'Please update your PassForge app to the latest version to use Jarvis.',
        },
      };
    }

    const nowMs = nowFn();
    const ts = Number(auth.tsRaw);
    if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > CLOCK_SKEW_TOLERANCE_MS) {
      return {
        ok: false,
        status: 401,
        body: {
          error: 'STALE_TIMESTAMP',
          message: 'Device clock is out of sync or request expired. Check your phone date and try again.',
        },
      };
    }

    const expectedSig = signRequest({
      deviceId: auth.deviceId,
      tier: auth.tier,
      productKey: auth.productKey,
      ts: auth.tsRaw,
      secretSalt,
    });
    if (!timingSafeHexEqual(expectedSig, auth.sig)) {
      return {
        ok: false,
        status: 401,
        body: {
          error: 'INVALID_SIGNATURE',
          message: 'App request authentication failed. Please update to the latest APK.',
        },
      };
    }

    if (auth.tier === 'paid') {
      if (!auth.productKey) {
        return {
          ok: false,
          status: 401,
          body: {
            error: 'INVALID_ACTIVATION_PROOF',
            message: 'Missing product key for activated device.',
          },
        };
      }
      const pinMatches =
        auth.activationPin.length === 10 &&
        (timingSafeHexEqual(
          expectedPinForProductKey(auth.productKey, secretSalt),
          auth.activationPin
        ) ||
          timingSafeHexEqual(
            expectedWaecPinForProductKey(auth.productKey, secretSalt),
            auth.activationPin
          ));
      const proofMatches = timingSafeHexEqual(
        signPaidProof({
          deviceId: auth.deviceId,
          productKey: auth.productKey,
          secretSalt,
        }),
        auth.paidProof
      );
      if (!pinMatches && !proofMatches) {
        return {
          ok: false,
          status: 401,
          body: {
            error: 'INVALID_ACTIVATION_PROOF',
            message: 'Activation verification failed.',
          },
        };
      }
    } else {
      const trialRaw = await redisCommand(['GET', `trial:device:${auth.deviceId}`]);
      if (typeof trialRaw === 'string' && trialRaw.length > 0) {
        try {
          const record = JSON.parse(trialRaw);
          const expiresMs = Number(record.trialExpiresAtMs);
          if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
            return {
              ok: false,
              status: 403,
              body: {
                error: 'TRIAL_EXPIRED',
                tier: 'trial',
                message:
                  'Your 3-day free trial has ended. Unlock PassForge to keep using Jarvis AI.',
                websiteUrl: WEBSITE_UNLOCK_URL,
              },
            };
          }
        } catch (_) {
          // Ignore malformed legacy trial record and fall back to trial daily cap
        }
      }
    }

    const limits = resolveLimits(env);
    const watDay = watDateKey(nowMs);
    let upgradeRecord = null;
    if (auth.tier === 'paid' && auth.productKey) {
      const rawUpgrade = await redisCommand(['GET', `jarvis:upgrade:${auth.productKey}`]);
      if (typeof rawUpgrade === 'string' && rawUpgrade.length > 0) {
        try {
          const parsedUpgrade = JSON.parse(rawUpgrade);
          const expiresAtMs = Number(parsedUpgrade?.expiresAtMs);
          if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs) {
            upgradeRecord = {
              planId: String(parsedUpgrade?.planId || BOOST_POLICY.planId),
              expiresAtMs,
              turnsLimit:
                Number.isInteger(Number(parsedUpgrade?.turnsLimit)) && Number(parsedUpgrade.turnsLimit) > 0
                  ? Number(parsedUpgrade.turnsLimit)
                  : BOOST_POLICY.turnsLimit,
              voiceLimit:
                Number.isInteger(Number(parsedUpgrade?.voiceLimit)) && Number(parsedUpgrade.voiceLimit) > 0
                  ? Number(parsedUpgrade.voiceLimit)
                  : BOOST_POLICY.voiceLimit,
              imageLimit:
                Number.isInteger(Number(parsedUpgrade?.imageLimit)) && Number(parsedUpgrade.imageLimit) > 0
                  ? Number(parsedUpgrade.imageLimit)
                  : BOOST_POLICY.imageLimit,
              maxHistory:
                Number.isInteger(Number(parsedUpgrade?.maxHistory)) && Number(parsedUpgrade.maxHistory) > 0
                  ? Number(parsedUpgrade.maxHistory)
                  : BOOST_POLICY.maxHistory,
              thinkingAllowed: parsedUpgrade?.thinkingAllowed !== false,
              textReasoningEffort:
                String(parsedUpgrade?.textReasoning || BOOST_POLICY.textReasoningEffort).trim() ||
                BOOST_POLICY.textReasoningEffort,
              textMaxTokens:
                Number.isInteger(Number(parsedUpgrade?.textMaxTokens)) && Number(parsedUpgrade.textMaxTokens) > 0
                  ? Number(parsedUpgrade.textMaxTokens)
                  : BOOST_POLICY.textMaxTokens,
              imageReasoningEffort:
                String(parsedUpgrade?.imageReasoning || BOOST_POLICY.imageReasoningEffort).trim() ||
                BOOST_POLICY.imageReasoningEffort,
              imageMaxTokens:
                Number.isInteger(Number(parsedUpgrade?.imageMaxTokens)) && Number(parsedUpgrade.imageMaxTokens) > 0
                  ? Number(parsedUpgrade.imageMaxTokens)
                  : BOOST_POLICY.imageMaxTokens,
            };
          }
        } catch (_) {
          // Ignore malformed upgrade record and fall back to Standard paid limits
        }
      }
    }

    const isBoost = Boolean(upgradeRecord);
    const planTier = auth.tier === 'paid' ? (isBoost ? 'boost' : 'paid') : 'trial';
    const turnsLimit =
      auth.tier === 'paid'
        ? (upgradeRecord ? upgradeRecord.turnsLimit : limits.paidTurns)
        : limits.trialTurns;
    const voiceLimit =
      auth.tier === 'paid'
        ? (upgradeRecord ? upgradeRecord.voiceLimit : limits.paidVoice)
        : limits.trialVoice;
    const imageLimit =
      auth.tier === 'paid'
        ? (upgradeRecord ? upgradeRecord.imageLimit : limits.paidImages)
        : limits.trialImages;
    const maxHistory = upgradeRecord ? upgradeRecord.maxHistory : STANDARD_HISTORY_LIMIT;
    const thinkingAllowed = Boolean(upgradeRecord?.thinkingAllowed);
    const textReasoningEffort = thinkingAllowed ? upgradeRecord.textReasoningEffort : 'none';
    const textMaxTokens = thinkingAllowed ? upgradeRecord.textMaxTokens : 600;
    const imageReasoningEffort = upgradeRecord?.imageReasoningEffort || 'high';
    const imageMaxTokens = upgradeRecord?.imageMaxTokens || 4096;
    const boostExpiresAtMs = upgradeRecord ? upgradeRecord.expiresAtMs : null;

    const turnKey = `jarvis:quota:turn:${auth.deviceId}:${watDay}`;
    const voiceKey = `jarvis:quota:voice:${auth.deviceId}:${watDay}`;
    const imageKey = `jarvis:quota:image:${auth.deviceId}:${watDay}`;
    const previewKey = `jarvis:quota:preview:${auth.deviceId}:${watDay}`;
    const unlockUrl = auth.productKey
      ? `${WEBSITE_UNLOCK_URL}&key=${encodeURIComponent(auth.productKey)}`
      : WEBSITE_UNLOCK_URL;
    const upgradeUrl = auth.productKey
      ? `${WEBSITE_AI_UPGRADE_URL}&key=${encodeURIComponent(auth.productKey)}`
      : WEBSITE_AI_UPGRADE_URL;
    const ctaUrl = auth.tier === 'paid' ? upgradeUrl : unlockUrl;

    const turnLimitMessage =
      auth.tier === 'trial'
        ? `You've used all ${turnsLimit} free-trial Jarvis prompts for today. Unlock full access to get ${limits.paidTurns} prompts/day!`
        : isBoost
          ? `You've reached today's ${turnsLimit} Boost Jarvis prompts limit. Your allowance resets at midnight (12:00 AM WAT).`
          : `You've reached today's ${turnsLimit} Jarvis prompts limit. Upgrade to Jarvis Boost (30 days) for 30 Thinking prompts/day or wait until 12:00 AM WAT.`;
    const voiceLimitMessage =
      auth.tier === 'trial'
        ? `Daily online voice limit reached (${voiceLimit}/day on free trial). Inbuilt device voice remains available, or unlock for ${limits.paidVoice} online voice turns/day.`
        : isBoost
          ? `Daily online voice limit reached (${voiceLimit}/day on Boost). Switched automatically to inbuilt device voice until midnight (12:00 AM WAT).`
          : `Daily online voice limit reached (${voiceLimit}/day). Switched automatically to inbuilt device voice — or upgrade to Jarvis Boost (30 days) for 12 online voice turns/day.`;
    const imageLimitMessage =
      auth.tier === 'trial'
        ? `Daily image upload limit reached (${imageLimit}/day). You can still type questions if text prompts remain, or wait until midnight (12:00 AM WAT).`
        : isBoost
          ? `You've reached today's ${imageLimit}-image upload limit on Boost. You can still type or speak questions if prompts remain until midnight (12:00 AM WAT).`
          : `You've reached today's ${imageLimit}-image upload limit. Upgrade to Jarvis Boost (30 days) for 10 images/day or wait until midnight (12:00 AM WAT).`;

    if (quotaType === 'status') {
      const [voice, turns, images, preview] = await Promise.all([
        readQuotaBucket(voiceKey, voiceLimit),
        readQuotaBucket(turnKey, turnsLimit),
        readQuotaBucket(imageKey, imageLimit),
        readQuotaBucket(previewKey, limits.previewAudio),
      ]);
      return {
        ok: true,
        deviceId: auth.deviceId,
        tier: auth.tier,
        planTier,
        thinkingAllowed,
        maxHistory,
        boostExpiresAtMs,
        textReasoningEffort,
        textMaxTokens,
        imageReasoningEffort,
        imageMaxTokens,
        secretSalt,
        nowMs,
        body: {
          ok: true,
          tier: auth.tier,
          planTier,
          thinkingEnabled: thinkingAllowed,
          maxHistory,
          boostExpiresAtMs,
          watDay,
          resetHint: 'Resets at 12:00 AM WAT',
          websiteUrl: ctaUrl,
          upgradeUrl,
          upgrade: {
            active: isBoost,
            planId: isBoost ? upgradeRecord.planId : 'standard',
            expiresAtMs: boostExpiresAtMs,
            maxHistory,
            thinkingEnabled: thinkingAllowed,
            textReasoning: textReasoningEffort,
            textMaxTokens,
            imageMaxTokens,
          },
          voice,
          turns,
          images,
          preview,
          voiceExhausted: voice.exhausted,
          turnsExhausted: turns.exhausted,
          imagesExhausted: images.exhausted,
          voiceLimitMessage,
          turnLimitMessage,
          imageLimitMessage,
        },
      };
    }

    if (quotaType === 'turn') {
      let imageQuota = null;
      if (hasImage) {
        imageQuota = await incrementCappedCounter(imageKey, imageLimit, DAY_KEY_TTL_SECONDS);
        if (!imageQuota.allowed) {
          return {
            ok: false,
            status: 429,
            body: {
              error: 'DAILY_IMAGE_LIMIT_REACHED',
              tier: auth.tier,
              planTier,
              used: imageLimit,
              limit: imageLimit,
              remaining: 0,
              resetHint: 'Resets at 12:00 AM WAT',
              websiteUrl: ctaUrl,
              message: imageLimitMessage,
            },
          };
        }
      }

      const resQuota = await incrementCappedCounter(turnKey, turnsLimit, DAY_KEY_TTL_SECONDS);
      if (!resQuota.allowed) {
        if (imageQuota?.allowed) {
          await redisCommand(['DECR', imageKey]).catch(() => {});
        }
        return {
          ok: false,
          status: 429,
          body: {
            error: 'DAILY_TURN_LIMIT_REACHED',
            tier: auth.tier,
            planTier,
            used: turnsLimit,
            limit: turnsLimit,
            remaining: 0,
            resetHint: 'Resets at 12:00 AM WAT',
            websiteUrl: ctaUrl,
            message: turnLimitMessage,
          },
        };
      }
      await adjustGlobalAiStat('turns', watDay, 1);
      if (imageQuota?.allowed) {
        await adjustGlobalAiStat('images', watDay, 1);
      }

      return {
        ok: true,
        deviceId: auth.deviceId,
        tier: auth.tier,
        planTier,
        thinkingAllowed,
        maxHistory,
        boostExpiresAtMs,
        textReasoningEffort,
        textMaxTokens,
        imageReasoningEffort,
        imageMaxTokens,
        secretSalt,
        nowMs,
        quota: imageQuota ? { ...resQuota, image: imageQuota } : resQuota,
        rollback: async () => {
          await redisCommand(['DECR', turnKey]).catch(() => {});
          await adjustGlobalAiStat('turns', watDay, -1);
          if (imageQuota?.allowed) {
            await redisCommand(['DECR', imageKey]).catch(() => {});
            await adjustGlobalAiStat('images', watDay, -1);
          }
        },
      };
    }

    if (quotaType === 'tts') {
      if (auth.kind === 'preview' && textLength > 0 && textLength <= PREVIEW_MAX_CHARS) {
        const previewQuota = await incrementCappedCounter(
          previewKey,
          limits.previewAudio,
          DAY_KEY_TTL_SECONDS
        );
        if (!previewQuota.allowed) {
          return {
            ok: false,
            status: 429,
            body: {
              error: 'DAILY_VOICE_LIMIT_REACHED',
              tier: auth.tier,
              used: limits.previewAudio,
              limit: limits.previewAudio,
              remaining: 0,
              resetHint: 'Resets at 12:00 AM WAT',
              message: 'Voice preview limit reached for today.',
            },
          };
        }
        return {
          ok: true,
          deviceId: auth.deviceId,
          tier: auth.tier,
          secretSalt,
          nowMs,
          quota: previewQuota,
          rollback: async () => {
            await redisCommand(['DECR', previewKey]).catch(() => {});
          },
        };
      }

      if (auth.ttsGrant) {
        const grant = verifyTtsGrantToken({
          grantToken: auth.ttsGrant,
          deviceId: auth.deviceId,
          secretSalt,
          nowMs,
        });
        if (grant) {
          const grantKey = `jarvis:ttsgrant:${grant.grantId}`;
          const chunkQuota = await incrementCappedCounter(
            grantKey,
            limits.grantChunks,
            GRANT_KEY_TTL_SECONDS
          );
          if (chunkQuota.allowed) {
            return {
              ok: true,
              deviceId: auth.deviceId,
              tier: auth.tier,
              secretSalt,
              nowMs,
              quota: chunkQuota,
              grantedTurn: true,
              rollback: async () => {},
            };
          }
        }
      }
    }

    // Voice quota check (for /api/transcribe and standalone /api/tts speaker taps)
    if (quotaType === 'transcribe') {
      const currentTurnsRaw = await redisCommand(['GET', turnKey]);
      const currentTurns = Number(currentTurnsRaw || 0);
      if (Number.isFinite(currentTurns) && currentTurns >= turnsLimit) {
        return {
          ok: false,
          status: 429,
          body: {
            error: 'DAILY_TURN_LIMIT_REACHED',
            tier: auth.tier,
            planTier,
            used: turnsLimit,
            limit: turnsLimit,
            remaining: 0,
            resetHint: 'Resets at 12:00 AM WAT',
            websiteUrl: ctaUrl,
            message: turnLimitMessage,
          },
        };
      }
    }

    const voiceQuota = await incrementCappedCounter(voiceKey, voiceLimit, DAY_KEY_TTL_SECONDS);
    if (!voiceQuota.allowed) {
      return {
        ok: false,
        status: 429,
        body: {
          error: 'DAILY_VOICE_LIMIT_REACHED',
          tier: auth.tier,
          planTier,
          used: voiceLimit,
          limit: voiceLimit,
          remaining: 0,
          resetHint: 'Resets at 12:00 AM WAT',
          websiteUrl: ctaUrl,
          message: voiceLimitMessage,
        },
      };
    }

    await adjustGlobalAiStat('voice', watDay, 1);

    return {
      ok: true,
      deviceId: auth.deviceId,
      tier: auth.tier,
      planTier,
      secretSalt,
      nowMs,
      quota: voiceQuota,
      rollback: async () => {
        await redisCommand(['DECR', voiceKey]).catch(() => {});
        await adjustGlobalAiStat('voice', watDay, -1);
      },
    };
  }

  return {
    authorize,
    mintTtsGrant: ({ deviceId, secretSalt }) =>
      mintTtsGrant({ deviceId, secretSalt, nowMs: nowFn() }),
  };
}

export const jarvisGuard = createJarvisGuard();

