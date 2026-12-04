import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createJarvisGuard,
  expectedPinForProductKey,
  expectedWaecPinForProductKey,
  signAdminUsageRequest,
  signPaidProof,
  signRequest,
  verifyAdminUsageRequest,
  watDateKey,
} from '../lib/jarvis_guard.js';

const SALT = 'JAMB_CBT_SUPREME_LOCK_2026_xYz';
const DEVICE_A = 'a'.repeat(64);
const DEVICE_B = 'b'.repeat(64);
const PRODUCT_KEY = 'K8M-4P2-9X7';

function createMemoryRedis() {
  const store = new Map();
  return {
    store,
    async command(args) {
      const [op, key, arg] = args;
      if (op === 'GET') {
        return store.has(key) ? store.get(key) : null;
      }
      if (op === 'SET') {
        store.set(key, String(arg));
        return 'OK';
      }
      if (op === 'INCR') {
        const next = Number(store.get(key) || 0) + 1;
        store.set(key, String(next));
        return next;
      }
      if (op === 'INCRBY') {
        const next = Number(store.get(key) || 0) + Number(arg);
        store.set(key, String(next));
        return next;
      }
      if (op === 'DECR') {
        const next = Number(store.get(key) || 0) - 1;
        store.set(key, String(next));
        return next;
      }
      if (op === 'DECRBY') {
        const next = Number(store.get(key) || 0) - Number(arg);
        store.set(key, String(next));
        return next;
      }
      if (op === 'EXPIRE') {
        return 1;
      }
      throw new Error(`Unsupported mock Redis op: ${op}`);
    },
  };
}

function buildReq({
  deviceId = DEVICE_A,
  tier = 'trial',
  productKey = '',
  activationPin = '',
  paidProof = '',
  ts = '1700000000000',
  ttsGrant = '',
  kind = '',
  useBadSig = false,
} = {}) {
  const normalizedKey = productKey;
  const sig = useBadSig
    ? 'deadbeef'
    : signRequest({
        deviceId,
        tier,
        productKey: normalizedKey,
        ts,
        secretSalt: SALT,
      });
  return {
    headers: {
      'x-jarvis-device': deviceId,
      'x-jarvis-ts': ts,
      'x-jarvis-tier': tier,
      ...(normalizedKey ? { 'x-jarvis-product-key': normalizedKey } : {}),
      ...(activationPin ? { 'x-jarvis-pin': activationPin } : {}),
      ...(paidProof ? { 'x-jarvis-paid-proof': paidProof } : {}),
      ...(ttsGrant ? { 'x-jarvis-grant': ttsGrant } : {}),
      ...(kind ? { 'x-jarvis-kind': kind } : {}),
      'x-jarvis-sig': sig,
    },
    body: {},
    query: {},
  };
}

test('watDateKey shifts UTC timestamps by +1h for Nigeria midnight rollover', () => {
  const utc2330 = Date.parse('2026-11-16T23:30:00.000Z'); // 00:30 WAT on Nov 17
  assert.equal(watDateKey(utc2330), '2026-11-17');
  const utc2230 = Date.parse('2026-11-16T22:30:00.000Z'); // 23:30 WAT on Nov 16
  assert.equal(watDateKey(utc2230), '2026-11-16');
});

test('rejects missing or invalid HMAC signatures with 401', async () => {
  const redis = createMemoryRedis();
  const nowMs = 1700000000000;
  const guard = createJarvisGuard({
    redisCommand: redis.command,
    hasRedisConfig: () => true,
    env: { PIN_SECRET_SALT: SALT },
    nowFn: () => nowMs,
  });

  const unauth = await guard.authorize({ req: { headers: {}, body: {}, query: {} }, quotaType: 'turn' });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.status, 401);

  const badSig = await guard.authorize({
    req: buildReq({ ts: String(nowMs), useBadSig: true }),
    quotaType: 'turn',
  });
  assert.equal(badSig.ok, false);
  assert.equal(badSig.status, 401);
  assert.equal(badSig.body.error, 'INVALID_SIGNATURE');
});

