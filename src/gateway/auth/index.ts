import { env } from '@/gateway/config'
import {
  getK8sMTLSConfig,
  createMTLSFetch,
  createUserFetch,
  withCorrelation,
  withDeadline,
} from '@/gateway/clients'
import { instrumentFetch } from '@/gateway/metrics/upstream-fetch'
import type { K8sMTLSConfig } from '@/gateway/clients'
import { log } from '@/shared/utils'

// K8s mTLS state
let k8sServer: string | null = null
let mtlsFetch: typeof fetch | null = null
let mtlsConfig: K8sMTLSConfig | null = null
let initialized = false
// Pooled fetch without the client cert, with duration / in-flight metrics,
// for callers that need milo to authenticate the *end user* via bearer token
// (the local resolvers).
let userFetch: typeof fetch | null = null
// The same, with the longer deadline metric and log queries need.
let telemetryFetch: typeof fetch | null = null

/**
 * Initialize K8s authentication by loading mTLS credentials from kubeconfig.
 *
 * The global fetch is left alone, so the client cert is presented only by
 * callers that ask for it through getMTLSFetch(). Milo prefers the cert over a
 * bearer token and would run a user's request as the gateway.
 *
 * @throws Error if KUBECONFIG is not set or kubeconfig is invalid
 */
export function initAuth(): void {
  if (initialized) {
    log.warn('K8s auth already initialized, skipping')
    return
  }

  if (!env.kubeconfigPath) {
    throw new Error('KUBECONFIG environment variable is required')
  }

  mtlsConfig = getK8sMTLSConfig({ kubeconfigPath: env.kubeconfigPath })

  k8sServer = mtlsConfig.server
  const deadline = { timeoutMs: env.upstreamTimeoutMs }
  mtlsFetch = withCorrelation(withDeadline(createMTLSFetch(mtlsConfig), deadline))
  userFetch = instrumentFetch(withCorrelation(withDeadline(createUserFetch(), deadline)))
  telemetryFetch = instrumentFetch(
    withCorrelation(withDeadline(createUserFetch(), { timeoutMs: env.telemetryTimeoutMs }))
  )

  initialized = true
  log.info('K8s mTLS auth initialized', {
    server: k8sServer,
    upstreamTimeoutMs: env.upstreamTimeoutMs,
    telemetryTimeoutMs: env.telemetryTimeoutMs,
  })
}

/**
 * Get the K8s cluster server URL.
 * @throws Error if auth not initialized
 */
export function getK8sServer(): string {
  if (!k8sServer) {
    throw new Error('K8s auth not initialized. Call initAuth() first.')
  }
  return k8sServer
}

/**
 * Get the mTLS fetch function for making authenticated requests.
 * @throws Error if auth not initialized
 */
export function getMTLSFetch(): typeof fetch {
  if (!mtlsFetch) {
    throw new Error('K8s auth not initialized. Call initAuth() first.')
  }
  return mtlsFetch
}

/**
 * Get a fetch for callers that need to reach the K8s API server WITHOUT
 * presenting the gateway's client cert, so milo authenticates the *end user*
 * via the forwarded bearer token. Reuses a pooled set of keep-alive
 * connections.
 *
 * Node's TLS still validates milo's server cert via NODE_EXTRA_CA_CERTS.
 * Calls are recorded in the graphql_gateway_local_fetch_* metrics.
 *
 * @throws Error if auth not initialized
 */
export function getOriginalFetch(): typeof fetch {
  if (!userFetch) {
    throw new Error('K8s auth not initialized. Call initAuth() first.')
  }
  return userFetch
}

/**
 * Get the user-token fetch for the telemetry query API. It behaves like
 * getOriginalFetch (no client cert, the caller's bearer token decides) but
 * waits env.telemetryTimeoutMs for response headers, because metric and log
 * queries legitimately run longer than resource reads.
 *
 * @throws Error if auth not initialized
 */
export function getTelemetryFetch(): typeof fetch {
  if (!telemetryFetch) {
    throw new Error('K8s auth not initialized. Call initAuth() first.')
  }
  return telemetryFetch
}

/**
 * Check if auth has been initialized.
 */
export function isInitialized(): boolean {
  return initialized
}
