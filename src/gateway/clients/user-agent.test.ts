import { describe, expect, it } from 'vitest'
import { env } from '@/gateway/config'
import { MAX_CLIENT_USER_AGENT, outboundUserAgent } from './user-agent'

const GATEWAY = `graphql-gateway/${env.version}`

describe('outboundUserAgent', () => {
  it("appends the gateway's token to the caller's User-Agent", () => {
    expect(outboundUserAgent('datum-desktop/1.2.0 (darwin)')).toBe(
      `datum-desktop/1.2.0 (darwin) ${GATEWAY}`
    )
  })

  it("sends only the gateway's token when there is no caller value", () => {
    expect(outboundUserAgent(undefined)).toBe(GATEWAY)
    expect(outboundUserAgent(null)).toBe(GATEWAY)
    expect(outboundUserAgent('   ')).toBe(GATEWAY)
  })

  it('replaces control characters so the header stays valid', () => {
    expect(outboundUserAgent('evil\r\nX-Injected: 1\tok')).toBe(`evil X-Injected: 1 ok ${GATEWAY}`)
    expect(outboundUserAgent('\u0000\u007f')).toBe(GATEWAY)
  })

  it('caps the caller value', () => {
    const value = outboundUserAgent('a'.repeat(MAX_CLIENT_USER_AGENT + 50))
    expect(value).toBe(`${'a'.repeat(MAX_CLIENT_USER_AGENT)} ${GATEWAY}`)
  })
})
