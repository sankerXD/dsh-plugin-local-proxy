import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_DATA_DIR = join(homedir(), '.dsh', 'local-proxy')

export const DEFAULT_CONFIG = {
  baseUrl: 'http://127.0.0.1:8080/v1',
  apiKey: '',
  selectedModel: '',
  permissionMode: 'edit_files', // 'read_only' | 'edit_files' | 'full_exec'
  maxTurns: 20,
  timeoutSec: 300,
  idleTimeoutSec: 90,
  maxTokens: 16384,
  temperature: 1,
  reasoningEffort: '', // '' (server default) | 'none' | 'low' | 'medium' | 'high' | 'xhigh'
  webSearch: true,
  stripThinking: true,
  systemPromptExtra: '',
  cachedModels: [],
  lastCheckedAt: null,
  lastConnected: false,
  isLlamaSwap: false,
}

export const PERMISSION_RANK = {
  read_only: 1,
  edit_files: 2,
  full_exec: 3,
}

// 'xhigh' 是部分服务端（如 llama.cpp / vLLM 上的 Qwen 系列）支持的超高思考等级；
// 服务端不支持时通常只按自身能力降级、不会报错，因此这里只做枚举白名单放行。
const VALID_REASONING_EFFORTS = new Set(['', 'none', 'low', 'medium', 'high', 'xhigh'])

export function clampPermissionMode(requested, ceiling) {
  const safeCeiling = PERMISSION_RANK[ceiling] ? ceiling : 'read_only'
  if (!requested || !PERMISSION_RANK[requested]) return safeCeiling
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[safeCeiling] ? requested : safeCeiling
}

function readJson(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, filePath)
}

export class LocalProxyStore {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.dataDir = dataDir
    this.configPath = join(dataDir, 'config.json')
    this.sessionsPath = join(dataDir, 'sessions.json')
    this.historyPath = join(dataDir, 'history.json')
  }

  loadConfig() {
    const parsed = readJson(this.configPath, {}) || {}
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      cachedModels: Array.isArray(parsed.cachedModels) ? parsed.cachedModels : [],
    }
  }

  saveConfig(patch) {
    const current = this.loadConfig()
    const next = { ...current, ...patch }
    next.maxTurns = Math.min(50, Math.max(1, Number(next.maxTurns) || 20))
    next.timeoutSec = Math.min(900, Math.max(15, Number(next.timeoutSec) || 300))
    next.idleTimeoutSec = Math.min(300, Math.max(20, Number(next.idleTimeoutSec) || 90))
    next.maxTokens = Math.min(131072, Math.max(256, Number(next.maxTokens) || 16384))
    next.temperature = Math.min(
      2,
      Math.max(0, Number.isFinite(Number(next.temperature)) ? Number(next.temperature) : 1),
    )
    next.reasoningEffort = VALID_REASONING_EFFORTS.has(String(next.reasoningEffort || ''))
      ? String(next.reasoningEffort || '')
      : ''
    if (!PERMISSION_RANK[next.permissionMode]) {
      next.permissionMode = 'edit_files'
    }
    writeJson(this.configPath, next)
    return next
  }

  toPublicConfig(cfg) {
    const key = String(cfg.apiKey || '')
    return {
      baseUrl: cfg.baseUrl,
      hasApiKey: key.length > 0,
      apiKeyMasked: key.length > 0 ? '••••••••' : '',
      selectedModel: cfg.selectedModel,
      permissionMode: cfg.permissionMode,
      maxTurns: cfg.maxTurns,
      timeoutSec: cfg.timeoutSec,
      idleTimeoutSec: cfg.idleTimeoutSec || 90,
      maxTokens: cfg.maxTokens,
      temperature: cfg.temperature,
      reasoningEffort: cfg.reasoningEffort || '',
      webSearch: cfg.webSearch !== false,
      stripThinking: Boolean(cfg.stripThinking),
      systemPromptExtra: cfg.systemPromptExtra || '',
      cachedModels: Array.isArray(cfg.cachedModels) ? cfg.cachedModels : [],
      lastCheckedAt: cfg.lastCheckedAt || null,
      lastConnected: Boolean(cfg.lastConnected),
      isLlamaSwap: Boolean(cfg.isLlamaSwap),
    }
  }

  readSessions() {
    const raw = readJson(this.sessionsPath, null)
    if (raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object') {
      return raw
    }
    return { sessions: {} }
  }

  getSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return null
    const entry = this.readSessions().sessions[sessionId]
    return entry && typeof entry === 'object' ? entry : null
  }

  setSession(sessionId, { enabled, model, permissionMode }) {
    const state = this.readSessions()
    const cfg = this.loadConfig()
    if (enabled) {
      const nextModel = String(model || cfg.selectedModel || cfg.cachedModels?.[0]?.id || '').trim()
      const nextPerm = PERMISSION_RANK[permissionMode] ? permissionMode : cfg.permissionMode
      state.sessions[sessionId] = {
        enabled: true,
        model: nextModel,
        permissionMode: nextPerm,
        updatedAt: new Date().toISOString(),
      }
      // Also update default selectedModel / permissionMode so subsequent sessions inherit smoothly
      if (nextModel || nextPerm) {
        this.saveConfig({
          ...(nextModel ? { selectedModel: nextModel } : {}),
          ...(nextPerm ? { permissionMode: nextPerm } : {}),
        })
      }
    } else {
      delete state.sessions[sessionId]
    }
    writeJson(this.sessionsPath, state)
    return state.sessions[sessionId] || null
  }

  _emptyStats() {
    return {
      totalTasks: 0,
      succeededTasks: 0,
      failedTasks: 0,
      totalToolCalls: 0,
      totalLocalPromptTokens: 0,
      totalLocalCompletionTokens: 0,
      estimatedSavedCloudTokens: 0,
    }
  }

  loadHistory() {
    const parsed = readJson(this.historyPath, null)
    if (!parsed || typeof parsed !== 'object') {
      return { tasks: [], stats: this._emptyStats() }
    }
    return {
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      stats: { ...this._emptyStats(), ...(parsed.stats || {}) },
    }
  }

  recordTask(taskRecord) {
    const data = this.loadHistory()
    const tasks = [taskRecord, ...data.tasks.filter((t) => t.id !== taskRecord.id)].slice(0, 50)
    const stats = { ...data.stats }
    stats.totalTasks += 1
    if (taskRecord.status === 'completed') stats.succeededTasks += 1
    else stats.failedTasks += 1
    stats.totalToolCalls += Number(taskRecord.toolCallsCount || 0)
    stats.totalLocalPromptTokens += Number(taskRecord.usage?.promptTokens || 0)
    stats.totalLocalCompletionTokens += Number(taskRecord.usage?.completionTokens || 0)
    stats.estimatedSavedCloudTokens += Number(taskRecord.estimatedSavedCloudTokens || 0)
    writeJson(this.historyPath, { tasks, stats })
    return { tasks, stats }
  }

  getTaskById(taskId) {
    return this.loadHistory().tasks.find((t) => t.id === taskId) || null
  }

  clearHistory() {
    const empty = { tasks: [], stats: this._emptyStats() }
    writeJson(this.historyPath, empty)
    return empty
  }
}
