import type { GraphQLError } from 'graphql'
import { getOriginalFetch, getK8sServer } from '@/gateway/auth'
import { log } from '@/shared/utils'
import {
  type EnrichmentOutcome,
  type ResolverContext,
  discardBody,
  getHeader,
  rethrowGraphQLError,
  failedPage,
  failedRead,
  enrichmentFailure,
  enrichmentFailureFromStatus,
  upstreamFailure,
} from './common'
import {
  type BillingEnrichment,
  type LoaderResult,
  type MappedOrganization,
  type MappedProject,
  type RequestLoaders,
  type UpstreamOrganizationList,
  type UpstreamProjectList,
  getRequestLoaders,
  mapOrganization,
  mapProjectFull,
  orgBillingBindingsURL,
  organizationsURL,
  projectURL,
} from './loaders'

interface UpstreamOrganizationMembership {
  metadata?: { name?: string; creationTimestamp?: string }
  spec?: { userRef?: { name?: string }; roles?: Array<{ name: string; namespace?: string }> }
  status?: {
    user?: {
      givenName?: string
      familyName?: string
      email?: string
      avatarUrl?: string
    }
  }
}

interface UpstreamOrganizationMembershipList {
  items?: UpstreamOrganizationMembership[]
}

/** Label milo puts on a UserInvitation its email domain joining controller made. */
const JOIN_METHOD_LABEL = 'iam.miloapis.com/join-method'
/** JOIN_METHOD_LABEL value of an email domain offer. */
const JOIN_METHOD_EMAIL_DOMAIN = 'EmailDomain'
/** Label recording the email domain an offer was made for. */
const EMAIL_DOMAIN_LABEL = 'iam.miloapis.com/email-domain'

interface UpstreamUserInvitation {
  metadata?: { name?: string; creationTimestamp?: string; labels?: Record<string, string> }
  spec?: {
    givenName?: string
    familyName?: string
    email?: string
    roles?: Array<{ name: string; namespace?: string }>
    state?: string
    expirationDate?: string
  }
}

interface UpstreamUserInvitationList {
  items?: UpstreamUserInvitation[]
}

interface UpstreamServiceConsumer {
  metadata?: { name?: string; creationTimestamp?: string }
  spec?: {
    serviceRef?: { name?: string }
    consumerProjectRef?: { name?: string }
    approval?: { decision?: string; message?: string }
  }
  status?: { phase?: string }
}

interface UpstreamServiceConsumerList {
  items?: UpstreamServiceConsumer[]
}

/**
 * The enrichment failures behind a project row, kept off the wire (the symbol
 * property is non-enumerable) and thrown by the field resolvers below so each
 * error lands on the field it degrades.
 */
const projectEnrichment = Symbol('projectEnrichment')

type ProjectEnrichmentState = {
  organization?: GraphQLError
  billing?: GraphQLError
}

type EnrichedProject = MappedProject & { [projectEnrichment]?: ProjectEnrichmentState }

export const consumerProjectError = Symbol('consumerProjectError')

type OrgEnrichment = {
  displayName: string
  businessName: string | null
}

function orgEnrichmentFromMapped(org: MappedOrganization): OrgEnrichment {
  return {
    displayName: org.displayName || org.name,
    businessName: org.contactInfo?.businessName ?? null,
  }
}

/** Maps a loader result to the per-item outcome #82's field resolvers expect. */
function outcomeFromLoader<T>(
  loaded: LoaderResult<T>,
  what: string,
  url: string
): EnrichmentOutcome<T> {
  if (loaded.value !== null) return { value: loaded.value, error: null }
  if (loaded.status !== null) return enrichmentFailureFromStatus(loaded.status, what, url)
  return enrichmentFailure(loaded.error, what)
}

/**
 * Resolves display/company names for unique owning organizations.
 *
 * The loader dedupes org names across every alias in the request, so ten
 * projects owned by three orgs cost three GETs rather than ten. Each org's
 * outcome is kept separately so an inaccessible org degrades only its own
 * project row instead of failing the list; the outcome (not a bare map entry)
 * is what lets a field resolver report the failure on the row's path.
 */
