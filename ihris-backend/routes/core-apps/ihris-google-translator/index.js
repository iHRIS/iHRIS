const express = require('express')
const router = express.Router()
const translate = require('@vitalets/google-translate-api');
const ihrissmartrequire = require("ihrissmartrequire")
const outcomes = ihrissmartrequire('config/operationOutcomes')
const async = require("async")
const fs = require("fs")
const nconf = ihrissmartrequire('modules/config')
const fhirAxios = nconf.fhirAxios

const extractTexts = require("./extractTexts")
const logger = require("../../../winston");
const fhirAudit = ihrissmartrequire('modules/fhir/fhirAudit')

const onprogressTranslations = []

/*
 * SECURITY - please read before changing anything here.
 *
 * Only two addresses are open to everyone, because every page needs them,
 * also before login: GET /getLocale/:locale and GET /getTranslatedLanguages.
 *
 * Everything else changes the texts of iHRIS or its code lists, or is used
 * only by the Translator app. It needs the task "special" on "special" with
 * the instance "translator" (administrators always have it). In December
 * 2026 any logged-in user could change the labels, and /updateCodeSystem
 * saved any record it was sent, including user accounts and roles.
 *   - Do not add an address without this check.
 *   - /updateCodeSystem changes only the translations of an existing code
 *     list. Never save what the browser sends as it is.
 *   - A language name is used in a file path: check it with LOCALE.
 */
const TASK = 'translator'
const LOCALE = /^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8})?$/
const CHANGES = /^\/(addLanguage|translate|extractTexts|update|import|codeSystemTranslations|translateAllCodeSystem|updateCodeSystem)\b/
const OPEN = [/^\/getLocale\/[^/]+$/, /^\/getTranslatedLanguages$/]

const mayTranslate = (user) =>
  !!user && !!user.hasPermissionByName &&
  user.hasPermissionByName('special', 'special', TASK) === true

router.use((req, res, next) => {
  if (req.method === 'GET' && OPEN.some((path) => path.test(req.path))) {
    return next()
  }
  if (!req.user || (req.user.resource && req.user.resource.id === 'ihris-user-loggedout')) {
    return res.status(401).json(outcomes.NOTLOGGEDIN)
  }
  const who = 'Person/' + (req.user.resource && req.user.resource.id)
  if (!mayTranslate(req.user)) {
    logger.error(`${req.method} /translator${req.path} refused for ${who}. It needs the task special "${TASK}".`)
  }
  // Changes, and every refused request, are recorded as AuditEvents
  if (CHANGES.test(req.path) || !mayTranslate(req.user)) {
    return fhirAudit.recordResponse('translation', {
      what: (req) => req.path === '/updateCodeSystem' && req.body && typeof req.body.id === 'string'
        ? 'CodeSystem/' + req.body.id : undefined,
      description: (req) => [req.path.split('/')[1], (req.body && req.body.locale) || req.path.split('/')[2], req.body && typeof req.body.path === 'string' ? req.body.path : '']
        .filter(Boolean).join(' ').slice(0, 200)
    })(req, res, () => {
      if (!mayTranslate(req.user)) return res.status(403).json(outcomes.DENIED)
      next()
    })
  }
  next()
})

for (const name of ['locale', 'from', 'to']) {
  router.param(name, (req, res, next, value) => {
    if (!LOCALE.test(value)) return res.status(400).json(outcomes.ERROR)
    next()
  })
}

// An error in an async route would otherwise stop iHRIS
const safely = (route) => (req, res, next) => {
  Promise.resolve(route(req, res, next)).catch((err) => {
    logger.error(`/translator${req.path}: ${err.message}`)
    if (!res.headersSent) res.status(500).send()
  })
}

router.get("/languages", (req, res) => {
  let languages = []
  for(let key in translate.languages) {
    if(typeof translate.languages[key] === "string") {
      languages.push({
        locale: key,
        name: translate.languages[key]
      })
    }
  }
  return res.status(200).json(languages)
})

