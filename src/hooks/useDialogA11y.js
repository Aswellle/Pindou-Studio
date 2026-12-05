/**
 * useDialogA11y — 模态浮层的可访问性契约(规格 08 §5)。
 *
 * 规格要求:`role="dialog"`、`aria-modal="true"`、可访问标题、可预期的焦点管理、
 * Escape 关闭、关闭后焦点返回触发控件。此前只有 BrandSwitchDialog /
 * ReplaceColorDialog / MyBeadsPage 手工写了 role 与 aria-modal,其余浮层全裸,
 * 且没有任何一处处理 Escape —— 键盘用户与读屏用户都无法确认浮层边界。
 *
 * 本 hook 把这几件事收在一处,避免每个浮层各写一遍(再各漏一遍):
 *   1. `dialogProps` —— 直接展开到浮层根元素上(role / aria-modal / aria-label / tabIndex);
 *   2. Escape 关闭 —— 文档级监听,配合栈只让**最后打开**的浮层响应,
 *      避免「导出面板 + 其确认框」一次按键两层一起关;
 *   3. 焦点管理 —— 打开时焦点落在容器本身(**不是**首个输入框,否则移动端
 *      立刻唤起键盘,与浮层收缩动画竞争,正是规格 08 §5 警告的 autoFocus 问题),
 *      关闭时还给打开前的触发控件;
 *   4. Tab 循环 —— 栈感知:循环范围是**栈顶的模态浮层**。`aria-modal` 只影响辅助
 *      技术,不阻止焦点移动,光靠它键盘用户会 Tab 进被遮住的背景里。
 *
 * 栈感知怎么化解「嵌套浮层互相抢占」:ExportPanel 的确认框在 DOM 上是外层遮罩的
 * 兄弟节点,不是子节点。它自己也走本 hook,打开即入栈成为新的栈顶,循环范围随之切到
 * 确认框;关闭后退回外层。所以每个浮层都不必自己硬 trap,也不会把人困在外层。
 * `modal: false` 的浮层(桌面锚定面板)在栈顶时不循环 —— 用户要边操作边看结果。
 *
 * 循环分两步:先按边界处理(首/尾控件上按 Tab 直接绕回);再兜底一层 —— 浮层里若有人
 * 对 keydown 调 stopPropagation、或控件顺序算得不准,焦点因 Tab 落到浮层外时在
 * focusin 阶段拉回。不是由 Tab 触发的焦点移动(应用代码显式 focus)不干预。
 *
 * 焦点还原比「无条件还给触发控件」严:只在该浮层仍是栈顶、且焦点还在浮层里(或已掉到
 * body)时还原 —— 关闭前应用已经把焦点移到别处(跳转、显式 focus)时不抢回来。
 * 触发控件已卸载时退到它最近的可聚焦祖先;下层浮层先于上层关闭时,把自己的还原目标
 * 交给上层(它的触发控件多半在下层浮层里,会一起消失)。
 * 浮层里有 autoFocus 时(桌面端保存对话框、各删除确认框),焦点在 React 的 layout 阶段
 * 就被挪进了浮层,早于本 hook 的 effect —— 此时读到的 activeElement 已不是触发控件。
 * 所以打开时若发现焦点已在浮层里,顺着最近的 focusin 记录往回找浮层外的那个焦点。
 */

import { useEffect, useRef } from 'react'

// 已打开的浮层,按挂载顺序入栈;只有栈顶的浮层响应 Escape,只有栈顶的模态浮层圈住 Tab
const stack = []

// 最近几次 focusin 的目标(新的在后)。模块加载即开始记录:带 autoFocus 的浮层多是条件挂载的,
// 等 hook 实例挂上监听再记就晚了。
const FOCUS_TRAIL_SIZE = 8
const focusTrail = []

function trackFocus(e) {
  if (e.target === document.body || focusTrail[focusTrail.length - 1] === e.target) return
  focusTrail.push(e.target)
  if (focusTrail.length > FOCUS_TRAIL_SIZE) focusTrail.shift()
}

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', trackFocus, true)
}

/**
 * 打开浮层时的触发控件。焦点已在浮层里(autoFocus 抢先),就往回找最近一次落在浮层外的
 * 焦点;找不到返回 null(没有可还原的对象)。
 */
function triggerOf(node) {
  const active = document.activeElement
  if (!node?.contains(active)) return active
  for (let i = focusTrail.length - 1; i >= 0; i--) {
    if (!node.contains(focusTrail[i])) return focusTrail[i]
  }
  return null
}

const NATIVELY_FOCUSABLE =
  'a[href],area[href],button,input,select,textarea,iframe,summary,audio[controls],video[controls],[contenteditable]'

