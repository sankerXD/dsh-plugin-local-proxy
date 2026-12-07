import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { apply, name, inject, trusted, renderBlock, ROUTE_PREFIX } from '../src/index.js'

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function startMockLlamaSwap(expectedKey = 'test-secret-key') {
  let chatCalls = 0
  let lastReasoningEffort
  let unloaded = false
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const auth = req.headers.authorization || ''

    if (url.pathname === '/running') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ running: unloaded ? [] : ['qwen4-test'] }))
      return
    }
    if (url.pathname === '/unload') {
      unloaded = true
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('OK')
      return
    }

    if (expectedKey && auth !== `Bearer ${expectedKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }))
      return
    }

    if (url.pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'qwen4-test',
              name: 'Qwen4 Test Model',
              owned_by: 'llama-swap',
              status: { value: unloaded ? 'unloaded' : 'ready' },
              meta: { llamaswap: { aliases: ['q4'] } },
            },
          ],
        }),
      )
      return
    }

    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      chatCalls += 1
      lastReasoningEffort = body.reasoning_effort

      // First turn with tools: request read_file on hello.txt
      if (Array.isArray(body.tools) && body.tools.length > 0 && body.messages.length === 2) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: '<think>Let me read hello.txt first.</think>',
                  tool_calls: [
                    {
                      id: 'call_read_1',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: 'hello.txt' }) },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
          }),
        )
        return
      }

      // Second turn or direct completion: return final summary with <think>
      const lastToolMsg = [...body.messages].reverse().find((m) => m.role === 'tool')
      const reply = lastToolMsg
        ? `<think>Got the file content.</think>Read complete: ${lastToolMsg.content.includes('HELLO_WORLD') ? 'HELLO_WORLD found' : 'missing'}`
        : '<think>Quick thought</think>Direct OK'

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: reply },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 },
        }),
      )
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        getChatCalls: () => chatCalls,
        getLastReasoningEffort: () => lastReasoningEffort,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

test('plugin exports and trusted() security fence', () => {
  assert.equal(name, 'dsh-plugin-local-proxy')
  assert.deepEqual(inject, ['tools', 'systemPrompt'])

  assert.equal(trusted({ headers: { host: '127.0.0.1:3000' } }), true)
  assert.equal(trusted({ headers: { host: 'localhost:3000', referer: 'dsh-app://app/chat' } }), true)
  assert.equal(trusted({ headers: { host: 'evil.example.com:3000' } }), false)
  assert.equal(trusted({ headers: { host: '127.0.0.1:3000', 'sec-fetch-site': 'cross-site' } }), false)
  assert.equal(trusted({ headers: { host: '127.0.0.1:3000', origin: 'http://evil.com' } }), false)
})

test('renderBlock is empty when disabled and deterministic when enabled', () => {
  assert.equal(renderBlock(null, { selectedModel: 'qwen4-test' }), '')
  assert.equal(renderBlock({ enabled: false, model: 'qwen4-test' }, {}), '')
  const b1 = renderBlock({ enabled: true, model: 'qwen4-test', permissionMode: 'edit_files' }, {})
  const b2 = renderBlock({ enabled: true, model: 'qwen4-test', permissionMode: 'edit_files' }, {})
  assert.equal(b1, b2)
  assert.match(b1, /local_proxy_dispatch/)
  assert.match(b1, /qwen4-test/)
})

test('client.js registers cleanly with window.__ModuleLoader__.load', () => {
  const clientCode = fs.readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) {
          loaded = mod
        },
      },
    },
    document: {},
    fetch: () => {},
  }
  vm.runInNewContext(clientCode, sandbox)
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-plugin-local-proxy')
  const fakeReact = {
    createElement: () => null,
    useCallback: (f) => f,
    useEffect: () => {},
    useRef: () => ({ current: null }),
    useState: (v) => [v, () => {}],
  }
  const exportsObj = loaded.factory((id) => {
    if (id === 'react') return fakeReact
    if (id === 'react-dom') return { createPortal: (x) => x }
    throw new Error(`unexpected require: ${id}`)
  })
  assert.equal(exportsObj.name, 'dsh-plugin-local-proxy')
  assert.equal(typeof exportsObj.apply, 'function')
  assert.equal(exportsObj.__test.API, ROUTE_PREFIX)
})

test('full lifecycle: routes + tools + local agent loop + <think> stripping', async () => {
  const mock = await startMockLlamaSwap('test-secret-key')
  const dataDir = makeTempDir('dsh-lp-data-')
  const wsDir = makeTempDir('dsh-lp-ws-')
  fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'line1\nHELLO_WORLD\nline3\n', 'utf8')

  const registeredTools = new Map()
  let promptProvider = null
  let routeHandler = null

  const ctx = {
    effect(fn) {
      return fn()
    },
    tools: {
      register(def) {
        registeredTools.set(def.name, def)
        return () => registeredTools.delete(def.name)
      },
    },
    systemPrompt: {
      context(spec) {
        promptProvider = spec
        return () => {}
      },
    },
    inject(deps, cb) {
      if (deps.includes('webServer')) {
        cb({
          effect(fn) {
            return fn()
          },
          webServer: {
            register(entry) {
              routeHandler = entry.handler
              return () => {}
            },
          },
        })
      }
    },
  }

  apply(ctx, { dataDir })
  assert.ok(registeredTools.has('local_proxy_dispatch'))
  assert.ok(registeredTools.has('local_proxy_models'))
  assert.ok(promptProvider)
  assert.ok(routeHandler)

  // Start local HTTP server wrapping routeHandler
  const apiServer = http.createServer((req, res) => routeHandler(req, res))
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r))
  const apiBase = `http://127.0.0.1:${apiServer.address().port}${ROUTE_PREFIX}`

  try {
    // 1. Test connection with wrong key -> fails cleanly
    const badRes = await fetch(`${apiBase}/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: mock.url, apiKey: 'wrong-key', save: true }),
    }).then((r) => r.json())
    assert.equal(badRes.testResult.ok, false)

    // 2. Test connection with valid key -> discovers llama-swap model
    const okRes = await fetch(`${apiBase}/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: mock.url, apiKey: 'test-secret-key', save: true }),
    }).then((r) => r.json())
    assert.equal(okRes.testResult.ok, true)
    assert.equal(okRes.testResult.isLlamaSwap, true)
    assert.equal(okRes.testResult.modelCount, 1)
    assert.equal(okRes.config.hasApiKey, true)
    assert.equal(okRes.config.apiKeyMasked, '••••••••')

    // 2b. Reveal saved API key on explicit user request
    const revRes = await fetch(`${apiBase}/reveal-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json())
    assert.equal(revRes.ok, true)
    assert.equal(revRes.apiKey, 'test-secret-key')

    // 3. Before enabling session: systemPrompt injects nothing
    assert.equal(promptProvider.text({ agent: { session: { id: 'sess-1' } } }), '')

    // 4. Enable session via /session
    const sessRes = await fetch(`${apiBase}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-1', enabled: true, model: 'qwen4-test', permissionMode: 'read_only' }),
    }).then((r) => r.json())
    assert.equal(sessRes.session.enabled, true)
    assert.match(promptProvider.text({ agent: { session: { id: 'sess-1' } } }), /qwen4-test/)

    // 5. Execute native DSH tool local_proxy_dispatch (inherits session cwd, runs read_file loop, strips <think>)
    const dispatchTool = registeredTools.get('local_proxy_dispatch')
    const toolResult = await dispatchTool.execute(
      { task: 'Check hello.txt for greeting' },
      { agent: { session: { id: 'sess-1', header: { cwd: wsDir } } } },
    )
    assert.equal(toolResult.ok, true)
    assert.equal(toolResult.toolCallsCount, 1)
    assert.match(toolResult.report, /HELLO_WORLD found/)
    assert.doesNotMatch(toolResult.report, /<think>/)
    assert.ok(toolResult.localTokens > 0)

    // 6. Execute local_proxy_models tool
    const modelsTool = registeredTools.get('local_proxy_models')
    const modelsResult = await modelsTool.execute({}, { agent: { session: { id: 'sess-1' } } })
    assert.equal(modelsResult.ok, true)
    assert.deepEqual(modelsResult.models, ['qwen4-test'])

    // 7. Set reasoningEffort=medium and run direct quick-test endpoint
    await fetch(`${apiBase}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reasoningEffort: 'medium' }),
    })
    const qtRes = await fetch(`${apiBase}/quick-test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-1', prompt: 'say ok' }),
    }).then((r) => r.json())
    assert.equal(qtRes.quickTestResult.reply, 'Direct OK')
    assert.equal(mock.getLastReasoningEffort(), 'medium')
    assert.equal(qtRes.tasks.length, 2)
  } finally {
    await new Promise((r) => apiServer.close(r))
    await mock.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})