test('trial tier caps at 5 turns/day and 3 voice turns/day across 3 days, then blocks expired trial', async () => {
  const redis = createMemoryRedis();
  let nowMs = 1700000000000;
  const guard = createJarvisGuard({
    redisCommand: redis.command,
    hasRedisConfig: () => true,
    env: { PIN_SECRET_SALT: SALT },
    nowFn: () => nowMs,
  });

  await redis.command([
    'SET',
    `trial:device:${DEVICE_A}`,
    JSON.stringify({
      deviceId: DEVICE_A,
      trialStartedAtMs: nowMs - 1000,
      trialExpiresAtMs: nowMs + 72 * 60 * 60 * 1000,
    }),
  ]);

  // 3 voice calls succeed, 4th returns 429 DAILY_VOICE_LIMIT_REACHED
  for (let i = 1; i <= 3; i++) {
    const v = await guard.authorize({
      req: buildReq({ deviceId: DEVICE_A, ts: String(nowMs) }),
      quotaType: 'transcribe',
    });
    assert.equal(v.ok, true);
    assert.equal(v.quota.used, i);
  }
  const v4 = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, ts: String(nowMs) }),
    quotaType: 'transcribe',
  });
  assert.equal(v4.ok, false);
  assert.equal(v4.status, 429);
  assert.equal(v4.body.error, 'DAILY_VOICE_LIMIT_REACHED');
  assert.equal(v4.body.limit, 3);

  // Text turns still work up to 5/day even after voice hits 3/3!
  for (let i = 1; i <= 5; i++) {
    const t = await guard.authorize({
      req: buildReq({ deviceId: DEVICE_A, ts: String(nowMs) }),
      quotaType: 'turn',
    });
    assert.equal(t.ok, true);
    assert.equal(t.quota.used, i);
  }
  const t6 = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, ts: String(nowMs) }),
    quotaType: 'turn',
  });
  assert.equal(t6.ok, false);
  assert.equal(t6.status, 429);
  assert.equal(t6.body.error, 'DAILY_TURN_LIMIT_REACHED');
  assert.equal(t6.body.limit, 5);

  // Advance past 72h -> trial expired returns 403 TRIAL_EXPIRED
  nowMs += 73 * 60 * 60 * 1000;
  const expired = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, ts: String(nowMs) }),
    quotaType: 'turn',
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.status, 403);
  assert.equal(expired.body.error, 'TRIAL_EXPIRED');
});

test('ttsGrant allows multi-sentence TTS playback under 1 voice turn without double-counting', async () => {
  const redis = createMemoryRedis();
  const nowMs = 1700000000000;
  const guard = createJarvisGuard({
    redisCommand: redis.command,
    hasRedisConfig: () => true,
    env: { PIN_SECRET_SALT: SALT },
    nowFn: () => nowMs,
  });

  // 1st voice turn consumes 1 of 3
  const stt = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, ts: String(nowMs) }),
    quotaType: 'transcribe',
  });
  assert.equal(stt.ok, true);
  assert.equal(stt.quota.used, 1);

  const grant = guard.mintTtsGrant({ deviceId: DEVICE_A, secretSalt: SALT });
  for (let chunk = 1; chunk <= 4; chunk++) {
    const tts = await guard.authorize({
      req: buildReq({ deviceId: DEVICE_A, ts: String(nowMs), ttsGrant: grant }),
      quotaType: 'tts',
      textLength: 90,
    });
    assert.equal(tts.ok, true);
    assert.equal(tts.grantedTurn, true);
  }

  // Remaining voice turns should still be 2 (so 2 more standalone voice calls succeed)
  const v2 = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, ts: String(nowMs) }),
    quotaType: 'tts',
    textLength: 100,
  });
  assert.equal(v2.ok, true);
  assert.equal(v2.quota.used, 2);
});

