// tests/context-overflow.test.mjs —— 3000100（输入+输出预算超容量）时降输出预算重试一次
import test from "node:test"
import assert from "node:assert/strict"

const { loaderHook, withReducedOutputBudget, looksLikeContextOverflow } = await import("../src/hooks/loader.mjs")

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

const ok = () =>
  new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
const overflow = () =>
  new Response(JSON.stringify({ code: 3000100, msg: "input and requested output budget exceeds model total context capacity" }), {
    status: 400,
    headers: { "content-type": "application/json" },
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

async function send(body) {
  const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
  return describe.fetch("https://example.invalid/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer x" },
    body: JSON.stringify(body),
  })
}

test("第一次 3000100 → 把 max_tokens 降到 8192 重试一次并成功", async () => {
  const s = stub((n) => (n === 1 ? overflow() : ok()))
  try {
    const res = await send({
      model: "marvis/DeepSeek-V4.1flash-1017",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 32000,
    })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2, "应当降预算重试一次")
    const second = JSON.parse(s.calls[1].init.body)
    assert.equal(second.max_tokens, 8192)
  } finally { s.restore() }
})

test("max_completion_tokens 也认", async () => {
  const s = stub((n) => (n === 1 ? overflow() : ok()))
  try {
    const res = await send({
      model: "marvis/DeepSeek-V4.1flash-1017",
      messages: [{ role: "user", content: "ping" }],
      max_completion_tokens: 16000,
    })
    assert.equal(res.status, 200)
    const second = JSON.parse(s.calls[1].init.body)
    assert.equal(second.max_completion_tokens, 8000)
  } finally { s.restore() }
})

test("重试仍被拒 → 502 context_overflow，文案说明已降预算重试", async () => {
  const s = stub(() => overflow())
  try {
    const res = await send({
      model: "marvis/DeepSeek-V4.1flash-1017",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 32000,
    })
    assert.equal(res.status, 502)
    const j = await res.json()
    assert.equal(j.error.code, "context_overflow")
    assert.match(j.error.message, /已自动降低输出预算重试一次仍被拒/)
    assert.equal(s.calls.length, 2)
  } finally { s.restore() }
})

test("请求里没有可降的输出预算 → 只打一发，直接 502", async () => {
  const s = stub(() => overflow())
  try {
    const res = await send({
      model: "marvis/DeepSeek-V4.1flash-1017",
      messages: [{ role: "user", content: "ping" }],
    })
    assert.equal(res.status, 502)
    const j = await res.json()
    assert.match(j.error.message, /没有可再降低的输出预算/)
    assert.equal(s.calls.length, 1)
  } finally { s.restore() }
})

test("withReducedOutputBudget：上限 8192、最低 1024、已经是小值就不动", () => {
  assert.deepEqual(withReducedOutputBudget({ max_tokens: 32000 }), { max_tokens: 8192 })
  assert.deepEqual(withReducedOutputBudget({ max_tokens: 1024 }), null)
  assert.deepEqual(withReducedOutputBudget({ max_tokens: 2048 }), { max_tokens: 1024 })
  assert.equal(withReducedOutputBudget({ messages: [] }), null)
})

test("looksLikeContextOverflow：几种上游文案都认", () => {
  assert.ok(looksLikeContextOverflow('{"code":3000100,"msg":"x"}'))
  assert.ok(looksLikeContextOverflow("max input token error"))
  assert.ok(looksLikeContextOverflow("context length exceeded"))
  assert.ok(!looksLikeContextOverflow('{"code":4100406,"msg":"非法请求"}'))
})
