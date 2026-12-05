import { describe, it, expect, vi } from 'vitest'
import { signOutEverywhere } from './signOut'

/**
 * 退出登录出口的语义:global 登出失败(离线、服务器 5xx、调用本身抛错)时,
 * 本机会话仍必须被清掉 —— auth-js 2.119 起 global 登出失败不会再自动清本机。
 */

function makeClient(behaviour) {
  const calls = []
  const client = {
    auth: {
      signOut: async (options = { scope: 'global' }) => {
        const scope = options?.scope ?? 'global'
        calls.push(scope)
        return behaviour(scope)
      },
    },
  }
  return { client, calls }
}

describe('signOutEverywhere', () => {
  it('global 登出成功时不追加 local', async () => {
    const { client, calls } = makeClient(() => ({ error: null }))

    const { error } = await signOutEverywhere(client)

    expect(error).toBeNull()
    expect(calls).toEqual(['global'])
  })

  it('global 登出返回错误时补做 local,并把错误原样交回', async () => {
    const failure = new Error('Failed to fetch')
    const { client, calls } = makeClient(scope => (scope === 'global' ? { error: failure } : { error: null }))

    const { error } = await signOutEverywhere(client)

    expect(error).toBe(failure)
    expect(calls).toEqual(['global', 'local'])
  })

  it('global 登出本身抛错时同样补做 local', async () => {
    const { client, calls } = makeClient(scope => {
      if (scope === 'global') throw new TypeError('NetworkError when attempting to fetch resource.')
      return { error: null }
    })

    const { error } = await signOutEverywhere(client)

    expect(error).toBeInstanceOf(TypeError)
    expect(calls).toEqual(['global', 'local'])
  })

  it('不传 scope 的调用永远是 global(保持吊销全部会话的默认语义)', async () => {
    const seen = []
    const client = {
      auth: {
        signOut: vi.fn(async options => {
          seen.push(options)
          return { error: null }
        }),
      },
    }

    await signOutEverywhere(client)

    expect(seen).toEqual([undefined])
  })
})
