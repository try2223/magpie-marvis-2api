// 上游按「请求头是不是官方客户端那一套」判风控：magpie 注入的 x-magpie-* 不能转发给上游
import test from "node:test"
import assert from "node:assert/strict"

import { loaderHook } from "../src/hooks/loader.mjs"

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

test("x-magpie-* 头不转发给上游，其他调用方头保留", async () => {
  let sent = null
  const real = globalThis.fetch
  globalThis.fetch = async (_input, init) => {
    sent = init?.headers
    return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
      { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const d = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    await d.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-magpie-caller": "claude-desktop",
        "x-magpie-caller-name": "Claude Code",
        "x-magpie-fallback": "1",
        "x-custom-keep": "yes",
      },
      body: JSON.stringify({ model: "hy4", max_tokens: 8, messages: [{ role: "user", content: "ping" }] }),
    })
    const keys = Object.keys(sent ?? {})
    assert.equal(keys.filter((k) => k.toLowerCase().startsWith("x-magpie-")).length, 0, "上游不能收到 x-magpie-* 头")
    assert.ok(keys.some((k) => k.toLowerCase() === "x-custom-keep"), "非 magpie 的调用方头要保留")
  } finally {
    globalThis.fetch = real
  }
})
