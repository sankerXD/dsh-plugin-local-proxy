/**
 * dsh-plugin-local-proxy —— DeepSeek Harness 本地大模型代理编排器（宿主层）。
 *
 * - 在输入框底部工具栏提供「代理」按钮（见 src/client.js）；
 * - 按 sessionId 隔离开启状态；关闭时 0 注入，开启后每轮通过 systemPrompt.context
 *   注入固定简短指令（前缀缓存友好）；
 * - 注册原生工具 `local_proxy_dispatch` 与 `local_proxy_models`，让主控模型将重上下文
 *   子任务下放给本地模型（如 llama-swap / Ollama / vLLM 等 OpenAI 兼容服务）跑完工具循环后
 *   返回精简结构化汇报，最大程度节省云端 Token；
 * - 提供 `/api/local-proxy/*` 接口（自带 loopback / 同源信任栅栏），供弹窗与设置页使用。
 *
 * @module dsh-plugin-local-proxy
 */

import { DEFAULT_DATA_DIR, LocalProxyStore } from './config.js'
import './provider-tls.js'
import mcp from './mcp.cjs'
const { connectDSH, fetchModels, unloadLlamaSwap, warmupModel } = mcp

export const name = 'dsh-plugin-local-proxy'
export const inject = ['tools', 'systemPrompt']
export const ROUTE_PREFIX = '/api/local-proxy'

const BODY_LIMIT = 64 << 10
const LOOPBACK_NAMES = new Set(['127.0.0.1', '[::1]', '::1', 'localhost'])

const PERM_DESC = {
  read_only: '仅只读调研（读文件/搜代码/列目录）',
  edit_files: '读写工作区文件（读/搜/写/改代码，不可跑命令）',
  full_exec: '完整执行（读写工作区文件 + 运行终端命令验证）',
}

// ── 信任栅栏（与 DSH 内核 isTrustedApiRequest 一致）──────────────────────────

function authority(value, fallbackScheme = 'http') {
  if (typeof value !== 'string' || value.trim() === '') return null
  let url
  try {
    url = new URL(value.includes('://') ? value.trim() : `${fallbackScheme}://${value.trim()}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const port = url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port
  return { scheme: url.protocol.replace(':', ''), hostname: url.hostname.toLowerCase(), port }
}

function isDesktopRelay(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'dsh-app:' && url.hostname === 'app' && url.port === ''
  } catch {
    return false
  }
}

export function trusted(req) {
  const headers = req?.headers ?? {}
  const host = authority(headers.host, 'http')
  if (host === null || !LOOPBACK_NAMES.has(host.hostname)) return false
  if (String(headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return false
  for (const header of ['origin', 'referer']) {
    const raw = headers[header]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    if (header === 'referer' && isDesktopRelay(raw)) {
      if (headers.origin !== undefined || headers['sec-fetch-site'] !== undefined) return false
      continue
    }
    const origin = authority(raw.trim())
    if (origin === null) return false
    if (origin.scheme !== host.scheme || origin.hostname !== host.hostname || origin.port !== host.port) return false
  }
  return true
}

// ── 每轮注入文本（开启且模型/权限不变时逐字相同，不破坏前缀缓存）────────────

export function renderBlock(sessionEntry, cfg) {
  if (!sessionEntry || sessionEntry.enabled !== true) return ''
  const model = String(sessionEntry.model || cfg.selectedModel || '').trim()
  if (!model) return ''
  const mode = String(sessionEntry.permissionMode || cfg.permissionMode || 'edit_files')
  const desc = PERM_DESC[mode] || PERM_DESC.edit_files
  return [
    `[Local Proxy 本地代理编排 · 本会话已开启] model="${model}" mode="${mode}"`,
    `- 当前已进入 Orchestrator 省 Token 模式（本地权限上限：${desc}）。`,
    `- 遇到大范围读代码/搜索调研、批量改代码/写样板/补测试/写文档、或运行排查命令等重上下文子任务，优先按单模块粒度（约 400–600 行）拆解并调用 \`local_proxy_dispatch\` 交给本地模型执行，等待精简汇报后再由你验收与统筹决策。`,
    '对已知文件只读问答，用 analysis_files 传相对路径，重复提问保持顺序。不要传凭据。自主检索、修改及续跑时省略 analysis_files。',
    `- 若某次派发达到轮次上限或需接着修改，可传入 \`resume_task_id\` 原地续跑以复用本地 KV Cache（常规局部改动还可传 \`reasoning_effort: "medium"\` 提速；架构级难题可传 \`"high"\` 或 \`"xhigh"\` 加深推理，仅部分服务端模型支持 xhigh）；需查模型或近期任务时可调 \`local_proxy_models\` / \`local_proxy_tasks\`。`,
    `- 简单一两句问答直接回答即可，不必强行派发。`,
  ].join('\n')
}

// ── HTTP 工具 ───────────────────────────────────────────────────────────────

function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text === '' ? {} : JSON.parse(text)
}

