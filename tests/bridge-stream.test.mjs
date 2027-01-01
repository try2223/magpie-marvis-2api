// tests/bridge-stream.test.mjs —— 流式文本桥接（严格校验版，issue #56）
import test from "node:test"
import assert from "node:assert/strict"

import { createBridgeStreamRewriter, wrapBridgedStreamResponse } from "../src/marvis/bridge-stream.mjs"

const tools = [
  { type: "function", function: { name: "Bash", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
  { type: "function", function: { name: "Read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
]

const collect = (events) => {
  const texts = events.filter((e) => e.text).map((e) => e.text).join("")
  const calls = events.filter((e) => e.calls).flatMap((e) => e.calls)
  const echo = events.some((e) => e.echo)
  const rejected = (events.find((e) => e.rejected) || {}).rejected || null
  return { texts, calls, echo, rejected }
}

test("严格：完整 exec 围栏在 finish 时才交付调用", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const t = '```exec\n{"name":"Bash","arguments":{"command":"ls"}}\n```'
  const mid = collect(rw.pushText(t))
  assert.equal(mid.calls.length, 0, "流中不提前放调用")
  const fin = collect(rw.finish())
  assert.equal(fin.calls.length, 1)
  assert.equal(fin.calls[0].name, "Bash")
  assert.deepEqual(fin.calls[0].arguments, { command: "ls" })
})

test("任意切点结果不变：逐字符到达 == 一次到达", () => {
  const text = ' ```exec\n{"name":"Bash","arguments":{"command":"ls -la"}}\n```'
  const once = createBridgeStreamRewriter({ tools })
  const whole = collect([...once.pushText(text), ...once.finish()])

  const rw = createBridgeStreamRewriter({ tools })
  let events = []
  for (const ch of text) events = events.concat(rw.pushText(ch))
  const c = collect(events.concat(rw.finish()))
  assert.deepEqual(c.calls, whole.calls)
  assert.equal(whole.calls.length, 1)
})

test("一次回答两个调用（两个完整围栏）", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const t = '```exec\n{"name":"Bash","arguments":{"command":"ls"}}\n```\n```exec\n{"name":"Read","arguments":{"path":"a.txt"}}\n```'
  const all = collect([...rw.pushText(t), ...rw.finish()])
  assert.equal(all.calls.length, 2)
  assert.equal(all.calls[1].name, "Read")
})

test("坏 JSON 的围栏 → rejected invalid_json（不产出调用，也不当正常文本）", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const t = '```exec\n{not json}\n```'
  const all = collect([...rw.pushText(t), ...rw.finish()])
  assert.equal(all.calls.length, 0)
  assert.equal(all.rejected, "invalid_json")
})

test("半截围栏（流里没闭合）→ rejected", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const all = collect([...rw.pushText('正文\n```exec\n{"name":"Bash"'), ...rw.finish()])
  assert.equal(all.calls.length, 0)
  assert.ok(all.rejected)
})

test("<tool_call> 标签不再被当调用（fail-closed）", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const t = '<tool_call>{"name":"Bash","arguments":{"command":"pwd"}}</tool_call>'
  const all = collect([...rw.pushText(t), ...rw.finish()])
  assert.equal(all.calls.length, 0)
  assert.match(all.texts, /tool_call/)
})

test("协议复述 → echo 事件（调用方会丢弃正文）", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const all = collect([...rw.pushText("【本地执行器协议】\n本会话没有原生函数调用接口。\n可用动作（名称"), ...rw.finish()])
  assert.equal(all.calls.length, 0)
  assert.equal(all.echo, true)
})

