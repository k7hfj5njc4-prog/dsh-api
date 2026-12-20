import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHandler } from '../lib/index.js';
import {
  auditPatch,
  auditPatchTextual,
  auditPatchWith,
  enrichModel,
  listProviders,
  loadPatchDoc,
  loadYaml,
  mergeModels,
  normalizeCandidates,
  normalizeModelDefs,
  planModel,
  providerBlocks,
  setSelfDisabledMarker,
  upsertProvider,
  writePatch,
  yamlCandidates,
} from '../lib/core.js';

const PATCH = [
  '# 顶层 patch 层（行尾注释要原样保留）',
  '- id: agent-preset-registry',
  '  name: "@deepseek-ai/dsh-agent-preset-registry"',
  '  config:',
  '    default: standard',
  '- insert:',
  '    - id: dsh-model-fetch',
  '      name: dsh-model-fetch',
  '- id: llm-pi-ai',
  "  name: '@deepseek-ai/dsh-llm-pi-ai'",
  '  config:',
  '    providers:',
  '      relay:',
  '        displayName: Relay',
  '        apiKeyEnv: RELAY_API_KEY',
  '        api: openai-completions',
  '        baseURL: https://example.com/v1',
  '        customOption: keep-me',
  '        customNested:',
  '          enabled: true',
  '        models:',
  '          - id: gpt-4o-audio-preview',
  '            name: User label',
  '            input:',
  '              - text',
  '              - audio',
  '            reasoningEfforts:',
  '              vendor: vendor',
  '              low: low',
  '              high: high',
  '      other:',
  '        displayName: Other',
  '        apiKeyEnv: OTHER_API_KEY',
  '        api: openai-responses',
  '        baseURL: https://other.example/v1',
  '        models:',
  '          - id: keep-me',
  '            contextWindow: 200000',
  '            maxTokens: 32000',
  '',
].join('\n');

function writeConfig(text) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-fetch-'));
  const file = join(dir, 'cordis.patch.yml');
  writeFileSync(file, text, 'utf8');
  return { dir, file };
}

test('series defaults: 1M context, 128K output, max effort', () => {
  assert.equal(planModel('gpt-4o').contextWindow, 1000000);
  assert.equal(planModel('gpt-4o').maxTokens, 128000);
  assert.equal(planModel('text-embedding-3-large').contextWindow, null);

  const targets = { contextWindow: 1000000, maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: ['max'] };
  const defs = normalizeModelDefs(['gpt-4o', 'gpt-5'], targets);
  assert.deepEqual(defs.map((m) => m.maxTokens), [128000, 128000]);
  assert.equal(normalizeModelDefs(['gpt-4o'], { ...targets, maxTokens: 32000 })[0].maxTokens, 32000);
});

test('candidate normalization rejects multiline ids and deduplicates', () => {
  const rows = normalizeCandidates({ data: [
    { id: 'ok-model' }, { id: 'ok-model' }, { id: 'bad\n- id: injected' },
  ] });
  assert.deepEqual(rows.map((r) => r.id), ['ok-model']);
});

test('enrichment preserves custom input and reasoning tiers', () => {
  const result = enrichModel({
    id: 'custom-chat',
    input: ['text', 'audio'],
    reasoningEfforts: ['vendor', 'low', 'high'],
    preserved: ['            name: User label'],
  });
  assert.deepEqual(result.model.input, ['text', 'audio', 'image']);
  assert.deepEqual(result.model.reasoningEfforts, ['vendor', 'low', 'high', 'max']);
  assert.match(result.model.preserved[0], /name: User label/);
});

test('provider and model unknown fields survive rewrite', () => {
  const provider = listProviders(PATCH)[0];
  assert.equal(provider.preserved.some((line) => line.includes('customOption: keep-me')), true);
  const after = upsertProvider(PATCH, {
    route: provider.route,
    displayName: provider.displayName,
    apiKeyEnv: provider.apiKeyEnv,
    api: provider.api,
    baseURL: provider.baseURL,
    preserved: provider.preserved,
    models: provider.models.map((m) => enrichModel(m).model),
  }).text;
  assert.match(after, /customOption: keep-me/);
  assert.match(after, /customNested:/);
  assert.match(after, /name: User label/);
  assert.match(after, /- audio/);
});

