const express = require('express');
// Errors in async route handlers go to the error handler at the end of
// startUp, instead of stopping iHRIS. Must stay before any route
require('./modules/asyncErrors');
const fileUpload = require('express-fileupload');
const redis = require('redis');
const session = require('express-session');
const path = require('path');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const tokenAuth = require('./modules/tokenAuth');
const morgan = require('morgan');
const winston = require('winston');
const fs = require('fs');
const { createProxyMiddleware } = require('http-proxy-middleware');
const cors = require('cors');
const RedisStore = require('connect-redis')(session);
const axios = require('axios');
const ihrissmartrequire = require('ihrissmartrequire')
const outcomes = ihrissmartrequire('config/operationOutcomes')
const logger = require('./winston');
const user = require('./modules/user');
const generalMixin = require('./mixin/generalMixin');
const defaultSetups = require('./defaultSetup');
const nconf = require('./modules/config');
const fhirModules = require('./modules/fhir/fhirModules');
const fhirReports = require('./modules/fhir/fhirReports');

const appsitepath =  global["appsitepath" + process.pid]
//const appcorepath =  global["appcorepath" + process.pid]

const app = express();

// A failed promise that nothing handled, outside any request (a timer, a
// background job): write it to the log instead of stopping iHRIS for every
// user. Errors inside a request are handled by modules/asyncErrors.js
if (!process.listenerCount('unhandledRejection')) {
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection: ' + ((reason && reason.stack) || reason));
  });
}

// iHRIS normally runs behind nginx, so every request comes from 127.0.0.1.
// Trust the visitor address that the proxy on this server sends (in
// X-Forwarded-For), and only from there, so it cannot be faked from outside.
// To change it, set IHRIS_TRUST_PROXY to a value of Express's "trust proxy"
// setting, for example the address of a proxy on another server.
app.set('trust proxy', process.env.IHRIS_TRUST_PROXY || 'loopback');

// Add security headers for HTTPS
app.use((req, res, next) => {
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(fileUpload({
  createParentPath: true,
}));

app.use(cors());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'DELETE, PUT, GET, POST');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
  next();
});

let configLoaded = false;

