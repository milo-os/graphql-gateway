import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GraphQLError,
  buildSchema,
  defaultFieldResolver,
  execute,
  extendSchema,
  parse,
  type GraphQLFieldResolver,
  type GraphQLObjectType,
} from 'graphql'

// Resolvers call getOriginalFetch() so no client cert is presented.
// Mock it to return whatever globalThis.fetch is at call-time so the existing
// vi.stubGlobal('fetch', spy) plumbing in each describe block continues to
// work without the test having to thread a mock through the auth module.
vi.mock('@/gateway/auth', () => ({
  getK8sServer: () => 'https://k8s.test',
  getOriginalFetch: () => globalThis.fetch,
}))

vi.mock('@/gateway/services/geolocation', () => ({
  lookupIp: vi.fn((ip: string) => ({
    city: 'Mountain View',
    country: 'United States',
    countryCode: 'US',
    formatted: `${ip}@Mountain View, United States`,
  })),
}))

vi.mock('@/gateway/services/user-agent', () => ({
  parseUserAgent: vi.fn((ua: string) => ({
    browser: 'TestBrowser',
    os: 'TestOS',
    formatted: `parsed:${ua}`,
  })),
}))

vi.mock('@/shared/utils', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

import { UpstreamTimeoutError } from '@/gateway/clients/deadline'
import { log } from '@/shared/utils'
import { additionalResolvers } from './resolvers'
import { REQUEST_LOADER_CONCURRENCY, getRequestLoaders } from './resolvers/loaders'
import { additionalTypeDefs } from './typeDefs'

type Resolvers = typeof additionalResolvers
type SessionsResolver = NonNullable<Resolvers['Query']>['sessions']
type DeleteResolver = NonNullable<Resolvers['Mutation']>['deleteSession']
type DeleteOthersResolver = NonNullable<Resolvers['Mutation']>['deleteOtherSessions']
type ServiceConsumersResolver = NonNullable<Resolvers['Query']>['serviceConsumers']

const ctx = (overrides: Record<string, string> = {}) => ({
  headers: { authorization: 'Bearer test', ...overrides },
})

// Mirrors what graphql-yoga puts on context for incoming HTTP requests.
const yogaCtx = (overrides: Record<string, string> = {}) => ({
  request: {
    headers: new Headers({ authorization: 'Bearer test', ...overrides }),
  },
})

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/** Single Organization resource — used when project resolvers enrich owning orgs. */
const acmeOrganization = () =>
  jsonResponse({
    metadata: {
      name: 'acme',
      annotations: { 'kubernetes.io/display-name': 'Acme Corp' },
    },
    spec: {
      type: 'Standard',
      contactInfo: { businessName: 'Acme LLC', name: 'Ada', email: 'ada@acme.test' },
    },
  })

/**
 * Routes project-list / project / org GETs so enrichment lookups don't collide
 * with the primary list response (same pattern as routedFetch for consumers).
 */
const projectOrgRoutedFetch = (routes: {
  projectsList?: Response
  projectByName?: Record<string, Response>
  organizations?: Record<string, Response>
  orgProjects?: Response
  billingBindings?: Record<string, Response>
  billingAccounts?: Record<string, Response>
  fallback?: Response
}) =>
  vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/billingaccountbindings')) {
      const orgMatch = url.match(/\/organizations\/([^/]+)\/control-plane/)
      const orgName = orgMatch ? decodeURIComponent(orgMatch[1]) : ''
      return Promise.resolve(routes.billingBindings?.[orgName] ?? jsonResponse({ items: [] }))
    }
    if (url.includes('/billingaccounts')) {
      const orgMatch = url.match(/\/organizations\/([^/]+)\/control-plane/)
      const orgName = orgMatch ? decodeURIComponent(orgMatch[1]) : ''
      return Promise.resolve(routes.billingAccounts?.[orgName] ?? jsonResponse({ items: [] }))
    }
    if (url.includes('/control-plane/') && url.includes('/projects')) {
      return Promise.resolve(routes.orgProjects ?? jsonResponse({ items: [] }))
    }
    const orgMatch = url.match(/\/organizations\/([^/?]+)$/)
    if (orgMatch) {
      const name = decodeURIComponent(orgMatch[1])
      return Promise.resolve(
        routes.organizations?.[name] ?? routes.fallback ?? new Response('{}', { status: 404 })
      )
    }
    const projectMatch = url.match(/\/projects\/([^/?]+)$/)
    if (projectMatch && !url.includes('/control-plane/')) {
      const name = decodeURIComponent(projectMatch[1])
      return Promise.resolve(
        routes.projectByName?.[name] ?? routes.fallback ?? new Response('{}', { status: 404 })
      )
    }
    if (url.includes('/projects')) {
      return Promise.resolve(routes.projectsList ?? jsonResponse({ items: [] }))
    }
    return Promise.resolve(routes.fallback ?? jsonResponse({ items: [] }))
  })

const acmeBillingWithPayment = () => ({
  billingBindings: {
    acme: jsonResponse({
      items: [
        {
          spec: {
            projectRef: { name: 'proj-a' },
            billingAccountRef: { name: 'ba-1' },
          },
          status: { phase: 'Active' },
        },
        {
          spec: {
            projectRef: { name: 'proj-1' },
            billingAccountRef: { name: 'ba-1' },
          },
          status: { phase: 'Active' },
        },
      ],
    }),
  },
  billingAccounts: {
    acme: jsonResponse({
      items: [
        {
          metadata: { name: 'ba-1' },
          spec: { defaultPaymentMethodRef: { name: 'pm-1' } },
        },
      ],
    }),
  },
})

const callSessions = (
  args: { userID?: string; recentOnly?: boolean } = {},
  context: ReturnType<typeof ctx> = ctx()
) => (additionalResolvers.Query!.sessions as SessionsResolver)(null, args, context)

const callDeleteSession = (args: { id: string }, context: ReturnType<typeof ctx> = ctx()) =>
  (additionalResolvers.Mutation!.deleteSession as DeleteResolver)(null, args, context)

const callDeleteOtherSessions = (
  args: { keepSessionID: string },
  context: ReturnType<typeof ctx> = ctx()
) =>
  (additionalResolvers.Mutation!.deleteOtherSessions as DeleteOthersResolver)(null, args, context)

const callServiceConsumers = (
  args: { producerProject: string; serviceNames?: string[] | null },
  context: ReturnType<typeof ctx> = ctx()
) => (additionalResolvers.Query!.serviceConsumers as ServiceConsumersResolver)(null, args, context)

// Routes fetch responses by URL so the consumer-list call, per-project
// lookups, and per-org lookups can be stubbed independently within a single
// resolver invocation.
const routedFetch = (routes: {
  consumers?: Response
  projects?: Record<string, Response>
  organizations?: Record<string, Response>
  fallback?: Response
}) =>
  vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/serviceconsumers')) {
      return Promise.resolve(routes.consumers ?? jsonResponse({ items: [] }))
    }
    const orgMatch = url.match(/\/organizations\/([^/?]+)$/)
    if (orgMatch) {
      const name = decodeURIComponent(orgMatch[1])
      return Promise.resolve(routes.organizations?.[name] ?? new Response('{}', { status: 404 }))
    }
    const projectMatch = url.match(/\/projects\/([^/?]+)$/)
    if (projectMatch) {
      const name = decodeURIComponent(projectMatch[1])
      return Promise.resolve(routes.projects?.[name] ?? jsonResponse({}, 404))
    }
    return Promise.resolve(routes.fallback ?? jsonResponse({}, 404))
  })

describe('Query.sessions', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('calls milo at the expected URL forwarding the Authorization header', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ items: [] }))
    await callSessions()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe('https://k8s.test/apis/identity.miloapis.com/v1alpha1/sessions')
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer test',
      Accept: 'application/json',
    })
  })

  it('requests status.recent=true when recentOnly is set', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ items: [] }))
    await callSessions({ recentOnly: true })
    const [url] = fetchSpy.mock.calls[0]
    expect(new URL(url as string).searchParams.get('fieldSelector')).toBe('status.recent=true')
  })

  it('throws SESSIONS_LIST_FAILED with the status when a recentOnly list gets a non-OK response', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('bad selector', { status: 400 }))
    await expect(callSessions({ recentOnly: true })).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'SESSIONS_LIST_FAILED', status: 400 }),
    })
  })

  it('throws SESSIONS_LIST_FAILED when a recentOnly list fetch throws', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('ECONNRESET'))
    await expect(callSessions({ recentOnly: true })).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'SESSIONS_LIST_FAILED' }),
    })
  })

  it('reads headers from the yoga-style context.request.headers shape', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ items: [] }))
    await (additionalResolvers.Query!.sessions as SessionsResolver)(
      null,
      {},
      yogaCtx({
        'x-resource-endpoint-prefix': '/apis/iam.miloapis.com/v1alpha1/users/u1/control-plane',
      }) as Parameters<SessionsResolver>[2]
    )

    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe(
      'https://k8s.test/apis/iam.miloapis.com/v1alpha1/users/u1/control-plane/apis/identity.miloapis.com/v1alpha1/sessions'
    )
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer test',
    })
  })

  it('omits the Authorization header entirely when no token is on the context', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ items: [] }))
    await (additionalResolvers.Query!.sessions as SessionsResolver)(null, {}, {
      headers: {},
    } as Parameters<SessionsResolver>[2])

    const [, init] = fetchSpy.mock.calls[0]
    const sent = (init as RequestInit).headers as Record<string, string>
    expect(sent.Authorization).toBeUndefined()
    expect(sent.Accept).toBe('application/json')
  })

  it('honours x-resource-endpoint-prefix when present', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ items: [] }))
    await callSessions({}, ctx({ 'x-resource-endpoint-prefix': '/projects/p1' }))

    const [url] = fetchSpy.mock.calls[0]
    expect(url).toBe('https://k8s.test/projects/p1/apis/identity.miloapis.com/v1alpha1/sessions')
  })

  it('forwards userID as a status.userUID field selector', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ items: [] }))
    await callSessions({ userID: 'target-user' })

    const [url] = fetchSpy.mock.calls[0]
    expect(url).toBe(
      'https://k8s.test/apis/identity.miloapis.com/v1alpha1/sessions?fieldSelector=status.userUID%3Dtarget-user'
    )
  })

  it('enriches each session with parsed user-agent and resolved location', async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        items: [
          {
            metadata: { name: 'sess-1' },
            status: {
              userUID: 'user-42',
              provider: 'zitadel',
              ip: '8.8.8.8',
              fingerprintID: 'fp-1',
              createdAt: '2026-04-28T10:00:00Z',
              lastUpdatedAt: '2026-04-28T11:00:00Z',
              expiresAt: '2026-04-28T22:00:00Z',
              userAgent: 'Mozilla/5.0',
            },
          },
        ],
      })
    )

    const result = await callSessions()
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      id: 'sess-1',
      userUID: 'user-42',
      provider: 'zitadel',
      ipAddress: '8.8.8.8',
      fingerprintID: 'fp-1',
      createdAt: '2026-04-28T10:00:00Z',
      lastUpdatedAt: '2026-04-28T11:00:00Z',
      expiresAt: '2026-04-28T22:00:00Z',
      userAgent: { browser: 'TestBrowser', os: 'TestOS', formatted: 'parsed:Mozilla/5.0' },
      location: expect.objectContaining({ city: 'Mountain View', countryCode: 'US' }),
    })
  })

  it('skips enrichment when ip and userAgent are absent', async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        items: [
          {
            metadata: { name: 'sess-2' },
            status: { userUID: 'u', provider: 'zitadel', createdAt: 'now' },
          },
        ],
      })
    )

    const [session] = await callSessions()
    expect(session.userAgent).toBeNull()
    expect(session.location).toBeNull()
    expect(session.ipAddress).toBeNull()
    expect(session.fingerprintID).toBeNull()
    expect(session.expiresAt).toBeNull()
  })

  it.each([401, 403, 500])(
    'throws SESSIONS_LIST_FAILED with the status when the default list gets a %i',
    async (status) => {
      fetchSpy.mockResolvedValueOnce(new Response('boom', { status }))
      await expect(callSessions()).rejects.toMatchObject({
        extensions: { code: 'SESSIONS_LIST_FAILED', status },
      })
    }
  )

  it('throws SESSIONS_LIST_FAILED when the default list fetch throws', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('network down'))
    await expect(callSessions()).rejects.toMatchObject({
      extensions: { code: 'SESSIONS_LIST_FAILED' },
    })
  })

  it('rethrows an upstream timeout instead of returning an empty list', async () => {
    fetchSpy.mockRejectedValueOnce(
      new UpstreamTimeoutError('https://k8s.test/apis/iam.miloapis.com/v1alpha1/sessions', 10_000)
    )
    await expect(callSessions()).rejects.toMatchObject({ extensions: { code: 'UPSTREAM_TIMEOUT' } })
  })

  it('returns an empty list when items is missing from the upstream payload', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({}))
    expect(await callSessions()).toEqual([])
  })
})

