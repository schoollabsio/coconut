/**
 * Pure helpers for the chat tool-call group expansion set (local UI state).
 * Kept out of the store so the arithmetic is unit-testable without a store and
 * the store's method surface stays lean.
 */

/** Toggle a key in a copy of the set (used by toggleGroup). */
export function toggleGroupKey(set: Set<string>, key: string): Set<string> {
  const next = new Set(set)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

/** Remove a key from a copy of the set. Callers guard that the key is present. */
export function removeGroupKey(set: Set<string>, key: string): Set<string> {
  const next = new Set(set)
  next.delete(key)
  return next
}

/** Add a key to a copy of the set. Callers guard that the key is absent. */
export function addGroupKey(set: Set<string>, key: string): Set<string> {
  const next = new Set(set)
  next.add(key)
  return next
}
