/*
 * Typed passwords must never be stored in a saved form.
 *
 * After a form's records are saved, iHRIS also saves the form itself (the
 * QuestionnaireResponse) as it was sent. Forms that create a user or change a
 * password used to be stored with the typed passwords in readable text, and
 * in December 2026 an attacker downloaded them. This module removes those
 * answers before the form is saved. tools/removeFormPasswords.js uses the same
 * rules to clean forms that were saved before.
 *
 * A field is a password field when, in the form's definition (Questionnaire):
 *   - its linkId ends with "#password" (iHRIS draws it as a password box), or
 *   - it is defined on one of the password extensions below.
 * iHRIS removes the "#password" part when it builds the page, so the browser
 * sends only "Person.extension[4]". That is why the definition is needed.
 */
// Loaded only when used, so tools/removeFormPasswords.js can use the rules
// without starting iHRIS
const nconf = () => require('../config')
const logger = () => require('../../winston')

const PASSWORD_EXTENSIONS = /extension:(initial-password|confirm-initial-password|old-password|ihris-password)\b/
const CACHE_MS = 5 * 60 * 1000
const cache = new Map()

const baseOf = (linkId) => String(linkId || '').split('#')[0]

/** The linkIds (without "#...") of the password fields of a Questionnaire. */
const passwordFields = (questionnaire) => {
  const fields = new Set()
  const walk = (items) => {
    for (const item of items || []) {
      const linkId = String(item.linkId || '')
      if (/#password$/i.test(linkId) || PASSWORD_EXTENSIONS.test(String(item.definition || ''))) {
        fields.add(baseOf(linkId))
      }
      walk(item.item)
    }
  }
  walk(questionnaire && questionnaire.item)
  return fields
}

/**
 * Removes the answers of password fields from the items of a
 * QuestionnaireResponse, at any depth. Returns how many were removed.
 */
const removeAnswers = (items, fields) => {
  let removed = 0
  for (const item of items || []) {
    const linkId = String(item.linkId || '')
    if (item.answer && (fields.has(baseOf(linkId)) || /#password$/i.test(linkId))) {
      delete item.answer
      removed++
    }
    removed += removeAnswers(item.item, fields)
    for (const answer of item.answer || []) removed += removeAnswers(answer.item, fields)
  }
  return removed
}

/** The Questionnaire a form was made from, cached for a few minutes. */
const questionnaireOf = async (url) => {
  const hit = cache.get(url)
  if (hit && hit.until > Date.now()) return hit.questionnaire
  const fhirAxios = nconf().fhirAxios
  let questionnaire = null
  const found = await fhirAxios.search('Questionnaire', { url })
  if (found && found.entry && found.entry.length) {
    questionnaire = found.entry[0].resource
  } else {
    const id = String(url).split('/').pop()
    if (/^[A-Za-z0-9.-]{1,64}$/.test(id)) {
      questionnaire = await fhirAxios.read('Questionnaire', id).catch(() => null)
    }
  }
  cache.set(url, { questionnaire, until: Date.now() + CACHE_MS })
  return questionnaire
}

/**
 * Removes typed passwords from a QuestionnaireResponse before it is saved.
 * Never fails: if the form's definition cannot be read, fields still marked
 * "#password" are removed and the problem is logged.
 */
const removeFromResponse = async (response) => {
  if (!response || !Array.isArray(response.item)) return 0
  let fields = new Set()
  try {
    if (typeof response.questionnaire === 'string' && response.questionnaire) {
      fields = passwordFields(await questionnaireOf(response.questionnaire))
    }
  } catch (err) {
    logger().error(`Could not read ${response.questionnaire} to remove passwords from the saved form: ${err.message}`)
  }
  return removeAnswers(response.item, fields)
}

module.exports = { passwordFields, removeAnswers, removeFromResponse, PASSWORD_EXTENSIONS }
