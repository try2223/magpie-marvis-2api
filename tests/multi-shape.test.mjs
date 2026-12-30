// 多种「system 形状」在发送前都要折成最前面一条独立 user 消息（0.5.12 起默认路径）
import test from "node:test"
import assert from "node:assert/strict"
import { loaderHook, DEEPEN_PREFIX } from "../src/hooks/loader.mjs"

const AUTH = {
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
}
const BAD = "You are a helpful assistant."

function stub(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return handler(calls.length)
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}
const ok = () => new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } })

async function send(body, switches = {}, options = {}) {
  const input = { magpie: { option: (_p, k) => (k in switches ? switches[k] : undefined) } }
  const d = await loaderHook(input, options)(async () => AUTH)
  return d.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

const noSystem = (sent) =>
  assert.ok(!(sent.messages || []).some((m) => m.role === "system" || m.role === "developer"), "折完后不应再有 system/developer")

test("形状1：messages[].system 字符串 → 折成前置 user（带常量前缀）", async () => {
  const s = stub(ok)
  try {
    await send({ model: "DeepSeek-V4.1flash-1017", messages: [{ role: "system", content: BAD + "\n第二行保留" }, { role: "user", content: "hi" }], max_tokens: 8 })
    const sent = JSON.parse(s.calls[s.calls.length - 1].init.body)
    noSystem(sent)
    assert.equal(sent.messages[0].role, "user")
    assert.ok(sent.messages[0].content.startsWith(DEEPEN_PREFIX), "要垫常量前缀，把原首句顶到第二行")
    assert.match(sent.messages[0].content, /You are a helpful assistant/)
    assert.match(sent.messages[0].content, /第二行保留/)
    assert.equal(sent.messages[1].content, "hi", "原 user 消息保持在后面")
  } finally { s.restore() }
})

test("形状2：messages[].system 内容块数组 → 同样折叠", async () => {
  const s = stub(ok)
  try {
    await send({ model: "DeepSeek-V4.1flash-1017", messages: [{ role: "system", content: [{ type: "text", text: BAD + "\n第二行" }] }, { role: "user", content: "hi" }], max_tokens: 8 })
    const sent = JSON.parse(s.calls[s.calls.length - 1].init.body)
    noSystem(sent)
    assert.ok(sent.messages[0].content.includes(BAD), "块数组里的文本要保留")
  } finally { s.restore() }
})

test("形状3：Anthropic 顶层 system 字符串 / 数据块 → 折叠并删除顶层字段", async () => {
  for (const sys of [BAD + "\n第二行", [{ type: "text", text: BAD + "\n第二行" }]]) {
    const s = stub(ok)
    try {
      await send({ model: "DeepSeek-V4.1flash-1017", system: sys, messages: [{ role: "user", content: "hi" }], max_tokens: 8 })
      const sent = JSON.parse(s.calls[s.calls.length - 1].init.body)
      assert.equal(sent.system, undefined, "顶层 system 应被删掉")
      assert.equal(sent.messages[0].role, "user")
      assert.ok(String(sent.messages[0].content).includes(BAD))
    } finally { s.restore() }
  }
})

test("形状4：responses 顶层 instructions → 折进 input 最前的 user 消息", async () => {
  const s = stub(ok)
  try {
    await send({ model: "DeepSeek-V4.1flash-1017", instructions: BAD + "\n第二行", input: "hi", max_tokens: 8 })
    const sent = JSON.parse(s.calls[s.calls.length - 1].init.body)
    assert.equal(sent.instructions, undefined)
    assert.ok(Array.isArray(sent.input), "input 要变成数组")
    assert.equal(sent.input[0].role, "user")
    const t = sent.input[0].content.map((b) => b.text).join("\n")
    assert.match(t, /You are a helpful assistant/)
  } finally { s.restore() }
})

test("形状5：没有 system 类字段 → 请求体一个字节不动", async () => {
  const s = stub(ok)
  try {
    const body = { model: "DeepSeek-V4.1flash-1017", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }
    await send(body)
    const sent = JSON.parse(s.calls[s.calls.length - 1].init.body)
    assert.deepEqual(sent.messages, body.messages)
    assert.equal(sent.instructions, undefined)
  } finally { s.restore() }
})

test("关掉 system_to_user → system 原样发往上游（走原来的三级兜底路径）", async () => {
  const s = stub(ok)
  try {
    await send(
      { model: "DeepSeek-V4.1flash-1017", messages: [{ role: "system", content: BAD }, { role: "user", content: "hi" }], max_tokens: 8 },
      { system_to_user: false },
    )
    const sent = JSON.parse(s.calls[s.calls.length - 1].init.body)
    assert.equal(sent.messages[0].role, "system", "关掉开关后不折")
  } finally { s.restore() }
})
