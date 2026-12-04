import { jarvisGuard, setCorsHeaders } from '../lib/jarvis_guard.js';

export const UNIFIED_MODEL = 'tencent/hy4-flash';
export const TEXT_MODEL = UNIFIED_MODEL;
export const VISION_MODEL = UNIFIED_MODEL;
export const DEFAULT_TEXT_REASONING_EFFORT = 'none';
export const DEFAULT_VISION_REASONING_EFFORT = 'high';
const MAX_IMAGES_PER_REQUEST = 1;
const MAX_IMAGE_DATA_URL_CHARS = 360000; // ~200 KB JPEG base64 + data-URI headroom

export function buildChatPayload(
  requestBody = {},
  messages = [],
  imageInfo = { hasImage: false },
  policy = null
) {
  const hasImage = Boolean(imageInfo?.hasImage);
  const isVoiceMode = Boolean(requestBody?.voiceMode);
  const isExaminerMode = Boolean(requestBody?.examinerMode);
  const model = hasImage ? VISION_MODEL : TEXT_MODEL;

  let effort;
  let reasoningEnabled;
  let defaultMaxTokens;
  let maxTokens;

  // Chief Examiner compares rubric/marking points against student answers at maximum speed
  // with reasoning disabled regardless of Boost tier or attached working sheets.
  if (isExaminerMode) {
    effort = 'none';
    reasoningEnabled = false;
    const requestedMax = Number(requestBody?.max_tokens);
    maxTokens =
      Number.isFinite(requestedMax) && requestedMax > 0
        ? Math.min(requestedMax, 4096)
        : 4096;
  } else if (isVoiceMode) {
    effort = 'none';
    reasoningEnabled = false;
    const requestedMax = Number(requestBody?.max_tokens);
    maxTokens =
      Number.isFinite(requestedMax) && requestedMax > 0
        ? Math.min(requestedMax, 600)
        : 350;
  } else if (policy && typeof policy === 'object') {
    if (hasImage) {
      effort = String(policy.imageReasoningEffort || DEFAULT_VISION_REASONING_EFFORT).trim();
      reasoningEnabled = effort !== 'none';
      maxTokens = Number(policy.imageMaxTokens || 4096);
    } else if (policy.thinkingAllowed) {
      const requestedEffort = String(requestBody?.reasoning_effort || '').trim().toLowerCase();
      if (requestedEffort === 'none') {
        effort = 'none';
        reasoningEnabled = false;
        maxTokens = 600;
      } else {
        effort = String(policy.textReasoningEffort || 'medium').trim();
        reasoningEnabled = effort !== 'none';
        maxTokens = Number(policy.textMaxTokens || 2500);
      }
    } else {
      effort = 'none';
      reasoningEnabled = false;
      maxTokens = Number(policy.textMaxTokens || 600);
    }
  } else {
    const requestedEffort = String(requestBody?.reasoning_effort || '').trim();
    effort =
      requestedEffort || (hasImage ? DEFAULT_VISION_REASONING_EFFORT : DEFAULT_TEXT_REASONING_EFFORT);
    reasoningEnabled = effort !== 'none';
    defaultMaxTokens = reasoningEnabled ? (hasImage ? 4096 : 2048) : hasImage ? 750 : 600;
    maxTokens = requestBody?.max_tokens || defaultMaxTokens;
  }

  return {
    model,
    messages,
    stream: true,
    max_tokens: maxTokens,
    reasoning: reasoningEnabled ? { effort, exclude: true } : { effort: 'none' },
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

export function isSingleCharRepetitionSpam(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  if (!compact) return false;
  if (/(\S)\1{59,}/u.test(compact)) {
    return true;
  }
  if (compact.length >= 60) {
    const counts = new Map();
    let maxCount = 0;
    for (const ch of compact) {
      const next = (counts.get(ch) || 0) + 1;
      counts.set(ch, next);
      if (next > maxCount) maxCount = next;
    }
    if (maxCount / compact.length >= 0.9) {
      return true;
    }
  }
  return false;
}

export function hasSingleCharSpamInMessages(messages) {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (msg?.role !== 'user') continue;
    if (typeof msg?.content === 'string') {
      if (isSingleCharRepetitionSpam(msg.content)) return true;
    } else if (Array.isArray(msg?.content)) {
      for (const part of msg.content) {
        if (part?.type === 'text' && isSingleCharRepetitionSpam(part?.text)) {
          return true;
        }
      }
    }
  }
  return false;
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

    if (requestBody?.examinerMode && hasSingleCharSpamInMessages(messages)) {
      return res.status(400).json({
        error: 'SPAM_INPUT_REJECTED',
        message: 'Answer appears to repeat a single character continuously. Please enter a real answer.',
      });
    }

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

    // Unified multimodal routing with tier-aware reasoning policy -> Tencent Hy4 Flash
    const payload = buildChatPayload(requestBody, messages, imageInfo, guard);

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
