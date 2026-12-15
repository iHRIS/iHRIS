const nconf = require('../config')
const logger = require('../../winston')
const fhirAxios = require('./fhirAxios')

const AUDIT_TEMPLATE = {
  resourceType: "AuditEvent",
  meta: {
    profile: ["http://ihris.org/fhir/StructureDefinition/ihris-auditevent"]
  },
  type: {
    system: "http://terminology.hl7.org/CodeSystem/audit-event-type",
    code: "rest"
  },
  subtype: [
  ],
  action: "E",
  recorded: "",
  outcome: "0",
  agent: [],
  source: {
    observer: {
      identifier: {
        value: "urn:oid:2.16.840.1.113883.3.9049.1"
      }
    },
    type: [ {
      system: "http://terminology.hl7.org/CodeSystem/security-source-type",
      code: "3"
    } ]
  },
  entity: []
}

// Our own actions, for what the FHIR REST codes do not cover
const ACTIONS = "http://ihris.org/fhir/CodeSystem/ihris-audit-action"
const REST = "http://hl7.org/fhir/restful-interaction"
const USER_SYSTEM = "http://ihris.org/fhir/user"
const RESOURCE_SYSTEM = "http://ihris.org/fhir/resource"

// The record is given as an identifier, such as "Basic/1/_history/2", not as a
// reference. The FHIR server refuses to delete a record that an AuditEvent
// refers to, and refuses a reference to a record that does not exist yet.
const whatOf = (reference) => ({ identifier: { system: RESOURCE_SYSTEM, value: reference } })
// The record without its version, such as "Basic/1", in entity.name: unlike
// identifiers, it can be searched (entity-name:exact=Basic/1, or the prefix
// "Basic/" for every Basic record)
const recordOf = (reference) => String(reference).split("/_history/")[0]
const CODES = {
  create: { system: REST, display: "create", action: "C" },
  update: { system: REST, display: "update", action: "U" },
  delete: { system: REST, display: "delete", action: "D" },
  signup: { system: ACTIONS, display: "Sign-up", action: "C" },
  "password-reset-request": { system: ACTIONS, display: "Password reset request", action: "E" },
  "password-reset": { system: ACTIONS, display: "Password reset", action: "U" },
  "password-change": { system: ACTIONS, display: "Password change", action: "U" },
  token: { system: ACTIONS, display: "API token", action: "E" },
  "role-change": { system: ACTIONS, display: "Role or task change", action: "U" },
  translation: { system: ACTIONS, display: "Translation change", action: "U" },
  export: { system: ACTIONS, display: "Report export", action: "R" },
  report: { system: ACTIONS, display: "Report access", action: "R" },
  "app-install": { system: ACTIONS, display: "App install", action: "C" },
  "app-uninstall": { system: ACTIONS, display: "App removal", action: "D" },
}

// The FHIR server refuses empty strings, objects and arrays
// A failed save used to store the whole record, with password hashes and the
// answers of password forms. Only say which record it was
const describeResource = (resource) =>
  resource && resource.resourceType
    ? resource.resourceType + "/" + (resource.id || "(new)")
    : "?"

const withoutEmpty = (value) => {
  if (Array.isArray(value)) {
    const list = value.map(withoutEmpty).filter((v) => v !== undefined)
    return list.length ? list : undefined
  }
  if (value && typeof value === "object") {
    const out = {}
    for (const [key, v] of Object.entries(value)) {
      const clean = withoutEmpty(v)
      if (clean !== undefined) out[key] = clean
    }
    return Object.keys(out).length ? out : undefined
  }
  return value === "" || value === null || value === undefined ? undefined : value
}

// The address without its query, which can hold tokens
const requestPath = (req) => String(req.originalUrl || req.url || "").split("?")[0]

const errorText = (err) => {
  if (!err) return "Unknown error"
  if (typeof err === "string") return err
  return err.message || String(err)
}

// Refused requests are recorded once a minute per user and address, so
// that someone trying many times cannot fill the server with records
const lastRefused = new Map()
const recentlyRefused = (key) => {
  const now = Date.now()
  if (lastRefused.size > 10000) lastRefused.clear()
  const last = lastRefused.get(key)
  lastRefused.set(key, now)
  return last && now - last < 60 * 1000
}

