import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/gateway/auth', () => ({
  getOriginalFetch: () => globalThis.fetch,
  getK8sServer: () => 'https://k8s.test',
}))

vi.mock('@/shared/utils', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

import { UpstreamTimeoutError } from '@/gateway/clients/deadline'
import { additionalResolvers } from '../resolvers'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const stubFetch = (answer: (url: string) => Response | Promise<Response>) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => answer(url))
  )

const query = (name: string, args: Record<string, unknown>): Promise<unknown> => {
  const resolvers = additionalResolvers.Query as unknown as Record<
    string,
    (root: null, args: unknown, context: unknown) => Promise<unknown>
  >
  return resolvers[name](null, args, { headers: { authorization: 'Bearer test' } })
}

const SINGLE_LOOKUPS: [string, Record<string, unknown>][] = [
  ['me', {}],
  ['user', { id: 'u1' }],
  ['organization', { name: 'acme' }],
  ['project', { name: 'proj-1' }],
]

const LISTS: [string, Record<string, unknown>][] = [
  ['userIdentities', { userID: 'u1' }],
  ['serviceConsumers', { producerProject: 'p1' }],
  ['orgQuotaBuckets', { orgName: 'acme' }],
  ['projectQuotaBuckets', { projectName: 'proj-1' }],
  ['orgQuotaGrants', { orgName: 'acme' }],
  ['projectQuotaGrants', { projectName: 'proj-1' }],
]

afterEach(() => vi.unstubAllGlobals())

describe.each([...SINGLE_LOOKUPS, ...LISTS])('Query.%s when milo fails', (name, args) => {
  it.each([401, 403, 500])('throws UPSTREAM_ERROR with the status on a %i', async (status) => {
    stubFetch(() => json({}, status))
    await expect(query(name, args)).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_ERROR', status },
    })
  })

  it('throws UPSTREAM_ERROR without the cause when the request fails', async () => {
    stubFetch(() => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.1:443')))
    const error = await query(name, args).then(
      () => undefined,
      (e: Error) => e
    )
    expect(error).toMatchObject({ extensions: { code: 'UPSTREAM_ERROR' } })
    expect(error?.message).not.toContain('10.0.0.1')
  })
})

describe.each(SINGLE_LOOKUPS)('Query.%s for an item that does not exist', (name, args) => {
  it('returns null on a 404', async () => {
    stubFetch(() => json({}, 404))
    expect(await query(name, args)).toBeNull()
  })
})

describe.each(LISTS)('Query.%s with nothing to list', (name, args) => {
  it('returns no items when milo answers with none', async () => {
    stubFetch(() => json({}))
    expect([[], { items: [] }]).toContainEqual(await query(name, args))
  })
})

describe('quota queries when only the display names fail', () => {
  const RESOURCE_TYPE = 'dns.networking.miloapis.com/dnszones'
  const bucket = { metadata: { name: 'b1' }, spec: { resourceType: RESOURCE_TYPE }, status: {} }
  const grant = {
    metadata: { name: 'g1' },
    spec: { allowances: [{ resourceType: RESOURCE_TYPE, buckets: [{ amount: 5 }] }] },
  }
  const failures: [string, () => Promise<Response>][] = [
    ['is refused', async () => json({}, 403)],
    ['cannot be reached', () => Promise.reject(new Error('network down'))],
    [
      'times out',
      () => Promise.reject(new UpstreamTimeoutError('https://k8s.test/registrations', 10_000)),
    ],
  ]
  const queries: [string, Record<string, unknown>, unknown][] = [
    ['orgQuotaBuckets', { orgName: 'acme' }, bucket],
    ['projectQuotaBuckets', { projectName: 'proj-1' }, bucket],
    ['orgQuotaGrants', { orgName: 'acme' }, grant],
    ['projectQuotaGrants', { projectName: 'proj-1' }, grant],
  ]

  describe.each(queries)('Query.%s', (name, args, item) => {
    it.each(failures)('still lists them when the names request %s', async (_label, fail) => {
      stubFetch((url) => (url.includes('resourceregistrations') ? fail() : json({ items: [item] })))
      expect(await query(name, args)).toMatchObject({ items: [{ name: expect.any(String) }] })
    })
  })
})
