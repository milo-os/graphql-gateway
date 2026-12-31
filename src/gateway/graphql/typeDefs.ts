export const additionalTypeDefs = /* GraphQL */ `
  type ParsedUserAgent {
    browser: String
    os: String
    formatted: String!
  }

  type GeoLocation {
    city: String
    country: String
    countryCode: String
    formatted: String!
  }

  type ExtendedSession {
    id: String!
    userUID: String!
    provider: String!
    ipAddress: String
    fingerprintID: String
    createdAt: String!
    lastUpdatedAt: String
    "When the identity provider will end this session (RFC 3339). Null when the provider reports no expiry."
    expiresAt: String
    userAgent: ParsedUserAgent
    location: GeoLocation
  }

  type ConsumerProject {
    "The project's machine name (metadata.name)."
    name: String!
    "Human-readable name from the kubernetes.io/display-name annotation, falling back to kubernetes.io/description, then name."
    displayName: String!
    "The owning organization's machine name (spec.ownerRef.name)."
    organizationName: String!
    "Owning organization's display name (kubernetes.io/display-name). Null when the organization could not be read; the failure is reported in errors[]."
    organizationDisplayName: String
  }

  type ServiceConsumer {
    "The ServiceConsumer's name (metadata.name)."
    name: String!
    "The referenced service (spec.serviceRef.name), used by callers to filter by service."
    serviceName: String
    "Lifecycle phase (status.phase), e.g. Active, PendingApproval."
    phase: String
    "Approval decision (spec.approval.decision), e.g. Approved, Denied."
    approvalDecision: String
    "Optional approval note (spec.approval.message)."
    approvalMessage: String
    "When the consumer was requested (metadata.creationTimestamp)."
    requestedAt: String
    "The consuming project, enriched with its display name."
    consumerProject: ConsumerProject!
  }

  # --- Contact membership enrichment ---

  type ContactRef {
    name: String!
    namespace: String!
  }

  type EnrichedContact {
    name: String!
    namespace: String!
    email: String
    givenName: String
    familyName: String
    displayName: String
  }

  "A single Kubernetes-style status condition on a ContactGroup."
  type ContactGroupCondition {
    type: String!
    status: String!
    reason: String
    message: String
    lastTransitionTime: String
    observedGeneration: Int
  }

  type EnrichedContactGroupStatus {
    conditions: [ContactGroupCondition!]
  }

  type EnrichedContactGroup {
    name: String!
    namespace: String!
    displayName: String
    "Whether the group allows opt-in/opt-out membership: 'public' or 'private'."
    visibility: String
    "Observed status of the ContactGroup (Ready condition, provider sync)."
    status: EnrichedContactGroupStatus
  }

  type ContactGroupMembershipEnriched {
    "metadata.name of the ContactGroupMembership resource."
    name: String!
    "metadata.namespace of the ContactGroupMembership resource. It can differ from the contact's and the group's namespaces."
    namespace: String!
    contactRef: ContactRef!
    "Full Contact data, null if lookup failed."
    contact: EnrichedContact
  }

  type ContactMembershipEnriched {
    "metadata.name of the ContactGroupMembership resource."
    name: String!
    "metadata.namespace of the ContactGroupMembership resource. It can differ from the contact's and the group's namespaces."
    namespace: String!
    "When the contact joined the group (membership metadata.creationTimestamp)."
    creationTimestamp: String
    contactGroupRef: ContactRef!
    "Full ContactGroup data, null if lookup failed."
    contactGroup: EnrichedContactGroup
  }

  type EnrichedContactGroupMembershipList {
    items: [ContactGroupMembershipEnriched!]!
    "Kubernetes continue token for pagination."
    continue: String
  }

  type EnrichedContactMembershipList {
    items: [ContactMembershipEnriched!]!
    continue: String
  }

  # --- User batch lookup ---

  type UserSummary {
    "metadata.name of the User resource."
    name: String!
    email: String
    givenName: String
    familyName: String
  }

  type User {
    "metadata.name — the stable user ID."
    name: String!
    uid: String
    resourceVersion: String
    email: String
    givenName: String
    familyName: String
    createdAt: String
    "metadata.deletionTimestamp — set while the user is being deleted."
    deletionTimestamp: String
    "preferences/theme annotation."
    theme: String
    "preferences/timezone annotation."
    timezone: String
    "preferences/newsletter annotation parsed to boolean."
    newsletter: Boolean
    "onboarding/completedAt annotation."
    onboardedAt: String
    registrationApproval: String
    state: String
    avatarUrl: String
    lastLoginProvider: String
    nameReviewRequired: Boolean
    "status.platformAccess — the platform access state."
    platformAccess: String
    "Latest fraud evaluation score — status.compositeScore (0-100). Null when never evaluated."
    fraudScore: String
    "Latest fraud decision — ACCEPTED | REVIEW | DEACTIVATE."
    fraudDecision: String
    "Latest fraud evaluation time (ISO 8601)."
    fraudEvaluatedAt: String
  }

  type UserList {
    items: [User!]!
    continueToken: String
  }

  type UserIdentity {
    name: String!
    createdAt: String
    userUID: String
    providerID: String
    providerName: String
    username: String
  }

  input UpdateUserInput {
    givenName: String
    familyName: String
    email: String
  }

  input UpdateUserPreferencesInput {
    theme: String
    timezone: String
    newsletter: Boolean
    onboardedAt: String
  }

  type OrgContactInfo {
    "Legal / company name from spec.contactInfo.businessName."
    businessName: String
    "Primary contact name from spec.contactInfo.name."
    name: String
    "Primary contact email from spec.contactInfo.email."
    email: String
  }

  "A single Kubernetes-style status condition on a Project or Organization."
  type Condition {
    type: String!
    status: String!
    reason: String
    message: String
    lastTransitionTime: String
    observedGeneration: Int
  }

  type Organization {
    "metadata.name — the stable organization ID."
    name: String!
    "Human-readable name from the kubernetes.io/display-name annotation, falling back to name."
    displayName: String!
    "Organization type: Personal or Standard."
    type: String!
    createdAt: String
    "metadata.deletionTimestamp — set while the organization is being deleted."
    deletionTimestamp: String
    "Status of the Ready condition."
    state: String @deprecated(reason: "Use conditions")
    "Contact details from spec.contactInfo."
    contactInfo: OrgContactInfo
    "True when the OnboardingComplete condition status is True."
    onboardingComplete: Boolean @deprecated(reason: "Use conditions")
    "Reason from the OnboardingComplete condition."
    onboardingReason: String @deprecated(reason: "Use conditions")
    "Human-readable message from the OnboardingComplete condition."
    onboardingMessage: String @deprecated(reason: "Use conditions")
    "All status conditions reported by Milo, unfiltered."
    conditions: [Condition!]!
    "Members and pending invitations for this organization."
    members: [OrgMember!]!
    """
    Projects owned by this organization (via its control plane). Nullable so a
    failed page (expired cursor, upstream error) annotates this field with an
    error instead of propagating up and nulling the whole organization list.
    """
    projects(limit: Int, cursor: String): ProjectList
  }

  type OrganizationList {
    items: [Organization!]!
    "Pagination cursor — pass as cursor on the next call to continue listing."
    continueToken: String
  }

  type Project {
    "metadata.name — the stable project ID."
    name: String!
    "Human-readable name from the kubernetes.io/display-name annotation, falling back to kubernetes.io/description, then name."
    displayName: String!
    "Name of the owning organization."
    organizationName: String!
    "Owning organization's display name (kubernetes.io/display-name). Null when the organization could not be read; the failure is reported in errors[]."
    organizationDisplayName: String
    "Owning organization's company / legal name from contactInfo.businessName."
    organizationBusinessName: String
    "True when the project has an Active billing-account binding to an account with a default payment method. Null when billing could not be read; the failure is reported in errors[]."
    hasActiveBillingAccount: Boolean
    "Bound billing account name when hasActiveBillingAccount is true."
    billingAccountName: String
    createdAt: String
    "Status of the Ready condition."
    state: String @deprecated(reason: "Use conditions")
    "metadata.deletionTimestamp — set while the project is terminating."
    deletionTimestamp: String
    "Unparsed ResourceCleanup condition message naming what deletion is waiting on."
    resourceCleanupMessage: String @deprecated(reason: "Use conditions")
    "All status conditions reported by Milo, unfiltered."
    conditions: [Condition!]!
  }

  type ProjectList {
    items: [Project!]!
    "Pagination cursor — pass as cursor on the next call to continue listing."
    continueToken: String
  }

  type OrgMember {
    "Resource name of the membership or invitation."
    name: String!
    givenName: String
    familyName: String
    email: String!
    roles: [String!]!
    "member or invitation"
    type: String!
    "Only set for invitations: Pending, Accepted, Declined."
    invitationState: String
    "Only set for invitations: when it stops being accepted (RFC 3339)."
    expiresAt: String
    "Only set for email domain offers: the domain that lets this person join. Null for members and for invitations someone sent."
    emailDomain: String
    createdAt: String
    "The member's user resource name. Null for invitations, which have no user yet."
    userName: String
    "Avatar URL from the membership user status. Null for invitations."
    avatarUrl: String
  }

  type QuotaBucket {
    "metadata.name"
    name: String!
    "metadata.namespace (needed for grant creation)"
    namespace: String!
    "spec.resourceType"
    resourceType: String!
    "spec.consumerRef.kind — Organization or Project"
    consumerKind: String!
    "spec.consumerRef.name"
    consumerName: String!
    "spec.consumerRef.apiGroup"
    consumerApiGroup: String!
    "status.allocated"
    allocated: Int!
    "status.limit"
    limit: Int!
    "status.available"
    available: Int!
    "Display name: kubernetes.io/display-name annotation → hardcoded map → raw resourceType"
    displayName: String!
    "kubernetes.io/description annotation or spec.description from the ResourceRegistration"
    description: String
    "spec.type from the ResourceRegistration: Entity, Allocation, or Feature"
    registrationType: String
    "Owning service canonical name from labels (services.miloapis.com/owner or /service)"
    serviceOwner: String
    "Resolved human-readable service group name"
    serviceDisplayName: String!
  }

  type QuotaBucketList {
    items: [QuotaBucket!]!
  }

  type QuotaGrantAllowance {
    "resourceType for this allowance"
    resourceType: String!
    "Resolved display name (same logic as QuotaBucket.displayName)"
    displayName: String!
    "Resolved service group name"
    serviceDisplayName: String!
    "Sum of all bucket amounts for this resourceType within the grant"
    amount: Int!
  }

  type QuotaCondition {
    type: String!
    status: String!
    message: String
  }

  type QuotaGrant {
    "metadata.name"
    name: String!
    "metadata.namespace"
    namespace: String!
    "metadata.creationTimestamp"
    createdAt: String
    "Whether this grant was auto-created (quota.miloapis.com/auto-created label)"
    autoCreated: Boolean!
    "Flattened and enriched allowances (one entry per resourceType)"
    allowances: [QuotaGrantAllowance!]!
    "status.conditions for status badge display"
    conditions: [QuotaCondition!]!
  }

  type QuotaGrantList {
    items: [QuotaGrant!]!
  }

  # --- Telemetry (metrics and logs) ---

  "A label name and value on a metric series or log stream."
  type TelemetryLabel {
    name: String!
    value: String!
  }

  type MetricSample {
    "Unix seconds, as Prometheus reports it (may carry a fraction)."
    timestamp: Float!
    "The sample value as Prometheus encodes it, e.g. '1.5', 'NaN' or '+Inf'."
    value: String!
  }

  type MetricSeries {
    "The series' label set, including __name__ when present, sorted by name."
    labels: [TelemetryLabel!]!
    "One sample for an instant query, one per step for a range query."
    samples: [MetricSample!]!
  }

  enum MetricResultType {
    VECTOR
    MATRIX
    SCALAR
    STRING
  }

  type MetricQueryResult {
    "Prometheus resultType. A SCALAR or STRING result is one series with no labels."
    resultType: MetricResultType!
    series: [MetricSeries!]!
    "Warnings the backend attached to a successful evaluation."
    warnings: [String!]!
  }

  enum LogDirection {
    "Most recent first."
    BACKWARD
    "Oldest first."
    FORWARD
  }

  type LogEntry {
    "RFC 3339 timestamp, millisecond precision."
    timestamp: String!
    "Nanoseconds since the Unix epoch, as a string so no precision is lost."
    timestampNs: String!
    line: String!
    "Labels of the stream the line belongs to, sorted by name."
    labels: [TelemetryLabel!]!
  }

  type LogQueryResult {
    "Lines from every matching stream, merged and ordered by direction."
    entries: [LogEntry!]!
    "True when entries reached limit, so more lines may match the range."
    limitReached: Boolean!
  }

  extend type Query {
    parseUserAgent(userAgent: String!): ParsedUserAgent!
    geolocateIP(ip: String!): GeoLocation
    """
    Lists ServiceConsumers in the given producer project, enriched with each
    consumer project's human-readable display name (the
    kubernetes.io/description annotation on the Project, falling back to the
    project name).

    Authorization uses the caller's bearer token for both the consumer list
    (in the producer project's control plane) and the per-project lookups (at
    the core resourcemanager API). A list failure fails the query with
    UPSTREAM_ERROR, carrying the upstream HTTP status in the error extensions; a
    per-project lookup failure degrades that row to the raw project name.

    serviceNames, when given, keeps only consumers whose spec.serviceRef.name
    matches one of them. Filtering happens before enrichment, so project and
    organization lookups run only for the consumers that are returned.
    """
    serviceConsumers(producerProject: ID!, serviceNames: [String!]): [ServiceConsumer!]!
    """
    Returns sessions for the authenticated caller by default.

    When userID is provided and differs from the caller, the request is
    forwarded to milo with a status.userUID field selector. milo authorizes
    the cross-user lookup via SubjectAccessReview against
    iam.miloapis.com/users/<userID> — callers without that permission get
    an error with status 403.

    A failed upstream list fails the query with SESSIONS_LIST_FAILED, carrying
    the upstream HTTP status in the error extensions when there is one (an
    older milo answers 400 for a selector it does not know).

    When activeOnly is true, the request adds a status.active=true field
    selector so milo returns only live sessions (not expired, not idle).
    The default (false) returns every session, expired ones included, which
    staff tooling relies on for audit.

    When recentOnly is true, the request adds a status.recent=true field
    selector so only sessions inside the identity provider's recent window
    are returned (14 days by default, measured from the session's creation
    date). It combines with userID and activeOnly. The default (false)
    applies no recency filter.
    """
    sessions(
      userID: ID
      activeOnly: Boolean = false
      recentOnly: Boolean = false
    ): [ExtendedSession!]!
    """
    Lists ContactGroupMemberships across all namespaces, enriched with full
    Contact data for each membership. Resolves all contacts in parallel.
    fieldSelector supports standard Kubernetes field selectors.
    """
    contactGroupMembershipsWithContacts(
      namespace: String
      fieldSelector: String
      limit: Int
      cursor: String
    ): EnrichedContactGroupMembershipList!
    """
    Lists ContactGroupMemberships in the given namespace, enriched with full
    ContactGroup data for each membership. Resolves all contact groups in parallel.
    """
    contactMembershipsWithGroups(
      namespace: String
      fieldSelector: String
      limit: Int
      cursor: String
    ): EnrichedContactMembershipList!
    """
    Batch-fetches User summaries by name. Fetches run in parallel; individual
    lookup failures return null for that entry (filtered from the result).
    """
    userSummaries(names: [String!]!): [UserSummary!]!
    """
    Lists users (iam.miloapis.com) with each user's latest fraud score joined in.
    \`search\` is an exact email match (spec.email); \`platformAccess\` filters on
    status.platformAccess. Paginate with \`limit\` / \`cursor\`.
    """
    users(limit: Int, cursor: String, search: String, platformAccess: String): UserList!
    "Returns the full User resource for the authenticated caller (id='me') or by explicit ID. Null only when the user does not exist."
    me: User
    user(id: String!): User
    "Lists UserIdentity resources scoped to the given user."
    userIdentities(userID: String!): [UserIdentity!]!
    """
    Lists all organizations the caller can access. When \`search\` is set, matches
    substring against name, displayName, company, and contact fields. One
    search page reads a bounded number of organizations, so it can return
    fewer than \`limit\` matches, or none, while continueToken is set. The
    search is complete only when continueToken is null.
    """
    organizations(limit: Int, cursor: String, search: String): OrganizationList!
    "Returns a single organization by name. Null only when it does not exist."
    organization(name: String!): Organization
    "Lists projects in an organization via its control plane."
    organizationProjects(orgName: String!, limit: Int, cursor: String): ProjectList!
    "Lists members and pending invitations for an organization."
    organizationMembers(orgName: String!): [OrgMember!]!
    "Lists all projects the caller can access."
    projects(limit: Int, cursor: String, search: String): ProjectList!
    "Returns a single project by name. Null only when it does not exist."
    project(name: String!): Project
    "Enriched quota buckets for an org — joins AllowanceBuckets with ResourceRegistrations server-side."
    orgQuotaBuckets(orgName: String!): QuotaBucketList!
    "Enriched quota buckets for a project — joins AllowanceBuckets with ResourceRegistrations server-side."
    projectQuotaBuckets(projectName: String!): QuotaBucketList!
    "Enriched resource grants for an org with flattened, display-enriched allowances."
    orgQuotaGrants(orgName: String!): QuotaGrantList!
    "Enriched resource grants for a project with flattened, display-enriched allowances."
    projectQuotaGrants(projectName: String!): QuotaGrantList!
    """
    Instant PromQL query against the project's metrics, evaluated at \`time\`
    (RFC 3339 or Unix seconds; defaults to now) by the telemetry query API.

    Runs with the caller's bearer token. The query API confines it to the
    project and requires the metrics/query permission. Errors carry
    extensions.code: BAD_USER_INPUT, BAD_QUERY (the query was rejected; the
    message says why), UNAUTHENTICATED, FORBIDDEN, RESPONSE_TOO_LARGE,
    UPSTREAM_TIMEOUT, UPSTREAM_UNAVAILABLE or UPSTREAM_ERROR.
    """
    metricsQuery(projectName: String!, query: String!, time: String): MetricQueryResult!
    """
    Range PromQL query over [start, end] at \`step\` resolution. start and end
    are RFC 3339 or Unix seconds; step is a duration such as 30s or 5m, or
    seconds. A range of more than 11,000 points per series is refused with
    BAD_USER_INPUT before it is sent. Same authorization and error codes as
    metricsQuery.
    """
    metricsQueryRange(
      projectName: String!
      query: String!
      start: String!
      end: String!
      step: String!
    ): MetricQueryResult!
    """
    Distinct values of one metric label in the project, optionally narrowed by
    series selectors in \`match\` and a time range.
    """
    metricsLabelValues(
      projectName: String!
      label: String!
      match: [String!]
      start: String
      end: String
    ): [String!]!
    """
    Log lines matching a LogQL selector and line filters, e.g.
    {authority="app.example.com", response_code="502"}. start and end are
    RFC 3339, Unix seconds, or relative (1h); they default to the last hour.
    limit is 1 to 5000 (default 100). Requires the logs/query permission;
    same error codes as metricsQuery.
    """
    logsQueryRange(
      projectName: String!
      query: String!
      start: String
      end: String
      limit: Int = 100
      direction: LogDirection = BACKWARD
    ): LogQueryResult!
    """
    Distinct values of one log label in the project, optionally narrowed by a
    LogQL stream selector in \`query\` and a time range.
    """
    logsLabelValues(
      projectName: String!
      label: String!
      query: String
      start: String
      end: String
    ): [String!]!
  }

  extend type Mutation {
    deleteSession(id: String!): Boolean!
    """
    Deletes every session of the caller except keepSessionID and returns how
    many were deleted. keepSessionID must be one of the caller's own sessions;
    otherwise nothing is deleted and the call fails with BAD_USER_INPUT.
    Sessions created more than 90 days ago are left alone. If some deletes
    fail the rest still run, then the call fails with SESSION_DELETE_FAILED
    and the deleted and failed counts in the error extensions.
    """
    deleteOtherSessions(keepSessionID: String!): Int!
    "Updates a user's profile fields (givenName, familyName, email)."
    updateUser(id: String!, input: UpdateUserInput!): User!
    "Updates a user's preferences stored as annotations."
    updateUserPreferences(id: String!, input: UpdateUserPreferencesInput!): User!
    "Deletes a user account. Returns the deleted user."
    deleteUser(id: String!): User
  }
`
