import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createGatewayRuntime } from '@graphql-hive/gateway'
import { createSchema, createYoga } from 'graphql-yoga'
import { env } from '@/gateway/config'
import {
  operationLimitPlugins,
  schemaExposureOptions,
  schemaExposurePlugins,
  type LimitName,
  type SchemaExposure,
} from './limits'
import portalOperations from './testdata/portal-operations.json'

vi.mock('@/shared/utils', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

const limits = env.limits

/** A schema that nests without end, so depth and cost can be pushed anywhere. */
const typeDefs = /* GraphQL */ `
  type Query {
    hello: String
    count(values: [Int]): Int
    node: Node
  }
  type Node {
    name: String
    child: Node
  }
`

let upstream: Server
let upstreamUrl = ''

beforeAll(async () => {
  const node = { name: 'n', child: () => node }
  const yoga = createYoga({
    schema: createSchema({
      typeDefs,
      resolvers: {
        Query: {
          hello: () => 'hi',
          count: (_: unknown, args: { values?: number[] }) => args.values?.length ?? 0,
          node: () => node,
        },
      },
    }),
    logging: false,
  })
  upstream = createServer(yoga)
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/graphql`
})

afterAll(() => new Promise<void>((resolve) => upstream.close(() => resolve())))

const PRODUCTION: SchemaExposure = { introspection: false, laboratory: false }

/** A gateway wired the way runtime/index.ts wires the production one. */
const buildGateway = (exposure: SchemaExposure) => {
  const rejected: LimitName[] = []
  const gateway = createGatewayRuntime({
    proxy: { endpoint: upstreamUrl },
    logging: false,
    ...schemaExposureOptions(exposure),
    plugins: () => [
      ...operationLimitPlugins(limits, (limit) => rejected.push(limit)),
      ...schemaExposurePlugins(exposure),
    ],
  })
  return { gateway, rejected }
}

type Body = { data?: Record<string, unknown> | null; errors?: { message: string }[] }

type Built = ReturnType<typeof buildGateway>

/** Builds the gateway once the upstream is listening, and disposes of it after. */
const useGateway = (exposure: SchemaExposure): Built => {
  const built = {} as Built
  beforeAll(() => {
    Object.assign(built, buildGateway(exposure))
  })
  afterAll(() => built.gateway.dispose())
  return built
}

const post = async (
  gateway: Built['gateway'],
  query: string,
  variables: Record<string, unknown> = {}
) => {
  const response = await gateway.fetch('http://gw.test/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  return { status: response.status, body: (await response.json()) as Body }
}

/** `{ node { child { ... { name } } } }` with `levels` levels of fields. */
const nested = (levels: number): string => {
  let selection = 'name'
  for (let i = 0; i < levels - 2; i++) selection = `child { ${selection} }`
  return `node { ${selection} }`
}

const messages = (body: Body) => (body.errors ?? []).map((e) => e.message).join('\n')

describe('operation limits', () => {
  const built = useGateway(PRODUCTION)

  it('uses the documented defaults', () => {
    expect({
      limits,
      introspection: env.introspection,
      laboratory: env.laboratory,
    }).toEqual({
      limits: {
        maxBodyBytes: 262_144,
        maxDepth: 12,
        maxAliases: 200,
        maxTokens: 4000,
        maxCost: 5000,
      },
      introspection: false,
      laboratory: false,
    })
  })

  it.each([
    [
      'depth',
      `{ ${nested(limits.maxDepth)} }`,
      `{ ${nested(limits.maxDepth + 1)} }`,
      new RegExp(`depth limit of ${limits.maxDepth}`),
    ],
    [
      'aliases',
      `{ ${Array.from({ length: limits.maxAliases }, (_, i) => `a${i}: hello`).join(' ')} }`,
      `{ ${Array.from({ length: limits.maxAliases + 1 }, (_, i) => `a${i}: hello`).join(' ')} }`,
      new RegExp(`Aliases limit of ${limits.maxAliases} exceeded`),
    ],
    [
      'tokens',
      // `{ count ( values : [` and `] ) }` are 8 tokens around the list, and
      // graphql-armor counts the end of the document as one more.
      `{ count(values: [${'1 '.repeat(limits.maxTokens - 9)}]) }`,
      `{ count(values: [${'1 '.repeat(limits.maxTokens - 8)}]) }`,
      new RegExp(`Token limit of ${limits.maxTokens} exceeded`),
    ],
    [
      'cost',
      // Each depth-12 branch costs about 428, so 11 fit under 5000 and 12 do not.
      `{ ${Array(11).fill(nested(12)).join(' ')} }`,
      `{ ${Array(12).fill(nested(12)).join(' ')} }`,
      new RegExp(`Query Cost limit of ${limits.maxCost} exceeded`),
    ],
  ] as const)(
    '%s: accepts the limit and rejects one past it',
    async (limit, under, over, error) => {
      built.rejected.length = 0
      const ok = await post(built.gateway, under)
      expect(ok.body.errors).toBeUndefined()
      expect(ok.body.data).toBeTruthy()
      expect(built.rejected).toEqual([])

      const refused = await post(built.gateway, over)
      expect(refused.body.data).toBeUndefined()
      expect(messages(refused.body)).toMatch(error)
      expect(built.rejected).toContain(limit)
    }
  )

  it('accepts every operation the portals send, as captured from their main branches', async () => {
    expect(portalOperations.operations.length).toBeGreaterThan(20)
    for (const op of portalOperations.operations) {
      built.rejected.length = 0
      // The test upstream lacks the portals' fields, so validation fails on
      // those; what matters is that no limit fired.
      await post(built.gateway, op.query, op.variables)
      expect({ op: op.operationName, rejected: built.rejected }).toEqual({
        op: op.operationName,
        rejected: [],
      })
    }
  })

  /** cloud-portal's org list asks for every org's members in one aliased query. */
  const membersBatch = (orgs: number) =>
    `query OrganizationMembersBatch {\n${Array.from(
      { length: orgs },
      (_, i) =>
        `org_${i}: organizationMembers(orgName: "org-${i}-abcdefgh") { name givenName familyName email avatarUrl type __typename }`
    ).join('\n')}\n}`

  it("accepts cloud-portal's member batch up to the alias limit", async () => {
    built.rejected.length = 0
    await post(built.gateway, membersBatch(limits.maxAliases))
    expect(built.rejected).toEqual([])

    await post(built.gateway, membersBatch(limits.maxAliases + 1))
    expect(built.rejected).toContain('aliases')
  })
})

describe('schema exposure', () => {
  const introspect = '{ __schema { queryType { name } } }'

  describe('production (introspection and Laboratory off)', () => {
    const built = useGateway(PRODUCTION)

    it('rejects __schema and __type', async () => {
      expect(messages((await post(built.gateway, introspect)).body)).toMatch(/introspection/i)
      expect(
        messages((await post(built.gateway, '{ __type(name: "Query") { name } }')).body)
      ).toMatch(/introspection/i)
    })

    it('still answers __typename, which urql adds to every selection', async () => {
      expect((await post(built.gateway, '{ __typename hello }')).body).toEqual({
        data: { __typename: 'Query', hello: 'hi' },
      })
    })

    it('drops "Did you mean" suggestions from validation errors', async () => {
      const text = messages((await post(built.gateway, '{ helo }')).body)
      expect(text).toMatch(/Cannot query field "helo"/)
      expect(text).not.toMatch(/Did you mean/)
    })

    it('serves no Laboratory and no landing page', async () => {
      const lab = await built.gateway.fetch('http://gw.test/graphql', {
        headers: { accept: 'text/html' },
      })
      expect(lab.headers.get('content-type') ?? '').not.toContain('text/html')
      const landing = await built.gateway.fetch('http://gw.test/', {
        headers: { accept: 'text/html' },
      })
      expect(landing.status).toBe(404)
      expect(await landing.text()).not.toMatch(/<html/i)
    })
  })

  describe('with GRAPHQL_INTROSPECTION and GRAPHQL_LABORATORY on (staging)', () => {
    const built = useGateway({ introspection: true, laboratory: true })

    it('answers introspection', async () => {
      expect((await post(built.gateway, introspect)).body).toEqual({
        data: { __schema: { queryType: { name: 'Query' } } },
      })
    })

    it('keeps "Did you mean" suggestions', async () => {
      expect(messages((await post(built.gateway, '{ helo }')).body)).toMatch(/Did you mean "hello"/)
    })

    it('serves the Laboratory', async () => {
      const lab = await built.gateway.fetch('http://gw.test/graphql', {
        headers: { accept: 'text/html' },
      })
      expect(lab.status).toBe(200)
      expect(lab.headers.get('content-type')).toContain('text/html')
    })
  })
})
