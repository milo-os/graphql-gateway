import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GraphQLError,
  buildSchema,
  defaultFieldResolver,
  execute,
  extendSchema,
  parse,
  type GraphQLFieldResolver,
} from 'graphql'

const fetchMock = vi.fn<typeof fetch>()

vi.mock('@/gateway/auth', () => ({
  getK8sServer: () => 'https://k8s.test',
  getOriginalFetch: () => fetchMock,
  getTelemetryFetch: () => fetchMock,
}))

vi.mock('@/shared/utils', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { UpstreamTimeoutError } from '@/gateway/clients/deadline'
import { additionalTypeDefs } from '../typeDefs'
import {
  MAX_LOG_LIMIT,
  MAX_RANGE_POINTS,
  MAX_RESPONSE_BYTES,
  TelemetryQueryError,
  checkRange,
  mapLogResult,
  mapMetricResult,
  parseStep,
  parseTimestamp,
  telemetryResolvers,
  telemetryURL,
} from './telemetry'

const Q = telemetryResolvers.Query
const ctx = { headers: { authorization: 'Bearer user-token' } }
const PROJECT_BASE =
  'https://k8s.test/apis/resourcemanager.miloapis.com/v1alpha1/projects/p1/control-plane' +
  '/apis/o11y.miloapis.com/v1alpha1'

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

const promVector = {
  status: 'success',
  data: {
    resultType: 'vector',
    result: [
      {
        metric: { gateway_name: 'web', __name__: 'envoy_vhost_vcluster_upstream_rq' },
        value: [1765000000.5, '12'],
      },
    ],
  },
}

const lastCall = () => {
  const [input, init] = fetchMock.mock.calls.at(-1)!
  return { url: String(input), init: init ?? {} }
}

const expectCode = async (promise: Promise<unknown>, code: string) => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  )
  expect(error).toBeInstanceOf(GraphQLError)
  expect((error as GraphQLError).extensions.code).toBe(code)
  return error as GraphQLError
}

beforeEach(() => fetchMock.mockReset())
afterEach(() => vi.clearAllMocks())

describe('telemetryURL', () => {
  it('addresses the project control plane and encodes the project name', () => {
    expect(telemetryURL('p 1', '/metrics/api/v1/query')).toBe(
      'https://k8s.test/apis/resourcemanager.miloapis.com/v1alpha1/projects/p%201/control-plane' +
        '/apis/o11y.miloapis.com/v1alpha1/metrics/api/v1/query'
    )
  })

  it('appends query parameters when there are any', () => {
    expect(telemetryURL('p1', '/x', new URLSearchParams({ a: 'b' }))).toBe(`${PROJECT_BASE}/x?a=b`)
    expect(telemetryURL('p1', '/x', new URLSearchParams())).toBe(`${PROJECT_BASE}/x`)
  })
})

describe('parseTimestamp and parseStep', () => {
  it.each([
    ['1765000000', 1765000000],
    ['1765000000.25', 1765000000.25],
    ['2026-01-01T00:00:00Z', 1767225600],
    ['1h', undefined],
    ['nonsense', undefined],
  ])('parseTimestamp(%s) -> %s', (input, expected) => {
    expect(parseTimestamp(input)).toBe(expected)
  })

  it.each([
    ['30', 30],
    ['30s', 30],
    ['5m', 300],
    ['1h30m', 5400],
    ['500ms', 0.5],
    ['1d', 86400],
    ['5x', undefined],
    ['', undefined],
  ])('parseStep(%s) -> %s', (input, expected) => {
    expect(parseStep(input)).toBe(expected)
  })
})

describe('checkRange', () => {
  it('allows a range at the point limit', () => {
    expect(() => checkRange('0', String(MAX_RANGE_POINTS - 1), '1s')).not.toThrow()
  })

  it('refuses a range one point over the limit', () => {
    expect(() => checkRange('0', String(MAX_RANGE_POINTS), '1s')).toThrow(/points per series/)
  })

  it('refuses a zero step and an inverted range', () => {
    expect(() => checkRange('0', '10', '0s')).toThrow(/step/)
    expect(() => checkRange('10', '0', '1s')).toThrow(/before start/)
  })

  it('leaves values it cannot parse for the query API to judge', () => {
    expect(() => checkRange('now-1h', 'now', '15s')).not.toThrow()
    expect(() => checkRange('0', '100000000', 'weird')).not.toThrow()
  })
})

