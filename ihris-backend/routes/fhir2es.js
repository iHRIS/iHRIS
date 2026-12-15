const ExcelJS = require('exceljs');
const axios = require('axios')
const URI = require('urijs');
const async = require('async')
const os = require('os')
const fs = require('fs')
const { nanoid } = require('nanoid')
const express = require('express')
const router = express.Router()
const ihrissmartrequire = require('ihrissmartrequire')
const mixin = require('../mixin/generalMixin')
const logger = require('../winston')
const es = require('../modules/es')
const nconf = require('../modules/config')
const fhirAxios = require('../modules/fhir/fhirAxios')
const outcomes = ihrissmartrequire('config/operationOutcomes')
const reportAccess = require('../modules/reportAccess')
const fhirAudit = require('../modules/fhir/fhirAudit')

/*
 * A task controls who can open a report, for people and for other systems that
 * use a token. How it works and how to set it up: notes/report_access.md
 *
 * SECURITY: every route here must go through reportAccess. Being logged in is
 * not enough: these reports hold staff data, and Elasticsearch answers with
 * the server's own account, so it does not know who is asking.
 *
 * Never send an index, a script or a query to Elasticsearch as it came from
 * the browser. Use reportsFor() and buildSearch().
 */
// Refused or failed requests are recorded as AuditEvents, and every export
const recordReport = fhirAudit.recordResponse('report', {
  failuresOnly: true,
  description: (req) => req.path.split('/').filter(Boolean).slice(0, 2).join(' ')
})
router.use((req, res, next) =>
  req.path.startsWith('/export/') ? next() : recordReport(req, res, next))

const refuse = (res, err) => {
  if (err instanceof reportAccess.Refused) {
    return res.status(403).json({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'forbidden', diagnostics: err.message }]
    })
  }
  logger.error(err.message)
  return res.status(500).send()
}

/** Puts the reports on this index that the user may open in req.reports. */
const mayOpenIndex = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json(outcomes.NOTLOGGEDIN)
  }
  reportAccess.reportsFor(req.user, req.params.index).then((reports) => {
    req.reports = reports
    next()
  }).catch((err) => refuse(res, err))
}

const mayManageReports = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json(outcomes.NOTLOGGEDIN)
  }
  if (!reportAccess.canManageReports(req.user)) {
    return res.status(403).json(outcomes.DENIED)
  }
  next()
}

// Here :report is the ID of the report, not the name of its index
router.get('/cache/:report/:cacheTime?', mayManageReports, async (req, res) => {
  let reportID = req.params.report
  try {
    const reports = await reportAccess.allReports()
    if (!reports.some((report) => report.id === reportID)) {
      return res.status(404).json(outcomes.DENIED)
    }
  } catch (err) {
    return refuse(res, err)
  }
  let cacheTime = req.params.cacheTime || ""
  let server = nconf.get('elasticsearch:base') || "http://localhost:9200"
  let username = nconf.get("elasticsearch:username")
  let password = nconf.get("elasticsearch:password")
  if (nconf.get("fhir:flattener") === "fhir2es") {
    const {CacheFhirToES} = require('fhir2es')
    let cacheConfig = {
      ESBaseURL: server,
      ESUsername: username,
      ESPassword: password,
      ESMaxCompilationRate: nconf.get("elasticsearch:max_compiliation_rate") || "100000/1m",
      ESMaxScrollContext: nconf.get("elasticsearch:max_scroll_context") || "100000",
      FHIRBaseURL: nconf.get("fhir:base") || "http://localhost:8080/hapi/fhir",
      FHIRUsername: nconf.get("fhir:username"),
      FHIRPassword: nconf.get("fhir:password"),
      relationshipsIDs: [reportID],
      since: cacheTime,
    }
    let caching = new CacheFhirToES(cacheConfig)
    caching.cache().then(() => {
      return res.status(200).send()
    }).catch((err) => {
      console.log(err)
      return res.status(500).send()
    })
  } else if (nconf.get("fhir:flattener") === "fhir2sql") {
    const {CacheFhirToES} = require('fhir2sql')
    let cacheConfig = {
      FHIRBaseURL: nconf.get("fhir:base") || "http://localhost:8080/hapi/fhir",
      FHIRUsername: nconf.get("fhir:username"),
      FHIRPassword: nconf.get("fhir:password"),
      relationshipsIDs: [reportID],
      ESModulesBasePath: nconf.get("app:site:path") + "/modules/es",
      DBConnection: {
        database: nconf.get("database:name"),
        username: nconf.get("database:username"),
        password: nconf.get("database:password"),
        dialect: nconf.get("database:dialect") /* one of 'mysql' | 'postgres' | 'sqlite' | 'mariadb' | 'mssql' | 'db2' | 'snowflake' | 'oracle' */
      }
    }
    let caching = new CacheFhirToES(cacheConfig)
    caching.cache().then(() => {
      return res.status(200).send()
    }).catch((err) => {
      console.log(err)
      return res.status(500).send()
    })
  }
})


