import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { chatCompletion } from './api-client.js'
import { clampPermissionMode } from './config.js'

const execFileAsync = promisify(execFile)

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'vendor',
  'third_party',
  'bower_components',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'target',
  '.cache',
  '.pytest_cache',
  '.mypy_cache',
  '.idea',
  '.DS_Store',
])

const DANGEROUS_CMD_PATTERNS = [
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/|~|\$HOME)(\s|$)/,
  /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(\/|~|\$HOME)(\s|$)/,
  /\bsudo\b/,
  /\bmkfs\b/,
  /\bshutdown\b/,
  /\breboot\b/,
  /\bdd\s+if=/,
  /:\(\)\s*\{\s*:\|:\s*&\s*\};:/,
]

function estimateTokens(text) {
  if (!text) return 0
  return Math.ceil(String(text).length / 3)
}

export function extractThinking(rawText) {
  const text = String(rawText || '')
  const thoughts = []
  let cleaned = text.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    const trimmed = String(inner || '').trim()
    if (trimmed) thoughts.push(trimmed)
    return ''
  })
  const unclosedIdx = cleaned.indexOf('<think>')
  if (unclosedIdx !== -1) {
    const tail = cleaned.slice(unclosedIdx + 7).trim()
    if (tail) thoughts.push(tail)
    cleaned = cleaned.slice(0, unclosedIdx)
  }
  return {
    cleaned: cleaned.trim(),
    thinking: thoughts.join('\n\n').trim(),
  }
}

function parseFallbackXmlToolCalls(text) {
  const calls = []
  const regex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi
  let match
  let idx = 0
  while ((match = regex.exec(text)) !== null) {
    const body = match[1].trim()
    try {
      const parsed = JSON.parse(body)
      if (parsed && typeof parsed.name === 'string') {
        calls.push({
          id: `xml_call_${Date.now()}_${idx++}`,
          type: 'function',
          function: {
            name: parsed.name,
            arguments:
              typeof parsed.arguments === 'string'
                ? parsed.arguments
                : JSON.stringify(parsed.arguments ?? {}),
          },
        })
      }
    } catch {
      // Ignore malformed fallback block
    }
  }
  return calls
}