async function probeAndSyncModels(store, cfgOverride = null, persist = true, workerManager = null) {
  const baseCfg = store.loadConfig()
  const targetCfg = cfgOverride ? { ...baseCfg, ...cfgOverride } : baseCfg
  const probe = workerManager ? await workerManager.models() : await fetchModels(targetCfg)
  const modelIds = new Set(probe.models.map((m) => m.id))
  const nextSelected =
    targetCfg.selectedModel && modelIds.has(targetCfg.selectedModel)
      ? targetCfg.selectedModel
      : probe.models[0]?.id || ''

  if (persist) {
    store.saveConfig({
      ...(cfgOverride || {}),
      selectedModel: nextSelected,
      cachedModels: probe.models,
      lastCheckedAt: new Date().toISOString(),
      lastConnected: true,
      isLlamaSwap: probe.isLlamaSwap,
    })
  }
  return { ...probe, selectedModel: nextSelected }
}

// ── DSH 原生工具定义 ────────────────────────────────────────────────────────

function makeDispatchTool(store, workerManager) {
  return {
    name: 'local_proxy_dispatch',
    description:
      '将重上下文子任务派发给用户配置的本地大模型（支持 llama-swap / Ollama / vLLM / LM Studio 或任意 OpenAI 兼容接口）执行。本地模型支持多轮工具调用（按当前会话权限上限：只读调研 / 读写文件 / 完整执行命令），可在不消耗云端 Token 的情况下自行读代码、搜索、改文件或跑命令，最后返回精简结构化汇报。',
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: '清晰、自包含的子任务说明、目标与期望的汇报格式。',
        },
        analysis_files: {
          type: 'array', items: { type: 'string' }, maxItems: 64,
          description: '只读单次分析这些相对路径文件，合计不超过 256 KiB。保持顺序可复用 Strata 前缀。不能与续跑、编辑或执行组合。',
        },
        prefix_cache: { type: 'boolean', description: '仅 analysis_files，覆盖 Strata 自动识别' },
        workspace: {
          type: 'string',
          description: '可选：工作区绝对路径；省略时自动使用当前 DSH 会话的工作区目录。',
        },
        model: {
          type: 'string',
          description: '可选：覆盖本次任务使用的模型 ID；省略时使用本会话「代理」选中的模型。',
        },
        mode: {
          type: 'string',
          enum: ['read_only', 'edit_files', 'full_exec'],
          description: '可选：请求权限级别（不可超过本会话/面板设定的安全上限）。',
        },
        context_files: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：建议本地模型优先关注的相对文件路径列表。',
        },
        max_turns: {
          type: 'integer',
          description: '可选：最大本地工具步数（1-50，默认取面板配置）。',
        },
        resume_task_id: {
          type: 'string',
          description:
            '可选：传入先前任务 ID（如 lp_xxx）原地续跑，保留原会话消息前缀以复用本地 KV Cache（适合刚达轮次上限或需接着修改的场景）。',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['none', 'low', 'medium', 'high', 'xhigh'],
          description:
            '可选：覆盖本次任务的思考深度（常规局部修改可用 medium/low 提速，复杂推理用 high，需要极限推理时用 xhigh——仅部分服务端模型支持，不支持时服务端会自动降级）。省略时使用面板配置。',
        },
        direct_completion: {
          type: 'boolean',
          description: '可选：设为 true 跳过工具循环，直接做单轮文本推理（适合总结/翻译/文本审阅）。',
        },
        system_hint: {
          type: 'string',
          description: '可选：附加给本地模型的额外输出模板或约束说明。',
        },
      },
      required: ['task'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          model: { type: 'string' },
          mode: { type: 'string' },
          report: { type: 'string' },
          error: { type: 'string' },
          elapsedMs: { type: 'number' },
          turns: { type: 'integer' },
          toolCallsCount: { type: 'integer' },
          filesModified: { type: 'array', items: { type: 'string' } },
          hitMaxTurns: { type: 'boolean' },
          resumable: { type: 'boolean' },
          localTokens: { type: 'integer' },
          estimatedSavedCloudTokens: { type: 'integer' },
        },
        required: ['ok', 'report'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.report || value?.error || '') }],
    },
    async execute(args, exec) {
      const sessionId = exec?.agent?.session?.id || ''
      const sessionCwd = exec?.agent?.session?.header?.cwd || ''
      const sessionEntry = store.getSession(sessionId)
      const cfg = store.loadConfig()
      const chosenModel = args.model || sessionEntry?.model || cfg.selectedModel
      const ceiling = sessionEntry?.permissionMode || cfg.permissionMode

      try {
        if (args.analysis_files !== undefined) {
          if (args.resume_task_id || (args.mode && args.mode !== 'read_only')) throw Error('文件快照仅支持独立只读任务')
          const workspace = sessionCwd || args.workspace
          if (!workspace || (sessionCwd && args.workspace && sessionCwd !== args.workspace)) throw Error('请使用当前会话工作区')
          const report = await workerManager.analyze({
            task: args.task, workspace, files: args.analysis_files, model: chosenModel,
            prefix_cache: args.prefix_cache, reasoning_effort: args.reasoning_effort,
          }, exec?.signal)
          return { ok: true, model: chosenModel, mode: 'read_only', report }
        }
        const record = await workerManager.runTask({
          task: args.task,
          workspace: args.workspace || sessionCwd,
          model: chosenModel,
          mode: args.mode || ceiling,
          permissionCeiling: ceiling,
          contextFiles: args.context_files,
          maxTurns: args.max_turns,
          resumeTaskId: args.resume_task_id,
          reasoningEffort: args.reasoning_effort,
          directCompletion: Boolean(args.direct_completion),
          systemHint: args.system_hint,
          sessionId,
          source: 'orchestrator',
          externalSignal: exec?.signal || null,
        })
        return {
          ok: true,
          id: record.id,
          model: record.model,
          mode: record.mode,
          report: record.report,
          elapsedMs: record.elapsedMs,
          turns: record.currentTurn,
          toolCallsCount: record.toolCallsCount,
          filesModified: record.filesModified,
          hitMaxTurns: Boolean(record.hitMaxTurns),
          resumable: Boolean(record.resumable),
          localTokens: record.usage.totalTokens,
          estimatedSavedCloudTokens: record.estimatedSavedCloudTokens,
        }
      } catch (err) {
        const msg = err?.message || String(err)
        return {
          ok: false,
          report: `[Local Proxy 执行失败] ${msg}`,
          error: msg,
        }
      }
    },
  }
}