test("wrapBridgedStreamResponse：reasoning 实时、调用在流尾统一交付", async () => {
  const chunks = [
    { id: "x", created: 1, model: "m", choices: [{ index: 0, delta: { reasoning_content: "想想" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: '```exec\n{"name":"Bash","arguments":{"command":"ls"}}\n```' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ]
  const enc = new TextEncoder()
  const body = new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(ch)}\n\n`))
      c.enqueue(enc.encode("data: [DONE]\n\n"))
      c.close()
    },
  })
  const upstream = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = wrapBridgedStreamResponse(upstream, "fallback-model", tools)
  assert.match(res.headers.get("content-type"), /event-stream/)
  const text = await res.text()
  assert.match(text, /"reasoning_content":"想想"/)
  assert.match(text, /"name":"Bash"/)
  assert.match(text, /"finish_reason":"tool_calls"/)
  assert.match(text, /data: \[DONE\]\n\n$/)
})

test("流不完整（没有 finish_reason / [DONE]）→ 不交付 tool_calls，输出错误事件", async () => {
  const enc = new TextEncoder()
  const body = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '```exec\n{"name":"Bash","arguments":{"command":"ls"}}\n```' }, finish_reason: null }] })}\n\n`))
      c.close() // 直接断了，没有 finish_reason 也没有 [DONE]
    },
  })
  const upstream = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const text = await wrapBridgedStreamResponse(upstream, "m", tools).text()
  assert.ok(!/"tool_calls"/.test(text), "断流不能交付 tool_calls")
  assert.match(text, /bridge_incomplete_stream/)
  assert.match(text, /data: \[DONE\]/)
})

test("[DONE] 没有结尾换行也算完整（上游常见形态）", async () => {
  const enc = new TextEncoder()
  const body = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '```exec\n{"name":"Bash","arguments":{"command":"ls"}}\n```' }, finish_reason: null }] })}\n\n`))
      c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`))
      c.enqueue(enc.encode("data: [DONE]")) // 没有 \n
      c.close()
    },
  })
  const upstream = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const text = await wrapBridgedStreamResponse(upstream, "m", tools).text()
  assert.match(text, /"tool_calls"/)
  assert.match(text, /"name":"Bash"/)
})

// ---- issue #56 复查：SSE 帧严格性 ----
const sseOf = (frames, { done = true } = {}) => {
  const enc = new TextEncoder()
  const body = new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(`data: ${typeof f === "string" ? f : JSON.stringify(f)}\n\n`))
      if (done) c.enqueue(enc.encode("data: [DONE]\n\n"))
      c.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}
const okFrame = { choices: [{ index: 0, delta: { content: '```exec\n{"name":"Bash","arguments":{"command":"ls"}}\n```' }, finish_reason: null }] }
const stopFrame = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }

test("损坏的 SSE 中间帧 → 整批拒绝，不进 tool_calls", async () => {
  const text = await wrapBridgedStreamResponse(sseOf([okFrame, "{broken json", stopFrame]), "m", tools).text()
  assert.ok(!/"tool_calls"/.test(text))
  assert.match(text, /malformed_sse_frame/)
})

test("finish_reason=length → 不交付 tool_calls", async () => {
  const lenFrame = { choices: [{ index: 0, delta: {}, finish_reason: "length" }] }
  const text = await wrapBridgedStreamResponse(sseOf([okFrame, lenFrame]), "m", tools).text()
  assert.ok(!/"tool_calls"/.test(text))
  assert.match(text, /unexpected_finish_reason/)
})

test("上游流里冒出原生 tool_calls delta → 拒绝", async () => {
  const bad = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "x", type: "function", function: { name: "Bash", arguments: "{}" } }] }, finish_reason: null }] }
  const text = await wrapBridgedStreamResponse(sseOf([okFrame, bad, stopFrame]), "m", tools).text()
  assert.ok(!/"tool_calls"/.test(text))
  assert.match(text, /unexpected_native_tool_calls/)
})

test("DONE 之后还有数据 → 拒绝", async () => {
  const enc = new TextEncoder()
  const body = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify(okFrame)}\n\n`))
      c.enqueue(enc.encode(`data: ${JSON.stringify(stopFrame)}\n\n`))
      c.enqueue(enc.encode("data: [DONE]\n\n"))
      c.enqueue(enc.encode(`data: ${JSON.stringify(stopFrame)}\n\n`))
      c.close()
    },
  })
  const text = await wrapBridgedStreamResponse(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }), "m", tools).text()
  assert.ok(!/"tool_calls"/.test(text))
  assert.match(text, /data_after_done/)
})

test("普通文本回复（无围栏）+ stop + DONE → 正常透传内容，无错误", async () => {
  const t = { choices: [{ index: 0, delta: { content: "你好，这是普通回答。" }, finish_reason: null }] }
  const text = await wrapBridgedStreamResponse(sseOf([t, stopFrame]), "m", tools).text()
  assert.match(text, /你好，这是普通回答/)
  assert.ok(!/"error"/.test(text))
})
