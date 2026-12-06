/**
 * 分块驱动器:让 generator 形式的算法在 Worker 里按时间预算让出事件循环,
 * 并在每个让出点响应取消。
 *
 * Worker 里的长同步循环不会因为主线程发来 CANCEL 就自动中断 —— 取消消息要等
 * 事件循环空闲才会被处理。像素引擎的每个阶段都在行 / 格子块之间 yield,这里
 * 按**墙钟时间**决定是否真的让出:连续执行满 budgetMs 才 await 一个宏任务。
 * 因此让出开销与检查点密度无关,取消延迟的上界是“一个时间预算 + 一个检查点”。
 *
 * 不依赖 DOM;算法 generator 只通过 isCancelled 探针感知取消。
 */

export class JobCancelled extends Error {
  constructor() {
    super('CANCELLED')
    this.name = 'JobCancelled'
  }
}

/** 连续执行的时间预算(毫秒)。桌面端约等于 1–2 帧,移动端仍远低于一次点击的感知延迟。 */
export const COOPERATIVE_BUDGET_MS = 12

const now = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()

// 浏览器里用 MessageChannel 让出:它的消息不受 setTimeout 嵌套层的 4ms 下限约束,
// 让出更便宜。多个任务交错等待时按先进先出逐个放行,不会互相覆盖回调。
// 通道在第一次让出时才创建,只走 photo 路径的脚本不会多出一个常驻端口。
let channel = null
const waiting = []

function requestBrowserMacrotask(resolve) {
  if (typeof MessageChannel !== 'function') {
    setTimeout(resolve, 0)
    return
  }
  if (!channel) {
    channel = new MessageChannel()
    channel.port1.onmessage = () => {
      const next = waiting.shift()
      if (next) next()
    }
  }
  waiting.push(resolve)
  channel.port2.postMessage(0)
}

function nextMacrotask() {
  // Node 没有 4ms 下限:setImmediate 更直接,也不会留下让进程无法退出的端口。
  if (typeof setImmediate === 'function') return new Promise(resolve => setImmediate(resolve))
  return new Promise(requestBrowserMacrotask)
}

/**
 * 跑完一个算法 generator 并返回它的 return 值。
 * isCancelled() 为真时立即以 JobCancelled 结束,并关闭 generator,让它内部
 * 持有的大 buffer 引用随之释放;算法自身抛出的错误原样透传。
 */
export async function runCooperatively(
  steps,
  { isCancelled = () => false, budgetMs = COOPERATIVE_BUDGET_MS, yieldToEventLoop = nextMacrotask } = {}
) {
  let deadline = now() + budgetMs
  try {
    for (;;) {
      if (isCancelled()) throw new JobCancelled()
      const step = steps.next()
      if (step.done) return step.value
      if (now() >= deadline) {
        await yieldToEventLoop()
        deadline = now() + budgetMs
      }
    }
  } catch (error) {
    steps.return()
    throw error
  }
}
