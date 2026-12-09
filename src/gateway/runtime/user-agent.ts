import type { GatewayPlugin } from '@graphql-hive/gateway'
import { outboundUserAgent } from '@/gateway/clients/user-agent'
import { getRequestContext } from '@/shared/request-context'

interface WithRequest {
  request?: { headers?: { get(name: string): string | null } }
}

const inboundUserAgent = (context: unknown): string | undefined => {
  const fromRequest = (context as WithRequest | undefined)?.request?.headers?.get?.('user-agent')
  return fromRequest ?? getRequestContext()?.userAgent
}

/**
 * Sets the User-Agent on every subgraph call the router makes to Milo.
 *
 * Federated fields reach Milo through Hive Gateway's own fetch
 * (@whatwg-node/fetch), not the global fetch the gateway wraps, so
 * withCorrelation never sees them and Milo would record that fetch's default
 * of "node". This sends the same value the local resolvers send: the caller's
 * User-Agent followed by the gateway's token, or only the gateway's token for
 * internal fetches with no request behind them.
 */
export const useForwardUserAgent = (): GatewayPlugin => ({
  onFetch({ options, setOptions, context }) {
    const headers = new Headers(options.headers as HeadersInit | undefined)
    headers.set('user-agent', outboundUserAgent(inboundUserAgent(context)))
    setOptions({ ...options, headers: Object.fromEntries(headers) })
  },
})
