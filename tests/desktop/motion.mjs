// What the Graph animates, for the tests of its lines.
const PARTS = { 'data-beam-dot': 'dot', 'data-replay-dot': 'dot', 'data-beam-pulse': 'pulse', 'data-mentions-pulse': 'pulse', 'data-mentions-join': 'join', 'data-colony-join': 'join', 'data-beam': 'fade', 'data-colony-line-count': 'fade' }

/** Records each animation that a part of a line starts: `{ part, key, frames, options, cancelled }`. Anything else that
 *  moves, such as the live dot of the header, is left out. */
export function captureMotion(cleanups) {
  const proto = window.Element.prototype
  const orig = proto.animate
  const calls = []
  proto.animate = function animate(frames, options) {
    const call = { frames, options, cancelled: false }
    const attribute = Object.keys(PARTS).find((name) => this.hasAttribute?.(name))
    if (attribute) calls.push(Object.assign(call, { part: PARTS[attribute], key: this.getAttribute(attribute) }))
    return { cancel: () => { call.cancelled = true }, finish: () => {}, onfinish: null }
  }
  cleanups.push(() => {
    if (orig === undefined) delete proto.animate
    else proto.animate = orig
  })
  return {
    calls,
    /** The animations started since the last call, as `part key`, sorted. */
    take: () => calls.splice(0).map(({ part, key }) => `${part} ${key}`).sort(),
  }
}
