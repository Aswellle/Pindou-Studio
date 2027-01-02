/*
 * ContactMessages 组件测试:首屏拉取与「加载更早消息」的键集翻页。
 *
 * 断言点是 RPC 的入参形状 —— 旧实现只传 p_limit,旧会话被新留言挤出 200 条窗口后
 * 就再也看不到;修复后必须带 (p_before_created_at, p_before_id) 游标向前翻页。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react'
import i18n from '../i18n'
import ToastProvider from './Toast'

const rpc = vi.fn()

vi.mock('../services/supabase', () => ({
  supabase: {
    rpc: (...args) => rpc(...args),
    from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }),
  },
  toStorageUrl: url => url,
}))

const { default: ContactMessages } = await import('./ContactMessages')

const row = (id, participantId, createdAt) => ({
  id,
  participant_id: participantId,
  email: '',
  author: 'user',
  message: `留言 ${id}`,
  created_at: createdAt,
})

const BASE = Date.parse('2026-12-20T12:00:00Z')
const at = minutesAgo => new Date(BASE - minutesAgo * 60000).toISOString()

const renderPanel = () =>
  render(
    <ToastProvider>
      <ContactMessages />
    </ToastProvider>
  )

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
  rpc.mockReset()
})

afterEach(cleanup)

describe('ContactMessages 分页', () => {
  it('首屏只按 p_limit 拉最新一页', async () => {
    rpc.mockResolvedValue({ data: [row(2, 'p1', at(1)), row(1, 'p1', at(2))], error: null })
    renderPanel()

    await waitFor(() => expect(screen.getByText('留言 1')).toBeTruthy())
    expect(rpc).toHaveBeenCalledWith('admin_list_contact_messages', { p_limit: 200 })
    // 不足一页说明没有更早的消息,不显示翻页入口
    expect(screen.queryByText('加载更早消息')).toBeNull()
  })

  it('首屏满页时按最旧一行的游标加载更早消息', async () => {
    // 199 条最新留言 + 1 条最旧留言 = 满页,最旧一行的 (created_at, id) 成为游标
    const latest = Array.from({ length: 199 }, (_, i) => row(200 - i, 'p-latest', at(i)))
    const oldest = row(1, 'p-old', at(199))
    const page = [...latest, oldest]

    rpc.mockImplementation(async (name, args) => {
      if (name !== 'admin_list_contact_messages') return { data: null, error: null }
      if (args.p_before_created_at) return { data: [row(0, 'p-ancient', at(500))], error: null }
      return { data: page, error: null }
    })

    renderPanel()
    const olderBtn = await waitFor(() => screen.getByText('加载更早消息'))

    fireEvent.click(olderBtn)

    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith('admin_list_contact_messages', {
        p_limit: 200,
        p_before_created_at: oldest.created_at,
        p_before_id: 1,
      })
    )
    // 更早页里的会话渲染出来,且仍在「加载更早消息」而不是被首屏挤掉
    await waitFor(() => expect(screen.getByText('留言 0')).toBeTruthy())
  })

  // 前端先上线、0050 还没应用时后端仍是 1 参签名,游标调用会报找不到函数
  it('后端仍是旧签名时只收起入口,不弹错误', async () => {
    const page = Array.from({ length: 200 }, (_, i) => row(200 - i, 'p-latest', at(i)))

    rpc.mockImplementation(async (name, args) => {
      if (name !== 'admin_list_contact_messages') return { data: null, error: null }
      if (args.p_before_created_at) {
        return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
      }
      return { data: page, error: null }
    })

    renderPanel()
    fireEvent.click(await waitFor(() => screen.getByText('加载更早消息')))

    await waitFor(() => expect(screen.queryByText('加载更早消息')).toBeNull())
    expect(screen.queryByText(/Could not find the function/)).toBeNull()
  })
})
