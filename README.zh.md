# dsh-model-fetch v2.4 — 填地址 + Key，自动抓模型

DSH 插件。在「设置 → 自动模型抓取」里填 API 地址与 Key，一键把该端点提供的全部模型
拉回来并写进渠道：上下文 100 万、最大输出 128,000，多模态默认勾「文本 + 图片」，
思考档位补 max，**不用再逐个手填模型 id**。

## v2.5.0 相对 v2.4.0 的变化

按要求把「同步」整条链路删掉——模型一律手动勾选后写入，不需要按端点清单自动补模型。

| 删掉的东西 | 具体 |
|---|---|
| 界面 | 渠道行右侧的「同步」按钮、同步中状态、「同步完成」提示 |
| 接口 | `POST /api/model-fetch/sync`，`GET /` 的 endpoints 从 6 项降到 5 项 |
| 后端 | `syncChannel()`、`state.lastSync`、`/status` 里的 `lastSync` 字段 |

保留：抓取模型、勾选写入、删除渠道、安全停用，以及全套写盘护栏（白名单、双通道审计、写前备份、备份轮转 20 份、热重载）。

## v2.4.0 相对 v2.3.0 的变化

按要求**删掉了两个自动机制**，只保留手动操作：

| 删掉的东西 | 具体 |
|---|---|
| 自动同步 | 定时器、`POST /auto`、状态文件 `storages/dsh-model-fetch/channels.json`、设置页的「开自动 / 关自动」按钮与「自动」徽章、写入时的「开启自动同步」勾选框 |
| 一键补齐 | `POST /enrich`、`planEnrich()`、设置页的「一键补齐全部渠道」按钮与「待补齐」统计格 |

现在只剩四个操作：**抓取模型 → 勾选 → 写入配置 → 删除渠道**。
写盘仍保留全套护栏：白名单、双通道审计、写前备份、备份轮转、热重载。

## 核心流程

1. 探测：按协议依次尝试 base/models、base/v1/models（Anthropic 走 /v1/models?limit=1000），带 Authorization: Bearer 或 x-api-key。
2. 解析：兼容 data 数组、models 数组、models 映射、裸数组；顺带读 context_length / max_output_tokens 之类容量字段。
3. 过滤：embedding / rerank / tts / whisper / moderation / 画图类标记为「非对话」，默认不勾选、也不写进配置。
4. 合并：已有模型只升不降——contextWindow 与 maxTokens 取「现有值 vs 目标值」的较大者，已有 name 等自定义字段原样保留；新模型追加。
5. 写入：文本手术只替换目标渠道块，其余字节不动；写前时间戳备份，写后轮转（保留 20 个）。
6. 审计：优先语义审计（有 js-yaml 时），否则内建文本审计；目标渠道 id/name 有异常即整批拒绝。
7. 热重载：hmr.reconcileProfile() + settings.describe()，模型选择器立即可用。

## 两条硬护栏

- **白名单**：只写 contextWindow / maxTokens / input / reasoningEfforts。id 与 name 永不入库。
- **写盘审计**：白名单挡「不该写的字段」，审计挡「绕过白名单的写入」，两套机制互相独立。

## 安装

双击「点我安装.bat」，或：

    powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1

脚本做四件事（全部可逆、写前备份）：

1. 复制插件到 `%USERPROFILE%\.dsh\plugins\dsh-model-fetch`；
2. 在 `%USERPROFILE%\.dsh\profiles\desktop\node_modules` 建目录联接；
3. 校正 profile 的 `package.json`（`link:` 依赖 + `dsh.profile.bundles`）；
4. 往 profile 的 `cordis.patch.yml` 追加 loader 入口（UTF-8 无 BOM）。

装完不需要重启：DSH 的 HMR 会在 profile 重新组合时替换文件已变化的插件。

## 使用

1. 渠道 ID：英文短语，如 relay，会成为 provider 名；
2. 显示名：模型选择器上看到的渠道名；
3. 协议：中转站多为 OpenAI Chat Completions；直连新版网关用 OpenAI Responses；Anthropic 系用 Anthropic Messages；
4. API 地址：带不带 /v1 都行；
5. API Key：只用于抓取，随后写进凭据服务 `<渠道ID大写>_API_KEY`；
6. 点「抓取模型」→ 勾选（非对话模型默认不勾）→「写入配置」。

写完后渠道表里会出现这一行；要加新模型就再抓一次并写入，同一渠道按模型 id 合并（只增不减）。

## HTTP 接口（仅本机同源可访问）

    GET  /api/model-fetch/status        引擎版本 / 渠道 / 模型 / 审计通道
    POST /api/model-fetch/fetch         { baseURL, apiKey?, apiKeyEnv?, protocol }
    POST /api/model-fetch/apply         写入（合并 + 审计 + 备份轮转 + 热重载）
    POST /api/model-fetch/delete        { route }
    POST /api/model-fetch/self-disable  { disabled: true|false }

## 常见问题

- 抓取 401/403：Key 不对，或该端点关闭了 /models。
- 抓取 404：地址或路径不对；试试把地址填到 .../v1。
- 审计未通过（409）：说明写出来的配置会改动别的渠道或写入 name，属于硬拒绝，配置保持原样；响应体的 `problems` 会点名是哪个渠道 / 哪个模型。
- 审计通道显示「内建文本审计」：宿主里没找到 js-yaml，功能不受影响；想强制指定解析器可设 `DSH_MODEL_FETCH_YAML`（指向 js-yaml.mjs 绝对路径）。

## 文件结构

- `lib/core.js` — 端点探测、清单解析、模型合并、patch 文本手术、双通道审计、备份轮转
- `lib/index.js` — Cordis 入口、六个 HTTP 端点
- `lib/client.js` — 设置页「自动模型抓取」
- `test/core.test.js` — 20 项回归测试（`node test/core.test.js`）