router.post("/addLanguage/:locale", safely(async (req, res) => {
  let locale = req.params.locale
  let localesPath = getLocalePath()
  // Writing the empty file over an existing language would delete its texts
  if (fs.existsSync(localesPath + locale + ".json")) {
    return res.status(409).json(outcomes.ERROR)
  }
  let enTrans = await fs.readFileSync(localesPath + "en.json", 'utf8')
  enTrans = JSON.parse(enTrans)
  let translation = enTrans
  truncateObjectValues(translation)
  await fs.writeFileSync(localesPath + locale + ".json", JSON.stringify(translation))
  return res.status(201).send()
}))

router.get("/translate/:from/:to/:type?", safely(async (req, res) => {
  let localesPath = getLocalePath()
  let from = ihrissmartrequire("locales/" + req.params.from + ".json")
  let translations = {}
  if(req.params.type === 'partial') {
    translations = await fs.readFileSync(localesPath + req.params.to + ".json", 'utf8')
    translations = JSON.parse(translations)
  }
  onprogressTranslations.push({
    locale: req.params.to,
    type: req.params.type
  })
  let interval
  translator(from, translations, req.params.from, req.params.to, req.params.type).catch(() => {
    logger.error(`Some texts could not be translated to ${req.params.to}`)
  }).then(async() => {
    let ind = onprogressTranslations.findIndex((loc) => {
      return loc.locale === req.params.to
    })
    onprogressTranslations.splice(ind, 1)
    let localesPath = getLocalePath()
    console.log('Done');
    await fs.writeFileSync(localesPath + req.params.to + ".json", JSON.stringify(translations, 0, 2))
    clearInterval(interval)
  })
  interval = setInterval(async() => {
    console.log('here');
    let localesPath = getLocalePath()
    await fs.writeFileSync(localesPath + req.params.to + ".json", JSON.stringify(translations, 0, 2))
  }, 1000);
  return res.status(200).json()
}))

router.get("/translationCount/:from/:to", safely(async (req, res) => {
  let transRunDet = onprogressTranslations.find((loc) => {
    return loc.locale === req.params.to
  })
  let running = true
  if(!transRunDet) {
    running = false
  }
  let totalFrom = {count: 0}
  let totalTo = {count: 0}
  let localesPath = getLocalePath()
  let from = await fs.readFileSync(localesPath + req.params.from + ".json", 'utf8')
  from = JSON.parse(from)
  let to = await fs.readFileSync(localesPath + req.params.to + ".json", 'utf8')
  to = JSON.parse(to)
  countTexts(from, totalFrom)
  countTexts(to, totalTo, true)
  return res.json({
    from: totalFrom.count,
    to: totalTo.count,
    running
  })
}))

router.get("/getTranslatedLanguages", safely(async (req, res) => {
  let localesPath = getLocalePath()
  const files = await fs.readdirSync(localesPath);
  let translations = []
  for(let file of files) {
    /*if(!translate.languages.isSupported(file.split(".")[0])) {
      continue
    }*/
    if(!translate.languages.isSupported(file.split(".")[0])) {
      if(file.split(".")[0] == "" || file.split(".")[0] == "en_startup"){
        continue
      } else {
        translations.push({
          locale: file.split(".")[0],
          language: file.split(".")[0]
        })
      }
      continue
    }
    translations.push({
      locale: file.split(".")[0],
      language: translate.languages[file.split(".")[0]]
    })
  }
  return res.json(translations)
}))

