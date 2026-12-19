import { createGatewayRuntime } from '@graphql-hive/gateway'
import { useOpenTelemetry } from '@graphql-hive/plugin-opentelemetry'
import { unifiedGraphHandler } from '@graphql-hive/router-runtime'
import { env } from '@/gateway/config'
import { usePrometheusMetrics } from '@/gateway/metrics/metrics'
import { useGatewayLocalSchema } from '@/gateway/graphql'
import { getSupergraph } from './supergraph'
import { useForwardUserAgent } from './user-agent'
import { operationLimitPlugins, schemaExposureOptions, schemaExposurePlugins } from './limits'

export { initializeGateway, isSupergraphReady } from './supergraph'

/**
 * Gateway runtime instance.
 * Uses the SDL committed under `supergraph/`, loaded once at boot.
 */
export const gateway = createGatewayRuntime({
  supergraph: getSupergraph,
  logging: env.logLevel,
  unifiedGraphHandler,
  // Laboratory, landing page and introspection are off unless the
  // environment turns them on (GRAPHQL_LABORATORY, GRAPHQL_INTROSPECTION).
  ...schemaExposureOptions(env),
  plugins: (ctx) => [
    // Depth, alias, token and cost limits on every operation (GRAPHQL_MAX_*).
    ...operationLimitPlugins(env.limits),
    ...schemaExposurePlugins(env),
    // Uses the SDK configured in telemetry/telemetry.ts via openTelemetrySetup
    useOpenTelemetry({}),
    // Uses the SDK configured in metrics/metrics.ts via usePrometheusMetrics
    usePrometheusMetrics(ctx),
    // Adds gateway-local fields (parseUserAgent, geolocateIP) to the schema.
    // Required because @graphql-hive/router-runtime ignores additionalTypeDefs
    // / additionalResolvers — see ./plugin.ts.
    useGatewayLocalSchema(),
    // Sends the caller's User-Agent, plus the gateway's, on federated calls to Milo.
    useForwardUserAgent(),
  ],
})
