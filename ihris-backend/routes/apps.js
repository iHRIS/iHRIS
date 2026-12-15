/**
 * iHRIS Apps: install, list and remove the apps in the apps folder.
 *
 * SECURITY: an installed app is served from the iHRIS address (/ihrisapp/) and
 * runs in the browser of every user who opens it, with their login. Installing
 * or removing one is therefore as powerful as being an administrator.
 *   - Installing and removing need the task special "apps" (ihris-task-apps).
 *     Administrators already have it. Listing needs only a login.
 *   - The app name must be a plain folder name, and every file in the zip
 *     must stay inside the app's folder. Links in the zip are refused.
 *   - The upload and the unpacked app have size limits.
 * Do not remove these checks, or allow this address without a login (it was
 * once in the keycloak list of open addresses).
 */
const express = require('express')
const router = express.Router()
const AdmZip = require('adm-zip')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const nconf = require('../modules/config')
const logger = require('../winston')
const outcomes = require('ihrissmartrequire')('config/operationOutcomes')
const fhirAudit = require('../modules/fhir/fhirAudit')

const appsBasePath = path.resolve(__dirname, '..', 'apps')
const TASK = 'apps'
const MB = 1024 * 1024
const limits = () => ({
  uploadBytes: (Number(nconf.get('apps:maxUploadMB')) || 20) * MB,
  unpackedBytes: (Number(nconf.get('apps:maxUnpackedMB')) || 100) * MB,
  files: Number(nconf.get('apps:maxFiles')) || 2000,
})
// A plain folder name: no dots at the start, no slashes, no "..". Also used
// for the name in the address of /uninstall/:name
const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const S_IFMT = 0o170000
const S_IFLNK = 0o120000

class Refused extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const userId = (req) => req.user && req.user.resource && req.user.resource.id
const mayManage = (user) =>
  !!user && typeof user.hasPermissionByName === 'function' &&
  user.hasPermissionByName('special', 'special', TASK) === true

const needsTask = (req, res, next) => {
  if (!req.user || userId(req) === 'ihris-user-loggedout') {
    return res.status(401).json(outcomes.NOTLOGGEDIN)
  }
  if (!mayManage(req.user)) {
    logger.error(`${req.method} /apps${req.path} refused for Person/${userId(req)}. It needs the task special "${TASK}".`)
    return res.status(403).json(outcomes.DENIED)
  }
  next()
}

// Answers with a plain message; the details go to the log only
const safely = (route) => (req, res) => {
  Promise.resolve().then(() => route(req, res)).catch((err) => {
    if (err instanceof Refused) {
      return res.status(err.status).json({ message: err.message })
    }
    logger.error(`${req.method} /apps${req.path} failed: ${err && err.stack ? err.stack : err}`)
    return res.status(500).json({ message: 'The app could not be changed. See the server log.' })
  })
}

// The folder of an app, checked to be directly inside the apps folder
const appFolder = (name) => {
  if (typeof name !== 'string' || !APP_NAME.test(name)) {
    throw new Refused(400, 'The app name may use only letters, numbers, "-" and "_".')
  }
  const folder = path.join(appsBasePath, name)
  if (path.dirname(folder) !== appsBasePath) throw new Refused(400, 'Invalid app name.')
  return folder
}

// Checks every entry of the zip before anything is written
const checkedEntries = (zip) => {
  const { unpackedBytes, files } = limits()
  const entries = zip.getEntries()
  if (entries.length > files) throw new Refused(400, `The app has more than ${files} files.`)
  let total = 0
  const checked = []
  for (const entry of entries) {
    const name = entry.entryName
    if (!name || name.includes('\\') || name.includes('\0') || path.posix.isAbsolute(name) || /^[A-Za-z]:/.test(name)) {
      throw new Refused(400, 'The app contains a file with an invalid name.')
    }
    const normal = path.posix.normalize(name)
    if (normal === '..' || normal.startsWith('../') || normal.split('/').includes('..')) {
      throw new Refused(400, 'The app contains a file outside its folder.')
    }
    if (((entry.attr >>> 16) & S_IFMT) === S_IFLNK) {
      throw new Refused(400, 'The app contains a link, which is not allowed.')
    }
    total += entry.header.size
    if (total > unpackedBytes) throw new Refused(400, 'The app is too large once unpacked.')
    checked.push({ entry, normal })
  }
  return checked
}

// Unpacks into a new folder, checking each path again before writing
const unpack = (checked, target) => {
  const { unpackedBytes } = limits()
  let written = 0
  fs.mkdirSync(target, { recursive: false })
  for (const { entry, normal } of checked) {
    const dest = path.resolve(target, normal)
    if (dest !== target && !dest.startsWith(target + path.sep)) {
      throw new Refused(400, 'The app contains a file outside its folder.')
    }
    if (entry.isDirectory) {
      fs.mkdirSync(dest, { recursive: true })
      continue
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const data = entry.getData()
    written += data.length
    if (written > unpackedBytes) throw new Refused(400, 'The app is too large once unpacked.')
    fs.writeFileSync(dest, data, { flag: 'wx' })
  }
}

const readManifest = (folder) => {
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.webapp'), 'utf8'))
  } catch (err) {
    throw new Refused(400, 'Invalid app: manifest.webapp is missing or not valid JSON.')
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Refused(400, 'Invalid app: manifest.webapp is not an object.')
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) {
    throw new Refused(400, 'Your manifest.webapp has no name.')
  }
  return manifest
}

