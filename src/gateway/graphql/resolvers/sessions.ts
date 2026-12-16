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
    expiresAt?: string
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
    expiresAt: status.expiresAt ?? null,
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
 * and idle sessions; `status.recent=true` keeps only sessions inside the
 * identity provider's recent window (14 days by default, measured from the
 * session's creation date). Returns undefined when none applies, so the default
 * list URL carries no query string.
 */
function sessionsFieldSelector({
  userID,
  activeOnly,
  recentOnly,
}: SessionsURLOptions): string | undefined {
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

const OTHER_SESSIONS_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000
const OTHER_SESSIONS_CONCURRENCY = 5

function upstreamHeaders(context: ResolverContext): Record<string, string> {
  const authorization = getHeader(context, 'authorization')
  return {
    ...(authorization ? { Authorization: authorization } : {}),
    Accept: 'application/json',
  }
}

/**
 * Lists sessions from milo. Returns null on a non-OK response so each caller
 * decides whether that means an empty list or an error.
 *
 * Uses the pre-override fetch so no client cert is presented. milo's
 * user-scoped path needs to authenticate the *end user* via bearer token;
 * with the gateway's mTLS cert in the way, X509 auth wins first and the
 * user-scoped RBAC check 403s.
 */
async function listUpstreamSessions(
  context: ResolverContext,
  options: SessionsURLOptions
): Promise<{ items: UpstreamSession[] } | { status: number }> {
  const url = sessionsURL(context, options)
  const response = await getOriginalFetch()(url, { headers: upstreamHeaders(context) })

  if (!response.ok) {
    discardBody(response)
    log.warn('milo sessions fetch failed', {
      status: response.status,
      url,
      hasAuthorization: !!getHeader(context, 'authorization'),
    })
    return { status: response.status }
  }

  const body = (await response.json()) as UpstreamSessionList
  return { items: body.items ?? [] }
}

/** Same as listUpstreamSessions, but null on a non-OK response. */
async function fetchUpstreamSessions(
  context: ResolverContext,
  options: SessionsURLOptions
): Promise<UpstreamSession[] | null> {
  const result = await listUpstreamSessions(context, options)
  return 'items' in result ? result.items : null
}

function sessionsListFailed(status?: number): GraphQLError {
  return new GraphQLError('Failed to list sessions', {
    extensions: { code: 'SESSIONS_LIST_FAILED', ...(status === undefined ? {} : { status }) },
  })
}

/**
 * Sends the DELETE for one session and returns the HTTP status. Same
 * bypass of the mTLS-wrapped global fetch as fetchUpstreamSessions. A 404
 * (already gone) is the caller's to judge.
 */
async function deleteUpstreamSession(context: ResolverContext, id: string): Promise<number> {
  const url = sessionsURL(context, { name: id })
  const response = await getOriginalFetch()(url, {
    method: 'DELETE',
    headers: upstreamHeaders(context),
  })

  if (response.ok || response.status === 404) {
    discardBody(response)
    return response.status
  }

  const detail = await response.text().catch(() => '')
  log.warn('milo deleteSession failed', {
    status: response.status,
    url,
    detail,
    hasAuthorization: !!getHeader(context, 'authorization'),
  })
  return response.status
}

const isDeleted = (status: number) => (status >= 200 && status < 300) || status === 404

/** True when the session is old enough to be left alone. A missing or unparseable date is not old. */
function isTooOld(session: UpstreamSession, now: number): boolean {
  const createdAt = Date.parse(session.status?.createdAt ?? '')
  return Number.isFinite(createdAt) && now - createdAt > OTHER_SESSIONS_MAX_AGE_MS
}

function chunk<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size)
  )
}

async function deleteOtherSessions(
  context: ResolverContext,
  keepSessionID: string
): Promise<number> {
  let sessions: UpstreamSession[] | null
  try {
    sessions = await fetchUpstreamSessions(context, {})
  } catch (error) {
    rethrowGraphQLError(error)
    log.error('Sessions list for deleteOtherSessions failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    sessions = null
  }
  if (!sessions) {
    throw new GraphQLError('Failed to list sessions', {
      extensions: { code: 'SESSIONS_LIST_FAILED' },
    })
  }

  const named = sessions.flatMap((s) =>
    s.metadata?.name ? [{ id: s.metadata.name, session: s }] : []
  )
  if (!named.some(({ id }) => id === keepSessionID)) {
    throw new GraphQLError('keepSessionID is not one of your sessions', {
      extensions: { code: 'BAD_USER_INPUT' },
    })
  }

  const now = Date.now()
  const targets = named
    .filter(({ id, session }) => id !== keepSessionID && !isTooOld(session, now))
    .map(({ id }) => id)

  let deleted = 0
  let failed = 0
  for (const batch of chunk(targets, OTHER_SESSIONS_CONCURRENCY)) {
    const results = await Promise.allSettled(batch.map((id) => deleteUpstreamSession(context, id)))
    results.forEach((result, i) => {
      if (result.status === 'fulfilled' && isDeleted(result.value)) {
        deleted += 1
        return
      }
      failed += 1
      if (result.status === 'rejected') {
        log.warn('milo deleteOtherSessions delete rejected', {
          id: batch[i],
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        })
      }
    })
  }

  if (failed > 0) {
    throw new GraphQLError(`Failed to delete ${failed} of ${deleted + failed} sessions`, {
      extensions: { code: 'SESSION_DELETE_FAILED', deleted, failed },
    })
  }
  return deleted
}

export const sessionsResolvers = {
  Query: {
    sessions: async (
      _root: unknown,
      args: { userID?: string; activeOnly?: boolean; recentOnly?: boolean },
      context: ResolverContext
    ) => {
      try {
        const result = await listUpstreamSessions(context, {
          userID: args.userID,
          activeOnly: args.activeOnly,
          recentOnly: args.recentOnly,
        })
        if ('items' in result) return result.items.map(enrichSession)
        // The recent list backs a page that needs an error state; an older
        // milo answers 400 for the unknown selector, so do not hide it as [].
        if (args.recentOnly) throw sessionsListFailed(result.status)
        return []
      } catch (error) {
        rethrowGraphQLError(error)
        log.error('Sessions resolver failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        if (args.recentOnly) throw sessionsListFailed()
        return []
      }
    },
  },

  Mutation: {
    deleteSession: async (_root: unknown, args: { id: string }, context: ResolverContext) => {
      const status = await deleteUpstreamSession(context, args.id)

      // 200/202/204 are success; 404 means the session is already gone, which
      // we treat as success so the mutation is idempotent for retries.
      if (isDeleted(status)) return true

      throw new GraphQLError(`Failed to delete session: ${status}`, {
        extensions: { code: 'SESSION_DELETE_FAILED', status },
      })
    },

    /**
     * Deletes every session of the caller except keepSessionID, and returns
     * how many were deleted. The kept session must be in the caller's own
     * list; otherwise nothing is deleted.
     */
    deleteOtherSessions: (
      _root: unknown,
      args: { keepSessionID: string },
      context: ResolverContext
    ) => deleteOtherSessions(context, args.keepSessionID),
  },
}
