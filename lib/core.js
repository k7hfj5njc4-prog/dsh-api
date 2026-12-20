/**
 * dsh-model-fetch — 核心实现（纯 Node，无第三方运行时依赖）
 * =============================================================================
 * 职责三条：
 *   1) 把「API 地址 + Key」探测成真实模型清单（GET {base}/models 一族端点）。
 *   2) 把清单写进 profile 的 cordis.patch.yml：llm-pi-ai.providers.<route>.models，
 *      每个模型补齐 contextWindow / maxTokens（默认 1,000,000 / 128,000）。
 *   3) 写前时间戳备份 + 写后审计 + 备份轮转。
 *
 * 两条硬护栏：
 *   - WRITABLE_FIELDS 白名单：只写 contextWindow / maxTokens / input / reasoningEfforts，
 *     id 与 name 永不入库；已有模型的 name 原样保留、绝不删除。
 *   - 写盘后重新解析比对全部 provider / model 的 id 与 name，有变动即整批拒绝。
 *
 * 审计两条通道（v2.3.0 起）：
 *   - semantic：能找到 js-yaml 时，解析 before/after 后逐条比对；
 *   - textual ：找不到时走内建文本审计（目标渠道比 id/name，其余渠道逐字节比对）。
 *   缺库绝不拒绝写入——这是 2.2.0 在独立安装的 DSH 上「所有写盘 409」的根因修复。
 *   2.5.1 补上另一半：库在、但解析不了 patch 里的 `!!js` 标签时，语义通道降级文本审计，
 *   同样不拒写；解析能力的边界不再等于写盘的门槛。
 *
 * 为什么做「文本手术」而不是整体序列化：profile patch 里有折叠标量（>-）、
 * !!js 表达式、大段中文注释与手写顺序，整体 dump 会把这些揉碎。这里只替换目标渠道
 * 那一段文本，其余字节保持原样；js-yaml 只用于审计与校验，不参与写入。
 *
 * @module dsh-model-fetch/lib/core
 */

import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync, unlinkSync, renameSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 插件标识（loader 条目名）。 */
export const PLUGIN_ID = 'dsh-model-fetch';

/** 引擎版本（每次改规则都要同步）。 */
export const ENGINE_VERSION = '2.5.1';

/** HTTP 路由前缀。 */
export const API_PREFIX = '/api/model-fetch';

/** 模型渠道都挂在这个 loader 条目下面。 */
export const PI_AI_ENTRY_ID = 'llm-pi-ai';

/** 默认上下文窗口：1M。 */
export const DEFAULT_CONTEXT_WINDOW = 1000000;

/** 默认最大输出：128K。 */
export const DEFAULT_MAX_TOKENS = 128000;

/** 受支持的线上协议。 */
export const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages'];

/** 唯一允许写入的模型字段（白名单）。id / name 不在其中。 */
export const WRITABLE_FIELDS = ['contextWindow', 'maxTokens', 'input', 'reasoningEfforts'];

/** 自动备份轮转上限。 */
export const BACKUP_KEEP = 20;

/** 默认思考档位。 */
export const DEFAULT_EFFORTS = ['max'];

let writeSequence = 0;

/**
 * 非对话模型特征：embedding / rerank / 语音 / 审核 / 画图等。
 */
const NON_CHAT_PATTERNS = [
  /embed/i, /rerank/i, /retriev/i, /tts/i, /asr\b/i, /whisper/i, /speech/i, /transcri/i,
  /moderation/i, /guard/i, /safety/i, /dall-?e/i, /image-gen/i, /text-to-image/i,
  /stable-?diffusion/i, /sd-?xl/i, /flux/i, /midjourney/i, /bge-/i, /\be5-/i, /voyage/i,
];

/**
 * 判断一个模型 id 是否属于「非对话模型」。
 * @param id 模型 id
 * @returns 非对话返回 true
 */
export function isNonChatModel(id) {
  const text = String(id ?? '');
  return NON_CHAT_PATTERNS.some((re) => re.test(text));
}

/**
 * DSH 家目录。
 * @returns 绝对路径
 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  return join(homedir(), '.dsh');
}

/**
 * 解析 profile 的 patch 文件路径。
 * @param explicit 显式覆盖路径
 * @returns 绝对路径
 */
export function resolveProfilePatchPath(explicit) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  return join(dshHome(), 'profiles', 'desktop', 'cordis.patch.yml');
}

/** 本包根目录（lib 的上一级）。 */
export function pluginRoot() {
  try {
    return dirname(dirname(fileURLToPath(import.meta.url)));
  } catch {
    return process.cwd();
  }
}


/* ---------------------------------------------------------------- YAML 装载 */

let yamlModule = null;
let yamlLoading = null;
let yamlOrigin = null;
let lenientSchemaCache;

/** DSH 的 patch 扩展标签：`!!js <表达式>` 以及 js-yaml v3 时代的 `!!js/xxx`。 */
const JS_TAG_TYPES = ['js', 'js/function', 'js/regexp', 'js/undefined'];

/** 宿主可执行文件往上若干层，覆盖独立安装的 DSH（Electron resources/app）。 */
function hostRoots() {
  const roots = [];
  const seen = new Set();
  const push = (value) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(value);
  };
  push(process.env.DSH_MODEL_FETCH_YAML_ROOT);
  try { push(process.resourcesPath); } catch { /* 非 Electron */ }
  if (process.execPath) {
    let dir = dirname(process.execPath);
    for (let i = 0; i < 6; i += 1) {
      push(dir);
      push(join(dir, 'resources', 'app'));
      push(join(dir, 'resources', 'app', 'dsh'));
      push(join(dir, 'app'));
      push(join(dir, 'app', 'dsh'));
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  push(process.cwd());
  return roots;
}

/** 所有 profile 目录（desktop 优先）。 */
function profileRoots() {
  const home = dshHome();
  const roots = [join(home, 'profiles', 'desktop')];
  try {
    for (const name of readdirSync(join(home, 'profiles'))) roots.push(join(home, 'profiles', name));
  } catch { /* 没有 profiles 目录 */ }
  return roots;
}

/** js-yaml / yaml 包内可执行入口。 */
const YAML_ENTRIES = [
  ['js-yaml', 'dist', 'js-yaml.mjs'],
  ['js-yaml', 'index.js'],
  ['js-yaml', 'dist', 'js-yaml.js'],
  ['yaml', 'dist', 'index.js'],
];

/**
 * 生成 YAML 解析器的全部候选入口。
 * 顺序：显式覆盖 → 插件自带依赖 → 宿主安装目录 → profile → DSH 运行时 → cwd。
 * @returns 候选绝对路径数组
 */
export function yamlCandidates() {
  const roots = [];
  const seen = new Set();
  const push = (value) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(value);
  };

  const explicit = process.env.DSH_MODEL_FETCH_YAML;
  if (typeof explicit === 'string' && explicit.trim()) push(explicit.trim());

  const own = pluginRoot();
  push(join(own, 'node_modules'));
  push(join(own, '..', 'node_modules'));
  push(join(own, '..', '..', 'node_modules'));

  for (const root of hostRoots()) {
    push(join(root, 'node_modules'));
    push(join(root, 'dsh', 'node_modules'));
    push(join(root, 'app', 'dsh', 'node_modules'));
    push(join(root, 'resources', 'app', 'dsh', 'node_modules'));
  }

  for (const root of profileRoots()) push(join(root, 'node_modules'));

  try {
    const runtimes = join(dshHome(), 'dsh-runtimes');
    for (const name of readdirSync(runtimes)) {
      push(join(runtimes, name, 'dependencies', 'node', 'node_modules'));
    }
  } catch { /* 没有运行时目录 */ }

  push(join(process.cwd(), 'node_modules'));

  const out = [];
  for (const root of roots) {
    for (const entry of YAML_ENTRIES) out.push(join(root, ...entry));
  }
  return out;
}

