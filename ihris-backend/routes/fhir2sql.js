const os = require('os')
const fs = require('fs')
const { nanoid } = require('nanoid')
const express = require('express')
const router = express.Router()
const ihrissmartrequire = require('ihrissmartrequire')
const { Sequelize } = require('sequelize');
const pluralize = require('pluralize')
const mixin = require('../mixin/generalMixin')
const logger = require('../winston')
const nconf = require('../modules/config')
const outcomes = ihrissmartrequire('config/operationOutcomes')
const reportAccess = require('../modules/reportAccess')
const fhirAudit = require('../modules/fhir/fhirAudit')
const sequelize = new Sequelize(nconf.get("database:name"), nconf.get("database:username"), nconf.get("database:password"), {
  host: nconf.get("database:host") || 'localhost',
  port: nconf.get("database:port") || 5432,
  dialect: nconf.get("database:dialect")
});

/*
 * A task controls who can open a report, for people and for other systems that
 * use a token. How it works and how to set it up: notes/report_access.md
 *
 * SECURITY: every route here must go through reportAccess. Being logged in is
 * not enough: these reports hold staff data, and the database does not know
 * who is asking.
 *
 * Never put text from the browser into the SQL:
 *   - tables and columns: only names that tableOf() found in the database
 *   - values: only through bind parameters, see addValue()
 *
 * There was a /run-sql route that ran any SQL the browser sent. Do NOT add it
 * back: it let every logged-in user read and change the whole database. When a
 * page needs new numbers, add a route that builds the SQL here, like /chart.
 */
const SYNC_TABLE = 'fhir2sqlsyncdata'
const OWN_AREA_COLUMN = 'ihris_ihris_related_group'
const MAX_CHART_ROWS = 100000

class BadRequest extends Error {}

const answerError = (res, err) => {
  if (err instanceof BadRequest || err instanceof reportAccess.Refused) {
    const refused = err instanceof reportAccess.Refused
    return res.status(refused ? 403 : 400).json({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: refused ? 'forbidden' : 'invalid', diagnostics: err.message }]
    })
  }
  logger.error(err.message)
  return res.status(500).send()
}

/** Runs a route and answers its errors, so that none can stop iHRIS. */
const safely = (handler) => (req, res) => {
  if (!req.user) {
    return res.status(401).json(outcomes.NOTLOGGEDIN)
  }
  Promise.resolve().then(() => handler(req, res)).catch((err) => answerError(res, err))
}

const quote = (name) => sequelize.getQueryInterface().quoteIdentifier(name)

const tableNames = async () => {
  const tables = await sequelize.getQueryInterface().showAllTables()
  return tables.map((table) => table.tableName || table)
}

/**
 * The table of a report, if the user may open it, with the columns that the
 * browser may name: the fields of the report, and the ID.
 */
const tableOf = async (user, requested) => {
  const reports = await reportAccess.reportsFor(user, requested, pluralize)
  const name = (await tableNames()).find((t) => t.toLowerCase() === requested.toLowerCase())
  if (!name) {
    throw new Error(`Table "${requested}" does not exist. Refresh the report first.`)
  }
  const inTable = Object.keys(await sequelize.getQueryInterface().describeTable(name))
  const fields = new Set(['id'])
  for (const report of reports) {
    for (const field of report.fields) {
      fields.add(mixin.formatSQLColumn(field.name).toLowerCase())
    }
  }
  return { reports, name, inTable, columns: inTable.filter((c) => fields.has(c.toLowerCase())) }
}

const columnOf = (table, requested) => {
  const column = table.columns.find((c) => c.toLowerCase() === String(requested).toLowerCase())
  if (!column) {
    throw new BadRequest(`The report has no field "${requested}".`)
  }
  return quote(column)
}

/** Keeps a value apart from the SQL, and gives the text that stands for it. */
const addValue = (values, value) => {
  if (value !== null && typeof value === 'object') {
    throw new BadRequest('A filter has a wrong value.')
  }
  values.push(String(value))
  return `$${values.length}`
}

const COMPARISONS = { gte: '>=', gt: '>', lte: '<=', lt: '<', '=': '=' }

/**
 * Builds the conditions of a report. Filters come as { field: values }, and
 * from the data visualizer as { terms: { field: values } }.
 */