router.get("/extractTexts/:locale", safely(async (req, res) => {
  if(req.params.locale === 'en') {
    extractTexts().then(() => {
      return res.status(200).send()
    }).catch(() => {
      return res.status(500).send()
    })
  } else {
    let localesPath = getLocalePath()
    let translations = await fs.readFileSync(localesPath + req.params.locale + ".json", 'utf8')
    try {
      translations = JSON.parse(translations)
    } catch (err) {
      translations = {}
    }
    let enTrans = await fs.readFileSync(localesPath + "en.json", 'utf8')
    enTrans = JSON.parse(enTrans)
    build(enTrans, "")
    await fs.writeFileSync(localesPath + req.params.locale + ".json", JSON.stringify(translations, 0, 2))
    return res.status(200).json()
    
    function build(source, keys) {
      for(let key in source) {
        let translations_nav
        if(keys) {
          for(let ky of keys.split("___")) {
            if(translations_nav) {
              translations_nav = translations_nav[ky]
            } else {
              translations_nav = translations[ky]
            }
          }
        } else {
          translations_nav = translations
        }
        if(!translations_nav[key]) {
          translations_nav[key] = source[key]
          if(typeof translations_nav[key] === "object") {
            truncateObjectValues(translations_nav[key])
          } else {
            translations_nav[key] = ""
          }
        } else if(typeof source[key] === 'object') {
          let mod_keys
          if(keys) {
            mod_keys = keys + "___" + key
          } else {
            mod_keys = key
          }
          build(source[key], mod_keys)
        }
      }
    }
  }
}))

router.get("/getLocale/:locale", safely(async (req, res) => {
  let localesPath = getLocalePath()
  if(!translate.languages.isSupported(req.params.locale)) {
    return res.status(400).send()
  }
  let translations = await fs.readFileSync(localesPath + req.params.locale + ".json", 'utf8')
  translations = JSON.parse(translations)
  return res.json(translations)
}))

router.get("/getLocales", safely(async (req, res) => {
  let localesPath = getLocalePath()
  const files = await fs.readdirSync(localesPath);
  let locales = {
    locale: "en",
    fallbackLocale: "en",
    messages: {}
  }
  for(let file of files) {
    if(!translate.languages.isSupported(file.split(".")[0])) {
      continue
    }
    let locale = require(localesPath + file)
    locales.messages[file.split(".")[0]] = locale
  }
  return res.json(locales)
}))

router.get("/getTranslations/:locale", safely(async (req, res) => {
  let localesPath = getLocalePath()
  let otherLang
  /*if(!translate.languages.isSupported(req.params.locale)) {
    return res.status(400).send()
  }*/
  if(!translate.languages.isSupported(req.params.locale)) {
    await fs.access(localesPath + req.params.locale + ".json",(error) => {
      if(error){
        return res.status(400).send()
      } else {
        otherLang = req.params.locale
      }

    })
  }

  let flattranslations = []
  let language = ""
  let translations = await fs.readFileSync(localesPath + req.params.locale + ".json", 'utf8')
  translations = JSON.parse(translations)
  let enTrans = await fs.readFileSync(localesPath + "en.json", 'utf8')
  enTrans = JSON.parse(enTrans)
  build(enTrans, "")

  function build(texts, top) {
    for(let text in texts) {
      let top1 = text
      if(top) {
        top1 = top + "___" + top1
      }
      if(typeof texts[text] === "string") {
        let trans = "";
        for(let key of top1.split("___")) {
          if(trans) {
            trans = trans[key]
          } else {
            trans = translations[key]
          }
        }
        if(!trans) {
          trans = ""
        }
        flattranslations.push({
          key: top1,
          text: trans,
          en: texts[text]
        })
      } else {
        build(texts[text], top1)
      }
    }
  }
  if(otherLang){
    language = otherLang
  } else {
    language = translate.languages[req.params.locale]
  }  
  return res.json({
    language: language,
    translations: flattranslations
  })
}))