describe('Mutation.deleteSession', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('issues a DELETE to the per-session URL with Authorization', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 200 }))
    await callDeleteSession({ id: 'sess-1' })

    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe('https://k8s.test/apis/identity.miloapis.com/v1alpha1/sessions/sess-1')
    expect((init as RequestInit).method).toBe('DELETE')
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer test',
    })
  })

  it('URL-encodes the id in the path', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 200 }))
    await callDeleteSession({ id: 'a b/c' })

    const [url] = fetchSpy.mock.calls[0]
    expect(url).toBe('https://k8s.test/apis/identity.miloapis.com/v1alpha1/sessions/a%20b%2Fc')
  })

  it('returns true on a 200 response', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 200 }))
    expect(await callDeleteSession({ id: 'sess' })).toBe(true)
  })

  it('returns true on a 404 response (idempotent)', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('not found', { status: 404 }))
    expect(await callDeleteSession({ id: 'sess' })).toBe(true)
  })

  it('throws GraphQLError on non-2xx, non-404 responses', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('boom', { status: 500 }))
    const promise = callDeleteSession({ id: 'sess' })
    await expect(promise).rejects.toBeInstanceOf(GraphQLError)
    await expect(promise).rejects.toMatchObject({
      message: expect.stringContaining('500'),
      extensions: expect.objectContaining({
        code: 'SESSION_DELETE_FAILED',
        status: 500,
      }),
    })
  })
})

describe('Mutation.deleteOtherSessions', () => {
  const SESSIONS = 'https://k8s.test/apis/identity.miloapis.com/v1alpha1/sessions'
  const DAY_MS = 24 * 60 * 60 * 1000
  const session = (name: string, createdAt?: string) => ({
    metadata: { name },
    status: createdAt === undefined ? {} : { createdAt },
  })
  const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString()
  const listBody = (items: unknown[]) => jsonResponse({ items })

  let fetchSpy: ReturnType<typeof vi.fn>

  // Serves the list for GET and a per-id status for DELETE.
  const stubUpstream = (list: Response, deleteStatus: Record<string, number> = {}) => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        const id = decodeURIComponent(url.split('/').pop() ?? '')
        return Promise.resolve(new Response(null, { status: deleteStatus[id] ?? 200 }))
      }
      return Promise.resolve(list)
    })
  }
  const deletedIds = () =>
    fetchSpy.mock.calls
      .filter(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')
      .map(([url]) => decodeURIComponent((url as string).split('/').pop() ?? ''))
      .sort()

  const standardList = () =>
    listBody([
      session('keep', daysAgo(1)),
      session('a', daysAgo(2)),
      session('b', daysAgo(3)),
      session('old', daysAgo(91)),
    ])

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('deletes every other session except the kept one and the over-90-day one', async () => {
    stubUpstream(standardList())
    expect(await callDeleteOtherSessions({ keepSessionID: 'keep' })).toBe(2)
    expect(deletedIds()).toEqual(['a', 'b'])
  })

  it("lists the caller's own sessions with no field selector", async () => {
    stubUpstream(standardList())
    await callDeleteOtherSessions({ keepSessionID: 'keep' })
    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe(SESSIONS)
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test' })
  })

  it('throws BAD_USER_INPUT and deletes nothing when keepSessionID is not in the list', async () => {
    stubUpstream(standardList())
    await expect(callDeleteOtherSessions({ keepSessionID: 'missing' })).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'BAD_USER_INPUT' }),
    })
    expect(deletedIds()).toEqual([])
  })

  it('throws SESSIONS_LIST_FAILED and deletes nothing when the list fetch fails', async () => {
    stubUpstream(new Response('boom', { status: 500 }))
    const promise = callDeleteOtherSessions({ keepSessionID: 'keep' })
    await expect(promise).rejects.toBeInstanceOf(GraphQLError)
    await expect(promise).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'SESSIONS_LIST_FAILED' }),
    })
    expect(deletedIds()).toEqual([])
  })

  it('counts a 404 on delete as deleted', async () => {
    stubUpstream(standardList(), { a: 404 })
    expect(await callDeleteOtherSessions({ keepSessionID: 'keep' })).toBe(2)
  })

  it('attempts every delete and reports SESSION_DELETE_FAILED with counts when one fails', async () => {
    stubUpstream(standardList(), { a: 500 })
    const promise = callDeleteOtherSessions({ keepSessionID: 'keep' })
    await expect(promise).rejects.toMatchObject({
      extensions: expect.objectContaining({
        code: 'SESSION_DELETE_FAILED',
        deleted: 1,
        failed: 1,
      }),
    })
    expect(deletedIds()).toEqual(['a', 'b'])
  })

  it('has at most 5 deletes in flight at once', async () => {
    const others = Array.from({ length: 12 }, (_, i) => session(`s${i}`, daysAgo(1)))
    let inFlight = 0
    let peak = 0
    fetchSpy.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'DELETE') return listBody([session('keep', daysAgo(1)), ...others])
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return new Response(null, { status: 200 })
    })
    expect(await callDeleteOtherSessions({ keepSessionID: 'keep' })).toBe(12)
    expect(peak).toBe(5)
  })

  it('logs and counts a rejected delete as failed', async () => {
    fetchSpy.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'DELETE'
        ? Promise.reject(new Error('socket hang up'))
        : Promise.resolve(listBody([session('keep', daysAgo(1)), session('a', daysAgo(1))]))
    )
    await expect(callDeleteOtherSessions({ keepSessionID: 'keep' })).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'SESSION_DELETE_FAILED', deleted: 0, failed: 1 }),
    })
    expect(log.warn).toHaveBeenCalledWith(
      'milo deleteOtherSessions delete rejected',
      expect.objectContaining({ id: 'a', error: 'socket hang up' })
    )
  })

  it('logs the cause when the list fetch throws', async () => {
    fetchSpy.mockRejectedValue(new Error('ECONNRESET'))
    await expect(callDeleteOtherSessions({ keepSessionID: 'keep' })).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'SESSIONS_LIST_FAILED' }),
    })
    expect(log.error).toHaveBeenCalledWith(
      'Sessions list for deleteOtherSessions failed',
      expect.objectContaining({ error: 'ECONNRESET' })
    )
  })

  it('deletes a session with no usable creation date', async () => {
    stubUpstream(
      listBody([session('keep', daysAgo(1)), session('nodate'), session('garbage', 'not-a-date')])
    )
    expect(await callDeleteOtherSessions({ keepSessionID: 'keep' })).toBe(2)
    expect(deletedIds()).toEqual(['garbage', 'nodate'])
  })

  it('returns 0 and sends no DELETE when only the kept session exists', async () => {
    stubUpstream(listBody([session('keep', daysAgo(1))]))
    expect(await callDeleteOtherSessions({ keepSessionID: 'keep' })).toBe(0)
    expect(deletedIds()).toEqual([])
  })

  it('never deletes the kept session even with many other sessions', async () => {
    const others = Array.from({ length: 12 }, (_, i) => session(`s${i}`, daysAgo(1)))
    stubUpstream(listBody([session('keep', daysAgo(1)), ...others]))
    expect(await callDeleteOtherSessions({ keepSessionID: 'keep' })).toBe(12)
    expect(deletedIds()).not.toContain('keep')
  })
})