router.get('/indices', (req, res) => {
  if ( !req.user ) {
    return res.status(401).json( outcomes.NOTLOGGEDIN)
  }
  let relationships = []
  searchRels().then(() => {
    let indices = []
    let promises = []
    for(let rel of relationships) {
      promises.push(new Promise((resolve) => {
        let details = rel.resource.extension.find(ext => ext.url === 'http://ihris.org/fhir/StructureDefinition/iHRISReportDetails');
        let display = details.extension && details.extension.find((ext) => {
          return ext.url === 'label'
        })?.valueString
        let index = details.extension && details.extension.find((ext) => {
          return ext.url === 'name'
        })?.valueString
        if(index && reportAccess.canOpenReport(req.user, rel.resource.id)) {
          let url = URI(nconf.get('elasticsearch:base')).segment(index)
          url = url.toString()
          axios({
            method: 'GET',
            url,
            auth: {
              username: nconf.get('elasticsearch:username'),
              password: nconf.get('elasticsearch:password'),
            }
          }).then(() => {
            indices.push({
              name: index,
              display,
              id: rel.resource.id
            })
            resolve()
          }).catch(() => {
            resolve()
          })
        } else {
          resolve()
        }
      }))
    }
    Promise.all(promises).then(() => {
      return res.json(indices)
    }).catch(() => {
      res.status(500).send()
    })
  }).catch(() => {
    return res.status(500).send()
  })

  function searchRels() {
    return new Promise((resolve, reject) => {
      fhirAxios.search('Basic', {code: 'iHRISRelationship'}).then((rels) => {
        relationships = relationships.concat(rels.entry)
        if(rels.link) {
          let next = rels.link.find((link) => {
            return link.relation === 'next'
          })
          if(next) {
            followLinks(next.url).then(() => {
              return resolve()
            }).catch(() => {
              return reject()
            })
          } else {
            return resolve()
          }
        } else {
          return resolve()
        }
      }).catch((err) => {
        console.log(err);
        return reject()
      })
    })
  }

  function followLinks(link) {
    return new Promise((resolve, reject) => {
      let params = link.split('?')[1]
      let url = fhirAxios.baseUrl.href
      url += '?' + params
      fhirAxios.searchLink(url).then((rels) => {
        relationships = relationships.concat(rels.entry)
        if(rels.link) {
          let next = rels.link.find((link) => {
            return link.relation === 'next'
          })
          if(next) {
            followLinks(next.url).then(() => {
              return resolve()
            }).catch((err) => {
              console.log(err);
              return reject()
            })
          } else {
            return resolve()
          }
        } else {
          return resolve()
        }
      }).catch((err) => {
        console.log(err);
        return reject()
      })
    })
  }
})

