module.exports = {
  runtimeCompiler: true,
  publicPath: process.env.VUE_APP_PUBLIC_PATH || '/',
  // No .js.map files in production builds: they publish the readable source,
  // including a site's own (often private) pages. For a debug build:
  // VUE_APP_SOURCE_MAP=true npm run build
  productionSourceMap: process.env.VUE_APP_SOURCE_MAP === 'true',

  devServer: {
    proxy: {
      '^/fhir': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/auth': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/config': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/dashboards': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/mhero': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/es': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/fhir2sql': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/users': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/site': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/apps': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/ihrisapp': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      // Trailing slash: "^/audit" would also send the page /auditevent to the backend.
      '^/audit/': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/translator': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/tmp': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      },
      '^/taskAndRole': {
        target: 'http://localhost:3000/',
        logLevel: 'debug'
      }
    }
  },

  transpileDependencies: ["vuetify"],

  pluginOptions: {
    i18n: {
      locale: 'en',
      fallbackLocale: 'en',
      localeDir: 'locales',
      enableInSFC: false,
      includeLocales: false,
      enableBridge: true
    }
  }
};
