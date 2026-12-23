import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const { runtime } = vi.hoisted(() => ({
  runtime: {
    gateway: vi.fn((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"data":{}}')
    }),
  },
}))

vi.mock('@/gateway/runtime', () => runtime)
vi.mock('@/gateway/metrics/graphql-responses', () => ({ countGraphQLResponse: vi.fn() }))
vi.mock('@/shared/utils', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import { env } from '@/gateway/config'
import { bodyTooLarge } from './body-limit'
import { handleGraphQL } from './graphql'

let server: Server
let port = 0

beforeAll(async () => {
  server = createServer((req, res) => handleGraphQL(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

const post = (bytes: number) =>
  fetch(`http://127.0.0.1:${port}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: ' '.repeat(bytes),
  })

describe('handleGraphQL body limit', () => {
  beforeEach(() => {
    runtime.gateway.mockClear()
  })

  it('hands a body at the configured limit to the gateway', async () => {
    const res = await post(env.limits.maxBodyBytes)
    expect(res.status).toBe(200)
    expect(runtime.gateway).toHaveBeenCalledOnce()
  })

  it('answers a body one byte over the configured limit with a 413', async () => {
    const res = await post(env.limits.maxBodyBytes + 1)
    expect(res.status).toBe(413)
    expect(await res.json()).toEqual(bodyTooLarge(env.limits.maxBodyBytes))
    expect(runtime.gateway).not.toHaveBeenCalled()
  })
})
