import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import useContactUnread, { CONTACT_READ_EVENT } from './useContactUnread'

const rpcMock = vi.fn()

vi.mock('../services/supabase', () => ({
  supabase: {
    rpc: (...args) => rpcMock(...args),
  },
}))

beforeEach(() => {
  localStorage.clear()
  rpcMock.mockReset()
  rpcMock.mockResolvedValue({ data: 0, error: null })
})

afterEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
})

describe('useContactUnread · 联系我们未读计数', () => {
  it('游客使用 localStorage 里的参与身份查询未读数', async () => {
    localStorage.setItem('contact-participant-id', 'guest-pid')
    rpcMock.mockResolvedValue({ data: 3, error: null })

    const { result } = renderHook(() => useContactUnread(null))

    await waitFor(() => expect(result.current).toBe(3))
    expect(rpcMock).toHaveBeenCalledWith('contact_unread_count', { p_participant_id: 'guest-pid' })
  })

  it('登录用户用 user.id 查询,不读取游客身份', async () => {
    localStorage.setItem('contact-participant-id', 'guest-pid')
    rpcMock.mockResolvedValue({ data: 1, error: null })

    const { result } = renderHook(() => useContactUnread({ id: 'user-1' }))

    await waitFor(() => expect(result.current).toBe(1))
    expect(rpcMock).toHaveBeenCalledWith('contact_unread_count', { p_participant_id: 'user-1' })
  })

  it('从未联系过的游客没有身份时不发请求,计数为 0', async () => {
    const { result } = renderHook(() => useContactUnread(null))
    await waitFor(() => expect(result.current).toBe(0))
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('服务端报错时静默保持 0,不抛异常', async () => {
    localStorage.setItem('contact-participant-id', 'guest-pid')
    rpcMock.mockResolvedValue({ data: null, error: { message: 'not authorized' } })

    const { result } = renderHook(() => useContactUnread(null))
    await waitFor(() => expect(rpcMock).toHaveBeenCalledTimes(1))
    expect(result.current).toBe(0)
  })

  it('收到已读事件后立即刷新计数,气泡归零', async () => {
    localStorage.setItem('contact-participant-id', 'guest-pid')
    rpcMock.mockResolvedValueOnce({ data: 2, error: null })
    const { result } = renderHook(() => useContactUnread(null))
    await waitFor(() => expect(result.current).toBe(2))

    rpcMock.mockResolvedValueOnce({ data: 0, error: null })
    await act(async () => {
      window.dispatchEvent(new Event(CONTACT_READ_EVENT))
    })
    await waitFor(() => expect(result.current).toBe(0))
  })
})
