// tests/plugin-options.test.mjs —— 0.6.0 直通版：面板开关全部移除
import test from "node:test"
import assert from "node:assert/strict"

import { PLUGIN_OPTIONS } from "../src/context.mjs"
import { authHooks } from "../src/auth.mjs"

test("0.6.0 直通版：所有面板开关已移除（PLUGIN_OPTIONS 为空）", () => {
  assert.deepEqual(PLUGIN_OPTIONS, [])
  const auth = authHooks({}, {})
  assert.deepEqual(auth.options, [])
})
