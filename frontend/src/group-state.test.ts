import { describe, expect, it } from 'vitest'
import { addGroupKey, removeGroupKey, toggleGroupKey } from './group-state'

describe('toggleGroupKey', () => {
  it('adds a key that is absent', () => {
    const set = new Set(['a'])
    const next = toggleGroupKey(set, 'b')
    expect(next).toEqual(new Set(['a', 'b']))
  })

  it('removes a key that is present', () => {
    const set = new Set(['a', 'b'])
    const next = toggleGroupKey(set, 'a')
    expect(next).toEqual(new Set(['b']))
  })

  it('does not mutate the original set', () => {
    const set = new Set(['a'])
    toggleGroupKey(set, 'a')
    expect(set).toEqual(new Set(['a']))
  })
})

describe('addGroupKey', () => {
  it('adds a new key without touching the original', () => {
    const set = new Set(['a'])
    const next = addGroupKey(set, 'b')
    expect(next).toEqual(new Set(['a', 'b']))
    expect(set).toEqual(new Set(['a']))
  })

  it('is safe to call on an already-present key (no duplicates)', () => {
    const set = new Set(['a'])
    expect(addGroupKey(set, 'a')).toEqual(new Set(['a']))
  })
})

describe('removeGroupKey', () => {
  it('removes the key without touching the original', () => {
    const set = new Set(['a', 'b'])
    const next = removeGroupKey(set, 'a')
    expect(next).toEqual(new Set(['b']))
    expect(set).toEqual(new Set(['a', 'b']))
  })

  it('leaves other elements intact when removing one key', () => {
    const set = new Set(['a', 'b', 'c'])
    expect(removeGroupKey(set, 'b')).toEqual(new Set(['a', 'c']))
  })
})