const fhirAudit = {

  save: (audit) => {
    audit = withoutEmpty(audit)
    fhirAxios.create(audit).then( (response) => {
    } ).catch( (err) => {
      // The FHIR server's reason, and what the event was about
      const issues = (err.response && err.response.data && err.response.data.issue) || []
      const reason = issues.map((issue) => issue.diagnostics).filter(Boolean).join("; ")
      const subtype = audit && audit.subtype && audit.subtype[0]
      logger.error("Failed to create audit trail: " + err.message + (reason ? " - " + reason : "") +
        " (" + ((subtype && subtype.code) || "?") + ", " + JSON.stringify((audit && audit.entity) || []) + ")")
    } )
  },

  audit: () => {
    let audit = JSON.parse(JSON.stringify(AUDIT_TEMPLATE))
    let now = new Date()
    audit.recorded = now.toISOString()
    if ( nconf.get("audit:observer") ) {
      delete audit.source.observer.identifier
      audit.source.observer.reference = nconf.get("audit:observer")
    }

    return audit
  },

  getAgent: (user, ip, email) => {
    let agent = {
      altId: "",
      name: "",
      requestor: true,
      // FHIR does not allow a Person reference here, so the account is
      // given as an identifier: system USER_SYSTEM, value "Person/<id>"
      who: user && user.resource && user.resource.id && user.resource.resourceType === "Person"
        ? { identifier: { system: USER_SYSTEM, value: "Person/" + user.resource.id } }
        : undefined,
      network: {
        // "::ffff:1.2.3.4" is how Node shows an IPv4 address
        address: String(ip || "?").replace(/^::ffff:/, ""),
        type: "2"
      }
    }
    try {
    agent.altId = user.resource.telecom[0].value
    } catch(err) {
      if ( user && user.resource && user.resource.telecom ) {
        agent.altId = JSON.stringify(user.resource.telecom)
      } else {
        agent.altId = email || "?"
      }
    }
    try {
      agent.name = user.resource.name[0].text
    } catch(err) {
      if ( user && user.resource && user.resource.name ) {
        agent.name = JSON.stringify(user.resource.name)
      } else {
        agent.name = ""
      }
    }

    return agent
  },

  startup: () => {
    let startupAudit = fhirAudit.audit()
    startupAudit.type = {
      system: "http://dicom.nema.org/resources/ontology/DCM",
      code: "110100"
    }
    startupAudit.agent.push( {
      requestor: false,
    } )
    startupAudit.subtype.push( {
      system: "http://dicom.nema.org/resources/ontology/DCM",
      code: "110120",
      display: "Application Start"
    } )
    fhirAudit.save(startupAudit)
  },

  login: (user, ip, success, email, method) => {
    let loginAudit = fhirAudit.audit()
    if (method) {
      loginAudit.entity.push({ description: method })
    }
    loginAudit.type = {
      system: "http://dicom.nema.org/resources/ontology/DCM",
      code: "110100"
    }
    if ( !success ) {
      loginAudit.outcome = "4"
    }
    loginAudit.subtype.push( {
      system: "http://dicom.nema.org/resources/ontology/DCM",
      code: "110122",
      display: "Login"
    } )
    loginAudit.agent.push( fhirAudit.getAgent( user, ip, email ) )
    fhirAudit.save(loginAudit)
  },

  /**
   * Records one action.
   * code: a key of CODES. what: a reference such as "Person/1/_history/2".
   * description: a short text for people. Never put a whole record, a
   * password or a token in it.
   */
  record: (req, { code, what, description, success = true, error, email } = {}) => {
    const kind = CODES[code]
    if (!kind) {
      logger.error("Unknown audit code " + code)
      return
    }
    const audit = fhirAudit.audit()
    audit.action = kind.action
    audit.subtype.push({ system: kind.system, code, display: kind.display })
    if (!success) {
      audit.outcome = "4"
      audit.outcomeDesc = errorText(error)
    }
    audit.agent.push(fhirAudit.getAgent(req.user, req.ip, email))
    audit.entity.push({
      what: what ? whatOf(what) : undefined,
      name: what ? recordOf(what) : undefined,
      description,
      detail: [{ type: "request", valueString: req.method + " " + requestPath(req) }]
    })
    fhirAudit.save(audit)
  },

  /**
   * Express middleware: records the action when the answer is sent.
   * Options, all optional:
   *   what(req, body)        the record, from the request or the answer
   *   description(req, body) a short text
   *   email(req)             who asked, when they are not logged in
   *   failuresOnly           record only refused or failed requests
   */
  recordResponse: (code, options = {}) => (req, res, next) => {
    let body
    const json = res.json
    res.json = function (data) {
      body = data
      return json.apply(this, arguments)
    }
    res.on("finish", () => {
      try {
        const success = res.statusCode < 400
        if (success && options.failuresOnly) return
        if (!success && [401, 403].includes(res.statusCode)) {
          const who = req.user && req.user.resource && req.user.resource.id
          if (recentlyRefused(`${who || req.ip} ${req.method} ${requestPath(req)}`)) return
        }
        const outcome = body && body.resourceType === "OperationOutcome" && body.issue && body.issue[0]
        fhirAudit.record(req, {
          code,
          success,
          what: options.what ? options.what(req, body) : undefined,
          description: options.description ? options.description(req, body) : undefined,
          email: options.email ? options.email(req) : undefined,
          error: success ? undefined : (res.statusCode === 401 || res.statusCode === 403 ? "Refused (" + res.statusCode + ")" : "Failed (" + res.statusCode + ")") +
            (outcome && outcome.diagnostics ? ": " + String(outcome.diagnostics).slice(0, 200) : "")
        })
      } catch (err) {
        logger.error("Failed to record audit: " + err.message)
      }
    })
    next()
  },

  logout: (user, ip) => {
    let logoutAudit = fhirAudit.audit()
    logoutAudit.type = {
      system: "http://dicom.nema.org/resources/ontology/DCM",
      code: "110100"
    }
    logoutAudit.subtype.push( {
      system: "http://dicom.nema.org/resources/ontology/DCM",
      code: "110123",
      display: "Logout"
    } )
    logoutAudit.agent.push( fhirAudit.getAgent( user, ip ) )
    fhirAudit.save(logoutAudit)
  },

  create: (user, ip, what, success, detail) => {
    let createAudit = fhirAudit.audit()
    createAudit.agent.push( fhirAudit.getAgent( user, ip ) )
    if ( !success ) {
      createAudit.outcome = "4"
    }
    createAudit.subtype.push( {
      system: "http://hl7.org/fhir/restful-interaction",
      code: "create",
      display: "create"
    } )
    createAudit.action = "C"
    if ( what ) {
      createAudit.entity.push( {
        what: whatOf(what),
        name: recordOf(what)
      } )
    }
    if ( detail ) {
      createAudit.entity.push( {
        detail: [
          {
            type: "resource",
            valueString: describeResource(detail.resource)
          },
          {
            type: "error",
            valueString: errorText(detail.err)
          }
        ]
      } )
    }
    fhirAudit.save(createAudit)
  },

  update: (user, ip, what, success, detail) => {
    let updateAudit = fhirAudit.audit()
    updateAudit.agent.push( fhirAudit.getAgent( user, ip ) )
    if ( !success ) {
      updateAudit.outcome = "4"
    }
    updateAudit.subtype.push( {
      system: "http://hl7.org/fhir/restful-interaction",
      code: "update",
      display: "update"
    } )
    updateAudit.action = "U"
    if ( what ) {
      updateAudit.entity.push( {
        what: whatOf(what),
        name: recordOf(what)
      } )
    }
    if ( detail ) {
      updateAudit.entity.push( {
        detail: [
          {
            type: "resource",
            valueString: describeResource(detail.resource)
          },
          {
            type: "error",
            valueString: errorText(detail.err)
          }
        ]
      } )
    }
    fhirAudit.save(updateAudit)
  },

  patch: (user, ip, what, success, detail) => {
    let updateAudit = fhirAudit.audit()
    updateAudit.agent.push( fhirAudit.getAgent( user, ip ) )
    if ( !success ) {
      updateAudit.outcome = "4"
    }
    updateAudit.subtype.push( {
      system: "http://hl7.org/fhir/restful-interaction",
      code: "patch",
      display: "patch"
    } )
    updateAudit.action = "U"
    if ( what ) {
      updateAudit.entity.push( {
        what: whatOf(what),
        name: recordOf(what)
      } )
    }
    if ( detail ) {
      let details = []
      if ( detail.resource ) {
        details.push( {
            type: "resource",
            valueString: describeResource(detail.resource)
        } )
      }
      if ( detail.err ) {
        details.push( {
            type: "error",
            valueString: errorText(detail.err)
        } )
      }
      if ( detail.code ) {
        details.push( {
            type: "code",
            valueString: detail.code
        } )
      }
      updateAudit.entity.push( { detail: details } )
    }
    fhirAudit.save(updateAudit)
  },
}


fhirAudit.CODES = CODES
fhirAudit.USER_SYSTEM = USER_SYSTEM
fhirAudit.RESOURCE_SYSTEM = RESOURCE_SYSTEM
module.exports = fhirAudit
