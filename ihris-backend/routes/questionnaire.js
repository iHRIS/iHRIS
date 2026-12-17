const express = require('express')
const router = express.Router()
const nconf = require('../modules/config')
const fhirAxios = nconf.fhirAxios
const ihrissmartrequire = require('ihrissmartrequire')
const fhirFilter = require('../modules/fhir/fhirFilter')
const fhirSecurity = require('../modules/fhir/fhirSecurity')
const fhirQuestionnaire = require('../modules/fhir/fhirQuestionnaire')
const fhirModules = require('../modules/fhir/fhirModules')
const outcomes = ihrissmartrequire('config/operationOutcomes')
const logger = require('../winston')
const fhirAudit = require('../modules/fhir/fhirAudit')
const formPasswords = require('../modules/fhir/formPasswords')
const accountRoles = require('../modules/accountRoles')

/** One AuditEvent for each record a form created or changed. */
const recordSaved = (req, results) => {
    for (const entry of (results && results.entry) || []) {
        const response = entry.response || {}
        if (!response.location) continue
        fhirAudit.record(req, {
            code: String(response.status).startsWith("201") ? "create" : "update",
            what: response.location.replace(/^.*?([A-Za-z]+\/[^/]+\/_history\/[^/]+).*$/, "$1"),
            description: "Form " + req.body.questionnaire
        })
    }
}

/**
 * This route will process a QuestionnaireReponse and parse
 * it into the underlying resources and save them.
 */
