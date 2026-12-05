import { useState } from 'react'
import { createPortal } from 'react-dom'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, createEvent } from '@testing-library/react'
import { useDialogA11y, getTabbables, __resetDialogStack } from './useDialogA11y'

/**
 * 浮层可访问性契约(规格 08 §5)。
 *
 * 覆盖四件事,每件都对应一个此前真实缺失的能力:
 *   - role/aria-modal 属性(读屏识别浮层边界);
 *   - Escape 关闭,且**只有栈顶浮层**响应(导出面板 + 确认框不会一起关);
 *   - 焦点进入容器、关闭后还给触发控件;
 *   - Tab 只在栈顶模态浮层内循环(aria-modal 拦不住键盘焦点),嵌套浮层不互相抢占。
 */

function Dialog({
  open,
  onClose,
  label = '测试浮层',
  disabled,
  modal,
  dismissible,
  children,
  testId = 'dialog',
}) {
  const { ref, dialogProps } = useDialogA11y({ open, onClose, label, disabled, modal, dismissible })
  if (!open) return null
  return (
    <div ref={ref} {...dialogProps} data-testid={testId}>
      {children ?? <button type="button">内部按钮</button>}
    </div>
  )
}

beforeEach(() => {
  __resetDialogStack()
})

afterEach(() => {
  cleanup()
  __resetDialogStack()
})

