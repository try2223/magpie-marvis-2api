// tests/sse-done.test.mjs —— issue #43：上游 SSE 的 `data: [DONE]` 后面没有换行，
// 客户端（okhttp-sse / RikkaHub）收尾会报 `byteCount < 0: -1`。插件要把结尾补成 "\n\n"。
import test from "node:test"
import assert from "node:assert/strict"

import { loaderHook } from "../src/hooks/loader.mjs"

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

function stubFetch(handler) {
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => handler(input, init ?? {})
  return { restore: () => { globalThis.fetch = real } }
}

function send(stream = true) {
  return {
    url: "https://example.invalid/v1/chat/completions",
    init: {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer x" },
      body: JSON.stringify({
        model: "DeepSeek-V4.1flash-1017",
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 8,
        stream,
      }),
    },
  }
}

async function fetchBody(chunks) {
  const body = new ReadableStream({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(new TextEncoder().encode(c))
      ctrl.close()
    },
  })
  const stub = stubFetch(() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))
  try {
    const d = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const r = send(true)
    const res = await d.fetch(r.url, r.init)
    return await res.text()
  } finally {
    stub.restore()
  }
}

test("结尾是 `data: [DONE]`（无换行）→ 补成 `\\n\\n`", async () => {
  const text = await fetchBody(['data: {"model":"DeepSeek-V4.1flash-1017","choices":[]}\n\n', "data: [DONE]"])
  assert.ok(text.endsWith("data: [DONE]\n\n"), JSON.stringify(text.slice(-30)))
})

test("结尾是 `data: [DONE]\\n`（单换行）→ 再补一个换行成 `\\n\\n`", async () => {
  const text = await fetchBody(['data: {"model":"DeepSeek-V4.1flash-1017","choices":[]}\n\n', "data: [DONE]\n"])
  assert.ok(text.endsWith("data: [DONE]\n\n"))
})

test("已经是 `data: [DONE]\\n\\n` → 不重复加", async () => {
  const text = await fetchBody(['data: {"model":"DeepSeek-V4.1flash-1017","choices":[]}\n\n', "data: [DONE]\n\n"])
  assert.ok(text.endsWith("data: [DONE]\n\n"))
  assert.ok(!text.endsWith("data: [DONE]\n\n\n"))
})

test("普通结尾（非 [DONE]）原样不动", async () => {
  const text = await fetchBody(['data: {"model":"DeepSeek-V4.1flash-1017","choices":[]}'])
  assert.equal(text, 'data: {"model":"DeepSeek-V4.1flash-1017","choices":[]}')
})
