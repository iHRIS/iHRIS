'use strict'
/**
 * Who may give roles, manage accounts, and change roles and tasks.
 *
 * Used where a user's request saves or deletes records: /fhir (POST, PUT,
 * DELETE) and forms (routes/questionnaire.js). Server code that sets a fixed
 * role on purpose (sign-up, job offers) saves directly and is not affected.
 *
 * Rules, except for full administrators:
 * - Giving or removing a role needs the task special / special /
 *   assign-role-<role ID>, for example assign-role-ls-self-service.
 * - Changing or deleting an account needs that task for every role the account
 *   has now and will have, so that nobody can take over an account (e-mail,
 *   password) with a role they may not give, such as an administrator's.
 * - Nobody changes their own role.
 * - Creating, changing or deleting a role or task needs special / special /
 *   roles (ihris-task-roles), the task of the roles app.
 */
const accountSecrets = require('./accountSecrets')
const fhirAxios = require('./fhir/fhirAxios')

const SD = 'http://ihris.org/fhir/StructureDefinition/'
const ROLE_EXT = SD + 'ihris-assign-role'
const KINDS = { role: SD + 'ihris-role', task: SD + 'ihris-task' }
const RESOURCE_CODES = 'http://ihris.org/fhir/CodeSystem/ihris-resource-codesystem'

const isAdmin = (user) => !!user && !!user.hasPermissionByName && user.hasPermissionByName('*', '*') === true

const rolesOf = (person) => {
  if (!person || person.resourceType !== 'Person') return []
  return [...new Set([].concat(person.extension || [])
    .filter((e) => e && e.url === ROLE_EXT)
    .map((e) => String((e.valueReference && e.valueReference.reference) || '').replace(/^Basic\//, ''))
    .filter(Boolean))]
}

// A role or task, by profile or by code: the sender controls both, so either counts
const isRoleOrTask = (resource) => {
  if (!resource || resource.resourceType !== 'Basic') return false
  // Some forms send a single value instead of a list
  const list = (v) => (v === undefined || v === null ? [] : [].concat(v))
  const profiles = list(resource.meta && resource.meta.profile).map(String)
  if (profiles.some((p) => p.split('|')[0] === KINDS.role || p.split('|')[0] === KINDS.task)) return true
  const codes = list(resource.code && resource.code.coding)
  return codes.some((c) => c && c.system === RESOURCE_CODES && (c.code === 'role' || c.code === 'task'))
}

const mayGive = (user, role) => user.hasPermissionByName('special', 'special', 'assign-role-' + role) === true

/**
 * Why this change is refused, or null when it is allowed.
 * resource: what will be saved (null for a deletion); previous: the stored record or null.
 */
const refusal = (user, resource, previous) => {
  if (!user || isAdmin(user)) return null
  if (isRoleOrTask(resource) || isRoleOrTask(previous)) {
    if (user.hasPermissionByName('special', 'special', 'roles') !== true) {
      return 'Changing roles and tasks needs the roles task'
    }
  }
  const person = [resource, previous].find((r) => r && r.resourceType === 'Person')
  if (!person) return null
  const before = rolesOf(previous)
  const after = rolesOf(resource)
  const changed = before.length !== after.length || before.some((r) => !after.includes(r))
  const ownId = user.resource && user.resource.id
  if (ownId && person.id === ownId) {
    return changed ? 'You cannot change your own role' : null
  }
  for (const role of new Set([...before, ...after])) {
    if (!mayGive(user, role)) return 'You may not manage accounts with the role ' + role
  }
  return null
}

const needsStored = (type) => type === 'Person' || type === 'Basic'

/** The stored record, or null when there is none */
const stored = async (type, id) => {
  if (!id || !needsStored(type)) return null
  try {
    return await fhirAxios.read(type, id)
  } catch (err) {
    if (err.response && err.response.status === 404) return null
    if (err.response && err.response.status === 410) return null
    throw err
  }
}

/** Checks every Person, role and task in a form's bundle. Returns a refusal or null.
 *  Accounts saved without their password keep the stored one (also for admins). */
const bundleRefusal = async (user, bundle) => {
  if (!user) return null
  const admin = isAdmin(user)
  for (const entry of (bundle && bundle.entry) || []) {
    const method = String((entry && entry.request && entry.request.method) || '').toUpperCase()
    if (admin && !(method === 'PUT' && entry.resource && entry.resource.resourceType === 'Person')) continue
    if (method === 'DELETE') {
      const [type, id] = String(entry.request.url || '').split('?')[0].split('/')
      const why = refusal(user, null, await stored(type, id))
      if (why) return why
      continue
    }
    const resource = entry && entry.resource
    if (!resource || !needsStored(resource.resourceType)) continue
    const id = method === 'POST' ? null : resource.id
    const previous = await stored(resource.resourceType, id)
    // An account saved without its password keeps the stored one
    if (method === 'PUT') accountSecrets.keep(resource, previous)
    if (admin) continue
    const why = refusal(user, resource, previous)
    if (why) return why
  }
  return null
}

module.exports = { refusal, bundleRefusal, stored, rolesOf, isRoleOrTask, needsStored }
