// Talk to draw, and measures of a drawn Mentions map that read only what reaches the screen: the boxes of the
// names, the path of each arrow and the box of each number.

import { member } from './harness.mjs'

const LEAD = 'coordinator'
const T = 1_799_990_000

/** `n` names as the pane shows them: the Lead, then the jobs in the order in which they joined. */
export function crew(n, lead = 'Coordinator') {
  const jobs = ['Coder', 'Reviewer', 'Coder', 'Reviewer', 'QA', 'Frontend', 'Researcher', 'Debugger', 'Auditor', 'Designer']
  const seen = new Map()
  const labels = new Map([[LEAD, lead]])
  for (let i = 0; i < n - 1; i += 1) {
    const job = jobs[i % jobs.length]
    seen.set(job, (seen.get(job) ?? 0) + 1)
    labels.set(`w-${i + 1}`, `${job} ${seen.get(job)}`)
  }
  return { slots: [...labels.keys()], labelOf: (name) => labels.get(name) }
}

/**
 * A recorded Swarm of `n` names, with the shape of real ones: Waves of one to four names, each brief in the second in
 * which its name joins, an answer, reviewers who write to the name before them, names that retire, and a last Wave
 * long after the others. The roster is in the order of the store: by second, then by name.
 */
export function recording(n) {
  const members = [member(LEAD, { role: LEAD, created_at: T })]
  const posts = []
  const say = (author, to, at) => posts.push({ seq: posts.length + 1, author, text: `${to ? `@${to} ` : ''}note`, mentions: to ? [to] : [], mention_all: false, created_at: at })
  let at = T
  for (let i = 1, wave = 0; i < n; wave += 1) {
    const names = Array.from({ length: Math.min(1 + ((wave * 3) % 4), n - i) }, (_, k) => `w-${i + k}`)
    // Later names of a Wave are named first, so the order of the posts is not the order of the names.
    for (const name of [...names].reverse()) { members.push(member(name, { created_at: at })); say(LEAD, name, at) }
    names.forEach((name, k) => {
      say(name, k % 2 ? names[k - 1] : LEAD, at + 20 + k)
      if (k % 2) say(names[k - 1], name, at + 20 + k)
      say(name, k % 3 === 2 ? null : LEAD, at + 40)
      if ((i + k) % 5) Object.assign(members.find((m) => m.name === name), { killed_at: at + 60 + 90 * (k % 2), run_state: 'killed', status: 'done' })
    })
    if (wave % 5 === 4) posts.push({ seq: posts.length + 1, author: LEAD, text: '@all sync', mentions: [], mention_all: true, created_at: at + 45 })
    i += names.length
    at += i + 5 >= n ? 40_000 : 100
  }
  members.sort((a, b) => a.created_at - b.created_at || (a.name < b.name ? -1 : 1))
  return { posts, roster: members }
}

const edgesOf = (pairs) => {
  const counts = new Map()
  for (const [from, to] of pairs) if (from !== to) counts.set(`${from}->${to}`, { from, to, count: (counts.get(`${from}->${to}`)?.count ?? 0) + 1 })
  return [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, edge]) => ({ key, ...edge, direct: edge.count, broadcast: 0, dashed: false }))
}

/** Who writes to whom. `sparse` is a brief and an answer now and then, `tickets` hands work from maker to checker and back, `heavy` is every kind of talk at once. */
export const TALK = {
  sparse: (slots) => edgesOf(slots.slice(1).flatMap((name, i) => [
    ...(i % 2 ? [] : [[LEAD, name]]), ...(i % 3 ? [] : [[name, LEAD]]), ...(i % 5 === 1 ? [[name, slots[i]]] : []),
  ])),
  // As in a recorded Swarm: a brief and an answer for everybody, and reviewers who write to the coders.
  usual: (slots) => edgesOf(slots.slice(1).flatMap((name, i) => [
    [LEAD, name], [LEAD, name], [name, LEAD], ...(i % 2 ? [[name, slots[i]], ...(i % 4 === 1 ? [[slots[i], name]] : [])] : []), ...(i > 6 && i % 5 === 4 ? [[name, slots[i - 5]]] : []),
  ])),
  tickets: (slots) => {
    const workers = slots.slice(1)
    const makers = []
    return edgesOf(workers.flatMap((name, i) => {
      const job = i % 10
      const pairs = [...Array(1 + (i * 5) % 4).fill([LEAD, name]), ...Array(1 + (i * 3) % 3).fill([name, LEAD])]
      if ([0, 2, 5, 9].includes(job)) makers.push(name)
      if ([1, 3, 4].includes(job)) pairs.push([name, makers.at(-1)], ...(i % 3 === 1 ? [] : [[makers.at(-1), name]]))
      if (job === 7) pairs.push([name, makers.at(-2)])
      if (job === 8) pairs.push([name, workers[i - 8]])
      return pairs
    }))
  },
  heavy: (slots) => {
    const workers = slots.slice(1)
    const hub = workers[Math.floor(workers.length / 3)]
    return edgesOf([
      ...workers.flatMap((name, i) => [[LEAD, name], [name, LEAD], ...(i % 3 ? [[LEAD, name], [name, LEAD]] : [])]),
      ...workers.flatMap((name, i) => (i % 2 ? [[name, workers[i - 1]], [workers[i - 1], name]] : [])),
      ...workers.flatMap((name, i) => (i ? [[workers[i - 1], name]] : [])),
      ...workers.flatMap((name, i) => (i % 3 === 0 ? [[name, hub], [hub, name]] : [])),
      ...workers.flatMap((name, i) => (i % 4 === 0 ? [[name, workers[(i * 7 + 5) % workers.length]]] : [])),
    ])
  },
}