test('paid tier rejects forged paid claim without valid PIN/proof and enforces 20 turns / 7 voice when verified', async () => {
  const redis = createMemoryRedis();
  const nowMs = 1700000000000;
  const guard = createJarvisGuard({
    redisCommand: redis.command,
    hasRedisConfig: () => true,
    env: { PIN_SECRET_SALT: SALT },
    nowFn: () => nowMs,
  });

  const forged = await guard.authorize({
    req: buildReq({
      deviceId: DEVICE_B,
      tier: 'paid',
      productKey: PRODUCT_KEY,
      activationPin: 'WRONG12345',
      ts: String(nowMs),
    }),
    quotaType: 'turn',
  });
  assert.equal(forged.ok, false);
  assert.equal(forged.status, 401);

  const validPin = expectedPinForProductKey(PRODUCT_KEY, SALT);
  const validProof = signPaidProof({
    deviceId: DEVICE_B,
    productKey: PRODUCT_KEY,
    secretSalt: SALT,
  });

  for (let i = 1; i <= 7; i++) {
    const v = await guard.authorize({
      req: buildReq({
        deviceId: DEVICE_B,
        tier: 'paid',
        productKey: PRODUCT_KEY,
        paidProof: validProof,
        ts: String(nowMs),
      }),
      quotaType: 'transcribe',
    });
    assert.equal(v.ok, true);
    assert.equal(v.quota.limit, 7);
  }
  const v8 = await guard.authorize({
    req: buildReq({
      deviceId: DEVICE_B,
      tier: 'paid',
      productKey: PRODUCT_KEY,
      activationPin: validPin,
      ts: String(nowMs),
    }),
    quotaType: 'transcribe',
  });
  assert.equal(v8.ok, false);
  assert.equal(v8.status, 429);

  for (let i = 1; i <= 20; i++) {
    const t = await guard.authorize({
      req: buildReq({
        deviceId: DEVICE_B,
        tier: 'paid',
        productKey: PRODUCT_KEY,
        activationPin: validPin,
        ts: String(nowMs),
      }),
      quotaType: 'turn',
    });
    assert.equal(t.ok, true);
    assert.equal(t.quota.limit, 20);
  }
  const t21 = await guard.authorize({
    req: buildReq({
      deviceId: DEVICE_B,
      tier: 'paid',
      productKey: PRODUCT_KEY,
      activationPin: validPin,
      ts: String(nowMs),
    }),
    quotaType: 'turn',
  });
  assert.equal(t21.ok, false);
  assert.equal(t21.status, 429);
  assert.equal(t21.body.limit, 20);
});

test('read-only status check reports voice and turn exhaustion without consuming quota', async () => {
  const { command: redisCommand } = createMemoryRedis();
  let nowMs = Date.UTC(2026, 4, 2, 10, 0, 0);
  const guard = createJarvisGuard({
    redisCommand,
    hasRedisConfig: () => true,
    env: { PIN_SECRET_SALT: SALT },
    nowFn: () => nowMs,
  });

  const before = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(nowMs) }),
    quotaType: 'status',
  });
  assert.equal(before.ok, true);
  assert.equal(before.body.voice.used, 0);
  assert.equal(before.body.voice.limit, 3);
  assert.equal(before.body.voiceExhausted, false);
  assert.equal(before.body.turnsExhausted, false);

  // Read-only status check must not increment counters
  const repeat = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(nowMs) }),
    quotaType: 'status',
  });
  assert.equal(repeat.body.voice.used, 0);

  // Exhaust all 3 trial voice uses
  for (let i = 0; i < 3; i++) {
    const v = await guard.authorize({
      req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(nowMs) }),
      quotaType: 'tts',
      textLength: 40,
    });
    assert.equal(v.ok, true);
  }

  const exhausted = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(nowMs) }),
    quotaType: 'status',
  });
  assert.equal(exhausted.ok, true);
  assert.equal(exhausted.body.voice.used, 3);
  assert.equal(exhausted.body.voice.remaining, 0);
  assert.equal(exhausted.body.voiceExhausted, true);
  assert.match(exhausted.body.voiceLimitMessage, /Daily (?:online )?voice limit reached/);
});