async function resolveOrganizationFields(
  orgNames: string[],
  loaders: RequestLoaders
): Promise<Map<string, EnrichmentOutcome<OrgEnrichment>>> {
  const result = new Map<string, EnrichmentOutcome<OrgEnrichment>>()
  const unique = [...new Set(orgNames.filter(Boolean))]

  await Promise.all(
    unique.map(async (name) => {
      const loaded = await loaders.organization(name)
      if (loaded.value !== null) {
        result.set(name, { value: orgEnrichmentFromMapped(loaded.value), error: null })
        return
      }
      result.set(
        name,
        loaded.status !== null
          ? enrichmentFailureFromStatus(loaded.status, `organization ${name}`, organizationsURL({ name }))
          : enrichmentFailure(loaded.error, `organization ${name}`)
      )
    })
  )

  return result
}

/**
 * Per owning-org: load billing bindings + accounts, then work out which
 * projects have an Active binding to an account with a default payment
 * method.
 *
 * The billing loader keys by project but fetches each org's binding list
 * once, so projects sharing an org share that fetch. Each project keeps its
 * own outcome so one inaccessible billing namespace degrades only that org's
 * rows. Only depends on each project's `organizationName`, not on org
 * display/company enrichment, so it can run concurrently with
 * {@link resolveOrganizationFields}.
 */
async function resolveBillingFields(
  projects: MappedProject[],
  loaders: RequestLoaders
): Promise<Map<string, EnrichmentOutcome<BillingEnrichment>>> {
  const billingByProject = new Map<string, EnrichmentOutcome<BillingEnrichment>>()

  await Promise.all(
    projects.map(async (project) => {
      if (!project.organizationName) return
      const loaded = await loaders.billing(project.name, project.organizationName)
      // A readable org with no active binding is a successful empty read, not
      // a failure, so it keeps a concrete false instead of a typed error.
      const noBinding: EnrichmentOutcome<BillingEnrichment> = {
        value: { hasActiveBillingAccount: false, billingAccountName: null },
        error: null,
      }
      billingByProject.set(
        project.name,
        loaded.value !== null || loaded.status !== null || loaded.error !== undefined
          ? outcomeFromLoader(
              loaded,
              `billing for ${project.organizationName}`,
              orgBillingBindingsURL(project.organizationName)
            )
          : noBinding
      )
    })
  )

  return billingByProject
}

/**
 * Org display/company + billing payment status for a project list page.
 *
 * The two enrichment stages read disjoint upstream data (org display/company
 * info vs. billing bindings/accounts) and neither depends on the other's
 * result, so they run concurrently instead of one after the other. A failed
 * stage leaves its fields null and records the error on the row; the Project
 * field resolvers below throw it so it lands on the field's path without
 * blanking the row or its siblings.
 */
async function enrichProjects(
  projects: MappedProject[],
  loaders: RequestLoaders
): Promise<MappedProject[]> {
  const [orgs, billingByProject] = await Promise.all([
    resolveOrganizationFields(
      projects.map((item) => item.organizationName),
      loaders
    ),
    resolveBillingFields(projects, loaders),
  ])

  return projects.map((project) => {
    const org = orgs.get(project.organizationName)
    const billing = project.organizationName ? billingByProject.get(project.name) : undefined
    const billingValue = billing?.value ?? null
    const billingFailed = billing?.error != null
    const enriched: EnrichedProject = {
      ...project,
      organizationDisplayName: org?.value?.displayName ?? null,
      organizationBusinessName: org?.value?.businessName ?? null,
      // A read org with no active binding is false; an unread org is unknown.
      hasActiveBillingAccount: billingFailed
        ? null
        : (billingValue?.hasActiveBillingAccount ?? false),
      billingAccountName: billingFailed ? null : (billingValue?.billingAccountName ?? null),
    }
    const enrichment: ProjectEnrichmentState = {}
    if (org?.error) enrichment.organization = org.error
    if (billing?.error) enrichment.billing = billing.error
    if (enrichment.organization || enrichment.billing) {
      Object.defineProperty(enriched, projectEnrichment, { value: enrichment })
    }
    return enriched
  })
}