describe('Query.serviceConsumers', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  const consumer = (over: {
    name: string
    project?: string
    service?: string
    phase?: string
    decision?: string
    message?: string
    createdAt?: string
  }) => ({
    metadata: { name: over.name, creationTimestamp: over.createdAt ?? '2026-06-01T00:00:00Z' },
    spec: {
      ...(over.service ? { serviceRef: { name: over.service } } : {}),
      ...(over.project ? { consumerProjectRef: { name: over.project } } : {}),
      ...(over.decision ? { approval: { decision: over.decision, message: over.message } } : {}),
    },
    status: over.phase ? { phase: over.phase } : {},
  })

  const project = (description?: string, orgName?: string) =>
    jsonResponse({
      metadata: description ? { annotations: { 'kubernetes.io/description': description } } : {},
      ...(orgName ? { spec: { ownerRef: { name: orgName } } } : {}),
    })

  it('lists consumers in the producer project control plane forwarding Authorization', async () => {
    fetchSpy = routedFetch({ consumers: jsonResponse({ items: [] }) })
    vi.stubGlobal('fetch', fetchSpy)

    await callServiceConsumers({ producerProject: 'prod-proj' })

    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe(
      'https://k8s.test/apis/resourcemanager.miloapis.com/v1alpha1' +
        '/projects/prod-proj/control-plane' +
        '/apis/services.miloapis.com/v1alpha1/serviceconsumers'
    )
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer test',
      Accept: 'application/json',
    })
  })

  it('enriches each consumer with the project display name and owning organization', async () => {
    fetchSpy = routedFetch({
      consumers: jsonResponse({
        items: [consumer({ name: 'sc-1', project: 'alpha', service: 'svc', phase: 'Active' })],
      }),
      projects: { alpha: project("Alice's Project", 'acme') },
      organizations: { acme: acmeOrganization() },
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await callServiceConsumers({ producerProject: 'prod-proj' })
    expect(result).toEqual([
      {
        name: 'sc-1',
        serviceName: 'svc',
        phase: 'Active',
        approvalDecision: null,
        approvalMessage: null,
        requestedAt: '2026-06-01T00:00:00Z',
        consumerProject: {
          name: 'alpha',
          displayName: "Alice's Project",
          organizationName: 'acme',
          organizationDisplayName: 'Acme Corp',
        },
      },
    ])
  })

  it('maps approval decision and message', async () => {
    fetchSpy = routedFetch({
      consumers: jsonResponse({
        items: [
          consumer({
            name: 'sc-2',
            project: 'beta',
            decision: 'Approved',
            message: 'looks good',
          }),
        ],
      }),
      projects: { beta: project('Beta') },
    })
    vi.stubGlobal('fetch', fetchSpy)

    const [row] = await callServiceConsumers({ producerProject: 'p' })
    expect(row.approvalDecision).toBe('Approved')
    expect(row.approvalMessage).toBe('looks good')
  })

  it('falls back to the raw project name when the annotation is missing', async () => {
    fetchSpy = routedFetch({
      consumers: jsonResponse({ items: [consumer({ name: 'sc-3', project: 'gamma' })] }),
      projects: { gamma: project() },
    })
    vi.stubGlobal('fetch', fetchSpy)

    const [row] = await callServiceConsumers({ producerProject: 'p' })
    expect(row.consumerProject).toEqual({
      name: 'gamma',
      displayName: 'gamma',
      organizationName: '',
      organizationDisplayName: null,
    })
  })

  it('falls back to the raw project name when the project lookup times out', async () => {
    fetchSpy = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/serviceconsumers')) {
        return Promise.resolve(
          jsonResponse({ items: [consumer({ name: 'sc-5', project: 'delta' })] })
        )
      }
      return Promise.reject(new UpstreamTimeoutError(url, 10_000))
    })
    vi.stubGlobal('fetch', fetchSpy)

    const [row] = await callServiceConsumers({ producerProject: 'p' })
    expect(row.consumerProject).toMatchObject({ name: 'delta', displayName: 'delta' })
  })

  it('falls back to the raw project name when the project lookup is forbidden', async () => {
    fetchSpy = routedFetch({
      consumers: jsonResponse({ items: [consumer({ name: 'sc-4', project: 'delta' })] }),
      projects: { delta: new Response('forbidden', { status: 403 }) },
    })
    vi.stubGlobal('fetch', fetchSpy)

    const [row] = await callServiceConsumers({ producerProject: 'p' })
    expect(row.consumerProject).toEqual({
      name: 'delta',
      displayName: 'delta',
      organizationName: '',
      organizationDisplayName: null,
    })
  })

  it('filters to the requested services before looking up projects', async () => {
    fetchSpy = routedFetch({
      consumers: jsonResponse({
        items: [
          consumer({ name: 'sc-c1', project: 'proj-c', service: 'compute' }),
          consumer({ name: 'sc-c2', project: 'proj-d', service: 'compute.datumapis.com' }),
          consumer({ name: 'sc-n1', project: 'proj-n', service: 'networking' }),
          consumer({ name: 'sc-x1', project: 'proj-x' }),
        ],
      }),
      projects: {
        'proj-c': project('Project C'),
        'proj-d': project('Project D'),
        'proj-n': project('Project N'),
      },
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await callServiceConsumers({
      producerProject: 'p',
      serviceNames: ['compute', 'compute.datumapis.com'],
    })

    expect(result.map((r) => r.name)).toEqual(['sc-c1', 'sc-c2'])
    const projectCalls = fetchSpy.mock.calls
      .map(([url]) => String(url).match(/\/projects\/([^/?]+)$/)?.[1])
      .filter(Boolean)
    expect(projectCalls.sort()).toEqual(['proj-c', 'proj-d'])
  })

  it.each([undefined, null, []])(
    'returns every consumer when serviceNames is %j',
    async (serviceNames) => {
      fetchSpy = routedFetch({
        consumers: jsonResponse({
          items: [
            consumer({ name: 'sc-1', project: 'a', service: 'compute' }),
            consumer({ name: 'sc-2', project: 'b', service: 'networking' }),
          ],
        }),
      })
      vi.stubGlobal('fetch', fetchSpy)

      const result = await callServiceConsumers({ producerProject: 'p', serviceNames })
      expect(result.map((r) => r.name)).toEqual(['sc-1', 'sc-2'])
    }
  )

  it('fetches each unique project only once', async () => {
    fetchSpy = routedFetch({
      consumers: jsonResponse({
        items: [
          consumer({ name: 'sc-5', project: 'shared' }),
          consumer({ name: 'sc-6', project: 'shared' }),
        ],
      }),
      projects: { shared: project('Shared') },
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await callServiceConsumers({ producerProject: 'p' })
    const projectCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).match(/\/projects\/shared$/)
    )
    expect(projectCalls).toHaveLength(1)
    expect(result.map((r) => r.consumerProject.displayName)).toEqual(['Shared', 'Shared'])
  })

  it('resolves each unique owning organization only once', async () => {
    fetchSpy = routedFetch({
      consumers: jsonResponse({
        items: [
          consumer({ name: 'sc-7', project: 'proj-a' }),
          consumer({ name: 'sc-8', project: 'proj-b' }),
        ],
      }),
      projects: {
        'proj-a': project('Project A', 'acme'),
        'proj-b': project('Project B', 'acme'),
      },
      organizations: { acme: acmeOrganization() },
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await callServiceConsumers({ producerProject: 'p' })
    const orgCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).match(/\/organizations\/acme$/)
    )
    expect(orgCalls).toHaveLength(1)
    expect(result.map((r) => r.consumerProject.organizationDisplayName)).toEqual([
      'Acme Corp',
      'Acme Corp',
    ])
  })
})

describe('Query.organizations', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  const callOrganizations = (args: { limit?: number; cursor?: string; search?: string } = {}) =>
    (
      additionalResolvers.Query!.organizations as (
        r: null,
        a: typeof args,
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, args, ctx())

  it('lists organizations and maps displayName from annotation', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        items: [
          {
            metadata: {
              name: 'acme',
              creationTimestamp: '2024-01-01T00:00:00Z',
              annotations: { 'kubernetes.io/display-name': 'Acme Corp' },
            },
            spec: {
              type: 'Standard',
              contactInfo: { businessName: 'Acme LLC', name: 'Ada', email: 'ada@acme.test' },
            },
            status: {
              conditions: [
                { type: 'Ready', status: 'True' },
                {
                  type: 'OnboardingComplete',
                  status: 'True',
                  reason: 'Complete',
                  message: 'Organization is fully onboarded',
                },
              ],
            },
          },
        ],
        metadata: { continue: 'tok123' },
      })
    )

    const result = (await callOrganizations({ limit: 10 })) as {
      items: unknown[]
      continueToken: string
    }
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      name: 'acme',
      displayName: 'Acme Corp',
      type: 'Standard',
      state: 'True',
      onboardingComplete: true,
      onboardingReason: 'Complete',
      onboardingMessage: 'Organization is fully onboarded',
      contactInfo: { businessName: 'Acme LLC', name: 'Ada', email: 'ada@acme.test' },
      conditions: [
        {
          type: 'Ready',
          status: 'True',
          reason: null,
          message: null,
          lastTransitionTime: null,
          observedGeneration: null,
        },
        {
          type: 'OnboardingComplete',
          status: 'True',
          reason: 'Complete',
          message: 'Organization is fully onboarded',
          lastTransitionTime: null,
          observedGeneration: null,
        },
      ],
    })
    expect(result.continueToken).toBe('tok123')
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/apis/resourcemanager.miloapis.com/v1alpha1/organizations?limit=10'),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test' }),
      })
    )
  })

  it('says when an organization is being deleted', async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        items: [
          { metadata: { name: 'going', deletionTimestamp: '2026-08-20T10:00:00Z' } },
          { metadata: { name: 'staying' } },
        ],
      })
    )

    expect(await callOrganizations({ limit: 10 })).toMatchObject({
      items: [
        { name: 'going', deletionTimestamp: '2026-08-20T10:00:00Z' },
        { name: 'staying', deletionTimestamp: null },
      ],
    })
  })

  it('falls back to name when description annotation is absent', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({ items: [{ metadata: { name: 'plain' }, spec: { type: 'Personal' } }] })
    )
    const result = (await callOrganizations()) as {
      items: { displayName: string; onboardingComplete: boolean }[]
    }
    expect(result.items[0].displayName).toBe('plain')
    expect(result.items[0].onboardingComplete).toBe(false)
  })

  it('maps onboardingComplete false when OnboardingComplete is not True', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        items: [
          {
            metadata: { name: 'pending-org' },
            spec: { type: 'Standard' },
            status: {
              conditions: [
                {
                  type: 'OnboardingComplete',
                  status: 'False',
                  reason: 'PaymentMethodMissing',
                  message:
                    'Organization billing account does not have a ready default payment method',
                },
              ],
            },
          },
        ],
      })
    )
    const result = (await callOrganizations()) as {
      items: {
        onboardingComplete: boolean
        onboardingReason: string | null
        onboardingMessage: string | null
        contactInfo: null
      }[]
    }
    expect(result.items[0]).toMatchObject({
      onboardingComplete: false,
      onboardingReason: 'PaymentMethodMissing',
      onboardingMessage:
        'Organization billing account does not have a ready default payment method',
      contactInfo: null,
    })
  })

  it('substring-searches name, displayName, and company across upstream pages', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        items: [
          {
            metadata: {
              name: 'other',
              annotations: { 'kubernetes.io/display-name': 'Other Co' },
            },
            spec: { type: 'Standard' },
          },
          {
            metadata: {
              name: 'dtn-acme',
              annotations: { 'kubernetes.io/display-name': 'Acme Widget' },
            },
            spec: {
              type: 'Standard',
              contactInfo: { businessName: 'Acme LLC' },
            },
          },
        ],
        metadata: {},
      })
    )
    const result = (await callOrganizations({ search: 'acme', limit: 10 })) as {
      items: { name: string; displayName: string }[]
    }
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({ name: 'dtn-acme', displayName: 'Acme Widget' })
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/organizations?limit=100'),
      expect.anything()
    )
  })

  it('throws UPSTREAM_ERROR with the status when the page fetch is not ok', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 403 }))
    await expect(callOrganizations()).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_ERROR', status: 403 },
    })
  })

  it('throws CURSOR_EXPIRED when milo answers 410 Gone for the continue token', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 410 }))
    await expect(callOrganizations({ cursor: 'stale' })).rejects.toMatchObject({
      extensions: { code: 'CURSOR_EXPIRED', status: 410 },
    })
  })

  it('throws UPSTREAM_ERROR when the page fetch throws', async () => {
    fetchSpy.mockRejectedValue(new Error('network'))
    await expect(callOrganizations()).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_ERROR' },
    })
  })

  it('reports a 410 on a first page as UPSTREAM_ERROR, since there is no cursor to expire', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 410 }))
    await expect(callOrganizations()).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_ERROR', status: 410 },
    })
  })

  it('keeps upstream error detail out of the client-facing message', async () => {
    fetchSpy.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1:443'))
    const error = (await callOrganizations().catch((e: unknown) => e)) as Error
    expect(error.message).not.toContain('10.0.0.1')
    expect(error.message).toMatch(/organizations/)
  })

  it('throws instead of returning a shortened list when a mid-walk search page fails', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        jsonResponse({
          items: [{ metadata: { name: 'acme-1', annotations: {} }, spec: { type: 'Standard' } }],
          metadata: { continue: 'page-2' },
        })
      )
      .mockResolvedValueOnce(new Response('{}', { status: 500 }))

    await expect(callOrganizations({ search: 'acme', limit: 10 })).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_ERROR', status: 500 },
    })
  })
})

