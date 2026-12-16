/*
 * Errors in async route handlers.
 *
 * Express 4 does not look at what a route handler returns. When an async
 * handler fails (a FHIR search that answers 400, a missing record), the
 * rejected promise is never handled and Node stops the whole of iHRIS. This
 * hands such an error to Express (next(err)), the same as an error thrown by
 * a normal handler, so the error handler in app.js answers that one request
 * and iHRIS keeps running. It covers core routes and every site's routes.
 *
 * Load it once, before any request is handled.
 */
const Layer = require('express/lib/router/layer')

if (!Layer.prototype.handle_request.ihrisAsyncErrors) {
  const handleRequest = function handle(req, res, next) {
    const fn = this.handle
    if (fn.length > 3) {
      // An error handler: not called for a normal request
      return next()
    }
    try {
      const result = fn(req, res, next)
      if (result && typeof result.then === 'function' && typeof result.catch === 'function') {
        result.catch((err) => next(err || new Error('Request handler failed')))
      }
    } catch (err) {
      next(err)
    }
  }
  handleRequest.ihrisAsyncErrors = true
  Layer.prototype.handle_request = handleRequest
}

module.exports = Layer