test('image turns cap at 4/day, report via status, and roll back image slot if turn limit hits', async () => {
  const { command: redisCommand } = createMemoryRedis();
  const nowMs = Date.UTC(2026, 4, 2, 12, 0, 0);
  const guard = createJarvisGuard({
    redisCommand,
    hasRedisConfig: () => true,
    env: { PIN_SECRET_SALT: SALT },
    nowFn: () => nowMs,
  });

  // Trial allows 5 turns/day and 4 images/day: first 4 image turns succeed
  for (let i = 1; i <= 4; i++) {
    const res = await guard.authorize({
      req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(nowMs) }),
      quotaType: 'turn',
      hasImage: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.quota.used, i);
    assert.equal(res.quota.image.used, i);
    assert.equal(res.quota.image.limit, 4);
  }

  // 5th image turn fails with DAILY_IMAGE_LIMIT_REACHED without consuming the 5th text turn
  const img5 = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(nowMs) }),
    quotaType: 'turn',
    hasImage: true,
  });
  assert.equal(img5.ok, false);
  assert.equal(img5.status, 429);
  assert.equal(img5.body.error, 'DAILY_IMAGE_LIMIT_REACHED');
  assert.equal(img5.body.limit, 4);

  const status = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(nowMs) }),
    quotaType: 'status',
  });
  assert.equal(status.body.images.used, 4);
  assert.equal(status.body.imagesExhausted, true);
  assert.equal(status.body.turns.used, 4);
  assert.equal(status.body.turnsExhausted, false);

  // 5th text-only turn still succeeds
  const txt5 = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(nowMs) }),
    quotaType: 'turn',
    hasImage: false,
  });
  assert.equal(txt5.ok, true);
  assert.equal(txt5.quota.used, 5);

  // On DEVICE_B, exhaust 5 text turns first, then send image -> must fail on turn limit and NOT burn an image slot
  for (let i = 1; i <= 5; i++) {
    const t = await guard.authorize({
      req: buildReq({ deviceId: DEVICE_B, tier: 'trial', ts: String(nowMs) }),
      quotaType: 'turn',
      hasImage: false,
    });
    assert.equal(t.ok, true);
  }
  const blockedImg = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_B, tier: 'trial', ts: String(nowMs) }),
    quotaType: 'turn',
    hasImage: true,
  });
  assert.equal(blockedImg.ok, false);
  assert.equal(blockedImg.body.error, 'DAILY_TURN_LIMIT_REACHED');

  const statusB = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_B, tier: 'trial', ts: String(nowMs) }),
    quotaType: 'status',
  });
  assert.equal(statusB.body.images.used, 0);
});

