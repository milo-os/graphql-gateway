import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createGatewayRuntime } from '@graphql-hive/gateway'
import { createSchema, createYoga } from 'graphql-yoga'
import { readBodyWithin } from './body-limit'

vi.mock('@/shared/utils', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

const MAX = 1024

let upstream: Server
let server: Server
let gateway: ReturnType<typeof createGatewayRuntime>
let port = 0
/** What the next readBodyWithin call returned or threw, for the abort test. */
let onOutcome: ((outcome: boolean | unknown) => void) | undefined

/**
 * The same order as handleGraphQL: cap the body, then hand the request to a
 * real Hive Gateway runtime, which must read the bytes left on req.body.
 */
beforeAll(async () => {
  const yoga = createYoga({
    schema: createSchema({
      typeDefs: 'type Query { echo(text: String): String }',
      resolvers: { Query: { echo: (_: unknown, args: { text?: string }) => args.text ?? '' } },
    }),
    logging: false,
  })
  upstream = createServer(yoga)
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  gateway = createGatewayRuntime({
    proxy: { endpoint: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/graphql` },
    logging: false,
  })
  server = createServer(async (req, res) => {
    let ok: boolean
    try {
      ok = await readBodyWithin(req, res, MAX)
    } catch (error) {
      onOutcome?.(error)
      return
    }
    onOutcome?.(ok)
    if (!ok) return
    return gateway(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await gateway.dispose()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
})

const QUERY = 'query($t: String) { echo(text: $t) }'
const EMPTY_BODY_BYTES = JSON.stringify({ query: QUERY, variables: { t: '' } }).length

/** A GraphQL body of exactly `size` bytes. */
const bodyOf = (size: number): string =>
  JSON.stringify({ query: QUERY, variables: { t: 'x'.repeat(size - EMPTY_BODY_BYTES) } })

/** Sends a POST, with Content-Length or chunked, and reads the reply. */
const send = (body: string, chunked = false) =>
  new Promise<{ status: number; json: { data?: unknown; errors?: unknown[] } }>(
    (resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/graphql',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(chunked ? {} : { 'content-length': Buffer.byteLength(body) }),
          },
        },
        (res) => {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => (text += chunk))
          res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(text) }))
        }
      )
      // A reset after the 413 is expected for an oversized chunked body.
      req.on('error', (error) =>
        'code' in error && error.code === 'ECONNRESET' ? null : reject(error)
      )
      if (chunked) {
        // Two writes so the body really arrives in more than one chunk.
        const half = Math.floor(body.length / 2)
        req.write(body.slice(0, half))
        req.end(body.slice(half))
      } else {
        req.end(body)
      }
    }
  )

const tooLarge = {
  errors: [
    {
      message: `Request body is larger than the ${MAX}-byte limit`,
      extensions: { code: 'PAYLOAD_TOO_LARGE', http: { status: 413 } },
    },
  ],
}

describe('readBodyWithin', () => {
  it.each([
    ['Content-Length', false],
    ['chunked', true],
  ])('passes a body of exactly the limit (%s) on to the gateway', async (_, chunked) => {
    const body = bodyOf(MAX)
    expect(Buffer.byteLength(body)).toBe(MAX)
    const { status, json } = await send(body, chunked)
    expect(status).toBe(200)
    expect(json).toEqual({ data: { echo: 'x'.repeat(MAX - EMPTY_BODY_BYTES) } })
  })

  it.each([
    ['Content-Length', false],
    ['chunked', true],
  ])('refuses one byte over the limit (%s) with a 413 GraphQL error', async (_, chunked) => {
    const { status, json } = await send(bodyOf(MAX + 1), chunked)
    expect(status).toBe(413)
    expect(json).toEqual(tooLarge)
  })

  it('returns false without throwing when the client aborts mid-body', async () => {
    const outcome = new Promise<boolean | unknown>((resolve) => (onOutcome = resolve))
    const req = request({
      host: '127.0.0.1',
      port,
      path: '/graphql',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': 500 },
    })
    req.on('error', () => {})
    // Send part of the declared body, then drop the connection once the
    // server has started on the request.
    server.once('request', () => setTimeout(() => req.destroy(), 20))
    req.write('{"query":"{ echo }"')
    try {
      expect(await outcome).toBe(false)
    } finally {
      onOutcome = undefined
    }
  })

  it('leaves GET requests to the gateway', async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/graphql?query=${encodeURIComponent('{ echo(text: "hi") }')}`
    )
    expect(await response.json()).toEqual({ data: { echo: 'hi' } })
  })
})
