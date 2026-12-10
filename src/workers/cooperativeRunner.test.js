// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { JobCancelled, runCooperatively } from './cooperativeRunner.js'

function* countingSteps(total) {
  let sum = 0
  for (let value = 0; value < total; value += 1) {
    sum += value
    yield value
  }
  return sum
}

const tick = () => new Promise(resolve => setImmediate(resolve))

describe('runCooperatively', () => {
  it('跑完后返回 generator 的 return 值', async () => {
    const result = await runCooperatively(countingSteps(10), { budgetMs: 1e9 })
    expect(result).toBe(45)
  })

  it('在时间预算内的短任务一气跑完,中途不让出事件循环', async () => {
    const order = []
    const result = await runCooperatively(countingSteps(1000), { budgetMs: 1e9 })
    // await 之后另一个宏任务还没轮到:整个过程没有发生过让出。
    expect(result).toBe(499500)
    expect(order).toEqual([])
    setImmediate(() => order.push('other task'))
    await tick()
    expect(order).toEqual(['other task'])
  })

  it('时间预算用尽后让出宏任务,其他任务得以在检查点之间执行', async () => {
    const order = []
    // 预算为 0:每个检查点都让出。
    const pending = runCooperatively(countingSteps(50), { budgetMs: 0 })
    order.push('scheduled')
    setImmediate(() => order.push('other task'))
    const result = await pending
    expect(result).toBe(1225)
    expect(order).toEqual(['scheduled', 'other task'])
  })

  it('isCancelled 为真时以 JobCancelled 结束,并关闭 generator 释放它持有的引用', async () => {
    let closed = false
    let released = null
    const steps = (function* () {
      const bigBuffer = new Float32Array(4)
      try {
        yield 1
        yield 2
        yield 3
        return 'unreachable'
      } finally {
        closed = true
        released = bigBuffer
        bigBuffer.fill(0)
      }
    })()
    let checks = 0
    const pending = runCooperatively(steps, {
      isCancelled: () => {
        checks += 1
        return checks >= 3
      },
      budgetMs: 1e9,
    })
    await expect(pending).rejects.toBeInstanceOf(JobCancelled)
    expect(closed).toBe(true)
    expect(Array.from(released)).toEqual([0, 0, 0, 0])
    // 已关闭的 generator 再推进不会继续执行。
    expect(steps.next()).toEqual({ value: undefined, done: true })
  })

  it('开始前就已取消的任务不会执行任何一步', async () => {
    let ran = false
    const steps = (function* () {
      ran = true
      yield
    })()
    await expect(runCooperatively(steps, { isCancelled: () => true, budgetMs: 1e9 })).rejects.toBeInstanceOf(
      JobCancelled
    )
    expect(ran).toBe(false)
  })

  it('让出期间被取消:恢复后不再执行下一个检查点', async () => {
    let cancelled = false
    const executed = []
    const pending = runCooperatively(
      (function* () {
        for (let i = 0; i < 20; i += 1) {
          executed.push(i)
          yield i
        }
        return 'done'
      })(),
      {
        budgetMs: 0,
        isCancelled: () => cancelled,
        yieldToEventLoop: async () => {
          // 模拟让出期间主线程的 CANCEL 消息被处理。
          if (executed.length === 3) cancelled = true
        },
      }
    )
    await expect(pending).rejects.toBeInstanceOf(JobCancelled)
    expect(executed).toEqual([0, 1, 2])
  })

  it('算法自身抛出的错误原样透传,同时关闭 generator', async () => {
    let closed = false
    const steps = (function* () {
      try {
        yield 1
        throw new RangeError('boom')
      } finally {
        closed = true
      }
    })()
    const pending = runCooperatively(steps, { budgetMs: 1e9 })
    await expect(pending).rejects.toThrow('boom')
    expect(closed).toBe(true)
  })

  it('让出期间算法抛错不会留下悬挂的等待', async () => {
    const steps = (function* () {
      yield 1
      throw new TypeError('late failure')
    })()
    await expect(runCooperatively(steps, { budgetMs: 0 })).rejects.toThrow('late failure')
  })
})
