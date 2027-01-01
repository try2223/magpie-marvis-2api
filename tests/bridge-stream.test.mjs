// tests/bridge-stream.test.mjs —— 流式文本桥接（#45 建议 + 我们的协议/兜底）
import test from "node:test"
import assert from "node:assert/strict"

import { createBridgeStreamRewriter, wrapBridgedStreamResponse } from "../src/marvis/bridge-stream.mjs"

const tools = [
  { type: "function", function: { name: "Bash", parameters: { type: "object", properties: { command: {} } } } },
  { type: "function", function: { name: "Read", parameters: { type: "object", properties: { path: {} } } } },
]

const collect = (events) => {
  const texts = events.filter((e) => e.text).map((e) => e.text).join("")
  const calls = events.filter((e) => e.calls).flatMap((e) => e.calls)
  return { texts, calls }
}

test("半截围栏留缓冲：正文边发，不发 ``` 片段", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const ev1 = rw.pushText("好的，我来列个目录\n```ex")
  const c1 = collect(ev1)
  assert.equal(c1.texts, "好的，我来列个目录\n", "围栏前的正文先发，``` 之后留着")
  assert.equal(c1.calls.length, 0)
  const ev2 = rw.pushText('ec\n{"name":"Bash","arguments":{"command":"ls"}}\n```\n搞定了')
  const c2 = collect(ev2)
  assert.equal(c2.calls.length, 1)
  assert.equal(c2.calls[0].name, "Bash")
  assert.deepEqual(c2.calls[0].arguments, { command: "ls" })
  assert.equal(c2.texts.trim(), "搞定了")
})

test("任意切点结果不变：逐字符到达 == 一次到达", () => {
  const text = '先说一句\n```exec\n{"name":"Bash","arguments":{"command":"ls -la"}}\n```\n再说一句'
  const once = createBridgeStreamRewriter({ tools })
  const whole = collect(once.pushText(text))

  const rw = createBridgeStreamRewriter({ tools })
  let texts = ""
  let calls = []
  for (const ch of text) {
    const c = collect(rw.pushText(ch))
    texts += c.texts
    calls = calls.concat(c.calls)
  }
  const fin = collect(rw.finish())
  assert.equal(texts + fin.texts, whole.texts)
  assert.deepEqual(calls.concat(fin.calls), whole.calls)
  assert.equal(calls.concat(fin.calls).length, 1)
})

test("一次回答两个调用", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const t = '```exec\n{"name":"Bash","arguments":{"command":"ls"}}\n```\n```exec\n{"name":"Read","arguments":{"path":"a.txt"}}\n```'
  const all = collect([...rw.pushText(t), ...rw.finish()])
  assert.equal(all.calls.length, 2)
  assert.equal(all.calls[0].name, "Bash")
  assert.equal(all.calls[1].name, "Read")
  assert.equal(all.texts.trim(), "")
})

test("坏 JSON 的围栏当普通文本发出（不吞）", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const t = '看这个\n```exec\n{not json}\n```\n完'
  const all = collect([...rw.pushText(t), ...rw.finish()])
  assert.equal(all.calls.length, 0)
  assert.match(all.texts, /看这个/)
  assert.match(all.texts, /not json/)
})

test("流结束时还留着半截围栏 → 当文本发出", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const all = collect([...rw.pushText("正文\n```exec\n{\"name\":\"Bash\""), ...rw.finish()])
  assert.equal(all.calls.length, 0)
  assert.match(all.texts, /正文/)
  assert.match(all.texts, /```exec/)
})

test("<tool_call> 标签也能流式翻", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const t = '前置\n<tool_call>{"name":"Bash","arguments":{"command":"pwd"}}</tool_call>'
  const all = collect([...rw.pushText(t), ...rw.finish()])
  assert.equal(all.calls.length, 1)
  assert.equal(all.calls[0].name, "Bash")
  assert.equal(all.texts, "前置\n")
})

test("协议复述（模型念提示词）→ 正文抑制", () => {
  const rw = createBridgeStreamRewriter({ tools })
  const a = collect(rw.pushText("【本地执行器协议】\n本会话没有原生函数调用接口。\n可用动作（名称"))
  assert.equal(a.texts, "")
  assert.equal(rw.suppressed, true)
  const b = collect(rw.pushText("### shell_execute\nparameters: {}\n"))
  assert.equal(b.texts, "")
})

test("wrapBridgedStreamResponse：上游 SSE 边到边改写成 tool_calls 分片", async () => {
  const chunks = [
    { id: "x", created: 1, model: "m", choices: [{ index: 0, delta: { reasoning_content: "想想" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: "先看看" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: '\n```exec\n{"name":"Bash","arguments":{"command":"ls"}}\n```' }, finish_reason: null }] },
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
  assert.match(text, /"content":"先看看"/)
  assert.match(text, /"name":"Bash"/)
  assert.match(text, /"finish_reason":"tool_calls"/)
  assert.match(text, /data: \[DONE\]\n\n$/)
})
