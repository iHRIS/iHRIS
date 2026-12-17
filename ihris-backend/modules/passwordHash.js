/**
 * Password hashes. One place that makes and checks them.
 *
 * Stored in the "password" part of the ihris-password extension, as text:
 *   <hex>                                       old: PBKDF2-SHA512, 1,000 rounds
 *   pbkdf2-sha512$<rounds>$<hex>                current
 *   pbkdf2-sha512-wrapped$<inner>$<rounds>$<hex> an old hash, hashed again with
 *        <rounds> by tools/strengthenPasswordHashes.js (no password needed)
 * The salt stays in the "salt" part. An old or wrapped hash is replaced with a
 * current one when the user next logs in (see needsUpgrade).
 */
const crypto = require('crypto')
const { promisify } = require('util')
const pbkdf2 = promisify(crypto.pbkdf2)

const ROUNDS = 210000 // OWASP recommendation for PBKDF2-HMAC-SHA512
const OLD_ROUNDS = 1000
const CURRENT = 'pbkdf2-sha512$'
const WRAPPED = 'pbkdf2-sha512-wrapped$'
const HEX = /^[0-9a-f]{128}$/
// A stored round count outside this range is refused, not computed
const roundsOk = (n) => Number.isInteger(n) && n >= OLD_ROUNDS && n <= 5000000

const newSalt = () => crypto.randomBytes(16).toString('hex')

/** What a stored hash means: { steps: [rounds...], hex } or null if unreadable. */
const parse = (stored) => {
  const text = String(stored || '')
  if (HEX.test(text)) return { steps: [OLD_ROUNDS], hex: text }
  let parts
  if (text.startsWith(CURRENT)) {
    parts = text.slice(CURRENT.length).split('$')
    if (parts.length !== 2) return null
    const rounds = Number(parts[0])
    return roundsOk(rounds) && HEX.test(parts[1]) ? { steps: [rounds], hex: parts[1] } : null
  }
  if (text.startsWith(WRAPPED)) {
    parts = text.slice(WRAPPED.length).split('$')
    if (parts.length !== 3) return null
    const inner = Number(parts[0]), rounds = Number(parts[1])
    return roundsOk(inner) && roundsOk(rounds) && HEX.test(parts[2]) ? { steps: [inner, rounds], hex: parts[2] } : null
  }
  return null
}

const same = (a, b) => {
  const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex')
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/** A new hash, blocking (for forms that save one account). Returns { hash, salt }. */
const hash = (password, salt) => {
  salt = salt || newSalt()
  const hex = crypto.pbkdf2Sync(String(password), salt, ROUNDS, 64, 'sha512').toString('hex')
  return { hash: CURRENT + ROUNDS + '$' + hex, salt }
}

/** A new hash without blocking other requests. Resolves { hash, salt }. */
const hashAsync = async (password, salt) => {
  salt = salt || newSalt()
  const hex = (await pbkdf2(String(password), salt, ROUNDS, 64, 'sha512')).toString('hex')
  return { hash: CURRENT + ROUNDS + '$' + hex, salt }
}

/** Checks a password, blocking. For older callers; new code uses verifyAsync. */
const verify = (password, salt, stored) => {
  const p = parse(stored)
  if (!p || !salt) return false
  let value = String(password)
  for (const rounds of p.steps) value = crypto.pbkdf2Sync(value, salt, rounds, 64, 'sha512').toString('hex')
  return same(value, p.hex)
}

/** Checks a password without blocking other requests. Resolves true or false. */
const verifyAsync = async (password, salt, stored) => {
  const p = parse(stored)
  if (!p || !salt) return false
  let value = String(password)
  for (const rounds of p.steps) value = (await pbkdf2(value, salt, rounds, 64, 'sha512')).toString('hex')
  return same(value, p.hex)
}

/** True for an old or wrapped hash, or one with fewer rounds than today. */
const needsUpgrade = (stored) => {
  const p = parse(stored)
  return !!p && (p.steps.length > 1 || p.steps[0] < ROUNDS)
}

/** True for an old (1,000-round, unwrapped) hash: what the one-time tool changes. */
const isOld = (stored) => HEX.test(String(stored || ''))

/** An old hash hashed again with today's rounds, without the password. */
const wrap = (stored, salt) => {
  if (!isOld(stored) || !salt) throw new Error('Only an old hash can be wrapped')
  const hex = crypto.pbkdf2Sync(String(stored), salt, ROUNDS, 64, 'sha512').toString('hex')
  return WRAPPED + OLD_ROUNDS + '$' + ROUNDS + '$' + hex
}

module.exports = { ROUNDS, hash, hashAsync, verify, verifyAsync, needsUpgrade, isOld, wrap, parse }
