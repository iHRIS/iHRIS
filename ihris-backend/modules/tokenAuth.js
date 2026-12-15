/*
 * API tokens (Authorization: Bearer ...) - SECURITY, please read first.
 *
 * Until December 2026 a token carried the whole user: the account record,
 * with its password hash and salt, and every permission. The server believed
 * those permissions until the token expired (or forever, if no duration was
 * set), and anyone with the signing secret could write their own.
 *
 * Now a token carries only:
 *   sub  the user ID
 *   pwd  a fingerprint of the user's current password hash, made with the
 *        secret. A forger needs the secret AND the current hash, and a
 *        password change ends all the user's tokens.
 *   jti  a random ID, exp/iat  always set, at most 24 hours apart
 * Each request loads the user's current account and permissions, through a
 * cache: used as is for a minute, then reloaded in the background, and
 * dropped after 10 minutes without use. Any change to an account, role or
 * task saved through iHRIS clears it at once (fhirAxios change hook).
 *
 * Browser sessions use the same cache: see "sessions" below.
 *
 * Settings: auth:tokens:enabled (default true), auth:tokenDuration (seconds
 * or e.g. "90m"; default 1 hour, at most 24 hours). Token access is off when
 * auth:secret is missing, shorter than 32 characters or a published example.
 */
const crypto = require('crypto')
const jwt = require('jsonwebtoken')
const nconf = require('./config')
const user = require('./user')
const fhirAxios = require('./fhir/fhirAxios')
const logger = require('../winston')

const PASSWORD_EXT = 'http://ihris.org/fhir/StructureDefinition/ihris-password'
const ROLE_OR_TASK = /StructureDefinition\/ihris-(role|task)$/
const ID = /^[A-Za-z0-9.-]{1,64}$/
const FRESH_MS = 60 * 1000
const KEEP_MS = 10 * 60 * 1000
const MAX_USERS = 5000
const DEFAULT_SECONDS = 60 * 60
const MAX_SECONDS = 24 * 60 * 60
// SHA-256 of the secrets published in example and sample configuration files.
// Only the fingerprints are kept here, not the values
const PUBLISHED = new Set([
  '5ea805bfc1145bdcc140a225d598504f7cd6b1a07fae791c0876efb21013a2bc',
  '76712050ca1307a8dfd8f1ab7ce8009ee6416d414546ff5c5ae84b4591df9315',
  'b088ddd8fed01e7da6b6f23d5e36dad6d43781d4579be3a7a6ce21807b4e1488',
  'e96705aa8be57286d65fcd2b64c887d3da0e56e7a746954857ca086ac1a829e5',
])

const secret = () => nconf.get('auth:secret')

/** Why token access cannot be used, or null when it can. */
const unavailable = () => {
  const enabled = nconf.get('auth:tokens:enabled')
  if (enabled === false || String(enabled).toLowerCase() === 'false') return 'turned off (auth:tokens:enabled)'
  const s = secret()
  if (typeof s !== 'string' || s.length < 32) return 'auth:secret is missing or shorter than 32 characters'
  if (PUBLISHED.has(crypto.createHash('sha256').update(s).digest('hex'))) return 'auth:secret is a published example'
  return null
}
let warned = false
const usable = () => {
  const why = unavailable()
  if (why && !warned && !/turned off/.test(why)) {
    logger.error(`API tokens are not available: ${why}. Set a new random auth:secret.`)
    warned = true
  }
  return !why
}

/** auth:tokenDuration in seconds: a number of seconds, or "30s", "90m", "2h", "1d". */
const durationSeconds = () => {
  const value = nconf.get('auth:tokenDuration')
  let seconds = DEFAULT_SECONDS
  const text = String(value === undefined ? '' : value).trim()
  const match = text.match(/^(\d+)\s*(s|m|h|d)?$/i)
  if (match) {
    seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[(match[2] || 's').toLowerCase()])
  }
  return Math.max(60, Math.min(seconds || DEFAULT_SECONDS, MAX_SECONDS))
}

/** A fingerprint of the current password hash; empty when there is none. */
const fingerprint = (resource) => {
  const ext = ((resource && resource.extension) || []).find((e) => e.url === PASSWORD_EXT)
  const parts = (ext && ext.extension) || []
  const hash = (parts.find((p) => p.url === 'password') || {}).valueString
  const salt = (parts.find((p) => p.url === 'salt') || {}).valueString
  if (!hash) return ''
  // Tokens are only issued when auth:secret is usable. Sessions also work
  // without it: there the fingerprint stays on the server and only shows
  // that the password changed
  const key = secret() || nconf.get('session:secret') || 'ihris-session'
  return crypto.createHmac('sha256', String(key)).update(`${hash}:${salt || ''}`).digest('hex').slice(0, 32)
}

/** A new token for a user whose password was just checked. */
const issue = (userObj) => {
  remember(userObj)
  const seconds = durationSeconds()
  const token = jwt.sign(
    { sub: userObj.resource.id, pwd: fingerprint(userObj.resource), jti: crypto.randomBytes(12).toString('hex') },
    secret(),
    { algorithm: 'HS256', expiresIn: seconds }
  )
  return { access_token: token, token_type: 'Bearer', expires_in: seconds }
}

// ------------------------------------------------------------------ cache
const cache = new Map()

const load = async (id) => {
  try {
    const found = await user.find(id)
    cache.set(id, { user: found, loadedAt: Date.now(), usedAt: Date.now() })
    if (cache.size > MAX_USERS) cache.delete(cache.keys().next().value)
    return found
  } catch (err) {
    cache.delete(id)
    const status = err.response && err.response.status
    // Only a missing account ends a session or refuses a token. Any other
    // error (FHIR server down) is passed on, so users are not logged out
    if (status === 404 || status === 410) return null
    logger.error(`Could not load Person/${id}: ${err.message}`)
    throw err
  }
}

