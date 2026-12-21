import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tls from 'node:tls'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGatewayRuntime } from '@graphql-hive/gateway'
import { createSchema, createYoga } from 'graphql-yoga'

const { env } = vi.hoisted(() => ({
  env: { kubeconfigPath: '', upstreamTimeoutMs: 5000, telemetryTimeoutMs: 5000, version: 'test' },
}))

vi.mock('@/gateway/config', () => ({ env }))
vi.mock('@/shared/utils', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

import { getMTLSFetch, getOriginalFetch, getTelemetryFetch, initAuth } from './index'

const CLIENT_CN = 'graphql-gateway'

interface Seen {
  path: string
  clientCN: string | undefined
  authorization: string | undefined
}

/**
 * Throwaway CA, server and client certificates, so no key is committed. Sticks
 * to options that both OpenSSL and the LibreSSL shipped with macOS accept.
 */
const createCertificates = (dir: string) => {
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
  const newKey = [
    ...['-newkey', 'ec', '-nodes'],
    ...['-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve'],
  ]
  const issue = (name: string, commonName: string, extension: string) => {
    writeFileSync(join(dir, `${name}.ext`), extension)
    openssl(
      'req',
      ...newKey,
      ...['-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${commonName}`]
    )
    openssl(
      'x509',
      ...['-req', '-sha256', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key'],
      ...['-CAcreateserial', '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.ext`]
    )
  }

  openssl(
    'req',
    '-x509',
    ...newKey,
    ...['-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=test-ca']
  )
  issue('server', '127.0.0.1', 'subjectAltName=IP:127.0.0.1')
  issue('client', CLIENT_CN, 'extendedKeyUsage=clientAuth')
}

describe('initAuth', () => {
  const seen: Seen[] = []
  const defaultCAs = tls.getCACertificates('default')
  const fetchBeforeInit = globalThis.fetch
  let dir: string
  let milo: Server
  let miloUrl: string

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gateway-auth-'))
    createCertificates(dir)
    const read = (file: string) => readFileSync(join(dir, file), 'utf8')

    // Stands in for milo: asks for a client certificate and records which one,
    // if any, each request presented.
    const yoga = createYoga({
      schema: createSchema({
        typeDefs: 'type Query { hello: String }',
        resolvers: { Query: { hello: () => 'hi' } },
      }),
      logging: false,
    })
    milo = createServer(
      {
        key: read('server.key'),
        cert: read('server.crt'),
        ca: read('ca.crt'),
        requestCert: true,
        rejectUnauthorized: false,
      },
      (req: IncomingMessage, res: ServerResponse) => {
        const socket = req.socket as tls.TLSSocket
        seen.push({
          path: req.url ?? '',
          clientCN: socket.getPeerCertificate().subject?.CN as string | undefined,
          authorization: req.headers.authorization,
        })
        return yoga(req, res)
      }
    )
    await new Promise<void>((resolve) => milo.listen(0, '127.0.0.1', resolve))
    miloUrl = `https://127.0.0.1:${(milo.address() as AddressInfo).port}`

    // Lets clients that take no CA option trust the test server.
    tls.setDefaultCACertificates([...defaultCAs, read('ca.crt')])

    env.kubeconfigPath = join(dir, 'kubeconfig')
    writeFileSync(
      env.kubeconfigPath,
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        clusters: [
          {
            name: 'test',
            cluster: { server: miloUrl, 'certificate-authority': join(dir, 'ca.crt') },
          },
        ],
        users: [
          {
            name: 'gateway',
            user: {
              'client-certificate': join(dir, 'client.crt'),
              'client-key': join(dir, 'client.key'),
            },
          },
        ],
        contexts: [{ name: 'test', context: { cluster: 'test', user: 'gateway' } }],
        'current-context': 'test',
      })
    )
    initAuth()
  })

  beforeEach(() => {
    seen.length = 0
  })

  afterAll(async () => {
    tls.setDefaultCACertificates(defaultCAs)
    milo.closeAllConnections()
    await new Promise((resolve) => milo.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })

  it('presents the client certificate through getMTLSFetch()', async () => {
    await getMTLSFetch()(`${miloUrl}/openapi/v3`)

    expect(seen).toEqual([expect.objectContaining({ clientCN: CLIENT_CN })])
  })

  it('leaves globalThis.fetch untouched', () => {
    expect(globalThis.fetch).toBe(fetchBeforeInit)
  })

  it('sends a plain fetch to the API server as the caller, without the client certificate', async () => {
    await fetch(`${miloUrl}/apis/example`, { headers: { authorization: 'Bearer user-token' } })

    expect(seen).toEqual([
      { path: '/apis/example', clientCN: undefined, authorization: 'Bearer user-token' },
    ])
  })

  it.each([
    ['getOriginalFetch', getOriginalFetch],
    ['getTelemetryFetch', getTelemetryFetch],
  ])('sends %s() requests without the client certificate', async (_name, getFetch) => {
    await getFetch()(`${miloUrl}/apis/example`, { headers: { authorization: 'Bearer user-token' } })

    expect(seen).toEqual([
      { path: '/apis/example', clientCN: undefined, authorization: 'Bearer user-token' },
    ])
  })

  it('sends federated subgraph requests without the client certificate', async () => {
    const gateway = createGatewayRuntime({
      proxy: { endpoint: `${miloUrl}/graphql` },
      logging: false,
    })
    try {
      const response = await gateway.fetch('http://gw.test/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ hello }' }),
      })
      expect(await response.json()).toEqual({ data: { hello: 'hi' } })
    } finally {
      await gateway.dispose()
    }

    expect(seen.length).toBeGreaterThan(0)
    expect(seen.filter((request) => request.clientCN !== undefined)).toEqual([])
  })
})
