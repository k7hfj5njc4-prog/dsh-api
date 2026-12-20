# dsh-model-fetch changelog

## v2.5.1 — 修「写盘审计未通过，配置未被修改」全量 409

现象：点「写入配置」永远 409，`problems` 里是一句 `YAML 解析失败：unknown tag !<tag:yaml.org,2002:js>`；
引擎状态卡还显示「审计通道：js-yaml 语义审计」，看起来库是在的。

根因：DSH 的 patch 层允许 `disabled: !!js process.platform === 'win32'` 这类表达式（标签
`tag:yaml.org,2002:js`），js-yaml v4 默认 schema 不认，`yaml.load()` 直接抛异常。
`auditPatch()` 把「语义审计抛错」当成「审计不通过」，于是 before/after 一句都解析不了，
任何渠道、任何模型都写不进去。v2.2.0 只把「缺库」做成了降级，「库在但解析不了」漏了。

修法三条：

| 位置 | 改动 |
|---|---|
| `lib/core.js` `lenientSchema()` | 用 `yaml.Type` 给 `!!js` / `!!js/function` / `!!js/regexp` / `!!js/undefined` 注册标量类型，解析成 `{ js: '表达式原文' }`，写盘时原文一字不改 |
| `lib/core.js` `loadPatchDoc()` | 先带容错 schema 解析，失败再退回默认 schema 抛出真实语法错误，不掩盖问题 |
| `lib/core.js` `auditPatchWith()` | 语义通道抛错 → 自动降级内建文本审计，返回里带 `degradedFrom` / `degradedReason`；`auditPatch()` 保持不变签名 |

护栏一条没松：降级后的文本审计照样抓「未预期的新渠道 / 渠道被改动 / 新模型带 name」，
单测里两条都覆盖了。

验证（本机，真实 patch，784 行、14 处 `!!js`）：修复前 `yaml.load` 抛 unknown tag；修复后
解析出 17 个 loader 条目、`!!js` 保留 14 处，首写 `appended`、二次写 `replaced` 均
`audit.ok=true`；线上 `POST /api/model-fetch/apply` 从 409 变 200。

## v2.5.0 — 删除手动同步

使用者只要手动勾选模型，不需要「按端点清单补模型」，因此把同步整条链路移除。

| 位置 | 删掉的内容 |
|---|---|
| `lib/client.js` | 渠道行「同步」按钮、`doSync()`、`busy === "sync:"` 分支、同步结果提示 |
| `lib/index.js` | `POST /sync` 路由、`syncChannel()`、`MUTATING_ROUTES` 里的 `sync`、`state.lastSync`、`/status.lastSync`、`GET /` endpoints 里的 `/sync` |
| `locale/*.json` | `sync` 词条 |

保留：`/fetch`、`/apply`、`/delete`、`/self-disable` 与全部写盘护栏。

## v2.4.0 — 移除自动同步与一键补齐

按使用者要求把两个「自动」机制整体删掉，只保留手动链路。功能面收窄，写盘护栏一条没动。

### 删除的东西

| 位置 | 删掉的内容 |
|---|---|
| `lib/index.js` | `runAutoSync()`、`AUTO_SYNC_INTERVAL_MS` / `AUTO_SYNC_BOOT_DELAY_MS`、启动延迟与 `setInterval` 定时器、`POST /auto` 路由、所有 `state.auto*` 字段 |
| `lib/index.js` | `POST /enrich` 路由（一键补齐全部渠道） |
| `lib/core.js` | `resolveStatePath()`、`readState()` / `writeState()` / `rememberChannel()` / `forgetChannel()`、`planEnrich()` 及「自动同步状态」整节 |
| `lib/client.js` | 「开启自动同步」勾选框、渠道行的「开自动 / 关自动」按钮与「自动」徽章、「一键补齐全部渠道」按钮、「待补齐」统计格、`toggleAuto()` / `doEnrich()` |
| 运行期 | 不再读写 `%USERPROFILE%\.dsh\storages\dsh-model-fetch\channels.json` |
| 接口面 | `GET /` 的 `endpoints` 从 8 项降到 6 项；`/status` 去掉 `pendingModels` / `pendingChanges` / `autoRoutes` / 每渠道的 `auto` |

