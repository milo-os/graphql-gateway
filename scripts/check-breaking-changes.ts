/**
 * Report breaking changes between two supergraph SDL files.
 *
 * Usage:
 *   tsx scripts/check-breaking-changes.ts \
 *     --before /tmp/base.graphql \
 *     --after supergraph/supergraph.graphql \
 *     --report /tmp/breaking.md \
 *     --labels '["breaking-change"]'
 *
 * Writes the Markdown report (empty when nothing breaks) and, under GitHub
 * Actions, `breaking=true|false` and `clear-label=true|false` to
 * $GITHUB_OUTPUT. `--labels` is the open snapshot PR's current labels as a
 * JSON array (default `[]`). It never fails the job: a breaking change still
 * needs a PR, just a labelled one.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import {
  findSdlBreakingChanges,
  formatBreakingChanges,
  shouldClearBreakingLabel,
} from '../src/gateway/runtime/breaking-changes'

const usage =
  'Usage: tsx scripts/check-breaking-changes.ts --before <sdl> --after <sdl> --report <md> [--labels <json>]'

const parseLabels = (json: string): string[] => {
  const labels: unknown = JSON.parse(json)
  if (!Array.isArray(labels) || labels.some((label) => typeof label !== 'string')) {
    throw new Error('--labels must be a JSON array of strings')
  }
  return labels as string[]
}

const parseArgs = (argv: string[]): Map<string, string> => {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (!flag.startsWith('--') || value === undefined) throw new Error(usage)
    values.set(flag.slice(2), value)
  }
  for (const required of ['before', 'after', 'report']) {
    if (!values.get(required)) throw new Error(usage)
  }
  return values
}

const main = (): void => {
  const args = parseArgs(process.argv.slice(2))
  const changes = findSdlBreakingChanges(
    readFileSync(args.get('before')!, 'utf8'),
    readFileSync(args.get('after')!, 'utf8')
  )
  const breaking = changes.length > 0
  const clearLabel = shouldClearBreakingLabel(parseLabels(args.get('labels') ?? '[]'), breaking)

  writeFileSync(args.get('report')!, breaking ? `${formatBreakingChanges(changes)}\n` : '')
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `breaking=${breaking}\nclear-label=${clearLabel}\n`)
  }
  process.stdout.write(`${changes.length} breaking change(s)\n`)
}

try {
  main()
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}
