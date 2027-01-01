// tests/strict-bridge.test.mjs —— issue #56 的 fail-closed 安全回归
import test from "node:test"
import assert from "node:assert/strict"

import { parseStrictBridge, validateBatch } from "../src/marvis/strict-bridge.mjs"

const mk = (name, props = { x: { type: "string" } }, required = ["x"]) => ({
  type: "function",
  function: { name, parameters: { type: "object", properties: props, required } },
})
const fence = (obj) => "```exec\n" + JSON.stringify(obj) + "\n```"

test("合法调用：整条正文一个 exec 围栏 + 名字参数都对 → 1 个调用", () => {
  const r = parseStrictBridge(fence({ name: "Read", arguments: { x: "a.txt" } }), [mk("Read")])
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "Read")
})

test("工具名不存在 → 拒绝", () => {
  const r = parseStrictBridge(fence({ name: "Hack", arguments: { x: "1" } }), [mk("Read")])
  assert.equal(r.calls.length, 0)
  assert.ok(r.rejected)
})

test("参数不符合 schema（缺必填 / 类型错）→ 拒绝", () => {
  const tools = [mk("Read")]
  assert.equal(parseStrictBridge(fence({ name: "Read", arguments: {} }), tools).calls.length, 0)
  assert.equal(parseStrictBridge(fence({ name: "Read", arguments: { x: 1 } }), tools).calls.length, 0)
})

test("围栏外还有正文 → 整段不执行", () => {
  const text = "好的\n" + fence({ name: "Read", arguments: { x: "a" } })
  const r = parseStrictBridge(text, [mk("Read")])
  assert.equal(r.calls.length, 0)
})

test("两个围栏里混一个非法调用 → 整批不交付", () => {
  const text = fence({ name: "Read", arguments: { x: "a" } }) + "\n" + fence({ name: "Read", arguments: {} })
  const r = parseStrictBridge(text, [mk("Read")])
  assert.equal(r.calls.length, 0)
})

test("tool_choice=none → 拒绝任何调用", () => {
  const r = parseStrictBridge(fence({ name: "Read", arguments: { x: "a" } }), [mk("Read")], { tool_choice: "none" })
  assert.equal(r.calls.length, 0)
})

test("tool_choice 指定函数 → 其他函数被拒", () => {
  const tools = [mk("Read"), mk("Write")]
  const ok = parseStrictBridge(fence({ name: "Read", arguments: { x: "a" } }), tools, { tool_choice: { type: "function", function: { name: "Read" } } })
  assert.equal(ok.calls.length, 1)
  const bad = parseStrictBridge(fence({ name: "Write", arguments: { x: "a" } }), tools, { tool_choice: { type: "function", function: { name: "Read" } } })
  assert.equal(bad.calls.length, 0)
})

test("parallel_tool_calls=false → 多个调用整批拒绝", () => {
  const tools = [mk("Read")]
  const text = fence({ name: "Read", arguments: { x: "a" } }) + "\n" + fence({ name: "Read", arguments: { x: "b" } })
  assert.equal(parseStrictBridge(text, tools, { parallel_tool_calls: false }).calls.length, 0)
  assert.equal(parseStrictBridge(text, tools, {}).calls.length, 2)
})

test("协议复述 → echo=true，不出调用", () => {
  const echo = "【本地执行器协议】\n本会话没有原生函数调用接口。\n可用动作（名称\n### Read"
  const r = parseStrictBridge(echo, [mk("Read")])
  assert.equal(r.calls.length, 0)
  assert.equal(r.echo, true)
})

test("validateBatch 直接调用：未知工具抛出", () => {
  assert.throws(() => validateBatch([{ name: "Nope", arguments: {} }], [mk("Read")]))
})

// ---- issue #56 复查补的边界 ----

test("schema：pattern / minLength 不合法 → 拒绝", () => {
  const tools = [{ type: "function", function: { name: "lookup", parameters: {
    type: "object", properties: { id: { type: "string", minLength: 3, pattern: "^[A-Z]+$" } }, required: ["id"], additionalProperties: false } } }]
  const bad = fence({ name: "lookup", arguments: { id: "x" } })
  assert.equal(parseStrictBridge(bad, tools).calls.length, 0)
  const ok = fence({ name: "lookup", arguments: { id: "ABC" } })
  assert.equal(parseStrictBridge(ok, tools).calls.length, 1)
})

test("重复 JSON 键 → 拒绝", () => {
  const tools = [mk("lookup", { id: { type: "string" } }, ["id"])]
  const text = '```exec\n{"name":"lookup","arguments":{"id":"ABC","id":"DEF"}}\n```'
  const r = parseStrictBridge(text, tools)
  assert.equal(r.calls.length, 0)
  assert.equal(r.rejected, "duplicate_json_key")
})

test("tool_choice=required 但没有调用 → rejected", () => {
  const r = parseStrictBridge("我先看看再做", [mk("Read")], { tool_choice: "required" })
  assert.equal(r.calls.length, 0)
  assert.equal(r.rejected, "tool_choice_required")
})

test("指定函数（tool_choice 锁死）但无调用 → rejected", () => {
  const tools = [mk("Read")]
  const r = parseStrictBridge("普通文本", tools, { tool_choice: { type: "function", function: { name: "Read" } } })
  assert.equal(r.rejected, "tool_choice_required")
})

test("allow_preamble：说明文字 + 围栏 → 调用 + 正文", () => {
  const tools = [mk("Read")]
  const text = '我先看一下。\n' + fence({ name: "Read", arguments: { x: "a" } })
  assert.equal(parseStrictBridge(text, tools).calls.length, 0, "默认严格")
  const r = parseStrictBridge(text, tools, { allow_preamble: true })
  assert.equal(r.calls.length, 1)
  assert.match(r.rest, /先看一下/)
})