/** tabindex 属性的值;没写属性返回 null(是否可聚焦要看元素本身)。`tabindex="abc"` 按 HTML 规范视为 0。 */
function explicitTabIndex(el) {
  const attr = el.getAttribute('tabindex')
  if (attr === null) return null
  const value = Number.parseInt(attr, 10)
  return Number.isNaN(value) ? 0 : value
}

/**
 * 浏览器会不会把焦点交给它。只看浏览器真正会跳过的因素(禁用、hidden / inert、
 * display:none、visibility:hidden)—— 不按「理想的可访问性」筛,否则算出来的首/尾
 * 控件与浏览器实际的 Tab 顺序不一致,焦点会从边界漏出去。
 */
function isFocusable(el) {
  if (el.tagName === 'INPUT' && el.type === 'hidden') return false
  if ((el.getAttribute('contenteditable') || '').toLowerCase() === 'false') return false
  if (el.matches(':disabled')) return false
  if (el.closest('[inert]') || el.closest('[hidden]')) return false
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    const { display, visibility } = getComputedStyle(node)
    if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') return false
  }
  return true
}

function isNativelyFocusable(el) {
  return el.matches(NATIVELY_FOCUSABLE)
}

/** 能接收焦点(含 tabindex=-1 的容器):程序化 focus 的合法目标。 */
function isFocusTarget(el) {
  if (!isFocusable(el)) return false
  const explicit = explicitTabIndex(el)
  return explicit !== null || isNativelyFocusable(el)
}

/** 会被 Tab / Shift+Tab 经过。 */
function isTabbable(el) {
  if (!isFocusable(el)) return false
  const explicit = explicitTabIndex(el)
  if (explicit !== null) return explicit >= 0
  return isNativelyFocusable(el)
}

/** 浮层内按 Tab 顺序排列的可聚焦控件:正 tabindex 升序在前,其余按文档顺序。 */
export function getTabbables(root) {
  const rank = el => {
    const index = explicitTabIndex(el) ?? 0
    return index > 0 ? index : Number.MAX_SAFE_INTEGER
  }
  return Array.from(root.querySelectorAll(`${NATIVELY_FOCUSABLE},[tabindex]`))
    .filter(isTabbable)
    .sort((a, b) => rank(a) - rank(b))
}

function focusableAncestor(el) {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    if (isFocusTarget(node)) return node
  }
  return null
}

function topModalRoot() {
  const top = stack[stack.length - 1]
  const node = top?.modal ? top.node.current : null
  return node?.isConnected ? node : null
}

let trapUsers = 0
// 刚在栈顶模态浮层开着时按下的 Tab:1 向后,-1 向前;随后的 focusin 用完即清
let tabDirection = 0
let tabDirectionTimer = 0

/** 捕获阶段先记下「刚按了 Tab」—— 哪怕浮层里有人挡掉 keydown 冒泡也记得到。 */
function markTab(e) {
  if (e.key !== 'Tab' || !topModalRoot()) return
  tabDirection = e.shiftKey ? -1 : 1
  clearTimeout(tabDirectionTimer)
  tabDirectionTimer = setTimeout(() => {
    tabDirection = 0
  }, 0)
}

/** 边界处理:焦点在浮层外、或正在首/尾控件上时,Tab 不再走浏览器默认行为。 */
function trapTab(e) {
  if (e.key !== 'Tab' || e.defaultPrevented) return
  const root = topModalRoot()
  if (!root) return
  const tabbables = getTabbables(root)
  const index = tabbables.indexOf(document.activeElement)
  // index === -1:焦点在浮层外、在容器上,或浮层里根本没有可 Tab 的控件
  const atEdge = e.shiftKey ? index === 0 : index === tabbables.length - 1
  if (index !== -1 && !atEdge) return
  e.preventDefault()
  const target = tabbables.length === 0 ? root : tabbables[e.shiftKey ? tabbables.length - 1 : 0]
  target.focus()
}

/** 兜底:焦点因 Tab 落到了栈顶模态浮层之外,拉回浮层的首/尾控件。 */
function pullBackIntoModal(e) {
  if (!tabDirection) return
  const direction = tabDirection
  tabDirection = 0
  const root = topModalRoot()
  if (!root || root.contains(e.target)) return
  const tabbables = getTabbables(root)
  const target = tabbables.length === 0 ? root : tabbables[direction > 0 ? 0 : tabbables.length - 1]
  target.focus()
}

function detachTrapListeners() {
  document.removeEventListener('keydown', markTab, true)
  document.removeEventListener('keydown', trapTab)
  document.removeEventListener('focusin', pullBackIntoModal)
  clearTimeout(tabDirectionTimer)
  tabDirection = 0
}