function unwrapYaml(mod) {
  const direct = mod && typeof mod.load === 'function' ? mod : mod && mod.default;
  if (direct && typeof direct.load === 'function') return direct;
  if (direct && typeof direct.parse === 'function') return { load: direct.parse };
  return null;
}

/**
 * 容错 schema：把 patch 里的 `!!js` 表达式当成普通标量收下。
 *
 * 为什么必须有：DSH 的 patch 格式允许 `disabled: !!js process.platform === 'win32'`
 * 这类表达式，标签是 `tag:yaml.org,2002:js`；js-yaml v4 的默认 schema 不认识它，
 * 直接抛 `unknown tag !<tag:yaml.org,2002:js>`。于是 before/after 都解析不了，
 * 语义审计整批拒绝 → 界面上永远是「写盘审计未通过，配置未被修改」，一次也写不进去。
 *
 * @param yaml YAML 模块
 * @returns Schema；模块不支持 extend 时返回 null
 */
function lenientSchema(yaml) {
  if (lenientSchemaCache !== undefined) return lenientSchemaCache;
  lenientSchemaCache = null;
  if (!yaml || typeof yaml.Type !== 'function' || !yaml.DEFAULT_SCHEMA
    || typeof yaml.DEFAULT_SCHEMA.extend !== 'function') return null;
  try {
    const types = JS_TAG_TYPES.map((name) => new yaml.Type('tag:yaml.org,2002:' + name, {
      kind: 'scalar',
      resolve: (data) => typeof data === 'string',
      construct: (data) => ({ js: String(data) }),
    }));
    lenientSchemaCache = yaml.DEFAULT_SCHEMA.extend(types);
  } catch {
    lenientSchemaCache = null;
  }
  return lenientSchemaCache;
}

/**
 * 解析 patch 文本：先带容错 schema（认 `!!js`），失败再退回默认 schema，
 * 让真正的语法错误原样抛给调用方，不掩盖问题。
 * @param yaml YAML 模块
 * @param text patch 文本
 * @returns 解析结果
 */
export function loadPatchDoc(yaml, text) {
  const schema = lenientSchema(yaml);
  if (schema) {
    try {
      return yaml.load(text, { schema });
    } catch { /* 退回默认 schema，把真实错误交给调用方 */ }
  }
  return yaml.load(text);
}

/**
 * 惰性装载 js-yaml；只用于审计与只读解析，不参与写盘。
 * 找不到返回 null（审计自动降级为内建文本审计）。
 * @returns YAML 模块，装不上返回 null
 */
export async function loadYaml() {
  if (yamlModule) return yamlModule;
  if (!yamlLoading) {
    yamlLoading = (async () => {
      for (const candidate of yamlCandidates()) {
        if (!existsSync(candidate)) continue;
        try {
          const mod = await import(pathToFileURL(candidate).href);
          const face = unwrapYaml(mod);
          if (face) { yamlModule = face; yamlOrigin = candidate; return face; }
        } catch { /* 继续尝试下一个候选 */ }
      }
      for (const spec of ['js-yaml', 'yaml']) {
        try {
          const mod = await import(spec);
          const face = unwrapYaml(mod);
          if (face) { yamlModule = face; yamlOrigin = spec; return face; }
        } catch { /* 该包不存在 */ }
      }
      return null;
    })();
  }
  return yamlLoading;
}

/**
 * 当前审计通道。
 * @returns { mode: 'semantic'|'textual', origin: string|null }
 */
export function auditMode() {
  return { mode: yamlModule ? 'semantic' : 'textual', origin: yamlOrigin };
}


/* ---------------------------------------------------------------- 文本工具 */

const indentOf = (line) => { const m = /^ */.exec(line); return m ? m[0].length : 0; };
const isSkippable = (line) => line.trim() === '' || line.trimStart().startsWith('#');
const isTopEntry = (line) => /^-(\s|$)/.test(line);

/** 定位 llm-pi-ai 条目的行区间。 */
function locateEntry(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    if (!isTopEntry(lines[i])) continue;
    if (new RegExp('^-\\s+id:\\s*[\'"]?' + PI_AI_ENTRY_ID + '[\'"]?\\s*$').test(lines[i])) {
      let end = lines.length;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (isTopEntry(lines[j])) { end = j; break; }
      }
      return { start: i, end };
    }
  }
  return null;
}

function findLine(lines, from, to, regex) {
  for (let i = from; i < to; i += 1) if (regex.test(lines[i])) return i;
  return -1;
}

/**
 * YAML 标量安全输出。
 * @param value 任意标量
 * @returns YAML 文本
 */
export function yamlScalar(value) {
  const text = String(value);
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(text)) throw new Error('YAML 标量不能包含换行或控制字符');
  if (text === '') return "''";
  const needsQuote = /^[\s>|*&!%@#{}\[\],?:-]/.test(text)
    || /:\s/.test(text)
    || /\s#/.test(text)
    || /\s$/.test(text)
    || /^(true|false|null|~|yes|no|on|off)$/i.test(text)
    || /^-?\d+(\.\d+)?$/.test(text);
  if (!needsQuote) return text;
  return "'" + text.replace(/'/g, "''") + "'";
}

/**
 * YAML 键安全输出。
 * @param key 键名
 * @returns YAML 文本
 */
export function yamlKey(key) {
  const text = String(key);
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(text)) throw new Error('YAML 键不能包含换行或控制字符');
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text) ? text : yamlScalar(text);
}

function isSafeText(value) {
  return typeof value === 'string' && value.length > 0 && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(value);
}

function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    if (!isSafeText(value) || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function sameStringArray(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => value === right[index]);
}

export function isValidModelId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return isSafeText(text) && text.length <= 512;
}

