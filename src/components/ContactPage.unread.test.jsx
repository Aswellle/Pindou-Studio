import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { render, cleanup, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import i18n from '../i18n'
import ToastProvider from './Toast'
import ContactPage from './ContactPage'
import { CONTACT_READ_EVENT } from '../hooks/useContactUnread'

/**
 * 联系我们 · 已读回写:
 * 会话页加载到管理员回复后必须调用 mark_contact_thread_read,并派发
 * CONTACT_READ_EVENT 让图库悬浮按钮的未读气泡立即归零。
 * 身份口径:登录用户 = user.id;游客 = localStorage 持久 UUID。
 */

const rpcMock = vi.fn()

vi.mock('../services/supabase', () => ({
  supabase: { rpc: (...args) => rpcMock(...args) },
  toStorageUrl: () => null,
}))

const THREAD = [
  { id: 1, author: 'user', message: '你好' },
  { id: 2, author: 'admin', message: '已收到' },
]

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN')
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  rpcMock.mockReset()
})

function installRpc() {
  rpcMock.mockImplementation(async name => {
    if (name === 'get_contact_thread') return { data: THREAD, error: null }
    if (name === 'mark_contact_thread_read') return { data: null, error: null }
    return { data: null, error: null }
  })
}

function renderPage(user = null) {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={['/contact']}>
        <Routes>
          <Route path="/contact" element={<ContactPage user={user} />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>
  )
}

describe('ContactPage · 管理员回复已读', () => {
  it('游客打开会话后按 localStorage 身份标记已读并派发刷新事件', async () => {
    localStorage.setItem('contact-participant-id', 'guest-pid')
    installRpc()
    const onRead = vi.fn()
    window.addEventListener(CONTACT_READ_EVENT, onRead)

    renderPage()

    await waitFor(() =>
      expect(rpcMock).toHaveBeenCalledWith('mark_contact_thread_read', { p_participant_id: 'guest-pid' })
    )
    await waitFor(() => expect(onRead).toHaveBeenCalledTimes(1))
    window.removeEventListener(CONTACT_READ_EVENT, onRead)
  })

  it('登录用户按 user.id 标记已读,不使用游客身份', async () => {
    localStorage.setItem('contact-participant-id', 'guest-pid')
    installRpc()

    renderPage({ id: 'user-1' })

    await waitFor(() =>
      expect(rpcMock).toHaveBeenCalledWith('mark_contact_thread_read', { p_participant_id: 'user-1' })
    )
    expect(rpcMock).not.toHaveBeenCalledWith('mark_contact_thread_read', { p_participant_id: 'guest-pid' })
  })
})
