import { GraphQLError } from 'graphql'
import { getK8sServer, getTelemetryFetch } from '@/gateway/auth'
import { pathOf } from '@/gateway/clients/deadline'
import { log } from '@/shared/utils'
import { type ResolverContext, discardBody, getHeader, rethrowGraphQLError } from './common'

/**
 * Metric and log queries against the telemetry query API
 * (milo-os/telemetry, queryapi). It is an aggregated API server under
 * o11y.miloapis.com with Prometheus- and Loki-shaped routes rather than
 * resources, so supergraph composition never sees it; these fields are the
 * only way to reach it through the gateway.
 *
 * Every call is made with the caller's bearer token against the project's
 * control plane. queryapi confines each query to that project and reviews
 * the caller for the metrics/query or logs/query permission, so the gateway
 * adds no authorization of its own.
 */

const O11Y_PREFIX = '/apis/o11y.miloapis.com/v1alpha1'

/** Prometheus refuses range queries above 11,000 points per series; so do we, before the round trip. */
export const MAX_RANGE_POINTS = 11_000

/** queryapi's own --max-limit default. */
export const MAX_LOG_LIMIT = 5_000
export const DEFAULT_LOG_LIMIT = 100

/**
 * Upper bound on a queryapi response body. queryapi allows 32 MiB, but the
 * GraphQL response that carries it is larger again, and a dashboard panel has
 * no use for that much. Callers narrow the range or raise the step instead.
 */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

const MAX_ERROR_TEXT = 500

export type TelemetryErrorCode =
  | 'BAD_USER_INPUT'
  | 'BAD_QUERY'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'RESPONSE_TOO_LARGE'
  | 'UPSTREAM_UNAVAILABLE'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_ERROR'

/** A metric or log query that failed. Carries a code the client can branch on. */
export class TelemetryQueryError extends GraphQLError {
  constructor(
    message: string,
    extensions: { code: TelemetryErrorCode; status?: number; path?: string },
    originalError?: Error
  ) {
    super(message, { extensions, originalError })
    this.name = 'TelemetryQueryError'
  }
}

const badInput = (message: string) => new TelemetryQueryError(message, { code: 'BAD_USER_INPUT' })

export function telemetryURL(projectName: string, path: string, params?: URLSearchParams): string {
  const base =
    `${getK8sServer()}/apis/resourcemanager.miloapis.com/v1alpha1` +
    `/projects/${encodeURIComponent(projectName)}/control-plane${O11Y_PREFIX}${path}`
  const qs = params?.toString()
  return qs ? `${base}?${qs}` : base
}

// --- Input checks --------------------------------------------------------

const UNIX_SECONDS = /^-?\d+(\.\d+)?$/
const PROM_DURATION = /^(\d+(ms|s|m|h|d|w|y))+$/
const DURATION_PART = /(\d+)(ms|s|m|h|d|w|y)/g
const UNIT_SECONDS: Record<string, number> = {
  ms: 0.001,
  s: 1,
  m: 60,
  h: 3_600,
  d: 86_400,
  w: 604_800,
  y: 31_536_000,
}

/** Parses a Prometheus timestamp (RFC 3339 or Unix seconds) to Unix seconds. */
export function parseTimestamp(value: string): number | undefined {
  if (UNIX_SECONDS.test(value)) return Number(value)
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms / 1000
}

/** Parses a Prometheus step (`30s`, `1h30m`, or float seconds) to seconds. */
export function parseStep(value: string): number | undefined {
  if (UNIX_SECONDS.test(value)) return Number(value)
  if (!PROM_DURATION.test(value)) return undefined
  let seconds = 0
  for (const [, amount, unit] of value.matchAll(DURATION_PART)) {
    seconds += Number(amount) * UNIT_SECONDS[unit]
  }
  return seconds
}

/**
 * Rejects a range query that would return more points per series than
 * MAX_RANGE_POINTS. Values the gateway cannot parse are left for queryapi to
 * reject, so its message reaches the caller unchanged.
 */
export function checkRange(start: string, end: string, step: string): void {
  const stepSeconds = parseStep(step)
  if (stepSeconds !== undefined && stepSeconds <= 0) {
    throw badInput('step must be greater than zero')
  }
  const from = parseTimestamp(start)
  const to = parseTimestamp(end)
  if (from === undefined || to === undefined) return
  if (to < from) throw badInput('end must not be before start')
  if (stepSeconds === undefined) return
  const points = Math.floor((to - from) / stepSeconds) + 1
  if (points > MAX_RANGE_POINTS) {
    throw badInput(
      `The range would return ${points} points per series; the limit is ${MAX_RANGE_POINTS}. Raise step or narrow the range.`
    )
  }
}