describe('Query.organization', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('fetches a single org by name', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({ metadata: { name: 'acme', annotations: {} }, spec: { type: 'Standard' } })
    )
    const result = (await (
      additionalResolvers.Query!.organization as (
        r: null,
        a: { name: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, { name: 'acme' }, ctx())) as { name: string }
    expect(result.name).toBe('acme')
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/organizations/acme'),
      expect.anything()
    )
  })

  it('returns null on 404', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 404 }))
    const result = await (
      additionalResolvers.Query!.organization as (
        r: null,
        a: { name: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, { name: 'missing' }, ctx())
    expect(result).toBeNull()
  })
})

describe('request-scoped loaders', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  const callOrganization = (context: ReturnType<typeof ctx>, name: string): Promise<unknown> =>
    (
      additionalResolvers.Query!.organization as (
        r: null,
        a: { name: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, { name }, context)

  // Lets pending promise chains settle without relying on a fixed microtask count.
  const flush = async (times = 5) => {
    for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r))
  }

  const orgResponse = (displayName: string) =>
    jsonResponse({
      metadata: { name: 'acme', annotations: { 'kubernetes.io/display-name': displayName } },
      spec: { type: 'Standard' },
    })

  it('serves a repeated lookup in one request from a single fetch', async () => {
    fetchSpy.mockResolvedValue(orgResponse('Acme Corp'))
    const context = ctx()

    const first = (await callOrganization(context, 'acme')) as { displayName: string }
    const second = (await callOrganization(context, 'acme')) as { displayName: string }

    expect(first.displayName).toBe('Acme Corp')
    expect(second.displayName).toBe('Acme Corp')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps one request out of another when the bearer token differs', async () => {
    fetchSpy.mockImplementation((_url: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(orgResponse(new Headers(init?.headers).get('authorization') ?? ''))
    )

    const first = (await callOrganization(ctx({ authorization: 'Bearer first' }), 'acme')) as {
      displayName: string
    }
    const second = (await callOrganization(ctx({ authorization: 'Bearer second' }), 'acme')) as {
      displayName: string
    }

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(first.displayName).toBe('Bearer first')
    expect(second.displayName).toBe('Bearer second')
  })

  it('coalesces one failing in-flight lookup for every caller in the request', async () => {
    let release!: (response: Response) => void
    fetchSpy.mockReturnValue(
      new Promise<Response>((resolve) => {
        release = resolve
      })
    )
    const context = ctx()

    const results = Promise.allSettled([
      callOrganization(context, 'acme'),
      callOrganization(context, 'acme'),
    ])
    await flush()
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    release(new Response('forbidden', { status: 403 }))
    const refused = { extensions: { code: 'UPSTREAM_ERROR', status: 403 } }
    expect(await results).toMatchObject([{ reason: refused }, { reason: refused }])

    // The recorded outcome stands for the request: a later alias reuses the
    // failure instead of hammering an upstream that just refused it.
    await expect(callOrganization(context, 'acme')).rejects.toMatchObject(refused)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('records the upstream status so a 403 stays distinguishable from a 404', async () => {
    const loaders = getRequestLoaders(ctx())
    fetchSpy.mockResolvedValueOnce(new Response('forbidden', { status: 403 }))
    fetchSpy.mockResolvedValueOnce(new Response('{}', { status: 404 }))

    await expect(loaders.organization('acme')).resolves.toEqual({ value: null, status: 403 })
    await expect(loaders.organization('gone')).resolves.toEqual({ value: null, status: 404 })
  })

  it('caps the upstream requests one request keeps in flight', async () => {
    let inFlight = 0
    let peak = 0
    const releases: Array<() => void> = []
    fetchSpy.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          inFlight += 1
          peak = Math.max(peak, inFlight)
          releases.push(() => {
            inFlight -= 1
            resolve(orgResponse('Acme Corp'))
          })
        })
    )

    const loaders = getRequestLoaders(ctx())
    const lookups = [
      ...Array.from({ length: 12 }, (_, i) => loaders.organization(`org-${i}`)),
      ...Array.from({ length: 12 }, (_, i) => loaders.project(`proj-${i}`)),
    ]

    await flush()
    // Both loaders share one budget, so distinct org and project lookups do not
    // add up to twice the concurrency.
    expect(fetchSpy).toHaveBeenCalledTimes(REQUEST_LOADER_CONCURRENCY)

    while (releases.length > 0) {
      const batch = releases.splice(0)
      batch.forEach((release) => release())
      await flush()
    }

    await expect(Promise.all(lookups)).resolves.toHaveLength(24)
    expect(fetchSpy).toHaveBeenCalledTimes(24)
    expect(peak).toBeLessThanOrEqual(REQUEST_LOADER_CONCURRENCY)
  })
})

describe('Query.organizationProjects', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  const callOrgProjects = (args: { orgName: string; limit?: number; cursor?: string }) =>
    (
      additionalResolvers.Query!.organizationProjects as (
        r: null,
        a: typeof args,
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, args, ctx())

  it('fetches projects via the org control plane URL', async () => {
    fetchSpy = projectOrgRoutedFetch({
      orgProjects: jsonResponse({
        items: [
          {
            metadata: {
              name: 'proj-1',
              annotations: { 'kubernetes.io/description': 'Project One' },
            },
            spec: { ownerRef: { name: 'acme', kind: 'Organization' } },
          },
        ],
        metadata: {},
      }),
      organizations: { acme: acmeOrganization() },
      ...acmeBillingWithPayment(),
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = (await callOrgProjects({ orgName: 'acme' })) as {
      items: {
        name: string
        displayName: string
        organizationName: string
        organizationDisplayName: string
        organizationBusinessName: string | null
        hasActiveBillingAccount: boolean
        billingAccountName: string | null
      }[]
    }
    expect(result.items[0]).toMatchObject({
      name: 'proj-1',
      displayName: 'Project One',
      organizationName: 'acme',
      organizationDisplayName: 'Acme Corp',
      organizationBusinessName: 'Acme LLC',
      hasActiveBillingAccount: true,
      billingAccountName: 'ba-1',
    })
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '/organizations/acme/control-plane/apis/resourcemanager.miloapis.com/v1alpha1/projects'
      ),
      expect.anything()
    )
  })

  it('throws UPSTREAM_ERROR with the status when the page fetch is not ok', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 403 }))
    await expect(callOrgProjects({ orgName: 'acme' })).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_ERROR', status: 403 },
    })
  })

  it('throws CURSOR_EXPIRED when milo answers 410 Gone for the continue token', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 410 }))
    await expect(callOrgProjects({ orgName: 'acme', cursor: 'stale' })).rejects.toMatchObject({
      extensions: { code: 'CURSOR_EXPIRED', status: 410 },
    })
  })

  it('throws UPSTREAM_ERROR when the page fetch throws', async () => {
    fetchSpy.mockRejectedValue(new Error('network'))
    await expect(callOrgProjects({ orgName: 'acme' })).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_ERROR' },
    })
  })
})

