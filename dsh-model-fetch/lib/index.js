/**
 * dsh-model-fetch — Host 端 Cordis 插件入口
 * =============================================================================
 * 路由（前缀 /api/model-fetch，仅回环同源可访问）：
 *   GET  /                    端点索引 + 审计通道
 *   GET  /status              引擎版本、渠道清单（只读，零写入）
 *   POST /fetch               探测端点，返回候选模型（不落盘）
 *   POST /apply               写入渠道（合并、白名单、审计、备份轮转、热重载）
 *   POST /delete              删除渠道块
 *   POST /self-disable        只写 patch disabled 标记的安全停用/恢复
 *
 * 本版本已去掉「自动同步」「一键补齐」与手动同步：只保留抓取 → 写入 → 删除。
 *
 * @module dsh-model-fetch/lib/index
 */

import {
  API_PREFIX,
  BACKUP_KEEP,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  ENGINE_VERSION,
  PLUGIN_ID,
  PROTOCOLS,
  auditMode,
  auditPatch,
  deriveApiKeyEnv,
  enrichModel,
  fetchModels,
  isNonChatModel,
  listProviders,
  mergeModels,
  normalizeModelDefs,
  pruneBackups,
  readPatch,
  removeProvider,
  resolveProfilePatchPath,
  setSelfDisabledMarker,
  upsertProvider,
  writePatch,
} from './core.js';

/** 插件标识（loader 条目名）。 */
export const name = PLUGIN_ID;

/** 硬依赖只有 webServer；其余服务运行期软读取。 */
export const inject = ['webServer'];

const TAG = '[dsh-model-fetch]';

function readService(ctx, key) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const service = ctx.get(key);
      if (service !== undefined && service !== null) return service;
    }
  } catch {
    /* 落到属性读取 */
  }
  try {
    return ctx ? ctx[key] : undefined;
  } catch {
    return undefined;
  }
}

function loggerOf(ctx) {
  try {
    const logger = ctx && ctx.logger;
    if (logger && typeof logger.warn === 'function') return logger;
  } catch {
    /* ignore */
  }
  return console;
}

async function notifyHostConfigReload(ctx) {
  const log = loggerOf(ctx);
  try {
    const hmr = readService(ctx, 'hmr');
    if (hmr && typeof hmr.reconcileProfile === 'function') {
      const reconcile = () => hmr.reconcileProfile();
      if (typeof hmr.runExclusive === 'function') await hmr.runExclusive(reconcile);
      else await reconcile();
    }
  } catch (error) {
    log.warn?.(TAG + ' hmr.reconcileProfile 失败：' + (error instanceof Error ? error.message : String(error)));
  }
  try {
    const settings = readService(ctx, 'settings');
    if (settings && typeof settings.describe === 'function') settings.describe();
  } catch {
    /* ignore */
  }
}

function isLoopbackRequest(req) {
  const address = req && req.socket ? req.socket.remoteAddress : undefined;
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false;
  const host = req && req.headers ? req.headers.host : undefined;
  if (typeof host !== 'string') return false;
  let hostUrl;
  try { hostUrl = new URL('http://' + host); } catch { return false; }
  if (hostUrl.hostname !== '127.0.0.1' && hostUrl.hostname !== 'localhost' && hostUrl.hostname !== '::1') return false;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try { return new URL(origin).host === hostUrl.host; } catch { return false; }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  try {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
  } catch {
    /* 头已发出时忽略 */
  }
  res.end(payload);
}

class RequestError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

const MAX_BODY_BYTES = 1048576;

function readJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const finish = (value) => {
      if (done) return;
      done = true;
      cleanup();
      resolvePromise(value);
    };
    const fail = (error) => {
      if (done) return;
      done = true;
      cleanup();
      try { req.resume(); } catch { /* ignore */ }
      rejectPromise(error);
    };
    const onData = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_BODY_BYTES) {
        fail(new RequestError(413, '请求体超过 1 MiB 限制'));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => {
      const text = Buffer.concat(chunks, size).toString('utf8').trim();
      if (!text) return finish({});
      try {
        const parsed = JSON.parse(text);
        finish(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch { finish({}); }
    };
    const onError = () => fail(new RequestError(400, '请求体读取失败'));
    const onAborted = () => fail(new RequestError(400, '请求已中止'));
    try {
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('aborted', onAborted);
    } catch (error) {
      fail(error);
    }
  });
}

const MUTATING_ROUTES = new Set(['apply', 'delete', 'self-disable']);

function enqueueMutation(state, task) {
  const previous = state.mutationChain ?? Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  state.mutationChain = current.catch(() => {});
  return current;
}

