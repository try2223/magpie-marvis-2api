// tests/v1-messages.test.mjs —— /v1/chat/completions 改打同网关的 /v1/messages；5104002 换活槽重试
import test from "node:test"
import assert from "node:assert/strict"

import { loaderHook } from "../src/hooks/loader.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === "string" ? input : String(input), init: init ?? {} })
    return handler(calls.length, init ?? {})
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

async function loaderOf() {
  const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
  return describe
}

function req(model = "deepseek-v4.1-flash-external") {
  return {
    url: CHAT_URL,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "ping" }], max_tokens: 16 }),
    },
  }
}

const ok = () => new Response(JSON.stringify({ id: "chatcmpl-t", model: "default", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } })
const rpc500 = () => new Response(JSON.stringify({ code: 5104002, msg: "服务端依赖RPC接口报错:RPC调用报错" }), { status: 500, headers: { "content-type": "application/json" } })

test("chat/completions 请求改打到 /v1/messages（body 原样）", async () => {
  const s = stubFetch(() => ok())
  try {
    const d = await loaderOf()
    const r = req()
    const res = await d.fetch(r.url, r.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].url, "https://yybadaccess.3g.qq.com/v1/messages")
    assert.equal(JSON.parse(s.calls[0].init.body).model, "deepseek-v4.1-flash-external")
  } finally { s.restore() }
})

test("5104002 → 换 main-auto 重试并成功（新头，model 一起改）", async () => {
  const s = stubFetch((n) => (n === 1 ? rpc500() : ok()))
  try {
    const d = await loaderOf()
    const r = req("hy4")
    const res = await d.fetch(r.url, r.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2, "原模型一次 + 换活槽一次")
    assert.equal(s.calls[1].url, "https://yybadaccess.3g.qq.com/v1/messages")
    const body2 = JSON.parse(s.calls[1].init.body)
    assert.equal(body2.model, "main-auto")
    assert.equal(body2.messages[0].content, "ping", "其它字段不动")
  } finally { s.restore() }
})

test("三个活槽都失败 → 还是 500 5104002 原样透出", async () => {
  const s = stubFetch(() => rpc500())
  try {
    const d = await loaderOf()
    const r = req("deepseek-v4.1-flash-external")
    const res = await d.fetch(r.url, r.init)
    assert.equal(res.status, 500)
    assert.equal((await res.json()).code, 5104002)
    assert.equal(s.calls.length, 4)
  } finally { s.restore() }
})
