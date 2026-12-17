const express = require('express')
const router = express.Router()
const nconf = require('../modules/config')
const user = require('../modules/user')
const winston = require('winston')
const tokenAuth = require('../modules/tokenAuth')
const crypto = require('crypto')
const fhirAxios = nconf.fhirAxios
const fhirAudit = require('../modules/fhir/fhirAudit')
const sendEmail = require('../modules/sendEmail')
const rateLimit = require('../modules/rateLimit')
const passwordHash = require('../modules/passwordHash')
const clientUrl = nconf.get('auth:CLIENT_URL')

const passport = require('passport')
const logger = require("fhir2es/winston");
const {v4: uuidv4} = require("uuid");
const GoogleStrategy = require('passport-google-oauth20').Strategy
const LocalStrategy = require('passport-local').Strategy
const CustomStrategy = require('passport-custom').Strategy

const defaultUser = nconf.get("user:loggedout") || "ihris-user-loggedout"

/*
 * Wrong passwords are counted per account (the e-mail typed), from any
 * address. After 10 within 15 minutes the account refuses password logins
 * and API tokens for 15 minutes, even with the right password. A successful
 * login, or a password set with an e-mailed link, clears the count. nginx
 * limits each address as well. Settings auth:limits:login:perEmail,
 * :emailMinutes and :lockMinutes. Kept in memory: a restart clears it.
 */
const loginLimit = rateLimit.failures('login', { perEmail: 10, emailMinutes: 15, lockMinutes: 15 })
const minutes = (n) => n + (n === 1 ? ' minute' : ' minutes')
const lockedReply = (email) => ({ ok: false, locked: true,
  message: `Too many failed attempts for this account. Try again in ${minutes(loginLimit.minutesLeft(email))}.` })
const wrongPassword = (email, ip) => {
  if (loginLimit.fail(email)) {
    logger.warn(`Login locked for ${minutes(loginLimit.minutesLeft(email))} after repeated wrong passwords: ${String(email).slice(0, 254)} (last from ${ip})`)
  }
}

passport.use(new GoogleStrategy(
    {
      clientID: nconf.get("auth:google:clientId") || "not set",
      clientSecret: nconf.get("auth:google:clientSecret") || "not set",
      callbackURL: "http://localhost:8080/auth/google/callback",
      passReqToCallback: true
    },
    (req, accessToken, refreshToken, profile, done) => {

      user.lookupByProvider('google', profile.id).then((userObj) => {
        if (userObj && userObj.resource.active === false) {
          fhirAudit.login(userObj, req.ip, false, undefined, 'Google (account not active)')
          return done(null, false)
        }
        if (userObj) {
          fhirAudit.login(userObj, req.ip, true)
          done(null, userObj)
        } else {
          winston.debug(profile.id + " not found in current users, checking by email.")
          let email = profile.emails.find(em => em.verified === true)
          if (email && email.value) {
            user.lookupByEmail(email.value).then((userObj) => {
              if (!userObj || userObj.resource.active === false) {
                fhirAudit.login(userObj || {}, req.ip, false, email.value, 'Google (no active account)')
                return done(null, false)
              }
              if (!userObj.resource.identifier) userObj.resource.identifier = []
              userObj.resource.identifier.push({system: 'google', value: profile.id})
              fhirAudit.login(userObj, req.ip, true, email.value)
              userObj.update().then((response) => {
                done(null, userObj)
              }).catch((err) => {
                winston.info("Failed to update user with provider id for google.")
                winston.error(err.message)
                done(null, userObj)
              })
            }).catch((err) => {
              fhirAudit.login({}, req.ip, false, email.value)
              done(err)
            })
          } else {
            winston.info("Couldn't find verified email in profile.")
            fhirAudit.login({}, req.ip, false)
            done(null, false)
          }
        }
      }).catch((err) => {
        fhirAudit.login({}, req.ip, false)
        done(err)
      })
    }
))

passport.use('local', new LocalStrategy({passReqToCallback: true},
    (req, email, password, done) => {
      user.lookupByEmail(email).then(async (userObj) => {
        if (!userObj) {
          // Same work as a real check, so the time taken does not tell
          await user.hashPasswordAsync(password, 'no-account')
          fhirAudit.login(userObj, req.ip, false, email)
          wrongPassword(email, req.ip)
          done(null, false)
        } else {
          // Also upgrades an old hash, before the session is made
          if (await userObj.checkPasswordAsync(password)) {
            if (userObj.resource.active === false) {
              // Same answer as a wrong password; the reason goes to the audit
              fhirAudit.login(userObj, req.ip, false, email, 'Password (account not active)')
              return done(null, false)
            }
            loginLimit.clear(email)
            fhirAudit.login(userObj, req.ip, true, email)
            done(null, userObj)
          } else {
            fhirAudit.login(userObj, req.ip, false, email)
            wrongPassword(email, req.ip)
            done(null, false)
          }
        }
      }).catch((err) => {
        fhirAudit.login({}, req.ip, false, email)
        done(err)
      })
    }
))