/** The points of an SVG path made of M, L and Q, closer than 3 px. */
export function pathPoints(d) {
  const points = []
  let at = null
  for (const [, command, rest] of d.matchAll(/([MLQ])([^MLQ]*)/g)) {
    const n = rest.trim().split(/[\s,]+/).map(Number)
    if (n.some((value) => !Number.isFinite(value))) throw new Error(`not a number in ${d}`)
    if (command === 'M') points.push((at = n))
    else {
      const [control, end] = command === 'L' ? [[(at[0] + n[0]) / 2, (at[1] + n[1]) / 2], n] : [n.slice(0, 2), n.slice(2)]
      const steps = Math.max(1, Math.ceil(Math.hypot(end[0] - at[0], end[1] - at[1]) / 3))
      for (let i = 1; i <= steps; i += 1) {
        const u = i / steps
        points.push([0, 1].map((axis) => (1 - u) ** 2 * at[axis] + 2 * u * (1 - u) * control[axis] + u * u * end[axis]))
      }
      at = end
    }
  }
  return points
}

/** The point at a share of a path, by length. */
export function alongPath(d) {
  const points = pathPoints(d)
  const along = [0]
  for (let i = 1; i < points.length; i += 1) along.push(along[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]))
  return (share) => {
    const at = share * along.at(-1)
    const i = Math.max(1, along.findIndex((length) => length >= at - 1e-9))
    const part = (at - along[i - 1]) / (along[i] - along[i - 1] || 1)
    return [0, 1].map((axis) => points[i - 1][axis] + (points[i][axis] - points[i - 1][axis]) * part)
  }
}

const boxOf = (node) => ({ x1: node.x, y1: node.y, x2: node.x + node.w, y2: node.y + node.h })
const grown = (box, by) => ({ x1: box.x1 - by, y1: box.y1 - by, x2: box.x2 + by, y2: box.y2 + by })
const meet = (a, b) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2
const inside = ([x, y], box) => x > box.x1 && x < box.x2 && y > box.y1 && y < box.y2
const boundsOf = (points) => ({ x1: Math.min(...points.map((p) => p[0])), y1: Math.min(...points.map((p) => p[1])), x2: Math.max(...points.map((p) => p[0])), y2: Math.max(...points.map((p) => p[1])) })

/** The arrowhead at the end of `points`: its three corners, 8 px long as the marker of the pane draws it, and their box. */
function headOf(points) {
  const [end, before] = [points.at(-1), points.at(-2)]
  const length = Math.hypot(end[0] - before[0], end[1] - before[1])
  const [ux, uy] = [(end[0] - before[0]) / length, (end[1] - before[1]) / length]
  const corners = [[-6.7, -3.1], [0.9, 0], [-6.7, 3.1]].map(([a, b]) => [end[0] + ux * a - uy * b, end[1] + uy * a + ux * b])
  return { corners, ...boundsOf(corners) }
}

/** How far `[x, y]` is outside the pill of `node`. Negative inside. */
export function offPill([x, y], node) {
  const r = node.h / 2
  const nearest = Math.max(node.x + r, Math.min(node.x + node.w - r, x))
  return Math.hypot(x - nearest, y - (node.y + r)) - r
}

