import { setCorsHeaders, verifyAdminUsageRequest } from '../lib/jarvis_guard.js';

export default async function handler(req, res) {
  setCorsHeaders(res, 'GET,OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'METHOD_NOT_ALLOWED', message: 'Use GET.' });
  }

  const secretSalt = (process.env.PIN_SECRET_SALT || '').trim();
  const apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
  if (!secretSalt || !apiKey) {
    return res.status(503).json({
      error: 'USAGE_NOT_CONFIGURED',
      message: 'Required server credentials are missing.',
    });
  }

  const ts = String(req.headers['x-usage-ts'] || '').trim();
  const sig = String(req.headers['x-usage-sig'] || '').trim();
  if (!verifyAdminUsageRequest({ ts, sig, secretSalt })) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid usage signature.' });
  }

  try {
    const response = await fetch('https://openrouter.ai/api/v1/auth/key', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload?.data) {
      return res.status(502).json({
        error: 'OPENROUTER_USAGE_FAILED',
        message: `OpenRouter returned HTTP ${response.status}.`,
      });
    }

    const d = payload.data;
    return res.status(200).json({
      ok: true,
      label: d.label || 'emma_cloud_router',
      usageUsd: Number(d.usage || 0),
      usageDailyUsd: Number(d.usage_daily || 0),
      usageWeeklyUsd: Number(d.usage_weekly || 0),
      usageMonthlyUsd: Number(d.usage_monthly || 0),
      limitUsd: d.limit === null || d.limit === undefined ? null : Number(d.limit),
      limitRemainingUsd:
        d.limit_remaining === null || d.limit_remaining === undefined
          ? null
          : Number(d.limit_remaining),
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(502).json({
      error: 'OPENROUTER_USAGE_ERROR',
      message: err.message || 'Unable to query OpenRouter usage.',
    });
  }
}
