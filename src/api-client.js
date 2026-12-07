export function normalizeEndpoints(rawUrl) {
  let clean = String(rawUrl || '').trim().replace(/\/+$/, '')
  if (!clean) {
    throw new Error('请先填写本地 API 地址（例如 http://127.0.0.1:8080/v1）')
  }
  if (!/^https?:\/\//i.test(clean)) {
    clean = `http://${clean}`
  }
  let parsed
  try {
    parsed = new URL(clean)
  } catch {
    throw new Error(`API 地址格式无效: ${clean}`)
  }
  const pathname = parsed.pathname.replace(/\/+$/, '')
  const hasVersionSegment = /\/v\d+(?:beta\d*)?(?:\/.*)?$/i.test(pathname)
  const apiBase = hasVersionSegment ? `${parsed.origin}${pathname}` : `${parsed.origin}${pathname}/v1`
  const rootBase = pathname.endsWith('/v1')
    ? `${parsed.origin}${pathname.slice(0, -3)}`
    : `${parsed.origin}${pathname}`
  return { apiBase, rootBase }
}

function buildHeaders(apiKey, extra = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...extra,
  }
  if (apiKey && String(apiKey).trim()) {
    headers.Authorization = `Bearer ${String(apiKey).trim()}`
  }
  return headers
}

async function fetchWithTimeout(url, options, timeoutMs, externalSignal) {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s）`))
  }, timeoutMs)

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason || new Error('任务已被终止'))
  }
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer)
      throw externalSignal.reason || new Error('任务已被终止')
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }

  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}

export async function fetchModels(cfg) {
  const { apiBase, rootBase } = normalizeEndpoints(cfg.baseUrl)
  const startedAt = Date.now()
  const resp = await fetchWithTimeout(
    `${apiBase}/models`,
    {
      method: 'GET',
      headers: buildHeaders(cfg.apiKey),
    },
    10000,
  )

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    const authHint = resp.status === 401 || resp.status === 403 ? '（请检查 API Key 是否正确）' : ''
    throw new Error(`HTTP ${resp.status} ${resp.statusText}${authHint}${body ? `: ${body.slice(0, 220)}` : ''}`)
  }

  const data = await resp.json()
  const rawList = Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data?.models)
      ? data.models
      : []

  let isLlamaSwap = rawList.some(
    (m) => m?.owned_by === 'llama-swap' || Boolean(m?.meta?.llamaswap),
  )
  let runningModels = []

  try {
    const runResp = await fetchWithTimeout(
      `${rootBase}/running`,
      { method: 'GET', headers: buildHeaders(cfg.apiKey) },
      3000,
    )
    if (runResp.ok) {
      const runJson = await runResp.json().catch(() => null)
      if (runJson && Array.isArray(runJson.running)) {
        isLlamaSwap = true
        runningModels = runJson.running
          .map((item) => (typeof item === 'string' ? item : item?.model || item?.id || ''))
          .filter(Boolean)
      }
    }
  } catch {
    // Non-llama-swap server or /running unavailable — ignore gracefully.
  }

  const runningSet = new Set(runningModels)
  const models = rawList
    .map((m) => {
      const id = String(m.id || m.name || '').trim()
      if (!id) return null
      const rawStatus = m?.status?.value || m?.status || ''
      let status = 'available'
      if (runningSet.has(id) || rawStatus === 'ready' || rawStatus === 'loaded' || rawStatus === 'running') {
        status = 'ready'
      } else if (rawStatus === 'loading' || rawStatus === 'starting') {
        status = 'loading'
      } else if (rawStatus === 'unloaded') {
        status = 'unloaded'
      }
      return {
        id,
        name: String(m.name || id),
        ownedBy: String(m.owned_by || ''),
        status,
        aliases: Array.isArray(m?.meta?.llamaswap?.aliases) ? m.meta.llamaswap.aliases : [],
      }
    })
    .filter(Boolean)
    .sort((a, b) => {
      const rank = (s) => (s === 'ready' ? 0 : s === 'loading' ? 1 : 2)
      const diff = rank(a.status) - rank(b.status)
      return diff !== 0 ? diff : a.id.localeCompare(b.id)
    })

  return {
    apiBase,
    rootBase,
    latencyMs: Date.now() - startedAt,
    isLlamaSwap,
    runningModels,
    models,
  }
}

export async function chatCompletion(cfg, payload, externalSignal) {
  const { apiBase } = normalizeEndpoints(cfg.baseUrl)
  const timeoutMs = Math.max(15, Number(cfg.timeoutSec) || 300) * 1000
  const resp = await fetchWithTimeout(
    `${apiBase}/chat/completions`,
    {
      method: 'POST',
      headers: buildHeaders(cfg.apiKey),
      body: JSON.stringify(payload),
    },
    timeoutMs,
    externalSignal,
  )

  const text = await resp.text()
  if (!resp.ok) {
    const authHint = resp.status === 401 || resp.status === 403 ? '（请检查 API Key）' : ''
    throw new Error(`模型 API 返回 HTTP ${resp.status}${authHint}: ${text.slice(0, 360)}`)
  }

  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`模型 API 返回了非 JSON 内容: ${text.slice(0, 300)}`)
  }

  const choice = json?.choices?.[0]
  if (!choice?.message) {
    throw new Error(`模型 API 响应缺少 choices[0].message: ${text.slice(0, 300)}`)
  }

  return {
    message: choice.message,
    finishReason: choice.finish_reason || 'stop',
    usage: {
      promptTokens: Number(json?.usage?.prompt_tokens || 0),
      completionTokens: Number(json?.usage?.completion_tokens || 0),
      totalTokens: Number(json?.usage?.total_tokens || 0),
    },
    model: json?.model || payload.model,
  }
}

export async function warmupModel(cfg, modelId) {
  const startedAt = Date.now()
  const res = await chatCompletion(
    { ...cfg, timeoutSec: Math.max(Number(cfg.timeoutSec) || 300, 300) },
    {
      model: modelId,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      max_tokens: 4,
      temperature: 0,
    },
  )
  return {
    model: res.model || modelId,
    elapsedMs: Date.now() - startedAt,
    reply: String(res.message?.content || '').trim(),
  }
}

export async function unloadLlamaSwap(cfg) {
  const { rootBase } = normalizeEndpoints(cfg.baseUrl)
  const resp = await fetchWithTimeout(
    `${rootBase}/unload`,
    {
      method: 'GET',
      headers: buildHeaders(cfg.apiKey),
    },
    15000,
  )
  const text = await resp.text().catch(() => '')
  if (!resp.ok) {
    throw new Error(`释放显存失败 (HTTP ${resp.status}): ${text.slice(0, 200)}`)
  }
  return { ok: true, message: text.trim() || 'OK' }
}
