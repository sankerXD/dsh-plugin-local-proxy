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
  let lastRequest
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
      lastRequest = body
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
        getLastRequest: () => lastRequest,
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

    assert.equal(okRes.config.webSearch, true)
    const disabled = await fetch(`${apiBase}/config`, {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({webSearch:false}),
    }).then(r=>r.json())
    assert.equal(disabled.config.webSearch, false)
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
    assert(!mock.getLastRequest().tools.some(t=>t.function.name==='web_search'))
    assert.match(toolResult.report, /HELLO_WORLD found/)
    assert.doesNotMatch(toolResult.report, /<think>/)
    assert.ok(toolResult.localTokens > 0)

    const exec = { agent: { session: { id: 'sess-1', header: { cwd: wsDir } } } }
    const snapshot = await dispatchTool.execute({
      task: 'Review', analysis_files: ['hello.txt'], model: 'inkling-2-mini-sq-20',
    }, exec)
    assert.equal(snapshot.ok, true, snapshot.error)
    assert.equal(snapshot.mode, 'read_only')
    assert.ok(mock.getLastRequest().strata_prefix)
    assert.equal(mock.getLastRequest().tools, undefined)
    assert.equal(JSON.parse(mock.getLastRequest().messages[1].content).files['hello.txt'],
      fs.readFileSync(path.join(wsDir, 'hello.txt'), 'utf8'))
    const rejected = await dispatchTool.execute({task: 'No', analysis_files: ['../out']}, exec)
    assert.equal(rejected.ok, false)
    const cross = await dispatchTool.execute({task: 'Again', resume_task_id: toolResult.id},
      {agent:{session:{id:'sess-2',header:{cwd:wsDir}}}})
    assert.equal(cross.ok, false)
    assert.match(cross.error, /另一会话/)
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

    // 7b. Tool schema advertises every supported thinking level, xhigh included
    assert.deepEqual(dispatchTool.parameters.properties.reasoning_effort.enum, [
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
    ])

    // 7c. xhigh survives config persistence and reaches the wire as reasoning_effort
    const xhighCfg = await fetch(`${apiBase}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reasoningEffort: 'xhigh' }),
    }).then((r) => r.json())
    assert.equal(xhighCfg.config.reasoningEffort, 'xhigh')
    await fetch(`${apiBase}/quick-test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-1', prompt: 'think harder' }),
    }).then((r) => r.json())
    assert.equal(mock.getLastReasoningEffort(), 'xhigh')

    // 7d. Unknown levels are rejected back to "follow server default"
    const bogusCfg = await fetch(`${apiBase}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reasoningEffort: 'ultra' }),
    }).then((r) => r.json())
    assert.equal(bogusCfg.config.reasoningEffort, '')

    // 8. Execute local_proxy_tasks tool
    assert.ok(registeredTools.has('local_proxy_tasks'))
    const tasksTool = registeredTools.get('local_proxy_tasks')
    const tasksRes = await tasksTool.execute({ limit: 5 }, { agent: { session: { id: 'sess-1' } } })
    assert.equal(tasksRes.ok, true)
    assert.ok(tasksRes.tasks.length >= 1)
    assert.match(tasksRes.text, /\[resumable\]/)
  } finally {
    await new Promise((r) => apiServer.close(r))
    await mock.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})

test('v1.1.0: SSE streaming tool_calls, anti-reread, batch edit_file, vendor ignore, budget guard & KV-cache resume', async () => {
  const capturedRequests = []
  let seq = 0

  const sseServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      capturedRequests.push(body)
      seq += 1

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      const sendChunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)

      if (seq === 1) {
        // Turn 1: stream chunked tool_calls: find_files (tests vendor ignore) + read_file
        sendChunk({ choices: [{ delta: { reasoning_content: 'Planning ' } }] })
        sendChunk({ choices: [{ delta: { reasoning_content: 'inspection.' } }] })
        sendChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_find', type: 'function', function: { name: 'find_files', arguments: '{"pat' } },
                ],
              },
            },
          ],
        })
        sendChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, function: { arguments: 'tern":"*.js"}' } },
                  { index: 1, id: 'call_read1', type: 'function', function: { name: 'read_file', arguments: '{"path":"app.js"}' } },
                ],
              },
            },
          ],
        })
        sendChunk({
          choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
        })
        res.end('data: [DONE]\n\n')
        return
      }

      if (seq === 2) {
        // Turn 2: attempt duplicate read_file (triggers anti-reread cache + 3-turns-left budget nudge!)
        sendChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_read_dup', type: 'function', function: { name: 'read_file', arguments: '{"path":"app.js"}' } },
                ],
              },
            },
          ],
        })
        sendChunk({
          choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
        })
        res.end('data: [DONE]\n\n')
        return
      }

      if (seq === 3) {
        // Turn 3: batch edit_file replacing two occurrences in one call
        sendChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_batch_edit',
                    type: 'function',
                    function: {
                      name: 'edit_file',
                      arguments: JSON.stringify({
                        path: 'app.js',
                        edits: [
                          { target: 'const A = 1', replacement: 'const A = 10' },
                          { target: 'const B = 2', replacement: 'const B = 20' },
                        ],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        })
        sendChunk({
          choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 260, completion_tokens: 35, total_tokens: 295 },
        })
        res.end('data: [DONE]\n\n')
        return
      }

      if (seq === 4) {
        // Turn 4: final answer for task 1
        sendChunk({ choices: [{ delta: { content: 'Updated A and B cleanly.' }, finish_reason: 'stop' }] })
        sendChunk({ usage: { prompt_tokens: 300, completion_tokens: 12, total_tokens: 312 } })
        res.end('data: [DONE]\n\n')
        return
      }

      // Turn 5 (resumed task via resume_task_id): check that prior messages prefix was preserved intact!
      sendChunk({ choices: [{ delta: { content: 'Resumed seamlessly from KV cache.' }, finish_reason: 'stop' }] })
      sendChunk({ usage: { prompt_tokens: 330, completion_tokens: 10, total_tokens: 340 } })
      res.end('data: [DONE]\n\n')
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((r) => sseServer.listen(0, '127.0.0.1', r))
  const sseUrl = `http://127.0.0.1:${sseServer.address().port}/v1`
  const dataDir = makeTempDir('dsh-lp-v11-data-')
  const wsDir = makeTempDir('dsh-lp-v11-ws-')
  fs.writeFileSync(path.join(wsDir, 'app.js'), 'const A = 1\nconst B = 2\n', 'utf8')
  fs.mkdirSync(path.join(wsDir, 'vendor'), { recursive: true })
  fs.writeFileSync(path.join(wsDir, 'vendor', 'big-lib.js'), '// vendor code\n', 'utf8')

  const registeredTools = new Map()
  const ctx = {
    effect: (fn) => fn(),
    tools: {
      register(def) {
        registeredTools.set(def.name, def)
        return () => registeredTools.delete(def.name)
      },
    },
    systemPrompt: { context: () => () => {} },
    inject() {},
  }

  try {
    apply(ctx, { dataDir })
    // Seed config pointing at our SSE mock
    const cfgPath = path.join(dataDir, 'config.json')
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ baseUrl: sseUrl, selectedModel: 'qwen4-sse', permissionMode: 'edit_files', maxTurns: 5 }),
      'utf8',
    )

    const dispatchTool = registeredTools.get('local_proxy_dispatch')
    const r1 = await dispatchTool.execute(
      { task: 'Update A and B in app.js', max_turns: 5, reasoning_effort: 'low' },
      { agent: { session: { id: 'sess-sse', header: { cwd: wsDir } } } },
    )
    assert.equal(r1.ok, true)
    assert.equal(r1.resumable, true)
    assert.match(r1.report, /Updated A and B cleanly/)
    assert.equal(capturedRequests[0].stream, true)
    for (const name of ['web_search','read_result'])
      assert(capturedRequests[0].tools.some(t=>t.function.name===name))
    assert.equal(capturedRequests[0].reasoning_effort, 'low')

    // Verify vendor/ was excluded from find_files
    const findToolMsg = capturedRequests[1].messages.find((m) => m.role === 'tool' && m.name === 'find_files')
    assert.ok(findToolMsg)
    assert.match(findToolMsg.content, /app\.js/)
    assert.doesNotMatch(findToolMsg.content, /vendor\/big-lib\.js/)

    // Verify duplicate read_file hit anti-reread cache AND received 3-turns-left budget reminder
    const dupReadMsg = capturedRequests[2].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_read_dup')
    assert.ok(dupReadMsg)
    assert.match(dupReadMsg.content, /缓存提示/)
    assert.match(dupReadMsg.content, /仅剩 3 轮工具额度/)

    // Verify batch edit_file updated both lines atomically
    const updatedFile = fs.readFileSync(path.join(wsDir, 'app.js'), 'utf8')
    assert.equal(updatedFile, 'const A = 10\nconst B = 20\n')

    // Verify resume_task_id preserves exact prior prefix for KV cache reuse
    const r2 = await dispatchTool.execute(
      { resume_task_id: r1.id, task: 'Confirm final state', reasoning_effort: 'medium' },
      { agent: { session: { id: 'sess-sse', header: { cwd: wsDir } } } },
    )
    assert.equal(r2.ok, true)
    assert.match(r2.report, new RegExp(`resumed=${r1.id}`))
    assert.match(r2.report, /Resumed seamlessly/)
    assert.equal(capturedRequests[4].reasoning_effort, 'medium')
    // Prefix messages before the new continuation user message match task 1's messages
    assert.equal(capturedRequests[4].messages[0].role, 'system')
    assert.equal(capturedRequests[4].messages[1].content, 'Update A and B in app.js')
    assert.equal(capturedRequests[4].messages[capturedRequests[4].messages.length - 1].content, 'Confirm final state')
  } finally {
    await new Promise((r) => sseServer.close(r))
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})