function numOr(value, fallback) {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

/** 解析一个渠道的凭据；解析不到返回 undefined。 */
async function resolveKey(ctx, apiKeyEnv) {
  if (typeof apiKeyEnv !== 'string' || !apiKeyEnv.trim()) return undefined;
  try {
    const credentials = readService(ctx, 'credentials');
    if (credentials && typeof credentials.resolve === 'function') {
      const hit = await credentials.resolve(apiKeyEnv.trim());
      if (hit && typeof hit.value === 'string' && hit.value.length > 0) return hit.value;
    }
  } catch {
    /* 解析不到就按无 Key 处理 */
  }
  return undefined;
}

/**
 * 构建 HTTP 处理器。
 * @param ctx 宿主上下文
 * @param config 插件配置（file 覆盖）
 * @param state 运行期状态
 * @returns 处理器
 */
export function createHandler(ctx, config = {}, state = {}) {
  const configuredFile = typeof config?.file === 'string' && config.file.trim() ? config.file.trim() : undefined;

  return async function modelFetchHandler(req, res, locked = false) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const rel = url.pathname.slice(API_PREFIX.length).replace(/^\/+/, '');
    const segments = rel.split('/').filter(Boolean);

    if (!isLoopbackRequest(req)) { sendJson(res, 403, { ok: false, error: 'forbidden: loopback-only' }); return; }
    if (!locked && MUTATING_ROUTES.has(segments[0])) {
      return enqueueMutation(state, () => modelFetchHandler(req, res, true));
    }

    try {
      if (segments.length === 0) {
        if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed: ' + req.method }); return; }
        const audit = auditMode();
        sendJson(res, 200, {
          ok: true,
          engine: PLUGIN_ID,
          engineVersion: ENGINE_VERSION,
          file: resolveProfilePatchPath(configuredFile),
          audit: audit.mode,
          auditOrigin: audit.origin,
          endpoints: ['/status', '/fetch', '/apply', '/delete', '/self-disable'],
          lastApply: state.lastApply ?? null,
        });
        return;
      }

      if (segments[0] === 'status') {
        if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const patch = readPatch(configuredFile);
        const providers = listProviders(patch.text);
        const audit = auditMode();
        sendJson(res, 200, {
          ok: true,
          engineVersion: ENGINE_VERSION,
          audit: audit.mode,
          auditOrigin: audit.origin,
          file: patch.file,
          exists: patch.exists,
          defaults: { contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS },
          protocols: PROTOCOLS,
          providers: providers.map((p) => ({
            route: p.route,
            displayName: p.displayName,
            baseURL: p.baseURL,
            api: p.api,
            apiKeyEnv: p.apiKeyEnv,
            modelCount: p.modelCount,
            nonChat: p.models.filter((m) => isNonChatModel(m.id)).map((m) => m.id),
            models: p.models.map((m) => ({ id: m.id, name: m.name ?? null, contextWindow: m.contextWindow ?? null, maxTokens: m.maxTokens ?? null })),
          })),
          lastApply: state.lastApply ?? null,
        });
        return;
      }

      if (segments[0] === 'fetch') {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const body = await readJsonBody(req);
        const protocol = PROTOCOLS.includes(body.protocol) ? body.protocol : PROTOCOLS[0];
        const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim()
          ? body.apiKey.trim()
          : await resolveKey(ctx, body.apiKeyEnv);
        const result = await fetchModels({
          baseURL: body.baseURL,
          apiKey,
          protocol,
          headers: body.headers && typeof body.headers === 'object' ? body.headers : undefined,
          timeoutMs: numOr(body.timeoutMs, 30000),
        });
        sendJson(res, 200, {
          ok: result.ok === true,
          endpoint: result.endpoint,
          status: result.status,
          count: (result.candidates ?? []).length,
          candidates: result.candidates ?? [],
          error: result.error,
        });
        return;
      }

      if (segments[0] === 'apply') {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const body = await readJsonBody(req);
        const route = typeof body.route === 'string' ? body.route.trim() : '';
        if (!route) { sendJson(res, 400, { ok: false, error: '缺少渠道 ID（route）' }); return; }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(route)) {
          sendJson(res, 400, { ok: false, error: '渠道 ID 只允许字母、数字、点、下划线、短横线，且必须以字母或数字开头' });
          return;
        }
        const protocol = PROTOCOLS.includes(body.protocol) ? body.protocol : PROTOCOLS[0];
        const apiKeyEnv = typeof body.apiKeyEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(body.apiKeyEnv.trim())
          ? body.apiKeyEnv.trim()
          : deriveApiKeyEnv(route);
        const targets = {
          contextWindow: numOr(body.contextWindow, DEFAULT_CONTEXT_WINDOW),
          maxTokens: numOr(body.maxTokens, DEFAULT_MAX_TOKENS),
          input: Array.isArray(body.input) ? body.input : ['text'],
          reasoningEfforts: Array.isArray(body.reasoningEfforts) ? body.reasoningEfforts : [],
        };
        const incoming = normalizeModelDefs(body.models, targets).map((def) => enrichModel(def).model);
        if (incoming.length === 0) { sendJson(res, 400, { ok: false, error: '没有可写入的模型' }); return; }

        const before = readPatch(configuredFile);
        const existing = listProviders(before.text).find((p) => p.route === route);
        const merged = mergeModels(existing?.models ?? [], incoming, targets, { replace: body.replace === true });
        const next = upsertProvider(before.text, {
          route,
          displayName: typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim() : (existing?.displayName ?? route),
          apiKeyEnv,
          api: protocol,
          baseURL: typeof body.baseURL === 'string' && body.baseURL.trim() ? body.baseURL.trim() : existing?.baseURL,
          preserved: existing?.preserved,
          models: merged,
        });
        const audit = await auditPatch(before.text, next.text, route, { expectedModelIds: merged.map((model) => model.id) });
        if (!audit.ok) {
          sendJson(res, 409, { ok: false, error: '写盘审计未通过，配置未被修改', problems: audit.problems });
          return;
        }
        const written = writePatch(before.file, next.text);
        const pruned = pruneBackups(before.file, BACKUP_KEEP);

        let credential = { attempted: false, stored: false, ref: apiKeyEnv };
        if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
          credential.attempted = true;
          try {
            const credentials = readService(ctx, 'credentials');
            if (credentials && typeof credentials.set === 'function') {
              await credentials.set(apiKeyEnv, body.apiKey.trim());
              credential.stored = true;
            } else {
              credential.error = 'credentials 服务不可用，密钥未保存';
            }
          } catch (error) {
            credential.error = error instanceof Error ? error.message : String(error);
          }
        }

        state.lastApply = { at: new Date().toISOString(), route, action: next.action, modelCount: merged.length, backupPath: written.backupPath };
        setTimeout(() => { notifyHostConfigReload(ctx).catch(() => {}); }, 60);
        sendJson(res, 200, {
          ok: true,
          file: before.file,
          action: next.action,
          route,
          apiKeyEnv,
          auditMode: audit.checked,
          modelCount: merged.length,
          added: merged.length - (existing?.models?.length ?? 0),
          preserved: (existing?.models ?? []).filter((m) => (m.preserved ?? []).length > 0).map((m) => m.id),
          backupPath: written.backupPath,
          prunedBackups: pruned,
          audit,
          credential,
          reloading: true,
        });
        return;
      }

      if (segments[0] === 'delete') {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const body = await readJsonBody(req);
        const route = typeof body.route === 'string' ? body.route.trim() : '';
        if (!route) { sendJson(res, 400, { ok: false, error: '缺少渠道 ID（route）' }); return; }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(route)) { sendJson(res, 400, { ok: false, error: '渠道 ID 格式无效' }); return; }
        const patch = readPatch(configuredFile);
        const next = removeProvider(patch.text, route);
        if (!next.removed) { sendJson(res, 404, { ok: false, error: '没有找到渠道 ' + route }); return; }
        const written = writePatch(patch.file, next.text);
        pruneBackups(patch.file, BACKUP_KEEP);
        setTimeout(() => { notifyHostConfigReload(ctx).catch(() => {}); }, 60);
        sendJson(res, 200, { ok: true, route, backupPath: written.backupPath, reloading: true });
        return;
      }

      if (segments[0] === 'self-disable') {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
        const body = await readJsonBody(req);
        const patch = readPatch(configuredFile);
        const next = setSelfDisabledMarker(patch.text, body.disabled !== false);
        const written = writePatch(patch.file, next);
        // 先回响应再触发重载：停用时本插件会被卸载
        sendJson(res, 200, { ok: true, disabled: body.disabled !== false, backupPath: written.backupPath, reloading: true });
        setTimeout(() => { notifyHostConfigReload(ctx).catch(() => {}); }, 120);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not found: ' + url.pathname });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      loggerOf(ctx).warn?.(TAG + ' ' + API_PREFIX + (rel ? '/' + rel : '') + ' 失败：' + message);
      sendJson(res, status, { ok: false, error: message });
    }
  };
}

/**
 * 插件装配。
 * @param ctx 宿主上下文
 * @param config 插件配置
 */
export function apply(ctx, config = {}) {
  const log = loggerOf(ctx);
  const webServer = readService(ctx, 'webServer');
  if (!webServer || typeof webServer.register !== 'function') {
    log.warn?.(TAG + ' webServer 服务不可用：跳过 ' + API_PREFIX + ' 路由注册');
    return;
  }
  const state = { lastApply: null };
  const handler = createHandler(ctx, config, state);

  ctx.effect(() => {
    const disposeRoute = webServer.register({ kind: 'prefix', path: API_PREFIX, handler });
    log.info?.(TAG + ' 已注册路由 ' + API_PREFIX + '（引擎 v' + ENGINE_VERSION + '，审计通道 ' + auditMode().mode + '）');
    return () => {
      try { if (typeof disposeRoute === 'function') disposeRoute(); } catch (error) {
        log.warn?.(TAG + ' 清理资源失败：' + (error instanceof Error ? error.message : String(error)));
      }
    };
  }, TAG + ': ' + API_PREFIX + ' routes');
}

export default { name, inject, apply, createHandler };