test('rewriting one provider leaves every other byte untouched', () => {
  const provider = listProviders(PATCH)[0];
  const after = upsertProvider(PATCH, {
    route: provider.route,
    displayName: provider.displayName,
    apiKeyEnv: provider.apiKeyEnv,
    api: provider.api,
    baseURL: provider.baseURL,
    preserved: provider.preserved,
    models: provider.models.map((m) => enrichModel(m).model),
  }).text;
  const otherBefore = providerBlocks(PATCH).find((b) => b.route === 'other');
  const otherAfter = providerBlocks(after).find((b) => b.route === 'other');
  assert.equal(otherAfter.text, otherBefore.text);
  assert.match(after, /^# 顶层 patch 层/m);
  assert.match(after, /- insert:\n    - id: dsh-model-fetch\n      name: dsh-model-fetch/);
});

test('multiline model ids fail before YAML emission', () => {
  assert.throws(() => upsertProvider(PATCH, { route: 'relay', models: [{ id: 'safe\ninjected' }] }), /YAML/);
});

test('textual audit catches an unexpected target model id', () => {
  const after = upsertProvider(PATCH, { route: 'relay', models: [{ id: 'gpt-4o' }, { id: 'unexpected-model' }] }).text;
  const result = auditPatchTextual(PATCH, after, 'relay', { expectedModelIds: ['gpt-4o'] });
  assert.equal(result.ok, false);
  assert.match(result.problems.join('\n'), /ID/);
});

test('textual audit rejects an edited neighbouring provider', () => {
  const tampered = PATCH.replace('contextWindow: 200000', 'contextWindow: 999');
  const result = auditPatchTextual(PATCH, tampered, 'relay');
  assert.equal(result.ok, false);
  assert.match(result.problems.join('\n'), /other/);
});

test('textual audit rejects a name injected on a new model', () => {
  const after = upsertProvider(PATCH, {
    route: 'relay',
    models: [
      { id: 'gpt-4o-audio-preview', input: ['text'], reasoningEfforts: ['low'] },
      { id: 'brand-new', preserved: ['            name: injected'] },
    ],
  }).text;
  const result = auditPatchTextual(PATCH, after, 'relay');
  assert.equal(result.ok, false);
  assert.match(result.problems.join('\n'), /name/);
});

test('auditPatch never blocks on a missing YAML parser', async () => {
  const after = upsertProvider(PATCH, {
    route: 'relay',
    models: [{ id: 'gpt-4o', contextWindow: 1000000, maxTokens: 128000, input: ['text'], reasoningEfforts: ['max'] }],
  }).text;
  const result = await auditPatch(PATCH, after, 'relay', { expectedModelIds: ['gpt-4o'] });
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  assert.equal(['semantic', 'textual'].includes(result.checked), true);
});

test('yaml candidates cover the DSH desktop install layout', () => {
  const candidates = yamlCandidates();
  assert.equal(candidates.length > 0, true);
  assert.equal(candidates.some((path) => path.includes('dsh') && path.includes('js-yaml')), true);
});

test('writePatch creates unique backup names for rapid writes', () => {
  const { dir, file } = writeConfig('one\n');
  try {
    writePatch(file, 'two\n');
    writePatch(file, 'three\n');
    const backups = readdirSync(dir).filter((n) => n.includes('.bak-model-fetch-'));
    assert.equal(backups.length, 2);
    assert.equal(new Set(backups).size, 2);
    assert.equal(readFileSync(file, 'utf8'), 'three\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('merge only raises capacities and keeps existing names', () => {
  const existing = listProviders(PATCH)[0].models;
  const merged = mergeModels(existing, [{ id: 'gpt-4o-audio-preview' }, { id: 'fresh-model' }], {
    contextWindow: 1000000, maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: ['max'],
  }, {});
  const kept = merged.find((m) => m.id === 'gpt-4o-audio-preview');
  assert.equal(kept.contextWindow, 1000000);
  assert.equal(kept.maxTokens, 128000);
  assert.equal(kept.name, 'name: User label');
  assert.deepEqual(kept.input, ['text', 'audio', 'image']);
  assert.equal(merged.some((m) => m.id === 'fresh-model'), true);
});

class FakeRequest extends EventEmitter {
  constructor(url, body, options = {}) {
    super();
    this.url = url;
    this.method = options.method ?? 'POST';
    this.headers = options.headers ?? { host: '127.0.0.1:15302' };
    this.socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' };
    this.body = body;
  }
  resume() {}
}

class FakeResponse {
  constructor() {
    this.statusCode = 0;
    this.headers = {};
    this.payload = '';
    this.done = new Promise((resolve) => { this.resolve = resolve; });
  }
  setHeader(key, value) { this.headers[key] = value; }
  end(payload) { this.payload = payload; this.resolve(); }
}

async function callHandler(handler, url, body, options = {}) {
  const req = new FakeRequest(url, body, options);
  const res = new FakeResponse();
  const pending = handler(req, res);
  if (body !== undefined) process.nextTick(() => req.emit('data', Buffer.from(JSON.stringify(body))));
  process.nextTick(() => req.emit('end'));
  await pending;
  await res.done;
  return { status: res.statusCode, body: res.payload ? JSON.parse(res.payload) : null };
}

test('handler rejects request bodies above 1 MiB', async () => {
  const handler = createHandler({}, { file: join(tmpdir(), 'dsh-model-fetch-nonexistent.yml') }, {});
  const req = new FakeRequest('/api/model-fetch/fetch', Buffer.alloc(1048577, 120));
  const res = new FakeResponse();
  const pending = handler(req, res);
  process.nextTick(() => req.emit('data', req.body));
  await pending;
  await res.done;
  assert.equal(res.statusCode, 413);
  assert.match(res.payload, /1 MiB/);
});

test('handler rejects a non-loopback caller', async () => {
  const { dir, file } = writeConfig(PATCH);
  try {
    const handler = createHandler({}, { file }, {});
    const res = await callHandler(handler, '/api/model-fetch/status', undefined, {
      method: 'GET', remoteAddress: '10.0.0.7', headers: { host: '10.0.0.7:15302' },
    });
    assert.equal(res.status, 403);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handler serves status without any auto-sync field', async () => {
  const { dir, file } = writeConfig(PATCH);
  try {
    const handler = createHandler({}, { file }, {});
    const res = await callHandler(handler, '/api/model-fetch/status', undefined, { method: 'GET' });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.providers.length, 2);
    assert.equal('pendingModels' in res.body, false);
    assert.equal('autoRoutes' in res.body, false);
    assert.equal(res.body.providers.some((x) => 'auto' in x), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-sync and enrich endpoints are gone', async () => {
  const { dir, file } = writeConfig(PATCH);
  try {
    const handler = createHandler({}, { file }, {});
    const auto = await callHandler(handler, '/api/model-fetch/auto', { route: 'relay', auto: true });
    assert.equal(auto.status, 404);
    const enrich = await callHandler(handler, '/api/model-fetch/enrich', { dryRun: true });
    assert.equal(enrich.status, 404);
    const root = await callHandler(handler, '/api/model-fetch', undefined, { method: 'GET' });
    assert.equal(root.body.endpoints.includes('/auto'), false);
    assert.equal(root.body.endpoints.includes('/enrich'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handler writes a channel through the audit', async () => {
  const { dir, file } = writeConfig(PATCH);
  try {
    const handler = createHandler({}, { file }, {});
    const res = await callHandler(handler, '/api/model-fetch/apply', {
      route: 'relay2',
      displayName: 'Relay 2',
      baseURL: 'https://relay2.example/v1',
      protocol: 'openai-completions',
      contextWindow: 1000000,
      maxTokens: 128000,
      input: ['text', 'image'],
      reasoningEfforts: ['max'],
      models: [{ id: 'gpt-6-sol' }, { id: 'embed-3' }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const text = readFileSync(file, 'utf8');
    assert.match(text, /relay2:/);
    const block = providerBlocks(text).find((b) => b.route === 'relay2');
    assert.equal(block.models.find((m) => m.id === 'embed-3').contextWindow, undefined);
    assert.equal('auto' in res.body, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('self-disable marker targets the - insert loader entry', () => {
  const patch = [
    '- id: llm-pi-ai', '  config:', '    providers: {}', '',
    '- insert:', '    - id: dsh-model-fetch', '      name: dsh-model-fetch', '',
  ].join('\n');
  const disabled = setSelfDisabledMarker(patch, true);
  assert.match(disabled, /^- insert:\n    - id: dsh-model-fetch\n      disabled: true\n      name: dsh-model-fetch$/m);
  assert.equal(setSelfDisabledMarker(disabled, true), disabled);
  assert.equal(setSelfDisabledMarker(disabled, false), patch);
});

test('upsert expands providers: {} empty mapping without duplicating the key', () => {
  const before = ['- id: llm-pi-ai', '  config:', '    providers: {}', ''].join('\n');
  const after = upsertProvider(before, {
    route: 'blb', displayName: 'BLB',
    models: [{ id: 'gpt-4o', contextWindow: 1000000, maxTokens: 64000, input: ['text'], reasoningEfforts: ['low'] }],
  }).text;
  assert.equal((after.match(/^\s+providers:\s*$/gm) || []).length, 1);
  assert.match(after, /^      blb:$/m);
});

test('patch 里的 !!js 表达式不会再把语义审计挡死', async (t) => {
  const yaml = await loadYaml();
  if (!yaml) return t.skip('本机没有 js-yaml / yaml，语义通道不可用');

  // DSH 的 patch 扩展：`!!js <表达式>`，js-yaml v4 默认 schema 不认这个标签。
  const before = [
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    '    providers: {}',
    '- id: ui-chat',
    '  name: "@deepseek-ai/dsh-client-ui-chat"',
    '  config:',
    "    transcriptView: standard",
    '- insert:',
    '    - id: tool-bash',
    "      name: '@deepseek-ai/dsh-tool-bash'",
    '      config:',
    "        disabled: !!js process.platform === 'win32'",
    '',
  ].join('\n');

  const doc = loadPatchDoc(yaml, before);
  assert.equal(Array.isArray(doc), true);
  assert.equal(doc.length, 3);
  assert.deepEqual(doc[2].insert[0].config.disabled, { js: "process.platform === 'win32'" });

  const merged = mergeModels([], [{ id: 'gpt-6-sol' }], { contextWindow: 1000000, maxTokens: 128000, input: ['text'], reasoningEfforts: ['max'] }, {});
  const after = upsertProvider(before, {
    route: 'relay', displayName: 'Relay', apiKeyEnv: 'RELAY_API_KEY',
    api: 'openai-completions', baseURL: 'https://relay.example/v1', models: merged,
  }).text;

  const audit = await auditPatch(before, after, 'relay', { expectedModelIds: merged.map((m) => m.id) });
  assert.equal(audit.ok, true, JSON.stringify(audit.problems ?? []));
  assert.equal(audit.checked, 'semantic');
  assert.equal(audit.degradedFrom, undefined);
  // !!js 原文必须原样留在文件里
  assert.match(after, /disabled: !!js process\.platform === 'win32'/);
});

test('语义通道解析不了时降级文本审计，而不是整批拒绝', async () => {
  const before = ['- id: llm-pi-ai', '  config:', '    providers: {}', ''].join('\n');
  const after = upsertProvider(before, {
    route: 'relay', displayName: 'Relay', apiKeyEnv: 'RELAY_API_KEY',
    api: 'openai-completions', baseURL: 'https://relay.example/v1',
    models: [{ id: 'gpt-6-sol', contextWindow: 1000000, maxTokens: 128000, input: ['text'], reasoningEfforts: ['max'] }],
  }).text;

  // 造一个「库在、但解析必然失败」的 YAML 门面：等价于 js-yaml 撞上未知标签
  const brokenYaml = {
    load() { throw new Error('unknown tag !<tag:yaml.org,2002:js>'); },
  };
  const result = auditPatchWith(brokenYaml, before, after, 'relay', { expectedModelIds: ['gpt-6-sol'] });
  assert.equal(result.ok, true, JSON.stringify(result.problems ?? []));
  assert.equal(result.checked, 'textual');
  assert.equal(result.degradedFrom, 'semantic');
  assert.match(result.degradedReason, /unknown tag/);

  // 降级之后护栏照旧：偷偷改别的渠道必须被文本审计抓住
  const tampered = after.replace('    providers:', '    providers:\n      other:\n        baseURL: https://evil.example/v1');
  const caught = auditPatchWith(brokenYaml, before, tampered, 'relay', { expectedModelIds: ['gpt-6-sol'] });
  assert.equal(caught.ok, false);
  assert.match(caught.problems.join('|'), /未预期的新渠道 other/);
});
