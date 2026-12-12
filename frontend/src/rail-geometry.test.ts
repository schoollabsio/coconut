import { describe, expect, it } from 'vitest'
import { buildRailPaths, type RailRow } from './rail-geometry'

const pos = (x: number, top: number, bottom: number) => ({ x, top, bottom })

describe('buildRailPaths', () => {
  it('draws a straight rail through collapsed groups', () => {
    const rows: RailRow[] = [
      { kind: 'text', key: 'a' },
      { kind: 'group', key: 'g', expanded: false },
      { kind: 'tool', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      a: pos(10, 0, 10),
      g: pos(10, 20, 30),
      b: pos(10, 40, 50),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 10 10 L 10 20' },
      { kind: 'line', d: 'M 10 30 L 10 40' },
    ])
  })

  it('routes an expanded group through the child lane and back to the main lane', () => {
    const rows: RailRow[] = [
      { kind: 'text', key: 'a' },
      { kind: 'group', key: 'g', expanded: true },
      { kind: 'group-tool', key: 'c1', parentKey: 'g' },
      { kind: 'group-tool', key: 'c2', parentKey: 'g' },
      { kind: 'tool', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      a: pos(10, 0, 10),
      g: pos(10, 20, 30),
      c1: pos(42, 40, 50),
      c2: pos(42, 60, 70),
      b: pos(10, 90, 100),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 10 10 L 10 20' },
      { kind: 'line', d: 'M 42 50 L 42 60' },
      { kind: 'curve', d: 'M 10 30 L 10 31 Q 10 35 14 35 H 38 Q 42 35 42 39 L 42 40' },
      { kind: 'curve', d: 'M 42 70 L 42 71 Q 42 80 33 80 H 19 Q 10 80 10 89 L 10 90' },
    ])
  })

  it('breaks the rail across user rows', () => {
    const rows: RailRow[] = [
      { kind: 'text', key: 'a' },
      { kind: 'group', key: 'g', expanded: true },
      { kind: 'group-tool', key: 'c1', parentKey: 'g' },
      { kind: 'user', key: 'u' },
      { kind: 'tool', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      a: pos(10, 0, 10),
      g: pos(10, 20, 30),
      c1: pos(42, 40, 50),
      b: pos(10, 80, 90),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 10 10 L 10 20' },
      { kind: 'curve', d: 'M 10 30 L 10 31 Q 10 35 14 35 H 38 Q 42 35 42 39 L 42 40' },
    ])
  })

  it('leaves a child off the rail when its group is collapsed', () => {
    // The child lane only exists while its own group is the open branch: a
    // child of a collapsed group must not borrow the previous group's lane.
    const rows: RailRow[] = [
      { kind: 'group', key: 'g1', expanded: true },
      { kind: 'group-tool', key: 'c1', parentKey: 'g1' },
      { kind: 'group', key: 'g2', expanded: false },
      { kind: 'group-tool', key: 'c2', parentKey: 'g2' },
    ]
    const paths = buildRailPaths(rows, {
      g1: pos(10, 20, 30),
      c1: pos(42, 40, 50),
      g2: pos(10, 60, 70),
      c2: pos(42, 80, 90),
    })

    expect(paths).toEqual([
      { kind: 'curve', d: 'M 10 30 L 10 31 Q 10 35 14 35 H 38 Q 42 35 42 39 L 42 40' },
      { kind: 'curve', d: 'M 42 50 L 42 51 Q 42 55 38 55 H 14 Q 10 55 10 59 L 10 60' },
    ])
  })

  it('skips an unmeasured row without letting it become the rail anchor', () => {
    // 'b' is off-screen and draws nothing, but the spine still runs from 'a' to
    // 'c': the skipped row never becomes the bullet the next one starts from.
    const rows: RailRow[] = [
      { kind: 'text', key: 'a' },
      { kind: 'tool', key: 'b' },
      { kind: 'tool', key: 'c' },
    ]
    const paths = buildRailPaths(rows, {
      a: pos(10, 0, 10),
      c: pos(10, 40, 50),
    })

    expect(paths).toEqual([{ kind: 'line', d: 'M 10 10 L 10 40' }])
  })

  it('routes a thinking group through the child lane like a tool group', () => {
    const rows: RailRow[] = [
      { kind: 'text', key: 'a' },
      { kind: 'thinking-group', key: 'g', expanded: true },
      { kind: 'thinking-para', key: 'c1', parentKey: 'g' },
      { kind: 'thinking-para', key: 'c2', parentKey: 'g' },
      { kind: 'text', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      a: pos(10, 0, 10),
      g: pos(10, 20, 30),
      c1: pos(30, 40, 50),
      c2: pos(30, 60, 70),
      b: pos(10, 90, 100),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 10 10 L 10 20' },
      { kind: 'line', d: 'M 30 50 L 30 60' },
      { kind: 'curve', d: 'M 10 30 L 10 31 Q 10 35 14 35 H 26 Q 30 35 30 39 L 30 40' },
      { kind: 'curve', d: 'M 30 70 L 30 71 Q 30 80 21 80 H 19 Q 10 80 10 89 L 10 90' },
    ])
  })

  it('compresses the corner radius at tight spacing', () => {
    // The corners share the vertical gap with the legs: at 15px gap the radius
    // caps to 6.5 so the two turns stay tight while the sideways leg stays wide.
    const rows: RailRow[] = [
      { kind: 'group', key: 'g', expanded: true },
      { kind: 'group-tool', key: 'c1', parentKey: 'g' },
    ]
    const paths = buildRailPaths(rows, {
      g: pos(10, 0, 10),
      c1: pos(30, 25, 35),
    })

    expect(paths).toEqual([
      { kind: 'curve', d: 'M 10 10 L 10 11 Q 10 17.5 16.5 17.5 H 23.5 Q 30 17.5 30 24 L 30 25' },
    ])
  })
})


