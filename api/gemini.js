import { jarvisGuard, setCorsHeaders } from '../lib/jarvis_guard.js';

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
    guard = await jarvisGuard.authorize({ req, quotaType: 'turn' });
    if (!guard.ok) {
      return res.status(guard.status).json(guard.body);
    }

    const apiKey = process.env.GEMINI_API_KEY ? process.env.GEMINI_API_KEY.trim() : '';
    if (!apiKey) {
      await guard.rollback();
      return res.status(503).json({
        error: 'GEMINI_NOT_CONFIGURED',
        message: 'GEMINI_API_KEY is not configured.',
      });
    }

    const requestBody = req.body || {};
    const model = requestBody.model || 'gemini-2.5-flash-lite';

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody.payload),
      }
    );

    if (!response.ok) {
      await guard.rollback();
      const text = await response.text();
      return res.status(500).json({ error: text });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    for await (const chunk of response.body) {
      res.write(chunk);
    }
    res.end();
  } catch (error) {
    if (guard?.ok && !res.headersSent) {
      await guard.rollback();
    }
    console.error('Emma Proxy Error:', error);
    return res.status(500).json({ error: "Emma's server is currently down." });
  }
}