describe('mapMetricResult', () => {
  it('maps a vector to one sample per series with sorted labels', () => {
    expect(mapMetricResult(promVector)).toEqual({
      resultType: 'VECTOR',
      series: [
        {
          labels: [
            { name: '__name__', value: 'envoy_vhost_vcluster_upstream_rq' },
            { name: 'gateway_name', value: 'web' },
          ],
          samples: [{ timestamp: 1765000000.5, value: '12' }],
        },
      ],
      warnings: [],
    })
  })

  it('maps a matrix to one sample per step and keeps warnings', () => {
    const result = mapMetricResult({
      data: {
        resultType: 'matrix',
        result: [
          {
            metric: { a: '1' },
            values: [
              [1, '1'],
              [2, 'NaN'],
            ],
          },
        ],
      },
      warnings: ['partial data'],
    })
    expect(result.series[0].samples).toEqual([
      { timestamp: 1, value: '1' },
      { timestamp: 2, value: 'NaN' },
    ])
    expect(result.warnings).toEqual(['partial data'])
  })

  it('maps a scalar to a single unlabelled series', () => {
    expect(mapMetricResult({ data: { resultType: 'scalar', result: [5, '2'] } }).series).toEqual([
      { labels: [], samples: [{ timestamp: 5, value: '2' }] },
    ])
  })

  it('rejects an unknown resultType', () => {
    expect(() => mapMetricResult({ data: { resultType: 'streams', result: [] } })).toThrow(
      TelemetryQueryError
    )
  })
})

describe('mapLogResult', () => {
  const body = {
    data: {
      resultType: 'streams',
      result: [
        { stream: { severity: 'ERROR', authority: 'a.test' }, values: [['3000000000', 'c']] },
        {
          stream: { severity: 'INFO' },
          values: [
            ['1000000000', 'a'],
            ['2000000000', 'b'],
          ],
        },
      ],
    },
  }

  it('merges streams newest first for backward', () => {
    const result = mapLogResult(body, 100, 'backward')
    expect(result.entries.map((e) => e.line)).toEqual(['c', 'b', 'a'])
    expect(result.entries[0]).toEqual({
      timestamp: '1970-01-01T00:00:03.000Z',
      timestampNs: '3000000000',
      line: 'c',
      labels: [
        { name: 'authority', value: 'a.test' },
        { name: 'severity', value: 'ERROR' },
      ],
    })
    expect(result.limitReached).toBe(false)
  })

  it('merges streams oldest first for forward and reports a full page', () => {
    const result = mapLogResult(body, 3, 'forward')
    expect(result.entries.map((e) => e.line)).toEqual(['a', 'b', 'c'])
    expect(result.limitReached).toBe(true)
  })

  it('returns no entries for a non-stream result', () => {
    expect(mapLogResult({ data: { resultType: 'vector', result: [] } }, 100, 'backward')).toEqual({
      entries: [],
      limitReached: false,
    })
  })
})