function makeModelsTool(store, workerManager) {
  return {
    name: 'local_proxy_models',
    description: '连接本地 API（如 llama-swap / OpenAI 兼容服务），查询当前可用本地模型列表与加载状态。',
    parameters: {
      type: 'object',
      properties: {},
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
          models: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
    },
    async execute(_args, exec) {
      try {
        const sessionId = exec?.agent?.session?.id || ''
        const sessionEntry = store.getSession(sessionId)
        const probe = await probeAndSyncModels(store, null, true, workerManager)
        const activeModel = sessionEntry?.model || probe.selectedModel
        const lines = probe.models.map(
          (m) =>
            `- ${m.id}${m.name !== m.id ? ` (${m.name})` : ''} [${m.status}]${
              m.id === activeModel ? ' ★当前选中' : ''
            }`,
        )
        return {
          ok: true,
          text: `已连接 ${probe.apiBase}（${probe.latencyMs}ms${probe.isLlamaSwap ? ' · llama-swap' : ''}），共 ${probe.models.length} 个模型：\n${lines.join('\n') || '(无可用模型)'}`,
          models: probe.models.map((m) => m.id),
        }
      } catch (err) {
        return {
          ok: false,
          text: `获取本地模型列表失败：${err?.message || err}`,
          models: [],
        }
      }
    },
  }
}

