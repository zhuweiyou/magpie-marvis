// 打字机节奏器 —— 「一帧放几个字」这一件事，别的都不管
//
// 算法来自社区项目 weir（Smooth streaming text for LLM chat UIs）：
//   https://github.com/VII-Cae/weir-smoothstreaming
//   MIT License © 2026 VII-Cae (VII)
//   完整的许可声明见同目录 THIRD-PARTY.md
// 这里只搬了它的**积压比例速率**这一条公式（并去掉了 DOM / requestAnimationFrame 部分，
// 因为我们要跑在 Node 的 SSE 流里，没有浏览器）：
//
//   cps = clamp(backlog / CATCHUP, MIN_CPS, MAX_CPS)
//   credit += cps * dt
//   n = min(floor(credit), backlog)
//
// 为什么这条比「估上游速率再匀速放」好：
//   · 不用估上游：积压多就快、积压少就慢，天然自适应；
//   · **稳态滞后恒等于 CATCHUP**（默认 0.8s）——「平滑度」和「尾部延迟」变成了同一个数，
//     调参只需要调一个，不会出现固定速率那种「队列越积越多、尾巴晚好几秒」；
//   · credit 保留小数余量，慢流不会每帧被 floor 成 0 而卡住。
//
// 和 weir 的差异（都是因为场景不同）：
//   1. weir 的循环在缓冲空了就停、下次 push 再起；我们是 setInterval 常驻，所以
//      **缓冲一空就把 credit 清零**，避免空档期攒出「一口气吐一大块」的假平滑；
//      credit 另有上限（两帧的量）。
//   2. weir 用 rAF 的 dt；我们按固定 frameMs 计息（Node 里 setInterval 的抖动远小于 rAF）。
//
// ⚠ 这个文件是**可选层**：不想要平滑，删掉本文件 + smooth-stream.mjs，再把 loader.mjs 里
//   那一处 `smoothStream(...)` 换回 `normalized` 即可，没有别的地方引用它。

/** 一帧多久（16ms ≈ 60fps） */
const FRAME_MS = 16
/** 允许「显示」落后「到达」多少秒 = 缓冲里最多压着多少字 */
const CATCHUP_S = 0.8
/**
 * 收尾时的抽干时间（秒）。
 *
 * ⚠ 别设太小：上游经常把「最后一块正文 + finish_reason」一起 flush 过来，
 *   这时候缓冲里压着 150~200 字；用 0.09s 抽干 = 最后 200 字在 90ms 里砸出来，
 *   前面都顺了、结尾反而一顿。0.4s 左右能把最后一块摊开、尾部也只多 0.3 秒。
 */
const CATCHUP_END_S = 0.4
/** 速率下限（字/秒）：剩最后一两个字时别渐近到 0 */
const MIN_CPS = 8
/** 速率上限（字/秒）：上游突然灌进来一大块时也别瞬移 */
const MAX_CPS = 1400

export const PACING_DEFAULTS = Object.freeze({
  frameMs: FRAME_MS,
  catchupS: CATCHUP_S,
  catchupEndS: CATCHUP_END_S,
  minCps: MIN_CPS,
  maxCps: MAX_CPS,
})

/**
 * 纯函数：给定积压字数，这一帧该按多快放（字/秒）。
 *
 * @param {number} backlog 还没放出去的字数
 * @param {{ ending?: boolean, catchupS?: number, catchupEndS?: number, minCps?: number, maxCps?: number }} [options]
 * @returns {number} 字/秒
 */
export function rateFor(backlog, options = {}) {
  const catchupS = positive(options.catchupS, CATCHUP_S)
  const catchupEndS = positive(options.catchupEndS, CATCHUP_END_S)
  const minCps = positive(options.minCps, MIN_CPS)
  const maxCps = positive(options.maxCps, MAX_CPS)
  const seconds = options.ending ? catchupEndS : catchupS
  const cps = Number(backlog) / Math.max(0.001, seconds)
  return Math.min(maxCps, Math.max(minCps, cps))
}

/**
 * 造一个节奏器。每帧调一次 `next(backlog)`，它告诉你能放几个字。
 *
 * @param {{ frameMs?: number, catchupS?: number, catchupEndS?: number, minCps?: number, maxCps?: number }} [options]
 * @returns {{ next: (backlog: number, opts?: { ending?: boolean, dtMs?: number }) => number, reset: () => void, credit: number }}
 */
export function createPacer(options = {}) {
  const frameMs = positive(options.frameMs, FRAME_MS)
  const settings = {
    catchupS: positive(options.catchupS, CATCHUP_S),
    catchupEndS: positive(options.catchupEndS, CATCHUP_END_S),
    minCps: positive(options.minCps, MIN_CPS),
    maxCps: positive(options.maxCps, MAX_CPS),
  }
  /** 还没凑够一个整字的「信用」（分数） */
  let credit = 0

  return {
    /**
     * @param {number} backlog 缓冲里还有多少字
     * @param {{ ending?: boolean, dtMs?: number }} [opts] ending = 上游已结束（用更短的抽干时间）
     * @returns {number} 本帧放出去的字数（0 表示缓冲是空的）
     */
    next(backlog, opts = {}) {
      const pending = Math.max(0, Math.floor(Number(backlog) || 0))
      if (pending === 0) {
        // 缓冲空了就清零：空闲期攒信用 = 下一次爆发时一口气吐出去，等于没平滑
        credit = 0
        return 0
      }
      const dtMs = positive(opts.dtMs, frameMs)
      const cps = rateFor(pending, { ...settings, ending: opts.ending === true })
      const perFrame = (cps * dtMs) / 1000
      // 信用最多攒两帧的量（weir 里循环会停所以不需要，我们常驻所以要封顶）
      credit = Math.min(credit + perFrame, Math.max(2, perFrame * 2))
      const take = Math.min(Math.max(1, Math.floor(credit)), pending)
      credit = Math.max(0, credit - take)
      return take
    },
    reset() {
      credit = 0
    },
    get credit() {
      return credit
    },
  }
}

/** 只接受有限正数，其余用默认值 —— 宿主传进来一个字符串也不能把节奏搞成 NaN */
function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}
