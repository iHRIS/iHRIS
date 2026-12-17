/*
 * One-time tool: makes every old password hash strong at once, without
 * knowing the passwords.
 *
 * Old hashes (PBKDF2-SHA512, 1,000 rounds) are hashed again with today's
 * rounds and saved as "wrapped" hashes (see ihris-backend/modules/passwordHash.js).
 * Users keep their passwords. At their next login iHRIS replaces the wrapped
 * hash with a normal current one. Hashes that are already current are left
 * alone. Only the "password" part of each account changes.
 *
 * Usage, on the server, talking to the FHIR server directly:
 *   node tools/strengthenPasswordHashes.js --fhir http://localhost:8080/fhir
 *   node tools/strengthenPasswordHashes.js --fhir http://localhost:8080/fhir --apply
 *
 * Without --apply nothing is changed: it only counts. --only Person/a,Person/b
 * limits the changes to those accounts, e.g. to try a few first.
 * If the FHIR server needs a login, set FHIR_USER and FHIR_PASSWORD.
 *
 * Needs the iHRIS code that reads wrapped hashes: install that first, or
 * nobody whose hash was changed can log in.
 *
 * Every open session and API token of a changed account ends (they are tied
 * to the stored hash): those users log in again once. Run it at a quiet time.
 *
 * Older versions of each account in the FHIR server's history still hold the
 * old hash. This tool does not remove them.
 *
 * It prints counts and account IDs only, never a hash.
 */
const passwordHash = require('../ihris-backend/modules/passwordHash')

const args = process.argv.slice(2)
const arg = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }
const BASE = String(arg('--fhir') || '').replace(/\/?$/, '/')
const APPLY = args.includes('--apply')
const ONLY = arg('--only') ? new Set(arg('--only').split(',').map((x) => x.trim()).filter(Boolean)) : null
if (!/^https?:\/\//.test(BASE)) {
  console.error('Give the FHIR server address, e.g. --fhir http://localhost:8080/fhir')
  process.exit(1)
}

const PASSWORD_EXT = 'http://ihris.org/fhir/StructureDefinition/ihris-password'
const headers = { 'Content-Type': 'application/fhir+json', 'Cache-Control': 'no-cache' }
if (process.env.FHIR_USER) {
  headers.Authorization = 'Basic ' + Buffer.from(process.env.FHIR_USER + ':' + (process.env.FHIR_PASSWORD || '')).toString('base64')
}

const call = async (method, path, body, extra = {}) => {
  const response = await fetch(path.startsWith('http') ? path : BASE + path, { method, headers: { ...headers, ...extra }, body: body && JSON.stringify(body) })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch (err) { json = null }
  return { status: response.status, json }
}

const must = async (method, path, body, extra) => {
  const r = await call(method, path, body, extra)
  if (r.status >= 300) {
    const reason = r.json && r.json.issue && r.json.issue[0] && r.json.issue[0].diagnostics
    throw new Error(`${method} ${path.split('?')[0]} gave ${r.status}${reason ? ': ' + reason : ''}`)
  }
  return r.json
}

/** Every account, page by page (same paging rules as removeFormPasswords.js). */
const allPeople = async () => {
  const path = 'Person?_count=200'
  const people = []
  let bundle = await must('GET', path)
  const self = (bundle.link || []).find((l) => l.relation === 'self')
  const selfPath = self ? self.url.split('?')[0] : ''
  const own = selfPath.endsWith('/Person') ? selfPath.slice(0, -'Person'.length) : null
  while (bundle) {
    for (const entry of bundle.entry || []) if (entry.resource) people.push(entry.resource)
    const next = (bundle.link || []).find((l) => l.relation === 'next')
    if (!next) break
    if (own && next.url.startsWith(own)) bundle = await must('GET', BASE + next.url.slice(own.length))
    else if (own && next.url.startsWith(own.replace(/\/$/, '') + '?')) bundle = await must('GET', BASE + next.url.slice(own.length - 1))
    else throw new Error('Unexpected page link from the FHIR server: ' + next.url.split('?')[0])
  }
  return people
}

const partsOf = (person) => {
  const ext = (person.extension || []).find((e) => e.url === PASSWORD_EXT)
  const parts = (ext && ext.extension) || []
  return { hash: parts.find((p) => p.url === 'password'), salt: parts.find((p) => p.url === 'salt') }
}

;(async () => {
  const people = await allPeople()
  const count = { accounts: people.length, old: 0, current: 0, wrapped: 0, none: 0, unreadable: 0, changed: 0, failed: 0, skipped: 0 }
  const failed = []
  for (const person of people) {
    const { hash, salt } = partsOf(person)
    const stored = hash && hash.valueString
    if (!stored || !(salt && salt.valueString)) { count.none++; continue }
    if (!passwordHash.parse(stored)) { count.unreadable++; continue }
    if (!passwordHash.isOld(stored)) {
      if (stored.startsWith('pbkdf2-sha512-wrapped$')) count.wrapped++
      else count.current++
      continue
    }
    count.old++
    const id = 'Person/' + person.id
    if (!APPLY || (ONLY && !ONLY.has(id))) { if (APPLY) count.skipped++; continue }
    try {
      hash.valueString = passwordHash.wrap(stored, salt.valueString)
      // Refused if the account changed since it was read: run the tool again
      const version = person.meta && person.meta.versionId
      await must('PUT', id, person, version ? { 'If-Match': `W/"${version}"` } : {})
      count.changed++
    } catch (err) {
      count.failed++
      failed.push(id + ': ' + err.message.replace(/[0-9a-f]{64,}/g, '…'))
    }
  }
  console.log(APPLY ? 'Changed (--apply)' : 'Dry run: nothing changed')
  console.log(`Accounts: ${count.accounts}`)
  console.log(`  old hashes (1,000 rounds): ${count.old}`)
  console.log(`  already current: ${count.current}, already wrapped: ${count.wrapped}`)
  console.log(`  no password: ${count.none}, unreadable hash: ${count.unreadable}`)
  if (APPLY) console.log(`Strengthened: ${count.changed}, failed: ${count.failed}, left out (--only): ${count.skipped}`)
  for (const line of failed) console.log('  FAILED ' + line)
  process.exit(count.failed ? 2 : 0)
})().catch((err) => {
  console.error('Stopped: ' + err.message)
  process.exit(1)
})
