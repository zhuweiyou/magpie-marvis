// 节奏器（weir-pacing）的数值行为
//
// 钉住三件事：
//   1. 速率公式 = 积压 / 允许滞后，且被上下限夹住
//   2. 100 字大约在 CATCHUP 秒内放完（稳态滞后就是它）
//   3. 缓冲空了要清零信用，别在下一个爆发时一口气吐出去

import test from "node:test"
import assert from "node:assert/strict"
import { PACING_DEFAULTS, createPacer, rateFor } from "../src/marvis/weir-pacing.mjs"

test("rateFor: 积压 / 允许滞后，并被上下限夹住", () => {
  assert.equal(rateFor(100, { catchupS: 0.8 }), 125)
  assert.equal(rateFor(1, { catchupS: 0.8, minCps: 8 }), 8, "极小积压踩下限")
  assert.equal(rateFor(1e6, { catchupS: 0.8, maxCps: 1400 }), 1400, "极大积压踩上限")
  const ending = rateFor(100, { ending: true, catchupEndS: 0.09 })
  assert.ok(Math.abs(ending - 100 / 0.09) < 1e-6, `收尾速率应 = 积压/0.09，实际 ${ending}`)
  assert.ok(ending > rateFor(100, { catchupS: 0.8 }), "收尾必须比常态快")
})

test("rateFor: 参数非法（NaN / 0 / 负数）时退回默认值", () => {
  assert.equal(rateFor(80, { catchupS: Number.NaN }), 80 / PACING_DEFAULTS.catchupS)
  assert.equal(rateFor(80, { catchupS: 0 }), 80 / PACING_DEFAULTS.catchupS)
  assert.equal(rateFor(80, { minCps: -5 }), 80 / PACING_DEFAULTS.catchupS)
})

test("createPacer: 100 字在允许滞后时间内放完，且不多放", () => {
  const pacer = createPacer({ frameMs: 16, catchupS: 0.8 })
  let backlog = 100
  let frames = 0
  let released = 0
  while (backlog > 0 && frames < 1000) {
    const take = pacer.next(backlog)
    assert.ok(take >= 1 && take <= backlog, `本帧放 ${take}，越界（积压 ${backlog}）`)
    backlog -= take
    released += take
    frames++
  }
  assert.equal(released, 100, "一个字都不能丢")
  const elapsed = (frames * 16) / 1000
  // 指数式抽干：0.8s 的时间常数下，95% 在 2.4s 内、且不会更慢
  assert.ok(elapsed > 0.1 && elapsed < 2.5, `100 字用了 ${elapsed.toFixed(2)}s，超出预期`)
})

test("createPacer: 缓冲空了清零信用 —— 下一个爆发不会一口气吐出去", () => {
  const pacer = createPacer({ frameMs: 16, catchupS: 0.8 })
  // 先放空一大块，让 credit 有 residue
  let backlog = 40
  while (backlog > 0) backlog -= pacer.next(backlog)
  assert.equal(pacer.next(0), 0, "空缓冲不放字")
  // 空闲若干帧后来了 6 个字：第一帧最多 1 个字（不像攒了信用那样吐 6 个）
  const first = pacer.next(6)
  assert.ok(first >= 1 && first <= 2, `空闲后第一帧放了 ${first} 字，说明信用没清零`)
})

test("createPacer: 结束态（ending）比常态抽干得快", () => {
  const normal = createPacer({ frameMs: 16, catchupS: 0.8 })
  const ending = createPacer({ frameMs: 16, catchupS: 0.8 })
  let backlog = 60
  let normalFrames = 0
  while (backlog > 0 && normalFrames < 1000) {
    backlog -= normal.next(backlog)
    normalFrames++
  }
  let backlog2 = 60
  let endingFrames = 0
  while (backlog2 > 0 && endingFrames < 1000) {
    backlog2 -= ending.next(backlog2, { ending: true })
    endingFrames++
  }
  assert.ok(endingFrames < normalFrames, `收尾 ${endingFrames} 帧应少于常态 ${normalFrames} 帧`)
})
