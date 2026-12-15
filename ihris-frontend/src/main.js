import Vue from "vue"
import App from "./App.vue"
import router from "./router"
import store from "./store"
const fetchDefaults = require("fetch-defaults")
import * as Keycloak from 'keycloak-js';
import VueCookies from 'vue-cookies'
import IdleVue from "idle-vue"
import vuetify from "./plugins/vuetify"
import 'whatwg-fetch'
import fhirpath from "fhirpath"
import fhirutils from "./plugins/fhirutils"
import utils from "./plugins/utils"
import { i18n } from './i18n'
import axios from 'axios'

Vue.config.productionTip = false

Object.defineProperty(Vue.prototype, '$fhirpath', {
  value: fhirpath
})
Object.defineProperty(Vue.prototype, '$fhirutils', {
  value: fhirutils
})
Object.defineProperty(Vue.prototype, '$utils', {
  value: utils
})

Vue.use(require('vue-moment'));
export const eventBus = new Vue()
Vue.use(IdleVue, { eventEmitter: eventBus, store, idleTime: 900000, startAtIdle: false })

/*
 * iHRIS login: the server ends a session when the account is deactivated or
 * deleted, the password is changed elsewhere, or after 8 hours without use.
 * The next request then gets 401 "Not logged in": go to the login page rather
 * than leave a page that can no longer load anything. Other 401 answers (no
 * permission) are left to the page.
 */
const sessionEnded = (status, body) =>
  status === 401 && body && body.issue && body.issue[0] && body.issue[0].diagnostics === "Not logged in"
const toLogin = () => {
  if (!store.state.user.loggedin) return
  store.commit('logout')
  if (router.currentRoute.path !== "/") router.push("/").catch(() => {})
}
const watchForEndedSession = () => {
  const baseFetch = window.fetch
  window.fetch = (...args) => baseFetch(...args).then((response) => {
    if (response.status === 401) {
      response.clone().json().then((body) => {
        if (sessionEnded(401, body)) toLogin()
      }).catch(() => {})
    }
    return response
  })
  axios.interceptors.response.use(undefined, (error) => {
    if (error && error.response && sessionEnded(error.response.status, error.response.data)) toLogin()
    return Promise.reject(error)
  })
}

fetch("/config/app").then((response)=> {
  response.json().then(data => {
    store.state.idp = data.idp
    if(store.state.idp === 'keycloak') {
      let initOptions = {
        realm: data.keycloak.realm,
        clientId: data.keycloak.UIClientId,
        url: data.keycloak.baseURL,
        onLoad: 'login-required'
      }
      let keycloak = Keycloak(initOptions);
      const Plugin = {
        install(Vue) {
          Vue.$keycloak = keycloak
        }
      }

      Plugin.install = Vue => {
        Vue.$keycloak = keycloak
        Object.defineProperties(Vue.prototype, {
          $keycloak: {
            get() {
              return keycloak
            }
          }
        })
      }
      Vue.use(Plugin)
      keycloak.init({onLoad: initOptions.onLoad}).then( auth => {
        if (!auth) {
          window.location.reload();
        } else {
          window.fetch = fetchDefaults(fetch, {
            headers: {Authorization: `Bearer ${keycloak.token}`}
          })
          keycloak.loadUserInfo().then((userinfo) => {
            let user = {
              resourceType: 'Person',
              id: userinfo.sub,
              meta: {
                profile: ['http://ihris.org/fhir/StructureDefinition/ihris-person-user']
              },
              name: [{
                use: 'official',
                text: userinfo.name
              }],
              active: true
            }
            if(userinfo.email) {
              user.telecom = [{
                system: 'email',
                value: userinfo.email
              }]
            }
            fetch('/auth', {
              headers: {
                'Content-Type': 'application/json',
              },
              method: 'POST',
              body: JSON.stringify(user)
            }).then((response) => {
              response.json().then(data => {
                VueCookies.set('userObj', JSON.stringify(data), 'infinity')
                new Vue({
                  router,
                  store,
                  i18n,
                  vuetify,
                  render: h => h(App)
                }).$mount('#app')
              })
            }).catch((err) => {
              console.error(err)
            })
          })
          setInterval(() =>{
            keycloak.updateToken(70)
          }, 60000)
        }
      }).catch((err) => {
        console.log(err);
        alert("Keycloak access failed")
      });
    } else {
      Vue.prototype.$keycloak = null
      watchForEndedSession()
      new Vue({
        router,
        store,
        vuetify,
        i18n,
        render: h => h(App)
      }).$mount("#app")
    }
  })
})