function makeTasksTool(workerManager) {
  return {
    name: 'local_proxy_tasks',
    description:
      '查看当前运行中与近期完成的本地代理任务（含 task_id、状态、耗时、已修改文件、是否支持 resume_task_id 原地续跑）。',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: '最多返回条数（默认 10，最大 25）',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
          tasks: { type: 'array', items: { type: 'object' } },
        },
        required: ['ok', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
    },
    async execute(args, exec) {
      const sessionId = exec?.agent?.session?.id || null
      const limit = Math.min(25, Math.max(1, Number(args?.limit) || 10))
      const tasks = await workerManager.listRecentTasks(limit, sessionId)
      const lines = tasks.map((t) => {
        const mod = t.filesModified.length > 0 ? ` | modified=[${t.filesModified.join(', ')}]` : ''
        const resTag = t.resumable ? ' [resumable]' : ''
        const errTag = t.error ? ` | err=${t.error.slice(0, 60)}` : ''
        return `- ${t.id} [${t.status}] ${t.model} (${t.turns}, ${(t.elapsedMs / 1000).toFixed(1)}s)${mod}${resTag}${errTag}`
      })
      return {
        ok: true,
        text:
          tasks.length > 0
            ? `本地任务列表（共 ${tasks.length} 条）：\n${lines.join('\n')}`
            : '暂无运行中或历史本地任务。',
        tasks,
      }
    },
  }
}

// ── Web API 路由 ────────────────────────────────────────────────────────────

