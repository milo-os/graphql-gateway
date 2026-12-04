import { describe, expect, it } from 'vitest'
import {
  BREAKING_LABEL,
  findSdlBreakingChanges,
  formatBreakingChanges,
  shouldClearBreakingLabel,
} from './breaking-changes'

const before = /* GraphQL */ `
  type Query {
    custody: Custody
  }
  type Custody {
    state: String
    conflicts: [String]
    phase: Phase
  }
  enum Phase {
    Running
    OutcomeUnknown
  }
`

describe('findSdlBreakingChanges', () => {
  it('returns nothing when the new schema only adds fields', () => {
    const after = before.replace('conflicts: [String]', 'conflicts: [String] holder: String')
    expect(findSdlBreakingChanges(before, after)).toEqual([])
  })

  it('reports removed fields and enum values', () => {
    const after = /* GraphQL */ `
      type Query {
        custody: Custody
      }
      type Custody {
        state: String
        phase: Phase
      }
      enum Phase {
        Running
      }
    `
    const descriptions = findSdlBreakingChanges(before, after).map((change) => change.description)
    expect(descriptions).toEqual([
      'Custody.conflicts was removed.',
      'OutcomeUnknown was removed from enum type Phase.',
    ])
  })

  it('accepts federation SDL whose directives are not declared', () => {
    const sdl = 'type Query @join__type(graph: A) { ok: String }'
    expect(findSdlBreakingChanges(sdl, sdl)).toEqual([])
  })
})

describe('formatBreakingChanges', () => {
  it('lists each change with its kind', () => {
    const text = formatBreakingChanges([
      { type: 'FIELD_REMOVED', description: 'Custody.conflicts was removed.' },
    ])
    expect(text).toContain('1 breaking change')
    expect(text).toContain('- `FIELD_REMOVED` Custody.conflicts was removed.')
  })

  it('caps the list and says how many were left out', () => {
    const changes = Array.from({ length: 5 }, (_, i) => ({
      type: 'TYPE_REMOVED',
      description: `T${i} was removed.`,
    }))
    const text = formatBreakingChanges(changes, 2)
    expect(text).toContain('5 breaking changes')
    expect(text).toContain('T1 was removed.')
    expect(text).not.toContain('T2 was removed.')
    expect(text).toContain('3 more not shown')
  })
})

describe('shouldClearBreakingLabel', () => {
  it('clears the label when a later compose of the open PR is additive only', () => {
    expect(shouldClearBreakingLabel([BREAKING_LABEL, 'dependencies'], false)).toBe(true)
  })

  it('keeps the label while the PR still breaks clients', () => {
    expect(shouldClearBreakingLabel([BREAKING_LABEL], true)).toBe(false)
  })

  it('does nothing when the label is absent', () => {
    expect(shouldClearBreakingLabel(['dependencies'], false)).toBe(false)
    expect(shouldClearBreakingLabel([], false)).toBe(false)
  })
})
