import { describe, expect, it } from 'vitest'
import { collapseHomeDir, fitPathToWidth, middleTruncatePath } from './path-display'

describe('collapseHomeDir', () => {
  it('collapses a leading home-directory prefix to ~', () => {
    expect(collapseHomeDir('/home/user/projects/x', '/home/user')).toBe('~/projects/x')
  })

  it('collapses the home directory itself', () => {
    expect(collapseHomeDir('/home/user', '/home/user')).toBe('~')
  })

  it('tolerates a trailing separator on the home directory', () => {
    expect(collapseHomeDir('/home/user/projects/x', '/home/user/')).toBe('~/projects/x')
  })

  it('falls back to a ~ path segment for an exact home match with a trailing slash', () => {
    expect(collapseHomeDir('/home/user/', '/home/user')).toBe('~/')
  })

  it('does not collapse prefixes that stop at a non-separator boundary', () => {
    expect(collapseHomeDir('/home/user2/projects/x', '/home/user')).toBe('/home/user2/projects/x')
  })

  it('leaves paths outside the home directory untouched', () => {
    expect(collapseHomeDir('/tmp/build', '/home/user')).toBe('/tmp/build')
  })

  it('does not collapse a root home', () => {
    expect(collapseHomeDir('/etc/x', '/')).toBe('/etc/x')
    expect(collapseHomeDir('/etc/x', 'C:/')).toBe('/etc/x')
  })

  it('returns the path unchanged when the home directory is unknown', () => {
    expect(collapseHomeDir('/home/user/projects/x', '')).toBe('/home/user/projects/x')
  })

  it('returns the path unchanged for empty input', () => {
    expect(collapseHomeDir('', '/home/user')).toBe('')
  })
})

describe('middleTruncatePath', () => {
  it('returns the path unchanged when it fits', () => {
    expect(middleTruncatePath('/a/b/c', 30)).toBe('/a/b/c')
  })

  it('keeps the beginning and the end visible', () => {
    const out = middleTruncatePath('/home/user/projects/very-long-project-name', 20)
    expect(out.length).toBeLessThanOrEqual(20)
    expect(out).toContain('…')
    expect(out.startsWith('/home/')).toBe(true)
    expect(out.endsWith('name')).toBe(true)
  })

  it('does not emit a double ellipsis zone when the path is short', () => {
    // Budget of 3 (one ellipsis + one char each end).
    expect(middleTruncatePath('/very/long/path/here', 3)).toBe('/…e')
  })

  it('falls back to a lone ellipsis when there is no room left', () => {
    expect(middleTruncatePath('/a/b/c', 2)).toBe('…')
  })
})

describe('fitPathToWidth', () => {
  it('keeps the full path when it already fits', () => {
    const measure = (s: string) => s.length
    expect(fitPathToWidth('/home/user/x', 30, measure)).toBe('/home/user/x')
  })

  it('truncates just enough to fit the budget', () => {
    const measure = (s: string) => s.length // 1px per char
    const out = fitPathToWidth('/home/user/projects/very-long-project-name', 20, measure)
    expect(measure(out)).toBeLessThanOrEqual(20)
    expect(out.length).toBeGreaterThan(3)
    expect(out.startsWith('/home')).toBe(true)
    expect(out.endsWith('name')).toBe(true)
  })

  it('picks the longest rendering that fits', () => {
    const measure = (s: string) => s.length
    // 17 chars fits, 19 does not → 17-char middle-truncated rendering wins.
    const out = fitPathToWidth('/home/user/projects/some-project-very-long', 17, measure)
    expect(measure(out)).toBeLessThanOrEqual(17)
    expect(measure(middleTruncatePath('/home/user/projects/some-project-very-long', 18))).toBeGreaterThan(17)
  })

  it('returns the shortest rendering when nothing fits', () => {
    const measure = () => 10_000
    const out = fitPathToWidth('/home/user/projects/x', 100, measure)
    expect(out).not.toBe('')
    expect(out).toContain('…')
  })

  it('leaves paths too short to truncate alone', () => {
    const measure = () => 10_000
    expect(fitPathToWidth('/a', 1, measure)).toBe('/a')
  })
})
