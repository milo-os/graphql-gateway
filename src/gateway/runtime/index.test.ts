import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/shared/utils', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

// Serve the committed supergraph without any network or boot step.
vi.mock('./supergraph', async (orig) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const real: any = await orig()
  const sdl = real.loadSupergraphSnapshot()
  return { ...real, getSupergraph: () => sdl }
})

import { env } from '@/gateway/config'
import { gateway } from './index'

// Only validation and parse rejections are asserted: this harness cannot
// execute against the supergraph, so a successful operation is not checked.

afterAll(async () => {
  await gateway.dispose()
})

const post = async (query: string) => {
  const res = await gateway.fetch('http://gw.test/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  })
  const body = (await res.json()) as { errors?: { message: string }[] }
  return (body.errors ?? []).map((e) => e.message).join('\n')
}

describe('production gateway with default settings', () => {
  // The first request builds the schema; later ones reuse it.
  beforeAll(async () => {
    await post('{ __typename }')
  })

  it('rejects __schema', async () => {
    const text = await post('query IntrospectionQuery { __schema { queryType { name } } }')
    expect(text).toMatch(/introspection has been disabled/i)
  })

  it('rejects __type', async () => {
    const text = await post('{ __type(name: "Query") { name } }')
    expect(text).toMatch(/introspection has been disabled/i)
  })

  it('rejects an operation over the alias limit, naming the limit', async () => {
    const over = env.limits.maxAliases + 1
    const fields = Array.from(
      { length: over },
      (_, i) => `a${i}: parseUserAgent(userAgent: "x") { browser }`
    )
    const text = await post(`query { ${fields.join(' ')} }`)
    expect(text).toMatch(/alias/i)
    expect(text).toContain(String(env.limits.maxAliases))
  })

  it('rejects an operation over the token limit, naming the limit', async () => {
    const padding = '__typename '.repeat(env.limits.maxTokens)
    const text = await post(`query { ${padding} }`)
    expect(text).toMatch(/token/i)
    expect(text).toContain(String(env.limits.maxTokens))
  })
})