async function startUp() {

  await nconf.loadRemote();

  generalMixin.removeDir(`${__dirname}/tmp`);
  try {
    const reportsRunning = await fhirReports.setup();
    if (reportsRunning) {
      fhirReports.runReports();
    } else {
      logger.error('Failed to start up reports to ElasticSearch.');
    }
  } catch (err) {
    logger.error(err);
  }

  const redisClient = redis.createClient(nconf.get('redis:url'));
  const store = new RedisStore({
    client: redisClient,
  });

  let keycloak;
  if (nconf.get('app:idp') === 'keycloak') {
    keycloak = require('./modules/keycloakConnect').initKeycloak(store);
  }

  const isLoggedIn = (req, res, next) => {
    if (nconf.get('app:idp') === 'keycloak') {
      // SECURITY: never add /apps/install here. Anyone could then install an app
      // that runs in every user's browser. See routes/apps.js
      const unauthenticatedRoutes = ['/config/app', '/translator/getTranslatedLanguages', '/translator/getLocale/en'];
      if (unauthenticatedRoutes.includes(req.path)) {
        return next();
      }
      if (req.cookies && req.cookies.userObj) {
        req.user = user.restoreUser(JSON.parse(req.cookies.userObj));
        return keycloak.protect()(req, res, next);
      }
      if (req.headers.authorization) {
        // Update protocol for auth endpoint based on current request
        const protocol = req.secure ? 'https' : 'http';
        axios({
          url: `${protocol}://localhost:${nconf.get('app:port')}/auth`,
          method: 'POST',
          headers: {
            Authorization: req.headers.authorization,
          },
        }).then((resp) => {
          if (resp.data.resource) {
            req.user = user.restoreUser(resp.data);
            return keycloak.protect()(req, res, next);
          }
        }).catch((err) => {
          logger.error(err);
          return res.status(500).send();
        });
      } else {
        return res.status(401).json()
      }
    } else if (nconf.get('app:idp') === 'ihris') {
      const unauthenticatedRoutes = ['/', 'favicon.ico', '/flag_en.svg', '/config/app', '/auth', '/fhir/DocumentReference/page-home/$html', '/config/site', '/translator/getTranslatedLanguages'];
      // The pages opened from the e-mailed password links. They only return
      // the web page; the password is set through /auth with the token
      const linkPages = ['/reset-password', '/change-password'];
      if (unauthenticatedRoutes.includes(req.path) || (req.method === 'GET' && linkPages.includes(req.path)) || req.path.startsWith('/css') || req.path.startsWith('/js') || req.path.startsWith('/images') || req.path.startsWith('/translator/getLocale/')) {
        return next();
      }
      const refuse = () => {
        res.setHeader('Access-Control-Allow-Origin', "*");
        res.set('Access-Control-Allow-Credentials', true);
        return res.status(401).json(outcomes.NOTLOGGEDIN);
      };
      const loggedOut = !req.user || req.user?.resource?.id === 'ihris-user-loggedout';
      const [scheme, token] = String(req.headers.authorization || '').split(' ');
      if (loggedOut && token && /^bearer$/i.test(scheme)) {
        // API access when iHRIS is the IDP. The token names the user only; their
        // current account and permissions are loaded: see modules/tokenAuth.js
        return tokenAuth.verify(token).then((found) => {
          if (!found) return refuse();
          req.user = found;
          return next();
        }).catch((err) => {
          logger.error('Token check failed: ' + err.message);
          return refuse();
        });
      }
      if (loggedOut) return refuse();
      return next();
    } else {
      return next();
    }
  };

  app.use(morgan('dev'));

  // const indexRouter = require('./routes/index')
  const configRouter = require('./routes/config');
  const authRouter = require('./routes/auth');
  const fhir2esRouter = require('./routes/fhir2es');
  let fhir2sqlRouter
  if(nconf.get("fhir:flattener") === "fhir2sql") {
    fhir2sqlRouter = require('./routes/fhir2sql');
  }
  const questionnaireRouter = require('./routes/questionnaire');
  const fhirRouter = require('./routes/fhir');
  const ihrisApps = require('./routes/apps');
  const mheroRouter = require('./routes/mhero');
  const translatorRouter = require('./routes/core-apps/ihris-google-translator/index');
  const taskAndRoleRouter = require('./routes/core-apps/ihris-task-and-role/index')
  const limit = nconf.get('express:limit') || '50mb';
  app.use(express.json({
    type: (req) => {
      let contenttypes = ["application/json", "application/fhir+json"]
      if(req.path.startsWith("/dashboards/") || !contenttypes.includes(req.headers['content-type'])) {
        return false
      }
      return true
    },
    limit,
  }));
  app.use(express.urlencoded({
    extended: false,
    limit,
  }));
  app.use(cookieParser());
  app.use(session({
    store,
    secret: nconf.get('session:secret') || crypto.randomBytes(64).toString('hex'),
    resave: false,
    saveUninitialized: false,
    // A session ends after session:idleHours (default 8) without a request.
    // rolling: each request starts the time again, in the cookie and in Redis
    rolling: true,
    // Add secure flag for HTTPS
    cookie: {
      secure: nconf.get('app:protocal') && nconf.get('app:protocal').toLowerCase() === 'https',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: Math.max(0.25, Number(nconf.get('session:idleHours')) || 8) * 60 * 60 * 1000
    }
  }));

  // app.use(express.static(path.join(__dirname, 'public')))

  // app.use('/', indexRouter)

  // Recorded as AuditEvents. Logins are recorded in the auth routes
  const fhirAudit = require('./modules/fhir/fhirAudit');
  // Sign-up and reset requests always answer the same, so routes/passportAuth.js
  // records them itself with what really happened
  const userFromQuery = (req) => {
    const id = (req.body && req.body.userId) || req.query.userId;
    return typeof id === 'string' && /^[A-Za-z0-9.-]{1,64}$/.test(id) ? 'Person/' + id : undefined;
  };
  app.post('/auth/reset-password', fhirAudit.recordResponse('password-reset', { what: userFromQuery }));
  app.post('/auth/change-password', fhirAudit.recordResponse('password-change', { what: userFromQuery }));
  app.use('/taskAndRole', fhirAudit.recordResponse('role-change', {
    what: (req, body) => {
      const r = body && body.resourceType && body.id ? body : req.body;
      return r && r.resourceType && r.id
        ? `${r.resourceType}/${r.id}` + (r.meta && r.meta.versionId ? `/_history/${r.meta.versionId}` : '')
        : undefined;
    },
    description: (req) => req.path.replace(/^\//, ''),
  }));
  app.use('/auth', authRouter);
  if (keycloak) {
    app.use(keycloak.middleware());
  } else {
    app.use(authRouter.passport.initialize());
    app.use(authRouter.passport.session());
  }

  
  // mounting site routes that dont require authentication
  mountCustomRoute("false")
  // end of mounting site routes that dont require authentication
  app.use(isLoggedIn);
  // mounting site routes that must be authenticated
  mountCustomRoute("true")
  // end of mounting site routes that must be authenticated

  // Kibana dashboards through iHRIS:
  // - only users with the Dashboard menu task, or full administrators;
  // - users act in Kibana as kibana:username / kibana:password, which should be
  //   a read-only Kibana account. Without it the Elasticsearch account is used,
  //   as before, which is usually a superuser: every dashboard user could then
  //   read, change or delete any data in Elasticsearch;
  // - full administrators act as the Elasticsearch account and keep all of Kibana;
  // - Dev Tools (any Elasticsearch command) and Kibana's management pages are
  //   for full administrators only, whatever the Kibana account allows.
  const kibanaUser = nconf.get('kibana:username')
  if (!kibanaUser) {
    logger.warn('kibana:username is not set: dashboard users act in Kibana as the Elasticsearch account (' + nconf.get('elasticsearch:username') + ')')
  }
  const basicAuth = (user, pass) => 'Basic ' + Buffer.from(user + ':' + (pass || '')).toString('base64')
  const KIBANA_ADMIN_ONLY = /^\/(app\/(dev_tools|management)|api\/console)(\/|$)/i
  app.use('/dashboards', (req, res, next) => {
    const admin = !!req.user && req.user.hasPermissionByName('*', '*') === true
    if (!admin && !(req.user && req.user.hasPermissionByName('special', 'navigation', 'dashboard') === true)) {
      return res.status(403).json(outcomes.DENIED)
    }
    let kibanaPath
    try { kibanaPath = path.posix.normalize(decodeURIComponent(req.path)) } catch (err) { return res.status(400).json(outcomes.ERROR) }
    if (!admin && KIBANA_ADMIN_ONLY.test(kibanaPath)) {
      return res.status(403).json(outcomes.DENIED)
    }
    req.kibanaAuth = (admin || !kibanaUser)
      ? basicAuth(nconf.get('elasticsearch:username'), nconf.get('elasticsearch:password'))
      : basicAuth(kibanaUser, nconf.get('kibana:password'))
    next()
  })
  // This has to be before the body parser or it won't proxy a POST body
  app.use('/dashboards', createProxyMiddleware({
    target: nconf.get('kibana:base') || 'http://localhost:5601',
    // the account is chosen per user above; never one sent by the browser
    onProxyReq: (proxyReq, req) => { proxyReq.setHeader('authorization', req.kibanaAuth) },
    // headers: { 'kbn-xsrf': true },
    // changeOrigin: true,
    // ws: true,
    // followRedirects: true
  }));

  app.use('/config', configRouter);
  app.use('/mhero', mheroRouter);
  app.use('/translator', translatorRouter);
  app.use('/taskAndRole', taskAndRoleRouter);
  app.use('/tmp', express.static('tmp'));
  app.get('/test', (req, res) => {
    res.status(200).json({
      user: req.user,
      secure: req.secure,
      protocol: req.protocol
    });
  });

  app.use('/fhir', questionnaireRouter);
  app.use('/fhir', fhirRouter);
  app.use('/apps', ihrisApps);
  app.use('/audit', require('./routes/audit'));
  app.use('/es', fhir2esRouter);
  if(nconf.get("fhir:flattener") === "fhir2sql") {
    app.use('/fhir2sql', fhir2sqlRouter);
  }

  const loadModules = nconf.get('modules');
  if (loadModules) {
    const modPaths = Object.keys(loadModules);
    for (const mod of modPaths) {
      try {
        const reqMod = await fhirModules.require(loadModules[mod]);
        if (reqMod) {
          logger.info(`Loading ${mod} (${loadModules[mod]}) to app.`);
          app.use(`/${mod}`, reqMod);
        }
      } catch (err) {
        logger.error(`Failed to load module ${mod} (${loadModules[mod]})`, err);
      }
    }
  }

  function mountCustomRoute(authenticate) {
    const siteRoutes = nconf.get('app:site:routes');
    for (const route in siteRoutes) {
      //this ensures that everything is authenticated unless the authenticate parameter is set and its values is false
      if(siteRoutes[route].hasOwnProperty("authenticate") && siteRoutes[route].authenticate !== authenticate) {
        continue
      } else if(!siteRoutes[route].hasOwnProperty("authenticate") && authenticate === "false") {
        continue
      }
      const routePath = path.join(nconf.get('app:site:path'), `routes/${siteRoutes[route].path}`);
      let mountPoint = `/${siteRoutes[route].mount}`;
      mountPoint = mountPoint.replace('//', '/');
      if (fs.existsSync(routePath)) {
        const siteRoute = require(routePath);
        try {
          app.use(mountPoint, siteRoute);
        } catch (error) {
          console.log(error);
        }
      } else {
        winston.error(`Route file defined with mount point ${mountPoint} was not found`);
      }
    }
  }

  // Fallback for the vue router using history mode
  app.use('/ihrisapp', express.static(path.join(__dirname, 'apps')));

  // site-owned assets (custom flags, logos, favicon) take precedence over the copied frontend build in public/
  app.use(express.static(path.join(appsitepath, 'site-assets')));
  app.use(express.static(path.join(appsitepath, 'public')));
  app.use((req, res) => {
    res.sendFile(path.join(appsitepath, 'public/index.html'));
  });
  // SECURITY: the last handler for errors from any route. It writes the
  // details to the log and answers with a plain message. Without it, Express
  // sends the stack trace and file paths to the browser unless NODE_ENV is
  // "production". Keep it last
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = Number(err && (err.status || err.statusCode));
    const clientError = status >= 400 && status < 500;
    const who = req.user && req.user.resource ? 'Person/' + req.user.resource.id : 'not logged in';
    if (clientError) {
      logger.warn(`${req.method} ${req.originalUrl} (${who}): ${status} ${err.message}`);
    } else {
      logger.error(`${req.method} ${req.originalUrl} (${who}) failed: ${(err && err.stack) || err}`);
    }
    if (res.headersSent) {
      // Part of the answer has gone already: end it
      return res.end();
    }
    if (clientError) {
      return res.status(status).json({ message: err.expose ? err.message : 'Bad request' });
    }
    return res.status(500).json({ message: 'Request failed' });
  });
  configLoaded = true;
}

defaultSetups.initialize().then(() => {
  startUp();
}).catch(() => {
  logger.warn('iHRIS may have issues running because of above error(s)');
  startUp();
});

app.whenReady = () => new Promise((resolve) => {
  const idx = setInterval(() => {
    if (configLoaded === true) {
      clearInterval(idx);
      resolve();
    }
  }, 100);
});

module.exports = app;
