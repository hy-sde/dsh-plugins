import { describe, expect, it } from 'vitest'
import { astGrepMeta } from '../src/search.ts'
import { utf8Prefix } from '../src/utf8-preview.ts'

describe('search previews', () => {
  it('returns the longest whole-code-point prefix at every byte boundary', () => {
    for (const input of ['', 'ascii', '你a', 'a🧪中x', '🧪🧪', 'e\u0301', 'a\n"\\🧪']) {
      for (let cap = 0; cap <= Buffer.byteLength(input) + 2; cap++) {
        const prefixes = Array.from(input).reduce((a, p) => [...a, a.at(-1)! + p], [''])
        expect(utf8Prefix(input, cap)).toBe(prefixes.filter(p => Buffer.byteLength(p) <= cap).at(-1)!)
      }
    }
  })
  it('retains exactly the maximal serialized match prefix, including escaping and UTF-8', () => {
    const matches = ['a', '"\\\n', '你🧪', '\u0000x'].map((text, i) => ({
      path: './x.ts', text, lineNumber: i+1, columnNumber: 1,
      captures: [{name:'A', value:text}],
    }))
    const total = 127
    for (let cap=0; cap <= Buffer.byteLength(JSON.stringify({matches,total}))+2; cap++) {
      let n = matches.length
      while (n > 0 && Buffer.byteLength(JSON.stringify({matches:matches.slice(0,n),total})) > cap) n--
      expect(astGrepMeta({matches,total,truncated:true}, cap)).toEqual({matches:matches.slice(0,n),total})
    }
  })
})
