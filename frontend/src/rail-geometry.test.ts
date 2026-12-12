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

  it('keeps a thinking group connected when it follows an expanded tool group', () => {
    // The thinking group lands right after the tool group's open branch: its
    // own branch must still open so its paragraphs get the child lane.
    const rows: RailRow[] = [
      { kind: 'group', key: 'g', expanded: true },
      { kind: 'group-tool', key: 'c1', parentKey: 'g' },
      { kind: 'group-tool', key: 'c2', parentKey: 'g' },
      { kind: 'thinking-group', key: 't', expanded: true },
      { kind: 'thinking-para', key: 'p1', parentKey: 't' },
      { kind: 'thinking-para', key: 'p2', parentKey: 't' },
      { kind: 'text', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      g: pos(10, 0, 10),
      c1: pos(30, 20, 30),
      c2: pos(30, 40, 50),
      t: pos(10, 60, 70),
      p1: pos(30, 80, 90),
      p2: pos(30, 100, 110),
      b: pos(10, 130, 140),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 30 30 L 30 40' },
      { kind: 'line', d: 'M 30 90 L 30 100' },
      { kind: 'curve', d: 'M 10 10 L 10 11 Q 10 15 14 15 H 26 Q 30 15 30 19 L 30 20' },
      { kind: 'curve', d: 'M 30 50 L 30 51 Q 30 55 26 55 H 14 Q 10 55 10 59 L 10 60' },
      { kind: 'curve', d: 'M 10 70 L 10 71 Q 10 75 14 75 H 26 Q 30 75 30 79 L 30 80' },
      { kind: 'curve', d: 'M 30 110 L 30 111 Q 30 120 21 120 H 19 Q 10 120 10 129 L 10 130' },
    ])
  })

  it('keeps a thinking group connected when it follows another expanded thinking group', () => {
    const rows: RailRow[] = [
      { kind: 'thinking-group', key: 't1', expanded: true },
      { kind: 'thinking-para', key: 'p1', parentKey: 't1' },
      { kind: 'thinking-group', key: 't2', expanded: true },
      { kind: 'thinking-para', key: 'p2', parentKey: 't2' },
      { kind: 'text', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      t1: pos(10, 0, 10),
      p1: pos(30, 20, 30),
      t2: pos(10, 40, 50),
      p2: pos(30, 60, 70),
      b: pos(10, 90, 100),
    })

    expect(paths).toEqual([
      { kind: 'curve', d: 'M 10 10 L 10 11 Q 10 15 14 15 H 26 Q 30 15 30 19 L 30 20' },
      { kind: 'curve', d: 'M 30 30 L 30 31 Q 30 35 26 35 H 14 Q 10 35 10 39 L 10 40' },
      { kind: 'curve', d: 'M 10 50 L 10 51 Q 10 55 14 55 H 26 Q 30 55 30 59 L 30 60' },
      { kind: 'curve', d: 'M 30 70 L 30 71 Q 30 80 21 80 H 19 Q 10 80 10 89 L 10 90' },
    ])
  })

  it('rails the paragraphs of an unmeasured thinking group and rejoins the spine', () => {
    // The header never measured: its children must still chain in the child
    // lane and elbow back to the main line, not vanish from the rail.
    const rows: RailRow[] = [
      { kind: 'thinking-group', key: 't', expanded: true },
      { kind: 'thinking-para', key: 'p1', parentKey: 't' },
      { kind: 'thinking-para', key: 'p2', parentKey: 't' },
      { kind: 'text', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      p1: pos(30, 20, 30),
      p2: pos(30, 40, 50),
      b: pos(10, 70, 80),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 30 30 L 30 40' },
      { kind: 'curve', d: 'M 30 50 L 30 51 Q 30 60 21 60 H 19 Q 10 60 10 69 L 10 70' },
    ])
  })

  it('still connects a thinking group when the previous branch’s last child is unmeasured', () => {
    // c1 is off-screen, so the elbow into the thinking group cannot start from
    // it — the spine resumes with a straight line rather than leaving the
    // thinking group dangling.
    const rows: RailRow[] = [
      { kind: 'group', key: 'g', expanded: true },
      { kind: 'group-tool', key: 'c1', parentKey: 'g' },
      { kind: 'thinking-group', key: 't', expanded: true },
      { kind: 'thinking-para', key: 'p1', parentKey: 't' },
    ]
    const paths = buildRailPaths(rows, {
      g: pos(10, 0, 10),
      t: pos(10, 40, 50),
      p1: pos(30, 60, 70),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 10 10 L 10 40' },
      { kind: 'curve', d: 'M 10 50 L 10 51 Q 10 55 14 55 H 26 Q 30 55 30 59 L 30 60' },
    ])
  })

  it('leaves non-thinking rows unchanged when an expanded group follows an open branch', () => {
    // Documenting the boundary of the #62 fix: a tool group landing right after
    // an open branch behaves exactly as before (no branch of its own opens).
    const rows: RailRow[] = [
      { kind: 'group', key: 'g1', expanded: true },
      { kind: 'group-tool', key: 'c1', parentKey: 'g1' },
      { kind: 'group', key: 'g2', expanded: true },
      { kind: 'group-tool', key: 'c2', parentKey: 'g2' },
      { kind: 'text', key: 'b' },
    ]
    const paths = buildRailPaths(rows, {
      g1: pos(10, 0, 10),
      c1: pos(30, 20, 30),
      g2: pos(10, 40, 50),
      c2: pos(30, 60, 70),
      b: pos(10, 90, 100),
    })

    expect(paths).toEqual([
      { kind: 'line', d: 'M 10 50 L 10 90' },
      { kind: 'curve', d: 'M 10 10 L 10 11 Q 10 15 14 15 H 26 Q 30 15 30 19 L 30 20' },
      { kind: 'curve', d: 'M 30 30 L 30 31 Q 30 35 26 35 H 14 Q 10 35 10 39 L 10 40' },
    ])
  })
})
