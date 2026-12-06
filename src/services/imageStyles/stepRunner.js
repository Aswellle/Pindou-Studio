/**
 * 算法 generator 的同步驱动器。
 *
 * 像素引擎的每个长循环都写成 generator,在行 / 格子块之间 yield。这里把一个
 * generator 一次跑完并交回 return 值:测试、Golden 与非 Worker 调用方用这个同步
 * 入口,Worker 则用分块驱动器按时间预算让出事件循环。两种驱动走同一段算法代码。
 */
export function drainSteps(steps) {
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}
