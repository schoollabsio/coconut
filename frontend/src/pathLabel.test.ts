import { describe, expect, it } from 'vitest'
import { collapseHome, truncateMiddle } from './pathLabel'

describe('collapseHome', () => {
  it('collapses a leading home directory to ~', () => {
    expect(collapseHome('/home/user/projects/x', '/home/user')).toBe('~/projects/x')
    expect(collapseHome('/Users/me/coconut', '/Users/me')).toBe('~/coconut')
  })

  it('returns the bare home directory as ~', () => {
    expect(collapseHome('/home/user', '/home/user')).toBe('~')
  })

  it('ignores a trailing separator on the home directory', () => {
    expect(collapseHome('/home/user/projects/x', '/home/user/')).toBe('~/projects/x')
  })

  it('collapses when the home directory is nested under another home path', () => {
    expect(collapseHome('/home/user/projects/x', '/home/user/projects')).toBe('~/x')
  })

  it('returns the path unchanged when home is unknown or the path is outside it', () => {
    expect(collapseHome('/a/b/c', null)).toBe('/a/b/c')
    expect(collapseHome('/a/b/c', undefined)).toBe('/a/b/c')
    expect(collapseHome('/a/b/c', '/somewhere/else')).toBe('/a/b/c')
  })

  it('does not collapse a path that merely shares a string prefix', () => {
    expect(collapseHome('/home/username/projects/x', '/home/user')).toBe('/home/username/projects/x')
  })

  it('handles a leading slash-separated home with a root-like filesystem', () => {
    expect(collapseHome('/', '/')).toBe('~')
    expect(collapseHome('/projects/x', '/')).toBe('~/projects/x')
  })
})

describe('truncateMiddle', () => {
  it('returns the text unchanged when it fits', () => {
    expect(truncateMiddle('~/a', 10)).toBe('~/a')
    expect(truncateMiddle('exactly ten char', 16)).toBe('exactly ten char')
  })

  it('keeps the beginning and the end visible with an ellipsis in the middle', () => {
    const out = truncateMiddle('/home/user/projects/very-long-directory/file.tsx', 30)
    expect(out).toMatch(/^\//)
    expect(out).toMatch(/file\.tsx$/)
    expect(out).toContain('…')
    expect(out.length).toBeLessThanOrEqual(30)
  })

  it('never exceeds maxLength', () => {
    for (const len of [6, 10, 12, 20, 40]) {
      const text = '/home/user/projects/very-long-directory/nested/path/file.tsx'
      expect(truncateMiddle(text, len).length).toBeLessThanOrEqual(len)
    }
  })

  it('degrades gracefully on tiny budgets', () => {
    expect(truncateMiddle('abcdefgh', 1)).toBe('a')
    expect(truncateMiddle('abcdefgh', 2)).toBe('ab')
    expect(truncateMiddle('abcdefgh', 3)).toBe('abc')
    expect(truncateMiddle('', 5)).toBe('')
    expect(truncateMiddle('abcdefgh', 0)).toBe('')
  })
})
