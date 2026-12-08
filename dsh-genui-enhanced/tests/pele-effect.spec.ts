// @vitest-environment jsdom
import { Effect } from 'effect'
import { PeleError, register } from 'pele'
import flowchart from 'pele/diagrams/flowchart'
import { describe, expect, it, vi } from 'vitest'
import { mountScoped, renderEffect } from '../src/client/pele-effect.ts'

register(flowchart)

describe('Pele Effect adapter', () => {
  it('returns the synchronous SVG through the success channel', () => {
    const result = Effect.runSync(renderEffect('graph TD\nA-->B'))
    expect(result.svg).toContain('<svg')
  })

  it('maps renderer throws to a typed PeleError', () => {
    expect(() => Effect.runSync(renderEffect('not a diagram'))).toThrow(PeleError)
  })

  it('destroys the mounted view when its scope closes', () => {
    const host = document.createElement('div')
    document.body.append(host)
    let destroy: ReturnType<typeof vi.spyOn> | undefined
    Effect.runSync(Effect.scoped(Effect.flatMap(mountScoped(host, 'graph TD\nA-->B'), mounted =>
      Effect.sync(() => { destroy = vi.spyOn(mounted, 'destroy') }))))
    expect(destroy).toHaveBeenCalled()
  })
})
