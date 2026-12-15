/*
 * The audit viewer's data: AuditEvents, and what they are about.
 *
 * SECURITY - please read before changing anything here.
 *   - Every address needs the task "special" on "special" with the instance
 *     "audit" (ihris-task-audit). Administrators always have it.
 *   - A record's contents are shown only when the viewer may also read that
 *     record, and only the fields they may read.
 *   - Passwords, password hashes, one-time codes and reset tokens are never
 *     sent, also not from old versions or saved forms.
 *   - Searches are built here. Never pass a search from the browser to the
 *     FHIR server as it is.
 */
const express = require('express')
const axios = require('axios')
const router = express.Router()
const ihrissmartrequire = require('ihrissmartrequire')
const nconf = require('../modules/config')
const fhirAxios = nconf.fhirAxios
const fhirFilter = require('../modules/fhir/fhirFilter')
const fhirAudit = require('../modules/fhir/fhirAudit')
const outcomes = ihrissmartrequire('config/operationOutcomes')
const logger = require('../winston')

const TASK = 'audit'
const SD = 'http://ihris.org/fhir/StructureDefinition/'
const MAX_COUNT = 100
const MAX_EXPORT = 5000
const MAX_VERSIONS = 100
const PAGE_CACHE_MS = 5 * 60 * 1000

// Events that iHRIS records without a code of ihris-audit-action
const OTHER_ACTIONS = {
  '110122': 'Login',
  '110123': 'Logout',
  '110120': 'Application start',
  patch: 'patch',
}

class BadRequest extends Error {}

const mayAudit = (user) =>
  !!user && !!user.hasPermissionByName &&
  user.hasPermissionByName('special', 'special', TASK) === true

router.use((req, res, next) => {
  if (!req.user || (req.user.resource && req.user.resource.id === 'ihris-user-loggedout')) {
    return res.status(401).json(outcomes.NOTLOGGEDIN)
  }
  if (!mayAudit(req.user)) {
    logger.error(`${req.method} /audit${req.path} refused for Person/${req.user.resource && req.user.resource.id}. It needs the task special "${TASK}".`)
    return res.status(403).json(outcomes.DENIED)
  }
  next()
})

const safely = (route) => (req, res) => {
  Promise.resolve(route(req, res)).catch((err) => {
    if (err instanceof BadRequest) {
      return res.status(400).json({ message: err.message })
    }
    logger.error(`/audit${req.path}: ${err.message}`)
    if (!res.headersSent) res.status(500).json({ message: 'The audit records could not be read.' })
  })
}

// ---------------------------------------------------------------- checks
const TYPE = /^[A-Z][A-Za-z]{1,40}$/
const ID = /^[A-Za-z0-9.-]{1,64}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const RECORD = /^([A-Z][A-Za-z]{1,40})\/([A-Za-z0-9.-]{1,64})$/

const text = (value, max = 100) => {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > max) throw new BadRequest('A filter is too long.')
  return value.trim()
}
const wholeNumber = (value, fallback, max) => {
  if (value === undefined || value === '') return fallback
  if (!/^\d{1,7}$/.test(String(value))) throw new BadRequest('A number is not valid.')
  return Math.min(Number(value), max)
}

// ---------------------------------------------------------------- FHIR
const base = () => fhirAxios.baseUrl.href.replace(/\/?$/, '/')
// HAPI may answer a repeated search from its cache for up to a minute. An audit
// view must show what happened a moment ago, so always ask for fresh results.
const searchFresh = async (url) =>
  (await axios.get(url, { auth: fhirAxios.__getAuth(), headers: { 'Cache-Control': 'no-cache' } })).data
const get = (path, params) =>
  searchFresh(base() + path + (params ? '?' + params.toString() : ''))

/** Every page of a search, up to "max" resources. */
const getAll = async (path, params, max) => {
  let bundle = await get(path, params)
  let found = []
  while (bundle) {
    found = found.concat((bundle.entry || []).map((e) => e.resource).filter(Boolean))
    const next = (bundle.link || []).find((l) => l.relation === 'next')
    if (!next || found.length >= max) break
    bundle = await searchFresh(base() + '?' + next.url.split('?')[1])
  }
  return found.slice(0, max)
}

