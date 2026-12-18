import type { GraphQLError, ValidationContext } from 'graphql'
import type { Plugin } from 'graphql-yoga'
import { maxAliasesPlugin } from '@escape.tech/graphql-armor-max-aliases'
import { maxDepthPlugin } from '@escape.tech/graphql-armor-max-depth'
import { maxTokensPlugin } from '@escape.tech/graphql-armor-max-tokens'
import { costLimitPlugin } from '@escape.tech/graphql-armor-cost-limit'
import { log } from '@/shared/utils'

export interface OperationLimits {
  maxDepth: number
  maxAliases: number
  maxTokens: number
  maxCost: number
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
