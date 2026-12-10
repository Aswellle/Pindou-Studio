import { createPortal } from 'react-dom'
import { useDialogA11y } from '../hooks/useDialogA11y'
import { useScrollLock } from '../hooks/useScrollLock'

/**
 * 编辑器浮层外壳:Portal + 模态可访问性 + 背景滚动锁。
 *
 * 编辑器的四个浮层(色卡、完成、整理、二次确认)此前只写了 role="dialog",
 * 没有焦点陷阱、Escape 关闭或滚动锁 —— 键盘/读屏用户会 Tab 进被遮住的画布,
 * 触屏用户滑动浮层时背景页面跟着动。这里统一走 useDialogA11y / useScrollLock,
 * 与全站其它模态一致;栈式管理让「整理 → 二次确认」这类嵌套各归其位。
 *
 * 遮罩点击刻意不关闭:这些浮层都要显式选择(执行/取消/选色),误触空白不应
 * 丢掉进行中的选择。Escape 与关闭按钮由调用方提供。
 */
export default function EditorSheet({ open = true, onClose, label, className = '', children }) {
  useScrollLock(open)
  const { ref, dialogProps } = useDialogA11y({ open, onClose, label })
  if (!open) return null
  return createPortal(
    <div className="editor-sheet-overlay">
      <div
        ref={ref}
        {...dialogProps}
        className={`editor-sheet${className ? ` ${className}` : ''}`}
        onClick={event => event.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body
  )
}
