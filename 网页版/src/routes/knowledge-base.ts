import { Router, type Response } from 'express';
import {
  KnowledgeBaseError,
  listKnowledgeBaseDirectories,
  retrieveKnowledgeBase,
} from '../services/knowledge-base.js';
import { agentAuth } from '../utils/agent-auth.js';
import { wrapAsync } from '../utils/async-handler.js';
import { log } from '../utils/logger.js';

export const knowledgeBaseRouter = Router();

// Same policy as the other local APIs: loopback passes, remote needs the bearer.
knowledgeBaseRouter.use(agentAuth);

function fail(res: Response, error: unknown): void {
  if (error instanceof KnowledgeBaseError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  log.warn('[kb] knowledge-base request failed', error);
  res.status(500).json({ error: '知识库处理失败，请稍后重试' });
}

/** POST /api/kb/directories — one directory level for the in-app folder chooser. */
knowledgeBaseRouter.post(
  '/api/kb/directories',
  wrapAsync(async (req, res) => {
    const { path: input } = (req.body ?? {}) as { path?: unknown };
    if (input !== undefined && (typeof input !== 'string' || input.length > 4096)) {
      res.status(400).json({ error: '目录地址无效' });
      return;
    }
    try {
      res.json(await listKnowledgeBaseDirectories(input));
    } catch (error) {
      fail(res, error);
    }
  })
);

/** POST /api/kb/retrieve — validate a folder, build its local index, and return excerpts. */
knowledgeBaseRouter.post(
  '/api/kb/retrieve',
  wrapAsync(async (req, res) => {
    const {
      path: folder,
      query,
      topK,
    } = (req.body ?? {}) as {
      path?: unknown;
      query?: unknown;
      topK?: unknown;
    };
    if (typeof folder !== 'string' || folder.trim() === '' || folder.length > 4096) {
      res.status(400).json({ error: '请选择有效的知识库文件夹' });
      return;
    }
    if (query !== undefined && (typeof query !== 'string' || query.length > 8_000)) {
      res.status(400).json({ error: '知识库查询内容无效' });
      return;
    }
    if (
      topK !== undefined &&
      (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > 8)
    ) {
      res.status(400).json({ error: '知识库片段数量无效' });
      return;
    }
    try {
      res.json(await retrieveKnowledgeBase({ path: folder, query, topK }));
    } catch (error) {
      fail(res, error);
    }
  })
);
