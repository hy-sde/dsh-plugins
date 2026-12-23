import { describe, expect, it } from 'vitest'
import { buildAstGrepArgv, splitRoots } from '../src/core.ts'

describe('AST workspace operand contract', () => {
  it('rejects an explicit scope with no files or directories before starting the engine', () => {
    expect(() => buildAstGrepArgv({ pat: 'p', path: ' ; ; ' })).toThrow('path must name at least one file or directory')
  })

  it('passes a legitimate dash-prefixed filename as an operand', () => {
    expect(buildAstGrepArgv({ pat: 'p', path: '-draft.ts' }).slice(-2)).toEqual(['--', '-draft.ts'])
  })

  it('preserves negative numeric patterns and rewrite templates as literal values', () => {
    expect(buildAstGrepArgv({ pat: '-1', rewrite: '-2', path: 'src' }).slice(-4))
      .toEqual(['--pattern=-1', '--rewrite=-2', '--', 'src'])
  })
  it('keeps two explicit roots, Unicode and spaces intact', () => {
    expect(splitRoots('  src/界 面 ; lib/with space ')).toEqual(['src/界 面', 'lib/with space'])
  })
  it('preserves the omitted-path search default without supplying an empty operand', () => {
    expect(buildAstGrepArgv({ pat: 'expression' })).toEqual(['run', '--color', 'never', '--json=stream', '--pattern', 'expression'])
  })
})
