import { validProvider } from '../services/web-retrieval.js';
import { Router } from 'express';
import { createChatAdmission } from '../middleware/chat-admission.js';
import { runChatPipeline } from '../services/chat-pipeline.js';
import { normalizeApiFormat } from '../providers/credentials.js';
import type { ChatRequest, ImageInput } from '../types.js';
import { assertUrlAllowedWithPin } from '../utils/outbound.js';
import { sanitizeErrorMessage } from '../utils/abort.js';
import { createRequestAbort, initSSE } from '../utils/sse.js';
import { agentAuth } from '../utils/agent-auth.js';
import { log } from '../utils/logger.js';
import { wrapAsync } from '../utils/async-handler.js';
import {
  isApiKey,
  isContextWindow,
  isModelId,
  isPersonalization,
  isProviderBaseUrl,
  isResearchDepth,
  isSearchApiKey,
  isThinkingDepth,
  isToolSettings,
  isValidMessageList,
  MAX_IMAGES,
  MAX_TOTAL_IMAGE_CHARS,
  normalizeClarifications,
  normalizeImage,
  normalizeRetrievedBlocks,
  normalizeTextAttachments,
} from '../utils/validation.js';

const handleChat = wrapAsync(async (req, res) => {
  const body = (req.body ?? {}) as Partial<ChatRequest>;

  if (!isValidMessageList(body.messages)) {
    res.status(400).json({ error: 'messages must be a non-empty array of valid messages' });
    return;
  }
  if (!isThinkingDepth(body.thinkingDepth) || !isModelId(body.model)) {
    res.status(400).json({ error: 'invalid thinkingDepth or model' });
    return;
  }
  if (!isProviderBaseUrl(body.baseUrl) || !isApiKey(body.apiKey)) {
    res.status(400).json({ error: 'invalid provider configuration' });
    return;
  }
  // The provider's wire dialect, when the client sends one. A value this build
  // cannot chat over is refused here; the pipeline refuses the URL-shaped
  // signal (`/v1/messages`, `/responses`) as well, so a client that predates
  // this field is covered too.
  const apiFormat = normalizeApiFormat(body.apiFormat);
  if (body.apiFormat !== undefined && !apiFormat) {
    res.status(400).json({ error: 'invalid api format' });
    return;
  }
  if (!isPersonalization(body.personalization)) {
    res.status(400).json({ error: 'invalid personalization settings' });
    return;
  }
  if (!isSearchApiKey(body.searchApiKey) || !validProvider(body.searchProvider)) {
    res.status(400).json({ error: 'invalid search configuration' });
    return;
  }
  if (!isContextWindow(body.contextWindow)) {
    res.status(400).json({ error: 'invalid context window' });
    return;
  }
  if (!isToolSettings(body.toolSettings)) {
    res.status(400).json({ error: 'invalid tool settings' });
    return;
  }
  if (!isResearchDepth(body.researchDepth)) {
    res.status(400).json({ error: 'invalid research depth' });
    return;
  }
  const clarifications = normalizeClarifications(body.clarifications);
  if (!clarifications) {
    res.status(400).json({ error: 'invalid clarifications' });
    return;
  }
  const attachments = normalizeTextAttachments(body.attachments);
  if (!attachments) {
    res.status(400).json({ error: 'invalid text attachments' });
    return;
  }
  const retrieved = normalizeRetrievedBlocks(body.retrieved);
  if (!retrieved) {
    res.status(400).json({ error: 'invalid retrieved blocks' });
    return;
  }

  // Accept one bounded inline clip. Never forward a client-supplied remote URL.
  const video = body.video;
  if (video !== undefined) {
    if (
      !video ||
      !['video/mp4', 'video/webm'].includes(video.mimeType) ||
      typeof video.data !== 'string' ||
      !video.data ||
      video.data.length % 4 !== 0
    ) {
      res.status(400).json({ error: 'invalid video payload' });
      return;
    }
    if (Buffer.byteLength(video.data, 'base64') > 10 * 1024 * 1024) {
      res.status(413).json({ error: 'video exceeds 10 MB' });
      return;
    }
    if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(video.data)) {
      res.status(400).json({ error: 'invalid video data' });
      return;
    }
  }

  const images: ImageInput[] = [];
  if (Array.isArray(body.images)) {
    for (const img of body.images) {
      const normalized = normalizeImage(img);
      if (!normalized) {
        res.status(400).json({ error: 'invalid image payload' });
        return;
      }
      images.push(normalized);
    }
  }
  if (
    images.length > MAX_IMAGES ||
    images.reduce((sum, image) => sum + image.data.length, 0) > MAX_TOTAL_IMAGE_CHARS
  ) {
    res.status(413).json({ error: 'too many or too-large images' });
    return;
  }

  const gate = await assertUrlAllowedWithPin(body.baseUrl ?? '');
  if (gate.error) {
    res.status(400).json({ error: gate.error });
    return;
  }

  // Only switch to SSE after all synchronous validation has passed, so
  // malformed requests stay ordinary JSON 4xx responses.
  const controller = createRequestAbort(req, res);
  // A backpressure drop closes the response without a client 'close' event
  // the abort helper can see — cancel the upstream explicitly.
  const sendEvent = initSSE(res, { onBackpressureDrop: () => controller.abort() });

  try {
    await runChatPipeline({
      messages: body.messages,
      images,
      video,
      thinkingDepth: body.thinkingDepth,
      model: body.model,
      personalization: body.personalization,
      attachments,
      retrieved,
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
      apiFormat,
      signal: controller.signal,
      sendEvent,
      dispatcher: gate.dispatcher,
      forceSearch: body.forceSearch === true,
      // 缺省视为开启，旧客户端（无该字段）行为不变。
      searchEnabled: body.searchEnabled !== false,
      searchApiKey: body.searchProvider === 'bing' ? undefined : body.searchApiKey || undefined,
      searchProvider: body.searchProvider,
      deepResearch: body.deepResearch === true,
      toolsEnabled: body.toolSettings?.toolsEnabled === true,
      researchDepth: body.researchDepth,
      clarifications,
      supportsVision: body.supportsVision === true,
      contextWindow: body.contextWindow,
    });
  } catch (err) {
    if (!controller.signal.aborted) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      log.warn('chat pipeline failed', err);
      // The request's own keys may be arbitrary custom-gateway strings with no
      // recognizable prefix; pass them as literal secrets so an upstream error
      // echoing them can never reach the browser in clear text.
      const knownSecrets = [body.apiKey, body.searchApiKey].filter(
        (secret): secret is string => typeof secret === 'string' && secret.length > 0
      );
      sendEvent('error', { message: sanitizeErrorMessage(msg, 500, knownSecrets) });
      // Terminate the stream explicitly so clients don't hang waiting for `done`.
      sendEvent('done', { aborted: false, error: true });
    } else {
      sendEvent('done', { aborted: true });
    }
    try {
      (res as unknown as { flush?: () => void }).flush?.();
    } catch {
      // ignore — no compression middleware in the default stack
    }
  }

  if (!res.writableEnded) res.end();
});

// Each app instance owns a FIFO queue. Only requests matching the chat route
// can take one of its slots.
export function createChatRouter() {
  const router = Router();
  router.use(agentAuth);
  router.post('/api/chat', createChatAdmission(), handleChat);
  return router;
}
