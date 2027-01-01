// tests/legacy-account-cleanup.test.mjs —— 0.6.0 首次启动：清掉旧版遗留的 OAuth 账号（loginType 1/2），保留 NAS 账号（loginType 6）
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "marvis-cleanup-"))
process.env.MAGPIE_CONFIG = dir
const { clearLegacyAccountsOnce } = await import("../src/ui/qimei-service.mjs")

const authFile = join(dir, "plugin-auth.json")
const loginsFile = join(dir, "logins.json")

function writeFixtures() {
  writeFileSync(authFile, JSON.stringify({
    marvis: { access: "a", metadata: { openid: "o1", loginType: "1" } },
    "marvis#wx": { access: "b", metadata: { openid: "o2", loginType: "2" } },
    "marvis#nas": { access: "c", metadata: { openid: "o3", loginType: "6" } },
    other: { access: "d", metadata: { loginType: "1" } },
  }, null, 2))
  writeFileSync(loginsFile, JSON.stringify([
    { home: "marvis", agent: "plugin:marvis", on: true },
    { home: "marvis#wx", agent: "plugin:marvis", on: true },
    { home: "marvis#nas", agent: "plugin:marvis", on: true },
    { home: "other", agent: "plugin:other", on: true },
  ], null, 2))
}

test("清掉 loginType 1/2 的旧账号，保留 loginType 6 和别的 provider", () => {
  writeFixtures()
  const r = clearLegacyAccountsOnce()
  assert.equal(r.removed, 2)
  const auth = JSON.parse(readFileSync(authFile, "utf8"))
  assert.deepEqual(Object.keys(auth).sort(), ["marvis#nas", "other"])
  const logins = JSON.parse(readFileSync(loginsFile, "utf8"))
  assert.deepEqual(logins.map((e) => e.home).sort(), ["marvis#nas", "other"])
  assert.ok(existsSync(join(dir, "marvis-legacy-accounts-cleared.json")), "marker 要写")
})

test("只做一次（marker 之后不再清）", () => {
  writeFixtures()
  const r = clearLegacyAccountsOnce()
  assert.equal(r.removed, 0)
  const auth = JSON.parse(readFileSync(authFile, "utf8"))
  assert.equal(Object.keys(auth).length, 4, "第二次调用不应动账号")
})