/**
 * 读取 patch 文本。
 * @param explicit 覆盖路径
 * @returns 文件路径、文本、是否存在
 */
export function readPatch(explicit) {
  const file = resolveProfilePatchPath(explicit);
  if (!existsSync(file)) return { file, text: '', exists: false };
  return { file, text: readFileSync(file, 'utf8'), exists: true };
}


/* --------------------------------------------------------------- 读取与解析 */

/**
 * 解析一个 models: 块里的模型条目。
 * @param block 渠道块的行
 * @param modelsLine models: 所在行（相对下标）
 * @returns 模型条目数组
 */
function parseModelEntries(block, modelsLine) {
  const modelIndent = indentOf(block[modelsLine]) + 2;
  const entries = [];
  let current = null;
  let i = modelsLine + 1;
  while (i < block.length) {
    const line = block[i];
    if (line.trim() !== '' && !line.trimStart().startsWith('#') && indentOf(line) <= indentOf(block[modelsLine])) break;
    const idMatch = new RegExp('^\\s{0,' + (modelIndent + 1) + '}-\\s+id:\\s*(.+?)\\s*$').exec(line);
    if (idMatch && indentOf(line) === modelIndent) {
      current = { id: idMatch[1].replace(/^['"]/, '').replace(/['"]$/, ''), fields: [], name: undefined };
      entries.push(current);
      i += 1;
      continue;
    }
    if (current && line.trim() !== '') {
      if (current.name === undefined && indentOf(line) === modelIndent + 2 && /^\s+name:/.test(line)) {
        current.name = line.trim();
      }
      current.fields.push({ line, indent: indentOf(line), text: line });
    }
    i += 1;
  }

  return entries.map((entry) => {
    const model = { id: entry.id, name: entry.name, contextWindow: undefined, maxTokens: undefined, input: undefined, reasoningEfforts: undefined, preserved: [] };
    for (let k = 0; k < entry.fields.length; k += 1) {
      const field = entry.fields[k];
      const m = /^\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(field.line);
      if (!m) { model.preserved.push(field.text); continue; }
      const key = m[1];
      const inline = m[2];
      let valueEnd = k + 1;
      while (valueEnd < entry.fields.length && entry.fields[valueEnd].indent > field.indent) valueEnd += 1;
      const children = entry.fields.slice(k + 1, valueEnd);
      if (key === 'contextWindow') model.contextWindow = Number(inline) || undefined;
      else if (key === 'maxTokens') model.maxTokens = Number(inline) || undefined;
      else if (key === 'input') {
        const values = children
          .map((c) => /^\s*-\s*(?:'((?:''|[^'])*)'|"([^"]*)"|([^\s#]+))\s*$/.exec(c.text))
          .filter(Boolean)
          .map((c) => c[1] !== undefined ? c[1].replace(/''/g, "'") : c[2] !== undefined ? c[2] : c[3]);
        model.input = uniqueStrings(values);
        if (children.length > 0 && model.input.length === 0) model.preserved.push(field.text, ...children.map((c) => c.text));
      } else if (key === 'reasoningEfforts') {
        model.reasoningEfforts = children
          .map((c) => /^\s*(?:'((?:''|[^'])*)'|"([^"]*)"|([A-Za-z_][\w.-]*))\s*:/.exec(c.text))
          .filter(Boolean)
          .map((c) => c[1] !== undefined ? c[1].replace(/''/g, "'") : c[2] !== undefined ? c[2] : c[3]);
      } else {
        model.preserved.push(field.text, ...children.map((c) => c.text));
      }
      k = valueEnd - 1;
    }
    return model;
  });
}

function collectProviderPreserved(block, childIndent) {
  const fieldIndent = childIndent + 2;
  const known = new Set(['displayName', 'apiKeyEnv', 'api', 'baseURL', 'models']);
  const preserved = [];
  let i = 1;
  while (i < block.length) {
    const line = block[i];
    if (isSkippable(line)) {
      preserved.push(line);
      i += 1;
      continue;
    }
    if (indentOf(line) !== fieldIndent) {
      preserved.push(line);
      i += 1;
      continue;
    }
    const match = /^\s*([A-Za-z_][\w-]*):/.exec(line);
    let end = i + 1;
    while (end < block.length) {
      if (!isSkippable(block[end]) && indentOf(block[end]) <= fieldIndent) break;
      end += 1;
    }
    if (!match || !known.has(match[1])) preserved.push(...block.slice(i, end));
    i = end;
  }
  return preserved;
}

/**
 * 列出 llm-pi-ai 条目下每个渠道的原始行区间与模型明细（审计用）。
 * @param text patch 文本
 * @returns { route, start, end, text, models } 数组
 */
export function providerBlocks(text) {
  const lines = String(text ?? '').split('\n');
  const entry = locateEntry(lines);
  if (!entry) return [];
  const configLine = findLine(lines, entry.start, entry.end, /^\s+config:\s*$/);
  if (configLine < 0) return [];
  const providersLine = findLine(lines, configLine, entry.end, /^\s+providers:\s*(?:\{\s*\})?\s*(?:#.*)?$/);
  if (providersLine < 0) return [];
  const providersIndent = indentOf(lines[providersLine]);
  let stop = entry.end;
  for (let i = providersLine + 1; i < entry.end; i += 1) {
    if (!isSkippable(lines[i]) && indentOf(lines[i]) <= providersIndent) { stop = i; break; }
  }
  const childIndent = providersIndent + 2;
  const out = [];
  for (let i = providersLine + 1; i < stop; i += 1) {
    const line = lines[i];
    if (isSkippable(line) || indentOf(line) !== childIndent) continue;
    const m = /^\s+(?:'([^']+)'|"([^"]+)"|([^:#][^:]*?)):\s*(?:#.*)?$/.exec(line);
    if (!m) continue;
    const route = m[1] ?? m[2] ?? (m[3] ?? '').trim();
    if (!route) continue;
    let blockEnd = stop;
    for (let j = i + 1; j < stop; j += 1) {
      if (!isSkippable(lines[j]) && indentOf(lines[j]) <= childIndent) { blockEnd = j; break; }
    }
    const blockLines = lines.slice(i, blockEnd);
    const modelsLine = blockLines.findIndex((raw) => /^\s+models:\s*$/.test(raw));
    out.push({
      route,
      start: i,
      end: blockEnd,
      text: blockLines.join('\n'),
      models: modelsLine >= 0 ? parseModelEntries(blockLines, modelsLine) : [],
    });
  }
  return out;
}

/**
 * 列出 llm-pi-ai 条目下已有的渠道（含模型明细）。
 * @param text patch 文本
 * @returns 渠道数组
 */
export function listProviders(text) {
  return providerBlocks(text).map((block) => {
    const lines = block.text.split('\n');
    const childIndent = indentOf(lines[0] ?? '');
    const readValue = (key) => {
      for (const raw of lines) {
        const mm = new RegExp('^\\s+' + key + ':\\s*(.+?)\\s*$').exec(raw);
        if (mm) return mm[1].replace(/^['"]/, '').replace(/['"]$/, '');
      }
      return undefined;
    };
    return {
      route: block.route,
      baseURL: readValue('baseURL'),
      api: readValue('api'),
      displayName: readValue('displayName'),
      apiKeyEnv: readValue('apiKeyEnv'),
      preserved: collectProviderPreserved(lines, childIndent),
      modelCount: block.models.length,
      models: block.models,
    };
  });
}

/**
 * 合并「已有模型」与「刚抓到的模型」：只增不减、容量只升不降、已有 name 原样保留。
 * @param existing 现有模型（来自 listProviders）
 * @param fresh 抓取结果（已过滤非对话模型）
 * @param targets { contextWindow, maxTokens, input, reasoningEfforts }
 * @param options { replace?: boolean }
 * @returns 模型定义数组
 */
export function mergeModels(existing, fresh, targets = {}, options = {}) {
  const replace = options.replace === true;
  const context = Number.isFinite(targets.contextWindow) ? Math.trunc(targets.contextWindow) : DEFAULT_CONTEXT_WINDOW;
  const maxOut = Number.isFinite(targets.maxTokens) ? Math.trunc(targets.maxTokens) : DEFAULT_MAX_TOKENS;
  const input = uniqueStrings(Array.isArray(targets.input) && targets.input.length > 0 ? targets.input : ['text']);
  const efforts = uniqueStrings(targets.reasoningEfforts);
  const byId = new Map();
  if (!replace) for (const model of Array.isArray(existing) ? existing : []) byId.set(model.id, { ...model, preserved: [...(model.preserved ?? [])] });

  for (const item of Array.isArray(fresh) ? fresh : []) {
    const id = typeof item === 'string' ? item : item?.id;
    if (!isValidModelId(id)) continue;
    const plan = planModel(id);
    const chat = plan.contextWindow !== null;
    const targetContext = chat ? (context === DEFAULT_CONTEXT_WINDOW ? plan.contextWindow : context) : undefined;
    const configuredMax = maxOut === DEFAULT_MAX_TOKENS ? plan.maxTokens : maxOut;
    const targetMax = chat ? Math.max(configuredMax, Number.isFinite(item?.maxTokens) ? Math.trunc(item.maxTokens) : 0) : undefined;
    const targetInput = chat ? input : [];
    const targetEfforts = chat ? efforts : [];
    const before = byId.get(id);
    if (before) {
      if (chat) {
        before.contextWindow = Math.max(before.contextWindow ?? 0, targetContext);
        before.maxTokens = Math.max(before.maxTokens ?? 0, Math.min(targetMax, targetContext));
        before.input = uniqueStrings([...(before.input ?? []), ...targetInput]);
        before.reasoningEfforts = uniqueStrings([...targetEfforts, ...(before.reasoningEfforts ?? [])]);
      }
    } else {
      byId.set(id, chat
        ? { id, contextWindow: targetContext, maxTokens: Math.min(targetMax, targetContext), input: [...targetInput], reasoningEfforts: [...targetEfforts], preserved: [] }
        : { id, input: [], reasoningEfforts: [], preserved: [] });
    }
  }
  return [...byId.values()];
}


/* --------------------------------------------------------------- 生成与写入 */

/** 把保留字段按新缩进重排。 */
function shiftPreserved(preserved, baseIndent) {
  if (!Array.isArray(preserved) || preserved.length === 0) return [];
  const nonBlank = preserved.filter((line) => String(line).trim() !== '');
  const indents = (nonBlank.length > 0 ? nonBlank : preserved).map((line) => indentOf(line));
  const min = Math.min(...indents);
  return preserved.map((line) => {
    if (String(line).trim() === '') return '';
    return ' '.repeat(baseIndent + Math.max(0, indentOf(line) - min)) + line.trimStart();
  });
}

/**
 * 生成单个模型的 YAML 行（绝不产生 name 字段）。
 * @param model 模型定义（可带 preserved 原始字段）
 * @param indent 字段缩进
 * @returns 行数组
 */
export function renderModel(model, indent) {
  const pad = ' '.repeat(indent);
  const nonChat = isNonChatModel(model.id);
  const out = [pad + '- id: ' + yamlScalar(model.id)];
  out.push(...shiftPreserved(model.preserved, indent + 2));
  const hasContext = Number.isFinite(model.contextWindow);
  const hasMax = Number.isFinite(model.maxTokens);
  if (!nonChat || hasContext) {
    out.push(pad + '  contextWindow: ' + (hasContext ? Math.trunc(model.contextWindow) : DEFAULT_CONTEXT_WINDOW));
  }
  if (!nonChat || hasMax) {
    out.push(pad + '  maxTokens: ' + (hasMax ? Math.trunc(model.maxTokens) : DEFAULT_MAX_TOKENS));
  }
  const efforts = uniqueStrings(model.reasoningEfforts);
  if (efforts.length > 0 && !nonChat) {
    out.push(pad + '  reasoningEfforts:');
    for (const level of efforts) out.push(pad + '    ' + yamlKey(level) + ': ' + yamlKey(level));
  }
  const input = Array.isArray(model.input) ? uniqueStrings(model.input) : (nonChat ? [] : ['text']);
  if (input.length > 0) {
    out.push(pad + '  input:');
    for (const kind of input) out.push(pad + '    - ' + yamlScalar(kind));
  }
  return out;
}

/**
 * 生成一个渠道块的 YAML 行。
 * @param spec 渠道定义
 * @param childIndent 渠道键缩进
 * @returns 行数组
 */
export function renderProvider(spec, childIndent) {
  const pad = ' '.repeat(childIndent);
  const inner = childIndent + 2;
  const field = (key, value) => pad + '  ' + key + ': ' + value;
  const out = [pad + yamlKey(spec.route) + ':'];
  if (spec.displayName) out.push(field('displayName', yamlScalar(spec.displayName)));
  if (spec.apiKeyEnv) out.push(field('apiKeyEnv', yamlScalar(spec.apiKeyEnv)));
  if (spec.api) out.push(field('api', yamlScalar(spec.api)));
  if (spec.baseURL) out.push(field('baseURL', yamlScalar(spec.baseURL)));
  out.push(field('reasoning', yamlKey('max')));
  out.push(...shiftPreserved(spec.preserved, inner));
  const models = Array.isArray(spec.models) ? spec.models : [];
  out.push(pad + '  models:');
  for (const model of models) out.push(...renderModel(model, inner + 2));
  return out;
}

/**
 * 把某个渠道写入 patch 文本（存在则整体替换该渠道块，不存在则追加）。
 * @param text 原始文本
 * @param spec 渠道定义
 * @returns 新文本与动作
 */
export function upsertProvider(text, spec) {
  const source = String(text ?? '');
  const lines = source.split('\n');
  const entry = locateEntry(lines);

  if (!entry) {
    const block = [
      '- id: ' + PI_AI_ENTRY_ID,
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      ...renderProvider(spec, 6),
    ];
    const trimmed = source.replace(/\s*$/, '');
    return { text: (trimmed ? trimmed + '\n' : '') + block.join('\n') + '\n', action: 'entry-created' };
  }

  const configLine = findLine(lines, entry.start, entry.end, /^\s+config:\s*$/);
  if (configLine < 0) {
    const block = ['  config:', '    providers:', ...renderProvider(spec, 6)];
    return { text: lines.slice(0, entry.end).concat(block, lines.slice(entry.end)).join('\n'), action: 'config-created' };
  }

  const configIndent = indentOf(lines[configLine]);
  const providersLine = findLine(lines, configLine, entry.end, /^\s+providers:\s*(?:\{\s*\})?\s*(?:#.*)?$/);
  if (providersLine < 0) {
    const block = [' '.repeat(configIndent + 2) + 'providers:', ...renderProvider(spec, configIndent + 4)];
    return { text: lines.slice(0, entry.end).concat(block, lines.slice(entry.end)).join('\n'), action: 'providers-created' };
  }

  // 兼容 providers: {} 单行空映射：展开成多行 providers:，否则会出现两个 providers 键。
  if (/\{\s*\}/.test(lines[providersLine])) {
    lines[providersLine] = ' '.repeat(indentOf(lines[providersLine])) + 'providers:';
  }

  const providersIndent = indentOf(lines[providersLine]);
  let stop = entry.end;
  for (let i = providersLine + 1; i < entry.end; i += 1) {
    if (!isSkippable(lines[i]) && indentOf(lines[i]) <= providersIndent) { stop = i; break; }
  }
  const childIndent = providersIndent + 2;
  const existingProvider = listProviders(source).find((provider) => provider.route === spec.route);
  const renderSpec = spec.preserved === undefined && existingProvider
    ? { ...spec, preserved: existingProvider.preserved }
    : spec;
  const blockLines = renderProvider(renderSpec, childIndent);

  for (let i = providersLine + 1; i < stop; i += 1) {
    if (indentOf(lines[i]) !== childIndent || isSkippable(lines[i])) continue;
    const m = /^\s+(?:'([^']+)'|"([^"]+)"|([^:#][^:]*?)):\s*(?:#.*)?$/.exec(lines[i]);
    if (!m) continue;
    if ((m[1] ?? m[2] ?? (m[3] ?? '').trim()) !== spec.route) continue;
    let blockEnd = stop;
    for (let j = i + 1; j < stop; j += 1) {
      if (!isSkippable(lines[j]) && indentOf(lines[j]) <= childIndent) { blockEnd = j; break; }
    }
    return { text: lines.slice(0, i).concat(blockLines, lines.slice(blockEnd)).join('\n'), action: 'replaced' };
  }

  let insertAt = stop;
  while (insertAt > providersLine + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
  return { text: lines.slice(0, insertAt).concat(blockLines, lines.slice(insertAt)).join('\n'), action: 'appended' };
}

/**
 * 删除一个渠道块。
 * @param text patch 文本
 * @param route 渠道 id
 * @returns 新文本与是否删除
 */
export function removeProvider(text, route) {
  const lines = String(text ?? '').split('\n');
  const entry = locateEntry(lines);
  if (!entry) return { text, removed: false };
  const configLine = findLine(lines, entry.start, entry.end, /^\s+config:\s*$/);
  if (configLine < 0) return { text, removed: false };
  const providersLine = findLine(lines, configLine, entry.end, /^\s+providers:\s*(?:\{\s*\})?\s*(?:#.*)?$/);
  if (providersLine < 0) return { text, removed: false };
  const providersIndent = indentOf(lines[providersLine]);
  let stop = entry.end;
  for (let i = providersLine + 1; i < entry.end; i += 1) {
    if (!isSkippable(lines[i]) && indentOf(lines[i]) <= providersIndent) { stop = i; break; }
  }
  const childIndent = providersIndent + 2;
  for (let i = providersLine + 1; i < stop; i += 1) {
    if (indentOf(lines[i]) !== childIndent || isSkippable(lines[i])) continue;
    const m = /^\s+(?:'([^']+)'|"([^"]+)"|([^:#][^:]*?)):\s*(?:#.*)?$/.exec(lines[i]);
    if (!m) continue;
    if ((m[1] ?? m[2] ?? (m[3] ?? '').trim()) !== route) continue;
    let blockEnd = stop;
    for (let j = i + 1; j < stop; j += 1) {
      if (!isSkippable(lines[j]) && indentOf(lines[j]) <= childIndent) { blockEnd = j; break; }
    }
    return { text: lines.slice(0, i).concat(lines.slice(blockEnd)).join('\n'), removed: true };
  }
  return { text, removed: false };
}

/* --------------------------------------------------------------- 写入与审计 */

/**
 * 原子写入 + 时间戳备份。
 * @param file 目标文件
 * @param text 新内容
 * @returns 备份路径
 */
export function writePatch(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + process.pid + '-' + (++writeSequence);
  let backupPath = null;
  if (existsSync(file)) {
    backupPath = file + '.bak-model-fetch-' + stamp;
    copyFileSync(file, backupPath);
  }
  const tmp = file + '.tmp-model-fetch-' + process.pid + '-' + Date.now() + '-' + writeSequence;
  writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' });
  try {
    renameSync(tmp, file);
  } catch (error) {
    try {
      if (existsSync(file)) unlinkSync(file);
      renameSync(tmp, file);
    } catch (replaceError) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw replaceError;
    }
  }
  return { backupPath };
}

/**
 * 轮转本插件自己生成的备份，只保留最近 keep 个；人工留痕一律不动。
 * @param file 配置文件
 * @param keep 保留数量
 * @returns 删除个数
 */
export function pruneBackups(file, keep = BACKUP_KEEP) {
  const target = String(file ?? '');
  if (!target) return 0;
  const dir = dirname(target);
  const prefix = basename(target) + '.bak-model-fetch-';
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.startsWith(prefix)); } catch { return 0; }
  const limit = Number.isInteger(keep) && keep >= 1 ? keep : BACKUP_KEEP;
  if (names.length <= limit) return 0;
  const rows = names.map((n) => {
    let mtime = 0;
    try { mtime = statSync(join(dir, n)).mtimeMs; } catch { /* ignore */ }
    return { n, mtime };
  }).sort((a, b) => b.mtime - a.mtime);
  let removed = 0;
  for (const row of rows.slice(limit)) {
    try { unlinkSync(join(dir, row.n)); removed += 1; } catch { /* 占用中跳过 */ }
  }
  return removed;
}

/**
 * 内建文本审计：不需要任何第三方库。
 * 单渠道写入：目标渠道比模型 ID 与 name，其余渠道逐字节比对。
 * 全量补齐：所有渠道比模型 ID 顺序与 name（允许容量/输入/档位变化）。
 * @param beforeText 写入前
 * @param afterText 写入后
 * @param targetRoute 本次改动的渠道（`__enrich-all__` 表示全量补齐）
 * @param options { expectedModelIds?: string[] }
 * @returns { ok, checked, problems }
 */
export function auditPatchTextual(beforeText, afterText, targetRoute, options = {}) {
  const problems = [];
  const beforeBlocks = providerBlocks(beforeText);
  const afterBlocks = providerBlocks(afterText);
  const beforeByRoute = new Map(beforeBlocks.map((block) => [block.route, block]));
  const afterByRoute = new Map(afterBlocks.map((block) => [block.route, block]));

  for (const route of afterByRoute.keys()) {
    if (!beforeByRoute.has(route) && route !== targetRoute) problems.push('出现未预期的新渠道 ' + route);
  }
  for (const route of beforeByRoute.keys()) {
    if (!afterByRoute.has(route)) problems.push('渠道 ' + route + ' 被意外删除');
  }

  const strictTarget = beforeByRoute.has(targetRoute);

  for (const block of beforeBlocks) {
    if (strictTarget && block.route === targetRoute) continue;
    const next = afterByRoute.get(block.route);
    if (!next) continue;
    if (strictTarget) {
      if (block.text !== next.text) problems.push('渠道 ' + block.route + ' 被意外改动');
      continue;
    }
    // 全量补齐：允许容量/输入/档位变化，但模型 ID 顺序与 name 行必须原样。
    const beforeIds = block.models.map((model) => model.id);
    const afterIds = next.models.map((model) => model.id);
    if (!sameStringArray(beforeIds, afterIds)) problems.push('渠道 ' + block.route + ' 的模型清单被意外改动');
    const beforeNames = new Map(block.models.map((model) => [model.id, model.name ?? null]));
    for (const model of next.models) {
      if (!beforeNames.has(model.id)) continue;
      if (beforeNames.get(model.id) !== (model.name ?? null)) problems.push('模型 ' + model.id + ' 的 name 被改动');
    }
  }

  const target = afterByRoute.get(targetRoute);
  if (strictTarget) {
    if (!target) {
      problems.push('目标渠道 ' + targetRoute + ' 未写入');
    } else {
      const beforeTarget = beforeByRoute.get(targetRoute);
      const actualIds = target.models.map((model) => model.id);
      if (Array.isArray(options.expectedModelIds) && !sameStringArray(actualIds, options.expectedModelIds)) {
        problems.push('目标渠道模型 ID 集合与预期不一致');
      }
      const beforeNames = new Map(beforeTarget.models.map((model) => [model.id, model.name ?? null]));
      for (const model of target.models) {
        if (!beforeNames.has(model.id)) {
          if (model.name !== undefined) problems.push('新模型 ' + model.id + ' 被写入了 name 字段');
        } else if (beforeNames.get(model.id) !== (model.name ?? null)) {
          problems.push('模型 ' + model.id + ' 的 name 被改动');
        }
      }
    }
  }

  return { ok: problems.length === 0, checked: 'textual', problems };
}

/**
 * 语义审计：解析 before/after 后逐条比对 provider 与 model 的 id / name。
 * @param yaml YAML 模块
 * @param beforeText 写入前文本
 * @param afterText 写入后文本
 * @param targetRoute 本次改动的渠道
 * @param options { expectedModelIds?: string[] }
 * @returns { ok, checked, problems }
 */
export function auditPatchSemantic(yaml, beforeText, afterText, targetRoute, options = {}) {
  const problems = [];
  const pick = (text) => {
    try { return loadPatchDoc(yaml, text); } catch (error) { throw new Error('YAML 解析失败：' + (error instanceof Error ? error.message : String(error))); }
  };
  const before = pick(beforeText);
  const after = pick(afterText);
  if (!Array.isArray(before) || !Array.isArray(after)) {
    return { ok: false, checked: 'semantic', problems: ['顶层结构不是数组，拒绝写入'] };
  }
  const pickPi = (doc) => {
    const entry = doc.find((e) => e && e.id === PI_AI_ENTRY_ID);
    return entry && entry.config && entry.config.providers ? entry.config.providers : {};
  };
  const beforeProviders = pickPi(before);
  const afterProviders = pickPi(after);
  const beforeRoutes = new Set(Object.keys(beforeProviders));
  for (const route of Object.keys(afterProviders)) {
    if (!beforeRoutes.has(route) && route !== targetRoute) problems.push('出现未预期的新渠道 ' + route);
  }

  for (const [route, provider] of Object.entries(beforeProviders)) {
    const next = afterProviders[route];
    if (!next) { problems.push('渠道 ' + route + ' 被意外删除'); continue; }
    if (route === targetRoute) continue;
    const beforeModels = JSON.stringify((provider.models ?? []).map((m) => ({ id: m.id, name: m.name ?? null })));
    const afterModels = JSON.stringify((next.models ?? []).map((m) => ({ id: m.id, name: m.name ?? null })));
    if (beforeModels !== afterModels) problems.push('渠道 ' + route + ' 的模型清单被意外改动');
  }

  const target = afterProviders[targetRoute];
  const hadTarget = Object.prototype.hasOwnProperty.call(beforeProviders, targetRoute);
  if (!target && hadTarget) problems.push('目标渠道 ' + targetRoute + ' 未写入');
  else if (target) {
    const beforeTarget = beforeProviders[targetRoute];
    const actualIds = (target.models ?? []).map((model) => model.id);
    if (Array.isArray(options.expectedModelIds) && !sameStringArray(actualIds, options.expectedModelIds)) {
      problems.push('目标渠道模型 ID 集合与预期不一致');
    }
    const beforeNames = new Map((beforeTarget?.models ?? []).map((m) => [m.id, m.name ?? null]));
    const beforeIds = new Set((beforeTarget?.models ?? []).map((m) => m.id));
    for (const model of target.models ?? []) {
      if (!Object.prototype.hasOwnProperty.call(model, 'name')) continue;
      if (!beforeIds.has(model.id)) problems.push('新模型 ' + model.id + ' 被写入了 name 字段');
      else if (beforeNames.get(model.id) !== (model.name ?? null)) problems.push('模型 ' + model.id + ' 的 name 被改动');
    }
  }
  return { ok: problems.length === 0, checked: 'semantic', problems };
}

/**
 * 写盘审计入口：能用 js-yaml 走语义审计，装不上就走内建文本审计。
 * 缺库绝不拒绝写入（2.2.0 的硬拒绝是独立安装 DSH 上「写入 409」的根因）。
 * 语义通道解析失败（例如 patch 里的 `!!js` 标签、重复键）同样降级文本审计，
 * 把「库解析不了」和「改动越界」彻底分开——前者不是拒绝写入的理由。
 * @param beforeText 写入前文本
 * @param afterText 写入后文本
 * @param targetRoute 本次改动的渠道
 * @param options { expectedModelIds?: string[] }
 * @returns { ok, checked, problems }
 */
export async function auditPatch(beforeText, afterText, targetRoute, options = {}) {
  return auditPatchWith(await loadYaml(), beforeText, afterText, targetRoute, options);
}

/**
 * 审计的可注入版本：yaml 传 null 即强制走文本通道（测试与降级验证用）。
 * @param yaml YAML 模块或 null
 * @param beforeText 写入前文本
 * @param afterText 写入后文本
 * @param targetRoute 本次改动的渠道
 * @param options { expectedModelIds?: string[] }
 * @returns { ok, checked, problems }
 */
export function auditPatchWith(yaml, beforeText, afterText, targetRoute, options = {}) {
  if (yaml) {
    try {
      return auditPatchSemantic(yaml, beforeText, afterText, targetRoute, options);
    } catch (error) {
      const fallback = auditPatchTextual(beforeText, afterText, targetRoute, options);
      const reason = error instanceof Error ? error.message : String(error);
      return { ...fallback, degradedFrom: 'semantic', degradedReason: reason };
    }
  }
  return auditPatchTextual(beforeText, afterText, targetRoute, options);
}

/* ------------------------------------------------------------- 自停用安全标记 */

/**
 * 写入 / 移除本插件的 disabled 标记（只动 patch 行，绝不动 bundles 声明）。
 * @param text 原始文本
 * @param disabled 是否停用
 * @returns 新文本
 */
export function setSelfDisabledMarker(text, disabled) {
  const source = String(text ?? '');
  const lines = source.split('\n');
  // 兼容两种条目位置：
  //   1) 顶格 `- id: dsh-model-fetch`（旧兜底格式）
  //   2) install.ps1 实际写入的 `- insert:` 块下缩进的 `- id: dsh-model-fetch`
  const idRegex = /^(\s*)-\s+id:\s*['"]?dsh-model-fetch['"]?\s*$/;
  const at = lines.findIndex((l) => idRegex.test(l));

  const sliceBlock = (idx) => {
    const m = idRegex.exec(lines[idx]);
    const entryIndent = m[1].length;
    let end = lines.length;
    for (let j = idx + 1; j < lines.length; j += 1) {
      const l = lines[j];
      if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
      if (indentOf(l) <= entryIndent) { end = j; break; }
    }
    return { entryIndent, end };
  };

  if (disabled) {
    if (at >= 0) {
      const { entryIndent, end } = sliceBlock(at);
      const block = lines.slice(at, end);
      if (block.some((l) => /^\s+disabled:\s*true\s*$/.test(l))) return source;
      const disabledLine = ' '.repeat(entryIndent + 2) + 'disabled: true';
      return lines.slice(0, at + 1).concat([disabledLine], lines.slice(at + 1)).join('\n');
    }
    const base = source.endsWith('\n') || source === '' ? source : source + '\n';
    return base + '\n- insert:\n    - id: dsh-model-fetch\n      name: dsh-model-fetch\n      disabled: true\n';
  }

  if (at < 0) return source;
  const { entryIndent, end } = sliceBlock(at);
  const block = lines.slice(at, end);
  const hasName = block.some((l) => /^\s+name:\s*/.test(l));
  const newBlock = block.filter((l, idx) => idx === 0 || !/^\s+disabled:\s*true\s*$/.test(l));
  const meaningfulAfterId = block.filter((l, idx) => idx !== 0 && l.trim() !== '' && !/^\s+disabled:\s*true\s*$/.test(l));
  if (!hasName && meaningfulAfterId.length === 0) {
    const head = lines.slice(0, at);
    if (head.length > 0 && head[head.length - 1].trim() === '') head.pop();
    const tail = lines.slice(end);
    while (tail.length > 0 && tail[0].trim() === '') tail.shift();
    const joined = head.concat(tail).join('\n');
    return tail.length === 0 && joined !== '' && !joined.endsWith('\n') ? joined + '\n' : joined;
  }
  return lines.slice(0, at).concat(newBlock, lines.slice(end)).join('\n');
}

/* ------------------------------------------------------------------ 端点探测 */

function trimSlash(url) {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

/**
 * 生成模型列表端点候选。
 * @param baseURL API 地址
 * @param protocol 协议
 * @returns 端点数组
 */
export function modelEndpoints(baseURL, protocol) {
  const base = trimSlash(baseURL);
  if (!base) return [];
  if (protocol === 'anthropic-messages') {
    if (/\/v1\/messages$/i.test(base)) return [base.replace(/\/messages$/i, '/models') + '?limit=1000'];
    if (/\/v1$/i.test(base)) return [base + '/models?limit=1000'];
    return [base + '/v1/models?limit=1000', base + '/models?limit=1000'];
  }
  if (/\/models$/i.test(base)) return [base];
  if (/\/v1$/i.test(base)) return [base + '/models'];
  return [base + '/models', base + '/v1/models'];
}

/**
 * 规范化端点返回的模型清单。
 * @param payload JSON
 * @returns 候选数组
 */
export function normalizeCandidates(payload) {
  const rows = [];
  const seen = new Set();
  const num = (...values) => {
    for (const value of values) {
      const parsed = typeof value === 'string' ? Number(value) : value;
      if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
    }
    return undefined;
  };
  const push = (id, name, contextWindow, maxTokens) => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!isValidModelId(cleanId) || seen.has(cleanId)) return;
    seen.add(cleanId);
    rows.push({
      id: cleanId,
      name: typeof name === 'string' && name.trim() ? name.trim() : undefined,
      contextWindow,
      maxTokens,
      nonChat: isNonChatModel(cleanId),
    });
  };
  const readEntry = (entry, fallbackId) => {
    if (typeof entry === 'string') { push(entry, entry, undefined, undefined); return; }
    if (!entry || typeof entry !== 'object') return;
    const id = entry.id ?? entry.model ?? entry.slug ?? entry.name ?? fallbackId;
    const name = entry.display_name ?? entry.displayName ?? entry.name ?? entry.title;
    push(id, name,
      num(entry.context_window, entry.contextWindow, entry.context_length, entry.contextLength, entry.max_input_tokens, entry.maxInputTokens, entry.input_token_limit),
      num(entry.max_output_tokens, entry.maxOutputTokens, entry.max_completion_tokens, entry.max_tokens, entry.maxTokens, entry.output_token_limit));
  };
  const body = Array.isArray(payload) ? payload : payload && typeof payload === 'object' ? payload : null;
  if (!body) return rows;
  if (Array.isArray(body)) { for (const entry of body) readEntry(entry, undefined); return rows; }
  if (Array.isArray(body.data)) { for (const entry of body.data) readEntry(entry, undefined); return rows; }
  if (Array.isArray(body.models)) { for (const entry of body.models) readEntry(entry, undefined); return rows; }
  if (body.models && typeof body.models === 'object') {
    for (const [key, entry] of Object.entries(body.models)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) readEntry({ ...entry, id: entry.id ?? key }, key);
      else if (typeof entry === 'string') push(key, entry, undefined, undefined);
    }
  }
  return rows;
}

/**
 * 探测端点拿回模型清单。
 * @param options 参数
 * @returns 探测结果
 */
export async function fetchModels(options) {
  const opts = options ?? {};
  const protocol = PROTOCOLS.includes(opts.protocol) ? opts.protocol : 'openai-completions';
  const endpoints = modelEndpoints(opts.baseURL, protocol);
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
  const extraHeaders = opts.headers && typeof opts.headers === 'object' ? opts.headers : {};
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(1000, Math.trunc(opts.timeoutMs)) : 30000;
  if (endpoints.length === 0) return { ok: false, status: 0, endpoint: '', models: [], candidates: [], error: '缺少 API 地址' };

  let last = { ok: false, status: 0, endpoint: endpoints[0], models: [], candidates: [], error: '端点未返回模型列表' };
  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    try {
      const headers = { accept: 'application/json', ...extraHeaders };
      if (apiKey) {
        if (protocol === 'anthropic-messages') {
          headers['x-api-key'] = apiKey;
          headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
        } else {
          headers.authorization = 'Bearer ' + apiKey;
        }
      }
      const response = await fetch(endpoint, { method: 'GET', headers, signal: controller.signal });
      const text = await response.text();
      let payload = null;
      try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
      if (!response.ok) {
        last = { ok: false, status: response.status, endpoint, models: [], candidates: [], error: 'HTTP ' + response.status + ': ' + text.slice(0, 300) };
        continue;
      }
      const candidates = normalizeCandidates(payload);
      if (candidates.length === 0) {
        last = { ok: false, status: response.status, endpoint, models: [], candidates: [], error: '端点可访问但没解析出模型：' + text.slice(0, 200) };
        continue;
      }
      return { ok: true, status: response.status, endpoint, models: candidates.map((x) => x.id), candidates };
    } catch (error) {
      last = { ok: false, status: 0, endpoint, models: [], candidates: [], error: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
    }
  }
  return last;
}

/**
 * 从路由 id 推导凭据引用名。
 * @param route 路由 id
 * @returns 合法引用名
 */
export function deriveApiKeyEnv(route) {
  const cleaned = String(route ?? 'custom').toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^(\d)/, 'X$1');
  return (cleaned || 'CUSTOM') + '_API_KEY';
}

/**
 * 规范化客户端传来的模型定义。
 * @param value 原始数组
 * @param options 默认规格
 * @returns 模型定义数组
 */
export function normalizeModelDefs(value, options) {
  const opts = options ?? {};
  const contextWindow = Number.isFinite(opts.contextWindow) ? Math.trunc(opts.contextWindow) : DEFAULT_CONTEXT_WINDOW;
  const maxTokens = Number.isFinite(opts.maxTokens) ? Math.trunc(opts.maxTokens) : DEFAULT_MAX_TOKENS;
  const input = uniqueStrings(Array.isArray(opts.input) && opts.input.length > 0 ? opts.input : ['text']);
  const efforts = uniqueStrings(opts.reasoningEfforts);
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const defs = [];
  for (const raw of list) {
    const id = typeof raw === 'string' ? raw : raw && typeof raw.id === 'string' ? raw.id : '';
    const cleanId = id.trim();
    if (!isValidModelId(cleanId) || seen.has(cleanId)) continue;
    seen.add(cleanId);
    const plan = planModel(cleanId);
    const rawMax = Number.isFinite(raw && raw.maxTokens) ? Math.trunc(raw.maxTokens) : undefined;
    const configuredMax = maxTokens === DEFAULT_MAX_TOKENS ? (plan.maxTokens ?? maxTokens) : maxTokens;
    defs.push({
      id: cleanId,
      contextWindow: Number.isFinite(raw && raw.contextWindow) ? Math.trunc(raw.contextWindow) : contextWindow,
      maxTokens: rawMax ?? configuredMax,
      input: [...input],
      reasoningEfforts: [...efforts],
    });
  }
  return defs;
}

/* ------------------------------------------------------------- 系列规则 */

/**
 * 系列规则：上下文 1,000,000；最大输出 128,000；多模态 text + image；思考档位 max。
 * @param id 模型 id
 * @returns { contextWindow, maxTokens, input, reasoningEfforts }
 */
export function planModel(id) {
  const key = String(id ?? '');
  if (isNonChatModel(key)) {
    return { contextWindow: null, maxTokens: null, input: null, reasoningEfforts: [] };
  }
  return {
    contextWindow: 1000000,
    maxTokens: 128000,
    input: ['text', 'image'],
    reasoningEfforts: ['max'],
  };
}

/**
 * 把系列规则套到一个模型上：容量只升不降、输入取并集、思考档位取并集，
 * 已有自定义档位与自定义字段全部保留。
 * @param model 现有模型
 * @returns { model, changes }
 */
export function enrichModel(model) {
  const plan = planModel(model.id);
  if (plan.contextWindow === null) return { model, changes: [] };
  const changes = [];
  const next = { ...model, preserved: [...(model.preserved ?? [])] };
  const beforeContext = model.contextWindow ?? null;
  const nextContext = Math.max(beforeContext ?? 0, plan.contextWindow);
  if (nextContext !== beforeContext) { next.contextWindow = nextContext; changes.push('contextWindow'); }
  const beforeMax = model.maxTokens ?? null;
  const nextMax = Math.max(beforeMax ?? 0, plan.maxTokens);
  if (nextMax !== beforeMax) { next.maxTokens = nextMax; changes.push('maxTokens'); }
  const beforeInput = uniqueStrings(model.input);
  const mergedInput = uniqueStrings([...beforeInput, ...plan.input]);
  if (!sameStringArray(mergedInput, beforeInput)) { next.input = mergedInput; changes.push('input'); }
  const beforeEfforts = uniqueStrings(model.reasoningEfforts);
  const mergedEfforts = uniqueStrings([...plan.reasoningEfforts, ...beforeEfforts]);
  if (!sameStringArray(mergedEfforts, beforeEfforts)) { next.reasoningEfforts = mergedEfforts; changes.push('reasoningEfforts'); }
  return { model: next, changes };
}
