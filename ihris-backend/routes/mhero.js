/*
 * SECURITY: every /mhero route needs the task special "mhero"
 * (ihris-task-mhero). These routes send SMS and workflows to staff, cancel
 * scheduled messages, change contact groups and opt people out, using the
 * site's own mHero (emNutt) account. A login alone is not enough.
 * Administrators already have the task.
 * Do not add a route here without the check, and never send an error
 * object back to the browser: axios errors carry the emNutt user name and
 * password.
 */
const express = require("express");
const router = express.Router();
const moment = require("moment")
const async = require("async");
const axios = require("axios");
const lodash = require("lodash")
const URI = require("urijs");
const { v4: uuidv4 } = require('uuid')
const ihrissmartrequire = require('ihrissmartrequire')
const es = require("../modules/es")
const nconf = require('../modules/config')
const fhirReports = require('../modules/fhir/fhirReports')
const fhirAudit = require('../modules/fhir/fhirAudit')
const logger = require('../winston')
const fhirAxios = nconf.fhirAxios

const outcomes = ihrissmartrequire('config/operationOutcomes')

const TASK = 'mhero'
const ID = /^[A-Za-z0-9.-]{1,64}$/
const REFERENCE = /^[A-Za-z]{1,64}\/[A-Za-z0-9.-]{1,64}$/
const INDEX = /^[A-Za-z0-9_-]{1,100}$/

const userId = (req) => req.user && req.user.resource && req.user.resource.id

const needsTask = (req, res, next) => {
  if (!req.user || !userId(req) || userId(req) === 'ihris-user-loggedout') {
    return res.status(401).json(outcomes.NOTLOGGEDIN)
  }
  if (
    typeof req.user.hasPermissionByName !== 'function' ||
    req.user.hasPermissionByName('special', 'special', TASK) !== true
  ) {
    logger.error(`${req.method} /mhero${req.path} refused for Person/${userId(req)}. It needs the task special "${TASK}".`)
    return res.status(403).json(outcomes.DENIED)
  }
  next()
}
router.use(needsTask)

const bad = (res, message) => res.status(400).json({ message })
const isList = (value, pattern, max) =>
  Array.isArray(value) && value.length > 0 && value.length <= max &&
  value.every((item) => typeof item === 'string' && pattern.test(item))
const ID_OR_REFERENCE = { test: (value) => ID.test(value) || REFERENCE.test(value) }

const emnuttAuth = () => ({
  withCredentials: true,
  auth: {
    username: nconf.get("emnutt:username"),
    password: nconf.get("emnutt:password")
  }
})

const reloadReports = () => {
  fhirReports.setup().then(() => {
    fhirReports.runReports()
  }).catch((err) => {
    logger.error(err.message)
  })
}

/**
 * Send message
 */
