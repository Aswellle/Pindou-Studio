import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../services/supabase'

/** ContactPage 标记已读后派发,用来让未读气泡立即归零(不等下一次轮询) */
export const CONTACT_READ_EVENT = 'contact-thread-read'

/** 轮询间隔:未读提醒不是聊天,60s 足够;重新回到页面时另有即时刷新 */
const POLL_MS = 60_000

/**
 * 线程身份:登录用户用 user.id;游客用 localStorage 里的持久 UUID。
 * 游客从未打开过 /contact 时没有这个键,此时没有线程可提醒。
 */
export function contactParticipantId(user) {
  if (user?.id) return user.id
  try {
    return localStorage.getItem('contact-participant-id') || null
  } catch {
    return null
  }
}

/**
 * 联系我们未读回复数。
 *
 * 只向服务端要计数,不拉消息正文;60s 轮询 + 窗口重新获得焦点/变为可见时
 * 立即刷新。ContactPage 打开并标记已读后派发 CONTACT_READ_EVENT,这里同步刷新。
 */
export default function useContactUnread(user) {
  const [count, setCount] = useState(0)
  const userId = user?.id || null
  // 并发请求只让最后一次的结果落地:焦点刷新与轮询可能重叠
  const seqRef = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current
    const participantId = userId || contactParticipantId(null)
    if (!supabase || !participantId) {
      if (seq === seqRef.current) setCount(0)
      return
    }
    try {
      const { data, error } = await supabase.rpc('contact_unread_count', {
        p_participant_id: participantId,
      })
      if (error || seq !== seqRef.current) return
      setCount(Math.max(0, Number(data) || 0))
    } catch {
      /* 静默:未读提醒失败不影响站点使用 */
    }
  }, [userId])

  useEffect(() => {
    setCount(0)
    refresh()
    const timer = setInterval(refresh, POLL_MS)
    const onFocus = () => refresh()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener(CONTACT_READ_EVENT, refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener(CONTACT_READ_EVENT, refresh)
    }
  }, [refresh])

  return count
}