passport.use('custom-loggedout', new CustomStrategy(
    (req, done) => {

      fhirAudit.logout(req.user, req.ip, true)
      user.find(defaultUser).then((userObj) => {
        if (!userObj) {
          done(null, false)
        } else {
          done(null, userObj)
        }
      }).catch((err) => {
        done(err)
      })
    }
))

/*
 * SECURITY: the session keeps only the user ID and a password fingerprint.
 * Never put the whole user back in it: a saved copy keeps its roles after
 * they are removed, keeps working after the account is deactivated or the
 * password is reset, and puts password hashes in the session store.
 * See modules/tokenAuth.js ("sessions").
 */
passport.serializeUser((obj, callback) => {
  callback(null, tokenAuth.forSession(obj))
})

passport.deserializeUser((saved, callback) => {
  tokenAuth.fromSession(saved).then((userObj) => {
    // false ends the session: the user sees the login page
    callback(null, userObj)
  }).catch((err) => {
    logger.error('Could not load the session user: ' + err.message)
    callback(err)
  })
})

router.use(passport.initialize())
router.use(passport.session())

router.passport = passport

router.get('/',
    (req, res, next) => {
      if (req.user) {
        res.status(200).json({ok: true})
      } else {
        next()
      }
    },
    passport.authenticate('custom-loggedout', {}),
    (req, res) => {
      if (req.user) {
        res.status(200).json({ok: true})
      } else {
        res.status(200).json({ok: false})
      }
    }
)

router.get('/logout',
    passport.authenticate('custom-loggedout', {}),
    (req, res) => {
      if (req.user) {
        res.status(200).json({ok: true})
      } else {
        res.status(200).json({ok: false})
      }
    }
)

router.get('/google', passport.authenticate('google', {scope: ['email']}))
router.get('/google/callback',
    passport.authenticate('google', {failureRedirect: '/', successRedirect: '/'})
)

/*
 * SECURITY - sign-up, password reset and setting a password with an e-mailed
 * link. Anyone can call these without login. In December 2026 the secret link
 * was also sent back in the reply, so knowing a user's e-mail was enough to
 * take over the account. Please keep these rules:
 *   - The link goes only by e-mail, never in the reply or the log. Its token
 *     is after "#", which browsers do not send, so web server logs do not
 *     record it either; the pages send it in the request body.
 *   - Sign-up and reset give the same reply whatever happened, so they do not
 *     tell who has an account or which staff details are right. The reason
 *     goes to the log and the audit record only.
 *   - Requests are limited per visitor address and per e-mail
 *     (modules/rateLimit.js, settings auth:limits:...).
 *   - A password set with a link must be 8 to 128 characters.
 */
const PASSWORD_EXT = "http://ihris.org/fhir/StructureDefinition/ihris-password"
const FIRST_LOGIN_EXT = "http://ihris.org/fhir/StructureDefinition/ihris-first-time-login"
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const ID = /^[A-Za-z0-9.-]{1,64}$/
const TOKEN = /^[0-9a-f]{128}$/
const resetLimit = rateLimit.create('reset', { perAddress: 5, minutes: 15, perEmail: 3, emailMinutes: 60 })
const signupLimit = rateLimit.create('signup', { perAddress: 5, minutes: 15, perEmail: 3, emailMinutes: 60 })
const linkLimit = rateLimit.create('link', { perAddress: 10, minutes: 15 })
const SIGNUP_REPLY = { ok: true, message: "If your details match a staff record, we have sent an e-mail with a link to set your password." }
const RESET_REPLY = { ok: true, message: "If an account with this e-mail exists, we have sent a link to reset the password." }
const TOO_MANY = { ok: false, message: "Too many requests. Please try again later." }
const BAD_LINK = { ok: false, message: "Invalid or expired password reset link" }

const text = (value) => typeof value === 'string' ? value.trim() : ''
const passwordExtOf = (resource) => (resource.extension || []).find((ext) => ext.url === PASSWORD_EXT)
const partOf = (ext, url) => ext && (ext.extension || []).find((part) => part.url === url)
const setPart = (ext, url, value) => {
  let part = partOf(ext, url)
  if (!part) {
    part = { url }
    ext.extension.push(part)
  }
  part.valueString = value
}
const emailOf = (resource) => ((resource.telecom || []).find((tel) => tel.system === 'email') || {}).value
const tokenHash = (userId, token) => crypto.pbkdf2Sync(userId, token, 1000, 64, 'sha512').toString('hex')

