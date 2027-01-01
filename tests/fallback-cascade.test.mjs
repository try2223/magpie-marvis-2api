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

test("system 原样发送（不预折叠）→ 403 → system_to_user 最后一级兜底折成 user", async () => {
  const s = stub((n) => (n === 1 ? blocked() : ok()))
  try {
    const r = req("You are a helpful assistant.")
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "official_system_fallback" ? false : undefined) } })(async () => AUTH)
    const res = await describe.fetch(r.url, r.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2, "第一发原样(403) → 第二发折 user 成功")
    const first = JSON.parse(s.calls[0].init.body)
    assert.equal(first.messages[0].role, "system", "第一发 system 原样带着")
    assert.equal(first.messages[0].content, "You are a helpful assistant.")
    const second = JSON.parse(s.calls[1].init.body)
    assert.ok(!second.messages.some((m) => m.role === "system" || m.role === "developer"), "兜底体不能再有 system")
    assert.equal(second.messages[0].role, "user")
    assert.ok(second.messages[0].content.startsWith("（以下为本次会话的设定与背景信息）\n"), "垫常量前缀")
    assert.match(second.messages[0].content, /helpful assistant/, "原 system 内容保留")
  } finally { s.restore() }
})

test("system_to_user 关掉 → 403 不再折 user，直接报错", async () => {
  const s = stub(() => blocked())
  try {
    const r = req("You are a helpful assistant.")
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "system_to_user" || k === "official_system_fallback" ? false : undefined) } })(async () => AUTH)
    const res = await describe.fetch(r.url, r.init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, "两级都关掉只打一发")
  } finally { s.restore() }
})

test("两级兜底都关掉：system 被拒后仍 403 → 直接报 403，不重试", async () => {
  const s = stub(() => blocked())
  try {
    const r = req("You are a helpful assistant.")
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "official_system_fallback" || k === "system_to_user" ? false : undefined) } })(async () => AUTH)
    const res = await describe.fetch(r.url, r.init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, "关掉官方兜底 → 只打一发")
    const j = await res.json()
    assert.match(j.error.message, /兜底：none/)
  } finally { s.restore() }
})

test("official_system_fallback：system 原样被拒 → 换官方模板 + 原文追加，重试成功", async () => {
  const s = stub((n) => (n === 1 ? blocked() : ok()))
  try {
    const r = req("You are a helpful assistant.")
    const describe = await loaderHook({ magpie: { option: (_p, k) => (k === "official_system_fallback" ? true : undefined) } })(async () => AUTH)
    const res = await describe.fetch(r.url, r.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2, "第一发原样 403 → 第二发换官方模板成功")
    const first = JSON.parse(s.calls[0].init.body)
    assert.equal(first.messages[0].role, "system", "第一发 system 原样")
    assert.equal(first.messages[0].content, "You are a helpful assistant.")
    const second = JSON.parse(s.calls[1].init.body)
    const sys = second.messages.find((m) => m.role === "system")
    assert.ok(sys, "第二发带 system")
    assert.ok(String(sys.content).startsWith("# 角色定位\n\n你是功能强大的 AI 助手，名字叫 Marvis（马维斯）"), "官方模板逐字开头")
    assert.ok(String(sys.content).includes("You are a helpful assistant."), "原 system 内容追加在官方模板后面")
  } finally { s.restore() }
})
