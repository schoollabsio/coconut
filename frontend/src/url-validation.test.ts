import { describe, expect, it } from 'vitest'
import { isTrustedHttpUrl } from './url-validation'

describe('isTrustedHttpUrl', () => {
  it('accepts http and https URLs', () => {
    expect(isTrustedHttpUrl('https://example.com')).toBe(true)
    expect(isTrustedHttpUrl('http://example.com')).toBe(true)
  })

  it('is case-insensitive on the scheme and tolerates surrounding whitespace', () => {
    expect(isTrustedHttpUrl('HTTP://EXAMPLE.COM')).toBe(true)
    expect(isTrustedHttpUrl('  https://example.com/path?q=1  ')).toBe(true)
  })

  it('rejects unsafe schemes that could trigger navigation', () => {
    expect(isTrustedHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isTrustedHttpUrl('javascript:\u0007alert(1)')).toBe(false)
    expect(isTrustedHttpUrl('data:text/html,<script>')).toBe(false)
    expect(isTrustedHttpUrl('file:///etc/passwd')).toBe(false)
  })

  it('rejects non-browser schemes (out of scope for this change)', () => {
    expect(isTrustedHttpUrl('mailto:a@b.com')).toBe(false)
    expect(isTrustedHttpUrl('tel:+1234567890')).toBe(false)
    expect(isTrustedHttpUrl('ftp://example.com')).toBe(false)
  })

  it('rejects relative, empty, and malformed inputs', () => {
    expect(isTrustedHttpUrl('//example.com')).toBe(false)
    expect(isTrustedHttpUrl('/relative/path')).toBe(false)
    expect(isTrustedHttpUrl('https://')).toBe(false)
    expect(isTrustedHttpUrl('')).toBe(false)
  })

  it('rejects null and undefined (e.g. a link without an href)', () => {
    expect(isTrustedHttpUrl(null)).toBe(false)
    expect(isTrustedHttpUrl(undefined)).toBe(false)
  })
})
