import { config as sharedConfig } from '@/shared/config'
import { log } from '@/shared/utils'

/** Largest delay setTimeout accepts; anything above it silently wraps to 1ms. */
const MAX_TIMER_MS = 2_147_483_647

/**
 * Parses a millisecond duration from the environment. Falls back when the
 * value is unset, non-numeric, zero or negative, and clamps values beyond
 * what a timer can hold. Both cases are logged so a typo in the unit does
 * not pass unnoticed.
 */
export const positiveMillis = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw === '') return fallback
  const parsed = Math.floor(Number(raw))
  if (!Number.isFinite(parsed) || parsed <= 0) {
    log.warn('Ignoring invalid duration from environment', { raw, fallback })
    return fallback
  }
  if (parsed > MAX_TIMER_MS) {
    log.warn('Clamping duration from environment', { raw, clampedTo: MAX_TIMER_MS })
    return MAX_TIMER_MS
  }
  return parsed
}

/**
 * Parses a positive integer limit from the environment. Falls back when the
 * value is unset, non-numeric, zero or negative, and logs the bad value so a
 * typo does not silently remove a limit.
 */
export const positiveInt = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw === '') return fallback
  const parsed = Math.floor(Number(raw))
  if (!Number.isFinite(parsed) || parsed <= 0) {
    log.warn('Ignoring invalid limit from environment', { raw, fallback })
    return fallback
  }
  return parsed
}

/**
 * Parses an on/off switch from the environment. Accepts true/false, 1/0,
 * yes/no and on/off in any case; anything else keeps the fallback and is
 * logged.
 */
export const flag = (raw: string | undefined, fallback: boolean): boolean => {
  if (raw === undefined || raw === '') return fallback
  const value = raw.trim().toLowerCase()
  if (['true', '1', 'yes', 'on'].includes(value)) return true
  if (['false', '0', 'no', 'off'].includes(value)) return false
  log.warn('Ignoring invalid switch from environment', { raw, fallback })
  return fallback
}

/**
 * Environment configuration for the gateway.
 * All values can be overridden via environment variables.
 */
export const env = {
  /** Port for the gateway (default: 4000) */
  port: Number(process.env.PORT) || 4000,

  /** Log level for the gateway */
  logLevel: sharedConfig.logLevel,

  /** Path to the KUBECONFIG file (required) */
  kubeconfigPath: process.env.KUBECONFIG || '',

  /** Path to the committed supergraph SDL (default: ./supergraph/supergraph.graphql) */
  supergraphPath: process.env.SUPERGRAPH_PATH || '',

  /** Deadline for response headers on every upstream call to Milo, in milliseconds (default: 10s) */
  upstreamTimeoutMs: positiveMillis(process.env.UPSTREAM_TIMEOUT_MS, 10_000),

  /**
   * Deadline for response headers on metric and log queries, in milliseconds
   * (default: 35s). The telemetry query API gives a query up to 30s
   * (--query-timeout), so this leaves room for its own 503 to arrive instead
   * of the gateway timing out first.
   */
  telemetryTimeoutMs: positiveMillis(process.env.TELEMETRY_TIMEOUT_MS, 35_000),

  /** OTLP URL for telemetry */
  otlpUrl: process.env.OTLP_URL || '',

  /** OTLP timeout in milliseconds */
  otlpTimeout: Number(process.env.OTLP_TIMEOUT) || 30000,

  /** OTLP queue size */
  otlpQueueSize: Number(process.env.OTLP_QUEUE_SIZE) || 512,

  /** OTLP batch size */
  otlpBatchSize: Number(process.env.OTLP_BATCH_SIZE) || 128,

  /** OTLP scheduled delay in milliseconds */
  otlpScheduledDelayMillis: Number(process.env.OTLP_SCHEDULED_DELAY_MILLIS) || 2000,

  /** OTLP export timeout in milliseconds */
  otlpExportTimeoutMillis: Number(process.env.OTLP_EXPORT_TIMEOUT_MILLIS) || 30000,

  /** Directory containing TLS certificates for HTTPS (tls.crt and tls.key) */
  certDir: process.env.CERT_DIR || '',

  /** Sentry DSN for error and performance monitoring */
  sentryDsn: process.env.SENTRY_DSN || '',

  /** Sentry environment name */
  sentryEnv: process.env.SENTRY_ENV || process.env.NODE_ENV || 'development',

  /** Service version for Sentry release tracking */
  version: process.env.VERSION || 'dev',

  /** Path to the MaxMind GeoLite2-City.mmdb database file */
  maxmindDbPath: process.env.MAXMIND_DB_PATH || '',

  /**
   * Limits on each GraphQL request. The defaults leave a wide margin over the
   * largest operations cloud-portal and staff-portal send, which
   * runtime/limits.test.ts replays from runtime/testdata/portal-operations.json.
   */
  limits: {
    /** Largest request body in bytes (default: 256 KiB). */
    maxBodyBytes: positiveInt(process.env.GRAPHQL_MAX_BODY_BYTES, 256 * 1024),
    /** Deepest field nesting in an operation (default: 12). */
    maxDepth: positiveInt(process.env.GRAPHQL_MAX_DEPTH, 12),
    /**
     * Most aliased fields in an operation (default: 200). cloud-portal lists
     * members for every org a user belongs to in one aliased query, unpaginated.
     */
    maxAliases: positiveInt(process.env.GRAPHQL_MAX_ALIASES, 200),
    /** Most lexical tokens in a document (default: 4000, enough for that 200-org query). */
    maxTokens: positiveInt(process.env.GRAPHQL_MAX_TOKENS, 4000),
    /** Highest graphql-armor cost score for an operation (default: 5000). */
    maxCost: positiveInt(process.env.GRAPHQL_MAX_COST, 5000),
  },

  /**
   * Answer schema introspection (__schema, __type) and keep "did you mean"
   * field suggestions in errors (default: off). Staging turns it on for the
   * portals' codegen.
   */
  introspection: flag(process.env.GRAPHQL_INTROSPECTION, false),

  /** Serve the Hive Laboratory UI and landing page (default: off). */
  laboratory: flag(process.env.GRAPHQL_LABORATORY, false),
}
