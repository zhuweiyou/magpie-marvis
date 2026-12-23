// 设备级 4100404 本地冷却 + 风控持续未解封自动换设备（纯判定逻辑，不联网）

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  cooldownMsForStep,
  riskCooldownLeft,
  noteRiskCooldown,
  clearRiskCooldown,
  rotationDue,
} from "../src/marvis/fingerprint.mjs"

const dir = mkdtempSync(join(tmpdir(), "magpie-marvis-risk-test-"))
process.env.MAGPIE_CONFIG = dir
process.env.MARVIS_COOLDOWN_TEST = "1"
delete process.env.MARVIS_COOLDOWN_DISABLE
delete process.env.MARVIS_COOLDOWN_FIRST_MIN
delete process.env.MARVIS_COOLDOWN_MAX_MIN
delete process.env.MARVIS_ROTATE_AFTER_MIN
delete process.env.MARVIS_ROTATE_COOLDOWN_MIN
delete process.env.MARVIS_ROTATE_MAX_DAY

test.after(() => rmSync(dir, { recursive: true, force: true }))

const MIN = 60_000

test("cooldownMsForStep：10 / 20 / 40 / 80 / 120 封顶", () => {
  assert.equal(cooldownMsForStep(0), 10 * MIN)
  assert.equal(cooldownMsForStep(1), 20 * MIN)
  assert.equal(cooldownMsForStep(2), 40 * MIN)
  assert.equal(cooldownMsForStep(3), 80 * MIN)
  assert.equal(cooldownMsForStep(4), 120 * MIN)
  assert.equal(cooldownMsForStep(9), 120 * MIN)
})

test("冷却：首次 10 分钟；冷却内不升级；结束后再犯翻倍；成功后清零", async () => {
  const openid = "user-a"
  const t0 = 1_000_000_000
  let r = await noteRiskCooldown(openid, t0)
  assert.equal(r.ms, 10 * MIN)
  assert.equal(await riskCooldownLeft(openid, t0 + 1000), 10 * MIN - 1000)

  // 冷却内重复记 → 不升级，只返回剩余
  r = await noteRiskCooldown(openid, t0 + 1000)
  assert.equal(r.ms, 10 * MIN - 1000)

  // 冷却结束后再犯 → 翻倍 20 分钟
  r = await noteRiskCooldown(openid, t0 + 10 * MIN + 1)
  assert.equal(r.ms, 20 * MIN)

  await clearRiskCooldown(openid)
  assert.equal(await riskCooldownLeft(openid, t0 + 10 * MIN + 2), 0)
  // 清零后从第一档重新开始
  assert.equal((await noteRiskCooldown(openid, t0 + 10 * MIN + 3)).ms, 10 * MIN)
})

test("rotationDue：默认 120 分钟才换设备（0.3.15 阈值）", () => {
  const now = 1_000_000_000
  assert.equal(rotationDue({ firstBlockedAt: now }, now + 119 * MIN), false)
  assert.equal(rotationDue({ firstBlockedAt: now }, now + 120 * MIN), true)
})

test("rotationDue：两次换设备至少间隔 60 分钟，24h 最多 4 次", () => {
  const now = 1_000_000_000
  const mk = (firstAgoMin, rotationsAgoMin = []) => ({
    firstBlockedAt: now - firstAgoMin * MIN,
    rotations: rotationsAgoMin.map((m) => now - m * MIN),
  })
  assert.equal(rotationDue(mk(200, [30]), now), false, "30 分钟前换过 → 还在 60 分钟冷却")
  assert.equal(rotationDue(mk(200, [61]), now), true, "61 分钟前换过 → 可以再换")
  assert.equal(rotationDue(mk(300, [240, 180, 120, 70]), now), false, "24h 已换 4 次 → 封顶")
  assert.equal(rotationDue(mk(300, [1500, 1200, 900, 70]), now), true, "24h 前的记录不占当天额度")
})
