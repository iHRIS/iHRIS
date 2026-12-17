/*
 * Counts recent requests in memory and says when there were too many.
 *
 * Used by the addresses that anyone can call without login (password reset,
 * sign-up, setting a password with an e-mailed link). The counters are lost
 * when iHRIS restarts, and each iHRIS process has its own; that is enough for
 * these addresses. nginx can add a limit per address in front of it, but only
 * iHRIS can see the e-mail inside a request.
 *
 * Limits are settings, e.g. in the site configuration:
 *   auth:limits:reset:perAddress = 5, auth:limits:reset:minutes = 15
 */
const nconf = require('./config')

const MAX_KEYS = 20000
const limiters = []

/**
 * A limiter named "name". defaults: { perAddress, perEmail, minutes, emailMinutes }.
 * Returns { tooMany(kind, key) }: true when the request must be refused, and
 * otherwise counts it.
 */
const create = (name, defaults) => {
  const hits = new Map()
  const setting = (key) => {
    const value = Number(nconf.get(`auth:limits:${name}:${key}`))
    return Number.isFinite(value) && value > 0 ? value : defaults[key]
  }
  const limiter = {
    hits,
    tooMany: (kind, key) => {
      const max = setting(kind === 'email' ? 'perEmail' : 'perAddress')
      const minutes = setting(kind === 'email' ? 'emailMinutes' : 'minutes')
      if (!max || !minutes || !key) return false
      const id = kind + ':' + String(key).toLowerCase()
      const now = Date.now()
      const since = now - minutes * 60 * 1000
      const times = (hits.get(id) || []).filter((t) => t > since)
      if (times.length >= max) {
        hits.set(id, times)
        return true
      }
      if (!hits.has(id) && hits.size >= MAX_KEYS) {
        // Full: forget the oldest keys rather than grow without end
        for (const old of hits.keys()) {
          hits.delete(old)
          if (hits.size < MAX_KEYS * 0.9) break
        }
      }
      times.push(now)
      hits.set(id, times)
      return false
    },
    clean: () => {
      const longest = Math.max(setting('minutes') || 0, setting('emailMinutes') || 0) * 60 * 1000
      const since = Date.now() - longest
      for (const [id, times] of hits) {
        if (!times.some((t) => t > since)) hits.delete(id)
      }
    },
  }
  limiters.push(limiter)
  return limiter
}

/**
 * Counts failures only, e.g. wrong passwords for one account, whatever address
 * they come from. After "perEmail" failures within "emailMinutes", the key is
 * locked for "lockMinutes"; then counting starts again. Settings
 * auth:limits:<name>:perEmail, :emailMinutes and :lockMinutes.
 *
 * Returns { locked(key), minutesLeft(key), fail(key), clear(key) }.
 * fail() returns true when that failure started a lock.
 */
const failures = (name, defaults) => {
  const keys = new Map()
  const setting = (key) => {
    const value = Number(nconf.get(`auth:limits:${name}:${key}`))
    return Number.isFinite(value) && value > 0 ? value : defaults[key]
  }
  const id = (key) => String(key || '').trim().toLowerCase()
  const until = (key) => (keys.get(id(key)) || {}).until || 0
  const limiter = {
    keys,
    locked: (key) => until(key) > Date.now(),
    minutesLeft: (key) => Math.max(1, Math.ceil((until(key) - Date.now()) / 60000)),
    fail: (key) => {
      const max = setting('perEmail')
      const minutes = setting('emailMinutes')
      const k = id(key)
      if (!max || !minutes || !k) return false
      const now = Date.now()
      const entry = keys.get(k) || { times: [], until: 0 }
      if (entry.until > now) return false
      entry.times = entry.times.filter((t) => t > now - minutes * 60 * 1000)
      entry.times.push(now)
      let started = false
      if (entry.times.length >= max) {
        entry.until = now + (setting('lockMinutes') || minutes) * 60 * 1000
        entry.times = []
        started = true
      }
      if (!keys.has(k) && keys.size >= MAX_KEYS) {
        // Full: forget the oldest keys that are not locked, so that filling
        // the list cannot unlock an account
        for (const [old, value] of keys) {
          if (value.until > now) continue
          keys.delete(old)
          if (keys.size < MAX_KEYS * 0.9) break
        }
      }
      keys.set(k, entry)
      return started
    },
    clear: (key) => { keys.delete(id(key)) },
    clean: () => {
      const now = Date.now()
      const since = now - setting('emailMinutes') * 60 * 1000
      for (const [k, entry] of keys) {
        if (entry.until <= now && !entry.times.some((t) => t > since)) keys.delete(k)
      }
    },
  }
  limiters.push(limiter)
  return limiter
}

setInterval(() => limiters.forEach((l) => l.clean()), 5 * 60 * 1000).unref()

module.exports = { create, failures }
