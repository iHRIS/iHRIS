/*
 * Decides who may open a report (iHRISRelationship), and which data it gives.
 *
 * A user may open a report with ANY of these tasks:
 *   1. the task that shows the report in the menu: permission "special",
 *      resource "navigation", and as instance the names that lead to the menu
 *      entry, for example "reports.staff". The entry is found by its address,
 *      /report/<report ID>, so the menus can have any name.
 *   2. a task for the report itself: permission "special", resource "special",
 *      and as instance the report ID. Use it when the report is not in a menu,
 *      for example when a form or another system needs it.
 * A user with neither task is refused. The log names the tasks to add.
 *
 * Another system needs the same: its own user, a role with task 2, and a token
 * from /auth/token. See notes/report_access.md
 *
 * Do not check "read Basic" instead. Ordinary staff have it for other pages,
 * so it would open every report to them.
 */
const nconf = require('./config')
const logger = require('../winston')
const fhirAxios = nconf.fhirAxios

const SD = 'http://ihris.org/fhir/StructureDefinition/'
const CACHE_MS = 60 * 1000
const MAX_PAGES = 50

class Refused extends Error {}

// "/report/x", "report/x/" and "/report/x?y=1" are the same page
const cleanUrl = (url) =>
  '/' + String(url || '').split(/[?#]/)[0].replace(/^\/+|\/+$/g, '')

/** The names of all menu entries that open this page, at any depth. */
const menuNames = (pageUrl, menu = nconf.get('site:nav:menu'), prefix = '') =>
  Object.entries(menu || {}).flatMap(([key, entry]) => {
    const name = prefix ? `${prefix}.${key}` : key
    if (!entry || typeof entry !== 'object') return []
    if (entry.menu) return menuNames(pageUrl, entry.menu, name)
    return entry.url && cleanUrl(entry.url) === cleanUrl(pageUrl) ? [name] : []
  })

const mayOpen = (user, pageUrl, id) => {
  if (!user || !user.hasPermissionByName) return false
  const names = menuNames(pageUrl)
  const allowed =
    user.hasPermissionByName('special', 'special', id) === true ||
    names.some(
      (name) => user.hasPermissionByName('special', 'navigation', name) === true
    )
  if (!allowed) {
    const tasks = names.map((name) => `navigation "${name}"`)
    logger.error(
      `${pageUrl} refused for Person/${user.resource && user.resource.id}. ` +
        `It needs the task ${[...tasks, `special "${id}"`].join(' or ')}.`
    )
  }
  return allowed
}

const canOpenReport = (user, reportId) =>
  mayOpen(user, `/report/${reportId}`, reportId)

/** Refreshing reports, and seeing when they were last refreshed. */
const canManageReports = (user) =>
  mayOpen(user, '/page/manage-report', 'manage-report')

const valueOf = (extensions, url) => {
  const ext = (extensions || []).find((e) => e.url === url)
  if (!ext) return undefined
  return ext[Object.keys(ext).find((key) => key.startsWith('value'))]
}

const readDefinition = (resource) => {
  const parts = (resource.extension || []).filter((ext) =>
    [SD + 'iHRISReportDetails', SD + 'iHRISReportLink'].includes(ext.url)
  )
  const details = parts.find((ext) => ext.url === SD + 'iHRISReportDetails')
  const index = details && valueOf(details.extension, 'name')
  if (!index) return null
  const fields = parts
    .flatMap((part) => part.extension || [])
    .filter((ext) => ext.url === SD + 'iHRISReportElement')
    .map((ext) => ({
      name: valueOf(ext.extension, 'name'),
      script: valueOf(ext.extension, 'script'),
      display: valueOf(ext.extension, 'display'),
      type: valueOf(ext.extension, 'type'),
    }))
    .filter((field) => field.name)
  return {
    id: resource.id,
    index,
    label: valueOf(details.extension, 'label'),
    ownAreaOnly: valueOf(details.extension, 'locationBasedConstraint') === true,
    fields,
  }
}

let cache = { at: 0, reports: null }
/** Every report that is defined on the FHIR server. */
const allReports = async () => {
  if (cache.reports && Date.now() - cache.at < CACHE_MS) return cache.reports
  const reports = []
  let bundle = await fhirAxios.search('Basic', {
    code: 'iHRISRelationship',
    _count: 200,
  })
  for (let page = 0; bundle && page < MAX_PAGES; page++) {
    for (const entry of bundle.entry || []) {
      const report = entry.resource && readDefinition(entry.resource)
      if (report) reports.push(report)
    }
    const next = (bundle.link || []).find((link) => link.relation === 'next')
    bundle = next
      ? await fhirAxios.searchLink(
          fhirAxios.baseUrl.href + '?' + next.url.split('?')[1]
        )
      : null
  }
  cache = { at: Date.now(), reports }
  return reports
}

/**
 * The reports on this index that the user may open. Throws when there are
 * none, so an index that belongs to no report is always refused.
 * nameOf: turns the index name into the name of its SQL table.
 */
const reportsFor = async (user, index, nameOf = (name) => name) => {
  const onIndex = (await allReports()).filter((r) => nameOf(r.index) === index)
  if (!onIndex.length) {
    logger.error(`Index "${index}" refused: no report is defined for it.`)
    throw new Refused('This report does not exist.')
  }
  const allowed = onIndex.filter((report) => canOpenReport(user, report.id))
  if (!allowed.length) throw new Refused('You may not open this report.')
  return allowed
}

/** The area the user is limited to, like "Location/82". Null when none. */
const ownArea = (user, reports, askedFor) => {
  // The browser can ask for the limit, but can never take it away
  if (!askedFor && !reports.every((report) => report.ownAreaOnly)) return null
  const location = valueOf(
    user.resource && user.resource.extension,
    SD + 'ihris-user-location'
  )
  return (location && location.reference) || null
}

/** The same limit as an Elasticsearch filter. */
const ownAreaFilter = (user, reports, askedFor) => {
  const location = ownArea(user, reports, askedFor)
  if (!location) return null
  return {
    script: {
      script: {
        lang: 'painless',
        // The commas keep Location/82 from matching Location/828
        source:
          "String f = 'ihris-related-group.keyword';" +
          'if (!doc.containsKey(f) || doc[f].size() == 0) { return false }' +
          "return (',' + doc[f].value.replace(' ', '') + ',')" +
          ".contains(',' + params.location + ',')",
        params: { location },
      },
    },
  }
}

// What a page may send. Everything else is left out
const QUERY_PARTS = ['query', 'aggs', 'aggregations', 'sort', 'size', 'from']
// These run code, or read data outside the query and so outside the limit
const NOT_ALLOWED = new Set([
  'runtime_mappings',
  'global',
  'indexed_shape',
  'more_like_this',
  'percolate',
  'significant_terms',
  'significant_text',
])
// "script", "_script", "map_script", "scripted_metric", but not "description"
const SCRIPT = /(^|_)script(s|ed)?(_|$)/
const checkQuery = (part) => {
  if (!part || typeof part !== 'object') return
  if (!Array.isArray(part)) {
    const found = Object.keys(part).find(
      (key) => NOT_ALLOWED.has(key) || SCRIPT.test(key)
    )
    if (found) throw new Refused(`"${found}" is not allowed in a report.`)
    if ('index' in part && 'path' in part) {
      throw new Refused('A report cannot read another index.')
    }
  }
  Object.values(part).forEach(checkQuery)
}

/**
 * Builds the search that is sent to Elasticsearch.
 * sent: what the browser sent. scripts: the fields it wants calculated. Only
 * their names are used, the script itself comes from the report's definition.
 */
const buildSearch = (user, reports, sent, { scripts, askedForOwnArea } = {}) => {
  const search = {}
  for (const part of QUERY_PARTS) {
    if (sent && sent[part] !== undefined) search[part] = sent[part]
  }
  checkQuery(search)
  const isEmpty = !search.query || !Object.keys(search.query).length
  if (isEmpty) delete search.query
  const limit = ownAreaFilter(user, reports, askedForOwnArea)
  if (limit) {
    search.query = {
      bool: { must: [search.query || { match_all: {} }], filter: [limit] },
    }
  }
  const wanted = (Array.isArray(scripts) ? scripts : []).map((s) => s && s.field)
  const calculated = reports
    .flatMap((report) => report.fields)
    .filter((field) => field.script && wanted.includes(field.name))
  if (calculated.length) {
    search._source = true
    search.script_fields = {}
    for (const field of calculated) {
      search.script_fields[field.name] = { script: { source: field.script } }
    }
  }
  return search
}

/**
 * The value lists that also ask for values with a count of 0. Charts need
 * those, but Elasticsearch takes them from the whole index, so they would show
 * names from outside the user's own area.
 */
const listsWithZero = (part) => {
  if (!part || typeof part !== 'object') return []
  const here = [part.terms, part.multi_terms].filter(
    (list) => list && 'min_doc_count' in list && !(Number(list.min_doc_count) > 0)
  )
  return here.concat(Object.values(part).flatMap(listsWithZero))
}

module.exports = {
  listsWithZero,
  Refused,
  menuNames,
  canOpenReport,
  canManageReports,
  allReports,
  reportsFor,
  ownArea,
  ownAreaFilter,
  buildSearch,
}