router.post("/send-message", function (req, res) {
  logger.info('Sending mhero message')
  let errorOccured = false
  let data = req.body || {}
  if (data.workflow !== undefined && data.workflow !== null && (typeof data.workflow !== 'string' || !ID.test(data.workflow))) {
    return bad(res, 'Invalid workflow')
  }
  if (!data.workflow && (typeof data.sms !== 'string' || !data.sms)) {
    return bad(res, 'A message or a workflow is required')
  }
  if (data.sendToMatchingTerms) {
    if (!data.reportData || typeof data.reportData.indexName !== 'string' || !INDEX.test(data.reportData.indexName)) {
      return bad(res, 'Invalid report')
    }
  } else if (!isList(data.practitioners, ID, 1000000)) {
    return bad(res, 'Invalid recipients')
  }
  let practitioners = []
  let preparePractitioners = new Promise((resolve) => {
    if(!data.sendToMatchingTerms) {
      practitioners = data.practitioners
      return resolve()
    }
    es.getData({
      indexName: data.reportData.indexName,
      searchQuery: data.builtTerms
    }, (err, practs) => {
      if(err) {
        errorOccured = true
        return resolve()
      }
      if(!Array.isArray(practs) || practs.length === 0) {
        errorOccured = true
        return resolve()
      }
      practitioners = practs
      resolve()
    })
  })

  let parentReqId = uuidv4()
  let meta = {
    tag: [{
      system: "parentReqId",
      code: parentReqId
    }]
  }
  preparePractitioners.then(() => {
    if(errorOccured) {
      return res.status(500).send()
    }
    let payload = []
    if (data.workflow) {
      payload.push({
        contentReference: {
          reference: 'Basic/' + data.workflow
        }
      })
    } else if (data.sms) {
      payload.push({
        contentString: data.sms
      })
    }
    let communicationReq = {
      meta,
      payload,
      recipient: [],
      resourceType: "CommunicationRequest",
      id: uuidv4()
    };
    if(data.frequency === 'recurring' || (data.frequency === 'once' && data.sendTimeCategory === 'later')) {
      if(!communicationReq.meta) {
        communicationReq.meta = {}
      }
      if(!communicationReq.meta.profile) {
        communicationReq.meta.profile = []
      }
      if(!communicationReq.extension) {
        communicationReq.extension = []
      }
      communicationReq.meta.profile.push("http://mhero.org/fhir/StructureDefinition/mhero-communication-request")
      let extension = []
      let freq = {
        url: 'frequency',
        valueString: data.frequency
      }
      extension.push(freq)
      if(data.sendTimeCategory) {
        extension.push({
          url: 'sendCategory',
          valueString: String(data.sendTimeCategory)
        })
      }
      extension.push({
        url: 'cronExpression',
        valueString: String(data.cronExpression)
      })
      communicationReq.extension.push({
        url: "http://mhero.org/fhir/StructureDefinition/sms-cron-expression-schedule",
        extension
      })
    } else {
      communicationReq.occurrenceDateTime = moment().format("YYYY-MM-DDTHH:mm:ss")
    }
    if(!communicationReq.extension) {
      communicationReq.extension = []
    }
    // The sender always comes from the login
    communicationReq.extension.push({
      url: 'sender',
      valueReference: {
        reference: req.user.resource.resourceType + '/' + req.user.resource.id
      }
    })
    let recipients = [];
    let childrenReqIDs = [];
    async.each(practitioners, (practitioner, nxt) => {
      if(data.sendToMatchingTerms) {
        let value = practitioner && practitioner._source && practitioner._source[data.reportData.indexName]
        if (typeof value !== 'string') {
          return nxt()
        }
        let parts = value.split('/')
        practitioner = parts.length === 2 ? parts[1] : value
      }
      if (typeof practitioner !== 'string' || !ID.test(practitioner)) {
        return nxt()
      }
      recipients.push({
        reference: "Practitioner/" + practitioner
      });
      if(recipients.length > 10000) {
        let tmpRecipients = lodash.cloneDeep(recipients)
        let tmpCommunicationReq = lodash.cloneDeep(communicationReq)
        tmpCommunicationReq.recipient = tmpRecipients
        recipients = []
        let url = URI(nconf.get("emnutt:base")).segment('CommunicationRequest');
        axios.post(url.toString(), tmpCommunicationReq, emnuttAuth()).then((sendStatus) => {
          childrenReqIDs.push(sendStatus.data.reqID)
          return nxt()
        }).catch(err => {
          logger.error(err.message)
          errorOccured = true
          return nxt()
        });
      } else {
        return nxt()
      }
    }, () => {
      if(recipients.length > 0) {
        communicationReq.recipient = recipients
        let url = URI(nconf.get("emnutt:base")).segment('CommunicationRequest');
        axios.post(url.toString(), communicationReq, emnuttAuth()).then((sendStatus) => {
          childrenReqIDs.push(sendStatus.data.reqID)
          if(errorOccured) {
            return res.status(500).json({childrenReqIDs, parentReqId})
          }
          res.status(201).json({childrenReqIDs, parentReqId})
        }).catch(err => {
          logger.error(err.message)
          return res.status(500).json({childrenReqIDs, parentReqId})
        });
      } else {
        if(errorOccured) {
          return res.status(500).json({childrenReqIDs, parentReqId})
        }
        res.status(201).json({childrenReqIDs, parentReqId});
      }
    })
  }).catch((err) => {
    logger.error(err.message)
    if (!res.headersSent) {
      res.status(500).send()
    }
  })
});

const progress = (segment) => (req, res) => {
  let url = URI(nconf.get("emnutt:base")).segment(segment).toString();
  axios({
    url,
    params: {
      requestIDs: typeof req.query.requestIDs === 'string' ? req.query.requestIDs : undefined
    },
    ...emnuttAuth()
  }).then((resp) => {
    return res.json(resp.data)
  }).catch((err) => {
    logger.error(err.message)
    return res.status(500).send()
  })
}
router.get('/getProgress', progress('getProgress'));
router.get('/clearProgress', progress('clearProgress'));

router.post('/cancel-message-schedule', (req, res) => {
  let schedules = req.body && req.body.schedules
  if (!isList(schedules, ID_OR_REFERENCE, 1000)) {
    return bad(res, 'Invalid schedules')
  }
  let url = URI(nconf.get("emnutt:base")).segment('cancelMessageSchedule');
  axios.post(url.toString(), {schedules}, emnuttAuth()).then(response => {
    for(let schedule of schedules) {
      fhirAudit.update( req.user, req.ip, schedule, true )
    }
    res.status(200).json({childrenReqIDs: [response.data.reqID]});
  }).catch(err => {
    logger.error(err.message)
    for(let schedule of schedules) {
      fhirAudit.update( req.user, req.ip, schedule, false )
    }
    // Never send err itself: it holds the emNutt password
    res.status(500).json({ message: 'Could not cancel the schedule' });
  });
})

