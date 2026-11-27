import { jarvisGuard, setCorsHeaders } from '../lib/jarvis_guard.js';

export const SUPPORTED_AUDIO_FORMATS = new Set([
  'wav',
  'webm',
  'm4a',
  'aac',
  'mp3',
  'ogg',
  'flac',
  'mp4',
]);

const MIN_AUDIO_BASE64_CHARS = 1000; // ~750 bytes minimum to avoid billing empty taps

export function normalizeAudioFormat(rawFormat) {
  const cleaned = (rawFormat || 'wav')
    .toString()
    .trim()
    .toLowerCase()
    .replace(/^audio\//, '');
  if (cleaned === 'mp4a' || cleaned === 'x-m4a') return 'm4a';
  return cleaned;
}

export default async function handler(req, res) {
  setCorsHeaders(res, 'GET,OPTIONS,PATCH,DELETE,POST,PUT');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'METHOD_NOT_ALLOWED', message: 'Use POST.' });
  }

  let guard = null;
  try {
    const requestBody = req.body || {};
    const audioData = (requestBody.input_audio?.data || requestBody.base64Audio || '')
      .toString()
      .trim();
    const audioFormat = normalizeAudioFormat(
      requestBody.input_audio?.format || requestBody.format || 'wav'
    );

    if (!audioData) {
      return res.status(400).json({ error: 'Missing audio payload' });
    }

    if (!SUPPORTED_AUDIO_FORMATS.has(audioFormat)) {
      return res.status(400).json({
        error: 'UNSUPPORTED_AUDIO_FORMAT',
        message: `Unsupported audio format "${audioFormat}". Supported: wav, webm, m4a, aac, mp3, ogg, flac, mp4.`,
      });
    }

    if (audioData.length < MIN_AUDIO_BASE64_CHARS) {
      return res.status(200).json({ text: '', ttsGrant: null, skippedShortAudio: true });
    }

    guard = await jarvisGuard.authorize({ req, quotaType: 'transcribe' });
    if (!guard.ok) {
      return res.status(guard.status).json(guard.body);
    }

    const apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
    if (!apiKey) {
      await guard.rollback();
      return res.status(503).json({
        error: 'STT_NOT_CONFIGURED',
        message: 'OPENROUTER_API_KEY is not configured.',
      });
    }

    const payload = {
      model: requestBody.model || 'openai/whisper-large-v3-turbo',
      input_audio: {
        data: audioData,
        format: audioFormat,
      },
      ...(requestBody.language ? { language: requestBody.language } : {}),
      provider: {
        order: ['Groq', 'DeepInfra'],
        allow_fallbacks: true,
      },
    };

    const response = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://jamb-cbt.app',
        'X-Title': 'JAMB CBT AI Tutor',
      },
      body: JSON.stringify(payload),
    });

    const rawText = await response.text();
    if (!response.ok) {
      await guard.rollback();
      console.error('OpenRouter Transcription Error:', response.status, rawText);
      return res.status(response.status).json({ error: rawText });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      parsed = { text: rawText };
    }

    const text = (parsed.text || '').toString().trim();
    if (!text) {
      await guard.rollback();
      return res.status(200).json({ text: '', ttsGrant: null });
    }

    const ttsGrant = jarvisGuard.mintTtsGrant({
      deviceId: guard.deviceId,
      secretSalt: guard.secretSalt,
    });

    return res.status(200).json({
      text,
      ttsGrant,
      quota: {
        tier: guard.tier,
        voiceUsed: guard.quota.used,
        voiceLimit: guard.quota.limit,
        voiceRemaining: guard.quota.remaining,
      },
    });
  } catch (error) {
    if (guard?.ok && !res.headersSent) {
      await guard.rollback();
    }
    console.error('Emma Transcribe Error:', error);
    return res.status(500).json({
      error: 'Transcription failed: ' + (error.message || error),
    });
  }
}
