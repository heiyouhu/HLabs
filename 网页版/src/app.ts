import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createChatRouter } from './routes/chat.js';
import { healthRouter } from './routes/health.js';
import { providersRouter } from './routes/providers.js';
import { embeddingsRouter } from './routes/embeddings.js';
import { knowledgeBaseRouter } from './routes/knowledge-base.js';
import { pricingRouter } from './routes/pricing.js';
import { memoryRouter } from './routes/memory.js';
import { titleRouter } from './routes/title.js';
import { researchRouter } from './routes/research.js';
import { dshRouter } from './routes/dsh.js';
import { deviceRouter, resolveLocalModel } from './routes/device.js';
import { createSyncRouter } from './routes/sync.js';
import { getSyncStore, type SyncStore } from './services/sync-store.js';
import { installBuiltinTools } from './services/tools/builtin/index.js';
import { readFileSync } from 'node:fs';
import { log } from './utils/logger.js';
import { rateLimit } from './utils/rate-limit.js';
import { agentAuth, isAgentAuthorized } from './utils/agent-auth.js';
import {
  buildAssetVersions,
  buildAssetVersionsAsync,
  isImmutableAssetRequest,
  type AssetVersionIndex,
} from './utils/asset-version.js';
import { escapeAttr } from './utils/text.js';
// Re-exported unchanged: these moved to middleware/http-guards.ts but are part of
// app.ts's public surface — server.ts imports isAllowedHost from here, and the
// host/origin guard tests import the rest. Dropping one is invisible inside this
// file and only surfaces as a runtime failure in its importer.
export {
  isAllowedHost,
  isAllowedHostWithPolicy,
  originAllowed,
  originGuard,
} from './middleware/http-guards.js';
import {
  createHostGuard,
  originAllowed,
  originGuard,
  readHostPolicy,
} from './middleware/http-guards.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Stand-in app shell for a server whose `public/` directory is missing or
 * unreadable.
 *
 * The alternative was refusing to boot, which is indistinguishable from a dead
 * app: the desktop shell has nothing to show and the user gets no window, no
 * message and no clue. Serving this instead keeps `/api/health` reachable and
 * tells whoever opens the page exactly which path to fix.
 */
function missingAssetsPage(publicDir: string, detail: string): string {
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '<title>HLabs — 前端资源缺失</title></head>',
    '<body style="font-family:system-ui,-apple-system,sans-serif;max-width:44rem;margin:4rem auto;padding:0 1.5rem;line-height:1.7;color:#111">',
    '<h1 style="font-size:1.35rem">HLabs 服务已启动，但前端资源读不到</h1>',
    `<p>服务端无法读取 <code>${escapeAttr(publicDir)}</code> 下的 <code>index.html</code>。</p>`,
    `<p style="color:#666;font-size:.9rem">${escapeAttr(detail)}</p>`,
    '<p>常见原因：安装包缺少 <code>public/</code>；或 <code>npm run sync:server</code> 只同步了一半。</p>',
    '<p>接口本身仍然可用：<a href="/api/health">/api/health</a></p>',
    '</body></html>',
  ].join('');
}

/** Body limit large enough for base64 images (validated again per field). */
const JSON_BODY_LIMIT = '50mb';

/** Sync payload ceiling, pinned to the store's own per-push budget (25 MiB).
 *  This parser is the outermost gate and therefore has to be the tightest one:
 *  it is the only layer that refuses a chunked body while it still streams in,
 *  so everything it admits is buffered whole, parsed, and handed to the store's
 *  synchronous `JSON.stringify`. Sitting above the store budget only buys a
 *  larger buffer for a body the store drops anyway. */
const SYNC_BODY_LIMIT = '25mb';

interface RouteLayerLike {
  route?: { path: string; methods: Record<string, boolean> };
}

/**
 * Allowed HTTP methods per exact `/api/...` route path, read straight from the
 * routers' own Express Route layers. A hand-maintained list drifts the moment a
 * route is added, removed or re-verbed; deriving from `route.methods` (and
 * merging multi-verb paths) keeps the 405 answers and case-exactness guard in
 * lockstep with what actually matches a request.
 */
