/*
 * Removes typed passwords that iHRIS stored before the fix in
 * modules/fhir/formPasswords.js:
 *   - answers to password fields in saved forms (QuestionnaireResponse),
 *     in the current version, in older versions and in deleted forms
 *   - readable password copies (initial-password, confirm-initial-password,
 *     old-password) left in user accounts (Person), in any version
 *
 * Usage, on the server, talking to the FHIR server directly:
 *   node tools/removeFormPasswords.js --fhir http://localhost:8080/fhir
 *   node tools/removeFormPasswords.js --fhir http://localhost:8080/fhir --apply
 *
 * Without --apply nothing is changed: it only counts what it would clean.
 * --only QuestionnaireResponse/123,Person/abc limits the changes to those
 * records, e.g. to try it on a few first.
 * If the FHIR server needs a login, set FHIR_USER and FHIR_PASSWORD.
 *
 * With --apply, for each affected record it saves a cleaned version, then
 * permanently removes all older versions ($expunge). The FHIR server must
 * allow $expunge; the tool checks this first and stops if it does not.
 * Older versions of those records are gone afterwards: back up the database
 * first, and remember that the backup still contains the passwords.
 *
 * It prints counts and record IDs only, never a password.
 */
const formPasswords = require('../ihris-backend/modules/fhir/formPasswords')

const args = process.argv.slice(2)
const arg = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }
const BASE = String(arg('--fhir') || '').replace(/\/?$/, '/')
const APPLY = args.includes('--apply')
const ONLY = arg('--only') ? new Set(arg('--only').split(',').map((x) => x.trim()).filter(Boolean)) : null
if (!/^https?:\/\//.test(BASE)) {
  console.error('Give the FHIR server address, e.g. --fhir http://localhost:8080/fhir')
  process.exit(1)
}

const SD = 'http://ihris.org/fhir/StructureDefinition/'
const PERSON_COPIES = ['initial-password', 'confirm-initial-password', 'old-password'].map((n) => SD + n)
const headers = { 'Content-Type': 'application/fhir+json', 'Cache-Control': 'no-cache' }
if (process.env.FHIR_USER) {
  headers.Authorization = 'Basic ' + Buffer.from(process.env.FHIR_USER + ':' + (process.env.FHIR_PASSWORD || '')).toString('base64')
}

const call = async (method, path, body) => {
  const response = await fetch(path.startsWith('http') ? path : BASE + path, { method, headers, body: body && JSON.stringify(body) })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch (err) { json = null }
  return { status: response.status, json }
}

const must = async (method, path, body) => {
  const r = await call(method, path, body)
  if (r.status >= 300) {
    const reason = r.json && r.json.issue && r.json.issue[0] && r.json.issue[0].diagnostics
    throw new Error(`${method} ${path.split('?')[0]} gave ${r.status}${reason ? ': ' + reason : ''}`)
  }
  return r.json
}

/** Every entry of a search or history, page by page. */
const each = async (path, visit) => {
  let bundle = await must('GET', path)
  // The FHIR server writes its own address in the page links, which may not be
  // the one we were given. Work it out from the first page's "self" link.
  const self = (bundle.link || []).find((l) => l.relation === 'self')
  const selfPath = self ? self.url.split('?')[0] : ''
  const own = selfPath.endsWith('/' + path.split('?')[0]) ? selfPath.slice(0, -path.split('?')[0].length) : null
  while (bundle) {
    for (const entry of bundle.entry || []) visit(entry)
    const next = (bundle.link || []).find((l) => l.relation === 'next')
    if (!next) break
    if (own && next.url.startsWith(own)) bundle = await must('GET', BASE + next.url.slice(own.length))
    else if (own && next.url.startsWith(own.replace(/\/$/, '') + '?')) bundle = await must('GET', BASE + next.url.slice(own.length - 1))
    else throw new Error('Unexpected page link from the FHIR server: ' + next.url.split('?')[0])
  }
}

const expunge = (path, name) => must('POST', path + '/$expunge', {
  resourceType: 'Parameters', parameter: [{ name, valueBoolean: true }]
})

const copy = (value) => JSON.parse(JSON.stringify(value))

