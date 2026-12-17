/**
 * Password secrets on accounts (Person): the hash, salt, reset token, OTP
 * and e-mail confirmation. They are never sent to the browser, and a record
 * saved back without them keeps the stored ones.
 *
 * Kept for the browser: passwordChanged and passwordChangedAt.
 */
const SD = 'http://ihris.org/fhir/StructureDefinition/'
const PASSWORD = SD + 'ihris-password'
// Whole extensions that are secret (same list as routes/audit.js)
const SECRET_EXTENSIONS = /ihris-user-otp|ihris-email-confirmation|resetPassword/i
// Parts of ihris-password that are secret
const SECRET_PARTS = ['password', 'salt', 'resetPasswordToken', 'resetPasswordExpiry']

const isPerson = (resource) => resource && typeof resource === 'object' && resource.resourceType === 'Person'

/** Returns a copy of one Person without the secrets. */
const stripPerson = (person) => {
  if (!Array.isArray(person.extension)) return person
  const extension = person.extension
    .filter((ext) => !(ext && SECRET_EXTENSIONS.test(String(ext.url))))
    .map((ext) => (ext && ext.url === PASSWORD && Array.isArray(ext.extension))
      ? { ...ext, extension: ext.extension.filter((part) => !(part && SECRET_PARTS.includes(part.url))) }
      : ext)
  return { ...person, extension }
}

/** Returns a resource or bundle (search, _include, history) without the secrets. */
const strip = (body) => {
  if (!body || typeof body !== 'object') return body
  if (isPerson(body)) return stripPerson(body)
  if (body.resourceType === 'Bundle' && Array.isArray(body.entry)
    && body.entry.some((entry) => entry && isPerson(entry.resource))) {
    return {
      ...body,
      entry: body.entry.map((entry) => (entry && isPerson(entry.resource))
        ? { ...entry, resource: stripPerson(entry.resource) } : entry)
    }
  }
  return body
}

/**
 * Puts back the stored secrets that an incoming Person does not carry, in
 * place. A new password (a password part) replaces the stored one.
 */
const keep = (incoming, stored) => {
  if (!isPerson(incoming) || !isPerson(stored) || !Array.isArray(stored.extension)) return incoming
  if (!Array.isArray(incoming.extension)) incoming.extension = []
  for (const ext of stored.extension) {
    if (!ext) continue
    if (SECRET_EXTENSIONS.test(String(ext.url))) {
      if (!incoming.extension.some((e) => e && e.url === ext.url)) incoming.extension.push(ext)
      continue
    }
    if (ext.url !== PASSWORD || !Array.isArray(ext.extension)) continue
    const secrets = ext.extension.filter((part) => part && SECRET_PARTS.includes(part.url))
    if (!secrets.length) continue
    let mine = incoming.extension.find((e) => e && e.url === PASSWORD)
    if (!mine) {
      incoming.extension.push({ url: PASSWORD, extension: ext.extension })
      continue
    }
    if (!Array.isArray(mine.extension)) mine.extension = []
    // A new password was set: keep it as sent
    if (mine.extension.some((part) => part && part.url === 'password')) continue
    mine.extension.push(...secrets)
  }
  return incoming
}

module.exports = { strip, keep }