// Adds (subscribe) or removes (unsubscribe) the members in every group
const changeGroups = (subscribe) => (req, res) => {
  let subscriptionsData = req.body || {}
  if (!isList(subscriptionsData.groups, ID, 1000) || !isList(subscriptionsData.members, REFERENCE, 100000)) {
    return bad(res, 'Invalid groups or members')
  }
  let errorOccured = false
  async.eachSeries(subscriptionsData.groups, (groupID, nxtSubscr) => {
    fhirAxios.read('Group', groupID).then((groupResource) => {
      if (!Array.isArray(groupResource.member)) {
        groupResource.member = []
      }
      if (subscribe) {
        for(let memberID of subscriptionsData.members) {
          let exist = groupResource.member.find((member) => {
            return member.entity && member.entity.reference === memberID
          })
          if(!exist) {
            groupResource.member.push({
              entity: {
                reference: memberID
              }
            })
          }
        }
      } else {
        groupResource.member = groupResource.member.filter((member) => {
          return !(member.entity && subscriptionsData.members.includes(member.entity.reference))
        })
      }
      return fhirAxios.update(groupResource).then((response) => {
        fhirAudit.update( req.user, req.ip, response.resourceType + "/" + response.id
        + (response.meta && response.meta.versionId ? "/_history/"+response.meta.versionId : ""), true )
      }).catch((err) => {
        logger.error(err.message)
        errorOccured = true
        fhirAudit.update( req.user, req.ip, "Group/" + groupID, false, { resource: groupResource, err: err } )
      })
    }).catch((err) => {
      logger.error(`mHero: could not read Group/${groupID}: ${err.message}`)
      errorOccured = true
    }).then(() => nxtSubscr())
  }, () => {
    if(errorOccured) {
      return res.status(500).send()
    }
    reloadReports()
    return res.status(200).send()
  })
}
router.post('/subscribe-contact-groups', changeGroups(true))
router.post('/unsubscribe-contact-groups', changeGroups(false))

router.post('/add-group', (req, res) => {
  let name = req.body && req.body.name
  if (typeof name !== 'string' || !name.trim() || name.length > 200) {
    return bad(res, 'A group name of up to 200 characters is required')
  }
  let resource = {
    resourceType: 'Group',
    name,
  }
  fhirAxios.create(resource).then(async(response) => {
    fhirAudit.create( req.user, req.ip, response.resourceType + "/" + response.id
        + (response.meta && response.meta.versionId ? "/_history/"+response.meta.versionId : ""), true )
    try {
      let reportsRunning = await fhirReports.setup()
      if ( reportsRunning ) {
        fhirReports.runReports()
      } else {
        logger.error("Failed to start up reports to ElasticSearch.")
      }
    } catch( err ) {
      logger.error( err.message )
    }
    return res.status(201).send()
  }).catch((err) => {
    logger.error(err.message);
    return res.status(500).send()
  })
})

const optout = (segment) => (req, res) => {
  let url = URI(nconf.get("emnutt:base").replace('/fhir', '')).segment(segment);
  axios.put(url.toString(), req.body, emnuttAuth()).then((response) => {
    if(Array.isArray(response.data)) {
      for(let entry of response.data) {
        if(entry && entry.response && entry.response.location) {
          fhirAudit.update( req.user, req.ip, entry.response.location, true )
        }
      }
    }
    return res.status(200).send()
  }).catch(err => {
    logger.error(err.message)
    return res.status(500).send()
  });
}
router.put('/optout', optout('optout'))
router.put('/undoOptout', optout('undoOptout'))

/**
 * Get all workflows
 */
router.get("/workflows", function (req, res) {
  let queries = {
    '_profile': 'http://mhero.org/fhir/StructureDefinition/mhero-workflows'
  }
  let resourceType = 'Basic'
  let resourceData = []
  async.whilst(callback => {
    return callback(null, Object.keys(queries).length > 0);
  }, callback => {
    fhirAxios.search(resourceType, queries).then((searchBundle) => {
      if(searchBundle.entry) {
        resourceData = resourceData.concat(searchBundle.entry)
      }
      queries = {}
      const next = searchBundle.link && searchBundle.link.find(link => link.relation === 'next');
      if (next) {
        let urlObj = new URL(next.url)
        urlObj.searchParams.forEach((value, name) => {
          queries[name] = value
        })
        resourceType = ''
      }
      return callback(null, queries)
    }).catch((err) => {
      logger.error(err.message)
      return callback(err)
    })
  }, (err) => {
    if (err) {
      return res.status(500).send();
    }
    let workflows = []
    for (let data of resourceData) {
      let workflow = data.resource && data.resource.extension && data.resource.extension.find((ext) => {
        return ext.url === "http://mhero.org/fhir/StructureDefinition/mhero-workflows-details"
      })
      let name = workflow && workflow.extension && workflow.extension.find((ext) => {
        return ext.url === "name"
      })
      if (name) {
        workflows.push({
          text: name.valueString,
          id: data.resource.id
        })
      }
    }
    return res.status(200).json(workflows);
  })
});

module.exports = router;