describe('Query.organizationMembers', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  const callOrgMembers = (orgName: string) =>
    (
      additionalResolvers.Query!.organizationMembers as (
        r: null,
        a: { orgName: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown[]>
    )(null, { orgName }, ctx())

  it('merges members and invitations in parallel', async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes('organizationmemberships')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'mbr-1', creationTimestamp: '2024-01-01T00:00:00Z' },
                spec: { userRef: { name: 'user-1' }, roles: [{ name: 'viewer' }] },
                status: {
                  user: {
                    givenName: 'Ada',
                    familyName: 'Lovelace',
                    email: 'ada@example.com',
                    avatarUrl: 'https://cdn.example.com/ada.png',
                  },
                },
              },
            ],
          })
        )
      }
      return Promise.resolve(
        jsonResponse({
          items: [
            {
              metadata: { name: 'inv-1', creationTimestamp: '2024-02-01T00:00:00Z' },
              spec: {
                givenName: 'Bob',
                familyName: 'Builder',
                email: 'bob@example.com',
                roles: [{ name: 'editor' }],
                state: 'Pending',
                expirationDate: '2024-02-08T00:00:00Z',
              },
            },
          ],
        })
      )
    })

    const result = await callOrgMembers('acme')
    expect(result).toHaveLength(2)
    expect(result.find((m: unknown) => (m as { type: string }).type === 'member')).toMatchObject({
      name: 'mbr-1',
      email: 'ada@example.com',
      givenName: 'Ada',
      roles: ['viewer'],
      type: 'member',
      expiresAt: null,
      emailDomain: null,
      userName: 'user-1',
      avatarUrl: 'https://cdn.example.com/ada.png',
    })
    expect(
      result.find((m: unknown) => (m as { type: string }).type === 'invitation')
    ).toMatchObject({
      name: 'inv-1',
      email: 'bob@example.com',
      invitationState: 'Pending',
      expiresAt: '2024-02-08T00:00:00Z',
      emailDomain: null,
      type: 'invitation',
      userName: null,
      avatarUrl: null,
    })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('sets emailDomain only on offers made by email domain joining', async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes('organizationmemberships')) {
        return Promise.resolve(jsonResponse({ items: [] }))
      }
      return Promise.resolve(
        jsonResponse({
          items: [
            {
              metadata: {
                name: 'email-domain-user-1',
                labels: {
                  'iam.miloapis.com/join-method': 'EmailDomain',
                  'iam.miloapis.com/email-domain': 'example.com',
                },
              },
              spec: { email: 'ada@example.com', state: 'Pending' },
            },
            {
              metadata: {
                name: 'inv-1',
                labels: { 'iam.miloapis.com/email-domain': 'example.com' },
              },
              spec: { email: 'bob@example.com', state: 'Pending' },
            },
          ],
        })
      )
    })

    expect(await callOrgMembers('acme')).toMatchObject([
      { name: 'email-domain-user-1', emailDomain: 'example.com' },
      { name: 'inv-1', emailDomain: null },
    ])
  })

  // Owners may only read these at organization level, staff only at platform level.
  const atOrganizationLevel = (url: string) => url.includes('/organizations/acme/control-plane/')
  const oneOfEach = (url: string) =>
    jsonResponse({
      items: [
        url.includes('organizationmemberships')
          ? { metadata: { name: 'mbr-1' }, status: { user: { avatarUrl: 'https://cdn/a.png' } } }
          : { metadata: { name: 'inv-1' }, spec: { email: 'x@y.com' } },
      ],
    })

  it('reads members and invitations at organization level', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        atOrganizationLevel(url) ? oneOfEach(url) : new Response('{}', { status: 403 })
      )
    )

    expect(await callOrgMembers('acme')).toMatchObject([
      { name: 'mbr-1', avatarUrl: 'https://cdn/a.png' },
      { name: 'inv-1' },
    ])
    const paths = fetchSpy.mock.calls.map(([url]) => new URL(url as string).pathname)
    const controlPlane =
      '/apis/resourcemanager.miloapis.com/v1alpha1/organizations/acme/control-plane'
    expect(paths).toEqual([
      `${controlPlane}/apis/resourcemanager.miloapis.com/v1alpha1/namespaces/organization-acme/organizationmemberships`,
      `${controlPlane}/apis/iam.miloapis.com/v1alpha1/namespaces/organization-acme/userinvitations`,
    ])
  })

  it('reads at platform level when the organization refuses the caller', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        atOrganizationLevel(url) ? new Response('{}', { status: 403 }) : oneOfEach(url)
      )
    )

    expect(await callOrgMembers('acme')).toMatchObject([{ name: 'mbr-1' }, { name: 'inv-1' }])
    const paths = fetchSpy.mock.calls.map(([url]) => new URL(url as string).pathname)
    expect(paths.slice(2)).toEqual([
      '/apis/resourcemanager.miloapis.com/v1alpha1/namespaces/organization-acme/organizationmemberships',
      '/apis/iam.miloapis.com/v1alpha1/namespaces/organization-acme/userinvitations',
    ])
  })

  it('does not retry at platform level when Milo fails', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        atOrganizationLevel(url) ? new Response('{}', { status: 500 }) : oneOfEach(url)
      )
    )

    expect(await callOrgMembers('acme')).toEqual([])
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('returns partial results when one fetch fails', async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes('organizationmemberships')) {
        return Promise.resolve(new Response('{}', { status: 403 }))
      }
      return Promise.resolve(
        jsonResponse({
          items: [{ metadata: { name: 'inv-1' }, spec: { email: 'x@y.com', roles: [] } }],
        })
      )
    })
    const result = await callOrgMembers('acme')
    expect(result).toHaveLength(1)
    expect((result[0] as { type: string }).type).toBe('invitation')
  })

  it('returns empty list when fetch throws', async () => {
    fetchSpy.mockRejectedValue(new Error('network'))
    expect(await callOrgMembers('acme')).toEqual([])
  })

  // cloud-portal's OrganizationMembersBatch sends one aliased
  // organizationMembers field per org (#57). Runs the operation through the
  // same graphql.execute the gateway's local-schema plugin uses, and checks
  // every org's upstream calls are dispatched before any of them resolve.
  it('dispatches every aliased field upfront when executed as one operation', async () => {
    const orgs = ['a', 'b', 'c', 'd', 'e']
    const pending: Array<() => void> = []
    fetchSpy.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          pending.push(() => resolve(jsonResponse({ items: [] })))
        })
    )

    const schema = extendSchema(
      buildSchema('type Query { _: String }'),
      parse(additionalTypeDefs),
      {
        assumeValidSDL: true,
      }
    )
    const resolvers = additionalResolvers as Record<
      string,
      Record<string, GraphQLFieldResolver<unknown, unknown>>
    >
    const document = parse(
      `query OrganizationMembersBatch { ${orgs
        .map((o) => `${o}: organizationMembers(orgName: "${o}") { name }`)
        .join(' ')} }`
    )

    const resultPromise = execute({
      schema,
      document,
      contextValue: ctx(),
      fieldResolver: (source, args, context, info) =>
        (resolvers[info.parentType.name]?.[info.fieldName] ?? defaultFieldResolver)(
          source,
          args,
          context,
          info
        ),
    })

    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    expect(fetchSpy).toHaveBeenCalledTimes(orgs.length * 2)

    pending.forEach((release) => release())
    const result = await resultPromise
    expect(result.errors).toBeUndefined()
    expect(Object.keys(result.data ?? {})).toEqual(orgs)
  })
})

describe('Organization.members / Organization.projects', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('resolves nested members from the parent organization name', async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes('organizationmemberships')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'mbr-1' },
                spec: { userRef: { name: 'user-1' }, roles: [{ name: 'viewer' }] },
                status: { user: { email: 'ada@example.com' } },
              },
            ],
          })
        )
      }
      return Promise.resolve(jsonResponse({ items: [] }))
    })

    const result = await (
      additionalResolvers.Organization!.members as (
        p: { name: string },
        a: unknown,
        c: ReturnType<typeof ctx>
      ) => Promise<unknown[]>
    )({ name: 'acme' }, {}, ctx())

    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ name: 'mbr-1', email: 'ada@example.com', type: 'member' })
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/namespaces/organization-acme/organizationmemberships'),
      expect.anything()
    )
  })

  it('resolves nested projects from the parent organization name', async () => {
    fetchSpy = projectOrgRoutedFetch({
      orgProjects: jsonResponse({
        items: [
          {
            metadata: {
              name: 'proj-1',
              annotations: { 'kubernetes.io/description': 'Project One' },
            },
            spec: { ownerRef: { name: 'acme', kind: 'Organization' } },
          },
        ],
        metadata: {},
      }),
      organizations: { acme: acmeOrganization() },
      ...acmeBillingWithPayment(),
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await (
      additionalResolvers.Organization!.projects as (
        p: { name: string },
        a: { limit?: number; cursor?: string },
        c: ReturnType<typeof ctx>
      ) => Promise<{
        items: {
          name: string
          organizationName: string
          hasActiveBillingAccount: boolean
        }[]
      }>
    )({ name: 'acme' }, { limit: 5 }, ctx())

    expect(result.items[0]).toMatchObject({
      name: 'proj-1',
      organizationName: 'acme',
      organizationDisplayName: 'Acme Corp',
      organizationBusinessName: 'Acme LLC',
      hasActiveBillingAccount: true,
      billingAccountName: 'ba-1',
    })
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '/organizations/acme/control-plane/apis/resourcemanager.miloapis.com/v1alpha1/projects?limit=5'
      ),
      expect.anything()
    )
  })
})

describe('Query.projects', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('lists all projects', async () => {
    fetchSpy = projectOrgRoutedFetch({
      projectsList: jsonResponse({
        items: [
          { metadata: { name: 'proj-a', annotations: {} }, spec: { ownerRef: { name: 'acme' } } },
        ],
        metadata: {},
      }),
      organizations: { acme: acmeOrganization() },
      ...acmeBillingWithPayment(),
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await (
      additionalResolvers.Query!.projects as (
        r: null,
        a: object,
        c: ReturnType<typeof ctx>
      ) => Promise<{
        items: {
          name: string
          organizationDisplayName: string
          organizationBusinessName: string | null
          hasActiveBillingAccount: boolean
          billingAccountName: string | null
        }[]
      }>
    )(null, {}, ctx())
    expect(result.items[0]).toMatchObject({
      name: 'proj-a',
      organizationDisplayName: 'Acme Corp',
      organizationBusinessName: 'Acme LLC',
      hasActiveBillingAccount: true,
      billingAccountName: 'ba-1',
      deletionTimestamp: null,
      resourceCleanupMessage: null,
    })
  })

  it('maps deletionTimestamp and ResourceCleanup message on a deleting project', async () => {
    fetchSpy = projectOrgRoutedFetch({
      projectsList: jsonResponse({
        items: [
          {
            metadata: {
              name: 'proj-deleting',
              deletionTimestamp: '2026-08-20T10:00:00Z',
              annotations: {},
            },
            spec: { ownerRef: { name: 'acme' } },
            status: {
              conditions: [
                { type: 'Ready', status: 'True' },
                {
                  type: 'ResourceCleanup',
                  status: 'True',
                  message:
                    'Waiting for project resources to be removed: configmaps "default/billing-export-job" (finalizers: billing.example.com/drain-pending)',
                },
              ],
            },
          },
        ],
        metadata: {},
      }),
      organizations: { acme: acmeOrganization() },
      ...acmeBillingWithPayment(),
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await (
      additionalResolvers.Query!.projects as (
        r: null,
        a: object,
        c: ReturnType<typeof ctx>
      ) => Promise<{
        items: {
          name: string
          state: string | null
          deletionTimestamp: string | null
          resourceCleanupMessage: string | null
        }[]
      }>
    )(null, {}, ctx())
    expect(result.items[0]).toMatchObject({
      name: 'proj-deleting',
      state: 'True',
      deletionTimestamp: '2026-08-20T10:00:00Z',
      resourceCleanupMessage:
        'Waiting for project resources to be removed: configmaps "default/billing-export-job" (finalizers: billing.example.com/drain-pending)',
    })
  })

  it('maps every well-formed status condition, including Suspended', async () => {
    fetchSpy = projectOrgRoutedFetch({
      projectsList: jsonResponse({
        items: [
          {
            metadata: { name: 'proj-suspended', annotations: {} },
            spec: { ownerRef: { name: 'acme' } },
            status: {
              conditions: [
                {
                  type: 'Ready',
                  status: 'True',
                  reason: 'Ready',
                  lastTransitionTime: '2026-08-20T09:00:00Z',
                  observedGeneration: 3,
                },
                { type: 'ResourceCleanup', status: 'False', reason: 'CleanupComplete' },
                {
                  type: 'Suspended',
                  status: 'True',
                  reason: 'BillingSuspended',
                  message: 'Project is suspended for billing reasons',
                },
                { type: '', status: 'True' },
                { type: 'Incomplete' },
              ],
            },
          },
        ],
        metadata: {},
      }),
      organizations: { acme: acmeOrganization() },
      ...acmeBillingWithPayment(),
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await (
      additionalResolvers.Query!.projects as (
        r: null,
        a: object,
        c: ReturnType<typeof ctx>
      ) => Promise<{
        items: {
          name: string
          conditions: {
            type: string
            status: string
            reason: string | null
            message: string | null
            lastTransitionTime: string | null
            observedGeneration: number | null
          }[]
        }[]
      }>
    )(null, {}, ctx())
    expect(result.items[0].conditions).toEqual([
      {
        type: 'Ready',
        status: 'True',
        reason: 'Ready',
        message: null,
        lastTransitionTime: '2026-08-20T09:00:00Z',
        observedGeneration: 3,
      },
      {
        type: 'ResourceCleanup',
        status: 'False',
        reason: 'CleanupComplete',
        message: null,
        lastTransitionTime: null,
        observedGeneration: null,
      },
      {
        type: 'Suspended',
        status: 'True',
        reason: 'BillingSuspended',
        message: 'Project is suspended for billing reasons',
        lastTransitionTime: null,
        observedGeneration: null,
      },
    ])
  })

  it('throws UPSTREAM_ERROR with the status when the page fetch is not ok', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 500 }))
    await expect(
      (
        additionalResolvers.Query!.projects as (
          r: null,
          a: object,
          c: ReturnType<typeof ctx>
        ) => Promise<unknown>
      )(null, {}, ctx())
    ).rejects.toMatchObject({ extensions: { code: 'UPSTREAM_ERROR', status: 500 } })
  })

  it('throws CURSOR_EXPIRED when milo answers 410 Gone for the continue token', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 410 }))
    await expect(
      (
        additionalResolvers.Query!.projects as (
          r: null,
          a: object,
          c: ReturnType<typeof ctx>
        ) => Promise<unknown>
      )(null, { cursor: 'stale' }, ctx())
    ).rejects.toMatchObject({ extensions: { code: 'CURSOR_EXPIRED', status: 410 } })
  })

  it('throws UPSTREAM_ERROR when the page fetch throws', async () => {
    fetchSpy.mockRejectedValue(new Error('network'))
    await expect(
      (
        additionalResolvers.Query!.projects as (
          r: null,
          a: object,
          c: ReturnType<typeof ctx>
        ) => Promise<unknown>
      )(null, {}, ctx())
    ).rejects.toMatchObject({ extensions: { code: 'UPSTREAM_ERROR' } })
  })
})

