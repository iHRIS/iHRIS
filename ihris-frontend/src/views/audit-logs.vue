<template>
  <v-container class="mt-4" fluid>
    <v-card elevation="1">
      <v-card-title class="primary darken-1 white--text font-weight-bold justify-center">
        <v-icon class="mr-2" color="white">mdi-shield-search</v-icon>
        {{ t("Audit Logs") }}
      </v-card-title>

      <v-alert v-if="denied" type="warning" text class="ma-4">
        {{ t("You do not have permission to view the audit logs. Ask an administrator for the audit task.") }}
      </v-alert>

      <template v-else>
      <!-- Filters -->
      <v-card-text class="pb-0">
        <v-row dense>
          <v-col cols="12" sm="6" md="2">
            <v-text-field v-model="filters.from" :label="t('From')" type="date" dense outlined hide-details />
          </v-col>
          <v-col cols="12" sm="6" md="2">
            <v-text-field v-model="filters.to" :label="t('To')" type="date" dense outlined hide-details />
          </v-col>
          <v-col cols="12" sm="6" md="3">
            <v-text-field v-model="filters.user" :label="t('User e-mail or name')" dense outlined hide-details clearable @keyup.enter="search" />
          </v-col>
          <v-col cols="12" sm="6" md="3">
            <v-autocomplete v-model="filters.action" :items="actions" item-text="name" item-value="code" :label="t('Action')" dense outlined hide-details clearable />
          </v-col>
          <v-col cols="12" sm="6" md="2">
            <v-select v-model="filters.outcome" :items="outcomes" :label="t('Result')" dense outlined hide-details clearable />
          </v-col>
          <v-col cols="12" sm="6" md="3">
            <v-text-field v-model="filters.type" :label="t('Record type, e.g. Practitioner')" dense outlined hide-details clearable @keyup.enter="search" />
          </v-col>
          <v-col cols="12" sm="6" md="3">
            <v-text-field v-model="filters.record" :label="t('Record, e.g. Practitioner/123')" dense outlined hide-details clearable @keyup.enter="search" />
          </v-col>
          <v-col cols="12" sm="6" md="2">
            <v-text-field v-model="filters.address" :label="t('Address')" dense outlined hide-details clearable @keyup.enter="search" />
          </v-col>
          <v-col cols="12" md="4" class="d-flex align-center">
            <v-btn color="primary" class="mr-2" @click="search">
              <v-icon left>mdi-magnify</v-icon>{{ t("Search") }}
            </v-btn>
            <v-btn outlined class="mr-2" @click="clearFilters">{{ t("Clear") }}</v-btn>
            <v-btn outlined :loading="exporting" @click="exportCsv">
              <v-icon left>mdi-download</v-icon>{{ t("Export") }}
            </v-btn>
          </v-col>
        </v-row>
        <div class="mt-3">
          <span class="text-caption mr-2">{{ t("Quick views") }}:</span>
          <v-chip small class="mr-1 mb-1" @click="quick('failedLogins')">{{ t("Failed logins today") }}</v-chip>
          <v-chip small class="mr-1 mb-1" @click="quick('refused')">{{ t("Refused or failed, last 7 days") }}</v-chip>
          <v-chip small class="mr-1 mb-1" @click="quick('changes')">{{ t("Changes today") }}</v-chip>
          <v-chip small class="mr-1 mb-1" @click="quick('deletions')">{{ t("Deletions, last 30 days") }}</v-chip>
          <v-chip small class="mr-1 mb-1" @click="quick('roles')">{{ t("Role and password changes, last 30 days") }}</v-chip>
        </div>
      </v-card-text>

      <v-alert v-if="error" type="error" dense text class="ma-4">{{ error }}</v-alert>

      <!-- List -->
      <v-card-text>
        <v-data-table
            :headers="headers"
            :items="rows"
            :loading="loading"
            :options.sync="options"
            :server-items-length="total"
            :footer-props="{ 'items-per-page-options': [10, 20, 50, 100] }"
            item-key="id"
            class="elevation-1 audit-table"
            @click:row="openEvent"
        >
          <template v-slot:item.recorded="{ item }">
            <span class="text-no-wrap">{{ when(item.recorded) }}</span>
          </template>
          <template v-slot:item.user="{ item }">
            <div>{{ item.userName || item.userEmail || "?" }}</div>
            <div v-if="item.userName && item.userEmail" class="text-caption grey--text">{{ item.userEmail }}</div>
          </template>
          <template v-slot:item.actionName="{ item }">
            <v-chip x-small :color="actionColor(item.action)" text-color="white">{{ item.actionName || "?" }}</v-chip>
          </template>
          <template v-slot:item.record="{ item }">
            <div v-if="item.record">
              <div>{{ item.recordName || item.record }}</div>
              <div class="text-caption grey--text">
                {{ item.record }}<span v-if="item.version"> · {{ t("version") }} {{ item.version }}</span>
              </div>
            </div>
            <div v-else-if="item.description" class="text-caption">{{ item.description }}</div>
          </template>
          <template v-slot:item.success="{ item }">
            <v-icon v-if="item.success" color="success" small>mdi-check-circle</v-icon>
            <v-tooltip v-else bottom>
              <template v-slot:activator="{ on, attrs }">
                <v-icon color="error" small v-bind="attrs" v-on="on">mdi-alert-circle</v-icon>
              </template>
              <span>{{ item.reason || t("Failed") }}</span>
            </v-tooltip>
          </template>
        </v-data-table>
      </v-card-text>
      </template>
    </v-card>

    <!-- Details -->
    <v-dialog v-model="dialog" max-width="1100" scrollable>
      <v-card v-if="event">
        <v-card-title class="primary darken-1 white--text">
          {{ event.actionName }} · {{ when(event.recorded) }}
          <v-spacer />
          <v-btn icon dark @click="dialog = false"><v-icon>mdi-close</v-icon></v-btn>
        </v-card-title>
        <v-tabs v-model="tab" grow>
          <v-tab>{{ t("Event") }}</v-tab>
          <v-tab :disabled="!event.record">{{ t("Record") }}</v-tab>
          <v-tab :disabled="!event.user && !event.userEmail">{{ t("User") }}</v-tab>
        </v-tabs>
        <v-card-text style="min-height: 420px" class="pt-4">
          <v-tabs-items v-model="tab">

            <!-- Event -->
            <v-tab-item>
              <v-simple-table dense>
                <tbody>
                  <tr><th>{{ t("Time") }}</th><td>{{ when(event.recorded) }}</td></tr>
                  <tr><th>{{ t("Action") }}</th><td>{{ event.actionName }}</td></tr>
                  <tr>
                    <th>{{ t("Result") }}</th>
                    <td>
                      <span v-if="event.success" class="success--text">{{ t("Succeeded") }}</span>
                      <span v-else class="error--text">{{ t("Failed") }}<span v-if="event.reason">: {{ event.reason }}</span></span>
                    </td>
                  </tr>
                  <tr><th>{{ t("User") }}</th><td>{{ event.userName }} <span class="grey--text">{{ event.userEmail }}</span> <span class="grey--text">{{ event.user }}</span></td></tr>
                  <tr><th>{{ t("Address") }}</th><td>{{ event.address }}</td></tr>
                  <tr v-if="event.record"><th>{{ t("Record") }}</th><td>{{ event.recordName }} <span class="grey--text">{{ event.record }}<span v-if="event.version"> · {{ t("version") }} {{ event.version }}</span></span></td></tr>
                  <tr v-if="event.description"><th>{{ t("Description") }}</th><td>{{ event.description }}</td></tr>
                  <tr v-if="event.request"><th>{{ t("Request") }}</th><td><code>{{ event.request }}</code></td></tr>
                </tbody>
              </v-simple-table>
              <div class="mt-4">
                <v-btn small outlined class="mr-2 mb-2" :disabled="!event.userEmail && !event.userName" @click="focus('user')">
                  <v-icon left small>mdi-account-search</v-icon>{{ t("All events by this user") }}
                </v-btn>
                <v-btn small outlined class="mr-2 mb-2" :disabled="!event.address" @click="focus('address')">
                  <v-icon left small>mdi-ip-network</v-icon>{{ t("All events from this address") }}
                </v-btn>
                <v-btn small outlined class="mr-2 mb-2" :disabled="!event.record" @click="focus('record')">
                  <v-icon left small>mdi-history</v-icon>{{ t("History of this record") }}
                </v-btn>
                <v-btn small text class="mb-2" @click="showRaw = !showRaw">{{ showRaw ? t("Hide raw record") : t("Show raw record") }}</v-btn>
              </div>
              <pre v-if="showRaw && event.raw" class="raw">{{ JSON.stringify(event.raw, null, 2) }}</pre>
            </v-tab-item>

            <!-- Record -->
            <v-tab-item>
              <v-progress-linear v-if="recordLoading" indeterminate />
              <v-alert v-if="recordError" type="warning" dense text>{{ recordError }}</v-alert>
              <div v-if="record">
                <div class="d-flex align-center flex-wrap mb-3">
                  <div class="text-h6 mr-3">{{ record.name || record.record }}</div>
                  <v-chip v-if="record.deleted" small color="error" class="mr-2">{{ t("Deleted") }}</v-chip>
                  <span class="grey--text mr-4">{{ record.record }}</span>
                  <v-spacer />
                  <v-select
                      v-model="recordVersion"
                      :items="versionItems"
                      :label="t('Version')"
                      dense outlined hide-details
                      style="max-width: 280px"
                      @change="loadRecord"
                  />
                  <v-btn v-if="record.page && !record.deleted" small text color="primary" class="ml-2" @click="openRecordPage">
                    <v-icon left small>mdi-open-in-new</v-icon>{{ t("Open record") }}
                  </v-btn>
                </div>
                <div class="text-subtitle-2 mb-1">
                  <span v-if="record.previousVersion">{{ t("Changes from version") }} {{ record.previousVersion }} {{ t("to version") }} {{ record.version }}</span>
                  <span v-else>{{ t("Created in version") }} {{ record.version }}</span>
                </div>
                <v-simple-table dense class="changes mb-4">
                  <thead>
                    <tr><th>{{ t("Field") }}</th><th>{{ t("Before") }}</th><th>{{ t("After") }}</th></tr>
                  </thead>
                  <tbody>
                    <tr v-for="change in record.changes" :key="change.field">
                      <td class="text-caption">{{ change.field }}</td>
                      <td class="before">{{ change.before }}</td>
                      <td class="after">{{ change.after }}</td>
                    </tr>
                    <tr v-if="!record.changes.length"><td colspan="3" class="grey--text">{{ t("No changes") }}</td></tr>
                  </tbody>
                </v-simple-table>
                <v-btn small text @click="showFull = !showFull">{{ showFull ? t("Hide whole record") : t("Show whole record") }}</v-btn>
                <div v-if="showFull">
                  <fhir-page-view v-if="record.page" :id="recordId" :version="Number(record.version)" :page="record.page" />
                  <pre v-else class="raw">{{ JSON.stringify(record.resource, null, 2) }}</pre>
                </div>
              </div>
            </v-tab-item>

            <!-- User -->
            <v-tab-item>
              <v-progress-linear v-if="userLoading" indeterminate />
              <v-alert v-if="userError" type="warning" dense text>{{ userError }}</v-alert>
              <v-simple-table v-if="person" dense>
                <tbody>
                  <tr><th>{{ t("Name") }}</th><td>{{ person.name }}</td></tr>
                  <tr><th>{{ t("E-mail") }}</th><td>{{ person.email }}</td></tr>
                  <tr><th>{{ t("Account") }}</th><td>{{ person.user }} <v-chip v-if="!person.active" x-small color="error">{{ t("Inactive") }}</v-chip></td></tr>
                  <tr><th>{{ t("Roles") }}</th><td><v-chip v-for="role in person.roles" :key="role.reference" x-small class="mr-1">{{ role.name || role.reference }}</v-chip></td></tr>
                  <tr v-if="person.location"><th>{{ t("Area") }}</th><td>{{ person.location.name || person.location.reference }}</td></tr>
                  <tr><th>{{ t("Last login") }}</th><td>{{ person.lastLogin ? when(person.lastLogin) : "-" }}</td></tr>
                </tbody>
              </v-simple-table>
              <div v-else-if="!userLoading && event.userEmail" class="mb-3">
                {{ event.userName }} <span class="grey--text">{{ event.userEmail }}</span>
              </div>
              <div class="mt-4">
                <v-btn small outlined class="mr-2" @click="focus('user')">
                  <v-icon left small>mdi-account-search</v-icon>{{ t("All events by this user") }}
                </v-btn>
                <v-btn v-if="person" small text color="primary" @click="openUserPage">
                  <v-icon left small>mdi-open-in-new</v-icon>{{ t("Open account") }}
                </v-btn>
              </div>
            </v-tab-item>
          </v-tabs-items>
        </v-card-text>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script>
