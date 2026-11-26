import Transit from 'transit-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeArgs, invokeDaemon, kw, decodeTransit, kwMap, uu } from '../src/transit.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('transit encode', () => {
  it('encodes kw / uu / kwMap into daemon-shaped payloads', () => {
    const writer = Transit.writer('json', { cache: false })
    const uuid = 'ab0c000d-0000-4000-8000-000000000001'
    const parent = 'ab0c000d-0000-4000-8000-000000000002'
    const args = [
      'insert-blocks',
      [[kwMap([['block/uuid', uu(uuid)], ['block/title', 'hello']])], uu(parent), kwMap([['keep-uuid?', true]])],
    ]
    const payload = writer.write(encodeArgs(['logseq_db_g', args])) as string
    expect(payload).toContain('~:block/uuid')
    expect(payload).toContain('~u' + uuid)
    expect(payload).toContain('~:keep-uuid?')
  })

  it('strips leading colons from plain-object keys', () => {
    const writer = Transit.writer('json', { cache: false })
    const payload = writer.write(encodeArgs(['repo', { ':block/title': 'x' }])) as string
    // Plain-object keys become transit STRING keys (no '~:' keyword prefix).
    expect(payload).toContain('"block/title"')
    expect(payload).not.toContain('~:block/title')
  })
})

describe('transit decode', () => {
  it('round-trips ops into normalized plain values', () => {
    const writer = Transit.writer('json', { cache: false })
    const ops = [
      ['insert-blocks', [[kwMap([['block/uuid', uu('ab0c000d-0000-4000-8000-000000000001')], ['block/title', 't']])], uu('ab0c000d-0000-4000-8000-000000000002'), kwMap([['keep-uuid?', true]])]],
      ['set-block-property', [uu('ab0c000d-0000-4000-8000-000000000001'), kw(':dsh.property/dsh-id'), 'm_1']],
    ]
    const decoded = decodeTransit(writer.write(encodeArgs(['logseq_db_g', ops])) as string) as unknown[]
    expect(decoded[0]).toBe('logseq_db_g')
    const opList = decoded[1] as unknown[]
    const insert = opList[0] as unknown[]
    const setProp = opList[1] as unknown[]
    expect(insert[0]).toBe('insert-blocks')
    const block = ((insert[1] as unknown[])[0] as unknown[])[0] as Record<string, unknown>
    expect(block[':block/uuid']).toBe('ab0c000d-0000-4000-8000-000000000001')
    expect(block[':block/title']).toBe('t')
    expect((insert[1] as unknown[])[1]).toBe('ab0c000d-0000-4000-8000-000000000002')
    expect((insert[1] as unknown[])[2]).toEqual({ ':keep-uuid?': true })
    expect(setProp[0]).toBe('set-block-property')
    expect((setProp[1] as unknown[])[1]).toBe(':dsh.property/dsh-id')
    expect((setProp[1] as unknown[])[2]).toBe('m_1')
  })

  it('normalizes values inside bare _entries maps without flattening them', () => {
    // Only ^-tagged cljs maps flatten into keyword-keyed records (the shape
    // real daemons emit); a hand-written _entries object is an ordinary map
    // whose single key is the string '_entries' — values still normalize.
    const decoded = (decodeTransit('[{"_entries":["~:block/uuid","~uab0c000d-0000-4000-8000-000000000003","~:block/title","hi"]}]') as unknown[])[0] as Record<string, unknown>
    expect(decoded).toEqual({
      _entries: [':block/uuid', 'ab0c000d-0000-4000-8000-000000000003', ':block/title', 'hi'],
    })
  })

  it('normalizes keyword and nested structures', () => {
    const decoded = decodeTransit('["~:aevt","~:block/uuid",["~:nested",["^ ","~:k","~u3b0726c0-1f4e-4d4c-9c2a-000000000004"]]]') as unknown[]
    expect(decoded[0]).toBe(':aevt')
    expect(decoded[1]).toBe(':block/uuid')
    expect(decoded[2]).toEqual([':nested', { ':k': '3b0726c0-1f4e-4d4c-9c2a-000000000004' }])
  })
})

describe('invokeDaemon', () => {
  it('posts transit and decodes resultTransit', async () => {
    const writer = Transit.writer('json', { cache: false })
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
      expect(String(_input)).toBe('http://127.0.0.1:46011/v1/invoke')
      return Response.json({
        ok: true,
        resultTransit: writer.write(encodeArgs({ result: { result: ['Page', 'uuid-1'] } })),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = (await invokeDaemon(46011, 'logseq_db_g', 'create-page', ['Page', {}])) as Record<string, unknown>
    expect(result).toEqual({ result: { result: ['Page', 'uuid-1'] } })
    const body = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(body.method).toBe('POST')
    expect(JSON.parse(String(body.body)).method).toBe('create-page')
  })

  it('throws on ok:false with the daemon message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: false, code: 'exception', message: 'DB write failed with invalid data' })),
    )
    await expect(invokeDaemon(46011, 'logseq_db_g', 'q', ['bad'])).rejects.toThrow('DB write failed with invalid data')
  })

  it('throws when the HTTP response is not ok', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })))
    await expect(invokeDaemon(46011, 'logseq_db_g', 'q', [])).rejects.toThrow()
  })

  it('returns the raw body when resultTransit is absent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, value: 3 })))
    await expect(invokeDaemon(46011, 'logseq_db_g', 'datoms', [])).resolves.toEqual({ ok: true, value: 3 })
  })
})
