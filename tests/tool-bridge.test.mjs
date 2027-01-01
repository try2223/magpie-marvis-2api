// tests/tool-bridge.test.mjs —— 上游对部分账号「只要带 tools 就 403 4100406」（2027-01-01 起，
// 连唯一 invoke_mcp_tool 也被拒，issue #45）；403 时去掉 tools 改文本桥接重发，再把 <tool_call> 还原成 tool_calls。
import test from "node:test"
import assert from "node:assert/strict"

import {
  buildToolBridgeBody, parseBridgedToolCalls,
  jsonToSseResponse, wrapBridgedResponse, applyBridgeCalls,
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

test("buildToolBridgeBody：去掉 tools/tool_choice、保留 stream（流式桥接）、工具说明写进最后一条 user 消息", () => {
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
  assert.equal(out.tools, undefined)
  assert.equal(out.tool_choice, undefined)
  assert.equal(out.stream_options, undefined)
  assert.equal(out.stream, true, "客户端要流式 → 桥接请求保留 stream:true（bridge-stream 逐帧改写）")
  // 协议写进 system 固定前缀（不是最后一条 user）：缓存友好
  assert.equal(out.messages[0].role, "system", "没有 system 就补一条 system 放协议")
  assert.match(out.messages[0].content, /【本地执行器协议】/)
  assert.match(out.messages[0].content, /### Read/)
  assert.match(out.messages[0].content, /### Bash/)
  assert.equal(out.messages[1].role, "user")
  assert.equal(out.messages[1].content, "列出文件")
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
  // 协议在 system 固定前缀；最后一条 user 不再被塞协议
  assert.equal(out.messages[0].role, "system")
  assert.match(out.messages[0].content, /【本地执行器协议】/)
  const last = out.messages[out.messages.length - 1]
  assert.equal(last.role, "user")
  assert.match(last.content, /再总结/)
  assert.doesNotMatch(last.content, /【本地执行器协议】/, "协议不该再追加到最后一条 user")
})

test("严格解析：整条正文只有一个 exec 围栏 → 1 个调用", () => {
  const tools = [tool("Read"), tool("Bash")]
  const text = '```exec\n{"name":"Read","arguments":{"x":"a.txt"}}\n```'
  const { calls, rest } = parseBridgedToolCalls(text, tools)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Read", arguments: { x: "a.txt" } })
  assert.equal(rest, "")
})

test("严格解析：正文混着围栏（前面还有文字）→ 不产出调用", () => {
  const tools = [tool("Read")]
  const text = '我来看看。\n```exec\n{"name":"Read","arguments":{"x":"a.txt"}}\n```'
  const { calls, rest } = parseBridgedToolCalls(text, tools)
  assert.equal(calls.length, 0)
  assert.match(rest, /我来看看/)
})

test("严格解析：两个 exec 围栏 → 两个调用", () => {
  const tools = [tool("Read"), tool("Bash")]
  const text = '```exec\n{"name":"Read","arguments":{"x":"a.txt"}}\n```\n```exec\n{"name":"Bash","arguments":{"x":"ls"}}\n```'
  const { calls } = parseBridgedToolCalls(text, tools)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].name, "Read")
  assert.equal(calls[1].name, "Bash")
})

test("wrapBridgedResponse：exec 围栏 → 标准 tool_calls（非流式）", async () => {
  const tools = [tool("Bash")]
  const upstream = jsonOk('```exec\n{"name":"Bash","arguments":{"x":"ls"}}\n```')
  const res = await wrapBridgedResponse(upstream, false, "m", tools)
  const json = await res.json()
  const msg = json.choices[0].message
  assert.equal(json.choices[0].finish_reason, "tool_calls")
  assert.equal(msg.content, null)
  assert.equal(msg.tool_calls.length, 1)
  assert.equal(msg.tool_calls[0].type, "function")
  assert.equal(msg.tool_calls[0].function.name, "Bash")
  assert.equal(msg.tool_calls[0].function.arguments, '{"x":"ls"}')
  assert.match(msg.tool_calls[0].id, /^call_/)
})

test("wrapBridgedResponse：混合正文（含围栏）→ 422 tool_bridge_invalid（不再伪装成正常文本）", async () => {
  const tools = [tool("Bash")]
  const upstream = jsonOk('好的\n```exec\n{"name":"Bash","arguments":{"x":"ls"}}\n```')
  const res = await wrapBridgedResponse(upstream, false, "m", tools)
  assert.equal(res.status, 422)
  const json = await res.json()
  assert.equal(json.error.code, "tool_bridge_invalid")
  assert.match(json.error.message, /mixed_content_with_call/)
})

test("wrapBridgedResponse：开 allow_preamble 后，说明文字 + 围栏 → 正常产出调用", async () => {
  const tools = [tool("Bash")]
  const upstream = jsonOk('好的，我先看一下。\n```exec\n{"name":"Bash","arguments":{"x":"ls"}}\n```')
  const res = await wrapBridgedResponse(upstream, false, "m", tools, { allow_preamble: true })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].finish_reason, "tool_calls")
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "Bash")
  assert.match(json.choices[0].message.content, /先看一下/)
})