function organizationMatchesSearch(org: MappedOrganization, search: string): boolean {
  const q = search.toLowerCase()
  return (
    org.name.toLowerCase().includes(q) ||
    org.displayName.toLowerCase().includes(q) ||
    (org.contactInfo?.businessName?.toLowerCase().includes(q) ?? false) ||
    (org.contactInfo?.email?.toLowerCase().includes(q) ?? false) ||
    (org.contactInfo?.name?.toLowerCase().includes(q) ?? false)
  )
}

/** Upstream page size while walking for substring search. */
const ORG_SEARCH_PAGE_SIZE = 100
/** Cap how many upstream pages a single search walks. */
const ORG_SEARCH_MAX_PAGES = 20

/**
 * A search cursor is an upstream continue token, or `<name>:<token>` when a page
 * filled partway through an upstream page: re-read that page (an empty token is
 * the first one) and carry on after `name`. Neither part can contain a colon.
 */
function parseSearchCursor(cursor: string | undefined): { after: string; token?: string } {
  if (!cursor?.includes(':')) return { after: '', token: cursor }
  const [after, token] = cursor.split(':', 2)
  return { after, token: token || undefined }
}

/**
 * Substring search across name / displayName / company / contact.
 * Walks upstream pages until `limit` matches or the page budget is exhausted.
 * Either way continueToken is null only when there is nothing left to search,
 * so a page can hold fewer matches than `limit`, or none, and still have a token.
 */
async function searchOrganizations(
  args: { limit?: number; cursor?: string; search: string },
  headers: Record<string, string>
): Promise<{ items: MappedOrganization[]; continueToken: string | null }> {
  const limit = args.limit ?? 50
  const matches: MappedOrganization[] = []
  let { after, token } = parseSearchCursor(args.cursor)

  for (let page = 0; page < ORG_SEARCH_MAX_PAGES && matches.length < limit; page++) {
    const url = organizationsURL({ limit: ORG_SEARCH_PAGE_SIZE, cursor: token })
    const r = await getOriginalFetch()(url, { headers })
    if (!r.ok) {
      log.warn('milo organizations search fetch failed', { status: r.status, url })
      failedPage(r, url)
    }
    const body = (await r.json()) as UpstreamOrganizationList
    // Upstream lists in name order, so this holds even if `after` was deleted.
    const found = (body.items ?? [])
      .map(mapOrganization)
      .filter((org) => org.name > after && organizationMatchesSearch(org, args.search))
    const room = limit - matches.length
    matches.push(...found.slice(0, room))
    if (found.length > room) {
      return { items: matches, continueToken: `${matches[limit - 1].name}:${token ?? ''}` }
    }
    after = ''
    token = body.metadata?.continue || undefined
    if (!token) break
  }

  return { items: matches, continueToken: token ?? null }
}

function orgProjectsURL(orgName: string, params: { limit?: number; cursor?: string } = {}) {
  const server = getK8sServer()
  const base =
    `${server}/apis/resourcemanager.miloapis.com/v1alpha1` +
    `/organizations/${encodeURIComponent(orgName)}/control-plane` +
    `/apis/resourcemanager.miloapis.com/v1alpha1/projects`
  const query = new URLSearchParams()
  if (params.limit) query.set('limit', String(params.limit))
  if (params.cursor) query.set('continue', params.cursor)
  const qs = query.toString()
  return qs ? `${base}?${qs}` : base
}

function orgMembershipsPath(orgName: string) {
  return (
    `/apis/resourcemanager.miloapis.com/v1alpha1` +
    `/namespaces/organization-${encodeURIComponent(orgName)}/organizationmemberships`
  )
}

function orgInvitationsPath(orgName: string) {
  return (
    `/apis/iam.miloapis.com/v1alpha1` +
    `/namespaces/organization-${encodeURIComponent(orgName)}/userinvitations`
  )
}