test('chat and transcribe helpers enforce dual model routing and m4a/aac/webm formats', async () => {
  const {
    UNIFIED_MODEL,
    TEXT_MODEL,
    VISION_MODEL,
    DEFAULT_TEXT_REASONING_EFFORT,
    DEFAULT_VISION_REASONING_EFFORT,
    buildChatPayload,
    inspectMessagesForImages,
  } = await import('../api/chat.js');
  const { SUPPORTED_AUDIO_FORMATS, normalizeAudioFormat } = await import('../api/transcribe.js');

  assert.equal(UNIFIED_MODEL, 'tencent/hy4-flash');
  assert.equal(TEXT_MODEL, 'tencent/hy4-flash');
  assert.equal(VISION_MODEL, 'tencent/hy4-flash');
  assert.equal(DEFAULT_TEXT_REASONING_EFFORT, 'none');
  assert.equal(DEFAULT_VISION_REASONING_EFFORT, 'high');

  const textPayload = buildChatPayload({}, [{ role: 'user', content: 'Hi' }], { hasImage: false });
  assert.equal(textPayload.model, 'tencent/hy4-flash');
  assert.deepEqual(textPayload.reasoning, { effort: 'none' });
  assert.equal(textPayload.max_tokens, 600);

  const visionPayload = buildChatPayload({}, [{ role: 'user', content: 'Solve' }], { hasImage: true });
  assert.equal(visionPayload.model, 'tencent/hy4-flash');
  assert.deepEqual(visionPayload.reasoning, { effort: 'high', exclude: true });
  assert.equal(visionPayload.max_tokens, 4096);

  const thinkTextPayload = buildChatPayload(
    { reasoning_effort: 'medium' },
    [{ role: 'user', content: 'Deep derive' }],
    { hasImage: false },
  );
  assert.deepEqual(thinkTextPayload.reasoning, { effort: 'medium', exclude: true });
  assert.equal(thinkTextPayload.max_tokens, 2048);

  const textOnly = inspectMessagesForImages([{ role: 'user', content: 'Explain osmosis' }]);
  assert.equal(textOnly.hasImage, false);

  const validImg = inspectMessagesForImages([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Solve this' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
      ],
    },
  ]);
  assert.equal(validImg.hasImage, true);
  assert.equal(validImg.imageCount, 1);
  assert.equal(validImg.oversized, false);

  const oversizedImg = inspectMessagesForImages([
    {
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + 'A'.repeat(370000) } }],
    },
  ]);
  assert.equal(oversizedImg.oversized, true);

  assert.equal(normalizeAudioFormat('audio/x-m4a'), 'm4a');
  assert.equal(normalizeAudioFormat('AAC'), 'aac');
  assert.equal(SUPPORTED_AUDIO_FORMATS.has('m4a'), true);
  assert.equal(SUPPORTED_AUDIO_FORMATS.has('aac'), true);
  assert.equal(SUPPORTED_AUDIO_FORMATS.has('wav'), true);
  assert.equal(SUPPORTED_AUDIO_FORMATS.has('webm'), true);
});

test('global AI stats increment & roll back cleanly and usage HMAC verifies server calls', async () => {
  const redis = createMemoryRedis();
  let currentNowMs = Date.UTC(2026, 10, 28, 12, 0, 0);
  const guard = createJarvisGuard({
    redisCommand: redis.command,
    hasRedisConfig: () => true,
    env: { PIN_SECRET_SALT: SALT },
    nowFn: () => currentNowMs,
  });
  const watDay = watDateKey(currentNowMs);

  const authTurn = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(currentNowMs) }),
    quotaType: 'turn',
    hasImage: true,
  });
  assert.equal(authTurn.ok, true);
  assert.equal(redis.store.get('stats:ai:turns:total'), '1');
  assert.equal(redis.store.get(`stats:ai:turns:${watDay}`), '1');
  assert.equal(redis.store.get('stats:ai:images:total'), '1');
  assert.equal(redis.store.get(`stats:ai:images:${watDay}`), '1');

  await authTurn.rollback();
  assert.equal(redis.store.get('stats:ai:turns:total'), '0');
  assert.equal(redis.store.get('stats:ai:images:total'), '0');

  const authVoice = await guard.authorize({
    req: buildReq({ deviceId: DEVICE_A, tier: 'trial', ts: String(currentNowMs) }),
    quotaType: 'transcribe',
  });
  assert.equal(authVoice.ok, true);
  assert.equal(redis.store.get('stats:ai:voice:total'), '1');
  assert.equal(redis.store.get(`stats:ai:voice:${watDay}`), '1');

  const tsStr = String(currentNowMs);
  const sig = signAdminUsageRequest({ ts: tsStr, secretSalt: SALT });
  assert.equal(
    verifyAdminUsageRequest({ ts: tsStr, sig, secretSalt: SALT, nowMs: currentNowMs }),
    true,
  );
  assert.equal(
    verifyAdminUsageRequest({ ts: tsStr, sig: 'bad', secretSalt: SALT, nowMs: currentNowMs }),
    false,
  );
  assert.equal(
    verifyAdminUsageRequest({
      ts: String(currentNowMs - 10 * 60 * 1000),
      sig,
      secretSalt: SALT,
      nowMs: currentNowMs,
    }),
    false,
  );
});

