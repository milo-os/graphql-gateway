import { GraphQLError } from 'graphql'
import { parseUserAgent } from '@/gateway/services/user-agent'
import { lookupIp } from '@/gateway/services/geolocation'
import { getK8sServer, getOriginalFetch } from '@/gateway/auth'
import { log } from '@/shared/utils'
import { type ResolverContext, discardBody, getHeader, rethrowGraphQLError } from './common'

interface UpstreamSession {
  metadata?: {
    name?: string
    creationTimestamp?: string
  }
  status?: {
    userUID?: string
    provider?: string
    ip?: string
    fingerprintID?: string
    createdAt?: string
    lastUpdatedAt?: string
    userAgent?: string
  }
}

interface UpstreamSessionList {
  items?: UpstreamSession[]
}

function enrichSession(session: UpstreamSession) {
  const status = session.status ?? {}
  const id = session.metadata?.name ?? 'unknown'
  const ipAddress = status.ip ?? null
  const rawUserAgent = status.userAgent ?? null

  return {
    id,
    userUID: status.userUID ?? '',
    provider: status.provider ?? '',
    ipAddress,
    fingerprintID: status.fingerprintID ?? null,
    createdAt: status.createdAt ?? session.metadata?.creationTimestamp ?? '',
    lastUpdatedAt: status.lastUpdatedAt ?? null,
    userAgent: rawUserAgent ? parseUserAgent(rawUserAgent) : null,
    location: ipAddress ? lookupIp(ipAddress) : null,
  }
}

interface SessionsURLOptions {
  name?: string
  userID?: string
  activeOnly?: boolean
  recentOnly?: boolean
}

/**
 * Field selector for the milo sessions list. `status.userUID` scopes a
 * cross-user lookup; `status.active=true` asks the provider to drop expired
 * and idle sessions; `status.recent=true` keeps only sessions inside milo's
 * recent window. Returns undefined when none applies, so the default
 * list URL carries no query string.
 */
function sessionsFieldSelector({ userID, activeOnly, recentOnly }: SessionsURLOptions): string | undefined {
  const selectors = [
    ...(userID ? [`status.userUID=${userID}`] : []),
    ...(activeOnly ? ['status.active=true'] : []),
    ...(recentOnly ? ['status.recent=true'] : []),
  ]
  return selectors.length > 0 ? selectors.join(',') : undefined
}

export function sessionsURL(context: ResolverContext, options: SessionsURLOptions = {}): string {
  const server = getK8sServer()
  const endpointPrefix = getHeader(context, 'x-resource-endpoint-prefix')
  const base = `${server}${endpointPrefix}/apis/identity.miloapis.com/v1alpha1/sessions`
  if (options.name) return `${base}/${encodeURIComponent(options.name)}`
  const fieldSelector = sessionsFieldSelector(options)
  if (!fieldSelector) return base
  return `${base}?${new URLSearchParams({ fieldSelector }).toString()}`
}

export const sessionsResolvers = {
  Query: {
    sessions: async (
      _root: unknown,
      args: { userID?: string; activeOnly?: boolean; recentOnly?: boolean },
      context: ResolverContext
    ) => {
      try {
        const url = sessionsURL(context, {
          userID: args.userID,
          activeOnly: args.activeOnly,
          recentOnly: args.recentOnly,
        })
        const authorization = getHeader(context, 'authorization')

        // Use the pre-override fetch so no client cert is presented. milo's
        // user-scoped path needs to authenticate the *end user* via bearer
        // token; with the gateway's mTLS cert in the way, X509 auth wins
        // first and the user-scoped RBAC check 403s.
        const response = await getOriginalFetch()(url, {
          headers: {
            ...(authorization ? { Authorization: authorization } : {}),
            Accept: 'application/json',
          },
        })

        if (!response.ok) {
          discardBody(response)
          log.warn('milo sessions fetch failed', {
            status: response.status,
            url,
            hasAuthorization: !!authorization,
          })
          return []
        }

        const body = (await response.json()) as UpstreamSessionList
        return (body.items ?? []).map(enrichSession)
      } catch (error) {
        rethrowGraphQLError(error)
        log.error('Sessions resolver failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        return []
      }
    },
  },

  Mutation: {
    deleteSession: async (_root: unknown, args: { id: string }, context: ResolverContext) => {
      const url = sessionsURL(context, { name: args.id })
      const authorization = getHeader(context, 'authorization')

      // Same reason as Query.sessions — bypass the mTLS-wrapped global
      // fetch so milo authenticates the user via bearer token rather than
      // the gateway's client cert.
      const response = await getOriginalFetch()(url, {
        method: 'DELETE',
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          Accept: 'application/json',
        },
      })

      // 200/202/204 are success; 404 means the session is already gone, which
      // we treat as success so the mutation is idempotent for retries.
      if (response.ok || response.status === 404) {
        discardBody(response)
        return true
      }

      const detail = await response.text().catch(() => '')
      log.warn('milo deleteSession failed', {
        status: response.status,
        url,
        detail,
        hasAuthorization: !!authorization,
      })
      throw new GraphQLError(`Failed to delete session: ${response.status}`, {
        extensions: { code: 'SESSION_DELETE_FAILED', status: response.status },
      })
    },
  },
}
