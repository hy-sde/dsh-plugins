import { expect, it } from 'vitest'
import { utf8Prefix } from '../src/utf8-preview.ts'

// Different implementation as oracle: encode complete code points, never decode the
// result, since lone surrogate code units must be returned unchanged.
it('matches an independent UTF-8 byte-budget oracle at boundaries', () => {
  for (const s of ['abc', 'a中🌷z', '\uFEFFa\r\n', 'ab\ud800z', '\udfff🌷ҽ', 'a'.repeat(3000) + '花']) {
    for (const n of [-1, 0, 1, 1.9, 2, 3, 4, 5, 6, 7, 9, 2000, Infinity]) {
      let expected = '', size = 0
      for (const point of s) {
        size += Buffer.byteLength(point)
        if (size > n) break
        expected += point
      }
      expect(utf8Prefix(s, n)).toBe(expected)
    }
  }
})