export function makeHandler(store, workerManager, logger) {
  const log = (line) => {
    try {
      logger?.info?.(line)
    } catch {
      /* ignore */
    }
  }

  async function snapshot(sessionId = '', extra = {}) {
    const cfg = store.loadConfig()
    const sessionEntry = sessionId ? store.getSession(sessionId) : null
    const history = store.loadHistory()
    const state = await workerManager.state()
    return {
      ok: true,
      sessionId,
      session: {
        enabled: sessionEntry?.enabled === true,
        model: String(sessionEntry?.model || cfg.selectedModel || ''),
        permissionMode: String(sessionEntry?.permissionMode || cfg.permissionMode || 'edit_files'),
      },
      config: store.toPublicConfig(cfg),
      activeTasks: state.active,
      tasks: history.tasks.slice(0, 25).map((t) => ({ ...t, resumable: state.resumable.includes(t.id) })),
      stats: history.stats,
      ...extra,
    }
  }

  return async function handle(req, res) {
    if (!trusted(req)) {
      send(res, 403, { ok: false, error: '请求不被信任' })
      return
    }

    let urlObj
    try {
      urlObj = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      send(res, 400, { ok: false, error: '请求路径无法解析' })
      return
    }

    const route = urlObj.pathname.startsWith(ROUTE_PREFIX)
      ? urlObj.pathname.slice(ROUTE_PREFIX.length)
      : urlObj.pathname
    const method = String(req.method ?? 'GET').toUpperCase()

    try {
      if (route === '/state' && (method === 'GET' || method === 'HEAD')) {
        const sessionId = urlObj.searchParams.get('sessionId') ?? ''
        const refresh = urlObj.searchParams.get('refresh') === '1'
        let probeError = null
        if (refresh) {
          try {
            await probeAndSyncModels(store, null, true)
          } catch (err) {
            probeError = err?.message || String(err)
            store.saveConfig({ lastConnected: false, lastCheckedAt: new Date().toISOString() })
          }
        }
        send(res, 200, await snapshot(sessionId, { probeError }))
        return
      }

      if (route === '/session' && method === 'POST') {
        const body = await readBody(req)
        const sessionId = String(body?.sessionId ?? '').trim()
        if (!sessionId) {
          send(res, 400, { ok: false, error: '缺少 sessionId' })
          return
        }
        const enabled = body?.enabled === true
        store.setSession(sessionId, {
          enabled,
          model: body?.model,
          permissionMode: body?.permissionMode,
        })
        log(
          `[local-proxy] session=${sessionId.slice(0, 8)} ${enabled ? `ON model=${body?.model || '(default)'}` : 'OFF'}`,
        )
        send(res, 200, await snapshot(sessionId))
        return
      }

      if (route === '/reveal-key' && method === 'POST') {
        const cfg = store.loadConfig()
        send(res, 200, { ok: true, apiKey: String(cfg.apiKey || '') })
        return
      }

      if (route === '/config' && method === 'POST') {
        const body = await readBody(req)
        const patch = {}
        if (typeof body.baseUrl === 'string') patch.baseUrl = body.baseUrl.trim()
        if (body.clearApiKey) patch.apiKey = ''
        else if (typeof body.apiKey === 'string' && body.apiKey.length > 0) patch.apiKey = body.apiKey.trim()
        if (typeof body.selectedModel === 'string') patch.selectedModel = body.selectedModel.trim()
        if (typeof body.permissionMode === 'string') patch.permissionMode = body.permissionMode
        if (body.maxTurns !== undefined) patch.maxTurns = Number(body.maxTurns)
        if (body.timeoutSec !== undefined) patch.timeoutSec = Number(body.timeoutSec)
        if (body.idleTimeoutSec !== undefined) patch.idleTimeoutSec = Number(body.idleTimeoutSec)
        if (body.maxTokens !== undefined) patch.maxTokens = Number(body.maxTokens)
        if (body.temperature !== undefined) patch.temperature = Number(body.temperature)
        if (typeof body.reasoningEffort === 'string') patch.reasoningEffort = body.reasoningEffort
        if (typeof body.webSearch === 'boolean') patch.webSearch = body.webSearch
        if (typeof body.stripThinking === 'boolean') patch.stripThinking = body.stripThinking
        if (typeof body.systemPromptExtra === 'string') patch.systemPromptExtra = body.systemPromptExtra
        store.saveConfig(patch)
        send(res, 200, await snapshot(String(body?.sessionId || ''), { saved: true }))
        return
      }

      if (route === '/test' && method === 'POST') {
        const body = await readBody(req)
        const override = {}
        if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) override.baseUrl = body.baseUrl.trim()
        if (body.clearApiKey) override.apiKey = ''
        else if (typeof body.apiKey === 'string' && body.apiKey.length > 0) override.apiKey = body.apiKey.trim()
        const persist = body.save !== false
        try {
          const probe = await probeAndSyncModels(store, override, persist)
          send(
            res,
            200,
            await snapshot(String(body?.sessionId || ''), {
              testResult: {
                ok: true,
                apiBase: probe.apiBase,
                latencyMs: probe.latencyMs,
                isLlamaSwap: probe.isLlamaSwap,
                modelCount: probe.models.length,
                runningModels: probe.runningModels,
              },
            }),
          )
        } catch (err) {
          if (persist) {
            store.saveConfig({ ...override, lastConnected: false, lastCheckedAt: new Date().toISOString() })
          }
          send(
            res,
            200,
            await snapshot(String(body?.sessionId || ''), {
              testResult: { ok: false, error: err?.message || String(err) },
            }),
          )
        }
        return
      }

      if (route === '/warmup' && method === 'POST') {
        const body = await readBody(req)
        const cfg = store.loadConfig()
        const modelId = String(body?.model || cfg.selectedModel || '').trim()
        if (!modelId) {
          send(res, 400, { ok: false, error: '请先选择一个模型' })
          return
        }
        const warmupResult = await warmupModel(cfg, modelId)
        try {
          await probeAndSyncModels(store, null, true)
        } catch {
          /* ignore */
        }
        send(res, 200, await snapshot(String(body?.sessionId || ''), { warmupResult }))
        return
      }

      if (route === '/unload' && method === 'POST') {
        const body = await readBody(req).catch(() => ({}))
        const cfg = store.loadConfig()
        const unloadResult = await unloadLlamaSwap(cfg)
        try {
          await probeAndSyncModels(store, null, true)
        } catch {
          /* ignore */
        }
        send(res, 200, await snapshot(String(body?.sessionId || ''), { unloadResult }))
        return
      }

      if (route === '/quick-test' && method === 'POST') {
        const body = await readBody(req)
        const prompt = String(body?.prompt || '').trim()
        if (!prompt) {
          send(res, 400, { ok: false, error: '请输入测试提示词' })
          return
        }
        const record = await workerManager.runTask({
          task: prompt,
          model: body?.model || undefined,
          directCompletion: true,
          source: 'panel_test',
          sessionId: String(body?.sessionId || ''),
        })
        send(
          res,
          200,
          await snapshot(String(body?.sessionId || ''), {
            quickTestResult: {
              id: record.id,
              model: record.model,
              elapsedMs: record.elapsedMs,
              reply: record.finalReport,
              thinking: record.thinking,
              usage: record.usage,
            },
          }),
        )
        return
      }

      if (route === '/cancel' && method === 'POST') {
        const body = await readBody(req)
        const cancelled = await workerManager.cancelTask(String(body?.taskId || ''))
        send(res, 200, await snapshot(String(body?.sessionId || ''), { cancelled }))
        return
      }

      if (route === '/clear-history' && method === 'POST') {
        const body = await readBody(req).catch(() => ({}))
        store.clearHistory()
        send(res, 200, await snapshot(String(body?.sessionId || '')))
        return
      }

      send(res, 404, { ok: false, error: `未知路由：${route}` })
    } catch (err) {
      send(res, 500, { ok: false, error: err?.message || String(err) })
    }
  }
}