router.put("/update", safely(async (req, res) => {
  const { locale, path, text } = req.body || {}
  if (!LOCALE.test(locale) || typeof path !== 'string' || typeof text !== 'string') {
    return res.status(400).json(outcomes.ERROR)
  }
  let localesPath = getLocalePath()
  let translations = await fs.readFileSync(localesPath + req.body.locale + ".json", 'utf8')
  translations = JSON.parse(translations)
  let enTrans = await fs.readFileSync(localesPath + "en.json", 'utf8')
  enTrans = JSON.parse(enTrans)
  // The key must lead to an English text. Anything else, such as
  // "__proto__", could change objects that the whole of iHRIS uses
  if (typeof path.split("___").reduce((en, key) =>
    en && typeof en === "object" && Object.prototype.hasOwnProperty.call(en, key) ? en[key] : undefined, enTrans) !== "string") {
    return res.status(400).json(outcomes.ERROR)
  }
  let transPath = translations
  let enPath = enTrans
  for(let key of req.body.path.split("___")) {
    if(!transPath[key]) {
      transPath[key] = enPath[key]
      if(typeof transPath[key] === "object") {
        truncateObjectValues(transPath[key])
      }
    }
    if(typeof transPath[key] === "object") {
      transPath = transPath[key]
      enPath = enPath[key]
    } else {
      transPath[key] = req.body.text
      break
    }
  }
  await fs.writeFileSync(ihrissmartrequire.path("locales/" + req.body.locale + ".json"), JSON.stringify(translations, 0, 2))
  return res.status(200).send()
}))

router.get("/export/:locale", safely(async (req, res) => {
  let xlsx = require("json-as-xlsx")
  let localesPath = getLocalePath()
  let translations = await fs.readFileSync(localesPath + req.params.locale + ".json", 'utf8')
  translations = JSON.parse(translations)
  let enTrans = await fs.readFileSync(localesPath + "en.json", 'utf8')
  enTrans = JSON.parse(enTrans)
  let columns = [
    {label: 'Key', value: 'key'},
    {label: 'Translation', value: 'translation'},
    {label: 'English', value: 'en'}
  ]
  let content = []
  build(enTrans, "")
  let data = [{
    sheet: translate.languages[req.params.locale],
    columns,
    content
  }]
  const settings = {
    writeOptions: {
      type: "buffer",
      bookType: "xlsx",
    },
  }
  const buffer = xlsx(data, settings)
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-disposition": "attachment; filename=" + translate.languages[req.params.locale] + ".xlsx",
  })
  return res.end(buffer)

  function build(texts, top) {
    for(let text in texts) {
      let top1 = text
      if(top) {
        top1 = top + "___" + top1
      }
      if(typeof texts[text] === "string") {
        let trans = "";
        for(let key of top1.split("___")) {
          if(trans) {
            trans = trans[key]
          } else {
            trans = translations[key]
          }
        }
        if(!trans) {
          trans = ""
        }
        content.push({
          key: top1,
          translation: trans,
          en: texts[text]
        })
      } else {
        build(texts[text], top1)
      }
    }
  }
}))

router.post('/import/:locale', safely(async (req, res) => {
  const XLSX = require("xlsx")
  let workbook = XLSX.read(req.files.translation.data)
  let sheetname
  if(Object.keys(workbook.Sheets).length > 0) {
    sheetname = Object.keys(workbook.Sheets)[0]
  }
  let translations = XLSX.utils.sheet_to_json(workbook.Sheets[sheetname])
  if(!translations || translations.length === 0) {
    return res.status(400).json()
  }

  let localesPath = getLocalePath()
  let enTrans = await fs.readFileSync(localesPath + "en.json", 'utf8')
  enTrans = JSON.parse(enTrans)
  let invalid = []
  let duplicated = []
  validate()
  if(invalid.length > 0 || duplicated.length > 0) {
    return res.status(400).json({
      invalid,
      duplicated
    })
  }

  let importedTranslations = {}
  for(let trans of translations) {
    let enTransCP = enTrans
    let importedTranslationsCP = importedTranslations
    for(let key of trans.Key.split("___")) {
      if(!importedTranslationsCP.hasOwnProperty(key)) {
        importedTranslationsCP[key] = enTransCP[key]
        if(typeof importedTranslationsCP[key] === "object") {
          truncateObjectValues(importedTranslationsCP[key])
        }
      }
      if(typeof importedTranslationsCP[key] === "object") {
        importedTranslationsCP = importedTranslationsCP[key]
        enTransCP = enTransCP[key]
      } else {
        importedTranslationsCP[key] = trans.Translation
        break
      }
    }
  }

  await fs.writeFileSync(ihrissmartrequire.path("locales/" + req.params.locale + ".json"), JSON.stringify(importedTranslations, 0, 2))
  return res.status(200).send()

  function validate() {
    let processedKeys = []
    for(let trans of translations) {
      let enTransCP = enTrans
      if(processedKeys.includes(trans.Key)) {
        duplicated.push(trans.Key)
        continue
      }
      processedKeys.push(trans.Key)
      for(let key of trans.Key.split("___")) {
        if(!enTransCP.hasOwnProperty(key)) {
          invalid.push(key)
          break
        }
        if(typeof enTransCP[key] === "object") {
          enTransCP = enTransCP[key]
        }
      }
    }
  }
}))

