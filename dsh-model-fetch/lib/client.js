// dsh-model-fetch — 浏览器端（client plugin bundle）
//
// 由 dsh-client-modules 的 lazy-CJS 模块表加载（window.__ModuleLoader__.load）。
// 贡献一个 settings.section 页面「自动模型抓取」：
//   ① 引擎状态卡：版本 / 渠道数 / 模型数 / 审计通道
//   ② 渠道表：模型数、删除
//   ③ 新建/更新表单：地址、Key、协议、容量、思考档位
//   ④ 抓取结果勾选与写入结果面板
(function (root) {
  "use strict";
  if (!root) return;
  if (!root.__ModuleLoader__ || typeof root.__ModuleLoader__.load !== "function") return;

  root.__ModuleLoader__.load({
    id: "dsh-model-fetch",
    factory: function (require) {
      var module = { exports: {} };
      var exports = module.exports;
      Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

      var React = null;
      try { React = require("react") || null; } catch (e) { React = null; }

      var NS = "dsh-model-fetch";
      var API = "/api/model-fetch";
      var h = React && React.createElement ? React.createElement.bind(React) : null;
      var useState = React && React.useState ? React.useState.bind(React) : null;
      var useEffect = React && React.useEffect ? React.useEffect.bind(React) : null;
      var useCallback = React && React.useCallback ? React.useCallback.bind(React) : null;

      var UI_zh = {
        nav: "自动模型抓取",
        title: "自动模型抓取",
        subtitle: "填地址和 Key，拉回该端点的全部模型并写进渠道：上下文 1M、最大输出 128K。",
      };
      var UI_en = {
        nav: "Model auto-fetch",
        title: "Model auto-fetch",
        subtitle: "Paste an API base and key, pull every model the endpoint serves, and write the channel with 1M context and 128K output.",
      };

      var S = {
        wrap: { display: "flex", flexDirection: "column", gap: "14px", padding: "4px 2px 18px" },
        title: { fontSize: "15px", fontWeight: 600 },
        subtitle: { fontSize: "12px", opacity: 0.62, lineHeight: "18px" },
        card: { border: "1px solid rgba(127,127,127,0.22)", borderRadius: "10px", padding: "12px 14px", display: "flex", flexDirection: "column", gap: "10px", background: "rgba(127,127,127,0.05)" },
        cardTitle: { fontSize: "12px", fontWeight: 600, opacity: 0.78 },
        hint: { fontSize: "11.5px", opacity: 0.6, lineHeight: "17px" },
        grid: { display: "flex", flexWrap: "wrap", gap: "10px" },
        field: { display: "flex", flexDirection: "column", gap: "4px", minWidth: "168px", flex: "1 1 168px" },
        label: { fontSize: "11.5px", opacity: 0.72 },
        input: { width: "100%", boxSizing: "border-box", padding: "6px 8px", fontSize: "12.5px", borderRadius: "7px", border: "1px solid rgba(127,127,127,0.3)", background: "transparent", color: "inherit", outline: "none" },
        row: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" },
        btn: { padding: "7px 14px", fontSize: "12.5px", borderRadius: "8px", border: "1px solid rgba(127,127,127,0.32)", background: "rgba(127,127,127,0.1)", color: "inherit", cursor: "pointer" },
        primary: { padding: "7px 16px", fontSize: "12.5px", fontWeight: 600, borderRadius: "8px", border: "1px solid rgba(64,132,255,0.55)", background: "rgba(64,132,255,0.16)", color: "inherit", cursor: "pointer" },
        danger: { padding: "4px 9px", fontSize: "11.5px", borderRadius: "7px", border: "1px solid rgba(220,80,80,0.45)", background: "transparent", color: "inherit", cursor: "pointer" },
        tiny: { padding: "3px 9px", fontSize: "11.5px", borderRadius: "6px", border: "1px solid rgba(127,127,127,0.3)", background: "transparent", color: "inherit", cursor: "pointer" },
        list: { display: "flex", flexDirection: "column", gap: "2px", maxHeight: "320px", overflow: "auto" },
        item: { display: "flex", alignItems: "center", gap: "8px", padding: "4px 6px", fontSize: "12px", borderRadius: "6px" },
        mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "11.5px" },
        badge: { fontSize: "10.5px", padding: "1px 6px", borderRadius: "999px", border: "1px solid rgba(127,127,127,0.3)", opacity: 0.75 },
        ok: { fontSize: "12px", color: "#3fb950", lineHeight: "18px", whiteSpace: "pre-wrap" },
        err: { fontSize: "12px", color: "#f85149", lineHeight: "18px", whiteSpace: "pre-wrap" },
        stats: { display: "flex", flexWrap: "wrap", gap: "18px" },
        stat: { display: "flex", flexDirection: "column", gap: "2px" },
        statValue: { fontSize: "18px", fontWeight: 600, lineHeight: "22px" },
        statLabel: { fontSize: "11px", opacity: 0.6 },
      };

      function postJson(path, body) {
        return fetch(API + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) })
          .then(function (r) { return r.json().catch(function () { return { ok: false, error: "HTTP " + r.status }; }); });
      }
      function getJson(path) {
        return fetch(API + path, { method: "GET", headers: { accept: "application/json" } })
          .then(function (r) { return r.json().catch(function () { return { ok: false, error: "HTTP " + r.status }; }); });
      }

      function Field(props) {
        return h("label", { style: S.field },
          h("span", { style: S.label }, props.label),
          h("input", { type: props.type || "text", style: S.input, value: props.value, placeholder: props.placeholder || "", spellCheck: false, autoComplete: props.type === "password" ? "new-password" : undefined,
            onChange: function (e) { props.onChange(e.target.value); } }));
      }

      function SelectField(props) {
        return h("label", { style: S.field },
          h("span", { style: S.label }, props.label),
          h("select", { style: S.input, value: props.value, onChange: function (e) { props.onChange(e.target.value); } },
            props.options.map(function (o) { return h("option", { key: o.value, value: o.value }, o.label); })));
      }

      function Stat(props) {
        return h("div", { style: S.stat },
          h("div", { style: S.statValue }, String(props.value)),
          h("div", { style: S.statLabel }, props.label));
      }

      function ModelFetchView(props) {
        var t = props.t || function (k) { return UI_zh[k] || k; };

        var statusS = useState(null); var status = statusS[0]; var setStatus = statusS[1];
        var routeS = useState(""); var route = routeS[0]; var setRoute = routeS[1];
        var nameS = useState(""); var displayName = nameS[0]; var setDisplayName = nameS[1];
        var baseS = useState(""); var baseURL = baseS[0]; var setBaseURL = baseS[1];
        var keyS = useState(""); var apiKey = keyS[0]; var setApiKey = keyS[1];
        var envS = useState(""); var apiKeyEnv = envS[0]; var setApiKeyEnv = envS[1];
        var protoS = useState("openai-completions"); var protocol = protoS[0]; var setProtocol = protoS[1];
        var ctxS = useState("1000000"); var contextWindow = ctxS[0]; var setContextWindow = ctxS[1];
        var maxS = useState("128000"); var maxTokens = maxS[0]; var setMaxTokens = maxS[1];
        var visionS = useState(true); var vision = visionS[0]; var setVision = visionS[1];
        var effortS = useState("highx"); var effortPreset = effortS[0]; var setEffortPreset = effortS[1];
        var searchS = useState(""); var searchQuery = searchS[0]; var setSearchQuery = searchS[1];
        var candS = useState([]); var candidates = candS[0]; var setCandidates = candS[1];
        var selS = useState({}); var selected = selS[0]; var setSelected = selS[1];
        var busyS = useState(""); var busy = busyS[0]; var setBusy = busyS[1];
        var msgS = useState(null); var message = msgS[0]; var setMessage = msgS[1];
        var epS = useState(""); var endpoint = epS[0]; var setEndpoint = epS[1];
        var disS = useState(false); var disableArmed = disS[0]; var setDisableArmed = disS[1];

        var refresh = useCallback(function () {
          getJson("/status").then(function (reply) {
            if (reply && reply.ok) setStatus(reply);
            else setStatus({ ok: false, error: (reply && reply.error) || "读取失败" });
          }).catch(function (e) { setStatus({ ok: false, error: String(e && e.message ? e.message : e) }); });
        }, []);

        useEffect(function () { refresh(); }, []);

        function effortsFor() {
          return ["max", "high", "xhigh"];
        }

        // 1K = 1000、1M = 1000000（与 DSH 的容量口径一致；旧版按 1024 算会写偏）。
        function parseTokens(v) {
          if (typeof v === "number") return v > 0 ? Math.trunc(v) : undefined;
          var s = String(v == null ? "" : v).trim().toLowerCase().replace(/[,_\s]/g, "");
          if (!s) return undefined;
          var m = /^([\d.]+)([km]?)$/.exec(s);
          if (!m) return undefined;
          var n = parseFloat(m[1]);
          if (!isFinite(n) || n <= 0) return undefined;
          if (m[2] === "m") n *= 1000000;
          else if (m[2] === "k") n *= 1000;
          return Math.trunc(n);
        }

        function doFetch() {
          if (!baseURL.trim()) { setMessage({ kind: "err", text: "先填 API 地址" }); return; }
          setBusy("fetch"); setMessage(null);
          postJson("/fetch", { baseURL: baseURL.trim(), apiKey: apiKey.trim(), protocol: protocol, apiKeyEnv: apiKeyEnv.trim() })
            .then(function (reply) {
              setBusy("");
              if (!reply || reply.ok !== true) {
                setMessage({ kind: "err", text: (reply && reply.error) || "抓取失败" });
                setCandidates([]);
                return;
              }
              setEndpoint(reply.endpoint || "");
              var list = reply.candidates || [];
              setCandidates(list);
              var next = {};
              for (var i = 0; i < list.length; i += 1) next[list[i].id] = list[i].nonChat !== true;
              setSelected(next);
              var chat = list.filter(function (c) { return c.nonChat !== true; }).length;
              setMessage({ kind: "ok", text: "从 " + (reply.endpoint || "") + " 抓到 " + list.length + " 个模型，其中对话模型 " + chat + " 个（非对话默认不勾）" });
            })
            .catch(function (e) { setBusy(""); setMessage({ kind: "err", text: String(e && e.message ? e.message : e) }); });
        }

        function doApply() {
          var chosen = candidates.filter(function (c) { return selected[c.id] === true; });
          if (!route.trim()) { setMessage({ kind: "err", text: "先填渠道 ID" }); return; }
          if (chosen.length === 0) { setMessage({ kind: "err", text: "至少勾选一个模型" }); return; }
          setBusy("apply"); setMessage(null);
          postJson("/apply", {
            route: route.trim(),
            displayName: displayName.trim() || route.trim(),
            baseURL: baseURL.trim(),
            apiKey: apiKey.trim(),
            apiKeyEnv: apiKeyEnv.trim(),
            protocol: protocol,
            contextWindow: parseTokens(contextWindow) || 1000000,
            maxTokens: parseTokens(maxTokens) || 128000,
            input: vision ? ["text", "image"] : ["text"],
            reasoningEfforts: effortsFor(),
            models: chosen,
          }).then(function (reply) {
            setBusy("");
            if (!reply || reply.ok !== true) {
              setMessage({ kind: "err", text: (reply && reply.error) || "写入失败" + (reply && reply.problems ? "\n" + reply.problems.join("\n") : "") });
              return;
            }
            var lines = [
              "已写入 " + reply.route + "：" + reply.modelCount + " 个模型（" + reply.action + "，新增 " + reply.added + "）",
              "凭据引用：" + reply.apiKeyEnv + (reply.credential && reply.credential.stored ? "（密钥已保存）" : reply.credential && reply.credential.attempted ? "（密钥未保存：" + (reply.credential.error || "未知原因") + "）" : ""),
              "审计：" + (reply.audit && reply.audit.ok ? "通过（" + (reply.audit.checked || "semantic") + "）" : "未通过"),
            ];
            if (reply.preserved && reply.preserved.length > 0) lines.push("保留原有字段的模型：" + reply.preserved.join(", "));
            lines.push("备份：" + (reply.backupPath || "无") + "，已轮转旧备份 " + (reply.prunedBackups || 0) + " 个");
            lines.push("宿主热重载中，稍后模型选择器即可见。");
            setApiKey("");
            setMessage({ kind: "ok", text: lines.join("\n") });
            refresh();
          }).catch(function (e) { setBusy(""); setMessage({ kind: "err", text: String(e && e.message ? e.message : e) }); });
        }

        function doDelete(target) {
          setBusy("delete:" + target);
          postJson("/delete", { route: target }).then(function (reply) {
            setBusy("");
            if (reply && reply.ok) { setMessage({ kind: "ok", text: "已删除渠道 " + target }); refresh(); }
            else setMessage({ kind: "err", text: (reply && reply.error) || "删除失败" });
          }).catch(function (e) { setBusy(""); setMessage({ kind: "err", text: String(e && e.message ? e.message : e) }); });
        }

        function doDisable() {
          if (disableArmed !== true) { setDisableArmed(true); setMessage({ kind: "err", text: "再点一次确认：停用后本页会消失，插件只写 patch 的 disabled 标记，随时可恢复。" }); return; }
          setBusy("disable");
          postJson("/self-disable", { disabled: true }).then(function (reply) {
            setBusy(""); setDisableArmed(false);
            setMessage({ kind: "ok", text: reply && reply.ok ? "已写入停用标记，宿主重载后本页面消失（备份 " + (reply.backupPath || "无") + "）" : "停用失败" });
          }).catch(function (e) { setBusy(""); setDisableArmed(false); setMessage({ kind: "err", text: String(e && e.message ? e.message : e) }); });
        }

        var providers = (status && status.providers) || [];
        var visibleCandidates = candidates.filter(function (c) {
          var q = searchQuery.trim().toLowerCase();
          return !q || c.id.toLowerCase().indexOf(q) !== -1;
        });
        var selectedCount = candidates.filter(function (c) { return selected[c.id] === true; }).length;
        var totalModels = providers.reduce(function (s, p) { return s + (p.modelCount || 0); }, 0);
        var auditLabel = status && status.audit === "semantic" ? "js-yaml 语义审计" : "内建文本审计";

        return h("div", { style: S.wrap },
          h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } },
            h("div", { style: S.title }, t("title")),
            h("div", { style: S.subtitle }, t("subtitle"))),

          h("div", { style: S.card },
            h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
              h("div", { style: S.cardTitle }, "引擎状态"),
              h("button", { type: "button", style: S.tiny, onClick: refresh }, "刷新")),
            h("div", { style: S.stats },
              h(Stat, { value: (status && status.engineVersion) || "?", label: "引擎版本" }),
              h(Stat, { value: providers.length, label: "渠道" }),
              h(Stat, { value: totalModels, label: "模型" })),

            h("div", { style: S.hint }, status && status.ok ? "配置文件：" + status.file + "　·　审计通道：" + auditLabel : (status && status.error) || "读取中…")),

          h("div", { style: S.card },
            h("div", { style: S.cardTitle }, "渠道"),
            providers.length === 0
              ? h("div", { style: S.hint }, "还没有 llm-pi-ai 渠道，下面填好后写入即可。")
              : h("div", { style: S.list },
                  providers.map(function (p) {
                    return h("div", { key: p.route, style: S.item },
                      h("span", { style: S.mono }, p.route),
                      h("span", { style: S.badge }, p.modelCount + " 模型"),

                      h("span", { style: S.hint }, (p.displayName || "") + " " + (p.baseURL || "")),
                      h("span", { style: { flex: 1 } }),
                      h("button", { type: "button", style: S.danger, disabled: busy === "delete:" + p.route,
                        onClick: function () { doDelete(p.route); } }, "删除"));
                  })),

          h("div", { style: S.card },
            h("div", { style: S.cardTitle }, "① 渠道与端点"),
            h("div", { style: S.grid },
              h(Field, { label: "渠道 ID（英文）", value: route, placeholder: "例如 relay", onChange: setRoute }),
              h(Field, { label: "显示名", value: displayName, placeholder: "例如 中转站", onChange: setDisplayName }),
              h(SelectField, { label: "协议", value: protocol, onChange: setProtocol, options: [
                { value: "openai-completions", label: "OpenAI Chat Completions" },
                { value: "openai-responses", label: "OpenAI Responses" },
                { value: "anthropic-messages", label: "Anthropic Messages" }] })),
            h("div", { style: S.grid },
              h(Field, { label: "API 地址", value: baseURL, placeholder: "https://gateway.example/v1", onChange: setBaseURL }),
              h(Field, { label: "API Key（只用于抓取，可留空用已有凭据）", value: apiKey, placeholder: "sk-...", type: "password", onChange: setApiKey }),
              h(Field, { label: "凭据引用名（留空自动生成）", value: apiKeyEnv, placeholder: "RELAY_API_KEY", onChange: setApiKeyEnv })),
            h("div", { style: S.row },
              h("button", { type: "button", style: S.primary, disabled: busy === "fetch" || busy === "apply", onClick: doFetch },
                busy === "fetch" ? "抓取中…" : "② 抓取模型"),
              h("span", { style: S.hint }, endpoint ? "命中端点：" + endpoint : "会依次尝试 {base}/models 与 {base}/v1/models"))),

          h("div", { style: S.card },
            h("div", { style: S.cardTitle }, "③ 规格与写入"),
            h("div", { style: S.grid },
              h(Field, { label: "上下文窗口", value: contextWindow, placeholder: "1000000（也接受 1M）", onChange: setContextWindow }),
              h(Field, { label: "最大输出 token", value: maxTokens, placeholder: "128000（也接受 128K）", onChange: setMaxTokens }),
              h(SelectField, { label: "思考档位", value: effortPreset, onChange: setEffortPreset, options: [
                { value: "highx", label: "high/xhigh/max" }] })),
            h("label", { style: { display: "flex", gap: "6px", alignItems: "center", fontSize: "12px" } },
              h("input", { type: "checkbox", checked: vision, onChange: function (e) { setVision(e.target.checked === true); } }),
              h("span", null, "声明视觉输入（input: text + image）")),
            h("div", { style: S.row },
              h("button", { type: "button", style: S.primary, disabled: busy === "apply" || selectedCount === 0, onClick: doApply },
                busy === "apply" ? "写入中…" : "写入配置（" + selectedCount + " 个模型）"),
              h("button", { type: "button", style: S.btn, onClick: function () {
                var n = {};
                visibleCandidates.forEach(function (c) { if (c.nonChat !== true) n[c.id] = true; });
                setSelected(n);
              } }, "全选筛选结果"),
              h("button", { type: "button", style: S.btn, onClick: function () { setSelected({}); } }, "全不选")),
            candidates.length === 0
              ? h("div", { style: S.hint }, "还没抓取。抓取结果会列在这里，非对话模型默认不勾选。")
              : h("div", null,
                  h("div", { style: S.row },
                    h("input", { type: "text", style: S.input, value: searchQuery, placeholder: "搜索模型 id，例如 gpt-6 或 claude…", spellCheck: false,
                      onChange: function (e) { setSearchQuery(e.target.value); } }),
                    h("span", { style: S.hint }, "匹配 " + visibleCandidates.length + " / " + candidates.length)),
                  h("div", { style: S.list },
                    visibleCandidates.map(function (c) {
                      return h("label", { key: c.id, style: S.item },
                        h("input", { type: "checkbox", checked: selected[c.id] === true,
                          onChange: function (e) { var n = Object.assign({}, selected); n[c.id] = e.target.checked === true; setSelected(n); } }),
                        h("span", { style: S.mono }, c.id),
                        c.nonChat ? h("span", { style: S.badge }, "非对话") : null,
                        c.contextWindow ? h("span", { style: S.badge }, "ctx " + c.contextWindow) : null,
                        c.maxTokens ? h("span", { style: S.badge }, "out " + c.maxTokens) : null);
                    }))))),

          message ? h("div", { style: message.kind === "ok" ? S.ok : S.err }, message.text) : null,

          h("div", { style: S.card },
            h("div", { style: S.cardTitle }, "安全停用"),
            h("div", { style: S.hint }, "只往 patch 写一条 disabled 标记，不动 bundles 声明，随时可以恢复；停用后本页消失。"),
            h("div", { style: S.row },
              h("button", { type: "button", style: disableArmed ? S.danger : S.btn, disabled: busy === "disable", onClick: doDisable },
                disableArmed ? "确认停用" : "停用本插件"))));
      }

      var inject = ["locale", "slots"];

      function ctxTranslator(ctx) {
        return function (key) {
          try {
            if (ctx && ctx.locale && typeof ctx.locale.bind === "function") {
              var bound = ctx.locale.bind(NS);
              if (typeof bound === "function") {
                var text = bound(key);
                if (typeof text === "string" && text.length > 0 && text !== key) return text;
              }
            }
          } catch (e) { /* 回落静态词条 */ }
          return UI_zh[key] || key;
        };
      }

      function apply(ctx) {
        try {
          if (!React || typeof React.createElement !== "function" || !h || !useState || !useEffect) return;
          if (!ctx || !ctx.slots || typeof ctx.slots.inject !== "function") return;

          var t = ctxTranslator(ctx);

          try {
            if (ctx.locale && typeof ctx.locale.register === "function") {
              ctx.effect(function () { return ctx.locale.register(NS, { zh: UI_zh, en: UI_en }); }, NS + ": dictionaries");
            }
          } catch (e) {
            try { console.warn("[dsh-model-fetch] locale register failed", e); } catch (e2) {}
          }

          ctx.slots.inject("settings.section", function () {
            return ctx.slots.register({
              name: "settings.section",
              id: "model-fetch-section",
              order: 66,
              label: function () { try { return t("nav"); } catch (e) { return "自动模型抓取"; } },
              locale: NS,
              inject: function () { return { t: t }; },
            }, function () {
              return React.createElement(ModelFetchView, { ctx: ctx, t: t });
            });
          });

          try { console.log("[dsh-model-fetch] settings.section 已注册（id=model-fetch-section, order=66）"); } catch (e) {}
        } catch (error) {
          try { console.error("[dsh-model-fetch] settings page unavailable", error); } catch (e2) {}
        }
      }

      exports.inject = inject;
      exports.apply = apply;
      exports.NS = NS;
      exports.ModelFetchView = ModelFetchView;
      return module.exports;
    },
  });
})(typeof window !== "undefined" ? window : typeof self !== "undefined" ? self : null);
