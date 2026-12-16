// Refuse DOM nodes, documents, and jsdom windows in node:assert and node:test assertions
// before Node formats them (which walks the document/window and OOMs under memory caps).
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { assert as nodeTestAssert } from 'node:test'

const GUARDED = Symbol.for('swarm-board.dom-assert-guard')
const SKIP = new Set(['ok', 'strict', 'AssertionError', 'Assert', 'CallTracker'])
const MAX_DEPTH = 4
const require = createRequire(import.meta.url)

function isPlainObject(value) {
  try {
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  } catch {
    return false
  }
}

function isDomNode(value) {
  if (typeof value !== 'object' || value === null || isPlainObject(value)) return false
  return (
    typeof value.nodeType === 'number' &&
    typeof value.nodeName === 'string' &&
    typeof value.cloneNode === 'function'
  )
}

function domKind(value) {
  if (typeof value !== 'object' || value === null) return null
  try {
    if (isPlainObject(value)) return null
    if (isDomNode(value)) return value.nodeType === 9 ? 'DOM document' : 'DOM node'
    if (
      value.window === value &&
      (isDomNode(value.document) || Object.prototype.toString.call(value) === '[object Window]')
    ) {
      return 'jsdom window'
    }
  } catch {
    return null
  }
  return null
}

function findDom(value, depth = 0, seen = null) {
  if (typeof value !== 'object' || value === null) return null
  const kind = domKind(value)
  if (kind) return kind
  if (depth >= MAX_DEPTH) return null
  let isArray = false
  try {
    isArray = Array.isArray(value)
  } catch {
    return null
  }
  if (!isArray && !isPlainObject(value)) return null
  const visited = seen ?? new Map()
  const prevDepth = visited.get(value)
  if (prevDepth !== undefined && prevDepth <= depth) return null
  visited.set(value, depth)
  if (isArray) {
    for (let i = 0; i < value.length; i += 1) {
      let item
      try {
        item = value[i]
      } catch {
        continue
      }
      const hit = findDom(item, depth + 1, visited)
      if (hit) return hit
    }
    return null
  }
  let keys
  try {
    keys = Object.keys(value)
  } catch {
    return null
  }
  for (const key of keys) {
    let child
    try {
      child = value[key]
    } catch {
      continue
    }
    const hit = findDom(child, depth + 1, visited)
    if (hit) return hit
  }
  return null
}

function refuseDom(name, args, caller, target) {
  for (let i = 0; i < args.length; i += 1) {
    const kind = findDom(args[i])
    if (!kind) continue
    const prefix = target?.constructor?.name === 'TestContext' ? 't.assert' : 'assert'
    const err = new TypeError(
      `${prefix}.${name}: refused ${kind} in operand ${i + 1} (compare a scalar or boolean instead)`,
    )
    Error.captureStackTrace?.(err, caller)
    throw err
  }
}

function wrapAssert(name, original) {
  const isAsync = original.constructor?.name === 'AsyncFunction'
  const wrapper = isAsync
    ? {
        async [name](...args) {
          refuseDom(name, args, wrapper, this)
          return Reflect.apply(original, this, args)
        },
      }[name]
    : {
        [name](...args) {
          refuseDom(name, args, wrapper, this)
          return Reflect.apply(original, this, args)
        },
      }[name]
  wrapper[GUARDED] = true
  return wrapper
}

function wrapModule(mod) {
  for (const name of Object.keys(mod)) {
    if (SKIP.has(name) || /^[A-Z]/.test(name)) continue
    const original = mod[name]
    if (typeof original !== 'function' || original[GUARDED]) continue
    mod[name] = wrapAssert(name, original)
  }
}

export function installDomAssertGuard() {
  const looseMod = require('node:assert')
  const strictMod = require('node:assert/strict')
  wrapModule(looseMod)
  wrapModule(strictMod)
  syncBuiltinESMExports()
  if (typeof nodeTestAssert?.register === 'function') {
    for (const name of Object.keys(looseMod)) {
      const fn = looseMod[name]
      if (typeof fn === 'function' && fn[GUARDED]) nodeTestAssert.register(name, fn)
    }
  }
}

installDomAssertGuard()