/** Sends an e-mail and logs, without its contents, when it fails. */
const mail = (to, subject, payload, template) =>
  sendEmail(to, subject, payload, template).then((result) => {
    if (result instanceof Error) logger.error(`E-mail "${subject}" could not be sent: ${result.message}`)
  }).catch((err) => logger.error(`E-mail "${subject}" could not be sent: ${err.message}`))

/** Does the sign-up. Returns { user } or { reason } (for the log, not the reply). */
const signup = async (email, employeeNumber, birthDate) => {
  if (await user.lookupByEmail(email)) return { reason: "An account with this e-mail already exists" }
  const found = await fhirAxios.search('Practitioner', {
    "birthDate:exact": birthDate,
    "employeeNumber:exact": employeeNumber
  })
  const matches = ((found && found.entry) || []).map((entry) => entry.resource).filter(Boolean)
  if (matches.length === 0) return { reason: "No staff record with this employee number and birth date" }
  if (matches.length > 1) return { reason: "More than one staff record matches" }
  const practitioner = matches[0]
  const onRecord = emailOf(practitioner)
  if (!onRecord) return { reason: "The staff record has no e-mail" }
  if (onRecord.trim().toLowerCase() !== email.toLowerCase()) return { reason: "The e-mail does not match the staff record" }

  const userId = uuidv4()
  const name = (practitioner.name && practitioner.name[0]) || {}
  const fullName = name.text || [name.family, (name.given || [])[0]].filter(Boolean).join(" ") || email
  const resetToken = crypto.randomBytes(64).toString('hex')
  const person = {
    resourceType: "Person",
    id: userId,
    meta: { profile: ["http://ihris.org/fhir/StructureDefinition/ihris-person-user"] },
    name: [{ use: "official", text: fullName }],
    telecom: [{ system: "email", value: email }],
    extension: [
      { url: "http://ihris.org/fhir/StructureDefinition/ihris-assign-role", valueReference: { reference: "Basic/ihris-role-self" } },
      { url: "http://ihris.org/fhir/StructureDefinition/ihris-user-practitioner", valueReference: { reference: "Practitioner/" + practitioner.id } },
      { url: FIRST_LOGIN_EXT, valueBoolean: true },
      // A random password nobody knows; the user sets their own with the link
      hashPassword(uuidv4(), userId, resetToken)
    ]
  }
  await fhirAxios.create({
    resourceType: "Bundle",
    type: "transaction",
    entry: [{ resource: person, request: { method: "PUT", url: `Person/${userId}` } }]
  })
  await mail(email, `New Account for ${fullName}!`, {
    name: fullName,
    link: `${clientUrl}/change-password#token=${resetToken}&userId=${userId}`
  }, "../emailTemplate/createAccount.handlebars")
  return { user: `Person/${userId}` }
}

router.post("/signup", (req, res) => {
  const email = text(req.body.username)
  const employeeNumber = text(req.body.employeeNumber)
  const birthDate = text(req.body.birthDate)
  if (!EMAIL.test(email) || !employeeNumber || employeeNumber.length > 64 || !DATE.test(birthDate)) {
    return res.status(400).json({ ok: false, message: "Please give your e-mail, employee number and birth date." })
  }
  if (signupLimit.tooMany('address', req.ip) || signupLimit.tooMany('email', email)) {
    fhirAudit.record(req, { code: 'signup', success: false, error: "Too many requests", email })
    return res.status(429).json(TOO_MANY)
  }
  // Answer first, so the time taken does not tell what happened either
  res.status(200).json(SIGNUP_REPLY)
  signup(email, employeeNumber, birthDate).then((result) => {
    if (result.reason) logger.info(`Sign-up not done: ${result.reason}`)
    fhirAudit.record(req, { code: 'signup', what: result.user, success: !result.reason, error: result.reason, email })
  }).catch((err) => {
    logger.error(`Sign-up failed: ${err.message}`)
    fhirAudit.record(req, { code: 'signup', success: false, error: "Error", email })
  })
})

// A locked account is refused before the password is checked
const notLocked = (req, res, next) => {
  const email = typeof req.body?.username === 'string' ? req.body.username : ''
  if (email && loginLimit.locked(email)) {
    fhirAudit.login({}, req.ip, false, email, 'Password (account locked)')
    return res.status(429).json(lockedReply(email))
  }
  next()
}