// ---------------------------------------------------------------- reading events
/** The record an event is about: new events use an identifier, older ones a reference. */
const recordOfEntity = (entity) => {
  const what = (entity && entity.what) || {}
  const value = (what.identifier && what.identifier.value) || what.reference
  return typeof value === 'string' && /^[A-Z][A-Za-z]+\/[^/]+/.test(value) ? value : undefined
}

const userOfAgent = (agent) => {
  const who = (agent && agent.who) || {}
  const value = (who.identifier && who.identifier.value) || who.reference
  return typeof value === 'string' && /^Person\/[A-Za-z0-9.-]+$/.test(value) ? value : undefined
}

const detailOf = (entities, type) => {
  for (const entity of entities || []) {
    const found = (entity.detail || []).find((d) => d.type === type)
    if (found) return found.valueString
  }
  return undefined
}

/** One row of the list. */
const summarize = (event) => {
  const agent = (event.agent || [])[0] || {}
  const subtype = (event.subtype || [])[0] || {}
  const entities = event.entity || []
  const recordEntity = entities.find(recordOfEntity)
  const record = recordOfEntity(recordEntity)
  const version = record && record.includes('/_history/') ? record.split('/_history/')[1] : undefined
  return {
    id: event.id,
    recorded: event.recorded,
    action: subtype.code || (event.type && event.type.code),
    actionName: subtype.display || OTHER_ACTIONS[subtype.code] || subtype.code,
    success: !event.outcome || String(event.outcome) === '0',
    outcome: String(event.outcome || '0'),
    reason: event.outcomeDesc || detailOf(entities, 'error'),
    user: userOfAgent(agent),
    userEmail: agent.altId && agent.altId !== '?' ? agent.altId : undefined,
    userName: agent.name,
    address: agent.network && agent.network.address && agent.network.address.replace(/^::ffff:/, ''),
    record: record ? record.split('/_history/')[0] : undefined,
    version,
    description: entities.map((e) => e.description).filter(Boolean).join('; ') || undefined,
    request: detailOf(entities, 'request'),
  }
}

/** Builds the FHIR search from the filters the page sends. */
const searchOf = (query) => {
  const params = new URLSearchParams()
  const from = text(query.from, 10)
  const to = text(query.to, 10)
  if (from) {
    if (!DATE.test(from)) throw new BadRequest('The start date is not valid.')
    params.append('date', 'ge' + from)
  }
  if (to) {
    if (!DATE.test(to)) throw new BadRequest('The end date is not valid.')
    params.append('date', 'le' + to + 'T23:59:59.999')
  }
  const user = text(query.user)
  if (user) {
    if (user.includes('@')) params.append('altid', user)
    else params.append('agent-name:contains', user)
  }
  const action = text(query.action, 60)
  if (action) {
    if (!/^[A-Za-z0-9-]+$/.test(action)) throw new BadRequest('The action is not valid.')
    params.append('subtype', action)
  }
  if (query.outcome === 'success') params.append('outcome', '0')
  else if (query.outcome === 'failure') params.append('outcome', '4,8,12')
  else if (query.outcome) throw new BadRequest('The result is not valid.')
  const address = text(query.address, 60)
  if (address) {
    if (!/^[0-9A-Fa-f.:]+$/.test(address)) throw new BadRequest('The address is not valid.')
    params.append('address', address)
  }
  const type = text(query.type, 40)
  const record = text(query.record, 110)
  if (record) {
    if (!RECORD.test(record)) throw new BadRequest('The record must look like Practitioner/123.')
    params.append('entity-name:exact', record)
  } else if (type) {
    if (!TYPE.test(type)) throw new BadRequest('The record type is not valid.')
    params.append('entity-name', type + '/')
  }
  params.append('_sort', '-date')
  return { params, record }
}

/** Events about one record, also older ones that use a reference. */
const recordEvents = async (record, filters, max) => {
  const { params } = searchOf({ ...filters, record })
  params.append('_count', String(Math.min(max, 200)))
  const older = searchOf({ ...filters, record: undefined, type: undefined }).params
  older.append('entity', record)
  older.append('_count', String(Math.min(max, 200)))
  const [newer, old] = await Promise.all([
    getAll('AuditEvent', params, max),
    getAll('AuditEvent', older, max),
  ])
  const byId = new Map([...newer, ...old].map((e) => [e.id, e]))
  return [...byId.values()].sort((a, b) => String(b.recorded).localeCompare(String(a.recorded)))
}