router.get("/codeSystemTranslations/:locale/:id", safely(async (req, res) => {
  let codeSystem = await fhirAxios.read("CodeSystem", req.params.id)
  codeSystem = await translatorCodeSystem(codeSystem, "en", req.params.locale)
  await fhirAxios.update(codeSystem)
  incrementValueSetVersion(codeSystem.url)
  return res.status(200).json({'success': true})
}))

router.get("/translateAllCodeSystem/:locale", safely(async (req, res) => {
  let codeSystems = await fhirAxios.search("CodeSystem", {_count: 200})
  let failed = 0
  for (let codeSystem of codeSystems.entry || []) {
    try {
      let translated = await translatorCodeSystem(codeSystem.resource, "en", req.params.locale)
      await fhirAxios.update(translated)
      incrementValueSetVersion(translated.url)
    } catch (err) {
      failed++
      logger.error(`CodeSystem/${codeSystem.resource.id} was not translated: ${err && err.message}`)
    }
  }
  return res.status(failed ? 500 : 200).json({'success': !failed, failed})
}))

// Keeps only well-formed translations
const cleanDesignations = (list) => (Array.isArray(list) ? list : [])
  .filter((d) => d && typeof d.value === "string" && LOCALE.test(d.language))
  .map((d) => {
    const clean = { language: d.language, value: d.value }
    if (d.use && typeof d.use.system === "string" && typeof d.use.code === "string") {
      clean.use = { system: d.use.system, code: d.use.code }
    }
    return clean
  })

/**
 * Copies the translations from what was sent into the stored code list.
 * Nothing else is taken from the browser.
 */
const copyDesignations = (stored, sent) => {
  const byCode = new Map((Array.isArray(sent) ? sent : [])
    .filter((c) => c && typeof c.code === "string")
    .map((c) => [c.code, c]))
  for (const concept of stored || []) {
    const match = byCode.get(concept.code)
    if (!match) continue
    if (match.designation !== undefined) {
      concept.designation = cleanDesignations(match.designation)
    }
    copyDesignations(concept.concept, match.concept)
  }
}

router.put("/updateCodeSystem", safely(async (req, res) => {
  const body = req.body
  if (!body || body.resourceType !== "CodeSystem" || typeof body.id !== "string" ||
      !/^[A-Za-z0-9.-]{1,64}$/.test(body.id)) {
    return res.status(400).json(outcomes.ERROR)
  }
  let stored
  try {
    stored = await fhirAxios.read("CodeSystem", body.id)
  } catch (err) {
    return res.status(404).json(outcomes.ERROR)
  }
  copyDesignations(stored.concept, body.concept)
  const results = await fhirAxios.update(stored)
  incrementValueSetVersion(stored.url)
  return res.status(200).json(results)
}))

