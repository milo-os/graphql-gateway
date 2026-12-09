import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createGatewayRuntime } from '@graphql-hive/gateway'
import { createSchema, createYoga } from 'graphql-yoga'
import { env } from '@/gateway/config'
import { runWithRequestContext } from '@/shared/request-context'
import { useForwardUserAgent } from './user-agent'

const GATEWAY = `graphql-gateway/${env.version}`

type OnFetch = NonNullable<ReturnType<typeof useForwardUserAgent>['onFetch']>
type Payload = Parameters<OnFetch>[0]

const runOnFetch = (context: unknown, headers?: Record<string, string>) => {
  const setOptions = vi.fn()
  const payload = { options: { headers }, setOptions, context } as unknown as Payload
  void useForwardUserAgent().onFetch!(payload)
  return setOptions.mock.calls[0]![0] as { headers: Record<string, string> }
}

describe('useForwardUserAgent onFetch', () => {
  it("uses the inbound request's User-Agent and keeps other headers", () => {
    const context = {
      request: new Request('http://gw.test', { headers: { 'user-agent': 'cli/3' } }),
    }
    const options = runOnFetch(context, { authorization: 'Bearer t', 'user-agent': 'node' })
    expect(options.headers).toEqual({
      authorization: 'Bearer t',
      'user-agent': `cli/3 ${GATEWAY}`,
    })
  })

  it('falls back to the request context when the fetch carries no request', () => {
    const options = runWithRequestContext(
      { requestId: 'r', auditId: 'a', userAgent: 'cloud-portal/9' },
      () => runOnFetch({ log: {} })
    )
    expect(options.headers['user-agent']).toBe(`cloud-portal/9 ${GATEWAY}`)
  })

  it("sends only the gateway's token for internal fetches", () => {
    expect(runOnFetch({ log: {} }).headers['user-agent']).toBe(GATEWAY)
  })
})

/**
 * End to end through a real Hive Gateway runtime: the router's own fetch,
 * not the gateway's wrapped global fetch, carries the header to the upstream.
 */
describe('useForwardUserAgent in a gateway runtime', () => {
  let upstream: Server
  const seen: IncomingHttpHeaders[] = []

  beforeAll(async () => {
    const yoga = createYoga({
      schema: createSchema({
        typeDefs: 'type Query { hello: String }',
        resolvers: { Query: { hello: () => 'hi' } },
      }),
      logging: false,
    })
    upstream = createServer((req, res) => {
      seen.push(req.headers)
      return yoga(req, res)
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  })

  afterAll(() => new Promise<void>((resolve) => upstream.close(() => resolve())))

  it("delivers the caller's User-Agent plus the gateway's to the subgraph", async () => {
    const { port } = upstream.address() as AddressInfo
    const gateway = createGatewayRuntime({
      proxy: { endpoint: `http://127.0.0.1:${port}/graphql` },
      logging: false,
      plugins: () => [useForwardUserAgent()],
    })
    try {
      const response = await gateway.fetch('http://gw.test/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'datum-desktop/1.2.0' },
        body: JSON.stringify({ query: '{ hello }' }),
      })
      expect(await response.json()).toEqual({ data: { hello: 'hi' } })
    } finally {
      await gateway.dispose()
    }

    const operationCalls = seen.filter((headers) => headers['content-type']?.includes('json'))
    expect(operationCalls.length).toBeGreaterThan(0)
    for (const headers of operationCalls) {
      expect(headers['user-agent']).toMatch(new RegExp(`(datum-desktop/1\\.2\\.0 )?${GATEWAY}$`))
    }
    expect(operationCalls.at(-1)!['user-agent']).toBe(`datum-desktop/1.2.0 ${GATEWAY}`)
  })
})