/**
 * Reads a list in the organization's namespace. The organization's people may
 * only read it through the organization's control plane, and staff only on the
 * platform, so a caller the organization refuses is tried on the platform.
 */
async function fetchFromOrgNamespace(
  orgName: string,
  path: string,
  headers: Record<string, string>
): Promise<Response> {
  const server = getK8sServer()
  const fetchFn = getOriginalFetch()
  const controlPlane =
    `${server}/apis/resourcemanager.miloapis.com/v1alpha1` +
    `/organizations/${encodeURIComponent(orgName)}/control-plane`
  const response = await fetchFn(`${controlPlane}${path}`, { headers })
  if (response.status !== 403) return response
  discardBody(response)
  return fetchFn(`${server}${path}`, { headers })
}

function projectsListURL(params: { limit?: number; cursor?: string; search?: string } = {}) {
  const server = getK8sServer()
  const base = `${server}/apis/resourcemanager.miloapis.com/v1alpha1/projects`
  const query = new URLSearchParams()
  if (params.limit) query.set('limit', String(params.limit))
  if (params.cursor) query.set('continue', params.cursor)
  if (params.search) query.set('fieldSelector', `metadata.name=${params.search}`)
  const qs = query.toString()
  return qs ? `${base}?${qs}` : base
}

// ServiceConsumers live in the producer project's control plane, not at the
// core level — hence the /projects/<producer>/control-plane prefix. The list
// is cluster-scoped within that control plane (no namespace).
function serviceConsumersURL(producerProject: string) {
  const server = getK8sServer()
  return (
    `${server}/apis/resourcemanager.miloapis.com/v1alpha1` +
    `/projects/${encodeURIComponent(producerProject)}/control-plane` +
    `/apis/services.miloapis.com/v1alpha1/serviceconsumers`
  )
}

export interface ConsumerProjectInfo {
  displayName: string
  organizationName: string
  organizationDisplayName: string | null
  [consumerProjectError]?: GraphQLError
}

/**
 * Resolves the human-readable display name and owning organization for each
 * unique consumer project.
 *
 * Returns a name -> info map. A per-project failure (missing annotation, 403,
 * network) still lets the project fall back to its raw name, but records the
 * error so the field resolver can report it on that consumer's path. A failed
 * org read leaves organizationDisplayName null and records its error the same
 * way. The project and org loaders dedupe aliases across the request, then
 * unique owning orgs are resolved via {@link resolveOrganizationFields}.
 */
async function resolveConsumerProjects(
  projectNames: string[],
  loaders: RequestLoaders
): Promise<Map<string, ConsumerProjectInfo>> {
  const projects = new Map<
    string,
    { displayName: string; organizationName: string; error: GraphQLError | null }
  >()

  const uniqueNames = [...new Set(projectNames.filter(Boolean))]
  await Promise.all(
    uniqueNames.map(async (name) => {
      const loaded = await loaders.project(name)
      if (loaded.value !== null) {
        projects.set(name, {
          displayName: loaded.value.displayName,
          organizationName: loaded.value.organizationName,
          error: null,
        })
        return
      }
      const failure = outcomeFromLoader(loaded, `project ${name}`, projectURL(name))
      projects.set(name, { displayName: name, organizationName: '', error: failure.error })
    })
  )

  const orgNames = [...projects.values()].map((p) => p.organizationName)
  const orgEnrichment = await resolveOrganizationFields(orgNames, loaders)

  const result = new Map<string, ConsumerProjectInfo>()
  for (const [name, info] of projects) {
    const org = orgEnrichment.get(info.organizationName)
    const entry: ConsumerProjectInfo = {
      displayName: info.displayName,
      organizationName: info.organizationName,
      organizationDisplayName: org?.value?.displayName ?? null,
    }
    const error = info.error ?? org?.error
    if (error) Object.defineProperty(entry, consumerProjectError, { value: error })
    result.set(name, entry)
  }
  return result
}

