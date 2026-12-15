const express = require('express')
const router = express.Router()
const ihrissmartrequire = require("ihrissmartrequire")
const nconf = ihrissmartrequire('modules/config')
const fhirAxios = nconf.fhirAxios
const outcomes = ihrissmartrequire('config/operationOutcomes')
const logger = require("../../../winston")

/*
 * SECURITY - please read before changing anything here.
 *
 * These addresses are used only by the Task and Role app. They save roles
 * and tasks with the server's own account, so they must check everything:
 *   - Every address needs the task "special" on "special" with the instance
 *     "roles" (ihris-task-roles). Administrators always have it. In December
 *     2026 any logged-in user could use them, and they saved any record they
 *     were sent, so anyone could make themselves an administrator.
 *   - Only roles (saveRole, updateRole) and tasks (saveTask) are saved.
 *     Never save what the browser sends without checking its type and
 *     profile, and never let them replace a record of another kind.
 *   - Do not add an address without these checks.
 */
const TASK = 'roles'
const PROFILE = 'http://ihris.org/fhir/StructureDefinition/'
const ROLE = PROFILE + 'ihris-role'
const TASK_PROFILE = PROFILE + 'ihris-task'
const MAX_ENTRIES = 1000
const ID = /^[A-Za-z0-9.-]{1,64}$/

const mayManage = (user) =>
  !!user && !!user.hasPermissionByName &&
  user.hasPermissionByName('special', 'special', TASK) === true

router.use((req, res, next) => {
  if (!req.user || (req.user.resource && req.user.resource.id === 'ihris-user-loggedout')) {
    return res.status(401).json(outcomes.NOTLOGGEDIN)
  }
  if (!mayManage(req.user)) {
    const who = 'Person/' + (req.user.resource && req.user.resource.id)
    logger.error(`${req.method} /taskAndRole${req.path} refused for ${who}. It needs the task special "${TASK}".`)
    return res.status(403).json(outcomes.DENIED)
  }
  next()
})

class BadRequest extends Error {}
class Conflict extends Error {}

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/** Checks that "resource" is a Basic with exactly this profile. */
const checkKind = (resource, profile, what) => {
  if (!isObject(resource) || resource.resourceType !== 'Basic') {
    throw new BadRequest(`Only ${what}s can be saved here.`)
  }
  const profiles = resource.meta && resource.meta.profile
  if (!Array.isArray(profiles) || profiles.length !== 1 || profiles[0] !== profile) {
    throw new BadRequest(`Only ${what}s can be saved here.`)
  }
  if (resource.id !== undefined && (typeof resource.id !== 'string' || !ID.test(resource.id))) {
    throw new BadRequest('The ID is not valid.')
  }
}

const hasProfile = (resource, profile) =>
  !!(resource && resource.meta && Array.isArray(resource.meta.profile) && resource.meta.profile.includes(profile))

/** The stored record, or null when there is none. */
const stored = async (id) => {
  try {
    return await fhirAxios.read('Basic', id)
  } catch (err) {
    const status = err.response && err.response.status
    if (status === 404 || status === 410) return null
    throw err
  }
}

/** A record may be replaced only by one of the same kind. */
const checkStored = async (id, profile, what) => {
  const old = await stored(id)
  if (old && !hasProfile(old, profile)) {
    throw new Conflict(`Basic/${id} is not a ${what}, so it cannot be replaced.`)
  }
  return old
}

const fail = (res, err) => {
  if (err instanceof BadRequest || err instanceof Conflict) {
    const outcome = JSON.parse(JSON.stringify(outcomes.ERROR))
    outcome.issue[0].diagnostics = err.message
    return res.status(err instanceof BadRequest ? 400 : 409).json(outcome)
  }
  // Do not send the FHIR server's request details to the browser
  logger.error('Task and Role: ' + ((err.response && JSON.stringify(err.response.data)) || err.message))
  return res.status(500).json(outcomes.ERROR)
}

// An error in an async route would otherwise stop iHRIS
const safely = (handler) => (req, res) => Promise.resolve(handler(req, res)).catch((err) => fail(res, err))

router.post("/saveTask", safely(async (req, res) => {
  const bundle = req.body
  if (!isObject(bundle) || bundle.resourceType !== 'Bundle' || !['transaction', 'batch'].includes(bundle.type)) {
    throw new BadRequest('Send a transaction or batch Bundle of tasks.')
  }
  if (!Array.isArray(bundle.entry) || bundle.entry.length === 0 || bundle.entry.length > MAX_ENTRIES) {
    throw new BadRequest(`Send between 1 and ${MAX_ENTRIES} tasks.`)
  }
  const ids = new Set()
  for (const entry of bundle.entry) {
    if (!isObject(entry) || !isObject(entry.request)) throw new BadRequest('Every entry needs a request.')
    checkKind(entry.resource, TASK_PROFILE, 'task')
    const { method, url } = entry.request
    if (method === 'POST' && url === 'Basic' && entry.resource.id === undefined) continue
    const match = method === 'PUT' && typeof url === 'string' && url.match(/^Basic\/([A-Za-z0-9.-]{1,64})$/)
    if (!match || (entry.resource.id !== undefined && entry.resource.id !== match[1])) {
      throw new BadRequest('Every entry must be "PUT Basic/<id>" or "POST Basic".')
    }
    ids.add(match[1])
  }
  for (const id of ids) await checkStored(id, TASK_PROFILE, 'task')
  const results = await fhirAxios.create(bundle)
  return res.status(201).json(results)
}))

router.post("/saveRole", safely(async (req, res) => {
  checkKind(req.body, ROLE, 'role')
  if (req.body.id !== undefined) throw new BadRequest('A new role cannot have an ID. Use updateRole.')
  const results = await fhirAxios.create(req.body)
  return res.status(201).json(results)
}))

router.put("/updateRole", safely(async (req, res) => {
  checkKind(req.body, ROLE, 'role')
  if (req.body.id === undefined) throw new BadRequest('The role needs an ID.')
  const old = await checkStored(req.body.id, ROLE, 'role')
  if (!old) throw new BadRequest(`Role Basic/${req.body.id} does not exist.`)
  const results = await fhirAxios.update(req.body)
  return res.status(201).json(results)
}))

module.exports = router;
