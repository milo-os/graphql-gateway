import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getOriginalFetch } from '@/gateway/auth'
import { organizationsResolvers } from './organizations'

vi.mock('@/gateway/auth', () => ({
  getK8sServer: () => 'https://milo.test',
  getOriginalFetch: vi.fn(),
}))

interface Page {
  items: { name: string }[]
  continueToken: string | null
}

const numbered = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(4, '0')}`)

let names: string[] = []
let expired = false

/** Pages like the API server: name order, and a token that says where to resume. */
const milo = vi.fn((input: string) => {
  const params = new URL(input).searchParams
  const start = params.get('continue')
  if (start && expired) return Promise.resolve(new Response('{}', { status: 410 }))
  const rest = [...names].sort().filter((name) => !start || name >= atob(start))
  const limit = Number(params.get('limit'))
  const next = rest[limit]
  return Promise.resolve(
    Response.json({
      items: rest.slice(0, limit).map((name) => ({ metadata: { name } })),
      metadata: next ? { continue: btoa(next) } : {},
    })
  )
})

const search = (args: { search: string; limit?: number; cursor?: string }) =>
  organizationsResolvers.Query.organizations(null, args, {}) as Promise<Page>

const searchAllPages = async (limit?: number) => {
  const pages: string[][] = []
  let cursor: string | undefined
  do {
    const page = await search({ search: 'acme', limit, cursor })
    pages.push(page.items.map((org) => org.name))
    cursor = page.continueToken ?? undefined
  } while (cursor && pages.length < 300)
  return pages
}

beforeEach(() => {
  names = []
  expired = false
  milo.mockClear()
  vi.mocked(getOriginalFetch).mockReturnValue(milo as unknown as typeof fetch)
})

describe('organization search paging', () => {
  it.each([1, 7, 50, 100, 130])('returns every match once at %i per page', async (limit) => {
    const matches = numbered('acme', 250)
    names = [...matches, ...numbered('other', 130), 'zz-acme']

    const pages = await searchAllPages(limit)

    expect(pages.flat()).toEqual([...matches, 'zz-acme'])
    expect(pages.every((page) => page.length <= limit)).toBe(true)
  })

  it('returns a token to continue when it stops before finding every match', async () => {
    names = [...numbered('other', 2_050), 'zz-acme']

    const first = await search({ search: 'acme' })

    expect(first.items).toEqual([])
    expect(first.continueToken).not.toBeNull()
    expect((await searchAllPages()).flat()).toEqual(['zz-acme'])
  })

  it('neither repeats nor skips a match when organizations change between pages', async () => {
    names = numbered('acme', 6)
    const first = await search({ search: 'acme', limit: 3 })

    // The last organization returned is deleted and an earlier one is added.
    names = ['acme-0000-new', ...names.filter((name) => name !== 'acme-0002')]
    const second = await search({
      search: 'acme',
      limit: 3,
      cursor: first.continueToken ?? undefined,
    })

    expect(first.items.map((org) => org.name)).toEqual(['acme-0000', 'acme-0001', 'acme-0002'])
    expect(second.items.map((org) => org.name)).toEqual(['acme-0003', 'acme-0004', 'acme-0005'])
    expect(second.continueToken).toBeNull()
  })

  it('returns no token when the last match fills the page', async () => {
    names = numbered('acme', 50)

    const page = await search({ search: 'acme', limit: 50 })

    expect(page.items).toHaveLength(50)
    expect(page.continueToken).toBeNull()
  })

  it('reports an expired token when resuming inside a batch', async () => {
    names = numbered('acme', 250)
    const first = await search({ search: 'acme', limit: 130 })
    expired = true

    await expect(
      search({ search: 'acme', limit: 130, cursor: first.continueToken ?? undefined })
    ).rejects.toMatchObject({ extensions: { code: 'CURSOR_EXPIRED', status: 410 } })
  })
})
