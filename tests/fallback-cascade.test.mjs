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
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "official_system_fallback" ? false : undefined) } })(async () => AUTH)
    const res = await describe.fetch(r.url, r.init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, `关掉官方兜底后只打一发，实际 ${s.calls.length}`)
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

test("0.5.13 把 official_system_fallback 关掉：折叠后仍 403 → 直接报 403，不重试", async () => {
  const s = stub(() => blocked())
  try {
    const r = req("You are a helpful assistant.")
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "official_system_fallback" ? false : undefined) } })(async () => AUTH)
    const res = await describe.fetch(r.url, r.init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, "关掉官方兜底 → 只打一发")
    const j = await res.json()
    assert.match(j.error.message, /兜底：none/)
  } finally { s.restore() }
})

test("0.5.13 打开 official_system_fallback：折叠后 403 → 用官方模板重试一次并成功", async () => {
  const s = stub((n) => (n === 1 ? blocked() : ok()))
  try {
    const r = req("You are a helpful assistant.")
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "official_system_fallback" ? true : undefined) } })(async () => AUTH)
    const res = await describe.fetch(r.url, r.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2, "第一次折叠体被 403 → 第二次用官方 system 重试")
    const first = JSON.parse(s.calls[0].init.body)
    assert.ok(!first.messages.some((m) => m.role === "system"), "第一发是折叠后的（空 system）")
    const second = JSON.parse(s.calls[1].init.body)
    const sys = second.messages.find((m) => m.role === "system")
    assert.ok(sys, "第二发带 system")
    assert.ok(String(sys.content).startsWith("# 角色定位\n\n你是功能强大的 AI 助手，名字叫 Marvis（马维斯）"), "官方模板逐字开头")
    assert.ok(String(sys.content).includes("You are a helpful assistant."), "原 system 内容追加在官方模板后面")
  } finally { s.restore() }
})