/**
 * Login and /auth/token have just read the account: keep that copy, so the
 * next request does not use an older one (changed outside iHRIS) and refuse it.
 */
const remember = (userObj) => {
  if (!userObj || !userObj.resource || !userObj.resource.id || !userObj.permissions) return
  const now = Date.now()
  cache.delete(userObj.resource.id)
  cache.set(userObj.resource.id, { user: copyOf(userObj), loadedAt: now, usedAt: now })
  if (cache.size > MAX_USERS) cache.delete(cache.keys().next().value)
}

/** The user's current account and permissions, through the cache. */
const current = async (id) => {
  const hit = cache.get(id)
  const now = Date.now()
  if (hit && now - hit.usedAt < KEEP_MS) {
    hit.usedAt = now
    if (now - hit.loadedAt >= FRESH_MS && !hit.refreshing) {
      hit.refreshing = true
      load(id).catch(() => cache.delete(id))
    }
    return hit.user
  }
  cache.delete(id)
  return load(id)
}

/** Forget cached users: one, or all of them (a role or task changed). */
const forget = (id) => {
  if (id === undefined) cache.clear()
  else cache.delete(id)
}

// Clear the cache when iHRIS saves or deletes an account, a role or a task
const forgetFor = (resource) => {
  if (!resource || typeof resource !== 'object') return
  if (resource.resourceType === 'Person' && resource.id) forget(resource.id)
  if (resource.resourceType === 'Basic') {
    const profiles = (resource.meta && resource.meta.profile) || []
    if (profiles.some((p) => ROLE_OR_TASK.test(p))) forget()
  }
}
fhirAxios.onChange((change) => {
  if (change.resource && change.resource.resourceType === 'Bundle') {
    for (const entry of change.resource.entry || []) {
      const url = String((entry.request && entry.request.url) || '')
      if (entry.request && entry.request.method === 'DELETE') {
        if (/^Person\//.test(url)) forget(url.split('/')[1])
        if (/^Basic\//.test(url)) forget()
      } else {
        forgetFor({ ...(entry.resource || {}), id: (entry.resource && entry.resource.id) || (/^Person\//.test(url) ? url.split('/')[1] : undefined) })
      }
    }
  } else if (change.deleted) {
    if (change.deleted.type === 'Person') forget(change.deleted.id)
    if (change.deleted.type === 'Basic') forget()
  } else {
    forgetFor(change.resource)
  }
})

/**
 * The user a token belongs to, or null if the token must be refused.
 */
const verify = async (token) => {
  if (!usable() || typeof token !== 'string' || token.length > 4096) return null
  let claims
  try {
    claims = jwt.verify(token, secret(), { algorithms: ['HS256'] })
  } catch (err) {
    return null
  }
  if (!claims || typeof claims.sub !== 'string' || !ID.test(claims.sub) || typeof claims.pwd !== 'string' ||
      typeof claims.exp !== 'number' || typeof claims.iat !== 'number' || claims.exp - claims.iat > MAX_SECONDS) {
    return null
  }
  const found = await current(claims.sub)
  if (!found || !found.resource || found.resource.active === false) return null
  if (!fingerprint(found.resource) || !sameFingerprint(found.resource, claims.pwd)) return null
  return copyOf(found)
}

const sameFingerprint = (resource, given) => {
  const a = Buffer.from(fingerprint(resource))
  const b = Buffer.from(String(given))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// Each request gets its own copy, so that code changing req.user cannot change
// the cached account that other requests use
const copyOf = (found) => user.restoreUser(JSON.parse(JSON.stringify(found)))

// ---------------------------------------------------------------- sessions
/*
 * Browser sessions work like tokens: the session (Redis) keeps only the user
 * ID and the password fingerprint, never the account. Each request loads the
 * current account through the same cache, so a deactivated or deleted
 * account, a changed password or a changed role applies on the next request.
 * Sessions saved in the old format (the whole account) are not accepted: those
 * users log in again once.
 */
const SESSION_VERSION = 2

/** What the session keeps for a user who just logged in. */
const forSession = (userObj) => {
  remember(userObj)
  return { v: SESSION_VERSION, id: userObj.resource.id, pwd: fingerprint(userObj.resource) }
}

/** The current user for a session, or false when the session must end. */
const fromSession = async (saved) => {
  if (!saved || saved.v !== SESSION_VERSION || typeof saved.id !== 'string' || !ID.test(saved.id) ||
      typeof saved.pwd !== 'string') {
    return false
  }
  const found = await current(saved.id)
  if (!found || !found.resource || found.resource.active === false) return false
  // An account without a password (the logged-out user) stays without one
  if (!sameFingerprint(found.resource, saved.pwd)) return false
  return copyOf(found)
}

// The secret parts of the password data. Flags such as passwordChanged stay:
// the sign-in page and site guards use them
const SECRET_PARTS = ['password', 'salt', 'resetPasswordToken', 'resetPasswordExpiry']

/** Removes the secret password data from a user, in place. */
const removePasswordData = (userObj) => {
  for (const ext of (userObj && userObj.resource && userObj.resource.extension) || []) {
    if (ext.url === PASSWORD_EXT && Array.isArray(ext.extension)) {
      ext.extension = ext.extension.filter((part) => !SECRET_PARTS.includes(part.url))
    }
  }
  return userObj
}

/** A copy of the user without the secret password data, e.g. for the browser. */
const withoutPasswordData = (userObj) => userObj && removePasswordData(JSON.parse(JSON.stringify(userObj)))

module.exports = { usable, unavailable, issue, verify, forSession, fromSession, forget, removePasswordData, withoutPasswordData, durationSeconds }
