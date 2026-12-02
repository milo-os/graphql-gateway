import { describe, expect, it, vi } from 'vitest'

vi.mock('@/gateway/auth', () => ({
  getK8sServer: () => 'https://k8s.test',
  getOriginalFetch: () => fetch,
}))

vi.mock('@/shared/utils', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { sessionsURL } from './sessions'

const BASE = 'https://k8s.test/apis/identity.miloapis.com/v1alpha1/sessions'

const selectorOf = (url: string) => new URL(url).searchParams.get('fieldSelector')

describe('sessionsURL', () => {
  it('returns the bare list URL by default', () => {
    expect(sessionsURL({})).toBe(BASE)
    expect(sessionsURL({}, { activeOnly: false })).toBe(BASE)
  })

  it('adds status.active=true when activeOnly is set', () => {
    const url = sessionsURL({}, { activeOnly: true })
    expect(url).toBe(`${BASE}?fieldSelector=status.active%3Dtrue`)
    expect(selectorOf(url)).toBe('status.active=true')
  })

  it('keeps the userID-only URL unchanged', () => {
    const url = sessionsURL({}, { userID: 'user-1' })
    expect(url).toBe(`${BASE}?fieldSelector=status.userUID%3Duser-1`)
    expect(selectorOf(url)).toBe('status.userUID=user-1')
  })

  it('joins userID and activeOnly selectors with a comma', () => {
    const url = sessionsURL({}, { userID: 'user-1', activeOnly: true })
    expect(selectorOf(url)).toBe('status.userUID=user-1,status.active=true')
  })

  it('prefixes the endpoint from x-resource-endpoint-prefix', () => {
    const context = {
      headers: { 'x-resource-endpoint-prefix': '/apis/iam/v1/users/u1/control-plane' },
    }
    expect(sessionsURL(context, { activeOnly: true })).toBe(
      'https://k8s.test/apis/iam/v1/users/u1/control-plane/apis/identity.miloapis.com/v1alpha1/sessions?fieldSelector=status.active%3Dtrue'
    )
  })

  it('ignores the selectors when addressing a single session by name', () => {
    expect(sessionsURL({}, { name: 'sess 1', activeOnly: true })).toBe(`${BASE}/sess%201`)
  })
})