describe('Query.metricsQuery', () => {
  it('POSTs a form with the caller token and maps the result', async () => {
    fetchMock.mockResolvedValueOnce(json(promVector))
    const result = await Q.metricsQuery(
      null,
      { projectName: 'p1', query: 'up', time: '1765000000' },
      ctx
    )
    const { url, init } = lastCall()
    expect(url).toBe(`${PROJECT_BASE}/metrics/api/v1/query`)
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer user-token',
      'Content-Type': 'application/x-www-form-urlencoded',
    })
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      query: 'up',
      time: '1765000000',
    })
    expect(result.series).toHaveLength(1)
  })

  it('refuses an empty query or project without calling upstream', async () => {
    await expectCode(
      Q.metricsQuery(null, { projectName: 'p1', query: '  ' }, ctx),
      'BAD_USER_INPUT'
    )
    await expectCode(Q.metricsQuery(null, { projectName: '', query: 'up' }, ctx), 'BAD_USER_INPUT')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('passes a 400 reason through as BAD_QUERY', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ status: 'error', errorType: 'bad_data', error: 'parse error at char 3' }, 400)
    )
    const error = await expectCode(
      Q.metricsQuery(null, { projectName: 'p1', query: 'up{' }, ctx),
      'BAD_QUERY'
    )
    expect(error.message).toBe('Query rejected: parse error at char 3')
    expect(error.extensions.path).toBe(
      '/apis/resourcemanager.miloapis.com/v1alpha1/projects/p1/control-plane/apis/o11y.miloapis.com/v1alpha1/metrics/api/v1/query'
    )
  })

  it('treats an error envelope inside a 2xx as BAD_QUERY', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'error', error: 'bad' }))
    await expectCode(Q.metricsQuery(null, { projectName: 'p1', query: 'up' }, ctx), 'BAD_QUERY')
  })

  it.each([
    [401, 'UNAUTHENTICATED'],
    [403, 'FORBIDDEN'],
    [422, 'RESPONSE_TOO_LARGE'],
    [500, 'UPSTREAM_ERROR'],
    [502, 'UPSTREAM_UNAVAILABLE'],
    [503, 'UPSTREAM_TIMEOUT'],
  ])('maps %i to %s without repeating the upstream text', async (status, code) => {
    fetchMock.mockResolvedValueOnce(json({ message: 'internal detail 10.0.0.1' }, status))
    const error = await expectCode(
      Q.metricsQuery(null, { projectName: 'p1', query: 'up' }, ctx),
      code
    )
    expect(error.message).not.toContain('10.0.0.1')
    expect(error.extensions.status).toBe(status)
  })

  it('lets a gateway deadline surface as UPSTREAM_TIMEOUT', async () => {
    fetchMock.mockRejectedValueOnce(new UpstreamTimeoutError(`${PROJECT_BASE}/metrics`, 35000))
    await expectCode(
      Q.metricsQuery(null, { projectName: 'p1', query: 'up' }, ctx),
      'UPSTREAM_TIMEOUT'
    )
  })

  it('reports a network failure as UPSTREAM_UNAVAILABLE', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expectCode(
      Q.metricsQuery(null, { projectName: 'p1', query: 'up' }, ctx),
      'UPSTREAM_UNAVAILABLE'
    )
  })

  it('refuses a body larger than the cap, declared or streamed', async () => {
    fetchMock.mockResolvedValueOnce(
      json(promVector, 200, { 'content-length': String(MAX_RESPONSE_BYTES + 1) })
    )
    await expectCode(
      Q.metricsQuery(null, { projectName: 'p1', query: 'up' }, ctx),
      'RESPONSE_TOO_LARGE'
    )

    const chunk = new Uint8Array(1024 * 1024)
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_RESPONSE_BYTES) return controller.close()
        sent += chunk.byteLength
        controller.enqueue(chunk)
      },
    })
    fetchMock.mockResolvedValueOnce(new Response(stream, { status: 200 }))
    await expectCode(
      Q.metricsQuery(null, { projectName: 'p1', query: 'up' }, ctx),
      'RESPONSE_TOO_LARGE'
    )
  })
})

describe('Query.metricsQueryRange', () => {
  it('sends start, end and step', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ status: 'success', data: { resultType: 'matrix', result: [] } })
    )
    const result = await Q.metricsQueryRange(
      null,
      { projectName: 'p1', query: 'up', start: '0', end: '600', step: '60s' },
      ctx
    )
    const { url, init } = lastCall()
    expect(url).toBe(`${PROJECT_BASE}/metrics/api/v1/query_range`)
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      query: 'up',
      start: '0',
      end: '600',
      step: '60s',
    })
    expect(result).toEqual({ resultType: 'MATRIX', series: [], warnings: [] })
  })

  it('refuses an oversized range before calling upstream', async () => {
    await expectCode(
      Q.metricsQueryRange(
        null,
        { projectName: 'p1', query: 'up', start: '0', end: '86400', step: '1s' },
        ctx
      ),
      'BAD_USER_INPUT'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('Query.metricsLabelValues', () => {
  it('encodes the label and repeats match[]', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'success', data: ['web', 'api'] }))
    const values = await Q.metricsLabelValues(
      null,
      { projectName: 'p1', label: 'gateway_name', match: ['up', 'down'], start: '1h' },
      ctx
    )
    const { url, init } = lastCall()
    expect(init.method).toBe('GET')
    const parsed = new URL(url)
    expect(parsed.pathname).toMatch(/\/metrics\/api\/v1\/label\/gateway_name\/values$/)
    expect(parsed.searchParams.getAll('match[]')).toEqual(['up', 'down'])
    expect(parsed.searchParams.get('start')).toBe('1h')
    expect(values).toEqual(['web', 'api'])
  })
})

