/*
 * Removes old password hashes from the history of user accounts (Person).
 *
 * Every save of an account leaves the previous version in the FHIR server's
 * history, with the password hash it had then. After stronger hashes
 * (ihris-backend/modules/passwordHash.js, tools/strengthenPasswordHashes.js)
 * the current versions are strong, but older versions still hold the old
 * 1,000-round hashes of the same passwords. iHRIS never sends them, but anyone
 * with the database or a backup can read them.
 *
 * This tool finds accounts with an old hash in an older version and
 * permanently removes their older versions ($expunge). The current version is
 * never changed. Deleted accounts with an old hash are removed completely.
 *
 * Usage, on the server, talking to the FHIR server directly:
 *   node tools/expungeAccountHistory.js --fhir http://localhost:8080/fhir
 *   node tools/expungeAccountHistory.js --fhir http://localhost:8080/fhir --apply --save /root/account-history
 *   node tools/expungeAccountHistory.js --fhir http://localhost:8080/fhir --apply --no-save
 *
 * Without --apply nothing is changed: it only counts. --only Person/a,Person/b
 * limits the changes to those accounts. If the FHIR server needs a login,
 * set FHIR_USER and FHIR_PASSWORD.
 *
 * Account history is also a record of who changed which account and role, and
 * when. --apply needs either --save <folder>, which first writes every version
 * it removes to <folder>/Person-<id>.json without the password secrets (hash,
 * salt, reset token, OTP, e-mail confirmation), or --no-save. The saved files
 * still hold names, e-mail addresses and roles: keep them private.
 *
 * Back up the database first; the backup still holds the old hashes.
 * The FHIR server must allow $expunge (HAPI: hapi.fhir.expunge_enabled: true);
 * the tool checks this first and stops if it does not.
 *
 * It prints counts and account IDs only, never a hash.
 */
const fs = require('fs')
const path = require('path')
const passwordHash = require('../ihris-backend/modules/passwordHash')
const accountSecrets = require('../ihris-backend/modules/accountSecrets')

const args = process.argv.slice(2)
const arg = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }
const BASE = String(arg('--fhir') || '').replace(/\/?$/, '/')
const APPLY = args.includes('--apply')
const SAVE = arg('--save')
const NO_SAVE = args.includes('--no-save')
const ONLY = arg('--only') ? new Set(arg('--only').split(',').map((x) => x.trim()).filter(Boolean)) : null
if (!/^https?:\/\//.test(BASE)) {
  console.error('Give the FHIR server address, e.g. --fhir http://localhost:8080/fhir')
  process.exit(1)
}
if (APPLY && !SAVE && !NO_SAVE) {
  console.error('With --apply, give --save <folder> to keep the removed versions (without password secrets), or --no-save.')
  process.exit(1)
}
if (SAVE && (SAVE.startsWith('--') || NO_SAVE)) {
  console.error('Give either --save <folder> or --no-save.')
  process.exit(1)
}

const PASSWORD_EXT = 'http://ihris.org/fhir/StructureDefinition/ihris-password'
const headers = { 'Content-Type': 'application/fhir+json', 'Cache-Control': 'no-cache' }
if (process.env.FHIR_USER) {
  headers.Authorization = 'Basic ' + Buffer.from(process.env.FHIR_USER + ':' + (process.env.FHIR_PASSWORD || '')).toString('base64')
}

const call = async (method, p, body) => {
  const response = await fetch(p.startsWith('http') ? p : BASE + p, { method, headers, body: body && JSON.stringify(body) })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch (err) { json = null }
  return { status: response.status, json }
}

const must = async (method, p, body) => {
  const r = await call(method, p, body)
  if (r.status >= 300) {
    const reason = r.json && r.json.issue && r.json.issue[0] && r.json.issue[0].diagnostics
    throw new Error(`${method} ${p.split('?')[0]} gave ${r.status}${reason ? ': ' + reason : ''}`)
  }
  return r.json
}

/** Every entry of a search or history, page by page (as in removeFormPasswords.js). */
const each = async (p, visit) => {
  let bundle = await must('GET', p)
  const self = (bundle.link || []).find((l) => l.relation === 'self')
  const selfPath = self ? self.url.split('?')[0] : ''
  const own = selfPath.endsWith('/' + p.split('?')[0]) ? selfPath.slice(0, -p.split('?')[0].length) : null
  while (bundle) {
    for (const entry of bundle.entry || []) visit(entry)
    const next = (bundle.link || []).find((l) => l.relation === 'next')
    if (!next) break
    if (own && next.url.startsWith(own)) bundle = await must('GET', BASE + next.url.slice(own.length))
    else if (own && next.url.startsWith(own.replace(/\/$/, '') + '?')) bundle = await must('GET', BASE + next.url.slice(own.length - 1))
    else throw new Error('Unexpected page link from the FHIR server: ' + next.url.split('?')[0])
  }
}

const expunge = (p, name) => must('POST', p + '/$expunge', {
  resourceType: 'Parameters', parameter: [{ name, valueBoolean: true }]
})