test('30-day Boost entitlement unlocks 30 turns / 12 voice / 10 images / 20 history / medium text thinking and reverts on expiry', async () => {
  const { buildChatPayload } = await import('../api/chat.js');
  const redis = createMemoryRedis();
  let nowMs = Date.UTC(2026, 10, 28, 14, 0, 0);
  const guard = createJarvisGuard({
    redisCommand: redis.command,
    hasRedisConfig: () => true,
    env: { PIN_SECRET_SALT: SALT },
    nowFn: () => nowMs,
  });

  const validPin = expectedPinForProductKey(PRODUCT_KEY, SALT);
  redis.store.set(
    `jarvis:upgrade:${PRODUCT_KEY}`,
    JSON.stringify({
      planId: 'boost',
      productKey: PRODUCT_KEY,
      turnsLimit: 30,
      voiceLimit: 12,
      imageLimit: 10,
      maxHistory: 20,
      thinkingAllowed: true,
      textReasoning: 'medium',
      textMaxTokens: 2500,
      imageReasoning: 'high',
      imageMaxTokens: 4096,
      expiresAtMs: nowMs + 30 * 24 * 60 * 60 * 1000,
    }),
  );

  const statusRes = await guard.authorize({
    req: buildReq({
      deviceId: DEVICE_B,
      tier: 'paid',
      productKey: PRODUCT_KEY,
      activationPin: validPin,
      ts: String(nowMs),
    }),
    quotaType: 'status',
  });
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.body.planTier, 'boost');
  assert.equal(statusRes.body.thinkingEnabled, true);
  assert.equal(statusRes.body.maxHistory, 20);
  assert.equal(statusRes.body.turns.limit, 30);
  assert.equal(statusRes.body.voice.limit, 12);
  assert.equal(statusRes.body.images.limit, 10);

  const turnAuth = await guard.authorize({
    req: buildReq({
      deviceId: DEVICE_B,
      tier: 'paid',
      productKey: PRODUCT_KEY,
      activationPin: validPin,
      ts: String(nowMs),
    }),
    quotaType: 'turn',
    hasImage: false,
  });
  assert.equal(turnAuth.ok, true);
  assert.equal(turnAuth.planTier, 'boost');
  assert.equal(turnAuth.thinkingAllowed, true);

  const boostTextPayload = buildChatPayload(
    { max_tokens: 9999 },
    [{ role: 'user', content: 'Solve quadratic equation' }],
    { hasImage: false },
    turnAuth,
  );
  assert.equal(boostTextPayload.model, 'tencent/hy4-flash');
  assert.deepEqual(boostTextPayload.reasoning, { effort: 'medium', exclude: true });
  assert.equal(boostTextPayload.max_tokens, 2500);

  const boostImagePayload = buildChatPayload(
    {},
    [{ role: 'user', content: 'Solve photo' }],
    { hasImage: true },
    turnAuth,
  );
  assert.deepEqual(boostImagePayload.reasoning, { effort: 'high', exclude: true });
  assert.equal(boostImagePayload.max_tokens, 4096);

  // Boost user can toggle Thinking OFF for fast text replies
  const boostFastTogglePayload = buildChatPayload(
    { reasoning_effort: 'none' },
    [{ role: 'user', content: 'Quick definition' }],
    { hasImage: false },
    turnAuth,
  );
  assert.deepEqual(boostFastTogglePayload.reasoning, { effort: 'none' });
  assert.equal(boostFastTogglePayload.max_tokens, 600);

  // Hands-free voiceMode NEVER enables reasoning even when Boost is active
  const boostVoiceModePayload = buildChatPayload(
    { voiceMode: true, reasoning_effort: 'high', max_tokens: 350 },
    [{ role: 'user', content: 'Spoken question' }],
    { hasImage: false },
    turnAuth,
  );
  assert.deepEqual(boostVoiceModePayload.reasoning, { effort: 'none' });
  assert.equal(boostVoiceModePayload.max_tokens, 350);

  // Standard paid client attempting to spoof reasoning_effort is locked to none / 600
  const standardTextPayload = buildChatPayload(
    { reasoning_effort: 'high', max_tokens: 4096 },
    [{ role: 'user', content: 'Hi' }],
    { hasImage: false },
    {
      thinkingAllowed: false,
      textReasoningEffort: 'none',
      textMaxTokens: 600,
      imageReasoningEffort: 'high',
      imageMaxTokens: 4096,
    },
  );
  assert.deepEqual(standardTextPayload.reasoning, { effort: 'none' });
  assert.equal(standardTextPayload.max_tokens, 600);

  // Advance past 30-day expiry -> cleanly reverts to Standard limits (20/7/4, maxHistory 10, no text thinking)
  nowMs += 31 * 24 * 60 * 60 * 1000;
  const expiredStatus = await guard.authorize({
    req: buildReq({
      deviceId: DEVICE_B,
      tier: 'paid',
      productKey: PRODUCT_KEY,
      activationPin: validPin,
      ts: String(nowMs),
    }),
    quotaType: 'status',
  });
  assert.equal(expiredStatus.ok, true);
  assert.equal(expiredStatus.body.planTier, 'paid');
  assert.equal(expiredStatus.body.thinkingEnabled, false);
  assert.equal(expiredStatus.body.maxHistory, 10);
  assert.equal(expiredStatus.body.turns.limit, 20);
  assert.equal(expiredStatus.body.voice.limit, 7);
  assert.equal(expiredStatus.body.images.limit, 4);
});