router.post("/QuestionnaireResponse", (req, res, next) => {
    req.query.editing = JSON.parse(req.query.editing)
    if (!req.user) {
        return res.status(401).json(outcomes.NOTLOGGEDIN)
    }

    // The form itself is saved next (routes/fhir.js). Never store typed
    // passwords in it: see modules/fhir/formPasswords.js
    const saveForm = () => {
        formPasswords.removeFromResponse(req.body).then(() => next()).catch((err) => {
            logger.error(err.message)
            return res.status(500).json(outcomes.ERROR)
        })
    }

    // Accounts, roles and tasks in the form (modules/accountRoles.js).
    // Resolves true to go on; otherwise the answer has been sent.
    const accountCheck = (bundle) => accountRoles.bundleRefusal(req.user, bundle).then((why) => {
        if (!why) return true
        fhirAudit.record(req, { code: "update", description: "Form " + req.body.questionnaire, success: false, error: why })
        res.status(403).json({ resourceType: "OperationOutcome", issue: [ { severity: "error", code: "forbidden", diagnostics: why } ] })
        return false
    }).catch((err) => {
        logger.error("Account and role check failed: " + err.message)
        res.status(500).json(outcomes.ERROR)
        return false
    })

    const checkBundleForError = (bundle) => {
        if (bundle.entry) {
            for (let entry of bundle.entry) {
                if (entry.resource && entry.resource.resourceType === "OperationOutcome") {
                    return entry.resource
                }
            }
        }
        return false
    }

    const setResourceIds = (bundle) => {
        if(!bundle.entry || bundle.entry <= 0) {
            return
        }
        let editingResources = JSON.parse(req.query.editingResources)
        for(let entry of bundle.entry) {
            let edit = editingResources.find((editingResource) => {
                return entry.resource.meta.profile.includes(editingResource.profile)
            })
            if(edit && !entry.resource.id) {
                entry.resource.id = edit.id
                entry.request = {
                    method: "PUT",
                    url: entry.resource.resourceType + '/' + edit.id
                }
            }
        }
    }
    let workflowQuestionnaires = nconf.get("workflow:questionnaire")
    let workflow = Object.keys(workflowQuestionnaires).find(wf => workflowQuestionnaires[wf].url === req.body.questionnaire)

    if (workflow) {

        let processor = workflow
        if (workflowQuestionnaires[workflow].hasOwnProperty('processor')) {
            processor = workflowQuestionnaires[workflow].processor
        }

        let details = nconf.get('workflow:processor:' + processor)
        if (details.length === 0 || (details.file.length === 0 && details.library.length === 0)) {
        //if (!details || (!details.file && !details.library)) {
            let outcome = {...outcomes.ERROR}
            outcome.issue[0].diagnostics = "Unable to find processor for this questionnaire: " + req.body.questionnaire + " (" + processor + ")"
            return res.status(500).json(outcome)
        }
        fhirModules.requireWorkflow(workflow, details.library, details.file).then((module) => {
            module.process(req).then((bundle) => {
                if(req.query.editing) {
                    setResourceIds(bundle)
                }
                fhirSecurity.preProcess(bundle).then((uuid) => {
                    fhirFilter.filterBundle("write", bundle, req.user)
                    let errorCheck = checkBundleForError(bundle)
                    if (errorCheck) {
                        fhirAudit.record(req, { code: "update", description: "Form " + req.body.questionnaire, success: false, error: "Refused" })
                        return res.status(401).json(errorCheck)
                    }
                    accountCheck(bundle).then((ok) => ok ? fhirAxios.create(bundle) : null).then((results) => {
                        if (!results) return
                        recordSaved(req, results)
                        if (module.postProcess) {
                            module.postProcess(req, results).then(() => {
                                fhirSecurity.postProcess(results, uuid).then((results) => {
                                    saveForm()
                                }).catch((err) => {
                                    logger.error(err.message)
                                    return res.status(500).json({err: err.message})
                                })
                            }).catch((err) => {
                                logger.error(err.message)
                                return res.status(500).json({err: err.message})
                            })
                        } else {
                            fhirSecurity.postProcess(results, uuid).then((results) => {
                                saveForm()
                            }).catch((err) => {
                                logger.error(err.message)
                                return res.status(500).json({err: err.message})
                            })
                        }
                    }).catch((err) => {
                        logger.error(err.message)
                        //return res.status( err.response.status ).json( err.response.data )
                        return res.status(500).json({err: err.message})
                    })
                }).catch((err) => {
                    logger.error(err.message)
                    return res.status(500).json(err)
                })
            }).catch((err) => {
                if (err === "Invalid input") {
                    logger.error(err)
                    return res.status(400).json(err)
                } else {
                    logger.error(err.message)
                    return res.status(500).json(err)
                }
            })
        }).catch((err) => {
            logger.error(err.message)
            let outcome = {...outcomes.ERROR}
            outcome.issue[0].diagnostics = "Error in module for this questionnaire: " + req.body.questionnaire + " (" + processor + ")"
            return res.status(500).json(outcome)
        })

    } else {
        fhirQuestionnaire.processQuestionnaire(req.body).then((bundle) => {
            if(req.query.editing) {
                setResourceIds(bundle)
            }
            fhirSecurity.preProcess(bundle).then((uuid) => {
                fhirFilter.filterBundle("write", bundle, req.user)
                let errorCheck = checkBundleForError(bundle)
                if (errorCheck) {
                    fhirAudit.record(req, { code: "update", description: "Form " + req.body.questionnaire, success: false, error: "Refused" })
                    return res.status(401).json(errorCheck)
                }

                accountCheck(bundle).then((ok) => ok ? fhirAxios.create(bundle) : null).then((results) => {
                    if (!results) return
                    recordSaved(req, results)
                    if (results.entry && results.entry.length > 0 && results.entry[0].response.location) {
                        req.body.subject = {reference: results.entry[0].response.location}
                    }
                    fhirSecurity.postProcess(results, uuid).then((results) => {
                        saveForm()
                    }).catch((err) => {
                        logger.error(err.message)
                        return res.status(500).json({err: err.message})
                    })
                }).catch((err) => {
                    logger.error(err.message)
                    //return res.status( err.response.status ).json( err.response.data )
                    return res.status(500).json({err: err.message})
                })


            }).catch((err) => {
                logger.error(err.message)
                return res.status(500).json(err)
            })


        }).catch((err) => {
            logger.error(err.message)
            return res.status(500).json(err)
        })

    }

})

module.exports = router
