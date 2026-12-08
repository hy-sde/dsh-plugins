/**
 * Native achievement toast stack: a body-level column fed by the store's
 * unlock queue, independent of whether the panel is mounted. Each toast
 * auto-dismisses after 3.6s.
 * @module @hy-sde-org/dsh-genui/client/native/toast
 */
import type { AchievementDef } from '../achievements.ts'
import { consumeUnlocks, subscribeAchievements } from '../achievement-store.ts'
import { t } from '../i18n/runtime.ts'
import { append, clear, el } from './dom.ts'
import css from '../GenuiBlock.module.css'

interface ToastItem {
  readonly key: number
  readonly ach: AchievementDef
}

let toastKey = 0

/** Mount the fixed bottom-right toast stack. */
export function mountAchievementToasts(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const host = el('div', { class: css.achToasts, attrs: { 'data-genui-achievement-toasts': '' } })
  document.body.append(host)
  const items: ToastItem[] = []
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  const render = (): void => {
    clear(host)
    append(host, items.map(item => el('div', { class: css.achToast },
      el('span', { class: css.achToastBadge, attrs: { 'aria-hidden': 'true' } }, '🏆'),
      el('div', { class: css.achToastBody },
        el('div', { class: css.achToastName }, t('ach.toast.unlocked', { name: item.ach.name })),
        el('div', { class: css.achToastDesc }, item.ach.description)))))
  }
  const drain = (): void => {
    const queue = consumeUnlocks()
    if (queue.length === 0) return
    for (const ach of queue) {
      const item = { key: ++toastKey, ach }
      items.push(item)
      timers.set(item.key, setTimeout(() => {
        timers.delete(item.key)
        const index = items.findIndex(entry => entry.key === item.key)
        if (index >= 0) items.splice(index, 1)
        render()
      }, 3600))
    }
    render()
  }
  const unsubscribe = subscribeAchievements(drain)
  drain()
  return () => {
    unsubscribe()
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    host.remove()
  }
}
