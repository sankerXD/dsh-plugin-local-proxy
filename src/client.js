/**
 * dsh-plugin-local-proxy —— 浏览器半边：
 * 1. 输入框底部模型选择器左侧新增「代理」按钮（slot: conversation.input.right, order: 18）；
 * 2. 点击弹出浮层（portal 到 document.body），内置「模型 / 记录 / 设置」三页；
 * 3. 同时注册到 DSH 设置页「本地代理」（slot: settings.section），提供宽屏设置与任务追踪。
 *
 * @module src/client.js
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-local-proxy',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const React = require('react')
    const ReactDOM = require('react-dom')
    const { createElement: h, useCallback, useEffect, useRef, useState } = React

    const API = '/api/local-proxy'
    const inject = ['slots']
    const POP_W = 348

    function locale() {
      return document.documentElement?.lang || document.body?.lang || globalThis.navigator?.language || 'zh'
    }
    const tr = (zh, en) => /^zh/i.test(locale()) ? zh : en
    function useHostLocale() {
      const [, update] = useState(locale)
      useEffect(() => {
        const refresh = () => update(locale())
        const observer = new MutationObserver(refresh)
        for (const node of [document.documentElement, document.body])
          if (node) observer.observe(node, { attributes: true, attributeFilter: ['lang'] })
        window.addEventListener('languagechange', refresh)
        return () => { observer.disconnect(); window.removeEventListener('languagechange', refresh) }
      }, [])
    }
    const permissionOptions = () => [
      { id: 'read_only', label: tr("🔍 只读", "🔍 Read"), desc: tr("仅读文件 / 搜索代码", "Read files and search code") },
      { id: 'edit_files', label: tr("✏️ 读写", "✏️ Edit"), desc: tr("可读写并修改工作区文件", "Read and edit workspace files") },
      { id: 'full_exec', label: tr("⚡ 执行", "⚡ Run"), desc: tr("读写文件 + 运行终端命令", "Edit files and run commands") },
    ]

    const CSS = `
.dlp_slot{display:inline-flex;align-items:center;min-width:0;flex:none}
.dlp_pill{display:inline-flex;align-items:center;gap:4px;height:28px;max-width:190px;padding:0 4px 0 8px;
  border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;
  color:var(--dsw-alias-label-secondary,#6b7280);
  font-family:inherit;font-size:13px;font-weight:500;line-height:20px;
  cursor:pointer;white-space:nowrap;transition:background-color .1s,color .1s}
.dlp_pill:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10));
  color:var(--dsw-alias-label-primary,inherit)}
.dlp_pill[data-on="1"]{color:var(--dsw-alias-brand-primary,#4d6bfe)}
.dlp_pill:disabled{opacity:.5;cursor:default}
.dlp_dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.dlp_name{overflow:hidden;text-overflow:ellipsis;min-width:0}
.dlp_caret{flex:none;opacity:.75}
.dlp_pop{position:fixed;z-index:2147483001;overflow:hidden;display:flex;flex-direction:column;
  max-height:min(70vh,520px);border-radius:12px;
  border:1px solid var(--dsw-alias-border-primary,rgba(127,127,127,.24));
  background:var(--dsw-alias-bg-elevated,#fff);box-shadow:0 12px 36px rgba(0,0,0,.20);
  color:var(--dsw-alias-label-primary,#111);font-size:12px;font-family:inherit}
.dlp_pop_hd{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px 6px;
  border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.16))}
.dlp_pop_title{font-weight:600;font-size:12.5px;display:flex;align-items:center;gap:6px}
.dlp_tabs{display:inline-flex;gap:2px;background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.10));
  padding:2px;border-radius:7px}
.dlp_tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#666);font-size:11px;
  font-weight:500;padding:3px 7px;border-radius:5px;cursor:pointer;font-family:inherit}
.dlp_tab[data-active="1"]{background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#111);
  font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.dlp_pop_bd{overflow:auto;padding:8px 10px 10px;display:flex;flex-direction:column;gap:8px}
.dlp_seg{display:grid;grid-template-columns:repeat(3,1fr);gap:4px}
.dlp_seg_btn{border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.22));background:transparent;
  color:var(--dsw-alias-label-secondary,#666);border-radius:7px;padding:4px 6px;font-size:11.5px;
  font-weight:500;cursor:pointer;font-family:inherit;transition:all .1s}
.dlp_seg_btn:hover{border-color:var(--dsw-alias-brand-primary,#4d6bfe)}
.dlp_seg_btn[data-active="1"]{border-color:var(--dsw-alias-brand-primary,#4d6bfe);
  background:rgba(77,107,254,.11);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}
.dlp_list{display:flex;flex-direction:column;gap:3px;max-height:200px;overflow:auto}
.dlp_item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:6px 8px;
  border:1px solid transparent;border-radius:8px;background:transparent;color:inherit;
  font-size:12px;text-align:left;cursor:pointer;font-family:inherit}
.dlp_item:hover{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.10))}
.dlp_item[data-active="1"]{border-color:rgba(77,107,254,.35);background:rgba(77,107,254,.09);
  color:var(--dsw-alias-brand-primary,#4d6bfe)}
.dlp_item_main{min-width:0;flex:1}
.dlp_item_title{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dlp_item_sub{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#888);font-family:ui-monospace,Menlo,monospace;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dlp_badge{font-size:10px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.12));
  color:var(--dsw-alias-label-secondary,#666);flex:none}
.dlp_badge[data-tone="ok"]{background:rgba(22,163,74,.14);color:#16a34a}
.dlp_badge[data-tone="warn"]{background:rgba(217,119,6,.15);color:#d97706}
.dlp_badge[data-tone="err"]{background:rgba(220,38,38,.14);color:#dc2626}
.dlp_row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dlp_btn{border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.26));background:transparent;
  color:var(--dsw-alias-label-primary,inherit);border-radius:7px;padding:5px 9px;font-size:11.5px;
  font-weight:500;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;justify-content:center;gap:4px}
.dlp_btn:hover:not(:disabled){background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.12))}
.dlp_btn:disabled{opacity:.5;cursor:not-allowed}
.dlp_btn[data-kind="primary"]{background:var(--dsw-alias-brand-primary,#4d6bfe);border-color:transparent;color:#fff;font-weight:600}
.dlp_btn[data-kind="danger"]{color:#dc2626;border-color:rgba(220,38,38,.35)}
.dlp_grow{flex:1 1 0}
.dlp_sep{height:1px;background:var(--dsw-alias-border-secondary,rgba(127,127,127,.16));margin:2px 0}
.dlp_field{display:flex;flex-direction:column;gap:3px}
.dlp_label{font-size:11px;color:var(--dsw-alias-label-secondary,#666);font-weight:500}
.dlp_input,.dlp_textarea{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-primary,rgba(127,127,127,.28));
  background:var(--dsw-alias-bg-primary,transparent);color:inherit;border-radius:7px;padding:6px 8px;
  font-size:12px;font-family:inherit;outline:none}
.dlp_input.mono{font-family:ui-monospace,Menlo,monospace;font-size:11.5px}
.dlp_input:focus,.dlp_textarea:focus{border-color:var(--dsw-alias-brand-primary,#4d6bfe)}
.dlp_grid2{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.dlp_note{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);line-height:1.45}
.dlp_banner{padding:6px 8px;border-radius:7px;font-size:11.5px;line-height:1.45;
  border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.22))}
.dlp_banner[data-tone="ok"]{border-color:rgba(22,163,74,.45);background:rgba(22,163,74,.10)}
.dlp_banner[data-tone="err"]{border-color:rgba(220,38,38,.45);background:rgba(220,38,38,.10);color:#dc2626}
.dlp_banner[data-tone="info"]{border-color:rgba(77,107,254,.4);background:rgba(77,107,254,.09)}
.dlp_code{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.10));border-radius:6px;padding:6px 8px;
  font-family:ui-monospace,Menlo,monospace;font-size:11px;white-space:pre-wrap;word-break:break-word;max-height:160px;overflow:auto}
.dlp_task{border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.2));border-radius:8px;overflow:hidden}
.dlp_task_hd{padding:6px 8px;cursor:pointer;display:flex;flex-direction:column;gap:2px}
.dlp_task_hd:hover{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.08))}
.dlp_task_bd{padding:7px 8px;border-top:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.16));display:flex;flex-direction:column;gap:5px}
.dlp_settings_wrap{display:flex;flex-direction:column;gap:14px;max-width:720px;padding:4px 0 24px;font-size:13px}
.dlp_card{border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.22));border-radius:10px;
  padding:14px 16px;display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-bg-elevated,transparent)}
.dlp_card_title{font-size:13.5px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:8px}
`

    async function apiJson(path, init) {
      const res = await fetch(`${API}${path}`, { cache: 'no-store', ...init })
      let body = null
      try {
        body = await res.json()
      } catch {
        body = null
      }
      if (!res.ok) throw new Error(body?.error ? String(body.error) : `HTTP ${res.status}`)
      return body ?? {}
    }

    function postJson(path, payload) {
      return apiJson(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      })
    }

    function progress(text) {
      if (!text || tr(true, false)) return text;
      if (text.startsWith("执行工具 ")) return "Running " + text.slice(5);
      if (text.startsWith("等待本地模型")) return "Waiting for model…";
      if (text.startsWith("初始化任务")) return "Starting task…";
      if (text.startsWith("原地续跑")) return "Resuming task…";
      if (text.startsWith("达到最大步数")) return "Step limit reached. Preparing report…";
      return text.replace(/^第 (\d+\/\d+) 轮：请求本地模型 /, "Turn $1 · Calling ")
        .replace(/^第 (\d+\/\d+) 轮：本地模型分析工具结果/, "Turn $1 · Reviewing results")
        .replace(/^第 (\d+\/\d+) 轮：流式生成中（(.*)）/, (_, turn, parts) =>
          "Turn " + turn + " · " + parts.replace("思考","Reasoning").replace("正文","Output").replace("工具调用","Calls"));
    }

    function fmtNum(n) {
      const num = Number(n || 0)
      if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`
      if (num >= 1000) return `${(num / 1000).toFixed(1)}k`
      return String(num)
    }

    function fmtSec(ms) {
      const s = Number(ms || 0) / 1000
      if (s < 60) return `${s.toFixed(1)}s`
      return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`
    }

    function shortModel(id) {
      if (!id) return tr("代理", "Agent")
      return id.length > 16 ? `${id.slice(0, 15)}…` : id
    }

    // ── 共享设置表单（弹窗和 DSH 设置页复用）────────────────────────────────

    function SettingsForm({ data, onDataChange, compact, onGoModels }) {
      const cfg = data?.config || {}
      const [baseUrl, setBaseUrl] = useState(cfg.baseUrl || 'http://127.0.0.1:8080/v1')
      const [apiKey, setApiKey] = useState('')
      const [showKey, setShowKey] = useState(false)
      const [revealedSavedKey, setRevealedSavedKey] = useState(false)
      const [clearKey, setClearKey] = useState(false)
      const [maxTurns, setMaxTurns] = useState(String(cfg.maxTurns ?? 16))
      const [timeoutSec, setTimeoutSec] = useState(String(cfg.timeoutSec ?? 300))
      const [maxTokens, setMaxTokens] = useState(String(cfg.maxTokens ?? 16384))
      const [temperature, setTemperature] = useState(String(cfg.temperature ?? 1))
      const [reasoningEffort, setReasoningEffort] = useState(String(cfg.reasoningEffort ?? ''))
      const [webSearch, setWebSearch] = useState(cfg.webSearch !== false)
      const [stripThinking, setStripThinking] = useState(cfg.stripThinking !== false)
      const [systemPromptExtra, setSystemPromptExtra] = useState(cfg.systemPromptExtra || '')
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null) // { tone, text }

      useEffect(() => {
        if (!data?.config) return
        setBaseUrl(data.config.baseUrl || 'http://127.0.0.1:8080/v1')
        setMaxTurns(String(data.config.maxTurns ?? 16))
        setTimeoutSec(String(data.config.timeoutSec ?? 300))
        setMaxTokens(String(data.config.maxTokens ?? 16384))
        setTemperature(String(data.config.temperature ?? 1))
        setReasoningEffort(String(data.config.reasoningEffort ?? ''))
        setWebSearch(data.config.webSearch !== false)
        setStripThinking(data.config.stripThinking !== false)
        setSystemPromptExtra(data.config.systemPromptExtra || '')
      }, [data?.config?.baseUrl, data?.config?.lastCheckedAt])

      const onToggleShowKey = async () => {
        if (showKey) {
          setShowKey(false)
          if (revealedSavedKey) {
            setApiKey('')
            setRevealedSavedKey(false)
          }
          return
        }
        if (!apiKey && cfg.hasApiKey) {
          try {
            const res = await postJson('/reveal-key', {})
            setApiKey(String(res?.apiKey || ''))
            setRevealedSavedKey(true)
          } catch (err) {
            setNotice({ tone: 'err', text: `${tr("读取已保存 Key 失败：", "Could not load saved key:")}${err?.message || err}` })
            return
          }
        }
        setShowKey(true)
      }

      const onTest = async () => {
        if (!baseUrl.trim()) {
          setNotice({ tone: 'err', text: tr("请先填写本地 API 地址", "Enter the local API URL first") })
          return
        }
        setBusy(true)
        setNotice(null)
        try {
          const res = await postJson('/test', {
            sessionId: data?.sessionId || '',
            baseUrl: baseUrl.trim(),
            apiKey: apiKey.trim() || undefined,
            clearApiKey: clearKey,
            save: true,
          })
          onDataChange(res)
          setApiKey('')
          setShowKey(false)
          setRevealedSavedKey(false)
          setClearKey(false)
          if (res.testResult?.ok) {
            const testResult = res.testResult
            setNotice({
              tone: 'ok',
              text: `${tr("✅ 连接成功（", "✅ Connected (")}${testResult.latencyMs}ms${testResult.isLlamaSwap ? ' · llama-swap' : ''}${tr("），已自动获取 ", "), found ")}${testResult.modelCount}${tr(" 个模型！", " models")}`,
            })
          } else {
            setNotice({ tone: 'err', text: `${tr("❌ 连接失败：", "❌ Connection failed:")}${res.testResult?.error || tr("未知错误", "Unknown error")}` })
          }
        } catch (err) {
          setNotice({ tone: 'err', text: `${tr("❌ 请求异常：", "❌ Request failed:")}${err?.message || err}` })
        } finally {
          setBusy(false)
        }
      }

      const onSaveAdv = async () => {
        setBusy(true)
        setNotice(null)
        try {
          const res = await postJson('/config', {
            sessionId: data?.sessionId || '',
            baseUrl: baseUrl.trim(),
            apiKey: apiKey.trim() || undefined,
            clearApiKey: clearKey,
            maxTurns: Number(maxTurns) || 16,
            timeoutSec: Number(timeoutSec) || 300,
            maxTokens: Number(maxTokens) || 16384,
            temperature: Number(temperature),
            reasoningEffort,
            webSearch,
            stripThinking,
            systemPromptExtra,
          })
          onDataChange(res)
          setApiKey('')
          setShowKey(false)
          setRevealedSavedKey(false)
          setClearKey(false)
          setNotice({ tone: 'ok', text: tr("✅ 参数已保存", "✅ Settings saved") })
        } catch (err) {
          setNotice({ tone: 'err', text: `${tr("保存失败：", "Could not save:")}${err?.message || err}` })
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h(
          'div',
          { className: 'dlp_field' },
          h('label', { className: 'dlp_label' }, tr("本地 API 地址 (Base URL，支持 llama-swap / OpenAI 兼容)", "Local API URL (llama-swap or OpenAI compatible)")),
          h('input', {
            className: 'dlp_input mono',
            type: 'url',
            value: baseUrl,
            placeholder: 'http://127.0.0.1:8080/v1',
            onChange: (e) => setBaseUrl(e.target.value),
          }),
        ),
        h(
          'div',
          { className: 'dlp_field' },
          h('label', { className: 'dlp_label' }, tr("API Key（可选）", "API key (optional)")),
          h(
            'div',
            { className: 'dlp_row' },
            h('input', {
              className: 'dlp_input mono dlp_grow',
              type: showKey ? 'text' : 'password',
              value: apiKey,
              placeholder: cfg.hasApiKey ? tr("已保存 API Key（留空保持不变）", "Key saved. Leave blank to keep it") : tr("无需鉴权可留空", "Leave blank if not required"),
              onChange: (e) => {
                setApiKey(e.target.value)
                setRevealedSavedKey(false)
              },
            }),
            h(
              'button',
              { type: 'button', className: 'dlp_btn', onClick: onToggleShowKey },
              showKey ? tr("隐藏", "Hide") : tr("显示", "Show"),
            ),
          ),
          cfg.hasApiKey
            ? h(
                'label',
                { style: { display: 'flex', alignItems: 'center', gap: '5px', fontSize: '11px', marginTop: '2px' } },
                h('input', {
                  type: 'checkbox',
                  checked: clearKey,
                  onChange: (e) => setClearKey(e.target.checked),
                }),
                tr("保存时清除已存储的 API Key", "Delete saved API key on save"),
              )
            : null,
        ),
        h(
          'button',
          { type: 'button', className: 'dlp_btn', 'data-kind': 'primary', disabled: busy, onClick: onTest },
          busy ? tr("⏳ 正在测试并获取模型...", "⏳ Connecting and loading models…") : tr("🔌 保存并测试连接（自动获取模型）", "🔌 Save and test connection"),
        ),
        notice
          ? h(
              'div',
              { className: 'dlp_banner', 'data-tone': notice.tone },
              h('div', null, notice.text),
              notice.tone === 'ok' && onGoModels
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dlp_btn',
                      style: { marginTop: '6px' },
                      onClick: onGoModels,
                    },
                    tr("去选择本地模型 →", "Select a local model →"),
                  )
                : null,
            )
          : null,
        h('div', { className: 'dlp_sep' }),
        h(
          'div',
          { className: 'dlp_grid2' },
          h(
            'div',
            { className: 'dlp_field' },
            h('label', { className: 'dlp_label' }, tr("最大工具步数 (1-40)", "Tool step limit (1–40)")),
            h('input', {
              className: 'dlp_input',
              type: 'number',
              min: 1,
              max: 40,
              value: maxTurns,
              onChange: (e) => setMaxTurns(e.target.value),
            }),
          ),
          h(
            'div',
            { className: 'dlp_field' },
            h('label', { className: 'dlp_label' }, tr("单轮超时秒数", "Timeout per turn (s)")),
            h('input', {
              className: 'dlp_input',
              type: 'number',
              min: 15,
              max: 600,
              value: timeoutSec,
              onChange: (e) => setTimeoutSec(e.target.value),
            }),
          ),
          h(
            'div',
            { className: 'dlp_field' },
            h('label', { className: 'dlp_label' }, tr("单轮最大输出 (最大 128K)", "Output per turn (up to 128K)")),
            h('input', {
              className: 'dlp_input',
              type: 'number',
              min: 256,
              max: 131072,
              step: 256,
              value: maxTokens,
              onChange: (e) => setMaxTokens(e.target.value),
            }),
          ),
          h(
            'div',
            { className: 'dlp_field' },
            h('label', { className: 'dlp_label' }, tr("采样温度 (0-2)", "Temperature (0–2)")),
            h('input', {
              className: 'dlp_input',
              type: 'number',
              min: 0,
              max: 2,
              step: 0.05,
              value: temperature,
              onChange: (e) => setTemperature(e.target.value),
            }),
          ),
        ),
        h(
          'div',
          { className: 'dlp_field' },
          h('label', { className: 'dlp_label' }, tr("思考等级 (Reasoning Effort)", "Reasoning effort")),
          h(
            'select',
            {
              className: 'dlp_input',
              value: reasoningEffort,
              onChange: (e) => setReasoningEffort(e.target.value),
            },
            h('option', { value: '' }, tr("跟随服务端默认（推荐）", "Server default (recommended)")),
            h('option', { value: 'none' }, tr("关闭思考 (none)", "Off (none)")),
            h('option', { value: 'low' }, tr("低 (low)", "Low")),
            h('option', { value: 'medium' }, tr("中 (medium)", "Medium")),
            h('option', { value: 'high' }, tr("高 (high)", "High")),
            h('option', { value: 'xhigh' }, tr("极高 (xhigh)", "Extra high (xhigh)")),
          ),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', cursor: 'pointer' } },
          h('input', {type:'checkbox',checked:webSearch,onChange:e=>setWebSearch(e.target.checked)}),
          tr("遇到困难时联网搜索（每次任务最多 6 次）", "Search the web when stuck (6 lookups per task)"),
        ),
        h('small',{className:'dlp_note'},tr("搜索词会发往 Bing、Stack Overflow 或 GitHub，敏感项目请关闭。", "Queries go to Bing, Stack Overflow or GitHub. Turn off for sensitive projects.")),
        h('label',{style:{display:'flex',alignItems:'center',gap:'6px',fontSize:'11.5px',cursor:'pointer'}},
          h('input', {
            type: 'checkbox',
            checked: stripThinking,
            onChange: (e) => setStripThinking(e.target.checked),
          }),
          tr("自动剥离 <think> 思考过程（汇报更精简、更省云端 Token）", "Remove <think> blocks to reduce cloud token usage"),
        ),
        !compact
          ? h(
              'div',
              { className: 'dlp_field' },
              h('label', { className: 'dlp_label' }, tr("附加本地 Worker 系统提示词（可选）", "Additional worker instructions (optional)")),
              h('textarea', {
                className: 'dlp_textarea',
                rows: 2,
                value: systemPromptExtra,
                placeholder: tr("例如：回复一律用中文；修改完代码后汇报 diff 摘要...", "For example, summarize the diff after editing code."),
                onChange: (e) => setSystemPromptExtra(e.target.value),
              }),
            )
          : null,
        h(
          'button',
          { type: 'button', className: 'dlp_btn', disabled: busy, onClick: onSaveAdv },
          tr("💾 保存高级参数", "💾 Save advanced settings"),
        ),
      )
    }

    // ── 共享任务记录 + 0 Token 本地直测 ─────────────────────────────────────

    function TasksPanel({ data, onDataChange }) {
      const [prompt, setPrompt] = useState('')
      const [testing, setTesting] = useState(false)
      const [testOut, setTestOut] = useState(null)
      const [testErr, setTestErr] = useState('')
      const [expandedId, setExpandedId] = useState(null)

      const tasks = data?.tasks || []

      const runQuickTest = async () => {
        if (!prompt.trim() || testing) return
        setTesting(true)
        setTestErr('')
        setTestOut(null)
        try {
          const res = await postJson('/quick-test', {
            sessionId: data?.sessionId || '',
            prompt: prompt.trim(),
            model: data?.session?.model || data?.config?.selectedModel || undefined,
          })
          onDataChange(res)
          setTestOut(res.quickTestResult)
        } catch (err) {
          setTestErr(String(err?.message || err))
        } finally {
          setTesting(false)
        }
      }

      const clearAll = async () => {
        try {
          const res = await postJson('/clear-history', { sessionId: data?.sessionId || '' })
          onDataChange(res)
          setExpandedId(null)
        } catch {
          /* ignore */
        }
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h(
          'div',
          { className: 'dlp_field' },
          h('label', { className: 'dlp_label' }, tr("🧪 本地直测（0 云端 Token）", "🧪 Local test (no cloud tokens)")),
          h(
            'div',
            { className: 'dlp_row' },
            h('input', {
              className: 'dlp_input dlp_grow',
              value: prompt,
              placeholder: tr("直接发一句话给当前本地模型测试...", "Send a test prompt to the selected model…"),
              onChange: (e) => setPrompt(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter') runQuickTest()
              },
            }),
            h(
              'button',
              { type: 'button', className: 'dlp_btn', disabled: testing, onClick: runQuickTest },
              testing ? tr("推理中...", "Generating…") : tr("发送", "Send"),
            ),
          ),
        ),
        testErr ? h('div', { className: 'dlp_banner', 'data-tone': 'err' }, testErr) : null,
        testOut
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              h(
                'div',
                { className: 'dlp_note' },
                `${testOut.model} · ${fmtSec(testOut.elapsedMs)}${tr(" · 本地 ", " · Local ")}${fmtNum(testOut.usage?.totalTokens || 0)} tok`,
              ),
              h('div', { className: 'dlp_code' }, testOut.reply),
            )
          : null,
        h('div', { className: 'dlp_sep' }),
        h(
          'div',
          { className: 'dlp_row', style: { justifyContent: 'space-between' } },
          h('span', { className: 'dlp_label' }, `${tr("历史派发记录 (", "Task history (")}${tasks.length})`),
          tasks.length > 0
            ? h('button', { type: 'button', className: 'dlp_btn', onClick: clearAll }, tr("清空", "Clear"))
            : null,
        ),
        tasks.length === 0
          ? h('div', { className: 'dlp_note' }, tr("暂无任务记录。开启「代理」后，主模型派发给本地模型的子任务会显示在这里。", "No tasks yet. Enable the agent to see delegated tasks here."))
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
              tasks.map((t) => {
                const open = expandedId === t.id
                const tone = t.status === 'completed' ? 'ok' : t.status === 'cancelled' ? 'warn' : 'err'
                const label = t.status === 'completed' ? tr("完成", "Done") : t.status === 'cancelled' ? tr("已终止", "Stopped") : tr("失败", "Failed")
                return h(
                  'div',
                  { key: t.id, className: 'dlp_task' },
                  h(
                    'div',
                    { className: 'dlp_task_hd', onClick: () => setExpandedId(open ? null : t.id) },
                    h(
                      'div',
                      { className: 'dlp_row', style: { justifyContent: 'space-between' } },
                      h('span', { className: 'dlp_item_sub' }, t.model),
                      h('span', { className: 'dlp_badge', 'data-tone': tone }, label),
                    ),
                    h('div', { style: { fontWeight: 500 } }, t.taskPreview || t.taskFull),
                    h(
                      'div',
                      { className: 'dlp_note' },
                      `${fmtSec(t.elapsedMs)}${tr(" · 工具 ", " · Tools ")}${t.toolCallsCount || 0}${tr(" 次 · 省云端 ~", " calls · Saved ~")}${fmtNum(t.estimatedSavedCloudTokens || 0)} tok`,
                    ),
                  ),
                  open
                    ? h(
                        'div',
                        { className: 'dlp_task_bd' },
                        t.filesModified?.length
                          ? h('div', { className: 'dlp_note' }, `${tr("修改文件：", "Files changed:")}${t.filesModified.join(', ')}`)
                          : null,
                        t.error ? h('div', { className: 'dlp_banner', 'data-tone': 'err' }, t.error) : null,
                        h('div', { className: 'dlp_code' }, t.finalReport || tr("(无文本汇报)", "(No text report)")),
                        t.steps?.length
                          ? h(
                              'details',
                              null,
                              h('summary', { className: 'dlp_note', style: { cursor: 'pointer' } }, `${tr("工具轨迹 (", "Tool activity (")}${t.steps.length}${tr(" 步)", " steps)")}`),
                              h(
                                'div',
                                { className: 'dlp_code', style: { marginTop: '4px' } },
                                t.steps
                                  .map((s, i) => `${i + 1}. [T${s.turn}] ${s.tool}(${s.args}) (${s.durationMs}ms)`)
                                  .join('\n'),
                              ),
                            )
                          : null,
                      )
                    : null,
                )
              }),
            ),
      )
    }

    // ── 底部输入框「代理」按钮 + 浮层 ────────────────────────────────────────

    function ProxyButton({ sessionId }) {
      useHostLocale()
      const [data, setData] = useState(null)
      const [open, setOpen] = useState(false)
      const [tab, setTab] = useState('models') // 'models' | 'tasks' | 'settings'
      const [busy, setBusy] = useState(false)
      const [statusMsg, setStatusMsg] = useState(null) // { tone, text }
      const [box, setBox] = useState(null)
      const anchorRef = useRef(null)

      const fetchState = useCallback(
        async (refresh = false) => {
          if (!sessionId) return
          try {
            const j = await apiJson(
              `/state?sessionId=${encodeURIComponent(sessionId)}${refresh ? '&refresh=1' : ''}`,
            )
            setData(j)
            if (j.probeError && refresh) {
              setStatusMsg({ tone: 'err', text: `${tr("刷新失败：", "Refresh failed:")}${j.probeError}` })
            }
          } catch (err) {
            setStatusMsg({ tone: 'err', text: String(err?.message || err) })
          }
        },
        [sessionId],
      )

      useEffect(() => {
        setData(null)
        setStatusMsg(null)
        setOpen(false)
        if (sessionId) fetchState(false)
      }, [sessionId, fetchState])

      // 有本地任务运行时轮询状态
      useEffect(() => {
        if (!open || !data?.activeTasks?.length) return undefined
        const t = setTimeout(() => fetchState(false), 2000)
        return () => clearTimeout(t)
      }, [open, data?.activeTasks?.length, fetchState])

      const place = useCallback(() => {
        const el = anchorRef.current
        if (!el) return
        const r = el.getBoundingClientRect()
        const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - POP_W - 8))
        const above = r.top > window.innerHeight - r.bottom
        setBox(
          above
            ? { left, width: POP_W, bottom: window.innerHeight - r.top + 6 }
            : { left, width: POP_W, top: r.bottom + 6 },
        )
      }, [])

      useEffect(() => {
        if (!open) return undefined
        place()
        const onMove = () => place()
        window.addEventListener('scroll', onMove, true)
        window.addEventListener('resize', onMove)
        return () => {
          window.removeEventListener('scroll', onMove, true)
          window.removeEventListener('resize', onMove)
        }
      }, [open, place])

      useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          const t = event.target
          if (!(t instanceof Node)) return
          if (anchorRef.current?.contains(t)) return
          if (t instanceof Element && t.closest?.('.dlp_pop')) return
          setOpen(false)
        }
        document.addEventListener('mousedown', onDown, true)
        return () => document.removeEventListener('mousedown', onDown, true)
      }, [open])

      if (!sessionId) return null

      const enabled = data?.session?.enabled === true
      const activeModel = data?.session?.model || data?.config?.selectedModel || ''
      const permMode = data?.session?.permissionMode || data?.config?.permissionMode || 'edit_files'
      const models = data?.config?.cachedModels || []
      const activeTasks = data?.activeTasks || []
      const isLlamaSwap = Boolean(data?.config?.isLlamaSwap)
      const pillLabel = enabled && activeModel ? shortModel(activeModel) : tr("代理", "Agent")

      const toggleSession = async (nextEnabled, modelId, nextPerm) => {
        if (busy) return
        setBusy(true)
        setStatusMsg(null)
        try {
          const res = await postJson('/session', {
            sessionId,
            enabled: nextEnabled,
            model: modelId || activeModel,
            permissionMode: nextPerm || permMode,
          })
          setData(res)
          if (nextEnabled) {
            setStatusMsg({ tone: 'ok', text: `${tr("已为本会话开启代理：", "Agent enabled for this chat:")}${modelId || activeModel}` })
          } else {
            setStatusMsg({ tone: 'info', text: tr("已关闭本会话本地代理", "Local agent off for this chat") })
          }
        } catch (err) {
          setStatusMsg({ tone: 'err', text: String(err?.message || err) })
        } finally {
          setBusy(false)
        }
      }

      const changePerm = async (nextPerm) => {
        if (busy || nextPerm === permMode) return
        setBusy(true)
        try {
          if (enabled) {
            const res = await postJson('/session', {
              sessionId,
              enabled: true,
              model: activeModel,
              permissionMode: nextPerm,
            })
            setData(res)
          } else {
            const res = await postJson('/config', { sessionId, permissionMode: nextPerm })
            setData(res)
          }
        } catch (err) {
          setStatusMsg({ tone: 'err', text: String(err?.message || err) })
        } finally {
          setBusy(false)
        }
      }

      const doWarmup = async () => {
        if (!activeModel || busy) return
        setBusy(true)
        setStatusMsg({ tone: 'info', text: `${tr("⏳ 正在预热加载 ", "⏳ Loading ")}${activeModel}...` })
        try {
          const res = await postJson('/warmup', { sessionId, model: activeModel })
          setData(res)
          setStatusMsg({
            tone: 'ok',
            text: `✅ ${activeModel}${tr(" 已加载就绪（", " Ready (")}${fmtSec(res.warmupResult?.elapsedMs)}）`,
          })
        } catch (err) {
          setStatusMsg({ tone: 'err', text: `${tr("预热失败：", "Warm-up failed:")}${err?.message || err}` })
        } finally {
          setBusy(false)
        }
      }

      const doUnload = async () => {
        if (busy) return
        setBusy(true)
        try {
          const res = await postJson('/unload', { sessionId })
          setData(res)
          setStatusMsg({ tone: 'ok', text: tr("🧊 已通知 llama-swap 释放显存", "🧊 Asked llama-swap to unload models") })
        } catch (err) {
          setStatusMsg({ tone: 'err', text: `${tr("释放失败：", "Unload failed:")}${err?.message || err}` })
        } finally {
          setBusy(false)
        }
      }

      const doCancel = async (taskId) => {
        try {
          const res = await postJson('/cancel', { sessionId, taskId })
          setData(res)
        } catch {
          /* ignore */
        }
      }

      const renderModelsTab = () =>
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          activeTasks.length > 0
            ? activeTasks.map((t) =>
                h(
                  'div',
                  { key: t.id, className: 'dlp_banner', 'data-tone': 'info' },
                  h(
                    'div',
                    { className: 'dlp_row', style: { justifyContent: 'space-between' } },
                    h('strong', null, `${tr("⏳ 执行中 · ", "⏳ Running · ")}${shortModel(t.model)}`),
                    h(
                      'button',
                      { type: 'button', className: 'dlp_btn', 'data-kind': 'danger', onClick: () => doCancel(t.id) },
                      tr("⏹ 终止", "⏹ Stop"),
                    ),
                  ),
                  h('div', { className: 'dlp_note' }, `Turn ${t.currentTurn}/${t.maxTurns} · ${progress(t.latestAction)}`),
                ),
              )
            : null,
          h(
            'div',
            null,
            h('div', { className: 'dlp_label', style: { marginBottom: '4px' } }, tr("本地执行权限上限", "Local permission limit")),
            h(
              'div',
              { className: 'dlp_seg' },
              permissionOptions().map((opt) =>
                h(
                  'button',
                  {
                    key: opt.id,
                    type: 'button',
                    className: 'dlp_seg_btn',
                    'data-active': permMode === opt.id ? '1' : '0',
                    title: opt.desc,
                    onClick: () => changePerm(opt.id),
                  },
                  opt.label,
                ),
              ),
            ),
          ),
          h(
            'div',
            null,
            h(
              'div',
              { className: 'dlp_row', style: { justifyContent: 'space-between', marginBottom: '4px' } },
              h('span', { className: 'dlp_label' }, tr("点选本地模型立即开启本会话代理", "Select a model to enable the agent for this chat")),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dlp_btn',
                  disabled: busy,
                  onClick: () => fetchState(true),
                },
                tr("刷新", "Refresh"),
              ),
            ),
            models.length === 0
              ? h(
                  'div',
                  { className: 'dlp_banner', 'data-tone': 'info' },
                  h('div', null, tr("尚未获取到可用模型。请先填入本地 API 地址与 Key 并测试连接。", "No models available. Enter your API URL and key, then test the connection.")),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dlp_btn',
                      'data-kind': 'primary',
                      style: { marginTop: '6px' },
                      onClick: () => setTab('settings'),
                    },
                    tr("去连接设置 →", "Connection settings →"),
                  ),
                )
              : h(
                  'div',
                  { className: 'dlp_list' },
                  models.map((m) => {
                    const isSelected = enabled && activeModel === m.id
                    const tone = m.status === 'ready' ? 'ok' : m.status === 'loading' ? 'warn' : undefined
                    const statusLabel = m.status === 'ready' ? tr("已加载", "Loaded") : m.status === 'loading' ? tr("加载中", "Loading") : tr("待机", "Idle")
                    return h(
                      'button',
                      {
                        key: m.id,
                        type: 'button',
                        className: 'dlp_item',
                        'data-active': isSelected ? '1' : '0',
                        disabled: busy,
                        onClick: () => toggleSession(true, m.id, permMode),
                      },
                      h(
                        'div',
                        { className: 'dlp_item_main' },
                        h('div', { className: 'dlp_item_title' }, `${isSelected ? '✓ ' : ''}${m.name || m.id}`),
                        m.name && m.name !== m.id ? h('div', { className: 'dlp_item_sub' }, m.id) : null,
                      ),
                      h('span', { className: 'dlp_badge', 'data-tone': tone }, statusLabel),
                    )
                  }),
                ),
          ),
          models.length > 0
            ? h(
                'div',
                { className: 'dlp_row' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dlp_btn dlp_grow',
                    disabled: busy || !activeModel,
                    onClick: doWarmup,
                  },
                  tr("🔥 预热加载", "🔥 Warm up"),
                ),
                isLlamaSwap
                  ? h(
                      'button',
                      { type: 'button', className: 'dlp_btn', disabled: busy, onClick: doUnload },
                      tr("🧊 释放显存", "🧊 Unload"),
                    )
                  : null,
              )
            : null,
          enabled
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dlp_btn',
                  'data-kind': 'danger',
                  disabled: busy,
                  onClick: () => toggleSession(false),
                },
                tr("关闭本会话代理", "Disable agent for this chat"),
              )
            : null,
          statusMsg ? h('div', { className: 'dlp_banner', 'data-tone': statusMsg.tone }, statusMsg.text) : null,
          h(
            'div',
            { className: 'dlp_note', style: { textAlign: 'center' } },
            `${tr("已派发 ", "Dispatched ")}${data?.stats?.totalTasks || 0}${tr(" 次 · 本地 ", " tasks · Local ")}${fmtNum(
              Number(data?.stats?.totalLocalPromptTokens || 0) + Number(data?.stats?.totalLocalCompletionTokens || 0),
            )}${tr(" tok · 预估省云端 ", " tokens · Cloud savings ~ ")}${fmtNum(data?.stats?.estimatedSavedCloudTokens || 0)} tok`,
          ),
        )

      const popover =
        !open || box === null
          ? null
          : ReactDOM.createPortal(
              h(
                'div',
                {
                  className: 'dlp_pop',
                  style: {
                    left: box.left,
                    width: box.width,
                    ...(box.bottom !== undefined ? { bottom: box.bottom } : { top: box.top }),
                  },
                  role: 'dialog',
                  'aria-label': tr("本地大模型代理编排", "Local model orchestration"),
                },
                h(
                  'div',
                  { className: 'dlp_pop_hd' },
                  h(
                    'div',
                    { className: 'dlp_pop_title' },
                    tr("本地代理", "Local Proxy"),
                    h(
                      'span',
                      { className: 'dlp_badge', 'data-tone': data?.config?.lastConnected ? 'ok' : undefined },
                      data?.config?.lastConnected ? (isLlamaSwap ? 'llama-swap' : tr("已连", "Online")) : tr("未连", "Offline"),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'dlp_tabs' },
                    [
                      ['models', tr("模型", "Models")],
                      ['tasks', tr("记录", "History")],
                      ['settings', tr("设置", "Settings")],
                    ].map(([id, label]) =>
                      h(
                        'button',
                        {
                          key: id,
                          type: 'button',
                          className: 'dlp_tab',
                          'data-active': tab === id ? '1' : '0',
                          onClick: () => setTab(id),
                        },
                        label,
                      ),
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'dlp_pop_bd' },
                  tab === 'models'
                    ? renderModelsTab()
                    : tab === 'tasks'
                      ? h(TasksPanel, { data, onDataChange: setData })
                      : h(SettingsForm, {
                          data,
                          onDataChange: setData,
                          compact: true,
                          onGoModels: () => setTab('models'),
                        }),
                ),
              ),
              document.body,
            )

      return h(
        'span',
        { className: 'dlp_slot' },
        h(
          'button',
          {
            ref: anchorRef,
            type: 'button',
            className: 'dlp_pill',
            'data-on': enabled ? '1' : '0',
            disabled: busy && !open,
            title: enabled
              ? `${tr("本会话本地代理已开启：", "Local agent enabled for this chat:")}${activeModel}（${permMode}）`
              : tr("开启本地大模型代理编排（Orchestrator 省 Token 模式）", "Enable local orchestration to save cloud tokens"),
            onClick: () => {
              const next = !open
              setOpen(next)
              if (next) {
                setStatusMsg(null)
                fetchState(true).then(() => {
                  // Auto-open settings tab if never connected
                  if (data && !data.config?.lastConnected && !(data.config?.cachedModels || []).length) {
                    setTab('settings')
                  }
                })
              }
            },
          },
          enabled ? h('span', { className: 'dlp_dot' }) : null,
          h('span', { className: 'dlp_name' }, pillLabel),
          h(
            'svg',
            {
              className: 'dlp_caret',
              width: 12,
              height: 12,
              viewBox: '0 0 12 12',
              fill: 'none',
              'aria-hidden': 'true',
            },
            h('path', {
              d: 'M3 4.5L6 7.5L9 4.5',
              stroke: 'currentColor',
              strokeWidth: 1.5,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ),
        ),
        popover,
      )
    }

    // ── DSH 设置页宽屏「本地代理」分区 ──────────────────────────────────────

    function LocalProxySettingsSection() {
      useHostLocale()
      const [data, setData] = useState(null)
      const [err, setErr] = useState('')

      useEffect(() => {
        apiJson('/state?refresh=1')
          .then(setData)
          .catch((e) => setErr(String(e?.message || e)))
      }, [])

      return h(
        'div',
        { className: 'dlp_settings_wrap' },
        err ? h('div', { className: 'dlp_banner', 'data-tone': 'err' }, err) : null,
        h(
          'div',
          { className: 'dlp_card' },
          h(
            'div',
            { className: 'dlp_card_title' },
            h('span', null, tr("本地模型 API 连接与执行参数", "Local model connection and settings")),
            h(
              'span',
              { className: 'dlp_badge', 'data-tone': data?.config?.lastConnected ? 'ok' : undefined },
              data?.config?.lastConnected
                ? `${tr("已连接 · ", "Connected · ")}${(data?.config?.cachedModels || []).length}${tr(" 个模型", " models")}`
                : tr("未连接", "Disconnected"),
            ),
          ),
          h(SettingsForm, { data, onDataChange: setData, compact: false }),
        ),
        h(
          'div',
          { className: 'dlp_card' },
          h('div', { className: 'dlp_card_title' }, tr("本地直测与派发历史", "Local test and task history")),
          h(TasksPanel, { data, onDataChange: setData }),
        ),
      )
    }

    function ProxyIcon() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 },
        h('circle', { cx: 12, cy: 5, r: 2.5 }),
        h('rect', { x: 3, y: 15, width: 5, height: 5, rx: 1.2 }),
        h('rect', { x: 9.5, y: 15, width: 5, height: 5, rx: 1.2 }),
        h('rect', { x: 16, y: 15, width: 5, height: 5, rx: 1.2 }),
        h('path', { d: 'M12 7.5V15M10.5 7.2L5.5 15M13.5 7.2L18.5 15', strokeLinecap: 'round' }),
      )
    }

    // ── 接入 DSH 浏览器插件图 ────────────────────────────────────────────────

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-plugin-local-proxy')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'dsh-plugin-local-proxy: styles')

      // 1) 输入框底部模型选择器左侧新增「代理」按钮
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.right', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.right',
                id: 'local-proxy',
                order: 18,
                inject: (sessionId) => ({ sessionId }),
              },
              ProxyButton,
            ),
          ),
        'dsh-plugin-local-proxy: composer button',
      )

      // 2) DSH 设置页新增「本地代理」分区（可选能力，失败不影响底部按钮）
      try {
        ctx.effect(
          () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: 'local-proxy',
                  order: 25,
                  label: () => tr("本地代理", "Local Proxy"),
                },
                LocalProxySettingsSection,
              ),
            ),
          'dsh-plugin-local-proxy: settings section',
        )
        ctx.effect(
          () =>
            ctx.slots.inject('settings.section.icon', () =>
              ctx.slots.register(
                {
                  name: 'settings.section.icon',
                  id: 'local-proxy',
                  order: 25,
                },
                ProxyIcon,
              ),
            ),
          'dsh-plugin-local-proxy: settings icon',
        )
      } catch {
        /* ignore if host has no settings.section slot */
      }
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'dsh-plugin-local-proxy'
    exports.__test = { API }
    return module.exports
  },
})
