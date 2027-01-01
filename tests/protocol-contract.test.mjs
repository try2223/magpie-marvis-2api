// tests/protocol-contract.test.mjs —— issue #56 剩余项：协议预检 + tool 历史状态机
import test from "node:test"
import assert from "node:assert/strict"

import { validateRequest, validateToolHistory } from "../src/marvis/protocol-contract.mjs"

const user = { role: "user", content: "hi" }

test("validateRequest：正常 chat 请求通过", () => {
  assert.equal(validateRequest({ messages: [user] }).ok, true)
  assert.equal(validateRequest({ messages: [user], tools: [{ type: "function", function: { name: "Bash" } }] }).ok, true)
})

test("validateRequest：不支持的 tool 类型 → protocol_unsupported", () => {
  const r = validateRequest({ messages: [user], tools: [{ type: "web_search" }] })
  assert.equal(r.ok, false)
  assert.equal(r.code, "protocol_unsupported")
})

test("validateRequest：tools 不是数组 / 未知消息角色 → 拒绝", () => {
  assert.equal(validateRequest({ messages: [user], tools: {} }).ok, false)
  assert.equal(validateRequest({ messages: [{ role: "weird", content: "x" }] }).ok, false)
})

test("validateRequest：旧版 functions 字段 → 拒绝", () => {
  assert.equal(validateRequest({ messages: [user], functions: [] }).ok, false)
})

test("validateToolHistory：正常的 tool 往返通过", () => {
  const msgs = [
    user,
    { role: "assistant", tool_calls: [{ id: "c1" }, { id: "c2" }] },
    { role: "tool", tool_call_id: "c2", content: "b" }, // 并行结果乱序也行
    { role: "tool", tool_call_id: "c1", content: "a" },
    { role: "assistant", content: "done" },
  ]
  assert.equal(validateToolHistory(msgs).ok, true)
})

test("validateToolHistory：同一轮内重复 call id / 未知结果 id / 缺结果 → 拒绝", () => {
  assert.equal(validateToolHistory([{ role: "assistant", tool_calls: [{ id: "c1" }, { id: "c1" }] }, { role: "tool", tool_call_id: "c1" }]).ok, false, "同一轮内重复")
  assert.equal(validateToolHistory([{ role: "tool", tool_call_id: "nope" }]).ok, false)
  assert.equal(validateToolHistory([{ role: "assistant", tool_calls: [{ id: "c1" }] }]).ok, false, "缺 tool 结果")
})

test("validateToolHistory：跨轮复用 call id 合法（issue #63）", () => {
  const msgs = [
    { role: "assistant", tool_calls: [{ id: "call_text_1" }] },
    { role: "tool", tool_call_id: "call_text_1", content: "a" },
    { role: "assistant", tool_calls: [{ id: "call_text_1" }] },
    { role: "tool", tool_call_id: "call_text_1", content: "b" },
  ]
  assert.equal(validateToolHistory(msgs).ok, true)
})

test("validateToolHistory：tool 调用没结束就出现后续消息 → 拒绝", () => {
  const msgs = [{ role: "assistant", tool_calls: [{ id: "c1" }] }, user, { role: "tool", tool_call_id: "c1" }]
  assert.equal(validateToolHistory(msgs).ok, false)
})

test("validateToolHistory：没有工具消息的普通对话直接通过", () => {
  assert.equal(validateToolHistory([{ role: "system", content: "s" }, user]).ok, true)
})

// ---- loader 层：预检失败要在出网之前 400 ----
process.env.MARVIS_REQ_MAX_STARTS = "100"
process.env.MARVIS_REQ_WAIT_MS = "1000"
const { loaderHook } = await import("../src/hooks/loader.mjs")
const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

async function callLoader(body) {
  let fetchCount = 0
  const real = globalThis.fetch
  globalThis.fetch = async () => { fetchCount += 1; return new Response("{}", { status: 200 }) }
  try {
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const res = await describe.fetch("https://example.invalid/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })
    return { res, fetchCount }
  } finally { globalThis.fetch = real }
}

test("loader：不支持的 tool 类型 → 出网前 400", async () => {
  const { res, fetchCount } = await callLoader({ model: "marvis/DeepSeek-V4.1flash-1017", messages: [user], tools: [{ type: "web_search" }] })
  assert.equal(res.status, 400)
  assert.equal(fetchCount, 0, "不发上游")
})

test("loader：tool 历史缺结果 → 出网前 400 invalid_tool_history", async () => {
  const { res, fetchCount } = await callLoader({
    model: "marvis/DeepSeek-V4.1flash-1017",
    messages: [{ role: "assistant", tool_calls: [{ id: "c1" }] }],
  })
  assert.equal(res.status, 400)
  const j = await res.json()
  assert.equal(j.error.code, "invalid_tool_history")
  assert.equal(fetchCount, 0)
})

test("validateRequest：单独的 function_call 字段 → 拒绝", () => {
  const r = validateRequest({ messages: [user], function_call: { name: "x" } })
  assert.equal(r.ok, false)
})

test("validateRequest：tool_choice 形状不合法 → 拒绝", () => {
  assert.equal(validateRequest({ messages: [user], tool_choice: 42 }).ok, false)
  assert.equal(validateRequest({ messages: [user], tool_choice: { type: "function" } }).ok, false)
  assert.equal(validateRequest({ messages: [user], tool_choice: { type: "function", function: { name: "a" } } }).ok, true)
  assert.equal(validateRequest({ messages: [user], tool_choice: "required" }).ok, true)
})

test("validateRequest：n≠1 / parallel_tool_calls 非布尔 → 拒绝", () => {
  assert.equal(validateRequest({ messages: [user], n: 2 }).ok, false)
  assert.equal(validateRequest({ messages: [user], parallel_tool_calls: "yes" }).ok, false)
  assert.equal(validateRequest({ messages: [user], parallel_tool_calls: false }).ok, true)
})

test("validateRequest：Responses API 的 tools → 明确说不支持（不按 Chat 形状误判）", () => {
  const r = validateRequest({ input: "hi", tools: [{ type: "function", name: "f", parameters: {} }] })
  assert.equal(r.ok, false)
  assert.match(r.message, /Responses API/)
})
