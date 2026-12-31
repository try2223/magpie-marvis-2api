// tests/tool-pack.test.mjs —— issue #45：上游 tools ≥3 → 403 4100406；受限账号 tools 非空 → 403
// 方案：全量打包——全部工具（含原原生位）打进唯一 1 个 invoke_mcp_tool 别名（tools 总数 = 1）；
// 响应侧把别名的 tool_call 还原成原工具名 + 原参数（流式 / 非流式）。
import test from "node:test"
import assert from "node:assert/strict"

import { loaderHook } from "../src/hooks/loader.mjs"
import {
  packTools, pickNativeTool, unpackToolCall, unpackToolCallsInJson,
  createUnpackStream, PACKED_TOOL_NAME,
} from "../src/marvis/tool-pack.mjs"

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

const tool = (name, desc = name + " 工具") => ({
  type: "function",
  function: { name, description: desc, parameters: { type: "object", properties: { x: { type: "string" } }, required: ["x"] } },
})

test("pickNativeTool：按客户端顺序挑第一个核心工具；都不认识就第一个", () => {
  assert.equal(pickNativeTool([tool("Read"), tool("Bash"), tool("Edit")]), 0)
  assert.equal(pickNativeTool([tool("custom_a"), tool("Bash"), tool("Edit")]), 1)
  assert.equal(pickNativeTool([tool("foo"), tool("bar")]), 0)
})

test("packTools：全部工具 → 唯一 1 个 invoke_mcp_tool，别名描述里包含所有工具的名字和 schema", () => {
  const out = packTools([tool("Read"), tool("Bash"), tool("Edit")])
  assert.equal(out.packed, true)
  assert.equal(out.tools.length, 1)
  assert.equal(out.nativeName, "")
  assert.equal(out.tools[0].function.name, PACKED_TOOL_NAME)
  const d = out.tools[0].function.description
  assert.match(d, /### Read/)
  assert.match(d, /### Bash/)
  assert.match(d, /### Edit/)
  assert.deepEqual(out.tools[0].function.parameters.properties.tool_name.enum, ["Read", "Bash", "Edit"])
  // 1 个和 2 个工具同样全量打包（受限账号对 tools 非空一律 403，只放行唯一 invoke_mcp_tool）
  assert.equal(packTools([tool("Read")]).tools.length, 1)
  assert.equal(packTools([tool("Read")]).tools[0].function.name, PACKED_TOOL_NAME)
  assert.equal(packTools([tool("Read"), tool("Bash")]).tools.length, 1)
  assert.equal(packTools([tool("Read"), tool("Bash")]).tools[0].function.name, PACKED_TOOL_NAME)
  // 0 个工具不打包
  assert.equal(packTools([]).packed, false)
})

test("unpackToolCall：invoke_mcp_tool 的调用 → 原工具名 + 原参数", () => {
  const call = {
    id: "call_1", type: "function",
    function: { name: PACKED_TOOL_NAME, arguments: JSON.stringify({ tool_name: "Bash", arguments: { x: "ls" } }) },
  }
  const out = unpackToolCall(call)
  assert.equal(out.function.name, "Bash")
  assert.equal(out.function.arguments, JSON.stringify({ x: "ls" }))
  assert.equal(out.id, "call_1")
  // 原生 / 解析失败的原样返回
  const plain = { id: "c2", type: "function", function: { name: "Read", arguments: '{"x":"y"}' } }
  assert.equal(unpackToolCall(plain), plain)
  const bad = { id: "c3", type: "function", function: { name: PACKED_TOOL_NAME, arguments: "not-json" } }
  assert.equal(unpackToolCall(bad), bad)
})

test("unpackToolCallsInJson：非流式 message.tool_calls 还原", () => {
  const json = { choices: [{ message: { tool_calls: [
    { id: "a", type: "function", function: { name: PACKED_TOOL_NAME, arguments: '{"tool_name":"Edit","arguments":{"x":"1"}}' } },
  ] } }] }
  assert.equal(unpackToolCallsInJson(json), true)
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "Edit")
  assert.equal(json.choices[0].message.tool_calls[0].function.arguments, '{"x":"1"}')
  assert.equal(unpackToolCallsInJson({ choices: [{ message: { tool_calls: [] } }] }), false)
})

test("流式拆包：跨多片 delta.tool_calls 收齐后还原成原工具名 + 原参数，并保留 finish_reason", async () => {
  const enc = new TextEncoder(); const dec = new TextDecoder()
  const chunks = [
    'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"invoke_mcp_tool","arguments":"{\\"tool_name\\":\\"Bas"}}]},"finish_reason":null}]}\n\n',
    'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"h\\",\\"arguments\\":{\\"x\\":\\"ls\\"}}"}}]},"finish_reason":null}]}\n\n',
    'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n',
  ]
  const rs = new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(enc.encode(s)); c.close() } })
  const out = await new Response(rs.pipeThrough(createUnpackStream())).text()
  assert.match(out, /"name":"Bash"/, "别名要还原成 Bash")
  assert.match(out, /"arguments":"\{\\"x\\":\\"ls\\"\}"/, "参数要剥掉外层包装")
  assert.ok(out.includes('"finish_reason":"tool_calls"'))
  assert.ok(out.includes("data: [DONE]"))
  // 还原后的 SSE 还能逐行解析
  const dataLines = out.split("\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
  for (const l of dataLines) JSON.parse(l.slice(5).trim())
})