const buildWhere = (table, filters, user, askedForOwnArea) => {
  const values = []
  const conditions = []
  const list = (name) => {
    const found = filters && filters[name]
    if (found === undefined || found === null) return []
    if (!Array.isArray(found) || !found.every((f) => f && typeof f === 'object')) {
      throw new BadRequest('A filter is not complete.')
    }
    return found
  }
  const read = (filter) => {
    const content = filter.terms || filter.range || filter
    const field = Object.keys(content).find((key) => key !== 'type')
    return { column: columnOf(table, field), value: content[field], type: content.type }
  }
  const isOneOf = (column, wanted) => {
    const options = wanted.map((value) =>
      value === null ? `${column} is null` : `${column} = ${addValue(values, value)}`
    )
    return options.length ? `(${options.join(' or ')})` : '1=0'
  }

  for (const filter of list('must')) {
    const { column, value, type } = read(filter)
    if (Array.isArray(value)) {
      conditions.push(isOneOf(column, value))
    } else if (type === 'date') {
      conditions.push(`${column} = ${addValue(values, value)}`)
    } else {
      conditions.push(`${column} like ${addValue(values, `%${value ?? ''}%`)}`)
    }
  }
  for (const filter of list('must_not')) {
    const { column, value } = read(filter)
    for (const unwanted of [].concat(value)) {
      conditions.push(
        unwanted === null ? `${column} is not null` : `${column} != ${addValue(values, unwanted)}`
      )
    }
  }
  for (const filter of [...list('ranges'), ...list('filter')]) {
    const { column, value } = read(filter)
    for (const [comparison, limit] of Object.entries(value || {})) {
      if (!Object.hasOwn(COMPARISONS, comparison)) {
        throw new BadRequest(`"${comparison}" is not a comparison.`)
      }
      conditions.push(`${column} ${COMPARISONS[comparison]} ${addValue(values, limit)}`)
    }
  }

  const area = reportAccess.ownArea(user, table.reports, askedForOwnArea)
  if (area) {
    const column = table.inTable.find((c) => c.toLowerCase() === OWN_AREA_COLUMN)
    // The commas keep Location/82 from matching Location/828
    const groups = column && `replace(${quote(column)}, ' ', '')`
    conditions.push(column
      ? '(' + [area, `${area},%`, `%,${area}`, `%,${area},%`]
        .map((text) => `${groups} like ${addValue(values, text)}`).join(' or ') + ')'
      : '1=0')
  }
  return { where: conditions.length ? ` where ${conditions.join(' and ')}` : '', values }
}

const buildOrder = (table, sorts) => {
  if (!Array.isArray(sorts) || !sorts.length) return ''
  return ' order by ' + sorts.map((sort) => {
    const field = Object.keys(sort || {})[0]
    const direction = String(sort?.[field]).toLowerCase() === 'desc' ? 'desc' : 'asc'
    return `${columnOf(table, field)} ${direction}`
  }).join(', ')
}

const wholeNumber = (value) => {
  if (!/^\d{1,9}$/.test(String(value))) {
    throw new BadRequest('"limit" and "offset" must be whole numbers.')
  }
  return Number(value)
}

const select = async (sql, values) => {
  const options = values && values.length ? { bind: values } : {}
  return (await sequelize.query(sql, options))[0]
}

// Refused or failed requests are recorded as AuditEvents, and every export
const recordReport = fhirAudit.recordResponse('report', {
  failuresOnly: true,
  description: (req) => req.path.split('/').filter(Boolean).slice(0, 2).join(' ')
})
router.use((req, res, next) =>
  req.path.startsWith('/export/') ? next() : recordReport(req, res, next))

router.get('/reports-list', safely(async (req, res) => {
  const tables = (await tableNames()).map((name) => name.toLowerCase())
  const reports = (await reportAccess.allReports()).filter((report) =>
    tables.includes(pluralize(report.index).toLowerCase()) &&
    reportAccess.canOpenReport(req.user, report.id)
  )
  res.json(reports.map((report) => ({
    name: pluralize(report.index),
    display: report.label,
    id: report.id
  })))
}))

router.get('/listFields/:table', safely(async (req, res) => {
  const reports = await reportAccess.reportsFor(req.user, req.params.table, pluralize)
  const report = reports.find((r) => r.id === req.query.id)
  if (!report) {
    return res.status(403).json(outcomes.DENIED)
  }
  res.json(report.fields.filter((field) => field.display).map((field) => ({
    name: mixin.formatSQLColumn(field.name),
    display: field.display,
    type: field.type || 'string'
  })))
}))