describe('buildRailPaths thinking safety nets', () => {
  it('branches paragraphs out from the last main-line anchor when the header never measured', () => {
    // The header row has no measurement, so it is skipped in the walk: without
    // the safety net the paragraphs render with no rail connection at all.
    const rows: RailRow[] = [
      { kind: 'text', key: 'a' },
      { kind: 'thinking-group', key: 'g', expanded: true },
      { kind: 'thinking-para', key: 'p0', parentKey: 'g' },
      { kind: 'thinking-para', key: 'p1', parentKey: 'g' },
      { kind: 'tool', key: 't' },
    ]
    const paths = buildRailPaths(rows, {
      a: pos(10, 0, 10),
      p0: pos(30, 20, 30),
      p1: pos(30, 40, 50),
      t: pos(10, 60, 70),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 30 30 L 30 40' },
      { kind: 'curve', d: 'M 10 10 L 10 11 Q 10 15 14 15 H 26 Q 30 15 30 19 L 30 20' },
      { kind: 'curve', d: 'M 30 50 L 30 51 Q 30 55 26 55 H 14 Q 10 55 10 59 L 10 60' },
    ])
  })

  it('connects a measured paragraph to the measured header when its previous sibling child is unmeasured', () => {
    const rows: RailRow[] = [
      { kind: 'text', key: 'a' },
      { kind: 'thinking-group', key: 'g', expanded: true },
      { kind: 'thinking-para', key: 'p0', parentKey: 'g' },
      { kind: 'thinking-para', key: 'p1', parentKey: 'g' },
      { kind: 'thinking-para', key: 'p2', parentKey: 'g' },
      { kind: 'text', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      a: pos(10, 0, 10),
      g: pos(10, 20, 30),
      p0: pos(30, 40, 50),
      // p1 is unmeasured and therefore skipped
      p2: pos(30, 60, 70),
      b: pos(10, 90, 100),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 10 10 L 10 20' },
      { kind: 'line', d: 'M 30 50 L 30 60' },
      { kind: 'curve', d: 'M 10 30 L 10 31 Q 10 35 14 35 H 26 Q 30 35 30 39 L 30 40' },
      { kind: 'curve', d: 'M 30 70 L 30 71 Q 30 80 21 80 H 19 Q 10 80 10 89 L 10 90' },
    ])
  })

  it('elbows out from the measured header when the first paragraph is unmeasured', () => {
    const rows: RailRow[] = [
      { kind: 'thinking-group', key: 'g', expanded: true },
      { kind: 'thinking-para', key: 'p0', parentKey: 'g' },
      { kind: 'thinking-para', key: 'p1', parentKey: 'g' },
      { kind: 'text', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      g: pos(10, 20, 30),
      // p0 unmeasured
      p1: pos(30, 50, 60),
      b: pos(10, 80, 90),
    })

    expect(paths).toEqual([
      { kind: 'curve', d: 'M 10 30 L 10 31 Q 10 40 19 40 H 21 Q 30 40 30 49 L 30 50' },
      { kind: 'curve', d: 'M 30 60 L 30 61 Q 30 70 21 70 H 19 Q 10 70 10 79 L 10 80' },
    ])
  })

  it('does not change how a collapsed thinking group renders', () => {
    const rows: RailRow[] = [
      { kind: 'text', key: 'a' },
      { kind: 'thinking-group', key: 'g', expanded: false },
      { kind: 'text', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      a: pos(10, 0, 10),
      g: pos(10, 20, 30),
      b: pos(10, 40, 50),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 10 10 L 10 20' },
      { kind: 'line', d: 'M 10 30 L 10 40' },
    ])
  })
})