describe('enrichProjects concurrency (via Query.projects)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  const deferred = <T>() => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  // Lets pending promise chains (fetch -> .json() -> Promise.all setup) settle
  // without relying on a fixed microtask count.
  const flush = async (times = 5) => {
    for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r))
  }

  it('dispatches the org fetch and both billing fetches before any of them resolve', async () => {
    const callOrder: string[] = []
    const org = deferred<Response>()
    const bindings = deferred<Response>()
    const accounts = deferred<Response>()

    fetchSpy = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/billingaccountbindings')) {
        callOrder.push('bindings')
        return bindings.promise
      }
      if (url.includes('/billingaccounts')) {
        callOrder.push('accounts')
        return accounts.promise
      }
      if (/\/organizations\/[^/?]+$/.test(url)) {
        callOrder.push('org')
        return org.promise
      }
      if (url.includes('/projects')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'proj-a', annotations: {} },
                spec: { ownerRef: { name: 'acme' } },
              },
            ],
            metadata: {},
          })
        )
      }
      return Promise.resolve(jsonResponse({ items: [] }))
    })
    vi.stubGlobal('fetch', fetchSpy)

    const resultPromise = (
      additionalResolvers.Query!.projects as (
        r: null,
        a: object,
        c: ReturnType<typeof ctx>
      ) => Promise<{ items: unknown[] }>
    )(null, {}, ctx())

    await flush()

    // If the org stage were still awaited to completion before the billing
    // stage starts (the previous, sequential behavior), only 'org' would be
    // in callOrder at this point. Seeing all three proves both stages were
    // dispatched up front.
    expect(callOrder.sort()).toEqual(['accounts', 'bindings', 'org'])

    org.resolve(acmeOrganization())
    bindings.resolve(jsonResponse({ items: [] }))
    accounts.resolve(jsonResponse({ items: [] }))

    const result = await resultPromise
    expect(result.items).toHaveLength(1)
  })
})

describe('Query.project', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('fetches a single project by name', async () => {
    fetchSpy = projectOrgRoutedFetch({
      projectByName: {
        'proj-a': jsonResponse({
          metadata: { name: 'proj-a', annotations: { 'kubernetes.io/description': 'Alpha' } },
          spec: { ownerRef: { name: 'acme' } },
        }),
      },
      organizations: { acme: acmeOrganization() },
      ...acmeBillingWithPayment(),
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await (
      additionalResolvers.Query!.project as (
        r: null,
        a: { name: string },
        c: ReturnType<typeof ctx>
      ) => Promise<{
        name: string
        displayName: string
        organizationDisplayName: string
        organizationBusinessName: string | null
        hasActiveBillingAccount: boolean
        billingAccountName: string | null
      } | null>
    )(null, { name: 'proj-a' }, ctx())
    expect(result).toMatchObject({
      name: 'proj-a',
      displayName: 'Alpha',
      organizationDisplayName: 'Acme Corp',
      organizationBusinessName: 'Acme LLC',
      hasActiveBillingAccount: true,
      billingAccountName: 'ba-1',
    })
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/projects/proj-a'),
      expect.anything()
    )
  })

  it('returns null on 404', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 404 }))
    const result = await (
      additionalResolvers.Query!.project as (
        r: null,
        a: { name: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, { name: 'gone' }, ctx())
    expect(result).toBeNull()
  })

  // FleetHealthProjectOrgs sends up to 50 aliased project() fields in one
  // operation (#68). Each alias used to resolve its owning organization on
  // its own, so ten aliases across three orgs cost ten org GETs.
  it('shares one organization fetch per org across ten aliased project fields', async () => {
    const orgNames = ['acme', 'globex', 'initech']
    const projectNames = Array.from({ length: 10 }, (_, i) => `proj-${i + 1}`)
    const projects = Object.fromEntries(
      projectNames.map((name, i) => [
        name,
        jsonResponse({
          metadata: { name, annotations: { 'kubernetes.io/description': `Project ${name}` } },
          spec: { ownerRef: { name: orgNames[i % orgNames.length] } },
        }),
      ])
    )
    const organizations = Object.fromEntries(
      orgNames.map((name) => [
        name,
        jsonResponse({
          metadata: { name, annotations: { 'kubernetes.io/display-name': name.toUpperCase() } },
          spec: { type: 'Standard' },
        }),
      ])
    )

    fetchSpy = projectOrgRoutedFetch({ projectByName: projects, organizations })
    vi.stubGlobal('fetch', fetchSpy)

    const schema = extendSchema(
      buildSchema('type Query { _: String }'),
      parse(additionalTypeDefs),
      { assumeValidSDL: true }
    )
    const resolvers = additionalResolvers as Record<
      string,
      Record<string, GraphQLFieldResolver<unknown, unknown>>
    >
    const document = parse(
      `query FleetHealthProjectOrgs { ${projectNames
        .map((name, i) => `p${i}: project(name: "${name}") { name }`)
        .join(' ')} }`
    )

    const result = await execute({
      schema,
      document,
      contextValue: ctx(),
      fieldResolver: (source, args, context, info) =>
        (resolvers[info.parentType.name]?.[info.fieldName] ?? defaultFieldResolver)(
          source,
          args,
          context,
          info
        ),
    })

    expect(result.errors).toBeUndefined()
    expect(Object.keys(result.data ?? {})).toEqual(projectNames.map((_, i) => `p${i}`))

    const callsTo = (pattern: RegExp) =>
      fetchSpy.mock.calls
        .map(([url]) => String(url).match(pattern)?.[1])
        .filter((name): name is string => Boolean(name))
    expect(callsTo(/\/projects\/([^/?]+)$/).sort()).toEqual(projectNames.sort())
    expect(callsTo(/\/organizations\/([^/?]+)$/).sort()).toEqual([...orgNames].sort())
    // Ten projects, three orgs, and each org's two billing lists once.
    expect(fetchSpy).toHaveBeenCalledTimes(10 + 3 + 3 * 2)
  })
})

describe('Query.parseUserAgent and Query.geolocateIP', () => {
  it('parseUserAgent delegates to the user-agent service', () => {
    const result = additionalResolvers.Query!.parseUserAgent(null, {
      userAgent: 'fake',
    })
    expect(result).toEqual({
      browser: 'TestBrowser',
      os: 'TestOS',
      formatted: 'parsed:fake',
    })
  })

  it('geolocateIP delegates to the geolocation service', () => {
    const result = additionalResolvers.Query!.geolocateIP(null, { ip: '1.1.1.1' })
    expect(result).toMatchObject({
      city: 'Mountain View',
      countryCode: 'US',
    })
  })
})

// ─── Quota resolvers ──────────────────────────────────────────────────────────

const mockBucket = (resourceType: string, overrides: Record<string, unknown> = {}) => ({
  metadata: { name: `bucket-${resourceType}`, namespace: 'organization-acme' },
  spec: {
    resourceType,
    consumerRef: { apiGroup: 'resourcemanager.miloapis.com', kind: 'Organization', name: 'acme' },
  },
  status: { allocated: 3, limit: 10, available: 7 },
  ...overrides,
})

const mockRegistration = (resourceType: string, overrides: Record<string, unknown> = {}) => ({
  metadata: {
    name: `reg-${resourceType}`,
    annotations: {
      'kubernetes.io/display-name': `Display ${resourceType}`,
      'kubernetes.io/description': `Desc ${resourceType}`,
    },
    labels: { 'services.miloapis.com/owner': 'core.miloapis.com' },
  },
  spec: { resourceType, type: 'Allocation' },
  ...overrides,
})

describe('Query.orgQuotaBuckets', () => {
  let fetchSpy: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  const call = (orgName: string) =>
    (
      additionalResolvers.Query!.orgQuotaBuckets as (
        r: null,
        a: { orgName: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, { orgName }, ctx())

  it('joins buckets with registrations and resolves display names', async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes('allowancebuckets'))
        return Promise.resolve(jsonResponse({ items: [mockBucket('core.miloapis.com/quotas')] }))
      return Promise.resolve(
        jsonResponse({ items: [mockRegistration('core.miloapis.com/quotas')] })
      )
    })
    const result = (await call('acme')) as { items: unknown[] }
    expect(result.items).toHaveLength(1)
    expect((result.items[0] as Record<string, unknown>).displayName).toBe(
      'Display core.miloapis.com/quotas'
    )
    expect((result.items[0] as Record<string, unknown>).serviceDisplayName).toBe('Platform Core')
    expect((result.items[0] as Record<string, unknown>).allocated).toBe(3)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('filters out Feature-type registrations', async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes('allowancebuckets'))
        return Promise.resolve(jsonResponse({ items: [mockBucket('some.com/feature')] }))
      return Promise.resolve(
        jsonResponse({
          items: [
            {
              ...mockRegistration('some.com/feature'),
              spec: { resourceType: 'some.com/feature', type: 'Feature' },
            },
          ],
        })
      )
    })
    const result = (await call('acme')) as { items: unknown[] }
    expect(result.items).toHaveLength(0)
  })

  it('falls back to hardcoded display name when annotation absent', async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes('allowancebuckets'))
        return Promise.resolve(
          jsonResponse({ items: [mockBucket('compute.datumapis.com/instances')] })
        )
      return Promise.resolve(
        jsonResponse({
          items: [
            {
              metadata: {
                name: 'r',
                annotations: {},
                labels: { 'services.miloapis.com/owner': 'compute.datumapis.com' },
              },
              spec: { resourceType: 'compute.datumapis.com/instances', type: 'Allocation' },
            },
          ],
        })
      )
    })
    const result = (await call('acme')) as {
      items: { displayName: string; serviceDisplayName: string }[]
    }
    expect(result.items[0].displayName).toBe('Instances')
    expect(result.items[0].serviceDisplayName).toBe('Compute')
  })
})

