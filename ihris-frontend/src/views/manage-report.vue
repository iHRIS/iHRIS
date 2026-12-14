<template>
  <v-container class="py-5">
    <v-card>
      <v-card-title class="primary darken-1 white--text font-weight-bold justify-center">
        <v-icon class="mr-2" color="white">mdi-cog-sync-outline</v-icon>
        {{ $t(`App.menu.Manage Report`) }}

      </v-card-title>
      <v-card-text class="my-2">
        <template>
          <v-expansion-panels>
            <v-expansion-panel v-for="(item, index) in reportData" :key="index">
              <v-expansion-panel-header v-slot="{ open }">
                <v-row no-gutters>
                  <v-col cols="4">
                    <h4> {{ $t(`App.menu.${item.text}`) }} {{ $t(`App.hardcoded-texts.Report`) }}</h4>

                  </v-col>
                  <v-col
                      class="text--secondary"
                      cols="8"
                  >
                    <v-fade-transition leave-absolute>
                      <span v-if="open">{{ $t(`App.hardcoded-texts.Configure`) }} {{
                          $t(`App.menu.${item.text}`)
                        }} </span>
                      <v-row
                          v-else
                          no-gutters
                          style="width: 100%"
                      >
                        <v-col cols="6">
                          <h5>{{ $t(`App.hardcoded-texts.Last Began Indexing Time`) }}:
                            {{ item.last_began_indexing_time }}</h5>
                        </v-col>
                        <v-col cols="6">
                          <h5>{{ $t(`App.hardcoded-texts.Last Ended Indexing Time`) }}:
                            {{ item.last_ended_indexing_time }}</h5>
                        </v-col>
                      </v-row>
                    </v-fade-transition>
                  </v-col>
                  <v-progress-linear
                      v-if="cachingIndex&&item.reportFhirID === cachingIndexName"
                      buffer-value="0"
                      color="red-lighten-2"
                      stream
                  ></v-progress-linear>
                </v-row>
              </v-expansion-panel-header>
              <v-expansion-panel-content>
                <v-row
                    justify="space-between"
                    no-gutters
                >
                  <v-col cols="5">
                    <v-simple-table light>
                      <tbody>
                      <tr>
                        <td class="body-2" style="text-align: left">
                          {{ $t(`App.hardcoded-texts.Last Ended Indexing Time`) }}:
                          <strong>{{ item.last_ended_indexing_time }}</strong></td>
                      </tr>
                      <tr>
                        <v-expansion-panels>
                          <v-expansion-panel>
                            <v-expansion-panel-header>{{
                                $t(`App.hardcoded-texts.Meta Data`)
                              }}
                            </v-expansion-panel-header>
                            <v-expansion-panel-content>
                              <v-row
                                  no-gutters
                              >
                                <v-col
                                    class="py-2"
                                    cols="12"
                                >
                                  {{ $t(`App.hardcoded-texts.Index Name`) }}: <strong>{{
                                    item.indexName
                                  }}</strong>
                                </v-col>
                                <v-col v-if="flattener==='fhir2es'" class="py-2"
                                       cols="12"> {{
                                    $t(`App.hardcoded-texts.Last Began Indexing Time`)
                                  }}:<strong>{{ item.last_began_indexing_time }}</strong></v-col>
                                <v-col class="py-2" cols="12">{{
                                    $t(`App.hardcoded-texts.FHIR Report Version`)
                                  }}:<strong>{{ item.reportFhirMeta.versionId }}</strong></v-col>
                                <v-col class="py-2" cols="12">{{ $t(`App.hardcoded-texts.FHIR Report Name`) }}:
                                  <strong>{{ item.reportFhirID }}</strong>
                                </v-col>
                                <v-col class="py-2" cols="12"> {{
                                    $t(`App.hardcoded-texts.FHIR Report Last Updated`)
                                  }}:<strong>{{ item.reportFhirMeta.lastUpdated }}</strong></v-col>
                              </v-row>
                            </v-expansion-panel-content>
                          </v-expansion-panel>
                        </v-expansion-panels>
                      </tr>
                      </tbody>
                    </v-simple-table>
                  </v-col>
                  <v-col cols="6">
                    <v-row
                        align="center"
                        class="mt-2"
                        justify="space-around"
                    >
                      <v-tooltip bottom color="secondary">
                        <template v-slot:activator="{ on, attrs }">
                          <v-btn
                              :disabled="cachingIndex"
                              color="primary"
                              style="text-transform: none"
                              v-bind="attrs"
                              @click="cacheIndex(item.reportFhirID,item.last_ended_indexing_time)"
                              v-on="on"
                          >
                            <v-icon class="mr-2">mdi-reload</v-icon>
                            {{ $t(`App.hardcoded-texts.Reload`) }}
                          </v-btn>
                        </template>
                        <span>{{
                            $t(`App.hardcoded-texts.This will cache the report from the last time it was cached.`)
                          }}</span>
                      </v-tooltip>

                      <v-tooltip bottom color="secondary">
                        <template v-slot:activator="{ on, attrs }">
                          <v-btn
                              :disabled="cachingIndex"
                              color="secondary"
                              style="text-transform: none"
                              v-bind="attrs"
                              @click="cacheIndex(item.reportFhirID)"
                              v-on="on"
                          >
                            <v-icon class="mr-2">mdi-reload</v-icon>
                            {{ $t(`App.hardcoded-texts.Fresh Load`) }}
                          </v-btn>
                        </template>
                        <span>{{ $t(`App.hardcoded-texts.This will cache the report afresh`) }}</span>
                      </v-tooltip>

                    </v-row>
                  </v-col>
                </v-row>
              </v-expansion-panel-content>
            </v-expansion-panel>
          </v-expansion-panels>
        </template>
      </v-card-text>
    </v-card>
  </v-container>