test("wrapBridgedResponse：上游原样返回原生 tool_calls（不该出现）→ 422", async () => {
  const tools = [tool("Bash")]
  const upstream = new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "fake", type: "function", function: { name: "unlisted_lookup", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
  }), { status: 200, headers: { "content-type": "application/json" } })
  const res = await wrapBridgedResponse(upstream, false, "m", tools, { tool_choice: "none" })
  assert.equal(res.status, 422)
  const json = await res.json()
  assert.match(json.error.message, /unexpected_native_tool_calls/)
})

test("wrapBridgedResponse：客户端要流式时合成 SSE（含 tool_calls 与 [DONE]）", async () => {
  const upstream = jsonOk('```exec\n{"name":"Edit","arguments":{"x":"1"}}\n```')
  const res = await wrapBridgedResponse(upstream, true, "m", [tool("Edit")])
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

test("loader：带工具的请求默认发送前就折成文本（tools 不出现），<tool_call> 还原成 tool_calls", async () => {
  const s = stub(() => jsonOk('```exec\n{"name":"Read","arguments":{"x":"a.txt"}}\n```'))
  try {
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const res = await describe.fetch("https://example.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody({ tools: [tool("Read"), tool("Bash")] })),
    })
    assert.equal(res.status, 200)
    // 可能包含一次 30 分钟探针（1 token），真正的主请求应当只有一发且已折成文本
    const mainCalls = s.calls.map((c) => JSON.parse(c.init.body)).filter((b) => b.max_tokens !== 1)
    assert.equal(mainCalls.length, 1, "一级兜底在发送前完成，主请求只打一发")
    const first = mainCalls[0]
    assert.equal(first.tools, undefined, "桥接请求不能带 tools")
    assert.equal(first.stream, false, "桥接请求强制非流式")
    assert.equal(first.messages[0].role, "system", "一级保留客户端原 system")
    assert.ok(first.messages[0].content.startsWith("你是助手"), "原 system 内容在最前")
    assert.match(first.messages[0].content, /【本地执行器协议】/, "协议进 system 固定前缀")
    assert.ok(!first.messages.some((m) => m.role === "user" && /### Read/.test(m.content)), "工具定义不再进 user")
    const json = await res.json()
    const msg = json.choices[0].message
    assert.equal(json.choices[0].finish_reason, "tool_calls")
    assert.equal(msg.tool_calls[0].function.name, "Read")
    assert.equal(msg.tool_calls[0].function.arguments, '{"x":"a.txt"}')
  } finally { s.restore() }
})

test("loader：客户端要流式 + 带工具 → 发送前桥接，响应合成 SSE（tool_calls 分片）", async () => {
  const s = stub(() => jsonOk('```exec\n{"name":"Bash","arguments":{"x":"ls"}}\n```'))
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
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "tools_bridge" || k === "official_system_fallback" || k === "system_to_user" ? false : undefined) } })(async () => AUTH)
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


test("三级兜底：发送前 keep 被拒 → 二级官方模板 → 三级折成 user", async () => {
  // 第 1 发 keep 桥接 403，第 2 发 official 403，第 3 发 user 200
  const s = stub((n) => (n <= 2 ? blocked() : jsonOk('```exec\n{"name":"Read","arguments":{"x":"a.txt"}}\n```')))
  try {
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const res = await describe.fetch("https://example.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody({ tools: [tool("Read"), tool("Bash")] })),
    })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 3, `应走三级，实际 ${s.calls.length}`)
    const b1 = JSON.parse(s.calls[0].init.body)
    assert.equal(b1.messages[0].role, "system", "一级：system 原样")
    assert.ok(b1.messages[0].content.startsWith("你是助手"))
    const b2 = JSON.parse(s.calls[1].init.body)
    assert.equal(b2.messages[0].role, "system")
    assert.ok(String(b2.messages[0].content).startsWith("# 角色定位"), "二级：换成官方模板")
    const b3 = JSON.parse(s.calls[2].init.body)
    assert.ok(!b3.messages.some((m) => m.role === "system" || m.role === "developer"), "三级：不能再有 system")
    assert.ok(b3.messages.some((m) => m.role === "user" && /你是助手/.test(m.content)), "三级：原 system 内容折进 user")
    const json = await res.json()
    assert.equal(json.choices[0].message.tool_calls[0].function.name, "Read")
  } finally { s.restore() }
})

test("tools_bridge 关掉后 403 不再桥接，直接报 content_filtered", async () => {
  const s = stub(() => blocked())
  try {
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "tools_bridge" || k === "official_system_fallback" || k === "system_to_user" ? false : undefined) } })(async () => AUTH)
    const res = await describe.fetch("https://example.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody({ tools: [tool("Read")] })),
    })
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, "开关关掉只打一次")
  } finally { s.restore() }
})


test("fail-closed：<toolcall> 少下划线 / DSML 残留 → 不出调用", () => {
  const tools = [tool("shell_execute")]
  const text = '<toolcall>{"name":"shell_execute","arguments":{"x":"ls /tmp"}}</ | | DSML | | parameter>\n</ | | DSML | | invoke>'
  const r = parseBridgedToolCalls(text, tools)
  assert.equal(r.calls.length, 0)
})

