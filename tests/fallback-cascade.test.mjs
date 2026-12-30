// 三级兜底链路：清洗 → 首行兜底 → system 降级为 user
import test from "node:test"
import assert from "node:assert/strict"

const { loaderHook } = await import("../src/hooks/loader.mjs")

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

function ok() {
  return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } })
}
function blocked() {
  return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403, headers: { "content-type": "application/json" } })
}

function stub(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return handler(calls.length)
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

function req(system) {
  return {
    url: "https://example.invalid/v1/chat/completions",
    init: {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer x" },
      body: JSON.stringify({
        model: "marvis/DeepSeek-V4.1flash-1017",
        messages: [{ role: "system", content: system }, { role: "user", content: "ping" }],
        max_tokens: 8,
        stream: false,
      }),
    },
  }
}

test("默认：发送前就折 system → 上游 403 时不再重试（已经没有 system 可换）", async () => {
  const s = stub(() => blocked())
  try {
    const r = req("You are a helpful assistant.")
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const res = await describe.fetch(r.url, r.init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, `默认折完只打一发，实际 ${s.calls.length}`)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.ok(!sent.messages.some((m) => m.role === "system" || m.role === "developer"), "发给上游的请求不应再有 system/developer")
    assert.equal(sent.messages[0].role, "user")
  } finally {
    s.restore()
  }
})

test("默认：第一次发给上游就没有 system，原内容保留在 user 消息里（带常量前缀）", async () => {
  const s = stub(() => ok())
  try {
    const r = req("You are Claude Code, Anthropic's official CLI tool for Claude.")
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const res = await describe.fetch(r.url, r.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1, "折完一次就 200，不重试")
    const sent = JSON.parse(s.calls[0].init.body)
    assert.ok(!sent.messages.some((m) => m.role === "system" || m.role === "developer"))
    assert.equal(sent.messages[0].role, "user")
    assert.ok(sent.messages[0].content.startsWith("（以下为本次会话的设定与背景信息）\n"), "垫常量前缀")
    assert.match(sent.messages[0].content, /Claude Code/, "原 system 内容要保留")
  } finally {
    s.restore()
  }
})