// ---------------------------------------------------------------- names of records
let pages = { at: 0, byProfile: {} }
/** The iHRIS page that shows each profile, for links to the record. */
const pageOfProfile = async () => {
  if (Date.now() - pages.at < PAGE_CACHE_MS) return pages.byProfile
  const byProfile = {}
  const found = await getAll('Basic', new URLSearchParams({ _profile: SD + 'ihris-page', _count: '200' }), 1000)
  for (const page of found) {
    const display = (page.extension || []).find((e) => e.url === SD + 'ihris-page-display')
    const resource = display && (display.extension || []).find((e) => e.url === 'resource')
    const ref = resource && resource.valueReference && resource.valueReference.reference
    if (ref) byProfile[ref.replace(/^StructureDefinition\//, '')] = page.id.replace(/^ihris-page-/, '')
  }
  pages = { at: Date.now(), byProfile }
  return byProfile
}

const nameOf = (resource) => {
  if (!resource) return undefined
  const name = resource.name
  if (typeof name === 'string') return name
  if (Array.isArray(name) && name[0]) {
    const n = name[0]
    return n.text || [].concat(n.prefix || [], n.given || [], n.family || []).join(' ') || undefined
  }
  const basicName = (resource.extension || []).find((e) => e.url === SD + 'ihris-basic-name')
  if (basicName && basicName.valueString) return basicName.valueString
  if (resource.resourceType === 'QuestionnaireResponse' && resource.questionnaire) {
    return 'Form ' + String(resource.questionnaire).split('/').pop()
  }
  for (const ext of resource.extension || []) {
    if (typeof ext.valueString === 'string') return ext.valueString
    for (const inner of ext.extension || []) {
      if (typeof inner.valueString === 'string' && inner.url !== 'password' && inner.url !== 'salt') return inner.valueString
    }
  }
  return undefined
}

const profileOf = (resource) => {
  const profile = resource && resource.meta && resource.meta.profile && resource.meta.profile[0]
  return profile ? profile.split('/').pop() : undefined
}

/** Names and pages of the records in a list of rows, when the viewer may read them. */
const describeRecords = async (user, rows) => {
  const byType = {}
  for (const row of rows) {
    if (!row.record) continue
    const [type, id] = row.record.split('/')
    if (!TYPE.test(type) || !ID.test(id)) continue
    if (!user.hasPermissionByName('read', type)) continue
    ;(byType[type] = byType[type] || new Set()).add(id)
  }
  const found = {}
  await Promise.all(Object.entries(byType).map(async ([type, ids]) => {
    const list = [...ids]
    for (let i = 0; i < list.length; i += 50) {
      const params = new URLSearchParams({ _id: list.slice(i, i + 50).join(','), _count: '50' })
      try {
        for (const resource of await getAll(type, params, 50)) {
          if (user.hasPermissionByObject('read', resource)) {
            found[type + '/' + resource.id] = resource
          }
        }
      } catch (err) {
        logger.error(`/audit could not read ${type}: ${err.message}`)
      }
    }
  }))
  const byProfile = await pageOfProfile()
  for (const row of rows) {
    const resource = row.record && found[row.record]
    if (resource) {
      row.recordName = nameOf(resource)
      row.page = byProfile[profileOf(resource)]
    }
  }
  return rows
}

// ---------------------------------------------------------------- hiding secrets
const SECRET_EXTENSIONS = /ihris-password|ihris-user-otp|ihris-email-confirmation|resetPassword/i
const SECRET_ANSWER = /password|passwd|otp|token/i

/** Removes passwords and similar from any resource, also deep inside it. */
const withoutSecrets = (value) => {
  if (Array.isArray(value)) return value.map(withoutSecrets)
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, v] of Object.entries(value)) {
    if (key === 'extension' && Array.isArray(v)) {
      out[key] = v.filter((e) => !(e && SECRET_EXTENSIONS.test(String(e.url)))).map(withoutSecrets)
    } else if (key === 'item' && Array.isArray(v)) {
      out[key] = v.map((item) => item && (SECRET_ANSWER.test(String(item.linkId)) || SECRET_ANSWER.test(String(item.text)))
        ? { ...withoutSecrets({ ...item, answer: undefined }), hidden: true }
        : withoutSecrets(item))
    } else {
      out[key] = withoutSecrets(v)
    }
  }
  return out
}

