/** Return the longest prefix whose UTF-8 encoding fits maxBytes without splitting a code point. */
export function utf8Prefix(text: string, maxBytes: number): string {
  // Each UTF-16 unit requires at least one UTF-8 byte. Avoid walking a huge suffix.
  const upper = text.slice(0, maxBytes)
  if (Buffer.byteLength(upper, 'utf8') <= maxBytes) return upper
  let used = 0
  let end = 0
  for (const point of text) {
    used += utf8Length(point.codePointAt(0)!)
    if (used > maxBytes) break
    end += point.length
  }
  return text.slice(0, end)
}

/** UTF-8 encoded length in bytes of one code point. */
export function utf8Length(codePoint: number): number {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint <= 0xffff) return 3
  return 4
}