function resolveSafePath(workspaceRoot, inputPath = '.') {
  const realRoot = fs.realpathSync(workspaceRoot)
  const raw = String(inputPath || '.').trim() || '.'
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(realRoot, raw)
  const rel = path.relative(realRoot, candidate)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界：${raw} 不在工作区 ${realRoot} 内`)
  }
  if (fs.existsSync(candidate)) {
    const realCandidate = fs.realpathSync(candidate)
    const realRel = path.relative(realRoot, realCandidate)
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error(`符号链接越界：${raw} 指向工作区外部`)
    }
  }
  return { absPath: candidate, relPath: rel || '.' }
}

function globToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___GLOBSTAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/___GLOBSTAR___/g, '.*')
  return new RegExp(`^${escaped}$`, 'i')
}

function getToolSchemas(mode) {
  const readTools = [
    {
      type: 'function',
      function: {
        name: 'list_dir',
        description: 'List files and directories inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: "Relative path inside workspace (default '.')" },
            max_depth: { type: 'integer', description: 'Max recursion depth 1-4 (default 2)' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'find_files',
        description: 'Find files in the workspace matching a filename substring or glob pattern.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: "Substring or glob pattern (e.g. '*.ts', 'server')" },
            path: { type: 'string', description: "Relative subdirectory to search (default '.')" },
          },
          required: ['pattern'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'grep_search',
        description: 'Search file contents for a text string or regex inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search string or regular expression' },
            path: { type: 'string', description: "Relative file or directory to search (default '.')" },
            is_regex: { type: 'boolean', description: 'Treat query as regex (default false)' },
            max_results: { type: 'integer', description: 'Max matching lines to return (default 60, max 120)' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a text file from the workspace with 1-based line numbers.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file' },
            start_line: { type: 'integer', description: '1-based start line (default 1)' },
            end_line: { type: 'integer', description: '1-based inclusive end line (default start_line + 249, max 400 lines per call)' },
          },
          required: ['path'],
        },
      },
    },
  ]

  const writeTools = [
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Create a new file or overwrite an existing file inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file' },
            content: { type: 'string', description: 'Full UTF-8 content to write' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          'Replace exact text inside an existing workspace file. Supports either a single target/replacement pair or an `edits` array for multiple replacements in one call.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file' },
            target: { type: 'string', description: 'Exact existing text to replace (single-edit mode)' },
            replacement: { type: 'string', description: 'Replacement text (single-edit mode)' },
            replace_all: { type: 'boolean', description: 'Replace all occurrences (default false)' },
            edits: {
              type: 'array',
              description: 'Optional batch edits to apply sequentially in one call',
              items: {
                type: 'object',
                properties: {
                  target: { type: 'string' },
                  replacement: { type: 'string' },
                  replace_all: { type: 'boolean' },
                },
                required: ['target', 'replacement'],
              },
            },
          },
          required: ['path'],
        },
      },
    },
  ]

  const execTools = [
    {
      type: 'function',
      function: {
        name: 'run_command',
        description: 'Run a shell command inside the workspace (e.g., tests, build, linters, git status/diff).',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to run' },
            cwd: { type: 'string', description: "Relative working directory inside workspace (default '.')" },
            timeout_sec: { type: 'integer', description: 'Timeout in seconds (default 30, max 120)' },
          },
          required: ['command'],
        },
      },
    },
  ]

  if (mode === 'full_exec') return [...readTools, ...writeTools, ...execTools]
  if (mode === 'edit_files') return [...readTools, ...writeTools]
  return readTools
}

async function runGrep(workspaceRoot, relOrAbsPath, query, isRegex, maxResults) {
  const { absPath } = resolveSafePath(workspaceRoot, relOrAbsPath)
  const limit = Math.min(120, Math.max(1, Number(maxResults) || 60))

  try {
    const isDirTarget = fs.existsSync(absPath) && fs.statSync(absPath).isDirectory()
    const rgArgs = [
      '--line-number',
      '--no-heading',
      '--color',
      'never',
      '--max-count',
      '8',
      '--max-filesize',
      '1M',
    ]
    if (isDirTarget) {
      rgArgs.push(
        '--glob', '!vendor/**',
        '--glob', '!third_party/**',
        '--glob', '!node_modules/**',
        '--glob', '!dist/**',
        '--glob', '!build/**',
        '--glob', '!*.min.js',
        '--glob', '!*.min.css',
      )
    }
    if (!isRegex) rgArgs.push('--fixed-strings')
    rgArgs.push('--', String(query), absPath)
    const { stdout } = await execFileAsync('rg', rgArgs, {
      cwd: workspaceRoot,
      maxBuffer: 2 * 1024 * 1024,
      timeout: 15000,
    })
    const lines = stdout
      .split('\n')
      .filter(Boolean)
      .slice(0, limit)
      .map((line) => (line.startsWith(workspaceRoot) ? line.slice(workspaceRoot.length + 1) : line))
    return lines.length > 0 ? lines.join('\n').slice(0, 18000) : '未找到匹配项。'
  } catch (err) {
    if (err && err.code === 1) return '未找到匹配项。'
  }

  const matcher = isRegex ? new RegExp(query, 'i') : null
  const needle = String(query).toLowerCase()
  const hits = []

  const scanFile = (fileAbs) => {
    if (hits.length >= limit) return
    let stat
    try {
      stat = fs.statSync(fileAbs)
    } catch {
      return
    }
    if (stat.size > 1024 * 1024) return
    let buf
    try {
      buf = fs.readFileSync(fileAbs)
    } catch {
      return
    }
    if (buf.includes(0)) return
    const lines = buf.toString('utf8').split(/\r?\n/)
    const rel = path.relative(workspaceRoot, fileAbs)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const matched = matcher ? matcher.test(line) : line.toLowerCase().includes(needle)
      if (matched) {
        hits.push(`${rel}:${i + 1}:${line.slice(0, 240)}`)
        if (hits.length >= limit) break
      }
    }
  }

  const walk = (dirAbs) => {
    if (hits.length >= limit) return
    let entries
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (hits.length >= limit) break
      if (IGNORED_DIRS.has(ent.name)) continue
      const full = path.join(dirAbs, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile()) scanFile(full)
    }
  }

  const stat = fs.statSync(absPath)
  if (stat.isFile()) scanFile(absPath)
  else walk(absPath)

  return hits.length > 0 ? hits.join('\n').slice(0, 18000) : '未找到匹配项。'
}

function runShellCommand(command, cwd, timeoutSec, abortSignal) {
  return new Promise((resolve) => {
    const timeoutMs = Math.min(120, Math.max(3, Number(timeoutSec) || 30)) * 1000
    const isWin = process.platform === 'win32'
    const shell = isWin ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh'
    const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-lc', command]
    const child = spawn(shell, shellArgs, {
      cwd,
      env: { ...process.env, PAGER: 'cat', GIT_PAGER: 'cat' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let out = ''
    const MAX_OUT = 20000
    let truncated = false
    const append = (chunk) => {
      const s = chunk.toString('utf8')
      if (out.length < MAX_OUT) out += s.slice(0, MAX_OUT - out.length)
      else truncated = true
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)

    let timedOut = false
    let aborted = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    const onAbort = () => {
      aborted = true
      child.kill('SIGKILL')
    }
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true })

    child.on('close', (code) => {
      clearTimeout(timer)
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort)
      let header = `exit_code=${code ?? -1}`
      if (timedOut) header += ` (TIMEOUT after ${Math.round(timeoutMs / 1000)}s)`
      if (aborted) header += ' (ABORTED)'
      if (truncated) header += ' (output truncated)'
      resolve({
        exitCode: code ?? -1,
        output: `${header}\n${out.trim() || '(no output)'}`,
      })
    })

    child.on('error', (err) => {
      clearTimeout(timer)
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort)
      resolve({ exitCode: -1, output: `command spawn error: ${err.message}` })
    })
  })
}

async function executeLocalTool({ name, args, workspaceRoot, mode, tracker, abortSignal }) {
  const allowedTools = new Set(getToolSchemas(mode).map((t) => t.function.name))
  if (!allowedTools.has(name)) {
    return `权限拒绝：当前模式为 "${mode}"，不允许调用工具 "${name}"。`
  }

  if (name === 'list_dir') {
    const { absPath, relPath } = resolveSafePath(workspaceRoot, args.path || '.')
    const maxDepth = Math.min(4, Math.max(1, Number(args.max_depth) || 2))
    const lines = []
    const MAX_ENTRIES = 200

    const walk = (dir, depth, prefix) => {
      if (lines.length >= MAX_ENTRIES) return
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch (e) {
        lines.push(`${prefix}[error: ${e.message}]`)
        return
      }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
        return a.name.localeCompare(b.name)
      })
      for (const ent of entries) {
        if (lines.length >= MAX_ENTRIES) break
        if (IGNORED_DIRS.has(ent.name) && depth > 1) continue
        if (ent.name === '.git' || ent.name === 'node_modules') {
          lines.push(`${prefix}${ent.name}/ (skipped)`)
          continue
        }
        lines.push(`${prefix}${ent.name}${ent.isDirectory() ? '/' : ''}`)
        if (ent.isDirectory() && depth < maxDepth) {
          walk(path.join(dir, ent.name), depth + 1, `${prefix}  `)
        }
      }
    }

    walk(absPath, 1, '')
    if (lines.length >= MAX_ENTRIES) lines.push('... (truncated at 200 entries)')
    return `Directory: ${relPath}\n${lines.join('\n') || '(empty)'}`
  }

  if (name === 'find_files') {
    const { absPath } = resolveSafePath(workspaceRoot, args.path || '.')
    const rawPattern = String(args.pattern || '').trim()
    if (!rawPattern) return '错误：pattern 不能为空'
    const isGlob = /[*?]/.test(rawPattern)
    const regex = isGlob ? globToRegex(rawPattern) : null
    const lower = rawPattern.toLowerCase()
    const matches = []
    const MAX_MATCHES = 150

    const walk = (dir) => {
      if (matches.length >= MAX_MATCHES) return
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        if (matches.length >= MAX_MATCHES) break
        if (IGNORED_DIRS.has(ent.name)) continue
        const full = path.join(dir, ent.name)
        const rel = path.relative(workspaceRoot, full)
        if (ent.isDirectory()) walk(full)
        else {
          const hit = isGlob ? regex.test(ent.name) || regex.test(rel) : rel.toLowerCase().includes(lower)
          if (hit) matches.push(rel)
        }
      }
    }

    walk(absPath)
    if (matches.length === 0) return `未找到匹配 "${rawPattern}" 的文件。`
    return matches.join('\n') + (matches.length >= MAX_MATCHES ? '\n... (truncated at 150 files)' : '')
  }

  if (name === 'grep_search') {
    if (!args.query) return '错误：query 不能为空'
    return await runGrep(workspaceRoot, args.path || '.', String(args.query), Boolean(args.is_regex), args.max_results)
  }

  if (name === 'read_file') {
    const { absPath, relPath } = resolveSafePath(workspaceRoot, args.path)
    if (!fs.existsSync(absPath)) return `错误：文件不存在 ${relPath}`
    const stat = fs.statSync(absPath)
    if (stat.isDirectory()) return `错误：${relPath} 是目录，请使用 list_dir`
    if (stat.size > 4 * 1024 * 1024) return `错误：文件 ${relPath} 超过 4MB，请使用 grep_search 定位。`
    const buf = fs.readFileSync(absPath)
    if (buf.subarray(0, 4096).includes(0)) return `错误：${relPath} 是二进制文件，无法读取。`
    const allLines = buf.toString('utf8').split(/\r?\n/)
    const total = allLines.length
    const start = Math.max(1, Number(args.start_line) || 1)
    const defaultSpan = 250
    const maxSpan = 400
    const requestedEnd = Number(args.end_line) || start + defaultSpan - 1
    const end = Math.min(total, Math.max(start, requestedEnd), start + maxSpan - 1)

    const rangeKey = `${relPath}:${start}-${end}`
    const prevRead = tracker.readRanges?.get(rangeKey)
    if (prevRead && prevRead.mtimeMs === stat.mtimeMs) {
      return `[缓存提示] 你已在本任务第 ${prevRead.turn} 轮读取过 ${relPath} (lines ${start}-${end} of ${total})，且该文件此后未被修改。请直接参考上文内容，不要重复读取相同行段。`
    }
    if (tracker.readRanges) {
      tracker.readRanges.set(rangeKey, { mtimeMs: stat.mtimeMs, turn: tracker.currentTurn || 1 })
    }

    tracker.filesRead.add(relPath)
    const body = allLines
      .slice(start - 1, end)
      .map((line, i) => `${start + i}: ${line}`)
      .join('\n')
    const clipped = body.length > 28000 ? `${body.slice(0, 28000)}\n... [clipped at 28KB]` : body
    return `File: ${relPath} (lines ${start}-${end} of ${total})\n${clipped}`
  }

  if (name === 'write_file') {
    const { absPath, relPath } = resolveSafePath(workspaceRoot, args.path)
    const content = String(args.content ?? '')
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, content, 'utf8')
    tracker.filesModified.add(relPath)
    if (tracker.readRanges) {
      for (const k of tracker.readRanges.keys()) {
        if (k.startsWith(`${relPath}:`)) tracker.readRanges.delete(k)
      }
    }
    return `已写入 ${relPath}（${content.length} 字符，${content.split(/\r?\n/).length} 行）。`
  }

  if (name === 'edit_file') {
    const { absPath, relPath } = resolveSafePath(workspaceRoot, args.path)
    if (!fs.existsSync(absPath)) return `错误：文件不存在 ${relPath}`
    const editList =
      Array.isArray(args.edits) && args.edits.length > 0
        ? args.edits
        : [{ target: args.target, replacement: args.replacement, replace_all: args.replace_all }]

    let updated = fs.readFileSync(absPath, 'utf8')
    let totalReplaced = 0
    for (let i = 0; i < editList.length; i++) {
      const item = editList[i] || {}
      const target = String(item.target ?? '')
      const replacement = String(item.replacement ?? '')
      const replaceAll = Boolean(item.replace_all)
      if (!target) return `错误：第 ${i + 1} 处 edit 的 target 不能为空`
      const occurrences = updated.split(target).length - 1
      if (occurrences === 0) {
        return `错误：在 ${relPath} 中未找到第 ${i + 1} 处精确匹配的 target 文本（未写入任何修改），请先 read_file 核对。`
      }
      if (occurrences > 1 && !replaceAll) {
        return `错误：第 ${i + 1} 处 target 在 ${relPath} 中出现了 ${occurrences} 次（未写入任何修改），请补充上下文或传 replace_all: true。`
      }
      updated = replaceAll
        ? updated.split(target).join(replacement)
        : updated.replace(target, replacement)
      totalReplaced += replaceAll ? occurrences : 1
    }
    fs.writeFileSync(absPath, updated, 'utf8')
    tracker.filesModified.add(relPath)
    if (tracker.readRanges) {
      for (const k of tracker.readRanges.keys()) {
        if (k.startsWith(`${relPath}:`)) tracker.readRanges.delete(k)
      }
    }
    return `已更新 ${relPath}（共替换 ${totalReplaced} 处）。`
  }

  if (name === 'run_command') {
    const command = String(args.command || '').trim()
    if (!command) return '错误：command 不能为空'
    for (const pattern of DANGEROUS_CMD_PATTERNS) {
      if (pattern.test(command)) return `安全拦截：命令命中高危规则，已拒绝执行：${command}`
    }
    const { absPath, relPath } = resolveSafePath(workspaceRoot, args.cwd || '.')
    const res = await runShellCommand(command, absPath, args.timeout_sec, abortSignal)
    tracker.commandsRun.push({ command, cwd: relPath, exitCode: res.exitCode })
    return res.output
  }

  return `未知工具：${name}`
}

export class LocalWorkerManager {
  constructor(store) {
    this.store = store
    this.activeTasks = new Map()
    this.sessions = new Map() // id -> { id, workspace, model, mode, messages, readRanges, updatedAt }
    this.maxSessions = 15
  }

  _saveSession(taskId, sessionData) {
    if (!taskId || !sessionData || !Array.isArray(sessionData.messages)) return
    if (this.sessions.has(taskId)) this.sessions.delete(taskId)
    this.sessions.set(taskId, {
      ...sessionData,
      updatedAt: Date.now(),
    })
    while (this.sessions.size > this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value
      this.sessions.delete(oldestKey)
    }
  }

  hasSession(taskId) {
    return this.sessions.has(taskId)
  }

  listRecentTasks(limit = 12, sessionId = null) {
    const active = this.listActiveTasks(sessionId).map((t) => ({
      id: t.id,
      status: t.status,
      model: t.model,
      mode: t.mode,
      elapsedMs: t.elapsedMs,
      turns: `${t.currentTurn}/${t.maxTurns}`,
      toolCallsCount: t.toolCallsCount,
      filesModified: t.filesModified || [],
      latestAction: t.latestAction || '',
      taskPreview: t.taskPreview || '',
      resumable: false,
    }))
    const activeIds = new Set(active.map((t) => t.id))
    const history = this.store.loadHistory().tasks || []
    const past = history
      .filter((t) => !activeIds.has(t.id) && (!sessionId || !t.sessionId || t.sessionId === sessionId))
      .slice(0, Math.max(1, limit - active.length))
      .map((t) => ({
        id: t.id,
        status: t.status,
        model: t.model,
        mode: t.mode,
        elapsedMs: t.elapsedMs || 0,
        turns: `${t.currentTurn || 0}/${t.maxTurns || 0}`,
        toolCallsCount: t.toolCallsCount || 0,
        filesModified: t.filesModified || [],
        hitMaxTurns: Boolean(t.hitMaxTurns),
        error: t.error || null,
        taskPreview: t.taskPreview || '',
        resumable: this.sessions.has(t.id),
      }))
    return [...active, ...past]
  }

  listActiveTasks(sessionId = null) {
    const list = []
    for (const { record } of this.activeTasks.values()) {
      if (sessionId && record.sessionId && record.sessionId !== sessionId) continue
      list.push({ ...record, elapsedMs: Date.now() - record.startedAtMs })
    }
    return list
  }

  cancelTask(taskId) {
    const entry = this.activeTasks.get(taskId)
    if (!entry) return false
    entry.controller.abort(new Error('已被用户手动终止'))
    return true
  }

  async runTask({
    task,
    workspace,
    model,
    mode,
    permissionCeiling,
    contextFiles,
    maxTurns,
    directCompletion = false,
    systemHint = '',
    resumeTaskId = '',
    reasoningEffort = '',
    sessionId = '',
    source = 'orchestrator',
    externalSignal = null,
  }) {
    const cfg = this.store.loadConfig()
    const priorSession = resumeTaskId ? this.sessions.get(String(resumeTaskId).trim()) : null
    if (resumeTaskId && !priorSession) {
      throw new Error(
        `无法原地续跑：内存中未找到会话 ${resumeTaskId}（可能已过期或插件已重启）。请直接用 local_proxy_dispatch 发起新任务。`,
      )
    }

    const chosenModel = String(
      model || priorSession?.model || cfg.selectedModel || cfg.cachedModels?.[0]?.id || '',
    ).trim()
    if (!chosenModel) {
      throw new Error('尚未选择本地模型。请先点击输入框下方「代理」→「设置」填入 API 地址并选择可用模型。')
    }

    const ceiling = permissionCeiling || cfg.permissionMode
    const effectiveMode = directCompletion
      ? 'direct'
      : clampPermissionMode(mode || priorSession?.mode || ceiling, ceiling)

    let resolvedWorkspace = ''
    if (!directCompletion) {
      const wsRaw = String(workspace || priorSession?.workspace || '').trim()
      if (!wsRaw) {
        throw new Error('非直聊模式下无法确定工作区路径，请传入 workspace 绝对路径。')
      }
      resolvedWorkspace = path.resolve(wsRaw)
      if (!fs.existsSync(resolvedWorkspace) || !fs.statSync(resolvedWorkspace).isDirectory()) {
        throw new Error(`工作区目录不存在或不可访问: ${resolvedWorkspace}`)
      }
    }

    const effectiveMaxTurns = directCompletion
      ? 1
      : Math.min(50, Math.max(1, Number(maxTurns) || cfg.maxTurns || 20))
    const effectiveEffort = String(reasoningEffort || cfg.reasoningEffort || '').trim()

    const taskId = `lp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`
    const controller = new AbortController()
    const onExternalAbort = () => controller.abort(externalSignal?.reason || new Error('主会话已取消'))
    if (externalSignal) {
      if (externalSignal.aborted) throw externalSignal.reason || new Error('主会话已取消')
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    const startedAtMs = Date.now()
    const tracker = {
      filesRead: new Set(),
      filesModified: new Set(),
      commandsRun: [],
      steps: [],
      thinkingChunks: [],
      readRanges: priorSession?.readRanges ? new Map(priorSession.readRanges) : new Map(),
      currentTurn: 0,
      promptTokens: 0,
      completionTokens: 0,
    }

    const taskText = String(
      task || (priorSession ? '请基于上文已定位的上下文直接完成剩余修改并运行验证，输出简洁最终汇报。' : ''),
    ).trim()

    const liveRecord = {
      id: taskId,
      resumedFrom: priorSession ? priorSession.id : null,
      sessionId: sessionId || '',
      source,
      status: 'running',
      model: chosenModel,
      mode: effectiveMode,
      workspace: resolvedWorkspace,
      taskPreview: taskText.slice(0, 180),
      taskFull: taskText,
      startedAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
      finishedAt: null,
      elapsedMs: 0,
      currentTurn: 0,
      maxTurns: effectiveMaxTurns,
      toolCallsCount: 0,
      latestAction: priorSession
        ? `原地续跑 ${priorSession.id}（复用本地 KV Cache）...`
        : '等待本地模型响应（首次切换模型时 llama-swap 正在加载）...',
      filesRead: [],
      filesModified: [],
      commandsRun: [],
      steps: [],
      thinking: '',
      finalReport: '',
      error: null,
      hitMaxTurns: false,
      resumable: false,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      estimatedSavedCloudTokens: 0,
    }

    this.activeTasks.set(taskId, { record: liveRecord, controller })

    let messages = []
    let sessionMessagesForResume = null

    try {
      if (priorSession) {
        // Preserve exact prior message prefix so Strata/llama.cpp KV cache hits ~98%
        messages = priorSession.messages.map((m) => ({ ...m }))
        const followUpParts = [taskText]
        if (systemHint && String(systemHint).trim()) {
          followUpParts.push(`\n补充要求：\n${String(systemHint).trim()}`)
        }
        messages.push({ role: 'user', content: followUpParts.join('\n') })
      } else {
        const systemParts = [
          '你是主控 AI（Orchestrator）委派的本地执行代理（Local Proxy Worker）。',
          '你的目标：自主高效地完成子任务，并向主控 AI 输出高密度、结构化、精准、无废话的最终汇报，从而帮用户最大限度节省云端 Token。',
        ]
        if (!directCompletion) {
          systemParts.push(
            `当前工作区根目录: ${resolvedWorkspace}`,
            `当前权限级别: ${effectiveMode} (${
              effectiveMode === 'read_only'
                ? '仅可只读浏览/搜索文件'
                : effectiveMode === 'edit_files'
                  ? '可读写与修改工作区文件，不可执行终端命令'
                  : '可读写文件并执行终端命令验证'
            })`,
            '执行要求：',
            '1. 善用工具获取准确事实，不要凭空猜测文件名或行号。',
            '2. 严禁扫描或读取 vendor/、node_modules/、dist/、*.min.js 等第三方打包大文件（除非任务明确要求）。',
            '3. 避免重复读取同一文件的相同行段；修改类任务请尽快收敛：定位目标行号后立即动手 edit_file / write_file，同一文件多处改动尽量通过 edit_file 的 edits 数组或单轮并行工具调用完成。',
            '4. 若修改了文件，尽量复核修改结果；若允许执行命令，可运行针对性验证。',
            '5. 完成后直接给出最终汇报：核心结论、关键证据（含文件路径与行号）、修改清单或验证结果、遗留风险（如有）。',
          )
        } else {
          systemParts.push('当前为纯文本直出模式，请直接、清晰、简洁地完成任务并输出最终结果。')
        }
        if (cfg.systemPromptExtra && cfg.systemPromptExtra.trim()) {
          systemParts.push(`用户补充规则：\n${cfg.systemPromptExtra.trim()}`)
        }
        if (systemHint && String(systemHint).trim()) {
          systemParts.push(`本次任务补充说明：\n${String(systemHint).trim()}`)
        }

        const userParts = [taskText]
        if (!directCompletion && Array.isArray(contextFiles) && contextFiles.length > 0) {
          userParts.push(`\n建议优先关注的参考文件：\n${contextFiles.map((f) => `- ${f}`).join('\n')}`)
        }

        messages = [
          { role: 'system', content: systemParts.join('\n') },
          { role: 'user', content: userParts.join('\n') },
        ]
      }

      const tools = directCompletion ? [] : getToolSchemas(effectiveMode)
      let finalAnswer = ''
      let hitMaxTurns = false

      for (let turn = 1; turn <= effectiveMaxTurns; turn++) {
        liveRecord.currentTurn = turn
        tracker.currentTurn = turn
        liveRecord.latestAction =
          turn === 1
            ? `第 ${turn}/${effectiveMaxTurns} 轮：请求本地模型 ${chosenModel}...`
            : `第 ${turn}/${effectiveMaxTurns} 轮：本地模型分析工具结果...`

        const payload = {
          model: chosenModel,
          messages,
          temperature: cfg.temperature,
          max_tokens: cfg.maxTokens,
        }
        if (effectiveEffort) {
          payload.reasoning_effort = effectiveEffort
        }
        if (tools.length > 0) {
          payload.tools = tools
          payload.tool_choice = 'auto'
        }

        const res = await chatCompletion(cfg, payload, controller.signal, (prog) => {
          const parts = []
          if (prog.thinkingChars > 0) parts.push(`思考 ${(prog.thinkingChars / 1000).toFixed(1)}K`)
          if (prog.contentChars > 0) parts.push(`正文 ${(prog.contentChars / 1000).toFixed(1)}K`)
          if (prog.toolCallCount > 0) parts.push(`工具调用 ${prog.toolCallCount}`)
          if (parts.length > 0) {
            liveRecord.latestAction = `第 ${turn}/${effectiveMaxTurns} 轮：流式生成中（${parts.join(' · ')}）...`
          }
        })
        const pTok = res.usage.promptTokens || estimateTokens(JSON.stringify(messages))
        const cTok =
          res.usage.completionTokens ||
          estimateTokens(
            (res.message.content || '') +
              (res.message.reasoning_content || '') +
              JSON.stringify(res.message.tool_calls || ''),
          )
        tracker.promptTokens += pTok
        tracker.completionTokens += cTok

        const rawContent = typeof res.message.content === 'string' ? res.message.content : ''
        const reasoningField =
          typeof res.message.reasoning_content === 'string' ? res.message.reasoning_content.trim() : ''
        const { cleaned, thinking } = extractThinking(rawContent)
        const turnThought = [reasoningField, thinking].filter(Boolean).join('\n').trim()
        if (turnThought) tracker.thinkingChunks.push(`[Turn ${turn}]\n${turnThought.slice(0, 3000)}`)

        let toolCalls = Array.isArray(res.message.tool_calls) ? res.message.tool_calls : []
        let cleanedWithoutXml = cleaned
        if (toolCalls.length === 0 && tools.length > 0 && /<tool_call>/i.test(cleaned)) {
          toolCalls = parseFallbackXmlToolCalls(cleaned)
          if (toolCalls.length > 0) {
            cleanedWithoutXml = cleaned.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '').trim()
          }
        }

        if (toolCalls.length === 0 || directCompletion) {
          finalAnswer = cfg.stripThinking ? cleanedWithoutXml || rawContent.trim() : rawContent.trim()
          if (!finalAnswer && turnThought) finalAnswer = turnThought
          messages.push({ role: 'assistant', content: finalAnswer || '' })
          sessionMessagesForResume = messages
          break
        }

        messages.push({
          role: 'assistant',
          content: cleanedWithoutXml || null,
          tool_calls: toolCalls,
        })

        const remainingAfterThisTurn = effectiveMaxTurns - turn
        let budgetNudge = ''
        if (!directCompletion) {
          if (effectiveMode !== 'read_only' && tracker.filesModified.size === 0) {
            if (effectiveMaxTurns >= 5 && remainingAfterThisTurn === 3) {
              budgetNudge =
                '\n\n[Orchestrator 预算提醒：仅剩 3 轮工具额度，且尚未修改任何文件。请立即停止继续泛读，基于已掌握信息直接执行 edit_file / write_file 并运行验证！]'
            } else if (effectiveMaxTurns >= 3 && remainingAfterThisTurn === 1) {
              budgetNudge =
                '\n\n[Orchestrator 最后 1 轮提醒：下一轮是最后一次工具调用机会，请立刻落地剩余修改或运行验证命令！]'
            }
          } else if (effectiveMode === 'read_only' && effectiveMaxTurns >= 4 && remainingAfterThisTurn === 1) {
            budgetNudge =
              '\n\n[Orchestrator 最后 1 轮提醒：下一轮是最后一次工具调用机会，请完成最后核对并准备输出精简结构化汇报。]'
          }
        }

        for (let ci = 0; ci < toolCalls.length; ci++) {
          const call = toolCalls[ci]
          const fnName = call?.function?.name || 'unknown'
          let parsedArgs = {}
          try {
            parsedArgs =
              typeof call?.function?.arguments === 'string'
                ? JSON.parse(call.function.arguments || '{}')
                : call?.function?.arguments || {}
          } catch (e) {
            parsedArgs = { __parseError: e.message }
          }

          liveRecord.toolCallsCount += 1
          const argSummary = JSON.stringify(parsedArgs).slice(0, 140)
          liveRecord.latestAction = `执行工具 ${fnName}(${argSummary})`

          const stepStart = Date.now()
          let toolResult
          if (parsedArgs.__parseError) {
            toolResult = `参数 JSON 解析失败: ${parsedArgs.__parseError}`
          } else {
            try {
              toolResult = await executeLocalTool({
                name: fnName,
                args: parsedArgs,
                workspaceRoot: resolvedWorkspace,
                mode: effectiveMode,
                tracker,
                abortSignal: controller.signal,
              })
            } catch (e) {
              toolResult = `工具执行异常: ${e.message}`
            }
          }

          tracker.steps.push({
            turn,
            tool: fnName,
            args: argSummary,
            durationMs: Date.now() - stepStart,
            resultPreview: String(toolResult).slice(0, 260),
          })
          liveRecord.steps = tracker.steps.slice(-30)
          liveRecord.filesRead = [...tracker.filesRead]
          liveRecord.filesModified = [...tracker.filesModified]
          liveRecord.commandsRun = tracker.commandsRun

          const isLastToolInTurn = ci === toolCalls.length - 1
          const attachNudge =
            isLastToolInTurn &&
            budgetNudge &&
            (effectiveMode === 'read_only' || tracker.filesModified.size === 0)
          const contentStr = String(toolResult).slice(0, 27500) + (attachNudge ? budgetNudge : '')

          messages.push({
            role: 'tool',
            tool_call_id: call.id || `call_${turn}_${liveRecord.toolCallsCount}`,
            name: fnName,
            content: contentStr,
          })
        }

        sessionMessagesForResume = messages.map((m) => ({ ...m }))

        if (turn === effectiveMaxTurns && !finalAnswer) {
          hitMaxTurns = true
          liveRecord.latestAction = '达到最大步数，正在生成最终汇报...'
          messages.push({
            role: 'user',
            content:
              '已达到工具调用上限。请不要再调用工具，直接根据目前已收集到的信息输出简洁、结构化的最终汇报，并指出尚未完成的部分（如有）。',
          })
          const wrapPayload = {
            model: chosenModel,
            messages,
            temperature: cfg.temperature,
            max_tokens: cfg.maxTokens,
          }
          if (effectiveEffort) {
            wrapPayload.reasoning_effort = effectiveEffort
          }
          const wrapRes = await chatCompletion(cfg, wrapPayload, controller.signal)
          tracker.promptTokens += wrapRes.usage.promptTokens || 0
          tracker.completionTokens += wrapRes.usage.completionTokens || 0
          const rawWrap = String(wrapRes.message.content || '')
          const { cleaned: cleanedWrap } = extractThinking(rawWrap)
          finalAnswer = (cfg.stripThinking ? cleanedWrap : rawWrap.trim()) || rawWrap.trim()
        }
      }

      if (!directCompletion && sessionMessagesForResume && sessionMessagesForResume.length > 0) {
        this._saveSession(taskId, {
          id: taskId,
          workspace: resolvedWorkspace,
          model: chosenModel,
          mode: effectiveMode,
          messages: sessionMessagesForResume,
          readRanges: new Map(tracker.readRanges),
        })
      }

      const elapsedMs = Date.now() - startedAtMs
      const totalLocalTokens = tracker.promptTokens + tracker.completionTokens
      const estimatedSaved = Math.max(0, totalLocalTokens - estimateTokens(finalAnswer))

      const finalRecord = {
        ...liveRecord,
        status: 'completed',
        finishedAt: new Date().toISOString(),
        elapsedMs,
        latestAction: '已完成',
        hitMaxTurns,
        resumable: this.sessions.has(taskId),
        filesRead: [...tracker.filesRead],
        filesModified: [...tracker.filesModified],
        commandsRun: tracker.commandsRun,
        steps: tracker.steps.slice(-40),
        thinking: tracker.thinkingChunks.join('\n\n').slice(0, 12000),
        finalReport: finalAnswer || '(本地模型未返回文本内容)',
        usage: {
          promptTokens: tracker.promptTokens,
          completionTokens: tracker.completionTokens,
          totalTokens: totalLocalTokens,
        },
        estimatedSavedCloudTokens: estimatedSaved,
      }
      this.store.recordTask(finalRecord)
      return finalRecord
    } catch (err) {
      if (!directCompletion && sessionMessagesForResume && sessionMessagesForResume.length > 0) {
        this._saveSession(taskId, {
          id: taskId,
          workspace: resolvedWorkspace,
          model: chosenModel,
          mode: effectiveMode,
          messages: sessionMessagesForResume,
          readRanges: new Map(tracker.readRanges),
        })
      }
      const elapsedMs = Date.now() - startedAtMs
      const isCancelled = controller.signal.aborted
      const errMsg = err?.message || String(err)
      const failedRecord = {
        ...liveRecord,
        status: isCancelled ? 'cancelled' : 'error',
        finishedAt: new Date().toISOString(),
        elapsedMs,
        latestAction: isCancelled ? '已终止' : `执行失败: ${errMsg.slice(0, 80)}`,
        resumable: this.sessions.has(taskId),
        filesRead: [...tracker.filesRead],
        filesModified: [...tracker.filesModified],
        commandsRun: tracker.commandsRun,
        steps: tracker.steps.slice(-40),
        thinking: tracker.thinkingChunks.join('\n\n').slice(0, 12000),
        error: errMsg,
        usage: {
          promptTokens: tracker.promptTokens,
          completionTokens: tracker.completionTokens,
          totalTokens: tracker.promptTokens + tracker.completionTokens,
        },
        estimatedSavedCloudTokens: 0,
      }
      this.store.recordTask(failedRecord)
      throw err
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
      this.activeTasks.delete(taskId)
    }
  }
}

export function formatReportForOrchestrator(record) {
  const lines = [
    `[Local Proxy Report | id=${record.id}${record.resumedFrom ? ` | resumed=${record.resumedFrom}` : ''}]`,
    `Model: ${record.model} | Mode: ${record.mode} | Turns: ${record.currentTurn}/${record.maxTurns} | ToolCalls: ${record.toolCallsCount} | Time: ${(record.elapsedMs / 1000).toFixed(1)}s | LocalTokens: ${record.usage.totalTokens}`,
  ]
  if (record.filesModified.length > 0) {
    lines.push(`Modified files (${record.filesModified.length}): ${record.filesModified.join(', ')}`)
  }
  if (record.filesRead.length > 0) {
    const shown = record.filesRead.slice(0, 12).join(', ')
    const extra = record.filesRead.length > 12 ? ` (+${record.filesRead.length - 12} more)` : ''
    lines.push(`Read files (${record.filesRead.length}): ${shown}${extra}`)
  }
  if (record.commandsRun.length > 0) {
    lines.push(
      `Commands (${record.commandsRun.length}): ${record.commandsRun
        .map((c) => `\`${c.command.slice(0, 60)}\` (exit ${c.exitCode})`)
        .join('; ')}`,
    )
  }
  if (record.hitMaxTurns && record.resumable) {
    lines.push(
      `[可原地续跑] 本任务已达轮次上限，可用 \`local_proxy_dispatch({ resume_task_id: "${record.id}", task: "继续完成剩余修改并运行验证" })\` 复用本地 KV Cache 无损接续。`,
    )
  }
  lines.push('', record.finalReport)
  return lines.join('\n')
}