/** Everything that a map does wrong, as lists of words. `lines` carry `{ key, d }`, `counts` `{ key, box }`. */
export function faults({ layout, lines, counts, badges = [] }, edges) {
  const found = { missing: [], behindNames: [], ends: [], outside: [], headOnName: [], headOnHead: [], numberOnName: [], numberOnHead: [], numberOnNumber: [], onBadge: [], numberOnLine: [], sameWay: [], unnumbered: [] }
  const nodes = new Map(layout.nodes.map((node) => [node.name, { node, box: boxOf(node) }]))
  const edgeOf = new Map(edges.map((edge) => [edge.key, edge]))
  const drawn = lines.map((line) => ({ ...line, edge: edgeOf.get(line.key), points: pathPoints(line.d) })).map((line) => ({ ...line, head: headOf(line.points), bounds: boundsOf(line.points) }))
  const has = new Set(drawn.map((line) => line.key))
  for (const edge of edges) if (!has.has(edge.key)) found.missing.push(edge.key)
  const ways = new Map()
  // The names that a point at this height can touch.
  const bands = new Map()
  for (const [name, { node, box }] of nodes) for (let band = Math.floor((box.y1 - 2) / 16); band <= Math.floor((box.y2 + 2) / 16); band += 1) {
    if (!bands.has(band)) bands.set(band, [])
    bands.get(band).push({ name, node, near: grown(box, 2) })
  }
  const touched = (points, own) => {
    const names = new Set()
    for (const point of points) for (const { name, node, near } of bands.get(Math.floor(point[1] / 16)) ?? []) if (inside(point, near) && (!own(name) || offPill(point, node) < 0)) names.add(name)
    return [...names]
  }
  for (const { key, edge, points, head, bounds } of drawn) {
    for (const name of touched(points, (item) => item === edge.from || item === edge.to)) found.behindNames.push(`${key} behind ${name}`)
    for (const name of touched(head.corners, () => true)) found.headOnName.push(`${key} on ${name}`)
    const [from, to] = [offPill(points[0], nodes.get(edge.from).node), offPill(points.at(-1), nodes.get(edge.to).node)]
    if (from < 0 || from > 6 || to < 0 || to > 6) found.ends.push(`${key} ${from.toFixed(1)} ${to.toFixed(1)}`)
    if (bounds.x1 < 3.5 || bounds.y1 < 3.5 || bounds.x2 > layout.width - 3.5 || bounds.y2 > layout.height - 3.5) found.outside.push(key)
    for (const badge of badges) if (points.some((point) => inside(point, badge)) || meet(head, badge)) found.onBadge.push(key)
    // Two arrows may share a way only when they leave the same name or reach the same name.
    for (let i = 1; i < points.length; i += 1) {
      const [a, b] = [points[i - 1], points[i]]
      const flat = Math.abs(a[1] - b[1]) < 0.01
      if (!flat && Math.abs(a[0] - b[0]) > 0.01) continue
      const [line, low, high] = flat ? [`h${a[1].toFixed(0)}`, a[0], b[0]] : [`v${a[0].toFixed(0)}`, a[1], b[1]]
      if (!ways.has(line)) ways.set(line, [])
      ways.get(line).push({ edge, at: flat ? a[1] : a[0], low: Math.min(low, high), high: Math.max(low, high) })
    }
  }
  const mixed = new Set()
  for (const pieces of ways.values()) {
    pieces.sort((a, b) => a.low - b.low)
    for (let i = 0; i < pieces.length; i += 1) for (let j = i + 1; j < pieces.length && pieces[j].low < pieces[i].high - 0.5; j += 1) {
      const [a, b] = [pieces[i], pieces[j]]
      if (a.edge.from === b.edge.from || a.edge.to === b.edge.to) continue
      if (Math.abs(a.at - b.at) < 1) mixed.add([a.edge.key, b.edge.key].sort().join(' and '))
    }
  }
  found.sameWay.push(...mixed)
  for (let i = 0; i < drawn.length; i += 1) for (let j = i + 1; j < drawn.length; j += 1) {
    const [a, b] = [drawn[i], drawn[j]]
    // Arrows that are joined into one arrive at one point.
    if (a.head.x2 < b.head.x1 || b.head.x2 < a.head.x1 || a.head.y2 < b.head.y1 || b.head.y2 < a.head.y1) continue
    if (a.edge.to === b.edge.to && Math.hypot(a.points.at(-1)[0] - b.points.at(-1)[0], a.points.at(-1)[1] - b.points.at(-1)[1]) < 0.2) continue
    if (meet(grown(a.head, -0.2), b.head)) found.headOnHead.push(`${a.key} and ${b.key}`)
  }
  counts.forEach(({ key, box, arrows = 1, to }, i) => {
    // A number on the line of another arrow does not say which of them it counts. The sum at a shared head is of all its arrows.
    const other = drawn.find((line) => line.key !== key && !(arrows > 1 && line.edge.to === to) && meet(box, line.bounds) && line.points.some((point) => inside(point, grown(box, -0.05))))
    if (other) found.numberOnLine.push(`${key} on ${other.key}`)
    for (const [name, node] of nodes) if (meet(box, node.box)) found.numberOnName.push(`${key} on ${name}`)
    for (const line of drawn) if (meet(box, line.head)) found.numberOnHead.push(`${key} on the head of ${line.key}`)
    for (const other of counts.slice(i + 1)) if (meet(box, other.box)) found.numberOnNumber.push(`${key} and ${other.key}`)
    for (const badge of badges) if (meet(box, badge)) found.onBadge.push(key)
    if (box.x1 < 0 || box.y1 < 0 || box.x2 > layout.width || box.y2 > layout.height) found.outside.push(`number of ${key}`)
  })
  const numbered = new Set(counts.map((count) => count.key))
  for (const edge of edges) if (!numbered.has(edge.key)) found.unnumbered.push(edge.key)
  return found
}

/** The groups of arrows that reach one name at one point: `[{ to, arrows }]`. */
export function joinedHeads(lines, edges) {
  const edgeOf = new Map(edges.map((edge) => [edge.key, edge]))
  const groups = new Map()
  for (const line of lines) {
    const end = pathPoints(line.d).at(-1).map((value) => value.toFixed(0)).join(' ')
    const key = `${edgeOf.get(line.key).to}|${end}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(line.key)
  }
  return [...groups].filter(([, arrows]) => arrows.length > 1).map(([key, arrows]) => ({ to: key.split('|')[0], arrows }))
}