type OrgMemberResult = {
  name: string
  givenName: string | null
  familyName: string | null
  email: string
  roles: string[]
  type: string
  invitationState: string | null
  expiresAt: string | null
  emailDomain: string | null
  createdAt: string | null
  userName: string | null
  avatarUrl: string | null
}

type ProjectListResult = {
  items: MappedProject[]
  continueToken: string | null
}

async function fetchOrgProjects(
  orgName: string,
  args: { limit?: number; cursor?: string },
  context: ResolverContext
): Promise<ProjectListResult> {
  const authorization = getHeader(context, 'authorization')
  const headers = {
    ...(authorization ? { Authorization: authorization } : {}),
    Accept: 'application/json',
  }
  try {
    const url = orgProjectsURL(orgName, { limit: args.limit, cursor: args.cursor })
    const r = await getOriginalFetch()(url, { headers })
    if (!r.ok) {
      log.warn('milo organizationProjects fetch failed', { orgName, status: r.status })
      failedPage(r, url)
    }
    const body = (await r.json()) as UpstreamProjectList
    const items = (body.items ?? []).map(mapProjectFull)
    return {
      items: await enrichProjects(items, getRequestLoaders(context)),
      continueToken: body.metadata?.continue ?? null,
    }
  } catch (error) {
    rethrowGraphQLError(error)
    log.error('organizationProjects resolver failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    throw upstreamFailure(error, 'organizationProjects')
  }
}

/** The domain an email domain offer was made for, or null for an invitation someone sent. */
function emailDomainOf(labels?: Record<string, string>): string | null {
  if (labels?.[JOIN_METHOD_LABEL] !== JOIN_METHOD_EMAIL_DOMAIN) return null
  return labels[EMAIL_DOMAIN_LABEL] || null
}

async function fetchOrgMembers(
  orgName: string,
  context: ResolverContext
): Promise<OrgMemberResult[]> {
  const authorization = getHeader(context, 'authorization')
  const headers = {
    ...(authorization ? { Authorization: authorization } : {}),
    Accept: 'application/json',
  }
  try {
    const [membershipsRes, invitationsRes] = await Promise.all([
      fetchFromOrgNamespace(orgName, orgMembershipsPath(orgName), headers),
      fetchFromOrgNamespace(orgName, orgInvitationsPath(orgName), headers),
    ])

    const result: OrgMemberResult[] = []

    if (membershipsRes.ok) {
      const body = (await membershipsRes.json()) as UpstreamOrganizationMembershipList
      for (const m of body.items ?? []) {
        result.push({
          name: m.metadata?.name ?? '',
          givenName: m.status?.user?.givenName ?? null,
          familyName: m.status?.user?.familyName ?? null,
          email: m.status?.user?.email ?? '',
          roles: (m.spec?.roles ?? []).map((r) => r.name),
          type: 'member',
          invitationState: null,
          expiresAt: null,
          emailDomain: null,
          createdAt: m.metadata?.creationTimestamp ?? null,
          userName: m.spec?.userRef?.name ?? null,
          avatarUrl: m.status?.user?.avatarUrl ?? null,
        })
      }
    } else {
      discardBody(membershipsRes)
      log.warn('milo orgMemberships fetch failed', { orgName, status: membershipsRes.status })
    }

    if (invitationsRes.ok) {
      const body = (await invitationsRes.json()) as UpstreamUserInvitationList
      for (const inv of body.items ?? []) {
        result.push({
          name: inv.metadata?.name ?? '',
          givenName: inv.spec?.givenName ?? null,
          familyName: inv.spec?.familyName ?? null,
          email: inv.spec?.email ?? '',
          roles: (inv.spec?.roles ?? []).map((r) => r.name),
          type: 'invitation',
          invitationState: inv.spec?.state ?? null,
          expiresAt: inv.spec?.expirationDate ?? null,
          emailDomain: emailDomainOf(inv.metadata?.labels),
          createdAt: inv.metadata?.creationTimestamp ?? null,
          userName: null,
          avatarUrl: null,
        })
      }
    } else {
      discardBody(invitationsRes)
      log.warn('milo orgInvitations fetch failed', { orgName, status: invitationsRes.status })
    }

    return result
  } catch (error) {
    rethrowGraphQLError(error)
    log.error('organizationMembers resolver failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return []
  }
}

/** The loaded item, or null when it does not exist. Any other failure throws. */
function existingOrNull<T>({ value, status, error }: LoaderResult<T>, url: string): T | null {
  if (error !== undefined) throw error
  if (status !== null && status !== 404) failedRead(status, url)
  return value
}

export const organizationsResolvers = {
  Organization: {
    members: (parent: { name: string }, _args: unknown, context: ResolverContext) =>
      fetchOrgMembers(parent.name, context),
    projects: (
      parent: { name: string },
      args: { limit?: number; cursor?: string },
      context: ResolverContext
    ) => fetchOrgProjects(parent.name, args, context),
  },

  /**
   * One throw per failed enrichment, carried by the field that names it:
   * organizationDisplayName reports the org read and hasActiveBillingAccount
   * reports the billing read. The sibling field in each pair
   * (organizationBusinessName, billingAccountName) simply resolves to null so
   * one upstream failure does not produce two errors for the same row.
   */
  Project: {
    organizationDisplayName: (parent: MappedProject) => {
      const error = (parent as EnrichedProject)[projectEnrichment]?.organization
      if (error) throw error
      return parent.organizationDisplayName
    },
    hasActiveBillingAccount: (parent: MappedProject) => {
      const error = (parent as EnrichedProject)[projectEnrichment]?.billing
      if (error) throw error
      return parent.hasActiveBillingAccount
    },
  },

  ConsumerProject: {
    organizationDisplayName: (parent: { organizationDisplayName: string | null }) => {
      const error = (parent as { [consumerProjectError]?: GraphQLError })[consumerProjectError]
      if (error) throw error
      return parent.organizationDisplayName
    },
  },

  Query: {
    organizations: async (
      _root: unknown,
      args: { limit?: number; cursor?: string; search?: string },
      context: ResolverContext
    ) => {
      const authorization = getHeader(context, 'authorization')
      const headers = {
        ...(authorization ? { Authorization: authorization } : {}),
        Accept: 'application/json',
      }
      try {
        const search = args.search?.trim()
        if (search) {
          return await searchOrganizations(
            { limit: args.limit, cursor: args.cursor, search },
            headers
          )
        }

        const url = organizationsURL({
          limit: args.limit,
          cursor: args.cursor,
        })
        const r = await getOriginalFetch()(url, { headers })
        if (!r.ok) {
          log.warn('milo organizations fetch failed', { status: r.status, url })
          failedPage(r, url)
        }
        const body = (await r.json()) as UpstreamOrganizationList
        return {
          items: (body.items ?? []).map(mapOrganization),
          continueToken: body.metadata?.continue ?? null,
        }
      } catch (error) {
        rethrowGraphQLError(error)
        log.error('organizations resolver failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        throw upstreamFailure(error, 'organizations')
      }
    },

    organization: async (_root: unknown, args: { name: string }, context: ResolverContext) => {
      try {
        const loaded = await getRequestLoaders(context).organization(args.name)
        return existingOrNull(loaded, organizationsURL({ name: args.name }))
      } catch (error) {
        rethrowGraphQLError(error)
        log.error('organization resolver failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        throw upstreamFailure(error, 'organization')
      }
    },

    organizationProjects: (
      _root: unknown,
      args: { orgName: string; limit?: number; cursor?: string },
      context: ResolverContext
    ) => fetchOrgProjects(args.orgName, { limit: args.limit, cursor: args.cursor }, context),

    organizationMembers: (_root: unknown, args: { orgName: string }, context: ResolverContext) =>
      fetchOrgMembers(args.orgName, context),

    projects: async (
      _root: unknown,
      args: { limit?: number; cursor?: string; search?: string },
      context: ResolverContext
    ) => {
      const authorization = getHeader(context, 'authorization')
      const headers = {
        ...(authorization ? { Authorization: authorization } : {}),
        Accept: 'application/json',
      }
      try {
        const url = projectsListURL({ limit: args.limit, cursor: args.cursor, search: args.search })
        const r = await getOriginalFetch()(url, { headers })
        if (!r.ok) {
          log.warn('milo projects fetch failed', { status: r.status, url })
          failedPage(r, url)
        }
        const body = (await r.json()) as UpstreamProjectList
        const items = (body.items ?? []).map(mapProjectFull)
        return {
          items: await enrichProjects(items, getRequestLoaders(context)),
          continueToken: body.metadata?.continue ?? null,
        }
      } catch (error) {
        rethrowGraphQLError(error)
        log.error('projects resolver failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        throw upstreamFailure(error, 'projects')
      }
    },

    project: async (_root: unknown, args: { name: string }, context: ResolverContext) => {
      const loaders = getRequestLoaders(context)
      try {
        const project = existingOrNull(await loaders.project(args.name), projectURL(args.name))
        if (!project) return null
        const [enriched] = await enrichProjects([project], loaders)
        return enriched
      } catch (error) {
        rethrowGraphQLError(error)
        log.error('project resolver failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        throw upstreamFailure(error, 'project')
      }
    },

    serviceConsumers: async (
      _root: unknown,
      args: { producerProject: string; serviceNames?: string[] | null },
      context: ResolverContext
    ) => {
      try {
        const authorization = getHeader(context, 'authorization')
        // Send the bearer token without the gateway's mTLS cert so
        // milo authorizes the end user — same reasoning as Query.sessions.
        const fetchFn = getOriginalFetch()
        const headers = {
          ...(authorization ? { Authorization: authorization } : {}),
          Accept: 'application/json',
        }

        const url = serviceConsumersURL(args.producerProject)
        const response = await fetchFn(url, { headers })
        if (!response.ok) {
          log.warn('milo serviceConsumers fetch failed', {
            status: response.status,
            url,
            hasAuthorization: !!authorization,
          })
          failedPage(response, url)
        }

        const body = (await response.json()) as UpstreamServiceConsumerList
        // Every service can share one producer project, so filter to the
        // requested services before enriching — otherwise each call looks up
        // the project behind every consumer of every service.
        const serviceNames = args.serviceNames?.length ? new Set(args.serviceNames) : null
        const consumers = (body.items ?? []).filter(
          (c) => !serviceNames || serviceNames.has(c.spec?.serviceRef?.name ?? '')
        )

        const projectNames = [
          ...new Set(
            consumers
              .map((c) => c.spec?.consumerProjectRef?.name)
              .filter((name): name is string => !!name)
          ),
        ]
        const projectInfo = await resolveConsumerProjects(projectNames, getRequestLoaders(context))

        return consumers.map((consumer) => {
          const projectName = consumer.spec?.consumerProjectRef?.name ?? ''
          const info = projectInfo.get(projectName)
          const consumerProject = {
            name: projectName,
            displayName: info?.displayName || projectName,
            organizationName: info?.organizationName ?? '',
            organizationDisplayName: info?.organizationDisplayName ?? null,
          }
          if (info?.[consumerProjectError]) {
            Object.defineProperty(consumerProject, consumerProjectError, {
              value: info[consumerProjectError],
            })
          }
          return {
            name: consumer.metadata?.name ?? '',
            serviceName: consumer.spec?.serviceRef?.name ?? null,
            phase: consumer.status?.phase ?? null,
            approvalDecision: consumer.spec?.approval?.decision ?? null,
            approvalMessage: consumer.spec?.approval?.message ?? null,
            requestedAt: consumer.metadata?.creationTimestamp ?? null,
            consumerProject,
          }
        })
      } catch (error) {
        rethrowGraphQLError(error)
        log.error('ServiceConsumers resolver failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        throw upstreamFailure(error, 'serviceConsumers')
      }
    },
  },
}
