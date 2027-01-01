// tests/endpoint-mode.test.mjs —— 按账号端点探针结果（marvis-endpoint.json）分流：
//   chat = 白号 → 照旧 /v1/chat/completions；messages = 黑号 → /v1/messages；没记录按黑号
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "marvis-ep-"))
process.env.MAGPIE_CONFIG = dir
const { loaderHook } = await import("../src/hooks/loader.mjs")

const OPENID = "fedcba9876543210fedcba9876543210"
const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const AUTH = Object.freeze({ access: "mv_test_offline_only", uid: "u", metadata: { openid: OPENID, guid: "0".repeat(32), loginType: "6" } })

function stub() {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return new Response(JSON.stringify({ id: "x", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

async function send() {
  const d = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
  return d.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "deepseek-v4.1-flash-external", messages: [{ role: "user", content: "hi" }] }) })
}

test("没有探针记录 → 按黑号走 /v1/messages", async () => {
  rmSync(join(dir, "marvis-endpoint.json"), { force: true })
  const s = stub()
  try {
    const res = await send()
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].url, "https://yybadaccess.3g.qq.com/v1/messages")
  } finally { s.restore() }
})

test("探针说 chat（白号）→ 照旧走 /v1/chat/completions", async () => {
  writeFileSync(join(dir, "marvis-endpoint.json"), JSON.stringify({ [OPENID]: { endpoint: "chat", status: 200, at: new Date().toISOString() } }))
  const s = stub()
  try {
    const res = await send()
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].url, CHAT_URL)
  } finally { s.restore() }
})

test("探针说 messages（黑号）→ 走 /v1/messages", async () => {
  writeFileSync(join(dir, "marvis-endpoint.json"), JSON.stringify({ [OPENID]: { endpoint: "messages", status: 403, at: new Date().toISOString() } }))
  const s = stub()
  try {
    const res = await send()
    assert.equal(res.status, 200)
    assert.equal(s.calls[0].url, "https://yybadaccess.3g.qq.com/v1/messages")
  } finally { s.restore() }
})
