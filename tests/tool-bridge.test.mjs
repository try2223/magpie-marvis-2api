// tests/tool-bridge.test.mjs —— 上游对部分账号「只要带 tools 就 403 4100406」（2027-01-01 起，
// 连唯一 invoke_mcp_tool 也被拒，issue #45）；403 时去掉 tools 改文本桥接重发，再把 <tool_call> 还原成 tool_calls。
import test from "node:test"
import assert from "node:assert/strict"

import {
  buildToolBridgeBody, parseBridgedToolCalls,
  jsonToSseResponse, wrapBridgedResponse,
} from "../src/marvis/tool-bridge.mjs"
import { PACKED_TOOL_NAME } from "../src/marvis/tool-pack.mjs"

// 闸门默认 10 秒内最多 5 次发起：本文件要连续 stub 多次，先把窗口放宽（必须在 import loader 前设）
process.env.MARVIS_REQ_MAX_STARTS = "100"
process.env.MARVIS_REQ_WAIT_MS = "1000"
const { loaderHook } = await import("../src/hooks/loader.mjs")

const tool = (name, desc = name + " 工具") => ({
  type: "function",
  function: { name, description: desc, parameters: { type: "object", properties: { x: { type: "string" } }, required: ["x"] } },
})

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

function stub(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return handler(calls.length)
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

function blocked() {
  return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403, headers: { "content-type": "application/json" } })
}

function jsonOk(content) {
  return new Response(JSON.stringify({
    id: "chatcmpl-b", created: 1, model: "deepseek-v4.1-flash-external",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  }), { status: 200, headers: { "content-type": "application/json" } })
}

function reqBody(extra = {}) {
  return {
    model: "marvis/DeepSeek-V4.1flash-1017",
    messages: [{ role: "system", content: "你是助手" }, { role: "user", content: "帮我看看文件" }],
    max_tokens: 64,
    stream: false,
    ...extra,
  }
}

test("buildToolBridgeBody：去掉 tools/tool_choice、强制非流式、工具说明写进最后一条 user 消息", () => {
  const body = {
    model: "deepseek-v4.1-flash-official",
    stream: true,
    stream_options: { include_usage: true },
    tools: [tool("Bash")],
    tool_choice: "auto",
    messages: [{ role: "user", content: "列出文件" }],
  }
  const out = buildToolBridgeBody(body, [tool("Read"), tool("Bash")])
  assert.ok(out)
  assert.ok(!out.messages.some((m) => m.role === "system"), "不传 officialSystem 就不加 system")
  assert.equal(out.tools, undefined)
  assert.equal(out.tool_choice, undefined)
  assert.equal(out.stream_options, undefined)
  assert.equal(out.stream, false)
  assert.equal(out.messages.length, 1)
  const text = out.messages[0].content
  assert.ok(text.startsWith("列出文件"))
  assert.match(text, /### Read/)
  assert.match(text, /### Bash/)
  assert.match(text, /<tool_call>/)
  // 原请求体不被改动
  assert.equal(body.stream, true)
  assert.equal(body.tools.length, 1)
})

test("buildToolBridgeBody：历史 tool_calls / role:tool / 打包别名 全部摊平成纯文本", () => {
  const body = {
    model: "m",
    messages: [
      { role: "user", content: "查一下" },
      { role: "assistant", content: null, tool_calls: [
        { id: "c1", type: "function", function: { name: PACKED_TOOL_NAME, arguments: JSON.stringify({ tool_name: "Bash", arguments: { x: "ls" } }) } },
      ] },
      { role: "tool", tool_call_id: "c1", content: "a.txt" },
      { role: "user", content: "再总结" },
    ],
  }
  const out = buildToolBridgeBody(body, [tool("Bash")])
  assert.ok(out)
  const roles = out.messages.map((m) => m.role)
  assert.ok(!roles.includes("tool"), "不能留 role:tool")
  assert.ok(!out.messages.some((m) => Array.isArray(m.tool_calls)), "不能留 tool_calls")
  const assistant = out.messages.find((m) => m.role === "assistant")
  assert.match(assistant.content, /<tool_call>\{"name":"Bash","arguments":\{"x":"ls"\}\}<\/tool_call>/, "打包别名要还原成原工具名")
  const toolResultMsg = out.messages.find((m) => typeof m.content === "string" && m.content.includes("【工具结果 Bash】"))
  assert.ok(toolResultMsg, "工具结果转成 user 文本")
  assert.match(toolResultMsg.content, /【工具结果 Bash】\na\.txt/)
  // 连续 user 合并：工具结果 + “再总结” + 工具说明
  const last = out.messages[out.messages.length - 1]
  assert.equal(last.role, "user")
  assert.match(last.content, /再总结[\s\S]*【工具调用协议】/)
})

test("parseBridgedToolCalls：多个块 / 代码围栏 / 非法块原样保留", () => {
  const text = [
    "我来看看。",
    '<tool_call>{"name": "Read", "arguments": {"x": "a.txt"}}</tool_call>',
    '<tool_call>```json\n{"name": "Bash", "arguments": "{\\"x\\":\\"ls\\"}"}\n```</tool_call>',
    '<tool_call>not-json</tool_call>',
  ].join("\n")
  const { calls, rest } = parseBridgedToolCalls(text)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], { name: "Read", arguments: { x: "a.txt" } })
  assert.deepEqual(calls[1], { name: "Bash", arguments: { x: "ls" } })
  assert.match(rest, /我来看看/)
  assert.match(rest, /<tool_call>not-json<\/tool_call>/, "解析失败的块不要吃掉")
})