const hashOf = (person) => {
  const ext = ((person && person.extension) || []).find((e) => e.url === PASSWORD_EXT)
  const part = ((ext && ext.extension) || []).find((x) => x.url === 'password')
  return part && part.valueString
}
const hasOldHash = (person) => passwordHash.isOld(hashOf(person))

/** All versions of one account, oldest first (deleted versions have no resource). */
const versionsOf = async (id) => {
  const list = []
  const r = await call('GET', `Person/${id}/_history?_count=500`)
  if (r.status === 404) return list
  await each(`Person/${id}/_history?_count=500`, (e) => list.push(e))
  return list.sort((a, b) => Number((a.resource || {}).meta?.versionId || 0) - Number((b.resource || {}).meta?.versionId || 0))
}

;(async () => {
  console.log(`FHIR server: ${BASE}  ${APPLY ? 'REMOVING HISTORY (--apply)' : 'dry run, nothing is changed'}`)

  // 1. Every version of every account, including deleted ones
  const withOld = new Map() // id -> number of versions with an old hash
  let versions = 0
  await each('Person/_history?_count=500', (e) => {
    versions++
    if (e.resource && e.resource.id && hasOldHash(e.resource)) withOld.set(e.resource.id, (withOld.get(e.resource.id) || 0) + 1)
  })
  console.log(`Person: ${versions} versions read; ${withOld.size} accounts have an old hash in some version`)

  // 2. Their current state
  const plan = []
  let currentOld = 0
  for (const id of withOld.keys()) {
    if (ONLY && !ONLY.has(`Person/${id}`)) continue
    const current = await call('GET', `Person/${id}`)
    if (current.status === 200) {
      if (hasOldHash(current.json)) { currentOld++; continue } // only the strengthen tool helps here
      plan.push({ id, state: 'current' })
    } else if (current.status === 410) {
      plan.push({ id, state: 'deleted' })
    }
  }
  const older = plan.filter((p) => p.state === 'current').length
  const deleted = plan.filter((p) => p.state === 'deleted').length
  console.log(`  accounts whose older versions would be removed: ${older}`)
  console.log(`  deleted accounts that would be removed completely: ${deleted}`)
  if (currentOld) console.log(`  left alone, old hash still in the current version (run strengthenPasswordHashes.js first): ${currentOld}`)
  if (!plan.length) return console.log('Nothing to remove.')
  if (!APPLY) return console.log(`\nRun again with --apply and --save <folder> (or --no-save) to remove them.`)

  // 3. Check that $expunge works, on a throwaway record
  const test = await must('POST', 'Basic', { resourceType: 'Basic', code: { text: 'expungeAccountHistory expunge test' } })
  try {
    await must('PUT', `Basic/${test.id}`, { resourceType: 'Basic', id: test.id, code: { text: 'expungeAccountHistory expunge test 2' } })
    await expunge(`Basic/${test.id}`, 'expungePreviousVersions')
    if ((await call('GET', `Basic/${test.id}/_history/1`)).status !== 404) throw new Error('older version still there')
  } catch (err) {
    console.error(`\n$expunge does not work on this FHIR server (${err.message}). Nothing was changed.`)
    console.error('Allow it in the FHIR server settings (for HAPI: hapi.fhir.expunge_enabled: true), restart it and run again.')
    await call('DELETE', `Basic/${test.id}`)
    process.exit(1)
  }
  await must('DELETE', `Basic/${test.id}`)
  await expunge(`Basic/${test.id}`, 'expungeDeletedResources')

  if (SAVE) fs.mkdirSync(SAVE, { recursive: true, mode: 0o700 })

  // 4. Save, remove, check
  let failed = 0, removed = 0
  for (const p of plan) {
    const name = `Person/${p.id}`
    try {
      const all = await versionsOf(p.id)
      const going = p.state === 'current' ? all.slice(0, -1) : all
      if (SAVE) {
        const kept = going.map((e) => e.resource ? accountSecrets.strip(e.resource) : { deleted: true, request: e.request })
        const file = path.join(SAVE, `Person-${p.id.replace(/[^A-Za-z0-9.-]/g, '_')}.json`)
        fs.writeFileSync(file, JSON.stringify(kept, null, 1), { mode: 0o600 })
      }
      await expunge(name, p.state === 'current' ? 'expungePreviousVersions' : 'expungeDeletedResources')
      const left = (await versionsOf(p.id)).filter((e) => e.resource && hasOldHash(e.resource)).length
      if (left) throw new Error(`${left} versions still have an old hash`)
      removed += going.length
      console.log(`  ${p.state === 'current' ? 'older versions removed' : 'deleted account removed'}: ${name}`)
    } catch (err) {
      failed++
      console.error(`  FAILED ${name}: ${err.message.replace(/[0-9a-f]{64,}/g, '…')}`)
    }
  }
  console.log(`\n${plan.length - failed} accounts done (${removed} versions removed), ${failed} failed.${SAVE ? ' Removed versions saved in ' + SAVE + ' (no password secrets).' : ''}`)
  if (failed) process.exit(1)
})().catch((err) => {
  console.error(err.message.replace(/[0-9a-f]{64,}/g, '…'))
  process.exit(1)
})