router.get('/listFields/:index', mayOpenIndex, (req, res) => {
  let id = req.query.id
  if (!req.reports.some((report) => report.id === id)) {
    return res.status(403).json(outcomes.DENIED)
  }
  let index = req.params.index
  let relationship = {}
  let mappings = {}
  let fields = []
  async.parallel({
    rel: (callback) => {
      fhirAxios.read('Basic', id).then((response) => {
        relationship = response
        return callback(null)
      }).catch(() => {
        return callback(true)
      })
    },
    es: (callback) => {
      es.mappings(index).then((response) => {
        mappings = response
        return callback(null)
      }).catch(() => {
        return callback(true)
      })
    }
  }, (err) => {
    if(err) {
      return res.status(500).send()
    }
    let details = relationship.extension.find(ext => ext.url === 'http://ihris.org/fhir/StructureDefinition/iHRISReportDetails');
    let links = relationship.extension.filter(ext => ext.url === 'http://ihris.org/fhir/StructureDefinition/iHRISReportLink');
    details = mixin.flattenComplex(details.extension)
    let elements = details['http://ihris.org/fhir/StructureDefinition/iHRISReportElement']
    if(links.length > 0) {
      for(let link of links) {
        let flattenedLink = mixin.flattenComplex(link.extension);
        if(flattenedLink['http://ihris.org/fhir/StructureDefinition/iHRISReportElement']) {
          elements = elements.concat(flattenedLink['http://ihris.org/fhir/StructureDefinition/iHRISReportElement'])
        }
      }
    }
    if(elements.length > 0) {
      for(let element of elements) {
        let name = element.find((el) => {
          return el.url === 'name'
        })?.valueString
        let display = element.find((el) => {
          return el.url === 'display'
        })?.valueString
        let type = element.find((el) => {
          return el.url === 'type'
        })?.valueString
        if(!display || !name) {
          continue
        }
        for(let mapping in mappings) {
          if(mapping === name) {
            if(type) {
              mappings[mapping].type = type
            }
            let field = {
              name,
              display,
              type: mappings[mapping].type
            }
            if(mappings[mapping].fields && mappings[mapping].fields.keyword) {
              field.hasKeyword = true
            }
            fields.push(field)
          }
        }
      }
    }
    return res.json(fields)
  })
})

router.post("/export/:format/:index", fhirAudit.recordResponse('export', {
  description: (req) => `${req.params.index} as ${req.params.format}`
}), mayOpenIndex, (req, res) => {
  let searchQry
  try {
    searchQry = reportAccess.buildSearch(req.user, req.reports, req.body.query, {
      scripts: req.body.scripts,
      askedForOwnArea: req.body.reportOptions?.locationBasedConstraint
    })
  } catch (err) {
    return refuse(res, err)
  }
  const headers = req.body.headers
  if (!Array.isArray(headers) || !headers.every((h) => h && typeof h === 'object')) {
    return res.status(400).send()
  }
  if(req.params.format === 'xlsx') {
    return excelExport(req, res, searchQry)
  } else if(req.params.format === 'csv') {
    return csvExport(req, res, searchQry)
  }
  return res.status(400).send()
});

// The label becomes part of a file name and of a sheet name
const safeLabel = (label) =>
  String(label || '').replace(/[^\p{L}\p{N} _-]/gu, ' ').trim().slice(0, 31) || 'report'

// When each report was last refreshed, for the "Manage report" page
router.get('/syncdata/_search', mayManageReports, (req, res) => {
  sendSearch(res, 'syncdata', '_search', { size: 1000 })
})

const askElastic = (index, operation, data, query = {}) => axios({
  method: 'GET',
  url: URI(nconf.get('elasticsearch:base')).segment(index).segment(operation).addQuery(query).toString(),
  auth: {
    username: nconf.get('elasticsearch:username'),
    password: nconf.get('elasticsearch:password'),
  },
  data
})

/** Keeps values from outside the user's own area out of the lists of a chart. */
const hideOutsideValues = async (index, body, limit) => {
  for (const list of reportAccess.listsWithZero(body.aggs || body.aggregations)) {
    let values = []
    if (typeof list.field === 'string') {
      const response = await askElastic(index, '_search', {
        size: 0,
        query: { bool: { filter: [limit] } },
        aggs: { values: { terms: { field: list.field, size: 10000 } } }
      })
      values = response.data.aggregations.values.buckets.map((b) => b.key_as_string ?? b.key)
    }
    if (values.length) {
      list.include = values
      delete list.exclude
    } else {
      list.min_doc_count = 1
    }
  }
}

