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

test("parseBridgedToolCalls：多个块 / 代码围栏 / 非法块原样保留", () => {
  const text = [
    "我来看看。",
    '<tool_call>{"name": "Read", "arguments": {"x": "a.txt"}}</tool_call>',
    '<tool_call>{"name": "Bash", "arguments": {"x": "ls"}}</tool_call>',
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

test("loader：带工具的请求默认发送前就折成文本（tools 不出现），<tool_call> 还原成 tool_calls", async () => {
  const s = stub(() => jsonOk('<tool_call>{"name":"Read","arguments":{"x":"a.txt"}}</tool_call>'))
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
  const s = stub(() => jsonOk('<tool_call>{"name":"Bash","arguments":{"x":"ls"}}</tool_call>'))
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
  const s = stub((n) => (n <= 2 ? blocked() : jsonOk('<tool_call>{"name":"Read","arguments":{"x":"a.txt"}}</tool_call>')))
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


test("模型跑偏：<toolcall> 少下划线 + 夹 DSML 结束符也能解析", () => {
  const text = '<toolcall>{"name":"shell_execute","arguments":{"command":"ls /tmp"}}</ | | DSML | | parameter>\n</ | | DSML | | invoke>'
  const r = parseBridgedToolCalls(text)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "shell_execute")
  assert.equal(r.calls[0].arguments.command, "ls /tmp")
})

test("模型跑偏：只有 JSON、没有标签也能识别成工具调用", () => {
  const r = parseBridgedToolCalls('{"name":"Read","arguments":{"path":"/tmp/a"}}')
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "Read")
})


test("模型把调用拍平（{tooltitle, command}）→ 按参数名反推工具名", () => {
  const tools = [{ type: "function", function: { name: "shell_execute", description: "", parameters: { type: "object", properties: { command: {}, tool_title: {} } } } }]
  const text = '进度 10%\n<toolcall>{"tooltitle":"查","command":"ls /tmp"}</toolcall>\n<｜｜DSML｜｜ invoke name="shellexecute">'
  const r = parseBridgedToolCalls(text, tools)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "shell_execute")
  assert.deepEqual(r.calls[0].arguments, { command: "ls /tmp" })
  assert.equal(r.rest, "进度 10%")
})


test("模型输出裸 parameter 块（无 invoke 外壳、闭合标签错）也能解析", () => {
  const tools = [{ type: "function", function: { name: "shell_execute", description: "", parameters: { type: "object", properties: { command: {}, tool_title: {}, timeout: {} } } } }]
  const text = '进度 20% — 已查到当前进程。\n<parameter name="tooltitle">检索</tooltitle><parameter name="command">ls /tmp</parameter><parameter name="timeout">300</parameter>'
  const r = parseBridgedToolCalls(text, tools)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "shell_execute")
  assert.equal(r.calls[0].arguments.command, "ls /tmp")
  assert.equal(r.rest, "进度 20% — 已查到当前进程。")
})


test("<call N: 标题> + 裸命令 → 还原成 shell_execute（标题当 tool_title）", () => {
  const tools = [{ type: "function", function: { name: "shell_execute", description: "", parameters: { type: "object", properties: { command: {}, tool_title: {} } } } }]
  const text = '<call 2: 查封禁关键词>\nssh root@x "journalctl | grep 封禁"\n<call 3: 查文件>\nls -la /opt'
  const r = parseBridgedToolCalls(text, tools)
  assert.equal(r.calls.length, 2)
  assert.equal(r.calls[0].name, "shell_execute")
  assert.equal(r.calls[0].arguments.tool_title, "查封禁关键词")
  assert.match(r.calls[0].arguments.command, /journalctl/)
  assert.match(r.calls[1].arguments.command, /ls -la/)
})

test("参数为空的调用不发出去（避免客户端判 invalid tool call）", () => {
  const tools = [{ type: "function", function: { name: "shell_execute", description: "", parameters: { type: "object", properties: { command: {} } } } }]
  const r = parseBridgedToolCalls('```exec\n{"name":"shell_execute","arguments":{}}\n```', tools)
  assert.equal(r.calls.length, 0)
})


test("模型复述协议文本 → 整条丢弃，不产出 tool_calls 且不泄露正文 (#56)", () => {
  const tools = [{ type: "function", function: { name: "shell_execute", description: "", parameters: { type: "object", properties: { command: {} } } } }]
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
  const parsed = parseBridgedToolCalls(echo, tools)
  assert.equal(parsed.calls.length, 0, "协议复述不应产出任何 tool_call")

  const json = { choices: [{ message: { role: "assistant", content: echo }, finish_reason: "stop" }] }
  const n = applyBridgeCalls(json, tools)
  assert.equal(n, 0, "检出协议复述时整条丢弃、不产出 tool_calls")
  assert.equal(json.choices[0].message.tool_calls, undefined)
  assert.ok(!String(json.choices[0].message.content || "").includes("【本地执行器协议】"), "复述的协议文本不能留在正文")
})

test("缺工具名且多工具参数结构相同（lookup_a / lookup_b）→ 唯一最高分才认，同分不出调用且与顺序无关 (#56)", () => {
  const lookupA = { type: "function", function: { name: "lookup_a", parameters: { type: "object", properties: { query: { type: "string" } } } } }
  const lookupB = { type: "function", function: { name: "lookup_b", parameters: { type: "object", properties: { query: { type: "string" } } } } }
  const payload = '```exec\n{"query":"hello"}\n```'

  const r1 = parseBridgedToolCalls(payload, [lookupA, lookupB])
  const r2 = parseBridgedToolCalls(payload, [lookupB, lookupA])
  assert.equal(r1.calls.length, 0, "同分歧义时不应产出 tool_call")
  assert.equal(r2.calls.length, 0, "交换工具顺序后结果必须一致")
})

test("DSML invoke 名字不在工具表 → 保留原名，绝不按参数猜成别的工具", () => {
  const tools = [
    { type: "function", function: { name: "shell_execute", parameters: { type: "object", properties: { command: {}, tool_title: {} } } } },
    { type: "function", function: { name: "browser_use", parameters: { type: "object", properties: { action: {}, tool_title: {} } } } },
  ]
  const leaked = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="minis_sessions_cli">\n<｜｜DSML｜｜ parameter name="action" string="true">messages</｜｜DSML｜｜ parameter>\n<｜｜DSML｜｜ parameter name="limit" string="false">14</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
  const r = parseBridgedToolCalls(leaked, tools)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "minis_sessions_cli", "不许被猜成 browser_use")
  assert.equal(r.calls[0].arguments.action, "messages")
  assert.ok(!r.rest.includes("<"), `rest 不能残留标签碎片: ${JSON.stringify(r.rest)}`)
})