describe('Query.projectQuotaBuckets', () => {
  let fetchSpy: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('fetches from project control plane', async () => {
    fetchSpy.mockImplementation(async () => jsonResponse({ items: [] }))
    const result = (await (
      additionalResolvers.Query!.projectQuotaBuckets as (
        r: null,
        a: { projectName: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, { projectName: 'my-proj' }, ctx())) as { items: unknown[] }
    expect(result.items).toEqual([])
    const urls: string[] = fetchSpy.mock.calls.map((c: unknown[]) => c[0] as string)
    expect(urls.some((u) => u.includes('/projects/my-proj/control-plane'))).toBe(true)
  })
})

describe('Query.orgQuotaGrants', () => {
  let fetchSpy: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  const call = (orgName: string) =>
    (
      additionalResolvers.Query!.orgQuotaGrants as (
        r: null,
        a: { orgName: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, { orgName }, ctx())

  const mockGrant = () => ({
    metadata: {
      name: 'grant-1',
      namespace: 'organization-acme',
      creationTimestamp: '2024-01-01T00:00:00Z',
      labels: {},
    },
    spec: {
      allowances: [
        { resourceType: 'core.miloapis.com/quotas', buckets: [{ amount: 5 }, { amount: 3 }] },
      ],
    },
    status: { conditions: [{ type: 'Active', status: 'True', message: 'ok' }] },
  })

  it('flattens allowances and resolves display names', async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes('resourcegrants'))
        return Promise.resolve(jsonResponse({ items: [mockGrant()] }))
      return Promise.resolve(
        jsonResponse({ items: [mockRegistration('core.miloapis.com/quotas')] })
      )
    })
    const result = (await call('acme')) as {
      items: {
        allowances: { resourceType: string; amount: number; displayName: string }[]
        autoCreated: boolean
        conditions: unknown[]
      }[]
    }
    expect(result.items).toHaveLength(1)
    expect(result.items[0].allowances).toHaveLength(1)
    expect(result.items[0].allowances[0].amount).toBe(8) // 5 + 3
    expect(result.items[0].allowances[0].displayName).toBe('Display core.miloapis.com/quotas')
    expect(result.items[0].autoCreated).toBe(false)
    expect(result.items[0].conditions).toHaveLength(1)
  })

  it('marks autoCreated grants', async () => {
    const autoGrant = {
      metadata: {
        name: 'auto-1',
        namespace: 'organization-acme',
        labels: { 'quota.miloapis.com/auto-created': 'true' },
      },
      spec: { allowances: [] },
      status: { conditions: [] },
    }
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes('resourcegrants'))
        return Promise.resolve(jsonResponse({ items: [autoGrant] }))
      return Promise.resolve(jsonResponse({ items: [] }))
    })
    const result = (await call('acme')) as { items: { autoCreated: boolean }[] }
    expect(result.items[0].autoCreated).toBe(true)
  })
})

describe('Query.projectQuotaGrants', () => {
  let fetchSpy: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('fetches from project control plane', async () => {
    fetchSpy.mockImplementation(async () => jsonResponse({ items: [] }))
    const result = (await (
      additionalResolvers.Query!.projectQuotaGrants as (
        r: null,
        a: { projectName: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, { projectName: 'my-proj' }, ctx())) as { items: unknown[] }
    expect(result.items).toEqual([])
    const urls: string[] = fetchSpy.mock.calls.map((c: unknown[]) => c[0] as string)
    expect(urls.some((u) => u.includes('/projects/my-proj/control-plane'))).toBe(true)
  })
})

describe('Query.users', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  const usersList = {
    items: [
      {
        metadata: { name: 'user-a', creationTimestamp: '2026-01-01T00:00:00Z' },
        spec: { email: 'a@acme.com', givenName: 'Ada', familyName: 'A' },
        status: { platformAccess: 'Approved' },
      },
      {
        metadata: { name: 'user-b' },
        spec: { email: 'b@acme.com' },
        status: { platformAccess: 'Pending' },
      },
    ],
    metadata: { continue: 'next-page' },
  }
  const fraudList = {
    items: [
      {
        spec: { userRef: { name: 'user-a' } },
        status: {
          compositeScore: '30',
          decision: 'REVIEW',
          lastEvaluationTime: '2026-01-01T00:00:00Z',
        },
      },
      {
        spec: { userRef: { name: 'user-a' } },
        status: {
          compositeScore: '80',
          decision: 'DEACTIVATE',
          lastEvaluationTime: '2026-02-01T00:00:00Z',
        },
      },
    ],
  }

  type UsersResult = { items: Array<Record<string, unknown>>; continueToken: string | null }
  const call = (
    args: Record<string, unknown> = {},
    context: unknown = ctx()
  ): Promise<UsersResult> =>
    (
      additionalResolvers.Query!.users as (
        r: unknown,
        a: Record<string, unknown>,
        c: unknown
      ) => Promise<UsersResult>
    )(null, args, context)

  it('says when a user is being deleted', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        jsonResponse({
          items: String(url).includes('/fraudevaluations')
            ? []
            : [
                { metadata: { name: 'going', deletionTimestamp: '2026-08-20T10:00:00Z' } },
                { metadata: { name: 'staying' } },
              ],
        })
      )
    )

    expect((await call({ limit: 50 })).items).toMatchObject([
      { name: 'going', deletionTimestamp: '2026-08-20T10:00:00Z' },
      { name: 'staying', deletionTimestamp: null },
    ])
  })

  it('lists users with the latest fraud score joined, plus platformAccess + continueToken', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        String(url).includes('/fraudevaluations')
          ? jsonResponse(fraudList)
          : jsonResponse(usersList)
      )
    )

    const result = await call({ limit: 50 })

    expect(result.continueToken).toBe('next-page')
    expect(result.items).toEqual([
      expect.objectContaining({
        name: 'user-a',
        email: 'a@acme.com',
        givenName: 'Ada',
        platformAccess: 'Approved',
        fraudScore: '80', // newest evaluation wins
        fraudDecision: 'DEACTIVATE',
        fraudEvaluatedAt: '2026-02-01T00:00:00Z',
      }),
      expect.objectContaining({
        name: 'user-b',
        platformAccess: 'Pending',
        fraudScore: null,
        fraudDecision: null,
        fraudEvaluatedAt: null,
      }),
    ])

    const urls = fetchSpy.mock.calls.map((c) => String(c[0]))
    expect(urls.some((u) => u.includes('/apis/iam.miloapis.com/v1alpha1/users'))).toBe(true)
    expect(urls.some((u) => u.includes('/apis/fraud.miloapis.com/v1alpha1/fraudevaluations'))).toBe(
      true
    )
  })

  it('applies search (email) and platformAccess as field selectors', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        String(url).includes('/fraudevaluations')
          ? jsonResponse({ items: [] })
          : jsonResponse(usersList)
      )
    )

    await call({ search: 'a@acme.com', platformAccess: 'Approved' })

    const usersUrl = fetchSpy.mock.calls.map((c) => String(c[0])).find((u) => u.includes('/users'))!
    const decoded = decodeURIComponent(usersUrl)
    expect(decoded).toContain('spec.email=a@acme.com')
    expect(decoded).toContain('status.platformAccess=Approved')
  })

  it('throws UPSTREAM_ERROR with the status on a non-2xx users response', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        String(url).includes('/fraudevaluations')
          ? jsonResponse({ items: [] })
          : jsonResponse({}, 500)
      )
    )
    await expect(call({})).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_ERROR', status: 500 },
    })
  })

  it('throws CURSOR_EXPIRED when milo answers 410 Gone for the continue token', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        String(url).includes('/fraudevaluations')
          ? jsonResponse({ items: [] })
          : jsonResponse({}, 410)
      )
    )
    await expect(call({ cursor: 'stale' })).rejects.toMatchObject({
      extensions: { code: 'CURSOR_EXPIRED', status: 410 },
    })
  })

  it('still returns users when the fraud fetch fails (scores null)', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        String(url).includes('/fraudevaluations') ? jsonResponse({}, 403) : jsonResponse(usersList)
      )
    )
    const result = await call({})
    expect(result.items[0]).toMatchObject({ name: 'user-a', fraudScore: null })
  })
})

describe('Query.userSummaries', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  const call = (names: string[]) =>
    (
      additionalResolvers.Query!.userSummaries as (
        r: null,
        a: { names: string[] },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, { names }, ctx())

  it('rethrows an upstream timeout for a user lookup instead of dropping the user', async () => {
    fetchSpy.mockImplementation((input: RequestInfo | URL) =>
      String(input).endsWith('/users/u1')
        ? Promise.resolve(
            jsonResponse({ metadata: { name: 'u1' }, spec: { email: 'u1@acme.test' } })
          )
        : Promise.reject(new UpstreamTimeoutError(String(input), 10_000))
    )

    await expect(call(['u1', 'u2'])).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_TIMEOUT' },
    })
  })

  it('still drops a user whose lookup fails for an ordinary reason', async () => {
    fetchSpy.mockImplementation((input: RequestInfo | URL) =>
      String(input).endsWith('/users/u1')
        ? Promise.resolve(
            jsonResponse({ metadata: { name: 'u1' }, spec: { email: 'u1@acme.test' } })
          )
        : Promise.resolve(new Response('nope', { status: 403 }))
    )

    expect(await call(['u1', 'u2'])).toEqual([
      { name: 'u1', email: 'u1@acme.test', givenName: null, familyName: null },
    ])
  })
})

describe('Query.contactGroupMembershipsWithContacts', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  const call = (args: { namespace?: string; cursor?: string } = {}) =>
    (
      additionalResolvers.Query!.contactGroupMembershipsWithContacts as (
        r: null,
        a: typeof args,
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, args, ctx())

  it('throws UPSTREAM_ERROR with the status when the memberships page is not ok', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 500 }))
    await expect(call({ namespace: 'organization-acme' })).rejects.toMatchObject({
      extensions: { code: 'UPSTREAM_ERROR', status: 500 },
    })
  })

  it('throws CURSOR_EXPIRED when milo answers 410 Gone for the continue token', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 410 }))
    await expect(call({ namespace: 'organization-acme', cursor: 'stale' })).rejects.toMatchObject({
      extensions: { code: 'CURSOR_EXPIRED', status: 410 },
    })
  })

  it("returns each membership's own namespace, not the contact's", async () => {
    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/contactgroupmemberships')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'm1', namespace: 'default' },
                spec: {
                  contactRef: { name: 'c1', namespace: 'organization-acme' },
                  contactGroupRef: { name: 'g1', namespace: 'milo-system' },
                },
              },
            ],
            metadata: {},
          })
        )
      }
      return Promise.resolve(
        jsonResponse({ metadata: { name: 'c1', namespace: 'organization-acme' }, spec: {} })
      )
    })
    const result = (await call()) as { items: Array<{ name: string; namespace: string }> }
    expect(result.items[0]).toMatchObject({ name: 'm1', namespace: 'default' })
  })
})

describe('Query.contactMembershipsWithGroups', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('throws UPSTREAM_ERROR with the status when the memberships page is not ok', async () => {
    fetchSpy.mockResolvedValue(new Response('{}', { status: 500 }))
    await expect(
      (
        additionalResolvers.Query!.contactMembershipsWithGroups as (
          r: null,
          a: { namespace?: string },
          c: ReturnType<typeof ctx>
        ) => Promise<unknown>
      )(null, { namespace: 'organization-acme' }, ctx())
    ).rejects.toMatchObject({ extensions: { code: 'UPSTREAM_ERROR', status: 500 } })
  })

  it("returns each membership's own namespace, not the group's", async () => {
    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/contactgroupmemberships')) {
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                metadata: { name: 'm1', namespace: 'organization-acme' },
                spec: {
                  contactRef: { name: 'c1', namespace: 'organization-acme' },
                  contactGroupRef: { name: 'g1', namespace: 'milo-system' },
                },
              },
            ],
            metadata: {},
          })
        )
      }
      return Promise.resolve(
        jsonResponse({ metadata: { name: 'g1', namespace: 'milo-system' }, spec: {} })
      )
    })
    const result = (await (
      additionalResolvers.Query!.contactMembershipsWithGroups as (
        r: null,
        a: { namespace?: string },
        c: ReturnType<typeof ctx>
      ) => Promise<unknown>
    )(null, {}, ctx())) as { items: Array<{ name: string; namespace: string }> }
    expect(result.items[0]).toMatchObject({ name: 'm1', namespace: 'organization-acme' })
  })
})

