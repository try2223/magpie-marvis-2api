// tests/gate.test.mjs —— 设备级请求闸门（0.5.13 替代分级冷却）
import test from "node:test"
import assert from "node:assert/strict"
import { createGate } from "../src/marvis/request-gate.mjs"

test("并发上限：在飞达到上限后，新来的排队，等不到就超时拒绝", async () => {
  const g = createGate({ maxConcurrent: 1, windowMs: 100000, maxStarts: 100, waitMs: 80 })
  await g.take("dev-a")
  await assert.rejects(() => g.take("dev-a"), /请求闸门等待超时/)
  g.release("dev-a")
  await g.take("dev-a") // 释放后又能进
  g.release("dev-a")
})

test("发起点窗口：窗口内最多 N 次（窗口过后放行）", async () => {
  const g = createGate({ maxConcurrent: 10, windowMs: 120, maxStarts: 2, waitMs: 2000 })
  await g.take("dev-b")
  await g.take("dev-b")
  const t0 = Date.now()
  await g.take("dev-b")
  const waited = Date.now() - t0
  assert.ok(waited >= 100, `第三次应排队等待窗口滑过，实际等 ${waited}ms`)
})

test("按设备隔离：dev-x 排队不影响 dev-y", async () => {
  const g = createGate({ maxConcurrent: 1, windowMs: 100000, maxStarts: 1, waitMs: 60 })
  await g.take("dev-x")
  const t0 = Date.now()
  await g.take("dev-y") // 立即获得许可
  assert.ok(Date.now() - t0 < 50)
  g.release("dev-x")
  g.release("dev-y")
})

test("默认参数：同设备 2 并发、10 秒内 5 次发起、最多等 10 秒", async () => {
  const { gateLimits } = await import("../src/marvis/request-gate.mjs")
  assert.deepEqual(gateLimits(), { maxConcurrent: 2, windowMs: 10000, maxStarts: 5, waitMs: 10000 })
})
