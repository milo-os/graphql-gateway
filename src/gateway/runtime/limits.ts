import type { GraphQLError, ValidationContext } from 'graphql'
import type { Plugin } from 'graphql-yoga'
import { maxAliasesPlugin } from '@escape.tech/graphql-armor-max-aliases'
import { maxDepthPlugin } from '@escape.tech/graphql-armor-max-depth'
import { maxTokensPlugin } from '@escape.tech/graphql-armor-max-tokens'
import { costLimitPlugin } from '@escape.tech/graphql-armor-cost-limit'
import { blockFieldSuggestionsPlugin } from '@escape.tech/graphql-armor-block-field-suggestions'
import { log } from '@/shared/utils'

export interface OperationLimits {
  maxDepth: number
  maxAliases: number
  maxTokens: number
  maxCost: number
}

export interface SchemaExposure {
  /** Answer __schema / __type and keep field suggestions in errors. */
  introspection: boolean
  /** Serve the Laboratory UI and the landing page. */
  laboratory: boolean
}

export type LimitName = 'depth' | 'aliases' | 'tokens' | 'cost'

/** Called once per limit an operation breaks, after the error is reported. */
export type OnLimitRejected = (limit: LimitName, error: GraphQLError) => void

const logRejection: OnLimitRejected = (limit, error) =>
  log.warn('GraphQL operation rejected by limit', { limit, error: error.message })

/**
 * graphql-armor plugins that bound the size of each operation. Rejections
 * come back as ordinary GraphQL errors that name the limit and its value, so
 * a client that outgrows one sees why. Introspection queries are counted for
 * tokens like anything else, and skipped by the depth and cost checks, which
 * would otherwise reject the standard IntrospectionQuery.
 */
export const operationLimitPlugins = (
  limits: OperationLimits,
  onRejected: OnLimitRejected = logRejection
): Plugin[] => {
  const report =
    (limit: LimitName) =>
    (_ctx: ValidationContext | null, error: GraphQLError): void =>
      onRejected(limit, error)
  return [
    maxTokensPlugin({ n: limits.maxTokens, onReject: [report('tokens')] }),
    maxDepthPlugin({ n: limits.maxDepth, onReject: [report('depth')] }),
    maxAliasesPlugin({ n: limits.maxAliases, onReject: [report('aliases')] }),
    costLimitPlugin({ maxCost: limits.maxCost, onReject: [report('cost')] }),
  ]
}

/**
 * Gateway options that decide how much of the schema anonymous callers can
 * discover. With introspection off, __schema and __type are rejected and
 * "Did you mean ...?" suggestions are stripped from validation errors, which
 * would otherwise leak field names one guess at a time. __typename stays
 * available because urql adds it to every selection.
 */
export const schemaExposureOptions = (
  exposure: SchemaExposure
): { landingPage: boolean; graphiql: boolean; disableIntrospection?: Record<string, never> } => ({
  landingPage: exposure.laboratory,
  graphiql: exposure.laboratory,
  ...(exposure.introspection ? {} : { disableIntrospection: {} }),
})

/** Plugins that go with {@link schemaExposureOptions}. */
export const schemaExposurePlugins = (exposure: SchemaExposure): Plugin[] =>
  exposure.introspection ? [] : [blockFieldSuggestionsPlugin()]