// ── 端到端（离线 stub 上游）────────────────────────────────────────────
function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => { calls.push({ init: init ?? {} }); return handler(calls.length, init) }
  return { calls, restore: () => { globalThis.fetch = real } }
}

function req3(stream) {
  return {
    url: "https://example.invalid/v1/chat/completions",
    init: {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer x" },
      body: JSON.stringify({
        model: "DeepSeek-V4.1flash-1017",
        messages: [{ role: "user", content: "ls" }],
        tools: [tool("Read"), tool("Bash"), tool("Edit")],
        stream: !!stream,
      }),
    },
  }
}

test("端到端：发出去只有 1 个 invoke_mcp_tool（全部工具打包），响应 200 并拆回 Bash", async () => {
  const s = stubFetch(() => new Response(JSON.stringify({
    id: "x", choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [
      { id: "call_1", type: "function", function: { name: PACKED_TOOL_NAME, arguments: '{"tool_name":"Bash","arguments":{"x":"ls"}}' } },
    ] } }],
  }), { status: 200, headers: { "content-type": "application/json" } }))
  try {
    const d = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const r = req3(false)
    const res = await d.fetch(r.url, r.init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.tools.length, 1)
    assert.equal(sent.tools[0].function.name, PACKED_TOOL_NAME)
    assert.match(sent.tools[0].function.description, /### Read/)
    assert.match(sent.tools[0].function.description, /### Bash/)
    assert.match(sent.tools[0].function.description, /### Edit/)
    const body = await res.json()
    const tc = body.choices[0].message.tool_calls[0]
    assert.equal(tc.function.name, "Bash")
    assert.equal(tc.function.arguments, '{"x":"ls"}')
  } finally { s.restore() }
})

test("端到端：2 个工具也全量打包成 1 个 invoke_mcp_tool；0 个工具原样不动", async () => {
  const s = stubFetch(() => new Response(JSON.stringify({
    id: "x", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  }), { status: 200, headers: { "content-type": "application/json" } }))
  try {
    const d = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const r = req3(false)
    const body = JSON.parse(r.init.body)
    body.tools = body.tools.slice(0, 2)
    r.init.body = JSON.stringify(body)
    await d.fetch(r.url, r.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.tools.length, 1)
    assert.equal(sent.tools[0].function.name, PACKED_TOOL_NAME)
    assert.deepEqual(sent.tools[0].function.parameters.properties.tool_name.enum, ["Read", "Bash"])

    const r0 = req3(false)
    const b0 = JSON.parse(r0.init.body)
    b0.tools = []
    r0.init.body = JSON.stringify(b0)
    await d.fetch(r0.url, r0.init)
    const sent0 = JSON.parse(s.calls[1].init.body)
    assert.equal(sent0.tools.length, 0)
  } finally { s.restore() }
})

test("repackHistory：历史 tool_calls / tool_use / tool_choice 里被打包的工具 → 改指别名", async () => {
  const { repackHistory } = await import("../src/marvis/tool-pack.mjs")
  const json = {
    tool_choice: { type: "function", function: { name: "Bash" } },
    messages: [
      { role: "assistant", tool_calls: [
        { id: "c1", type: "function", function: { name: "Bash", arguments: '{"path":"/tmp"}' } },
        { id: "c2", type: "function", function: { name: "Read", arguments: '{"path":"/x"}' } },
      ] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
      { role: "assistant", content: [
        { type: "text", text: "hi" },
        { type: "tool_use", id: "u1", name: "Edit", input: { path: "/y" } },
      ] },
    ],
  }
  assert.equal(repackHistory(json, ["Bash", "Read", "Edit"]), true)
  const tc = json.messages[0].tool_calls
  assert.equal(tc[0].function.name, PACKED_TOOL_NAME)
  assert.deepEqual(JSON.parse(tc[0].function.arguments), { tool_name: "Bash", arguments: { path: "/tmp" } })
  assert.equal(tc[1].function.name, PACKED_TOOL_NAME, "全量打包下 Read 也进别名")
  assert.deepEqual(JSON.parse(tc[1].function.arguments), { tool_name: "Read", arguments: { path: "/x" } })
  const block = json.messages[2].content[1]
  assert.equal(block.name, PACKED_TOOL_NAME)
  assert.deepEqual(block.input, { tool_name: "Edit", arguments: { path: "/y" } })
  assert.equal(json.tool_choice.function.name, PACKED_TOOL_NAME)
})

test("单个 invoke_mcp_tool 不重复打包（原样放行）", () => {
  const t = { type: "function", function: { name: PACKED_TOOL_NAME, description: "d", parameters: { type: "object", properties: {} } } }
  const out = packTools([t])
  assert.equal(out.packed, false)
  assert.equal(out.tools.length, 1)
  assert.equal(out.tools[0], t)
})