test('paid tier accepts domain-separated WAEC_PIN_V2 activation PINs cleanly', async () => {
  const redis = createMemoryRedis();
  const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);
  const guard = createJarvisGuard({
    redisCommand: redis.command,
    hasRedisConfig: () => true,
    env: { PIN_SECRET_SALT: SALT },
    nowFn: () => nowMs,
  });

  const waecPin = expectedWaecPinForProductKey(PRODUCT_KEY, SALT);
  assert.notEqual(waecPin, expectedPinForProductKey(PRODUCT_KEY, SALT));

  const res = await guard.authorize({
    req: buildReq({
      deviceId: DEVICE_B,
      tier: 'paid',
      productKey: PRODUCT_KEY,
      activationPin: waecPin,
      ts: String(nowMs),
    }),
    quotaType: 'turn',
  });
  assert.equal(res.ok, true);
  assert.equal(res.tier, 'paid');
  assert.equal(res.quota.remaining, 19);
});

test('examinerMode forces reasoning effort none for maximum speed even on Boost + images and detects single-char spam', async () => {
  const { buildChatPayload, isSingleCharRepetitionSpam, hasSingleCharSpamInMessages } = await import('../api/chat.js');

  const boostPolicy = {
    thinkingAllowed: true,
    textReasoningEffort: 'medium',
    textMaxTokens: 2500,
    imageReasoningEffort: 'high',
    imageMaxTokens: 4096,
  };

  const examinerTextPayload = buildChatPayload(
    { examinerMode: true, max_tokens: 4096 },
    [{ role: 'user', content: 'A'.repeat(30) + ' valid essay text' }],
    { hasImage: false },
    boostPolicy,
  );
  assert.deepEqual(examinerTextPayload.reasoning, { effort: 'none' });
  assert.equal(examinerTextPayload.max_tokens, 4096);

  const examinerImagePayload = buildChatPayload(
    { examinerMode: true, max_tokens: 4096 },
    [{ role: 'user', content: 'Check photo' }],
    { hasImage: true },
    boostPolicy,
  );
  assert.deepEqual(examinerImagePayload.reasoning, { effort: 'none' });
  assert.equal(examinerImagePayload.max_tokens, 4096);

  assert.equal(isSingleCharRepetitionSpam('z'.repeat(65)), true);
  assert.equal(isSingleCharRepetitionSpam('The state is an organized political community. '.repeat(150)), false);
  assert.equal(hasSingleCharSpamInMessages([{ role: 'user', content: 'x'.repeat(70) }]), true);
  assert.equal(hasSingleCharSpamInMessages([{ role: 'user', content: 'Long well-structured WAEC essay answer. '.repeat(200) }]), false);
});