describe('useDialogA11y', () => {
  it('展开 role / aria-modal / aria-label / tabIndex', () => {
    render(<Dialog open onClose={() => {}} />)
    const dialog = screen.getByTestId('dialog')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-label')).toBe('测试浮层')
    expect(dialog.getAttribute('tabindex')).toBe('-1')
  })

  it('modal=false 时不标 aria-modal(桌面锚定浮层不阻断其余内容)', () => {
    render(<Dialog open onClose={() => {}} modal={false} />)
    const dialog = screen.getByTestId('dialog')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.hasAttribute('aria-modal')).toBe(false)
  })

  it('支持 alertdialog 角色', () => {
    function Alert({ onClose }) {
      const { ref, dialogProps } = useDialogA11y({
        open: true,
        onClose,
        role: 'alertdialog',
        label: '确认删除',
      })
      return <div ref={ref} {...dialogProps} data-testid="alert" />
    }
    render(<Alert onClose={() => {}} />)
    expect(screen.getByTestId('alert').getAttribute('role')).toBe('alertdialog')
  })

  it('Escape 触发 onClose', () => {
    const onClose = vi.fn()
    render(<Dialog open onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('非 Escape 键不关闭', () => {
    const onClose = vi.fn()
    render(<Dialog open onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('disabled 时不响应 Escape(如导出进行中)', () => {
    const onClose = vi.fn()
    render(<Dialog open onClose={onClose} disabled />)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('dismissible=false 时 Escape 不关闭(危险确认必须显式选择)', () => {
    const onClose = vi.fn()
    render(<Dialog open onClose={onClose} dismissible={false} />)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('不可关闭的栈顶浮层会挡住下层的 Escape', () => {
    const outerClose = vi.fn()
    const innerClose = vi.fn()
    render(
      <>
        <Dialog open onClose={outerClose} label="外层" />
        <Dialog open onClose={innerClose} label="内层" dismissible={false} />
      </>
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(innerClose).not.toHaveBeenCalled()
    expect(outerClose).not.toHaveBeenCalled()
  })

  it('输入法组合态下的 Escape 不关闭浮层(取消候选词,不是关窗)', () => {
    // 中文拼音输入时 Esc 用于撤销候选词。浏览器在组合期间仍派发 keydown,
    // 若不排除 isComposing,用户想取消输入却把整个浮层关掉。
    const onClose = vi.fn()
    render(<Dialog open onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Escape', isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('keyCode 229(部分输入法的组合态信号)同样不关闭', () => {
    const onClose = vi.fn()
    render(<Dialog open onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Escape', keyCode: 229 })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('组合结束后再按 Escape 恢复正常关闭', () => {
    const onClose = vi.fn()
    render(<Dialog open onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Escape', isComposing: true })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('两层浮层叠加时只有栈顶响应 Escape', () => {
    const outerClose = vi.fn()
    const innerClose = vi.fn()
    render(
      <>
        <Dialog open onClose={outerClose} label="外层" />
        <Dialog open onClose={innerClose} label="内层" />
      </>
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(innerClose).toHaveBeenCalledTimes(1)
    expect(outerClose).not.toHaveBeenCalled()
  })

  it('栈顶关闭后,下一次 Escape 由剩下的浮层响应', () => {
    const outerClose = vi.fn()
    const innerClose = vi.fn()
    const { rerender } = render(
      <>
        <Dialog open onClose={outerClose} label="外层" />
        <Dialog open onClose={innerClose} label="内层" />
      </>
    )
    rerender(
      <>
        <Dialog open onClose={outerClose} label="外层" />
        <Dialog open={false} onClose={innerClose} label="内层" />
      </>
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(outerClose).toHaveBeenCalledTimes(1)
  })

  it('打开时焦点进入容器,关闭后还给触发控件', () => {
    const trigger = document.createElement('button')
    trigger.textContent = '打开'
    document.body.appendChild(trigger)
    trigger.focus()

    const { rerender } = render(<Dialog open={false} onClose={() => {}} />)
    expect(document.activeElement).toBe(trigger)

    rerender(<Dialog open onClose={() => {}} />)
    expect(document.activeElement).toBe(screen.getByTestId('dialog'))

    rerender(<Dialog open={false} onClose={() => {}} />)
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('触发控件已从文档移除时不抛错', () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()

    const { rerender } = render(<Dialog open={false} onClose={() => {}} />)
    rerender(<Dialog open onClose={() => {}} />)
    trigger.remove()
    expect(() => rerender(<Dialog open={false} onClose={() => {}} />)).not.toThrow()
  })

  it('容器内已有 autoFocus 元素时不抢焦点', () => {
    function WithAutoFocus({ open }) {
      const { ref, dialogProps } = useDialogA11y({ open, onClose: () => {}, label: '带输入框' })
      if (!open) return null
      return (
        <div ref={ref} {...dialogProps} data-testid="dialog">
          <input autoFocus data-testid="input" />
        </div>
      )
    }
    const { rerender } = render(<WithAutoFocus open={false} />)
    rerender(<WithAutoFocus open />)
    expect(document.activeElement).toBe(screen.getByTestId('input'))
  })
})

/**
 * jsdom 不执行 Tab 的默认行为(移动焦点),所以 pressTab 只派发 keydown:
 * 返回 true = 循环逻辑接管了这次按键(preventDefault 并自己移动焦点),
 * 返回 false = 交给浏览器按默认顺序走。
 */
function pressTab(shiftKey = false) {
  const event = createEvent.keyDown(document.activeElement, { key: 'Tab', shiftKey })
  fireEvent(document.activeElement, event)
  return event.defaultPrevented
}

function TwoButtons() {
  return (
    <>
      <button type="button">甲</button>
      <button type="button">乙</button>
    </>
  )
}

describe('Tab 循环(栈感知)', () => {
  it('首尾控件上按 Tab 绕回浮层内,其余交给浏览器', () => {
    render(
      <Dialog open onClose={() => {}}>
        <TwoButtons />
      </Dialog>
    )
    const [a, b] = [screen.getByText('甲'), screen.getByText('乙')]

    a.focus()
    expect(pressTab(true)).toBe(true)
    expect(document.activeElement).toBe(b)

    expect(pressTab()).toBe(true)
    expect(document.activeElement).toBe(a)

    expect(pressTab()).toBe(false)
    expect(document.activeElement).toBe(a)
  })

  it('焦点在容器上时 Tab 进首个控件,Shift+Tab 进最后一个', () => {
    render(
      <Dialog open onClose={() => {}}>
        <TwoButtons />
      </Dialog>
    )
    const dialog = screen.getByTestId('dialog')
    expect(document.activeElement).toBe(dialog)
    pressTab()
    expect(document.activeElement).toBe(screen.getByText('甲'))

    dialog.focus()
    pressTab(true)
    expect(document.activeElement).toBe(screen.getByText('乙'))
  })

  it('焦点跑到背景里时,Tab 把用户带回浮层', () => {
    render(
      <>
        <button type="button">背景甲</button>
        <Dialog open onClose={() => {}}>
          <TwoButtons />
        </Dialog>
        <button type="button">背景乙</button>
      </>
    )
    screen.getByText('背景乙').focus()
    expect(pressTab()).toBe(true)
    expect(document.activeElement).toBe(screen.getByText('甲'))

    screen.getByText('背景甲').focus()
    expect(pressTab(true)).toBe(true)
    expect(document.activeElement).toBe(screen.getByText('乙'))
  })

  it('禁用、隐藏、inert 与 tabindex=-1 的控件不参与循环', () => {
    render(
      <Dialog open onClose={() => {}}>
        <button type="button" disabled>
          禁用
        </button>
        <button type="button" style={{ display: 'none' }}>
          不占位
        </button>
        <button type="button" hidden>
          hidden 属性
        </button>
        <div tabIndex={-1}>程序化容器</div>
        <div inert="">
          <button type="button">inert 里</button>
        </div>
        <button type="button">可见</button>
      </Dialog>
    )
    expect(getTabbables(screen.getByTestId('dialog'))).toEqual([screen.getByText('可见')])
    expect(pressTab()).toBe(true)
    expect(document.activeElement).toBe(screen.getByText('可见'))
  })

  it('没有任何可 Tab 控件时,焦点留在容器上不漏到背景', () => {
    render(
      <>
        <button type="button">背景</button>
        <Dialog open onClose={() => {}}>
          只有一段说明文字
        </Dialog>
      </>
    )
    screen.getByText('背景').focus()
    expect(pressTab()).toBe(true)
    expect(document.activeElement).toBe(screen.getByTestId('dialog'))
  })

  it('modal=false 的浮层在栈顶时不圈住 Tab', () => {
    render(
      <>
        <button type="button">背景</button>
        <Dialog open onClose={() => {}} modal={false}>
          <TwoButtons />
        </Dialog>
      </>
    )
    screen.getByText('背景').focus()
    expect(pressTab()).toBe(false)
    expect(document.activeElement).toBe(screen.getByText('背景'))
  })

  it('浮层开着时 modal 从 true 变 false,循环随之放开', () => {
    const { rerender } = render(
      <>
        <button type="button">背景</button>
        <Dialog open onClose={() => {}}>
          <TwoButtons />
        </Dialog>
      </>
    )
    rerender(
      <>
        <button type="button">背景</button>
        <Dialog open onClose={() => {}} modal={false}>
          <TwoButtons />
        </Dialog>
      </>
    )
    screen.getByText('背景').focus()
    expect(pressTab()).toBe(false)
  })

  it('兜底:浮层里挡掉 keydown 冒泡时,Tab 带出去的焦点在 focusin 阶段拉回', () => {
    render(
      <>
        <button type="button">背景</button>
        <Dialog open onClose={() => {}}>
          <button type="button">甲</button>
          <button type="button" onKeyDown={e => e.stopPropagation()}>
            乙
          </button>
        </Dialog>
      </>
    )
    const b = screen.getByText('乙')
    b.focus()
    expect(pressTab()).toBe(false)
    // 浏览器默认行为把焦点移到了浮层外(模拟 Tab 落到背景控件上)
    screen.getByText('背景').focus()
    expect(document.activeElement).toBe(screen.getByText('甲'))
  })

  it('不是 Tab 触发的焦点移动不干预(应用代码显式 focus 到别处就留在别处)', () => {
    render(
      <>
        <button type="button">背景</button>
        <Dialog open onClose={() => {}}>
          <TwoButtons />
        </Dialog>
      </>
    )
    screen.getByText('背景').focus()
    expect(document.activeElement).toBe(screen.getByText('背景'))
  })

  describe('浮层里有 autoFocus', () => {
    // 保存对话框、各删除确认框都带 autoFocus:焦点在 layout 阶段就被挪进浮层,早于 hook 的
    // effect。此时读到的 activeElement 是浮层里的控件,不能当成触发控件(否则关闭后无处可还)。
    function Prompt({ open, onClose, children, testId }) {
      return (
        <Dialog open={open} onClose={onClose} testId={testId}>
          {children}
        </Dialog>
      )
    }

    it('靠 open 切换的浮层:关闭后焦点回到打开前的控件', () => {
      const tree = open => (
        <>
          <button type="button">保存作品</button>
          <Prompt open={open} onClose={() => {}}>
            <input autoFocus data-testid="name" />
          </Prompt>
        </>
      )
      const { rerender } = render(tree(false))
      const trigger = screen.getByText('保存作品')
      trigger.focus()
      rerender(tree(true))
      expect(document.activeElement).toBe(screen.getByTestId('name'))

      rerender(tree(false))
      expect(document.activeElement).toBe(trigger)
    })

    it('条件挂载的浮层(hook 与 autoFocus 同一次提交):同样能还原', () => {
      const tree = open => (
        <>
          <button type="button">退出登录</button>
          {open && (
            <Prompt open onClose={() => {}}>
              <button type="button" autoFocus>
                取消
              </button>
            </Prompt>
          )}
        </>
      )
      const { rerender } = render(tree(false))
      const trigger = screen.getByText('退出登录')
      trigger.focus()
      rerender(tree(true))
      expect(document.activeElement).toBe(screen.getByText('取消'))

      rerender(tree(false))
      expect(document.activeElement).toBe(trigger)
    })

    it('嵌套时回到外层浮层里的触发控件', () => {
      function Outer() {
        const [confirming, setConfirming] = useState(false)
        return (
          <Dialog open onClose={() => {}} testId="outer">
            <button type="button" onClick={() => setConfirming(true)}>
              删除
            </button>
            {confirming && (
              <Prompt open onClose={() => setConfirming(false)} testId="confirm">
                <button type="button" autoFocus onClick={() => setConfirming(false)}>
                  取消
                </button>
              </Prompt>
            )}
          </Dialog>
        )
      }
      render(<Outer />)
      const trigger = screen.getByText('删除')
      trigger.focus()
      fireEvent.click(trigger)
      expect(document.activeElement).toBe(screen.getByText('取消'))

      fireEvent.click(screen.getByText('取消'))
      expect(screen.queryByTestId('confirm')).toBeNull()
      expect(document.activeElement).toBe(trigger)
    })
  })

  describe('兄弟节点嵌套(导出面板 + 确认框的 DOM 形态)', () => {
    function ExportLike() {
      const [confirming, setConfirming] = useState(false)
      return (
        <>
          {createPortal(
            <div className="modal-overlay">
              <Dialog testId="panel" open onClose={() => {}}>
                <button type="button">导出 PNG</button>
                <button type="button" onClick={() => setConfirming(true)}>
                  开始导出
                </button>
              </Dialog>
            </div>,
            document.body
          )}
          {confirming &&
            createPortal(
              <div className="modal-overlay">
                <Dialog testId="confirm" open onClose={() => setConfirming(false)}>
                  <button type="button" onClick={() => setConfirming(false)}>
                    取消
                  </button>
                  <button type="button" onClick={() => setConfirming(false)}>
                    确定
                  </button>
                </Dialog>
              </div>,
              document.body
            )}
        </>
      )
    }

    it('循环范围跟着栈顶走:确认框打开时只在其内循环,关闭后回到外层', () => {
      render(<ExportLike />)
      const start = screen.getByText('开始导出')
      start.focus()
      fireEvent.click(start)

      const [cancel, ok] = [screen.getByText('取消'), screen.getByText('确定')]
      expect(document.activeElement).toBe(screen.getByTestId('confirm'))
      pressTab()
      expect(document.activeElement).toBe(cancel)

      // 焦点被挪到外层面板的控件上,Tab 仍然回到确认框
      screen.getByText('导出 PNG').focus()
      expect(pressTab()).toBe(true)
      expect(document.activeElement).toBe(cancel)

      expect(pressTab()).toBe(false)
      expect(document.activeElement).toBe(cancel)
      ok.focus()
      expect(pressTab()).toBe(true)
      expect(document.activeElement).toBe(cancel)

      fireEvent.click(cancel)
      expect(screen.queryByTestId('confirm')).toBeNull()
      expect(document.activeElement).toBe(start)

      start.focus()
      expect(pressTab()).toBe(true)
      expect(document.activeElement).toBe(screen.getByText('导出 PNG'))
    })
  })

  describe('焦点还原', () => {
    it('关闭前应用已把焦点移到别处时不抢回', () => {
      const tree = open => (
        <>
          <button type="button">触发</button>
          <button type="button">别处</button>
          <Dialog open={open} onClose={() => {}} />
        </>
      )
      const { rerender } = render(tree(false))
      screen.getByText('触发').focus()
      rerender(tree(true))
      expect(document.activeElement).toBe(screen.getByTestId('dialog'))

      screen.getByText('别处').focus()
      rerender(tree(false))
      expect(document.activeElement).toBe(screen.getByText('别处'))
    })

    it('触发控件已卸载时退到最近的可聚焦祖先', () => {
      // 列表项里点「删除我」弹出确认;确认后列表项随确认框一起消失
      function List() {
        const [confirming, setConfirming] = useState(false)
        const [itemVisible, setItemVisible] = useState(true)
        const remove = () => {
          setItemVisible(false)
          setConfirming(false)
        }
        return (
          <section tabIndex={-1} data-testid="list">
            {itemVisible && <button type="button">留着</button>}
            {itemVisible && (
              <button type="button" onClick={() => setConfirming(true)}>
                删除我
              </button>
            )}
            <Dialog open={confirming} onClose={remove}>
              <button type="button" onClick={remove}>
                确认删除
              </button>
            </Dialog>
          </section>
        )
      }
      render(<List />)
      const trigger = screen.getByText('删除我')
      trigger.focus()
      fireEvent.click(trigger)
      expect(document.activeElement).toBe(screen.getByTestId('dialog'))

      fireEvent.click(screen.getByText('确认删除'))
      expect(screen.queryByText('删除我')).toBeNull()
      expect(document.activeElement).toBe(screen.getByTestId('list'))
    })

    it('外层与内层一起关闭时,焦点回到外层的触发控件', () => {
      // 两种渲染顺序各测一遍:内层先清理时走自然路径;
      // 外层先清理时它已不是栈顶,要靠下层把还原目标交给上层,否则焦点丢在 body 上
      const buildPanel = innerFirst => {
        function Panel({ open, confirming }) {
          const panel = createPortal(
            <Dialog testId="panel" open={open} onClose={() => {}}>
              <button type="button">打开确认</button>
            </Dialog>,
            document.body
          )
          const confirm = createPortal(
            <Dialog testId="confirm" open={open && confirming} onClose={() => {}}>
              <button type="button">全部关闭</button>
            </Dialog>,
            document.body
          )
          return <>{innerFirst ? [confirm, panel] : [panel, confirm]}</>
        }
        return Panel
      }

      for (const innerFirst of [true, false]) {
        cleanup()
        __resetDialogStack()
        const Panel = buildPanel(innerFirst)
        const tree = state => (
          <>
            <button type="button">打开面板</button>
            <Panel open={state.open} confirming={state.confirming} />
          </>
        )
        const closed = { open: false, confirming: false }
        const { rerender } = render(tree(closed))
        const openPanel = screen.getByText('打开面板')
        openPanel.focus()
        rerender(tree({ open: true, confirming: false }))
        const ask = screen.getByText('打开确认')
        ask.focus()
        rerender(tree({ open: true, confirming: true }))
        expect(document.activeElement).toBe(screen.getByTestId('confirm'))

        rerender(tree(closed))
        expect(screen.queryByTestId('panel')).toBeNull()
        expect(document.activeElement).toBe(openPanel)
      }
    })
  })
})