test("fail-closed：裸 JSON（无围栏）→ 不出调用", () => {
  const tools = [tool("Read")]
  const r = parseBridgedToolCalls('{"name":"Read","arguments":{"x":"/tmp/a"}}', tools)
  assert.equal(r.calls.length, 0)
})

test("fail-closed：拍平 {tooltitle, command} 猜测 → 不出调用", () => {
  const tools = [tool("shell_execute")]
  const text = '进度 10%\n<toolcall>{"tooltitle":"查","command":"ls /tmp"}</toolcall>'
  const r = parseBridgedToolCalls(text, tools)
  assert.equal(r.calls.length, 0)
})

test("fail-closed：裸 parameter 块 → 不出调用", () => {
  const tools = [tool("shell_execute")]
  const text = '进度 20%\n<parameter name="tooltitle">检索</tooltitle><parameter name="command">ls /tmp</parameter>'
  const r = parseBridgedToolCalls(text, tools)
  assert.equal(r.calls.length, 0)
})

test("fail-closed：<call N: 标题> 伪格式 → 不出调用", () => {
  const tools = [tool("shell_execute")]
  const text = '<call 2: 查封禁关键词>\nssh root@x "journalctl"'
  const r = parseBridgedToolCalls(text, tools)
  assert.equal(r.calls.length, 0)
})

test("fail-closed：缺必填参数 → 不出调用（参数 schema 校验）", () => {
  const tools = [tool("shell_execute")]  // required: ["x"]
  const r = parseBridgedToolCalls('```exec\n{"name":"shell_execute","arguments":{}}\n```', tools)
  assert.equal(r.calls.length, 0)
})

test("fail-closed：未知工具名 → 不出调用", () => {
  const tools = [tool("shell_execute")]
  const r = parseBridgedToolCalls('```exec\n{"name":"other_tool","arguments":{"x":"1"}}\n```', tools)
  assert.equal(r.calls.length, 0)
})

test("fail-closed：两个参数结构相同的工具，缺名不出调用（不猜）", () => {
  const tools = [tool("lookup_a"), tool("lookup_b")]
  const r = parseBridgedToolCalls('```exec\n{"q":"x","limit":3}\n```', tools)
  assert.equal(r.calls.length, 0)
  const r2 = parseBridgedToolCalls('```exec\n{"q":"x","limit":3}\n```', [tool("lookup_b"), tool("lookup_a")])
  assert.equal(r2.calls.length, 0)
})

test("协议复述 → 不出调用，正文替换为提示", () => {
  const tools = [tool("shell_execute")]
  const echo = [
    "【本地执行器协议】",
    "本会话没有原生函数调用接口。需要执行动作时，在回复里插入一个代码块。",
    "可用动作（名称 / 说明 / 参数 JSON Schema）：",
    "### shell_execute",
    'parameters: {"type":"object"}',
    "```exec",
    '{"name":"shell_execute","arguments":{"command":"ls"}}',
    "```",
  ].join("\n")
  const json = { choices: [{ message: { role: "assistant", content: echo }, finish_reason: "stop" }] }
  const r = applyBridgeCalls(json, tools)
  assert.equal(r.count, 0, "协议复述不产出调用")
  assert.match(json.choices[0].message.content, /已丢弃/)
})

test("applyBridgeCalls：DSML / 未知工具 → 不出调用，正文保留", () => {
  const tools = [tool("shell_execute")]
  const leaked = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="minis_sessions_cli">\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
  const json = { choices: [{ message: { role: "assistant", content: leaked }, finish_reason: "stop" }] }
  const r = applyBridgeCalls(json, tools)
  assert.equal(r.count, 0)
})

test("loader：客户端流式 + 带工具 → 上游 stream:true，回 SSE → 增量改写 tool_calls", async () => {
  const enc = new TextEncoder()
  const sseOk = () => new Response(new ReadableStream({
    start(c) {
      const frames = [
        { id: "c1", created: 1, model: "deepseek-v4.1-flash-official", choices: [{ index: 0, delta: { reasoning_content: "想想" }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: '```exec\n{"name":"Bash","arguments":{"x":"ls"}}\n```' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ]
      for (const f of frames) c.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`))
      c.enqueue(enc.encode("data: [DONE]\n\n"))
      c.close()
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const s = stub(() => sseOk())
  try {
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const res = await describe.fetch("https://example.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody({ stream: true, tools: [tool("Bash")] })),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /event-stream/)
    const body = JSON.parse(s.calls.map((c) => c.init.body).filter((b) => JSON.parse(b).max_tokens !== 1)[0])
    assert.equal(body.stream, true, "上游请求保留 stream:true（流式桥接）")
    const text = await res.text()
    assert.match(text, /"reasoning_content":"想想"/)
    assert.match(text, /"name":"Bash"/)
    assert.match(text, /"finish_reason":"tool_calls"/)
    assert.match(text, /data: \[DONE\]/)
  } finally { s.restore() }
})