function collectApiRouteTable(routers: readonly express.RequestHandler[]): Map<string, string[]> {
  const table = new Map<string, string[]>();
  const layers = routers.flatMap(
    (router) => (router as unknown as { stack: RouteLayerLike[] }).stack
  );
  for (const layer of layers) {
    if (!layer.route) continue;
    const { path, methods: methodFlags } = layer.route;
    const methods = Object.keys(methodFlags).map((m) => m.toUpperCase());
    // Express auto-registers HEAD for every GET route; the 405 Allow header
    // must agree with the OPTIONS response (which lists both).
    if (methods.includes('GET') && !methods.includes('HEAD')) {
      methods.splice(methods.indexOf('GET') + 1, 0, 'HEAD');
    }
    const existing = table.get(path) ?? [];
    table.set(path, Array.from(new Set([...existing, ...methods])));
  }
  return table;
}

export function createApp(options: { syncStore?: SyncStore; publicDir?: string } = {}) {
  const app = express();
  // Built-in tools live in the process-wide registry. Installing here (rather
  // than lazily inside the chat route) means a duplicate-name bug surfaces at
  // boot instead of in the middle of a user's turn.
  installBuiltinTools();
  // Routing case sensitivity is what the host/origin guards assume. Express
  // defaults to case-INsensitive matching, so `/API/foo` reached the routers
  // while guards comparing `/api` skipped their checks entirely.
  app.set('case sensitive routing', true);

  /**
   * Reject case variants of the API/harness prefixes outright.
   *
   * `app.set('case sensitive routing', true)` only covers the app's own router:
   * every `Router()` created in `routes/*.ts` keeps its OWN default of
   * case-insensitive matching. Checking the `/api` and `/harness` prefix case
   * here plus matching local route paths case-sensitively (below) keeps the
   * guard, the limiter and the routers in agreement on where the API lives.
   *
   * Only the PREFIX is checked here. Comparing the full path
   * against its lowercase form also 404'd camelCase harness RPC routes
   * underneath it (`/api/llm/listProviders`, `/api/session/modelCatalog`) that
   * the embedded harness proxies. Exact-case checks apply to HLabs' own local
   * routes, whose paths are all lowercase.
   */
  app.use((req, res, next) => {
    const p = req.path;
    const lower = p.toLowerCase();
    const prefixed =
      lower === '/api' ||
      lower.startsWith('/api/') ||
      lower === '/harness' ||
      lower.startsWith('/harness/');
    if (prefixed) {
      const prefix = lower.startsWith('/api') ? '/api' : '/harness';
      if (p.slice(0, prefix.length) !== prefix) {
        res.status(404).type('text').send('Not found');
        return;
      }
    }
    next();
  });

  app.disable('x-powered-by');
  app.use(createHostGuard(readHostPolicy()));

  // Injectable so tests can exercise the "assets are missing" path (a broken
  // packaging step) without touching the real public/ directory.
  const publicDir = options.publicDir ?? path.resolve(__dirname, '..', 'public');
  let faviconCache: Buffer | null = null;
  try {
    faviconCache = readFileSync(path.join(publicDir, 'assets', 'logo.png'));
  } catch {
    faviconCache = null;
  }

  // ── Harness 分支：127.0.0.1:3001/harness → 透传至嵌入式 DSH（同源分支，无需单独站点）
  // 挂在最前，绕过 originGuard/JSON 解析，保持原始流透传
  const proxyToHarness = createHarnessProxy({ faviconCache });

  const harnessAuth: express.RequestHandler = (req, res, next) => {
    if (!isAgentAuthorized(req)) {
      // Code mode is entered by navigating to /harness/, and a top-level
      // navigation cannot carry an Authorization header — so with
      // HLABS_ALLOW_REMOTE=1 (and no HLABS_TRUST_LOOPBACK) even the machine
      // running the server gets this page instead of the app. Say which switch
      // is responsible; a bare {"error":"Unauthorized"} page gave no clue.
      res.status(401).json({
        error: 'Unauthorized',
        hint:
          'Code mode loads /harness/ as a page navigation, which cannot send a bearer token. ' +
          'Unset HLABS_ALLOW_REMOTE, or set HLABS_TRUST_LOOPBACK=1 and reach the server without ' +
          'a reverse proxy (forwarded requests always need the token).',
      });
      return;
    }
    next();
  };

  // /harness 分支整体游离在中间件栈之外（原始流透传不能过 express.json /
  // originGuard），因此鉴权之外的两道防线在此就地补齐：
  // 1) Origin==Host（浏览器跨站请求带 Origin 且不同源即 403；无 Origin 的
  //    curl/顶层导航放行，与 WS 侧 server.ts 同语义）
  // 2) 与 /api 同款限流（此前误挂在透传之后——透传从不 next()，永远不可达）
  const harnessSameOrigin: express.RequestHandler = (req, res, next) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (!origin || originAllowed(req)) {
      next();
      return;
    }
    res.status(403).json({ error: 'Forbidden origin' });
  };
  const harnessLimiter = rateLimit();
  app.use('/harness', harnessAuth, harnessSameOrigin, harnessLimiter, (req, res) => {
    const raw = (req.originalUrl || req.url).replace(/^\/harness(?=\/|$)/, '') || '/';
    proxyToHarness(req, res, raw);
  });

  // 根路径 favicon 兜底：HLabs 与 Harness 均使用同一原子 logo，避免浏览器回退到 404 显地球
  app.get('/favicon.ico', (_req, res) => {
    if (faviconCache) {
      res.setHeader('content-type', 'image/png');
      res.setHeader('cache-control', 'public, max-age=31536000, immutable');
      res.send(faviconCache);
    } else res.status(404).end();
  });
  app.get('/favicon.svg', (_req, res) => {
    if (faviconCache) {
      res.setHeader('content-type', 'image/png');
      res.setHeader('cache-control', 'public, max-age=31536000, immutable');
      res.send(faviconCache);
    } else res.status(404).end();
  });

  // Harness 资产（绝对路径 /plugins/* 等）与分支 /harness 共享同一回环服务：
  // 1) 显式命中直接透传（不依赖 Referer，兼容严格 Referrer-Policy 或直接访问）
  // 2) 其余未知路径若 Referer 含 /harness 则视为 Harness 发起，亦透传
  //
  // Everything below runs BEFORE originGuard and the routers, so any request it
  // answers never reaches them. That is why the passthrough carries its own
  // limiter: the `/api` limiter is mounted much later and is simply unreachable
  // for a request this branch proxies (it never calls next()).
  const passthroughLimiter = rateLimit();
  const isHarnessAssetPath = (p: string) =>
    p.startsWith('/plugins/') ||
    p.startsWith('/_next/') ||
    p === '/manifest.webmanifest' ||
    p === '/favicon.svg' ||
    // HLabs 自身仅有 /assets/logo.png，其余 /assets/index-*、vendor-* 均为 Harness
    (p.startsWith('/assets/') && !p.endsWith('/logo.png'));
  // Every HLabs-owned /api path. This list is a routing allowlist, not just a
  // convenience: the harness-asset passthrough below runs BEFORE originGuard and
  // the routers and forwards anything carrying a `/harness` Referer to the
  // embedded Harness. A path missing here is therefore *shadowed* by that proxy —
  // `/api/sync` was, which made the whole sync API unreachable for any request
  // the harness had referred.
  // Lowercased for the same reason originGuard is: a `/API/...` request must not
  // be judged by a different rule than the router that serves it.
  const isHlabsApi = (rawPath: string) => {
    const p = rawPath.toLowerCase();
    return (
      p === '/api/dsh' ||
      p.startsWith('/api/dsh/') ||
      p === '/api/chat' ||
      p.startsWith('/api/chat/') ||
      p === '/api/providers' ||
      p.startsWith('/api/providers/') ||
      p === '/api/memory' ||
      p.startsWith('/api/memory/') ||
      p === '/api/title' ||
      p.startsWith('/api/title/') ||
      p === '/api/research' ||
      p.startsWith('/api/research/') ||
      p === '/api/embeddings' ||
      p.startsWith('/api/embeddings/') ||
      p === '/api/pricing' ||
      p.startsWith('/api/pricing/') ||
      p === '/api/sync' ||
      p.startsWith('/api/sync/') ||
      p === '/api/health' ||
      p.startsWith('/api/health/')
    );
  };
  /**
   * Passthrough for one harness-originated request: rate-limit, then the same
   * bearer + Origin chain the /harness mount uses.
   *
   * The limiter has to live here rather than on the `/api` mount further down:
   * this branch answers the request outright and never calls next(), so a
   * limiter mounted later can never fire for anything it proxies.
   */
  const passthroughToHarness = (req: express.Request, res: express.Response, raw: string): void => {
    passthroughLimiter(req, res, () => {
      if (!isAgentAuthorized(req)) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      if (origin && !originAllowed(req)) {
        res.status(403).json({ error: 'Forbidden origin' });
        return;
      }
      proxyToHarness(req, res, raw);
    });
  };

  app.use((req, _res, next) => {
    if (req.path.startsWith('/harness')) return next();
    const res = _res as express.Response;
    const referer = (req.headers.referer || req.headers.referrer) as string | undefined;
    const refererIsHarness = typeof referer === 'string' && referer.includes('/harness');
    if (isHarnessAssetPath(req.path)) {
      passthroughToHarness(req, res, req.originalUrl || req.url);
      return;
    }
    if (refererIsHarness) {
      // Referer 分支额外透传 harness 页面发起的 /api/* RPC；/assets/logo.png
      // 属于 HLabs 本地静态，回落 next() 交给 express.static
      //
      // /open-in-app/* belongs to the harness too, and it is NOT under /api: the
      // `open-in-app` host plugin registers `GET /open-in-app/apps`, its icon
      // prefix and `POST /open-in-app/open` at the top level. Without them here
      // the harness's "open in…" menu 404'd — the request fell past this branch
      // into HLabs's own 404, and the panel silently came up empty.
      const harnessAsset =
        isHarnessAssetPath(req.path) ||
        req.path.startsWith('/api/') ||
        req.path.startsWith('/plugins/') ||
        req.path.startsWith('/open-in-app/');
      if (harnessAsset) {
        if (isHlabsApi(req.path)) return next();
        passthroughToHarness(req, res, req.originalUrl || req.url);
        return;
      }
    }
    next();
  });

  app.use(originGuard);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'"
    );
    next();
  });
  // Rate limit before body parsing so oversized payloads cannot bypass it.
  // (/harness has its own limiter wired into its auth chain above — mounting
  // one here can never fire because the passthrough never calls next().)
  const apiLimiter = rateLimit();
  app.use('/api', apiLimiter);
  // Auth before the parsers. Every router mounts the same `agentAuth`, but they
  // are mounted at the very bottom of this file — so an unauthenticated request
  // used to be buffered and `JSON.parse`d in full before any of them saw it, and
  // a 30 MB body with no token cost the same as one with a token (measured:
  // 401 after 41ms and the whole body read, against 5ms for a header-only 413).
  // The routers' own copy stays: it is idempotent, and a route should not depend
  // on where its guard happens to be mounted.
  const apiRouters: express.RequestHandler[] = [
    deviceRouter,
    healthRouter,
    providersRouter,
    embeddingsRouter,
    knowledgeBaseRouter,
    pricingRouter,
    memoryRouter,
    titleRouter,
    researchRouter,
    createChatRouter(),
    dshRouter,
    createSyncRouter(options.syncStore ?? getSyncStore()),
  ];
  const apiRouteTable = collectApiRouteTable(apiRouters);
  const lowerCaseApiPaths = new Set(
    Array.from(apiRouteTable.keys(), (routePath) => routePath.toLowerCase())
  );

  app.use('/api', agentAuth);
  // Sub-routers (`Router()`) are case-insensitive by default even with
  // `case sensitive routing` on the app: without this guard `/api/HEALTH` and
  // `/api/Chat` still executed the lowercase routes while the 405 table and
  // body-size selection judged a different path. Reject case variants of local
  // API route paths with 404 so every layer agrees on exact route identity.
  // Runs after agentAuth so unknown/case-variant paths stay fail-closed (401)
  // to unauthenticated remote clients, like every other /api path.
  app.use('/api', (req, res, next) => {
    const full = req.baseUrl + req.path;
    const apiPath = full.endsWith('/') ? full.slice(0, -1) : full;
    if (apiRouteTable.has(apiPath)) {
      next();
      return;
    }
    if (lowerCaseApiPaths.has(apiPath.toLowerCase())) {
      res.status(404).json({ error: 'API route not found' });
      return;
    }
    next();
  });
  // Small-API body guard: only /api/chat needs 50mb (base64 images), and only
  // chat/sync get parsers above 1mb. Mounting a 1mb parser first means an
  // oversized JSON body is rejected *while it is being read*, which caps what
  // is buffered — a chunked request cannot hand express.json the full 50mb.
  // Path identity uses `baseUrl + path` (query stripped, exact case, matching
  // Express routing), not raw `originalUrl` which can be an absolute URI.
  const smallJson = express.json({ limit: '1mb' });
  const syncJson = express.json({ limit: SYNC_BODY_LIMIT });
  const chatJson = express.json({ limit: JSON_BODY_LIMIT });
  app.use('/api', (req, res, next) => {
    const full = req.baseUrl + req.path;
    const apiPath = full.endsWith('/') ? full.slice(0, -1) : full;
    if (apiPath === '/api/chat') {
      chatJson(req, res, next);
      return;
    }
    if (apiPath === '/api/sync' || apiPath.startsWith('/api/sync/')) {
      syncJson(req, res, next);
      return;
    }
    smallJson(req, res, next);
  });

  // 构建并缓存，开发环境/文件变更时自动重建，避免“改了 public 刷新无效果”需重启
  //
  // A missing or unreadable public/index.html used to throw straight out of
  // createApp(), so the whole server refused to boot: the desktop shell then
  // showed nothing at all — no window, no error, just "double-click does
  // nothing". Degrade instead, and serve a page that names the real problem.
  let cachedAssets: AssetVersionIndex;
  try {
    cachedAssets = buildAssetVersions(publicDir);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log.error(`cannot read the web assets from ${publicDir}: ${detail}`);
    cachedAssets = {
      indexHtml: missingAssetsPage(publicDir, detail),
      versions: new Map(),
    };
  }
  let cachedAt = Date.now();
  let assetRebuildInFlight = false;
  const getAssets = () => {
    // 生产环境缓存 5s，开发环境 1s TTL。过期后第一个请求先用旧值立即返回，
    // 重建以 fire-and-forget 异步完成——同步 IO 曾在请求路径上每 TTL
    // 阻塞事件循环 10-50ms。
    const isProd = process.env.NODE_ENV === 'production';
    const ttl = isProd ? 5000 : 1000;
    if (!assetRebuildInFlight && Date.now() - cachedAt > ttl) {
      assetRebuildInFlight = true;
      buildAssetVersionsAsync(publicDir)
        .then((built) => {
          cachedAssets = built;
          cachedAt = Date.now();
        })
        .catch(() => {
          // 构建失败保持旧缓存，避免 500
        })
        .finally(() => {
          assetRebuildInFlight = false;
        });
    }
    return cachedAssets;
  };

  /**
   * The app-shell path this request asks for, or null when it asks for none.
   *
   * The comparison has to run on the path `express.static` will resolve, not on
   * the literal `req.path`: the static layer decodes and resolves `.` segments
   * and repeated slashes, so `/./`, `//`, `/%2e/` and their `/index.html` forms
   * slipped past the old literal check and were answered from the raw
   * `public/index.html` on disk — `Cache-Control: public, max-age=0` and the
   * hand-written `?v=` numbers, instead of the content hashes and `no-cache`
   * this branch promises. Traversal-shaped paths stay with the static layer (it
   * answers 404) rather than being folded onto the shell.
   */
  const shellRoutePath = (rawPath: string): string | null => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      return null; // malformed percent-encoding is not a shell route
    }
    if (decoded.split('/').includes('..')) return null;
    return path.posix.normalize(decoded);
  };

  // App shell with per-request content-hash asset versions. Registered before
  // express.static so "/", "/index.html" and conversation routes always get
  // the injected versions plus no-cache — never a stale static copy.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    const shellPath = shellRoutePath(req.path);
    if (
      shellPath !== null &&
      (shellPath === '/' ||
        shellPath === '/index.html' ||
        shellPath === '/library' ||
        /^\/c\/[^/]+$/.test(shellPath))
    ) {
      res.set('Cache-Control', 'no-cache');
      res.type('html').send(getAssets().indexHtml);
      return;
    }
    next();
  });

  // URLs whose ?v= matches the current content hash never change for this
  // process — cache them immutably. Everything else keeps static defaults.
  // Re-evaluated per request so a freshly-written public/ file is immediately
  // considered immutable at its new hash.
  app.use((req, res, next) => {
    if (isImmutableAssetRequest(req.path, req.query.v, getAssets().versions)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
    next();
  });
  // `index: false` so a directory request can never fall back to the raw
  // index.html on disk: the shell branch above is the only thing allowed to
  // serve that file, and it is the one that injects the content hashes.
  app.use(express.static(publicDir, { index: false }));

  // Every router below serves `/api/...` only, but each mounts its own pathless
  // `agentAuth` — so a remote client asking for a path no route serves (a typo,
  // a missing asset) got 401 from whichever router matched first, and the 404
  // fallback at the bottom of this file was unreachable for remote traffic. 404
  // ("no such resource") and 401 ("authenticate") are different answers, and the
  // 404 one leaks nothing. Non-/api requests cannot reach a router route, so
  // answering them here changes nothing else.
  app.use((req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      next();
      return;
    }
    res.status(404).send('Not found');
  });

  app.use(resolveLocalModel);
  for (const router of apiRouters) app.use(router);

  // Known API paths with wrong method → 405 (not 404) so clients can tell
  // "right path, wrong verb" apart from typos. Exact-case match (case variants
  // already 404'd above), optional trailing slash like Express non-strict
  // routes; OPTIONS is left to Express' built-in route-options response.
  app.use('/api', (req, res, next) => {
    const full = req.baseUrl + req.path;
    const apiPath = full.endsWith('/') ? full.slice(0, -1) : full;
    const allow = apiRouteTable.get(apiPath);
    if (allow && !allow.includes(req.method) && req.method !== 'OPTIONS') {
      const allowed = allow.join(', ');
      res.setHeader('Allow', allowed);
      res.status(405).json({ error: `Method not allowed, use ${allowed}` });
      return;
    }
    next();
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  app.use(
    (err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
      // Only a request-body parse failure is a client error. `instanceof
      // SyntaxError` also caught a SyntaxError thrown *inside* a route (parsing
      // an upstream body, say) and answered 400 for what is really a 500 —
      // body-parser marks its own failure with `type`.
      if (err && typeof err === 'object' && 'type' in err && err.type === 'entity.parse.failed') {
        res.status(400).json({ error: 'Invalid JSON body' });
        return;
      }
      if (err && typeof err === 'object' && 'type' in err && err.type === 'entity.too.large') {
        res.status(413).json({ error: 'Request body too large' });
        return;
      }
      // The rest of body-parser's failures declare the status they mean without
      // a `type`: a body whose `Content-Encoding` does not match is a zlib error
      // carrying `status: 400`, and `Content-Encoding: br` is an
      // `encoding.unsupported` 415. Both used to fall through to the 500 branch
      // — a client mistake answered as a server fault, with an ERROR stack per
      // request. Honour the declared status; the body stays a fixed string so
      // the library's own message ("incorrect header check") is never echoed.
      const declaredStatus =
        (err as { status?: unknown } | null)?.status ??
        (err as { statusCode?: unknown } | null)?.statusCode;
      if (typeof declaredStatus === 'number' && declaredStatus >= 400 && declaredStatus < 500) {
        res.status(declaredStatus).json({ error: 'Invalid request body' });
        return;
      }
      if (req.path.startsWith('/api')) {
        log.error('api error', err);
        res.status(500).json({ error: 'Internal server error' });
        return;
      }
      next(err);
    }
  );

  app.use((_req, res) => {
    res.status(404).send('Not found');
  });

  // Terminal error handler: errors past the /api branch above (e.g. a failed
  // sendFile on the SPA fallback) must stop here — Express' default handler
  // would leak full stacks and absolute paths in non-production mode.
  app.use(
    (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
      log.error('unhandled app error', err);
      if (res.headersSent) {
        next(err);
        return;
      }
      res.status(500).send('Internal server error');
    }
  );

  return app;
}
import { createHarnessProxy } from './services/harness-proxy.js';