function translator(texts, translations, from, to, type) {
  return new Promise((resolve, reject) => {
    let keys = Object.keys(texts)
    let errorOccured = false
    async.eachSeries(keys, (key, nxt) => {
      if(typeof texts[key] === "string") {
        if(type === 'partial' && translations[key]) {
          return nxt()
        }
        if(!key || !texts[key]) {
          return nxt()
        }
        translate(texts[key], {from, to}).then(res => {
          translations[key] = res.text
          return nxt()
        }).catch(err => {
          errorOccured = true
          console.error(err);
          return nxt()
        });
      } else {
        if(!translations[key]) {
          translations[key] = {}
        }
        translator(texts[key], translations[key], from, to, type).then(() => {
          return nxt()
        }).catch(() => {
          errorOccured = true
          return nxt()
        })
      }
    }, () => {
      if(errorOccured) {
        return reject()
      }
      return resolve()
    })
  })
}

function countTexts(texts, total, musttranslated = false) {
  for(let key in texts) {
    if(!key || !texts[key]) {
      continue
    }
    if(typeof texts[key] === "string") {
      if(texts[key] || !musttranslated) {
        total.count++
      }
    } else {
      countTexts(texts[key], total, musttranslated)
    }
  }
}

function truncateObjectValues(object) {
  for(let key in object) {
    if(typeof object[key] === "string") {
      object[key] = ""
    } else {
      truncateObjectValues(object[key])
    }
  }
}

function getLocalePath() {
  let localesPath = ihrissmartrequire.path("locales/en_startup.json")
  localesPath = localesPath.split("/")
  localesPath.pop()
  return localesPath.join("/") + "/"
}

function translatorCodeSystem(codeSystem, from, to) {
  return new Promise((resolve, reject) => {
    let errorOccured = false
    async.eachSeries(codeSystem.concept, (concept, nxt) => {
      translate(concept['display'], {from, to}).then(res => {
        if (concept?.designation) {
          let index = concept.designation.findIndex(designation => designation.language === to)
          if (index === -1) {
            concept.designation.push({
              "language": to, "use": {
                "system": "http://terminology.hl7.org/CodeSystem/designation-usage", "code": "display"
              }, "value": res.text
            })
          } else {
            concept.designation[index] = {
              "language": to, "use": {
                "system": "http://terminology.hl7.org/CodeSystem/designation-usage", "code": "display"
              }, "value": res.text
            }
          }
        } else {
          concept.designation = [{
            "language": to, "use": {
              "system": "http://terminology.hl7.org/CodeSystem/designation-usage", "code": "display"
            }, "value": res.text
          }]
        }
        return nxt()
      }).catch(err => {
        errorOccured = true
        console.error(err);
        return nxt()
      });
    }, () => {
      if (errorOccured) {
        return reject()
      }
      return resolve(codeSystem)
    })
  })
}

const incrementValueSetVersion = ( codeSystem ) => {
    const increment = (version) => {
      if ( !version ) return "0.0.1"
      try {
        let parts = version.split(".")
        if ( parts.length > 2 ) {
          let last = Number(parts.pop())
          parts.push( ++last )
        } else if ( parts.length === 2 ) {
          parts.push(1)
        } else if ( parts.length === 1 ) {
          parts.push(0)
          parts.push(1)
        }
        return parts.join(".")
      } catch (err) {
        return version + ".1"
      }
    }
    fhirAxios.search( "ValueSet", { reference: codeSystem, _count: "200" } ).then ( (bundle) => {
      if ( bundle.entry ) {
        for( let entry of bundle.entry ) {
          if ( !entry.resource ) continue
          entry.resource.version = increment( entry.resource.version )
          fhirAxios.update( entry.resource ).catch( (err) => {
            logger.error("Failed to update valueset to increment version: "+entry.resource.id)
          } )
        }
      }
    } ).catch( (err) => {
      logger.error("Unable to find valuesets to increment for "+codeSystem+": "+err.message)
    } )
  }

module.exports = router;