router.post("/login", notLocked, passport.authenticate('local', {}), (req, res) => {
  res.status(200).json({ ok: true, user: tokenAuth.withoutPasswordData(req.user) })
})

/** Does the reset request. Returns { user } or { user, reason } (for the log). */
const resetRequest = async (email) => {
  const userObj = await user.lookupByEmail(email)
  if (!userObj) return { reason: "No account with this e-mail" }
  const resource = userObj.resource
  const who = "Person/" + resource.id
  if (resource.active === false) return { user: who, reason: "The account is deactivated" }
  const ext = passwordExtOf(resource)
  if (!ext || !Array.isArray(ext.extension)) return { user: who, reason: "The account has no password" }
  const resetToken = crypto.randomBytes(64).toString('hex')
  setPart(ext, "resetPasswordToken", tokenHash(resource.id, resetToken))
  setPart(ext, "resetPasswordExpiry", new Date(Date.now() + (60 * 60 * 1000)).toISOString())
  const saved = await userObj.update()
  const name = (saved && saved.name && saved.name[0] && saved.name[0].text) || email
  await mail(emailOf(resource) || email, "Password Reset Request", {
    name,
    link: `${clientUrl}/reset-password#token=${resetToken}&userId=${resource.id}`
  }, "../emailTemplate/passwordReset.handlebars")
  return { user: who }
}

router.post("/password-reset-request", (req, res) => {
  const email = text(req.body.email)
  if (!EMAIL.test(email)) {
    return res.status(400).json({ ok: false, message: "Please give a valid e-mail address." })
  }
  if (resetLimit.tooMany('address', req.ip) || resetLimit.tooMany('email', email)) {
    fhirAudit.record(req, { code: 'password-reset-request', success: false, error: "Too many requests", email })
    return res.status(429).json(TOO_MANY)
  }
  // Answer first, so the time taken does not tell whether the account exists
  res.status(200).json(RESET_REPLY)
  resetRequest(email).then((result) => {
    if (result.reason) logger.info(`Password reset not sent: ${result.reason}`)
    fhirAudit.record(req, { code: 'password-reset-request', what: result.user, success: !result.reason, error: result.reason, email })
  }).catch((err) => {
    logger.error(`Password reset request failed: ${err.message}`)
    fhirAudit.record(req, { code: 'password-reset-request', success: false, error: "Error", email })
  })
})

/**
 * Sets a new password with the link from an e-mail: /reset-password after a
 * reset request, /change-password after sign-up (first login only).
 */
const setPasswordWithLink = (firstTime) => async (req, res) => {
  if (linkLimit.tooMany('address', req.ip)) return res.status(429).json(TOO_MANY)
  // In the body; links e-mailed before December 2026 put them in the address
  const token = text(req.body.token || req.query.token)
  const userId = text(req.body.userId || req.query.userId)
  const newPassword = req.body.newPassword
  if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ ok: false, message: "The new password must be 8 to 128 characters." })
  }
  if (newPassword !== req.body.confirmPassword) {
    return res.status(400).json({ ok: false, message: "New password and confirm password do not match" })
  }
  if (!TOKEN.test(token) || !ID.test(userId)) return res.status(400).json(BAD_LINK)
  let userObj
  try {
    userObj = await user.find(userId)
  } catch (err) {
    return res.status(400).json(BAD_LINK)
  }
  const resource = userObj.resource
  const ext = passwordExtOf(resource)
  const stored = partOf(ext, "resetPasswordToken")
  const expiry = partOf(ext, "resetPasswordExpiry")
  const firstLogin = (resource.extension || []).find((e) => e.url === FIRST_LOGIN_EXT)
  const given = Buffer.from(tokenHash(userId, token), 'hex')
  const known = Buffer.from(String((stored && stored.valueString) || ''), 'hex')
  if (
    known.length !== given.length || !crypto.timingSafeEqual(known, given) ||
    !expiry || !(new Date(expiry.valueString) > new Date()) ||
    resource.active === false ||
    (firstTime && !(firstLogin && firstLogin.valueBoolean === true))
  ) {
    logger.error(`Password set with an invalid or expired link for Person/${userId}`)
    return res.status(400).json(BAD_LINK)
  }
  const made = await passwordHash.hashAsync(newPassword)
  setPart(ext, "password", made.hash)
  setPart(ext, "salt", made.salt)
  // The link works once
  setPart(ext, "resetPasswordToken", "")
  setPart(ext, "resetPasswordExpiry", "")
  if (firstTime) firstLogin.valueBoolean = false
  const saved = await userObj.update()
  if (emailOf(resource)) loginLimit.clear(emailOf(resource))
  res.status(200).json({ ok: true, message: firstTime ? "Password changed successfully" : "Password reset successfully" })
  const name = (saved && saved.name && saved.name[0] && saved.name[0].text) || ""
  if (emailOf(resource)) {
    mail(emailOf(resource), firstTime ? "Password Changed Successfully" : "Password Reset Successfully", { name },
      firstTime ? "../emailTemplate/changePassword.handlebars" : "../emailTemplate/resetPassword.handlebars")
  }
}

