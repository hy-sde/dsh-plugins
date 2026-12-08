// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenuiSpec } from '../src/client/spec.ts'
import { GenuiBlockView } from '../src/client/native/render.ts'

const mounts: GenuiBlockView[] = []

afterEach(() => {
  for (const view of mounts.splice(0)) view.dispose()
  document.body.replaceChildren()
})

function mount(spec: GenuiSpec, onAction?: (action: string, payload: Record<string, unknown>) => void) {
  const host = document.createElement('div')
  document.body.append(host)
  const view = new GenuiBlockView(host, { spec, sessionId: 's1', ...onAction === undefined ? {} : { onAction } })
  mounts.push(view)
  return host
}

describe('native GenUI renderer', () => {
  it('renders text and composite blocks without React', () => {
    const host = mount({
      title: 'Native',
      items: [
        { type: 'text', content: 'Hello native' },
        { type: 'card', title: 'Card', items: [{ type: 'stat', label: 'Done', value: '3' }] },
      ],
    })
    expect(host.textContent).toContain('Hello native')
    expect(host.textContent).toContain('Card')
    expect(host.textContent).toContain('Done')
  })

  it('relays button actions with their payload', () => {
    const onAction = vi.fn()
    const host = mount({
      items: [{ type: 'button', label: 'Run', action: 'run' }],
    }, onAction)
    const button = [...host.querySelectorAll('button')].find(candidate => candidate.textContent?.includes('Run'))
    expect(button).toBeDefined()
    button!.click()
    expect(onAction).toHaveBeenCalledWith('run', { type: 'button', label: 'Run' })
  })

  it('renders a settled dsh-ui fence body and its actions', () => {
    const onAction = vi.fn()
    const code = JSON.stringify({ items: [
      { type: 'text', content: 'Native fence works' },
      { type: 'button', label: 'Hi', action: 'hi' },
      { type: 'chart', data: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }] },
    ] })
    const host = document.createElement('div')
    document.body.append(host)
    const view = new GenuiBlockView(host, { code, streaming: false, sessionId: 's1', onAction })
    mounts.push(view)
    expect(host.textContent).toContain('Native fence works')
    expect(host.querySelector('svg')).not.toBeNull()
    const button = [...host.querySelectorAll('button')].find(candidate => candidate.textContent?.includes('Hi'))
    button!.click()
    expect(onAction).toHaveBeenCalledWith('hi', { type: 'button', label: 'Hi' })
  })

  it('shows the plain-code fallback for an unresolved streaming fence', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const view = new GenuiBlockView(host, { code: '{"items":[', streaming: true, sessionId: 's1' })
    mounts.push(view)
    expect(host.querySelector('pre')?.textContent).toContain('{"items":[')
  })
})