describe('Query.logsQueryRange', () => {
  it('defaults to 100 lines, newest first', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ status: 'success', data: { resultType: 'streams', result: [] } })
    )
    await Q.logsQueryRange(null, { projectName: 'p1', query: '{severity="ERROR"}' }, ctx)
    const parsed = new URL(lastCall().url)
    expect(parsed.pathname).toMatch(/\/logs\/loki\/api\/v1\/query_range$/)
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      query: '{severity="ERROR"}',
      limit: '100',
      direction: 'backward',
    })
  })

  it('passes limit, direction and range through', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ status: 'success', data: { resultType: 'streams', result: [] } })
    )
    await Q.logsQueryRange(
      null,
      {
        projectName: 'p1',
        query: '{a="b"}',
        start: '2026-01-01T00:00:00Z',
        end: '2026-01-01T01:00:00Z',
        limit: 10,
        direction: 'FORWARD',
      },
      ctx
    )
    expect(Object.fromEntries(new URL(lastCall().url).searchParams)).toMatchObject({
      limit: '10',
      direction: 'forward',
      start: '2026-01-01T00:00:00Z',
      end: '2026-01-01T01:00:00Z',
    })
  })

  it.each([0, -1, MAX_LOG_LIMIT + 1, 1.5])('refuses limit %s', async (limit) => {
    await expectCode(
      Q.logsQueryRange(null, { projectName: 'p1', query: '{a="b"}', limit }, ctx),
      'BAD_USER_INPUT'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('Query.logsLabelValues', () => {
  it('scopes values with a stream selector', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'success', data: ['ERROR', 'INFO'] }))
    const values = await Q.logsLabelValues(
      null,
      { projectName: 'p1', label: 'severity', query: '{authority="a.test"}' },
      ctx
    )
    const parsed = new URL(lastCall().url)
    expect(parsed.pathname).toMatch(/\/logs\/loki\/api\/v1\/label\/severity\/values$/)
    expect(parsed.searchParams.get('query')).toBe('{authority="a.test"}')
    expect(values).toEqual(['ERROR', 'INFO'])
  })
})

describe('telemetry schema', () => {
  const schema = extendSchema(buildSchema('type Query { _: String }'), parse(additionalTypeDefs), {
    assumeValidSDL: true,
  })
  const resolvers = telemetryResolvers as unknown as Record<
    string,
    Record<string, GraphQLFieldResolver<unknown, unknown>>
  >
  const run = (query: string) =>
    execute({
      schema,
      document: parse(query),
      contextValue: ctx,
      fieldResolver: (source, args, context, info) =>
        (resolvers[info.parentType.name]?.[info.fieldName] ?? defaultFieldResolver)(
          source,
          args,
          context,
          info
        ),
    })

  it('resolves a range query end to end, enum and all', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        status: 'success',
        data: { resultType: 'matrix', result: [{ metric: { a: '1' }, values: [[1, '2']] }] },
      })
    )
    const result = await run(`{
      metricsQueryRange(projectName: "p1", query: "up", start: "0", end: "60", step: "30s") {
        resultType
        series { labels { name value } samples { timestamp value } }
        warnings
      }
    }`)
    expect(result.errors).toBeUndefined()
    expect(result.data).toEqual({
      metricsQueryRange: {
        resultType: 'MATRIX',
        series: [{ labels: [{ name: 'a', value: '1' }], samples: [{ timestamp: 1, value: '2' }] }],
        warnings: [],
      },
    })
  })

  it('applies the schema defaults for logsQueryRange', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ status: 'success', data: { resultType: 'streams', result: [] } })
    )
    const result = await run(`{
      logsQueryRange(projectName: "p1", query: "{a=\\"b\\"}") { entries { line } limitReached }
    }`)
    expect(result.errors).toBeUndefined()
    expect(Object.fromEntries(new URL(lastCall().url).searchParams)).toMatchObject({
      limit: '100',
      direction: 'backward',
    })
  })

  it('reports a typed error on the field', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 403))
    const result = await run(`{ metricsQuery(projectName: "p1", query: "up") { resultType } }`)
    expect(result.errors?.[0].extensions.code).toBe('FORBIDDEN')
    expect(result.errors?.[0].path).toEqual(['metricsQuery'])
  })
})