const search = async (req, res) => {
  const operation = req.params.operation
  if (!['_search', '_count'].includes(operation)) {
    return res.status(403).json(outcomes.DENIED)
  }
  let body
  try {
    body = reportAccess.buildSearch(req.user, req.reports, req.body, {
      scripts: req.body?.scripts,
      askedForOwnArea: req.body?.reportOptions?.locationBasedConstraint
    })
    const limit = reportAccess.ownAreaFilter(
      req.user, req.reports, req.body?.reportOptions?.locationBasedConstraint
    )
    if (limit) {
      await hideOutsideValues(req.params.index, body, limit)
    }
  } catch (err) {
    return refuse(res, err)
  }
  if (operation === '_count') {
    body = body.query ? { query: body.query } : {}
  }
  const query = {}
  for (const name of ['size', 'from']) {
    if (operation === '_search' && /^\d+$/.test(req.query[name])) {
      query[name] = req.query[name]
    }
  }
  if (req.query.filter_path === 'aggregations') {
    query.filter_path = 'aggregations'
  }
  sendSearch(res, req.params.index, operation, body, query)
}
router.get('/:index/:operation?', mayOpenIndex, search)
router.post('/:index/:operation?', mayOpenIndex, search)

const sendSearch = (res, index, operation, data, query = {}) => {
  askElastic(index, operation, data, query).then((response) => {
    res.status(200).json(response.data)
  }).catch((err) => {
    logger.error(err.message);
    return res.status(500).send()
  })
}

router.get('/populateFilter/:index/:field', mayOpenIndex, (req, res) => {
  let indexName = req.params.index
  let field = req.params.field
  if (!req.reports.some((report) => report.fields.some((f) => f.name === field))) {
    return res.status(403).json(outcomes.DENIED)
  }
  const dataType = req.query.dataType
  const hasKeyword = req.query.hasKeyword

  if(hasKeyword === 'true') {
    field = `${field}.keyword`
  }
  let body = {
    size: 0,
    aggs: {
      uniq_values: {
        composite: {
          size: 10000,
          sources: [
            { value: { terms: { field: field } } }
          ]
        }
      }
    }
  }
  // The list must not show values from outside the user's own area
  const limit = reportAccess.ownAreaFilter(req.user, req.reports)
  if (limit) {
    body.query = { bool: { filter: [limit] } }
  }
  let url = URI(nconf.get('elasticsearch:base')).segment(indexName).segment('_search').toString()
  let next = true
  let buckets = []
  async.whilst(
    callback1 => {
      return callback1(null, next !== false);
    },
    callback => {
      let options = {
        method: 'GET',
        url,
        auth: {
          username: nconf.get('elasticsearch:username'),
          password: nconf.get('elasticsearch:password'),
        },
        data: body
      };
      next = false;
      axios(options).then((response) => {
        buckets = buckets.concat(response.data.aggregations.uniq_values.buckets)
        if(response.data.aggregations.uniq_values.buckets.length > 0) {
          body.aggs.uniq_values.composite.after = {}
          body.aggs.uniq_values.composite.after.value = response.data.aggregations.uniq_values.after_key.value
          next = true
        }
        return callback(null, next);
      }).catch((err) => {
        logger.error(err.message);
        return res.status(500).send()
      })
    }, () => {
      return res.status(200).json(buckets)
    }
  );
  // //get filter data type
  // let url = URI(nconf.get('elasticsearch:base')).segment(indexName).segment('_mapping').toString()
  // const options = {
  //   method: 'GET',
  //   url,
  //   auth: {
  //     username: nconf.get('elasticsearch:username'),
  //     password: nconf.get('elasticsearch:password'),
  //   }
  // };
  // axios(options).then((mappings) => {
  //   let dataType = mappings.data[indexName].mappings.properties[field].type
    
  // }).catch((err) => {
  //   logger.error(err.message);
  //   return res.status(500).send()
  // })
})