export function checkLogLimit(limit: number | null | undefined): number {
  if (limit === null || limit === undefined) return DEFAULT_LOG_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LOG_LIMIT) {
    throw badInput(`limit must be between 1 and ${MAX_LOG_LIMIT}`)
  }
  return limit
}

// --- Transport -----------------------------------------------------------

const codeForStatus = (status: number): TelemetryErrorCode => {
  if (status === 400) return 'BAD_QUERY'
  if (status === 401) return 'UNAUTHENTICATED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 422) return 'RESPONSE_TOO_LARGE'
  if (status === 502) return 'UPSTREAM_UNAVAILABLE'
  if (status === 503 || status === 504) return 'UPSTREAM_TIMEOUT'
  return 'UPSTREAM_ERROR'
}

const tooLarge = (path: string) =>
  new TelemetryQueryError(
    `The ${path} response exceeded ${MAX_RESPONSE_BYTES} bytes. Narrow the range or raise step.`,
    { code: 'RESPONSE_TOO_LARGE', path }
  )

/** Reads a JSON body, refusing anything larger than MAX_RESPONSE_BYTES. */
async function readJson(response: Response, path: string): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'))
  if (declared > MAX_RESPONSE_BYTES) {
    discardBody(response)
    throw tooLarge(path)
  }
  const reader = response.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      void reader.cancel().catch(() => {})
      throw tooLarge(path)
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

interface ErrorEnvelope {
  status?: string
  error?: string
  message?: string
}