### 保留的东西（未改动）

- 端点探测：`base/models`、`base/v1/models`、Anthropic `/v1/models?limit=1000`、`x-api-key`。
- 清单解析：data / models 数组 / models 映射 / 裸数组；容量字段兼容多种拼写。
- 非对话模型短路（embedding / rerank / tts / whisper / 审核 / 画图）。
- 合并只升不降、name 与未知字段原样保留。
- 文本手术写盘、写前时间戳备份、备份轮转（20 个）。
- 双通道审计：有 js-yaml 走 semantic，没有走内建 textual；缺库绝不拒写。
- 白名单：只写 contextWindow / maxTokens / input / reasoningEfforts。
- 热重载、安全停用标记、回环同源性校验、1 MiB 请求体上限、变更串行队列。

### 验证

`node test/core.test.js` —— 20 项全绿，含三条针对本次删除的断言：

- `handler serves status without any auto-sync field`：`/status` 里没有 `pendingModels`、`autoRoutes`，渠道对象没有 `auto`；
- `auto-sync and enrich endpoints are gone`：`POST /auto` 与 `POST /enrich` 均返回 404，`GET /` 的端点清单里没有这两项；
- `handler writes a channel through the audit`：`/apply` 返回体里没有 `auto` 字段，非对话模型仍不写 contextWindow。

## v2.3.0 — 针对 DSH 0.2.1 的兼容修复（写盘全 409 的根因）

**背景**：插件在独立安装的 DSH 上能加载、能读状态，但任何写盘都返回 409
「写盘审计未通过」，等于只读插件。现场：`POST /api/model-fetch/enrich` →
`{"ok":false,"problems":["js-yaml 不可用，拒绝写入审计"]}`。

根因：`yamlCandidates()` 只找了 profile 的 `node_modules` 和 `process.cwd()`，
而宿主的 js-yaml 在 `D:\Program Files\DSH\resources\app\dsh\node_modules\js-yaml\dist\js-yaml.mjs`。

| 缺陷 | 2.2.0 行为 | 修法 |
|---|---|---|
| js-yaml 解析不到 | 所有写盘 409 | 候选路径从 `process.execPath` / `resourcesPath` 逐层上溯，覆盖独立安装布局 |
| 缺 YAML 库即拒写 | 硬失败 | 新增内建文本审计：其余渠道逐字节比对，目标渠道比对 id/name |
| 审计通道不可见 | 无提示 | `/status` 与设置页显示 semantic / textual |
| 同步无变化也写盘 | 每次 sync 都产生备份 | 文本无差异直接返回 `changed:false` |
| 容量单位错 | 1M 算成 1048576 | 改 1K=1000、1M=1000000，与 `planModel()` 一致 |
| `install.ps1` 破坏中文 | PS 5.1 按 ANSI 写 patch | 全部改 `.NET` UTF8(no BOM)，并补齐 `package.json` 的依赖与 bundles |

## v2.2.0 — 写入安全与并发边界修复

- 新模型按系列默认输出上限落盘；多行模型 ID、重复候选、意外目标模型 ID 会被过滤或审计拒绝。
- 重写渠道时保留未知 provider 字段、嵌套配置、模型 name、音频等输入类型与自定义思考档位。
- 配置写入加入变更队列、唯一备份名和临时文件替换；请求体超过 1 MiB 返回 413。
- 设置页把 API Key 作为密码输入，成功写入后清空前端状态；新增 Node 回归测试。

## v2.1.0 — 口径对齐 dsh-model-auto-enricher

- 上下文 1,000,000；最大输出 128,000；多模态默认 text + image；思考档位默认 max。
- 新增 `planModel(id)` / `enrichModel(model)`；非对话模型在渲染处短路。

## v2.0.0 — 按 dsh-model-auto-enricher 的工程标准重写

- 白名单只写 4 个字段，name 永不入库；覆盖式写入改为保留字段；写盘审计；备份轮转；安全停用。

## v1.0.0 — 首版

端点探测、清单解析、patch 文本手术、凭据写入、热重载、设置页表单。