test("applyBridgeCalls：整段 DSML → tool_calls，content 为 null（不泄露）", () => {
  const tools = [{ type: "function", function: { name: "shell_execute", parameters: { type: "object", properties: { command: {} } } } }]
  const leaked = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="minis_sessions_cli">\n<｜｜DSML｜｜ parameter name="action" string="true">messages</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
  const json = { choices: [{ message: { role: "assistant", content: leaked }, finish_reason: "stop" }] }
  const n = applyBridgeCalls(json, tools)
  assert.equal(n, 1)
  assert.equal(json.choices[0].message.content, null)
  assert.equal(json.choices[0].finish_reason, "tool_calls")
})

test("loader：客户端流式 + 带工具 → 上游 stream:true，回 SSE → 增量改写 tool_calls", async () => {
  const enc = new TextEncoder()
  const sseOk = () => new Response(new ReadableStream({
    start(c) {
      const frames = [
        { id: "c1", created: 1, model: "deepseek-v4.1-flash-official", choices: [{ index: 0, delta: { content: "看看\n" }, finish_reason: null }] },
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
    assert.match(text, /看看/)
    assert.match(text, /"name":"Bash"/)
    assert.match(text, /"finish_reason":"tool_calls"/)
    assert.match(text, /data: \[DONE\]/)
  } finally { s.restore() }
})