/** What the viewer may see of a resource: false, or the resource. */
const visible = (user, resource) => {
  const allowed = user.hasPermissionByObject('read', resource)
  if (!allowed) return false
  const shown = allowed === true ? resource : fhirFilter.filter(resource, allowed)
  return withoutSecrets(shown)
}

// ---------------------------------------------------------------- changes
const SKIP = new Set(['meta', 'text', 'id'])
/** Flattens a resource to "path: value", naming extensions by their address. */
const flatten = (value, path = '', out = {}) => {
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      const name = item && typeof item === 'object' && typeof item.url === 'string'
        ? `[${item.url.replace(/^http:\/\/ihris\.org\/fhir\/StructureDefinition\//, '')}]`
        : `[${i}]`
      flatten(item, path + name, out)
    })
  } else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (!path && SKIP.has(key)) continue
      if (key === 'url' && path.endsWith(']')) continue
      flatten(v, path ? `${path}.${key}` : key, out)
    }
  } else if (value !== undefined) {
    out[path] = String(value)
  }
  return out
}

const changesBetween = (before, after) => {
  const a = before ? flatten(before) : {}
  const b = after ? flatten(after) : {}
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
  return keys
    .filter((key) => a[key] !== b[key])
    .map((key) => ({ field: key, before: a[key], after: b[key] }))
}

// ---------------------------------------------------------------- routes
router.get('/actions', (req, res) => {
  const actions = Object.entries(fhirAudit.CODES).map(([code, kind]) => ({ code, name: kind.display }))
  for (const [code, name] of Object.entries(OTHER_ACTIONS)) actions.push({ code, name })
  res.json(actions.sort((a, b) => a.name.localeCompare(b.name)))
})

router.get('/events', safely(async (req, res) => {
  const count = wholeNumber(req.query.count, 20, MAX_COUNT) || 20
  const offset = wholeNumber(req.query.offset, 0, 1000000)
  const { params, record } = searchOf(req.query)
  let rows
  let total
  if (record) {
    const events = await recordEvents(record, req.query, offset + count)
    total = events.length
    rows = events.slice(offset, offset + count).map(summarize)
  } else {
    params.append('_count', String(count))
    params.append('_offset', String(offset))
    params.append('_total', 'accurate')
    const bundle = await get('AuditEvent', params)
    total = bundle.total || 0
    rows = (bundle.entry || []).map((e) => summarize(e.resource))
  }
  res.json({ total, rows: await describeRecords(req.user, rows) })
}))

router.get('/events/:id', safely(async (req, res) => {
  if (!ID.test(req.params.id)) throw new BadRequest('The event is not valid.')
  let event
  try {
    event = await fhirAxios.read('AuditEvent', req.params.id)
  } catch (err) {
    return res.status(404).json({ message: 'This event does not exist.' })
  }
  const [row] = await describeRecords(req.user, [summarize(event)])
  // The event itself never held passwords, but older failed saves held whole records
  res.json({ ...row, raw: withoutSecrets(event) })
}))

/** One version of a record, the version before it, what changed, and every version. */
router.get('/record/:type/:id', safely(async (req, res) => {
  const { type, id } = req.params
  if (!TYPE.test(type) || !ID.test(id)) throw new BadRequest('The record is not valid.')
  const asked = req.query.version ? String(wholeNumber(req.query.version, 0, 100000)) : undefined
  let history
  try {
    const bundle = await get(`${type}/${id}/_history`, new URLSearchParams({ _count: String(MAX_VERSIONS) }))
    history = (bundle.entry || []).map((e) => ({
      version: e.resource ? e.resource.meta && e.resource.meta.versionId : String(e.fullUrl || e.request && e.request.url || '').split('/_history/')[1],
      resource: e.resource,
      deleted: !e.resource || (e.request && e.request.method === 'DELETE') || String(e.response && e.response.status).startsWith('410'),
      at: e.resource ? e.resource.meta && e.resource.meta.lastUpdated : e.response && e.response.lastModified,
    }))
  } catch (err) {
    return res.status(404).json({ message: 'This record does not exist.' })
  }
  history.sort((a, b) => Number(b.version) - Number(a.version))
  const kept = history.filter((h) => h.resource)
  if (!kept.length) return res.status(404).json({ message: 'No version of this record can be read.' })
  const deleted = history.length > 0 && history[0].deleted
  const chosen = (asked && kept.find((h) => h.version === asked)) || kept[0]
  const before = kept.find((h) => Number(h.version) < Number(chosen.version))
  const shown = visible(req.user, chosen.resource)
  if (!shown) {
    return res.status(403).json({ message: 'You may not read this record.' })
  }
  const earlier = before ? visible(req.user, before.resource) : undefined
  const byProfile = await pageOfProfile()
  res.json({
    record: `${type}/${id}`,
    name: nameOf(chosen.resource),
    page: byProfile[profileOf(chosen.resource)],
    deleted,
    version: chosen.version,
    previousVersion: before && before.version,
    latestVersion: kept[0].version,
    versions: history.map((h) => ({ version: h.version, at: h.at, deleted: h.deleted })),
    resource: shown,
    changes: changesBetween(earlier || undefined, shown),
  })
}))