// ── 接入 DSH Cordis 宿主 ───────────────────────────────────────────────────

export function apply(ctx, config = {}) {
  const dataDir = typeof config?.dataDir === 'string' && config.dataDir.trim() ? config.dataDir : DEFAULT_DATA_DIR
  const order = Number.isFinite(config?.order) ? Number(config.order) : 910
  const store = new LocalProxyStore(dataDir)
  const workerManager = connectDSH(store)
  ctx.effect(() => () => workerManager.close())

  // 1) 注册原生工具：local_proxy_dispatch、local_proxy_models & local_proxy_tasks
  ctx.effect(() => ctx.tools.register(makeDispatchTool(store, workerManager)), 'dsh-plugin-local-proxy: dispatch tool')
  ctx.effect(() => ctx.tools.register(makeModelsTool(store, workerManager)), 'dsh-plugin-local-proxy: models tool')
  ctx.effect(() => ctx.tools.register(makeTasksTool(workerManager)), 'dsh-plugin-local-proxy: tasks tool')

  // 2) 每轮按会话注入简短固定指令（关闭时返回空字符串，0 Token、不破缓存）
  ctx.effect(
    () =>
      ctx.systemPrompt.context({
        name: 'local-proxy:session',
        order,
        text: (context) => {
          try {
            const sessionId = context?.agent?.session?.id
            if (typeof sessionId !== 'string' || sessionId === '') return ''
            return renderBlock(store.getSession(sessionId), store.loadConfig())
          } catch {
            return ''
          }
        },
      }),
    'dsh-plugin-local-proxy: per-turn orchestrator block',
  )

  // 3) 挂载 Web API（供底部「代理」弹窗和设置页「本地代理」调用）
  try {
    if (typeof ctx.inject === 'function') {
      const handler = makeHandler(store, workerManager, ctx?.logger)
      ctx.inject(['webServer'], (scoped) => {
        scoped.effect(
          () => scoped.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler }),
          'dsh-plugin-local-proxy: web routes',
        )
      })
    }
  } catch (err) {
    try {
      ctx?.logger?.warn?.(`[dsh-plugin-local-proxy] 路由挂载失败：${err?.message ?? err}`)
    } catch {
      /* ignore */
    }
  }
}