// An error here would otherwise stop iHRIS or send its details to the browser
const safely = (handler) => (req, res) => Promise.resolve(handler(req, res)).catch((err) => {
  logger.error(`${req.path} failed: ${err.message}`)
  if (!res.headersSent) res.status(500).json({ ok: false, message: "Something went wrong. Please try again." })
})

router.post("/reset-password", safely(setPasswordWithLink(false)))
router.post("/change-password", safely(setPasswordWithLink(true)))

/*
 * API token: POST /auth/token with { email, password }.
 *
 * SECURITY: the token holds only the user ID and a fingerprint of the
 * password (see modules/tokenAuth.js). Never put the user, roles or tasks back
 * in it: a token with the user inside cannot be stopped when the account is
 * deactivated, and anyone who knows the secret can write their own.
 */
const tokenLimit = rateLimit.create('token', { perAddress: 20, minutes: 15, perEmail: 10, emailMinutes: 15 })
const NO_TOKEN = { ok: false, message: "Wrong e-mail or password, or the account is not active." }

router.post('/token', (req, res) => {
  const unavailable = tokenAuth.unavailable()
  if (unavailable) {
    logger.warn(`API token refused: ${unavailable}`)
    return res.status(404).json({ ok: false, message: "API tokens are turned off." })
  }
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : ''
  const password = typeof req.body?.password === 'string' ? req.body.password : ''
  if (!email || !password || email.length > 254 || password.length > 1024) {
    return res.status(400).json({ ok: false, message: "E-mail and password are required." })
  }
  if (tokenLimit.tooMany('address', req.ip) || tokenLimit.tooMany('email', email)) {
    fhirAudit.login({}, req.ip, false, email, 'API token (too many requests)')
    return res.status(429).json(TOO_MANY)
  }
  if (loginLimit.locked(email)) {
    fhirAudit.login({}, req.ip, false, email, 'API token (account locked)')
    return res.status(429).json(lockedReply(email))
  }
  user.lookupByEmail(email).then(async (userObj) => {
    let reason
    if (!userObj) {
      // Same work as a real check, so the time taken does not tell
      await user.hashPasswordAsync(password, 'no-account')
      reason = 'no account'
    } else if (!await userObj.checkPasswordAsync(password)) {
      reason = 'wrong password'
    } else if (userObj.resource.active === false) {
      reason = 'account not active'
    }
    if (reason) {
      fhirAudit.login(userObj || {}, req.ip, false, email, `API token (${reason})`)
      if (reason !== 'account not active') wrongPassword(email, req.ip)
      return res.status(401).json(NO_TOKEN)
    }
    loginLimit.clear(email)
    fhirAudit.login(userObj, req.ip, true, email, 'API token')
    res.status(200).json(tokenAuth.issue(userObj))
  }).catch((err) => {
    logger.error('API token failed: ' + err.message)
    fhirAudit.login({}, req.ip, false, email, 'API token (error)')
    if (!res.headersSent) res.status(500).json({ ok: false, message: "Error" })
  })
})

router.get('/test', (req, res) => {
  res.status(200).json({ user: tokenAuth.withoutPasswordData(req.user) })
})

function hashPassword(password1, userId, resetToken) {
  const password = password1.toString().trim()
  const salt = crypto.randomBytes(16).toString('hex')
  const newHash = passwordHash.hash(password, salt).hash
  let hash = crypto.pbkdf2Sync(userId, resetToken, 1000, 64, 'sha512').toString('hex')
  let expireTime = new Date(Date.now() + (60 * 60 * 1000))
  return {
    "url": "http://ihris.org/fhir/StructureDefinition/ihris-password",
    "extension": [
      {
        "url": "password",
        "valueString": newHash
      },
      {
        "url": "salt",
        "valueString": salt
      },
      {
        "url": "resetPasswordToken",
        "valueString": hash
      }, {
        "url": "resetPasswordExpiry",
        "valueString": expireTime
      }
    ]
  };
}


module.exports = router