const toCSV = (headers, rows) => {
  const cell = (value) =>
    value === null || value === undefined ? '' : '"' + String(value).replace(/"/g, '""') + '"'
  return [
    headers.map((header) => header.text).join(','),
    ...rows.map((row) => headers.map((header) => cell(row[header.value])).join(','))
  ].join(os.EOL) + os.EOL
}

// The label becomes part of a file name
const safeLabel = (label) =>
  String(label || '').replace(/[^\p{L}\p{N} _-]/gu, ' ').trim().slice(0, 60) || 'report'

router.post('/export/:format/:table', fhirAudit.recordResponse('export', {
  description: (req) => `${req.params.table} as ${req.params.format}`
}), safely(async (req, res) => {
  const table = await tableOf(req.user, req.params.table)
  const { headers, selected, query, sort } = req.body
  const areObjects = (list) => Array.isArray(list) && list.every((x) => x && typeof x === 'object')
  if (!areObjects(headers) || (selected && !areObjects(selected))) {
    throw new BadRequest('The columns or the rows to export are missing.')
  }
  let rows = selected
  if (!rows || !rows.length) {
    const { where, values } = buildWhere(table, query, req.user)
    rows = await select(`select * from ${quote(table.name)}${where}${buildOrder(table, sort)}`, values)
  }
  const folder = `${__dirname}/../tmp`
  fs.mkdirSync(folder, { recursive: true })
  const fileName = `${folder}/${safeLabel(req.body.label)}-${nanoid(10)}.csv`
  fs.writeFileSync(fileName, toCSV(headers, rows))
  res.download(fileName)
  // Remove the file after 4 minutes
  setTimeout(() => fs.rm(fileName, { force: true }, () => {}), 240000)
}))

// When each report was last refreshed, for the "Manage report" page
router.post(`/reportData/${SYNC_TABLE}`, safely(async (req, res) => {
  if (!reportAccess.canManageReports(req.user)) {
    return res.status(403).json(outcomes.DENIED)
  }
  res.json(await select(`select * from ${quote(SYNC_TABLE)}`))
}))

router.post('/reportData/:table/:operation?', safely(async (req, res) => {
  const table = await tableOf(req.user, req.params.table)
  const { limit, offset, sort, reportOptions } = req.body
  const { where, values } = buildWhere(
    table, req.body, req.user, reportOptions?.locationBasedConstraint
  )
  if (req.params.operation === 'count') {
    return res.json(await select(`select count(*) as count from ${quote(table.name)}${where}`, values))
  }
  if (req.params.operation) {
    throw new BadRequest('Unknown operation.')
  }
  let sql = `select * from ${quote(table.name)}${where}${buildOrder(table, sort)}`
  if (limit) {
    sql += ` limit ${wholeNumber(limit)}`
    if (offset) {
      sql += ` offset ${wholeNumber(offset)}`
    }
  }
  res.json(await select(sql, values))
}))

/**
 * The numbers of a chart, for the data visualizer.
 * fields with one name: how many records each value has.
 * fields with two names: the same for each pair of values, with a 0 for pairs
 * that do not exist, because a chart needs every series in every category.
 */
router.post('/chart/:table', safely(async (req, res) => {
  const table = await tableOf(req.user, req.params.table)
  const { fields, query } = req.body
  if (!Array.isArray(fields) || ![1, 2].includes(fields.length)) {
    throw new BadRequest('A chart needs one or two fields.')
  }
  // A chart of all areas would show a limited user more than the report does
  const { where, values } = buildWhere(table, query?.bool || query, req.user, true)
  const from = `from ${quote(table.name)}${where || ' where 1=1'}`
  const [x, y] = fields.map((field) => columnOf(table, field))
  let sql = `select ${x}, count(*) as count ${from} and ${x} is not null group by ${x} order by ${x}`
  if (y) {
    sql = `select a.${x}, b.${y}, coalesce(c.count, 0) as count` +
      ` from (select distinct ${x} ${from} and ${x} is not null) a` +
      ` cross join (select distinct ${y} ${from} and ${y} is not null) b` +
      ` left join (select ${x} as x, ${y} as y, count(*) as count ${from} group by ${x}, ${y}) c` +
      ` on a.${x} = c.x and b.${y} = c.y order by a.${x}, b.${y}`
  }
  const rows = await select(`${sql} limit ${MAX_CHART_ROWS + 1}`, values)
  if (rows.length > MAX_CHART_ROWS) {
    throw new BadRequest('This chart has too many values. Add a filter or use other fields.')
  }
  res.json(rows)
}))

router.get('/populateFilter/:table/:field', safely(async (req, res) => {
  const table = await tableOf(req.user, pluralize(req.params.table))
  const column = columnOf(table, req.params.field)
  // The list must not show values from outside the user's own area
  const { where, values } = buildWhere(table, {}, req.user)
  res.json(await select(`select distinct ${column} from ${quote(table.name)}${where}`, values))
}))

module.exports = router