function acquireTrapListeners() {
  if (trapUsers++ > 0) return
  document.addEventListener('keydown', markTab, true)
  document.addEventListener('keydown', trapTab)
  document.addEventListener('focusin', pullBackIntoModal)
}

function releaseTrapListeners() {
  if (trapUsers === 0 || --trapUsers > 0) return
  detachTrapListeners()
}

const isStillMounted = el => el && el !== document.body && el.isConnected

/**
 * @param {object} options
 * @param {boolean} options.open - 浮层是否打开
 * @param {() => void} [options.onClose] - Escape 时调用
 * @param {string} [options.label] - 可访问名称(读屏播报的浮层标题)
 * @param {boolean} [options.disabled] - 临时屏蔽 Escape(如提交中)
 * @param {'dialog'|'alertdialog'} [options.role] - 破坏性确认用 alertdialog
 * @param {boolean} [options.modal] - 桌面锚定浮层等「边操作边看结果」的场景传 false:
 *   既不标 aria-modal(否则辅助技术把浮层外的结果区当成不可访问),也不圈住 Tab
 * @param {boolean} [options.dismissible] - 破坏性/安全类确认传 false:
 *   禁用 Escape,强制用户点「取消」或「确认」。无论是何值,模态遮罩点击
 *   都不承担关闭职责 —— 全站统一要求用户做出明确退出动作或完成浮层职责。
 *   这类对话框必须始终渲染两个动作按钮,不能只留一个关闭入口。
 */
export function useDialogA11y({
  open,
  onClose,
  label,
  disabled = false,
  role = 'dialog',
  modal = true,
  dismissible = true,
}) {
  const ref = useRef(null)
  const entryRef = useRef(null)
  // 浮层开着时 modal 可能变化(如筛选面板横竖屏切换);栈里的记录通过它读最新值
  const modalRef = useRef(modal)
  useEffect(() => {
    modalRef.current = modal
  })

  useEffect(() => {
    if (!open) return undefined

    // 已经有 autoFocus 元素抢到焦点时不覆盖(桌面端保存对话框保留原有自动聚焦)
    const node = ref.current
    const trigger = triggerOf(node)

    const entry = {
      node: ref,
      get modal() {
        return modalRef.current
      },
      trigger,
      fallback: focusableAncestor(trigger),
      // 下层浮层先关闭时交进来的还原目标
      inherited: null,
    }
    entryRef.current = entry
    stack.push(entry)
    acquireTrapListeners()

    if (node && !node.contains(document.activeElement)) {
      node.focus?.({ preventScroll: true })
    }

    return () => {
      releaseTrapListeners()
      const idx = stack.indexOf(entry)
      const wasTop = idx === stack.length - 1
      if (idx !== -1) stack.splice(idx, 1)
      entryRef.current = null

      if (!wasTop) {
        // 上层浮层还开着:它的触发控件多半在本浮层里、随后一起卸载 —— 把还原目标交给它
        const above = stack[stack.length - 1]
        if (above && !above.inherited) above.inherited = entry.trigger
        return
      }

      // 焦点已被应用移到别处(跳转、显式 focus):尊重它,不抢回来
      const active = document.activeElement
      if (active !== document.body && !node?.contains(active)) return

      const target = [entry.trigger, entry.fallback, entry.inherited].find(isStillMounted)
      target?.focus?.({ preventScroll: true })
    }
  }, [open])

  useEffect(() => {
    if (!open || disabled || !dismissible) return undefined
    const onKeyDown = e => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // 输入法组合态:中文/日文输入时 Esc 是「取消候选词」而不是「关闭浮层」。
      // Chrome/Edge 在组合期间仍会派发 keydown(仅 isComposing=true),
      // 不排除的话拼音用户按 Esc 想撤销候选,整个浮层会直接关掉。
      // keyCode 229 是部分旧内核/输入法在组合态下的唯一信号。
      if (e.isComposing || e.keyCode === 229) return
      if (stack[stack.length - 1] !== entryRef.current) return
      e.preventDefault()
      onClose?.()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, disabled, dismissible, onClose])

  return {
    ref,
    dialogProps: {
      role,
      'aria-modal': modal ? 'true' : undefined,
      'aria-label': label,
      tabIndex: -1,
    },
  }
}

/** 仅测试用:清空栈、卸载 Tab 循环监听并清掉焦点记录(测试未走 unmount 时避免跨用例污染) */
export function __resetDialogStack() {
  stack.length = 0
  focusTrail.length = 0
  trapUsers = 0
  detachTrapListeners()
}