describe('nested page failure inside organizations { items { projects } }', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('nulls only the failed projects field and keeps the organization list', async () => {
    const fetchSpy = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/projects')) return Promise.resolve(new Response('{}', { status: 410 }))
      return Promise.resolve(
        jsonResponse({
          items: [{ metadata: { name: 'acme', annotations: {} }, spec: { type: 'Standard' } }],
          metadata: {},
        })
      )
    })
    vi.stubGlobal('fetch', fetchSpy)

    const schema = extendSchema(
      buildSchema('type Query { _: String }'),
      parse(additionalTypeDefs),
      {
        assumeValidSDL: true,
      }
    )
    const resolvers = additionalResolvers as Record<
      string,
      Record<string, GraphQLFieldResolver<unknown, unknown>>
    >
    const result = await execute({
      schema,
      document: parse(
        '{ organizations { items { name projects(cursor: "stale") { items { name } } } } }'
      ),
      contextValue: ctx(),
      fieldResolver: (source, args, context, info) =>
        (resolvers[info.parentType.name]?.[info.fieldName] ?? defaultFieldResolver)(
          source,
          args,
          context,
          info
        ),
    })

    expect(result.data).toEqual({ organizations: { items: [{ name: 'acme', projects: null }] } })
    expect(result.errors?.[0]?.extensions).toMatchObject({ code: 'CURSOR_EXPIRED' })
  })
})

describe('status conditions schema', () => {
  const schema = extendSchema(buildSchema('type Query { _: String }'), parse(additionalTypeDefs), {
    assumeValidSDL: true,
  })
  const field = (typeName: string, fieldName: string) =>
    (schema.getType(typeName) as GraphQLObjectType).getFields()[fieldName]

  it('exposes the shared Condition type on Project and Organization', () => {
    expect(schema.getType('Condition')).toBeDefined()
    expect(field('Organization', 'conditions').type.toString()).toBe('[Condition!]!')
    expect(field('Project', 'conditions').type.toString()).toBe('[Condition!]!')
  })

  it.each(['Organization', 'Project', 'User'])('exposes deletionTimestamp on %s', (typeName) => {
    expect(field(typeName, 'deletionTimestamp')?.type.toString()).toBe('String')
  })

  it('deprecates the derived scalars without removing them', () => {
    const deprecated: Array<[string, string]> = [
      ['Organization', 'state'],
      ['Organization', 'onboardingComplete'],
      ['Organization', 'onboardingReason'],
      ['Organization', 'onboardingMessage'],
      ['Project', 'state'],
      ['Project', 'resourceCleanupMessage'],
    ]
    for (const [typeName, fieldName] of deprecated) {
      expect(field(typeName, fieldName).deprecationReason).toBe('Use conditions')
    }
  })
})

describe('per-item enrichment failures', () => {
  afterEach(() => vi.unstubAllGlobals())

  const executeProjects = async (query: string) => {
    const schema = extendSchema(
      buildSchema('type Query { _: String }'),
      parse(additionalTypeDefs),
      {
        assumeValidSDL: true,
      }
    )
    const resolvers = additionalResolvers as Record<
      string,
      Record<string, GraphQLFieldResolver<unknown, unknown>>
    >
    return execute({
      schema,
      document: parse(query),
      contextValue: ctx(),
      fieldResolver: (source, args, context, info) =>
        (resolvers[info.parentType.name]?.[info.fieldName] ?? defaultFieldResolver)(
          source,
          args,
          context,
          info
        ),
    })
  }

  const threeProjects = () =>
    projectOrgRoutedFetch({
      projectsList: jsonResponse({
        items: [
          { metadata: { name: 'proj-a', annotations: {} }, spec: { ownerRef: { name: 'acme' } } },
          { metadata: { name: 'proj-b', annotations: {} }, spec: { ownerRef: { name: 'beta' } } },
          { metadata: { name: 'proj-c', annotations: {} }, spec: { ownerRef: { name: 'gamma' } } },
        ],
        metadata: {},
      }),
      organizations: {
        acme: acmeOrganization(),
        beta: jsonResponse({
          metadata: {
            name: 'beta',
            annotations: { 'kubernetes.io/display-name': 'Beta Inc' },
          },
        }),
        gamma: new Response('forbidden', { status: 403 }),
      },
    })

  it('nulls one row and reports FORBIDDEN on its field path when an org is forbidden', async () => {
    vi.stubGlobal('fetch', threeProjects())

    const result = await executeProjects(
      '{ projects { items { name organizationDisplayName organizationBusinessName } } }'
    )

    expect(result.data).toEqual({
      projects: {
        items: [
          {
            name: 'proj-a',
            organizationDisplayName: 'Acme Corp',
            organizationBusinessName: 'Acme LLC',
          },
          { name: 'proj-b', organizationDisplayName: 'Beta Inc', organizationBusinessName: null },
          { name: 'proj-c', organizationDisplayName: null, organizationBusinessName: null },
        ],
      },
    })
    expect(result.errors).toHaveLength(1)
    expect(result.errors?.[0]?.extensions).toMatchObject({ code: 'FORBIDDEN', status: 403 })
    expect(result.errors?.[0]?.path).toEqual(['projects', 'items', 2, 'organizationDisplayName'])
  })

  it('never returns the raw org name as a display name when the org cannot be read', async () => {
    vi.stubGlobal('fetch', threeProjects())

    const result = (await (
      additionalResolvers.Query!.projects as (
        r: null,
        a: object,
        c: ReturnType<typeof ctx>
      ) => Promise<{ items: { name: string; organizationDisplayName: string | null }[] }>
    )(null, {}, ctx())) as { items: { name: string; organizationDisplayName: string | null }[] }

    expect(result.items.map((item) => item.organizationDisplayName)).toEqual([
      'Acme Corp',
      'Beta Inc',
      null,
    ])
  })

  it('nulls billing fields and reports the failure on hasActiveBillingAccount', async () => {
    vi.stubGlobal(
      'fetch',
      projectOrgRoutedFetch({
        projectsList: jsonResponse({
          items: [
            { metadata: { name: 'proj-a', annotations: {} }, spec: { ownerRef: { name: 'acme' } } },
          ],
          metadata: {},
        }),
        organizations: { acme: acmeOrganization() },
        billingBindings: { acme: new Response('forbidden', { status: 403 }) },
      })
    )

    const result = await executeProjects(
      '{ projects { items { name hasActiveBillingAccount billingAccountName } } }'
    )

    expect(result.data).toEqual({
      projects: {
        items: [{ name: 'proj-a', hasActiveBillingAccount: null, billingAccountName: null }],
      },
    })
    expect(result.errors).toHaveLength(1)
    expect(result.errors?.[0]?.extensions).toMatchObject({ code: 'FORBIDDEN', status: 403 })
    expect(result.errors?.[0]?.path).toEqual(['projects', 'items', 0, 'hasActiveBillingAccount'])
  })

  it('reports false, not null, for a readable org with no active billing binding', async () => {
    vi.stubGlobal(
      'fetch',
      projectOrgRoutedFetch({
        projectsList: jsonResponse({
          items: [
            { metadata: { name: 'proj-a', annotations: {} }, spec: { ownerRef: { name: 'acme' } } },
          ],
          metadata: {},
        }),
        organizations: { acme: acmeOrganization() },
      })
    )

    const result = await executeProjects(
      '{ projects { items { name hasActiveBillingAccount billingAccountName } } }'
    )

    expect(result.data).toEqual({
      projects: {
        items: [{ name: 'proj-a', hasActiveBillingAccount: false, billingAccountName: null }],
      },
    })
    expect(result.errors).toBeUndefined()
  })

  it('nulls billing fields and reports UPSTREAM_UNAVAILABLE when billing fetch throws', async () => {
    const baseFetch = projectOrgRoutedFetch({
      projectsList: jsonResponse({
        items: [
          { metadata: { name: 'proj-a', annotations: {} }, spec: { ownerRef: { name: 'acme' } } },
        ],
        metadata: {},
      }),
      organizations: { acme: acmeOrganization() },
    })
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/billingaccountbindings')) {
        return Promise.reject(new TypeError('network error'))
      }
      return baseFetch(input)
    })

    const result = await executeProjects(
      '{ projects { items { name hasActiveBillingAccount billingAccountName } } }'
    )

    expect(result.data).toEqual({
      projects: {
        items: [{ name: 'proj-a', hasActiveBillingAccount: null, billingAccountName: null }],
      },
    })
    expect(result.errors).toHaveLength(1)
    expect(result.errors?.[0]?.extensions).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' })
    expect(result.errors?.[0]?.path).toEqual(['projects', 'items', 0, 'hasActiveBillingAccount'])
  })

  it('cancels the unread bindings body when the accounts fetch fails', async () => {
    let cancelled = false
    const bindingsBody = new ReadableStream({
      cancel: () => {
        cancelled = true
      },
    })
    vi.stubGlobal(
      'fetch',
      projectOrgRoutedFetch({
        projectsList: jsonResponse({
          items: [
            { metadata: { name: 'proj-a', annotations: {} }, spec: { ownerRef: { name: 'acme' } } },
          ],
          metadata: {},
        }),
        organizations: { acme: acmeOrganization() },
        billingBindings: { acme: new Response(bindingsBody, { status: 200 }) },
        billingAccounts: { acme: new Response('forbidden', { status: 403 }) },
      })
    )

    await executeProjects('{ projects { items { name } } }')

    expect(cancelled).toBe(true)
  })

  it('reports NOT_FOUND on the consumer project when the project was deleted', async () => {
    vi.stubGlobal(
      'fetch',
      routedFetch({
        consumers: jsonResponse({
          items: [{ metadata: { name: 'sc-1' }, spec: { consumerProjectRef: { name: 'gone' } } }],
        }),
      })
    )

    const result = await executeProjects(
      '{ serviceConsumers(producerProject: "p") { name consumerProject { name displayName organizationName organizationDisplayName } } }'
    )

    expect(result.data).toEqual({
      serviceConsumers: [
        {
          name: 'sc-1',
          consumerProject: {
            name: 'gone',
            displayName: 'gone',
            organizationName: '',
            organizationDisplayName: null,
          },
        },
      ],
    })
    expect(result.errors).toHaveLength(1)
    expect(result.errors?.[0]?.extensions).toMatchObject({ code: 'NOT_FOUND', status: 404 })
    expect(result.errors?.[0]?.path).toEqual([
      'serviceConsumers',
      0,
      'consumerProject',
      'organizationDisplayName',
    ])
  })
})