</template>

<script>
export default {
  name: "manage-report",
  data: () => ({
    reportData: [],
    cachingIndex: false,
    cachingIndexName: "",
    flattener: "fhir2es"
  }),
  created() {
    this.loadReports()
  },
  methods:
      {
        // Every menu entry that opens a report. The menus can have any name and
        // any depth, so look at the address and not at the name
        reportEntries(menu) {
          return Object.values(menu || {}).flatMap((entry) => {
            if (entry.menu) return this.reportEntries(entry.menu)
            return /^\/?report\/[^/]+$/.test(entry.url || "") ? [entry] : []
          })
        },
        async getJson(url, options) {
          const response = await fetch(url, options)
          if (!response.ok) throw new Error(`${url} answered ${response.status}`)
          return response.json()
        },
        /** When each report was last refreshed, by index name. */
        async refreshTimes() {
          try {
            if (this.flattener === "fhir2es") {
              const data = await this.getJson("/es/syncdata/_search")
              return Object.fromEntries(data.hits.hits.map((hit) => [hit._id, {
                last_began_indexing_time: hit._source.lastBeganIndexingTime,
                last_ended_indexing_time: hit._source.lastEndedIndexingTime
              }]))
            }
            const rows = await this.getJson("/fhir2sql/reportData/fhir2sqlsyncdata", {
              method: "POST", headers: {
                "Content-Type": "application/json",
              },
            })
            return Object.fromEntries(rows.map((row) => [row.id, {
              last_began_indexing_time: row.last_began_indexing_time,
              last_ended_indexing_time: row.last_ended_indexing_time
            }]))
          } catch (err) {
            // Still list the reports, so that they can be refreshed
            console.log(err)
            return {}
          }
        },
        async loadReports() {
          const site = await this.getJson("/config/site")
          this.flattener = site.fhirFlattener || this.flattener
          const times = await this.refreshTimes()
          const details = "http://ihris.org/fhir/StructureDefinition/iHRISReportDetails"
          for (const entry of this.reportEntries(site.nav?.menu)) {
            try {
              const report = await this.getJson(`/fhir/Basic/${entry.url.split("/").pop()}`)
              const indexName = report.extension?.find(x => x.url === details)
                ?.extension.find(y => y.url === "name")?.valueString
              this.reportData.push({
                ...entry,
                ...times[indexName],
                indexName,
                reportFhirID: report.id,
                reportFhirMeta: report.meta
              })
            } catch (err) {
              console.log(err)
            }
          }
        },
        cacheIndex(indexName, cacheTime) {
          this.cachingIndex = true
          this.cachingIndexName = indexName
          let url = `/es/cache/${indexName}`
          if (cacheTime) {
            url = `/es/cache/${indexName}/${cacheTime}`
          }
          fetch(url).catch((err) => {
            console.log(err)
          }).then(() => {
            this.cachingIndex = false
            this.cachingIndexName = ""
          })
        }
      }
}
</script>
<style scoped>

</style>