const truncate = (text: string) =>
  text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}…` : text

/**
 * Turns a non-OK queryapi response into a TelemetryQueryError. Only a 400
 * repeats queryapi's text, because it describes the caller's own query; other
 * statuses keep a fixed message so internal detail never reaches the client.
 */
async function failedQuery(response: Response, what: string, path: string): Promise<never> {
  const code = codeForStatus(response.status)
  log.warn('telemetry query failed', { what, path, status: response.status })
  if (code === 'BAD_QUERY') {
    let detail = ''
    try {
      const body = (await readJson(response, path)) as ErrorEnvelope | null
      detail = body?.error ?? body?.message ?? ''
    } catch {
      // An unreadable 400 body still means the query was rejected.
    }
    throw new TelemetryQueryError(
      detail ? `Query rejected: ${truncate(detail)}` : 'Query rejected',
      {
        code,
        status: response.status,
        path,
      }
    )
  }
  discardBody(response)
  throw new TelemetryQueryError(`${what} failed with ${response.status}`, {
    code,
    status: response.status,
    path,
  })
}

async function callQueryAPI(
  context: ResolverContext,
  url: string,
  what: string,
  init: { method?: 'GET' | 'POST'; form?: URLSearchParams } = {}
): Promise<unknown> {
  const authorization = getHeader(context, 'authorization')
  const headers: Record<string, string> = {
    ...(authorization ? { Authorization: authorization } : {}),
    Accept: 'application/json',
  }
  if (init.form) headers['Content-Type'] = 'application/x-www-form-urlencoded'
  const path = pathOf(url)

  let response: Response
  try {
    response = await getTelemetryFetch()(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.form?.toString(),
    })
  } catch (error) {
    rethrowGraphQLError(error)
    throw new TelemetryQueryError(
      `${what} failed upstream`,
      { code: 'UPSTREAM_UNAVAILABLE', path },
      error instanceof Error ? error : undefined
    )
  }
  if (!response.ok) return failedQuery(response, what, path)

  let body: ErrorEnvelope | null
  try {
    body = (await readJson(response, path)) as ErrorEnvelope | null
  } catch (error) {
    rethrowGraphQLError(error)
    throw new TelemetryQueryError(
      `${what} returned an unreadable response`,
      { code: 'UPSTREAM_ERROR', path },
      error instanceof Error ? error : undefined
    )
  }
  // Prometheus and Loki can report a failed evaluation inside a 2xx envelope.
  if (body?.status === 'error') {
    throw new TelemetryQueryError(
      body.error ? `Query rejected: ${truncate(body.error)}` : 'Query rejected',
      { code: 'BAD_QUERY', status: response.status, path }
    )
  }
  return body
}

// --- Result mapping ------------------------------------------------------

export interface TelemetryLabel {
  name: string
  value: string
}

export interface MetricSample {
  timestamp: number
  value: string
}

export interface MetricSeries {
  labels: TelemetryLabel[]
  samples: MetricSample[]
}

export type MetricResultType = 'VECTOR' | 'MATRIX' | 'SCALAR' | 'STRING'

export interface MetricQueryResult {
  resultType: MetricResultType
  series: MetricSeries[]
  warnings: string[]
}

export interface LogEntry {
  timestamp: string
  timestampNs: string
  line: string
  labels: TelemetryLabel[]
}

export interface LogQueryResult {
  entries: LogEntry[]
  limitReached: boolean
}

type PromPair = [number | string, string]

interface PromBody {
  data?: { resultType?: string; result?: unknown }
  warnings?: string[]
}

interface LokiBody {
  data?: { resultType?: string; result?: unknown }
}

const toLabels = (metric: Record<string, string> | undefined): TelemetryLabel[] =>
  Object.entries(metric ?? {})
    .map(([name, value]) => ({ name, value: String(value) }))
    .sort((a, b) => a.name.localeCompare(b.name))

const toSample = (pair: PromPair): MetricSample => ({
  timestamp: Number(pair[0]),
  value: String(pair[1]),
})

const RESULT_TYPES: Record<string, MetricResultType> = {
  vector: 'VECTOR',
  matrix: 'MATRIX',
  scalar: 'SCALAR',
  string: 'STRING',
}

/** Flattens a Prometheus query response into series of samples, whatever its resultType. */
export function mapMetricResult(body: PromBody | null): MetricQueryResult {
  const rawType = body?.data?.resultType ?? ''
  const resultType = RESULT_TYPES[rawType]
  if (!resultType) {
    throw new TelemetryQueryError(`Unexpected metric resultType "${rawType}"`, {
      code: 'UPSTREAM_ERROR',
    })
  }
  const result = body?.data?.result
  let series: MetricSeries[] = []
  if (resultType === 'SCALAR' || resultType === 'STRING') {
    series = Array.isArray(result) ? [{ labels: [], samples: [toSample(result as PromPair)] }] : []
  } else if (Array.isArray(result)) {
    series = (
      result as Array<{ metric?: Record<string, string>; value?: PromPair; values?: PromPair[] }>
    ).map((entry) => ({
      labels: toLabels(entry.metric),
      samples:
        resultType === 'VECTOR'
          ? entry.value
            ? [toSample(entry.value)]
            : []
          : (entry.values ?? []).map(toSample),
    }))
  }
  return { resultType, series, warnings: body?.warnings ?? [] }
}

const nsToISO = (ns: string): string => {
  try {
    return new Date(Number(BigInt(ns) / 1_000_000n)).toISOString()
  } catch {
    return ''
  }
}

/**
 * Flattens Loki streams into one list of lines, each carrying its stream's
 * labels, ordered by time in the requested direction. queryapi applies the
 * limit across streams, so the merged list is never longer than limit.
 */
export function mapLogResult(
  body: LokiBody | null,
  limit: number,
  direction: 'backward' | 'forward'
): LogQueryResult {
  const result = body?.data?.resultType === 'streams' ? body.data.result : []
  const entries: Array<LogEntry & { ns: bigint }> = []
  for (const stream of (Array.isArray(result) ? result : []) as Array<{
    stream?: Record<string, string>
    values?: Array<[string, string, ...unknown[]]>
  }>) {
    const labels = toLabels(stream.stream)
    for (const [timestampNs, line] of stream.values ?? []) {
      let ns: bigint
      try {
        ns = BigInt(timestampNs)
      } catch {
        continue
      }
      entries.push({ ns, timestampNs, timestamp: nsToISO(timestampNs), line, labels })
    }
  }
  entries.sort((a, b) => {
    const order = a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0
    return direction === 'backward' ? -order : order
  })
  return {
    entries: entries.map(({ ns: _ns, ...entry }) => entry),
    limitReached: entries.length >= limit,
  }
}

const mapStringList = (body: { data?: unknown } | null): string[] =>
  Array.isArray(body?.data) ? (body.data as unknown[]).map(String) : []

// --- Resolvers -----------------------------------------------------------

export interface MetricsQueryArgs {
  projectName: string
  query: string
  time?: string | null
}

export interface MetricsQueryRangeArgs {
  projectName: string
  query: string
  start: string
  end: string
  step: string
}

export interface MetricsLabelValuesArgs {
  projectName: string
  label: string
  match?: string[] | null
  start?: string | null
  end?: string | null
}

export interface LogsQueryRangeArgs {
  projectName: string
  query: string
  start?: string | null
  end?: string | null
  limit?: number | null
  direction?: 'BACKWARD' | 'FORWARD' | null
}

export interface LogsLabelValuesArgs {
  projectName: string
  label: string
  query?: string | null
  start?: string | null
  end?: string | null
}

const setIf = (params: URLSearchParams, name: string, value: string | null | undefined) => {
  if (value !== null && value !== undefined && value !== '') params.set(name, value)
}

const requireText = (name: string, value: string) => {
  if (!value.trim()) throw badInput(`${name} must not be empty`)
}

const requireProjectAndText = (projectName: string, name: string, value: string) => {
  requireText('projectName', projectName)
  requireText(name, value)
}

export const telemetryResolvers = {
  Query: {
    metricsQuery: async (
      _root: unknown,
      args: MetricsQueryArgs,
      context: ResolverContext
    ): Promise<MetricQueryResult> => {
      requireProjectAndText(args.projectName, 'query', args.query)
      const form = new URLSearchParams({ query: args.query })
      setIf(form, 'time', args.time)
      const body = await callQueryAPI(
        context,
        telemetryURL(args.projectName, '/metrics/api/v1/query'),
        'Metric query',
        { method: 'POST', form }
      )
      return mapMetricResult(body as PromBody)
    },

    metricsQueryRange: async (
      _root: unknown,
      args: MetricsQueryRangeArgs,
      context: ResolverContext
    ): Promise<MetricQueryResult> => {
      requireProjectAndText(args.projectName, 'query', args.query)
      checkRange(args.start, args.end, args.step)
      const form = new URLSearchParams({
        query: args.query,
        start: args.start,
        end: args.end,
        step: args.step,
      })
      const body = await callQueryAPI(
        context,
        telemetryURL(args.projectName, '/metrics/api/v1/query_range'),
        'Metric range query',
        { method: 'POST', form }
      )
      return mapMetricResult(body as PromBody)
    },

    metricsLabelValues: async (
      _root: unknown,
      args: MetricsLabelValuesArgs,
      context: ResolverContext
    ): Promise<string[]> => {
      requireProjectAndText(args.projectName, 'label', args.label)
      const params = new URLSearchParams()
      for (const selector of args.match ?? []) params.append('match[]', selector)
      setIf(params, 'start', args.start)
      setIf(params, 'end', args.end)
      const body = await callQueryAPI(
        context,
        telemetryURL(
          args.projectName,
          `/metrics/api/v1/label/${encodeURIComponent(args.label)}/values`,
          params
        ),
        'Metric label values'
      )
      return mapStringList(body as { data?: unknown })
    },

    logsQueryRange: async (
      _root: unknown,
      args: LogsQueryRangeArgs,
      context: ResolverContext
    ): Promise<LogQueryResult> => {
      requireProjectAndText(args.projectName, 'query', args.query)
      const limit = checkLogLimit(args.limit)
      const direction = args.direction === 'FORWARD' ? 'forward' : 'backward'
      const params = new URLSearchParams({ query: args.query, limit: String(limit), direction })
      setIf(params, 'start', args.start)
      setIf(params, 'end', args.end)
      const body = await callQueryAPI(
        context,
        telemetryURL(args.projectName, '/logs/loki/api/v1/query_range', params),
        'Log query'
      )
      return mapLogResult(body as LokiBody, limit, direction)
    },

    logsLabelValues: async (
      _root: unknown,
      args: LogsLabelValuesArgs,
      context: ResolverContext
    ): Promise<string[]> => {
      requireProjectAndText(args.projectName, 'label', args.label)
      const params = new URLSearchParams()
      setIf(params, 'query', args.query)
      setIf(params, 'start', args.start)
      setIf(params, 'end', args.end)
      const body = await callQueryAPI(
        context,
        telemetryURL(
          args.projectName,
          `/logs/loki/api/v1/label/${encodeURIComponent(args.label)}/values`,
          params
        ),
        'Log label values'
      )
      return mapStringList(body as { data?: unknown })
    },
  },
}