/** Who a user is. */
router.get('/user/:id', safely(async (req, res) => {
  if (!ID.test(req.params.id)) throw new BadRequest('The user is not valid.')
  let person
  try {
    person = await fhirAxios.read('Person', req.params.id)
  } catch (err) {
    return res.status(404).json({ message: 'This user does not exist any more.' })
  }
  const roleRefs = (person.extension || [])
    .filter((e) => e.url === SD + 'ihris-assign-role' && e.valueReference)
    .map((e) => e.valueReference.reference)
  const locationExt = (person.extension || []).find((e) => e.url === SD + 'ihris-user-location')
  const location = locationExt && locationExt.valueReference && locationExt.valueReference.reference
  const readName = async (ref) => {
    const [t, i] = String(ref).split('/')
    if (!TYPE.test(t) || !ID.test(i)) return { reference: ref }
    try {
      return { reference: ref, name: nameOf(await fhirAxios.read(t, i)) }
    } catch (err) {
      return { reference: ref }
    }
  }
  const email = ((person.telecom || []).find((t) => t.system === 'email') || {}).value
  let lastLogin
  if (email) {
    const params = new URLSearchParams({ altid: email, subtype: '110122', outcome: '0', _sort: '-date', _count: '1' })
    const bundle = await get('AuditEvent', params)
    lastLogin = bundle.entry && bundle.entry[0] && bundle.entry[0].resource.recorded
  }
  res.json({
    user: 'Person/' + person.id,
    name: nameOf(person),
    email,
    active: person.active !== false,
    roles: await Promise.all(roleRefs.map(readName)),
    location: location ? await readName(location) : undefined,
    practitioner: (person.link || []).map((l) => l.target && l.target.reference).filter(Boolean)[0],
    lastLogin,
  })
}))

const csvCell = (value) => {
  if (value === undefined || value === null) return ''
  let s = String(value)
  // A cell starting with these is run as a formula by spreadsheet programs
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  return '"' + s.replace(/"/g, '""') + '"'
}

router.get('/export', safely(async (req, res) => {
  const { params, record } = searchOf(req.query)
  let events
  if (record) {
    events = await recordEvents(record, req.query, MAX_EXPORT)
  } else {
    params.append('_count', '200')
    events = await getAll('AuditEvent', params, MAX_EXPORT)
  }
  const rows = events.map(summarize)
  const columns = [
    ['recorded', 'Time'], ['userName', 'User'], ['userEmail', 'E-mail'], ['user', 'Account'],
    ['address', 'Address'], ['actionName', 'Action'], ['record', 'Record'], ['version', 'Version'],
    ['description', 'Description'], ['success', 'Succeeded'], ['reason', 'Reason'], ['request', 'Request'],
  ]
  const lines = [columns.map((c) => csvCell(c[1])).join(',')]
  for (const row of rows) lines.push(columns.map((c) => csvCell(row[c[0]])).join(','))
  fhirAudit.record(req, { code: 'export', description: `audit events, ${rows.length} rows` })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', 'attachment; filename="audit-events.csv"')
  res.send(lines.join('\r\n') + '\r\n')
}))

module.exports = router
module.exports.withoutSecrets = withoutSecrets
module.exports.changesBetween = changesBetween