const removeQuietly = (folder) => {
  try {
    fs.rmSync(folder, { recursive: true, force: true })
  } catch (err) {
    logger.error(`Could not remove ${folder}: ${err.message}`)
  }
}

// One change at a time per app
const busy = new Set()

const recordApp = (code) => fhirAudit.recordResponse(code, {
  what: (req) => (req.appName ? 'App/' + req.appName : undefined),
})

router.post('/install', needsTask, (req, res, next) => {
  const file = req.files && req.files.app
  if (file && !Array.isArray(file) && typeof file.name === 'string') {
    req.appName = String(file.name).replace(/\.zip$/i, '')
  }
  next()
}, recordApp('app-install'), safely(async (req, res) => {
  const file = req.files && req.files.app
  if (!file || Array.isArray(file) || !Buffer.isBuffer(file.data)) {
    throw new Refused(400, 'Send one zip file in the field "app".')
  }
  if (!/\.zip$/i.test(file.name)) throw new Refused(400, 'The app must be a .zip file.')
  if (file.truncated || file.size > limits().uploadBytes || file.data.length > limits().uploadBytes) {
    throw new Refused(400, `The app is larger than ${limits().uploadBytes / MB} MB.`)
  }
  const appName = req.appName
  const folder = appFolder(appName)
  if (busy.has(appName)) throw new Refused(409, 'This app is already being installed or removed.')
  busy.add(appName)
  const temp = path.join(appsBasePath, '.install-' + crypto.randomBytes(8).toString('hex'))
  const old = path.join(appsBasePath, '.old-' + crypto.randomBytes(8).toString('hex'))
  try {
    let zip
    try {
      zip = new AdmZip(file.data)
    } catch (err) {
      throw new Refused(400, 'The file is not a valid zip file.')
    }
    unpack(checkedEntries(zip), temp)
    const manifest = readManifest(temp)
    // Swap the folders only when the new app is complete
    let replaced = false
    if (fs.existsSync(folder)) {
      const stat = fs.lstatSync(folder)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Refused(409, 'A file with this name is in the way.')
      fs.renameSync(folder, old)
      replaced = true
    }
    try {
      fs.renameSync(temp, folder)
    } catch (err) {
      if (replaced) fs.renameSync(old, folder)
      throw err
    }
    if (replaced) removeQuietly(old)
    manifest.app_short_name = appName
    logger.info(`App ${appName} installed by Person/${userId(req)}`)
    return res.json(manifest)
  } finally {
    removeQuietly(temp)
    busy.delete(appName)
  }
}))

router.get('/installed', (req, res) => {
  let folders
  try {
    folders = fs.readdirSync(appsBasePath, { withFileTypes: true })
  } catch (err) {
    logger.error(`Could not list the apps: ${err.message}`)
    return res.status(500).json([])
  }
  const apps = []
  for (const dir of folders) {
    // Skips files, links, and the hidden folders used while installing
    if (!dir.isDirectory() || !APP_NAME.test(dir.name)) continue
    const folder = path.join(appsBasePath, dir.name)
    let manifest
    try {
      manifest = readManifest(folder)
    } catch (err) {
      logger.error(`App ${dir.name} skipped: ${err.message}`)
      continue
    }
    manifest.app_short_name = dir.name
    const icon = manifest.icons && manifest.icons['48']
    if (typeof icon === 'string') {
      const iconPath = path.resolve(folder, icon)
      if (iconPath.startsWith(folder + path.sep)) {
        try {
          manifest.iconBase64 = 'data:image;base64,' + fs.readFileSync(iconPath, 'base64')
        } catch (err) {
          logger.error(`App ${dir.name}: icon not readable`)
        }
      }
    }
    apps.push(manifest)
  }
  return res.json(apps)
})

router.delete('/uninstall/:name', needsTask, (req, res, next) => {
  req.appName = typeof req.params.name === 'string' && APP_NAME.test(req.params.name) ? req.params.name : undefined
  next()
}, recordApp('app-uninstall'), safely(async (req, res) => {
  const name = req.params.name
  const folder = appFolder(name)
  let stat
  try {
    stat = fs.lstatSync(folder)
  } catch (err) {
    throw new Refused(404, 'No app with this name is installed.')
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Refused(404, 'No app with this name is installed.')
  if (busy.has(name)) throw new Refused(409, 'This app is already being installed or removed.')
  busy.add(name)
  try {
    fs.rmSync(folder, { recursive: true, force: true })
  } finally {
    busy.delete(name)
  }
  logger.info(`App ${name} removed by Person/${userId(req)}`)
  return res.json({})
}))

module.exports = router
