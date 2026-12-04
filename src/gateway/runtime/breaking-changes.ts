/**
 * Breaking-change report for a recomposed supergraph.
 *
 * The compose workflow snapshots whatever staging serves, so a field that a
 * staging deploy drops disappears from the committed SDL too. Clients that
 * still select it then fail validation at the gateway. This compares the
 * committed SDL with the recomposed one so the snapshot PR can say so.
 */
import { buildSchema, findBreakingChanges, type GraphQLSchema } from 'graphql'

export interface SchemaChange {
  type: string
  description: string
}

/** Upper bound that keeps the PR body well under GitHub's 65,536 characters. */
export const DEFAULT_LIST_LIMIT = 100

// The supergraph uses federation directives (@join__type, @length, ...) that
// the SDL never declares, so skip SDL validation.
const toSchema = (sdl: string): GraphQLSchema =>
  buildSchema(sdl, { assumeValid: true, assumeValidSDL: true })

export const findSdlBreakingChanges = (beforeSdl: string, afterSdl: string): SchemaChange[] =>
  findBreakingChanges(toSchema(beforeSdl), toSchema(afterSdl)).map(({ type, description }) => ({
    type,
    description,
  }))

export const formatBreakingChanges = (
  changes: readonly SchemaChange[],
  limit: number = DEFAULT_LIST_LIMIT
): string => {
  const count = `${changes.length} breaking change${changes.length === 1 ? '' : 's'}`
  const shown = changes
    .slice(0, limit)
    .map((change) => `- \`${change.type}\` ${change.description}`)
  const hidden = changes.length - shown.length
  return [
    `### ${count}`,
    '',
    'Operations that select a removed field or enum value, or that pass a',
    'variable of the old type, will fail validation at the gateway once this',
    'snapshot ships. Confirm the change is intended and that clients have',
    'migrated before merging.',
    '',
    ...shown,
    ...(hidden > 0
      ? ['', `_${hidden} more not shown. Run the check locally for the full list._`]
      : []),
  ].join('\n')
}