const today = () => new Date().toISOString().slice(0, 10)
const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)
const emptyFilters = () => ({
  from: null, to: null, user: null, action: null, outcome: null, type: null, record: null, address: null
})

export default {
  name: "audit-log",
  components: {
    "fhir-page-view": () => import("@/views/fhir-page-view")
  },
  data() {
    return {
      filters: emptyFilters(),
      applied: emptyFilters(),
      actions: [],
      rows: [],
      total: 0,
      options: { itemsPerPage: 20, page: 1 },
      loading: false,
      exporting: false,
      denied: false,
      error: null,
      dialog: false,
      tab: 0,
      event: null,
      showRaw: false,
      record: null,
      recordVersion: null,
      recordLoading: false,
      recordError: null,
      showFull: false,
      person: null,
      userLoading: false,
      userError: null,
    }
  },
  created() {
    this.getJson("/audit/actions").then((actions) => {
      this.actions = actions
    }).catch((err) => {
      if (err.status === 401 || err.status === 403) this.denied = true
      else this.error = err.message
    })
  },
  watch: {
    options: {
      handler() {
        this.load()
      },
      deep: true
    },
    tab(tab) {
      if (tab === 1 && this.event && this.event.record && !this.record && !this.recordLoading) {
        this.recordVersion = this.event.version || null
        this.loadRecord()
      }
      if (tab === 2 && this.event && !this.person && !this.userLoading) this.loadUser()
    }
  },
  computed: {
    headers() {
      return [
        { text: this.t("Time"), value: "recorded", sortable: false },
        { text: this.t("User"), value: "user", sortable: false },
        { text: this.t("Action"), value: "actionName", sortable: false },
        { text: this.t("Record"), value: "record", sortable: false },
        { text: this.t("Result"), value: "success", sortable: false, align: "center" },
        { text: this.t("Address"), value: "address", sortable: false },
      ]
    },
    outcomes() {
      return [
        { text: this.t("Succeeded"), value: "success" },
        { text: this.t("Refused or failed"), value: "failure" },
      ]
    },
    versionItems() {
      if (!this.record) return []
      return this.record.versions.map((v) => ({
        text: `${this.t("Version")} ${v.version}` + (v.at ? ` · ${this.when(v.at)}` : "") + (v.deleted ? ` · ${this.t("Deleted")}` : ""),
        value: v.version,
        disabled: v.deleted
      }))
    },
    recordId() {
      return this.record ? this.record.record.split("/")[1] : null
    }
  },
  methods: {
    /** The translation when there is one, otherwise the English text. */
    t(text) {
      const key = `App.hardcoded-texts.${text}`
      return this.$te(key) || this.$te(key, "en") ? this.$t(key) : text
    },
    when(value) {
      return value ? new Date(value).toLocaleString() : ""
    },
    async getJson(url) {
      const response = await fetch(url)
      let body = null
      try {
        body = await response.json()
      } catch (err) {
        body = null
      }
      if (!response.ok) {
        const message = (body && (body.message || (body.issue && body.issue[0] && body.issue[0].diagnostics))) ||
          (response.status === 403 ? this.t("You may not see this.") : `${this.t("Error")} ${response.status}`)
        const error = new Error(message)
        error.status = response.status
        throw error
      }
      return body
    },
    query(extra = {}) {
      const params = new URLSearchParams()
      for (const [key, value] of Object.entries(this.applied)) {
        if (value) params.append(key, value)
      }
      for (const [key, value] of Object.entries(extra)) params.append(key, value)
      return params.toString()
    },
    search() {
      this.applied = { ...this.filters }
      if (this.options.page !== 1) {
        this.options = { ...this.options, page: 1 }
      } else {
        this.load()
      }
    },
    clearFilters() {
      this.filters = emptyFilters()
      this.search()
    },
    quick(name) {
      const views = {
        failedLogins: { action: "110122", outcome: "failure", from: today() },
        refused: { outcome: "failure", from: daysAgo(7) },
        changes: { action: "update", from: today() },
        deletions: { action: "delete", from: daysAgo(30) },
        roles: { action: "role-change", from: daysAgo(30) },
      }
      this.filters = { ...emptyFilters(), ...views[name] }
      this.search()
    },
    async load() {
      this.loading = true
      this.error = null
      const count = this.options.itemsPerPage > 0 ? this.options.itemsPerPage : 100
      const offset = (this.options.page - 1) * count
      try {
        const data = await this.getJson(`/audit/events?${this.query({ count, offset })}`)
        this.rows = data.rows
        this.total = data.total
      } catch (err) {
        if (err.status === 401 || err.status === 403) this.denied = true
        this.error = err.message
        this.rows = []
        this.total = 0
      }
      this.loading = false
    },
    async exportCsv() {
      this.exporting = true
      try {
        const response = await fetch(`/audit/export?${this.query()}`)
        if (!response.ok) throw new Error(`${this.t("Error")} ${response.status}`)
        const url = window.URL.createObjectURL(await response.blob())
        const link = document.createElement("a")
        link.href = url
        link.download = "audit-events.csv"
        document.body.appendChild(link)
        link.click()
        link.remove()
        window.URL.revokeObjectURL(url)
      } catch (err) {
        this.error = err.message
      }
      this.exporting = false
    },
    async openEvent(row) {
      this.event = { ...row }
      this.tab = 0
      this.showRaw = false
      this.record = null
      this.recordError = null
      this.showFull = false
      this.person = null
      this.userError = null
      this.dialog = true
      try {
        this.event = await this.getJson(`/audit/events/${encodeURIComponent(row.id)}`)
      } catch (err) {
        this.error = err.message
      }
    },
    focus(what) {
      const filters = emptyFilters()
      if (what === "user") filters.user = this.event.userEmail || this.event.userName
      if (what === "address") filters.address = this.event.address
      if (what === "record") filters.record = this.event.record
      this.filters = filters
      this.dialog = false
      this.search()
    },
    async loadRecord() {
      if (!this.event || !this.event.record) return
      this.recordLoading = true
      this.recordError = null
      const version = this.recordVersion ? `?version=${encodeURIComponent(this.recordVersion)}` : ""
      try {
        this.record = await this.getJson(`/audit/record/${this.event.record}${version}`)
        this.recordVersion = this.record.version
      } catch (err) {
        this.record = null
        this.recordError = err.message
      }
      this.recordLoading = false
    },
    async loadUser() {
      const id = this.event.user && this.event.user.split("/")[1]
      if (!id) return
      this.userLoading = true
      this.userError = null
      try {
        this.person = await this.getJson(`/audit/user/${encodeURIComponent(id)}`)
      } catch (err) {
        this.userError = err.message
      }
      this.userLoading = false
    },
    openRecordPage() {
      const route = this.$router.resolve({ name: "resource_view", params: { page: this.record.page, id: this.recordId } })
      window.open(route.href, "_blank")
    },
    openUserPage() {
      const route = this.$router.resolve({ name: "resource_view", params: { page: "user", id: this.person.user.split("/")[1] } })
      window.open(route.href, "_blank")
    },
    actionColor(action) {
      if (["delete"].includes(action)) return "red darken-1"
      if (["create", "signup"].includes(action)) return "green darken-1"
      if (["update", "patch", "translation"].includes(action)) return "blue darken-1"
      if (["role-change", "password-reset", "password-change", "password-reset-request", "token", "app-install", "app-uninstall"].includes(action)) return "deep-purple"
      if (["110122", "110123"].includes(action)) return "blue-grey"
      if (["export", "report"].includes(action)) return "orange darken-2"
      return "grey"
    }
  }
}
</script>

<style scoped>
.audit-table >>> tbody tr {
  cursor: pointer;
}
.raw {
  background: #f5f5f5;
  padding: 12px;
  font-size: 12px;
  max-height: 400px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
.changes .before {
  background: #fdecea;
  word-break: break-word;
}
.changes .after {
  background: #e8f5e9;
  word-break: break-word;
}
tbody th {
  white-space: nowrap;
  width: 1%;
  padding-right: 24px !important;
}
</style>