;(async () => {
  console.log(`FHIR server: ${BASE}  ${APPLY ? 'CHANGING RECORDS (--apply)' : 'dry run, nothing is changed'}`)

  // 1. Which forms have password fields
  const fieldsOf = new Map()
  await each('Questionnaire?_count=200', (e) => {
    if (e.resource && e.resource.url) fieldsOf.set(e.resource.url, formPasswords.passwordFields(e.resource))
  })
  const withFields = [...fieldsOf].filter(([, f]) => f.size)
  console.log(`Forms with password fields: ${withFields.map(([url]) => url.split('/').pop()).join(', ') || 'none'}`)

  const formHasPasswords = (resource) =>
    formPasswords.removeAnswers(copy(resource.item || []), fieldsOf.get(resource.questionnaire) || new Set()) > 0
  const personHasPasswords = (resource) =>
    (resource.extension || []).some((x) => PERSON_COPIES.includes(x.url) && x.valueString)

  // 2. Every version of every saved form and account, including deleted ones
  const affected = { QuestionnaireResponse: new Map(), Person: new Map() }
  for (const [type, check] of [['QuestionnaireResponse', formHasPasswords], ['Person', personHasPasswords]]) {
    let versions = 0
    await each(`${type}/_history?_count=500`, (e) => {
      versions++
      if (e.resource && check(e.resource)) {
        const list = affected[type].get(e.resource.id) || []
        list.push(e.resource.meta && e.resource.meta.versionId)
        affected[type].set(e.resource.id, list)
      }
    })
    const found = affected[type]
    const count = [...found.values()].reduce((n, l) => n + l.length, 0)
    console.log(`${type}: ${versions} versions read; ${found.size} records with passwords in ${count} versions`)
  }

  // 3. Their current state
  const plan = []
  for (const [type, found] of Object.entries(affected)) {
    for (const id of found.keys()) {
      if (ONLY && !ONLY.has(`${type}/${id}`)) continue
      const current = await call('GET', `${type}/${id}`)
      const check = type === 'Person' ? personHasPasswords : formHasPasswords
      plan.push({
        type, id,
        state: current.status === 200 ? 'current' : (current.status === 410 ? 'deleted' : 'missing ' + current.status),
        resource: current.status === 200 ? current.json : null,
        currentHasPasswords: current.status === 200 && check(current.json),
      })
    }
  }
  for (const p of plan) {
    console.log(`  ${p.type}/${p.id}: ${p.state}${p.currentHasPasswords ? ', passwords in the current version' : ', passwords in older versions only'}`)
  }
  if (!plan.length) return console.log('Nothing to clean.')
  if (!APPLY) return console.log(`\n${plan.length} records would be cleaned. Run again with --apply to clean them.`)

  // 4. Check that $expunge works, on a throwaway record
  const test = await must('POST', 'Basic', { resourceType: 'Basic', code: { text: 'removeFormPasswords expunge test' } })
  try {
    await must('PUT', `Basic/${test.id}`, { resourceType: 'Basic', id: test.id, code: { text: 'removeFormPasswords expunge test 2' } })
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

  // 5. Clean
  let failed = 0
  for (const p of plan) {
    try {
      if (p.state === 'current') {
        if (p.currentHasPasswords) {
          const clean = copy(p.resource)
          if (p.type === 'Person') {
            clean.extension = clean.extension.filter((x) => !PERSON_COPIES.includes(x.url))
          } else {
            formPasswords.removeAnswers(clean.item, fieldsOf.get(clean.questionnaire) || new Set())
          }
          delete clean.meta.versionId
          delete clean.meta.lastUpdated
          await must('PUT', `${p.type}/${p.id}`, clean)
        }
        await expunge(`${p.type}/${p.id}`, 'expungePreviousVersions')
      } else if (p.state === 'deleted') {
        await expunge(`${p.type}/${p.id}`, 'expungeDeletedResources')
      }
      // Check: no version left with passwords
      const check = p.type === 'Person' ? personHasPasswords : formHasPasswords
      let left = 0
      const history = await call('GET', `${p.type}/${p.id}/_history`)
      // 404: a deleted record that is now gone completely
      if (history.status !== 404) {
        await each(`${p.type}/${p.id}/_history`, (e) => { if (e.resource && check(e.resource)) left++ })
      }
      if (left) throw new Error(`${left} versions still have passwords`)
      console.log(`  cleaned ${p.type}/${p.id}`)
    } catch (err) {
      failed++
      console.error(`  FAILED ${p.type}/${p.id}: ${err.message}`)
    }
  }
  console.log(`\n${plan.length - failed} records cleaned, ${failed} failed.`)
  if (failed) process.exit(1)
})().catch((err) => {
  console.error(err.message)
  process.exit(1)
})