function csvExport(req, res, searchQry) {
  let headers = req.body.headers;
  let label = safeLabel(req.body.label);
  let isSelected = req.body.selected;

  if (isSelected && isSelected.length > 0) {
    let rows = "";
    for (let header of headers) {
      if (!rows) {
        rows = header.text;
      } else {
        rows += "," + header.text;
      }
    }
    rows += os.EOL;
    for (let doc of isSelected) {
      let row;
      for (let header of headers) {
        if (row === undefined) {
          if (doc[header.value] === null || doc[header.value] === undefined) {
            console.log("doc: ", doc, "header", header);
            row = " ";
          } else {
            row = '"' + doc[header.value] + '"';
          }
        } else {
          if (doc[header.value] === null || doc[header.value] === undefined) {
            row += ",";
          } else {
            row += "," + '"' + doc[header.value] + '"';
          }
        }
      }
      rows += row + os.EOL;
    }
    if (!fs.existsSync(`${__dirname}/../tmp`)) {
      fs.mkdirSync(`${__dirname}/../tmp`);
    }
    let fileName = `${__dirname}/../tmp/${label}-${nanoid(10)}.csv`;
    fs.writeFileSync(fileName, rows);
    if (fs.existsSync(fileName)) {
      res.download(fileName);
      setTimeout(() => {
        fs.rm(fileName, { force: true }, () => {});
      }, 240000);
      // res.send(fileName.replace(`${__dirname}/..`, ""));
    }
  } else {
    es.getData(
        { indexName: req.params.index, searchQuery: searchQry },
        (err, documents) => {
          if (err) {
            return res.status(500).send();
          }
          let rows = "";
          for (let header of headers) {
            if (!rows) {
              rows = header.text;
            } else {
              rows += "," + header.text;
            }
          }
          rows += os.EOL;
          for (let doc of documents) {
            let row;
            for (let header of headers) {
              if (row === undefined) {
                if ((doc._source[header.value] === null || doc._source[header.value] === undefined) && (doc.fields?.[header.value] === null || doc.fields?.[header.value] === undefined)) {
                  row = " ";
                } else if(doc.fields && doc.fields[header.value]) {
                  row = '"' + doc.fields[header.value][0] + '"';
                } else {
                  row = '"' + doc._source[header.value] + '"';
                }
              } else {
                if ((doc._source[header.value] === null || doc._source[header.value] === undefined) && (doc.fields?.[header.value] === null || doc.fields?.[header.value] === undefined)) {
                  row += ",";
                } else if(doc.fields && doc.fields[header.value]) {
                  row += "," + '"' + doc.fields[header.value][0] + '"';
                } else {
                  row += "," + '"' + doc._source[header.value] + '"';
                }
              }
            }
            rows += row + os.EOL;
          }
          if (!fs.existsSync(`${__dirname}/../tmp`)) {
            fs.mkdirSync(`${__dirname}/../tmp`);
          }
          let fileName = `${__dirname}/../tmp/${label}-${nanoid(10)}.csv`;
          fs.writeFileSync(fileName, rows);
          if (fs.existsSync(fileName)) {
            res.download(fileName);
            setTimeout(() => {
              fs.rm(fileName, { force: true }, () => {});
            }, 240000);
            // res.send(fileName.replace(`${__dirname}/..`, ""));
          }
          //remove the file after 4 minutes
        }
    );
  }
}

function excelExport(req, res, searchQry) {
  let headers = req.body.headers;
  let label = safeLabel(req.body.label);

  const workbook = new ExcelJS.Workbook();
  const report = workbook.addWorksheet(label, {
    headerFooter:{firstHeader: label, firstFooter: label}
  });
  let sheetHeaders = []
  for (let header of headers) {
    sheetHeaders.push({
      header: header.text,
      key: header.value
    })
  }
  report.columns = sheetHeaders
  es.getData(
    { indexName: req.params.index, searchQuery: searchQry },
    (err, documents) => {
      if (err) {
        return res.status(500).send();
      }
      for (let doc of documents) {
        let row = {};
        for (let header of headers) {
          let value = ""
          if(doc.fields && doc.fields[header.value]) {
            value = doc.fields[header.value][0]
          } else if(doc._source[header.value]) {
            value = doc._source[header.value]
          }
          row[header.value] = value
        }
        report.addRow(row);
      }
      if (!fs.existsSync(`${__dirname}/../tmp`)) {
        fs.mkdirSync(`${__dirname}/../tmp`);
      }
      let fileName = `${__dirname}/../tmp/${label}-${nanoid(10)}.xlsx`;
      workbook.xlsx.writeFile(fileName).then(() => {
        res.download(fileName);
        //delete the file after 4 minutes
        setTimeout(() => {
          fs.rm(fileName, { force: true }, () => {});
        }, 240000);
      });
    }
  );
}
module.exports = router
