import { jarvisGuard, setCorsHeaders } from '../lib/jarvis_guard.js';

const ALLOWED_VOICES = new Set([
  'af_bella',
  'af_sarah',
  'bf_emma',
  'am_adam',
  'am_michael',
  'bm_george',
]);

export default async function handler(req, res) {
  setCorsHeaders(res, 'GET,OPTIONS,POST');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'METHOD_NOT_ALLOWED', message: 'Use GET or POST.' });
  }

  let guard = null;
  try {
    const source = req.method === 'GET' ? req.query || {} : req.body || {};
    const statusFlag = String(source.status ?? '').trim().toLowerCase();
    if (statusFlag === '1' || statusFlag === 'true') {
      const statusGuard = await jarvisGuard.authorize({
        req,
        quotaType: 'status',
      });
      if (!statusGuard.ok) {
        return res.status(statusGuard.status).json(statusGuard.body);
      }
      return res.status(200).json(statusGuard.body);
    }

    const rawText = (source.text || source.input || '').toString().trim();
    const rawVoice = (source.voice || 'af_bella').toString().trim();
    const format = source.format === 'pcm' ? 'pcm' : 'mp3';

    if (!rawText) {
      return res.status(400).json({ error: 'Missing text parameter' });
    }

    const voice = ALLOWED_VOICES.has(rawVoice) ? rawVoice : 'af_bella';
    const input = rawText.length > 2500 ? rawText.slice(0, 2500) : rawText;

    guard = await jarvisGuard.authorize({
      req,
      quotaType: 'tts',
      textLength: input.length,
    });
    if (!guard.ok) {
      return res.status(guard.status).json(guard.body);
    }

    const apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
    if (!apiKey) {
      await guard.rollback();
      return res.status(503).json({
        error: 'TTS_NOT_CONFIGURED',
        message: 'OPENROUTER_API_KEY is not configured.',
      });
    }

    const response = await fetch('https://openrouter.ai/api/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://jamb-cbt.app',
        'X-Title': 'JAMB CBT AI Tutor',
      },
      body: JSON.stringify({
        model: 'hexgrad/kokoro-82m',
        input,
        voice,
        response_format: format,
      }),
    });

    if (!response.ok) {
      await guard.rollback();
      const errorText = await response.text();
      console.error('OpenRouter TTS Error:', response.status, errorText);
      return res.status(response.status).json({ error: errorText });
    }

    const contentType = response.headers.get('content-type') || 'audio/mpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');

    if (response.body) {
      for await (const chunk of response.body) {
        res.write(chunk);
      }
      return res.end();
    }

    const arrayBuffer = await response.arrayBuffer();
    return res.status(200).send(Buffer.from(arrayBuffer));
  } catch (error) {
    if (guard?.ok && !res.headersSent) {
      await guard.rollback();
    }
    console.error('Emma TTS Error:', error);
    return res.status(500).json({ error: 'TTS failed: ' + (error.message || error) });
  }
}
