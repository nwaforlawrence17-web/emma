import { jarvisGuard, setCorsHeaders } from '../lib/jarvis_guard.js';

export const UNIFIED_MODEL = 'tencent/hy4-flash';
export const TEXT_MODEL = UNIFIED_MODEL;
export const VISION_MODEL = UNIFIED_MODEL;
export const DEFAULT_TEXT_REASONING_EFFORT = 'medium';
export const DEFAULT_VISION_REASONING_EFFORT = 'high';
const MAX_IMAGES_PER_REQUEST = 1;
const MAX_IMAGE_DATA_URL_CHARS = 360000; // ~200 KB JPEG base64 + data-URI headroom

export function buildChatPayload(requestBody = {}, messages = [], imageInfo = { hasImage: false }) {
  const hasImage = Boolean(imageInfo?.hasImage);
  const model = hasImage ? VISION_MODEL : TEXT_MODEL;
  const requestedEffort = String(requestBody?.reasoning_effort || '').trim();
  const effort = requestedEffort || (hasImage ? DEFAULT_VISION_REASONING_EFFORT : DEFAULT_TEXT_REASONING_EFFORT);
  const reasoningEnabled = effort !== 'none';

  // Reasoning tokens share OpenRouter's max_tokens budget, so allocate enough
  // headroom when thinking is enabled to avoid truncating the visible answer.
  const defaultMaxTokens = reasoningEnabled
    ? (hasImage ? 2048 : 1600)
    : (hasImage ? 750 : 600);

  return {
    model,
    messages,
    stream: true,
    max_tokens: requestBody?.max_tokens || defaultMaxTokens,
    reasoning: reasoningEnabled
      ? { effort, exclude: true }
      : { effort: 'none' },
  };
}

export function inspectMessagesForImages(messages) {
  if (!Array.isArray(messages)) {
    return { hasImage: false, imageCount: 0, oversized: false };
  }
  let imageCount = 0;
  let oversized = false;
  for (const msg of messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type === 'image_url') {
        const url = String(part?.image_url?.url || '').trim();
        if (url) {
          imageCount += 1;
          if (url.length > MAX_IMAGE_DATA_URL_CHARS) {
            oversized = true;
          }
        }
      }
    }
  }
  return {
    hasImage: imageCount > 0,
    imageCount,
    oversized,
  };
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
    const messages = Array.isArray(requestBody.messages) ? requestBody.messages : [];
    const imageInfo = inspectMessagesForImages(messages);

    if (imageInfo.imageCount > MAX_IMAGES_PER_REQUEST) {
      return res.status(400).json({
        error: 'TOO_MANY_IMAGES',
        message: 'Only 1 image per message is supported.',
      });
    }
    if (imageInfo.oversized) {
      return res.status(413).json({
        error: 'IMAGE_TOO_LARGE',
        message: 'Image must be compressed under 200 KB before upload.',
      });
    }

    guard = await jarvisGuard.authorize({
      req,
      quotaType: 'turn',
      hasImage: imageInfo.hasImage,
    });
    if (!guard.ok) {
      return res.status(guard.status).json(guard.body);
    }

    const apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
    if (!apiKey) {
      await guard.rollback();
      return res.status(503).json({
        error: 'LLM_NOT_CONFIGURED',
        message: 'OPENROUTER_API_KEY is not configured.',
      });
    }

    // Unified multimodal routing with reasoning mode -> Tencent Hy4 Flash
    const payload = buildChatPayload(requestBody, messages, imageInfo);

    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://jamb-cbt.app',
        'X-Title': 'JAMB CBT AI Tutor',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      await guard.rollback();
      const errorText = await response.text();
      console.error('OpenRouter API Error:', response.status, errorText);
      return res.status(response.status).json({ error: errorText });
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
    return res.status(500).json({
      error: "Emma's server is currently down: " + (error.message || error),
    });
  }
}