test("wrapBridgedResponse：正文里的 <tool_call> → 标准 tool_calls（非流式）", async () => {
  const upstream = jsonOk('好的\n<tool_call>{"name":"Bash","arguments":{"x":"ls"}}</tool_call>')
  const res = await wrapBridgedResponse(upstream, false, "m")
  const json = await res.json()
  const msg = json.choices[0].message
  assert.equal(json.choices[0].finish_reason, "tool_calls")
  assert.equal(msg.content, "好的")
  assert.equal(msg.tool_calls.length, 1)
  assert.equal(msg.tool_calls[0].type, "function")
  assert.equal(msg.tool_calls[0].function.name, "Bash")
  assert.equal(msg.tool_calls[0].function.arguments, '{"x":"ls"}')
  assert.match(msg.tool_calls[0].id, /^call_/)
})

test("wrapBridgedResponse：客户端要流式时合成 SSE（含 tool_calls 与 [DONE]）", async () => {
  const upstream = jsonOk('<tool_call>{"name":"Edit","arguments":{"x":"1"}}</tool_call>')
  const res = await wrapBridgedResponse(upstream, true, "m")
  assert.match(res.headers.get("content-type"), /event-stream/)
  const text = await res.text()
  assert.match(text, /data: \[DONE\]\n\n$/)
  const chunks = text.split("\n\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(6)))
  const toolChunk = chunks.find((c) => c.choices[0].delta.tool_calls)
  assert.ok(toolChunk, "要有 tool_calls 分片")
  assert.equal(toolChunk.choices[0].delta.tool_calls[0].function.name, "Edit")
  assert.equal(chunks[chunks.length - 1].choices[0].finish_reason, "tool_calls")
})

test("jsonToSseResponse：无工具调用时按普通文本流输出", async () => {
  const res = jsonToSseResponse({ id: "x", created: 1, model: "m", choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }, "m")
  const text = await res.text()
  assert.match(text, /"content":"hi"/)
  assert.match(text, /"finish_reason":"stop"/)
  assert.match(text, /data: \[DONE\]/)
})

test("loader：带工具的请求 403 → 自动文本桥接重试，并把 <tool_call> 还原成 tool_calls", async () => {
  const s = stub((n) => (n === 1 ? blocked() : jsonOk('<tool_call>{"name":"Read","arguments":{"x":"a.txt"}}</tool_call>')))
  try {
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const res = await describe.fetch("https://example.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody({ tools: [tool("Read"), tool("Bash")] })),
    })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2, `第一发 403 后应桥接重试一次，实际 ${s.calls.length}`)
    const first = JSON.parse(s.calls[0].init.body)
    assert.equal(first.tools.length, 1, "第一发仍走 0.5.15 打包")
    assert.equal(first.tools[0].function.name, PACKED_TOOL_NAME)
    const second = JSON.parse(s.calls[1].init.body)
    assert.equal(second.tools, undefined, "桥接请求不能带 tools")
    assert.equal(second.stream, false, "桥接请求强制非流式")
    assert.equal(second.messages[0].role, "system", "桥接请求带官方 system 模板")
    assert.ok(String(second.messages[0].content).startsWith("# 角色定位\n\n你是功能强大的 AI 助手，名字叫 Marvis（马维斯）"), "system 以官方模板逐字开头")
    assert.ok(second.messages.some((m) => m.role === "user" && /### Read/.test(m.content)), "工具定义在 user 消息里")
    const text = second.messages[second.messages.length - 1].content
    assert.match(text, /### Read/)
    assert.match(text, /### Bash/)
    const json = await res.json()
    const msg = json.choices[0].message
    assert.equal(json.choices[0].finish_reason, "tool_calls")
    assert.equal(msg.tool_calls[0].function.name, "Read")
    assert.equal(msg.tool_calls[0].function.arguments, '{"x":"a.txt"}')
  } finally { s.restore() }
})

test("loader：客户端流式 + 403 → 桥接后合成 SSE（tool_calls 分片）", async () => {
  const s = stub((n) => (n === 1 ? blocked() : jsonOk('<tool_call>{"name":"Bash","arguments":{"x":"ls"}}</tool_call>')))
  try {
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const res = await describe.fetch("https://example.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody({ stream: true, tools: [tool("Bash")] })),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /event-stream/)
    const text = await res.text()
    assert.match(text, /"name":"Bash"/)
    assert.match(text, /"finish_reason":"tool_calls"/)
    assert.match(text, /data: \[DONE\]/)
  } finally { s.restore() }
})

test("loader：tools_bridge 关掉 → 带工具 403 不再重试", async () => {
  const s = stub(() => blocked())
  try {
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "tools_bridge" || k === "official_system_fallback" ? false : undefined) } })(async () => AUTH)
    const res = await describe.fetch("https://example.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody({ tools: [tool("Read")] })),
    })
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, "关掉桥接后只打一发")
    const j = await res.json()
    assert.match(j.error.message, /兜底：none/)
  } finally { s.restore() }
})

test("loader：不带工具的 403 仍走官方 system 兜底（行为不变）", async () => {
  const s = stub((n) => (n === 1 ? blocked() : jsonOk("ok")))
  try {
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const res = await describe.fetch("https://example.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody()),
    })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2)
    const second = JSON.parse(s.calls[1].init.body)
    assert.ok(second.messages.some((m) => m.role === "system"), "第二发应带官方 system 模板")
  } finally { s.restore() }
})
