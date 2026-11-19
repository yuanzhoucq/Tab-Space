<template>
  <div class="archive-view" data-testid="archive-view">
    <div class="archive-toolbar" data-testid="archive-status">
      <!-- What gets saved, and where it lives, is told on demand instead of
           in a standing paragraph above the list. -->
      <div class="archive-chips" ref="chips">
        <div class="archive-help">
          <button type="button" class="archive-help-chip" data-testid="archive-help"
                  :aria-expanded="openPopover === 'help' ? 'true' : 'false'" @click="togglePopover('help')">
            <v-icon name="info" class="archive-help-icon"></v-icon>
            <span>{{ lang.archiveHowItWorks }}</span>
          </button>
          <div v-if="openPopover === 'help'" class="archive-help-popover" role="dialog"
               :aria-label="lang.archiveHowItWorks" data-testid="archive-help-popover">
            <p class="archive-help-title">{{ lang.archiveSwitch }}</p>
            <ul class="archive-help-points">
              <li>
                <span class="archive-help-point-icon"><v-icon name="archive"></v-icon></span>
                <span>{{ lang.archiveHelpWhat }}</span>
              </li>
              <li>
                <span class="archive-help-point-icon"><v-icon name="slash"></v-icon></span>
                <span>{{ lang.archiveHelpNot }}</span>
              </li>
            </ul>
            <p v-if="archive.lastCapturedAt" class="archive-help-note">{{ lastSavedText }}</p>
          </div>
        </div>
        <div class="archive-help">
          <button type="button" class="archive-help-chip" data-testid="archive-local"
                  :aria-expanded="openPopover === 'local' ? 'true' : 'false'" @click="togglePopover('local')">
            <v-icon name="monitor" class="archive-help-icon"></v-icon>
            <span>{{ lang.archiveLocalOnly }}</span>
          </button>
          <div v-if="openPopover === 'local'" class="archive-help-popover" role="dialog"
               :aria-label="lang.archiveLocalOnly" data-testid="archive-local-popover">
            <p class="archive-help-title">{{ lang.archiveLocalOnly }}</p>
            <ul class="archive-help-points">
              <li>
                <span class="archive-help-point-icon"><v-icon name="monitor"></v-icon></span>
                <span>{{ lang.archiveLocalWhere }}</span>
              </li>
              <li>
                <span class="archive-help-point-icon"><v-icon name="cloud"></v-icon></span>
                <span>{{ lang.archiveLocalSync }}</span>
              </li>
            </ul>
          </div>
        </div>
      </div>
      <label class="archive-switch">
        <span>{{ lang.archiveSwitch }}</span>
        <toggle-button
            data-testid="archive-toggle"
            :value="archive.enabled"
            :sync="true"
            :width="36"
            :height="20"
            :color="{checked: '#fa8072', unchecked: '#ccc'}"
            @change="setEnabled"
        />
      </label>
    </div>
    <p v-if="!archive.enabled" class="archive-note" data-testid="archive-off">{{ lang.archiveDisabled }}</p>
    <p v-else-if="archive.needsSiteAccess" class="archive-note" data-testid="archive-needs-access">
      {{ lang.archiveNeedsSiteAccess }}
    </p>
    <p v-if="retentionLimited" class="archive-note" data-testid="archive-retention">
      {{ retentionText }}
      <button v-if="archive.hiddenCount > 0" type="button" class="archive-upgrade-link"
              data-testid="archive-show-hidden" @click="showUpgrade">{{ lang.archiveShowHidden }}</button>
    </p>

    <div v-if="searching && displayArchiveEntries.length === 0" class="archive-empty"
         data-testid="archive-no-matches">
      {{ lang.nothingHere }}
    </div>
    <div v-else-if="archive.entries.length === 0" class="archive-empty" data-testid="archive-empty">
      {{ lang.archiveNothingYet }}
    </div>

    <!-- Each title carries its own day, so the list needs no day headings. -->
    <section v-if="displayArchiveEntries.length > 0" class="archive-list">
      <!-- Titles only, like the session list in that view: one card, one
           row an entry, and a click on the row shows its pages. -->
      <div v-if="titlesOnlyView" class="titles-card">
        <div v-for="entry in displayArchiveEntries" :key="entry.id" class="titles-row"
             :data-testid="`archive-entry-${entry.id}`">
          <div class="titles-summary" @click="toggle(entry)">
            <span class="titles-title">{{ periodLabel(entry) }}</span>
            <span v-if="chipLabel(entry)" class="source-chip titles-tag" data-testid="archive-chip">
              <v-icon :name="chipIcon(entry)"></v-icon>{{ chipLabel(entry) }}
            </span>
            <span class="titles-spacer" aria-hidden="true"></span>
            <span class="titles-count">{{ countLabel(entry) }}</span>
            <!-- Open windows are closed, not deleted: what closes stays here. -->
            <button v-if="closableWindows(entry).length > 0" type="button" class="btn close-btn"
                    data-testid="archive-close" :aria-label="lang.archiveClose" :title="lang.archiveClose"
                    @click.stop="closeEntry(entry)">
              <v-icon name="x-square" class="btn-icon"></v-icon>
            </button>
            <button v-else-if="!entryOpen(entry)" type="button" class="btn del-btn" data-testid="archive-delete"
                    :aria-label="lang.archiveDelete" :title="lang.archiveDelete" @click.stop="remove(entry)">
              <v-icon name="trash-2" class="btn-icon"></v-icon>
            </button>
            <button type="button" class="btn keep-btn" data-testid="archive-keep"
                    :aria-label="lang.archiveKeep" :title="lang.archiveKeep"
                    :disabled="pendingId === entry.id" @click.stop="keep(entry)">
              <v-icon name="bookmark" class="btn-icon"></v-icon>
            </button>
            <button type="button" class="btn restore-btn" data-testid="archive-open"
                    :aria-label="lang.archiveOpenAll" :title="lang.archiveOpenAll"
                    :disabled="restorableWindows(entry).length === 0" @click.stop="openAll(entry)">
              <v-icon name="external-link" class="btn-icon" :stroke-width="2.4"></v-icon>
            </button>
          </div>
          <ul v-if="expanded[entry.id]" class="archive-sites titles-sites">
            <template v-for="row in siteRows(entry, entry.sites)">
            <li v-if="row.window" :key="row.key" :class="['archive-window', {'archive-window-open': row.open}]"
                data-testid="archive-window">
              <span><i v-if="row.open" class="archive-window-dot" aria-hidden="true"></i>{{ row.label }}</span>
              <button type="button" class="btn restore-btn" data-testid="archive-open-window"
                      :aria-label="lang.archiveOpenWindow" :title="lang.archiveOpenWindow" @click.stop="openWindow(entry, row.window)">
                <v-icon name="external-link" class="btn-icon" :stroke-width="2.4"></v-icon>
              </button>
              <button type="button" class="btn keep-btn" data-testid="archive-keep-window"
                      :aria-label="lang.archiveKeepWindow" :title="lang.archiveKeepWindow"
                      :disabled="pendingWindow === row.windowKey" @click.stop="keepWindow(entry, row)">
                <v-icon :name="archiveKeptWindow === row.windowKey ? 'check' : 'bookmark'" class="btn-icon"></v-icon>
              </button>
              <button v-if="closable(entry, row.window)" type="button" class="btn close-btn"
                      data-testid="archive-close-window" :aria-label="lang.archiveCloseWindow"
                      :title="lang.archiveCloseWindow" @click.stop="closeWindows(entry, [row.window])">
                <v-icon name="x-square" class="btn-icon"></v-icon>
              </button>
              <button v-else-if="windowDeletable(entry, row.window)" type="button" class="btn del-btn"
                      data-testid="archive-delete-window" :aria-label="lang.archiveDeleteWindow"
                      :title="lang.archiveDeleteWindow" @click.stop="removeWindow(entry, row)">
                <v-icon name="trash-2" class="btn-icon"></v-icon>
              </button>
            </li>
            <li v-else-if="row.fold" :key="row.key" class="archive-fold" data-testid="archive-fold"
                @click.stop="toggleFold(row.foldKey)">
              <v-icon :name="unfolded[row.foldKey] ? 'chevron-down' : 'chevron-right'" class="archive-fold-icon"></v-icon>
              <span>{{ row.label }}</span>
            </li>
            <li v-else :key="row.key" :class="{'continued-site': row.continued}">
              <div class="fav">
                <img class="fav-img" :src="favicon(row.site.url) || fallbackIcon" loading="lazy" decoding="async"
                     referrerpolicy="no-referrer" alt @error="useFallbackIcon">
              </div>
              <span class="site-title">
                <a class="link" :href="row.site.url" target="_blank" rel="noopener" @click="openPage($event, row)">{{ row.site.title || row.site.url }}</a>
              </span>
            </li>
            </template>
          </ul>
        </div>
      </div>

      <!-- Otherwise laid out like a saved session's card, so the two read as
           one library. -->
      <template v-else>
        <article
            v-for="entry in displayArchiveEntries"
            :key="entry.id"
            class="archive-entry"
            :data-testid="`archive-entry-${entry.id}`"
            @click="handleCardClick($event, entry)"
        >
          <div class="archive-entry-header">
            <span class="archive-entry-title">{{ periodLabel(entry) }}</span>
            <div class="archive-entry-actions">
              <button type="button" class="btn restore-btn" data-testid="archive-open"
                      :aria-label="lang.archiveOpenAll" :title="lang.archiveOpenAll"
                      :disabled="restorableWindows(entry).length === 0" @click="openAll(entry)">
                <v-icon name="external-link" class="btn-icon" :stroke-width="2.4"></v-icon>
              </button>
              <button type="button" class="btn keep-btn" data-testid="archive-keep"
                      :aria-label="lang.archiveKeep" :title="lang.archiveKeep"
                      :disabled="pendingId === entry.id" @click="keep(entry)">
                <v-icon name="bookmark" class="btn-icon"></v-icon>
              </button>
              <!-- Open windows are closed, not deleted: what closes stays here. -->
              <button v-if="closableWindows(entry).length > 0" type="button" class="btn close-btn"
                      data-testid="archive-close" :aria-label="lang.archiveClose" :title="lang.archiveClose"
                      @click="closeEntry(entry)">
                <v-icon name="x-square" class="btn-icon"></v-icon>
              </button>
              <button v-else-if="!entryOpen(entry)" type="button" class="btn del-btn" data-testid="archive-delete"
                      :aria-label="lang.archiveDelete" :title="lang.archiveDelete" @click="remove(entry)">
                <v-icon name="trash-2" class="btn-icon"></v-icon>
              </button>
            </div>
          </div>
          <!-- The compact view shows the favicon strip, and a click on the
               card opens it, as on a session card. -->
          <ul :class="['archive-sites', {'collapsed-sites': isCompact(entry)}]" data-testid="archive-sites">
            <template v-for="row in siteRows(entry, visibleSites(entry))">
            <li v-if="row.window" :key="row.key" :class="['archive-window', {'archive-window-open': row.open}]"
                data-testid="archive-window">
              <span><i v-if="row.open" class="archive-window-dot" aria-hidden="true"></i>{{ row.label }}</span>
              <button type="button" class="btn restore-btn" data-testid="archive-open-window"
                      :aria-label="lang.archiveOpenWindow" :title="lang.archiveOpenWindow" @click.stop="openWindow(entry, row.window)">
                <v-icon name="external-link" class="btn-icon" :stroke-width="2.4"></v-icon>
              </button>
              <button type="button" class="btn keep-btn" data-testid="archive-keep-window"
                      :aria-label="lang.archiveKeepWindow" :title="lang.archiveKeepWindow"
                      :disabled="pendingWindow === row.windowKey" @click.stop="keepWindow(entry, row)">
                <v-icon :name="archiveKeptWindow === row.windowKey ? 'check' : 'bookmark'" class="btn-icon"></v-icon>
              </button>
              <button v-if="closable(entry, row.window)" type="button" class="btn close-btn"
                      data-testid="archive-close-window" :aria-label="lang.archiveCloseWindow"
                      :title="lang.archiveCloseWindow" @click.stop="closeWindows(entry, [row.window])">
                <v-icon name="x-square" class="btn-icon"></v-icon>
              </button>
              <button v-else-if="windowDeletable(entry, row.window)" type="button" class="btn del-btn"
                      data-testid="archive-delete-window" :aria-label="lang.archiveDeleteWindow"
                      :title="lang.archiveDeleteWindow" @click.stop="removeWindow(entry, row)">
                <v-icon name="trash-2" class="btn-icon"></v-icon>
              </button>
            </li>
            <li v-else-if="row.fold" :key="row.key" class="archive-fold" data-testid="archive-fold"
                @click.stop="toggleFold(row.foldKey)">
              <v-icon :name="unfolded[row.foldKey] ? 'chevron-down' : 'chevron-right'" class="archive-fold-icon"></v-icon>
              <span>{{ row.label }}</span>
            </li>
            <li v-else :key="row.key"
                :class="{'collapsed-site': isCompact(entry), 'continued-site': row.continued}" :title="isCompact(entry) ? (row.site.title || row.site.url) : null">
              <div :class="['fav', {'collapsed-fav': isCompact(entry)}]">
                <img :class="['fav-img', {'collapsed-fav-img': isCompact(entry)}]"
                     :src="favicon(row.site.url) || fallbackIcon" loading="lazy" decoding="async"
                     referrerpolicy="no-referrer" alt @error="useFallbackIcon">
              </div>
              <span v-if="!isCompact(entry)" class="site-title">
                <a class="link" :href="row.site.url" target="_blank" rel="noopener" @click="openPage($event, row)"><span
                    v-for="(part, index) in highlightParts(row.site.title || row.site.url)" :key="index"
                    :class="{'highlight': part.match}">{{ part.text }}</span></a>
              </span>
            </li>
            </template>
            <li v-if="isCompact(entry) && entry.sites.length > collapsedVisibleLimit"
                class="collapsed-site collapsed-site-overflow">
              +{{ entry.sites.length - collapsedVisibleLimit }}
            </li>
          </ul>
          <div v-if="chipLabel(entry)" class="archive-tags">
            <!-- Tag-shaped, but tinted and inert: it describes the period, not
                 a tag anyone set. -->
            <span class="source-chip" data-testid="archive-chip">
              <v-icon :name="chipIcon(entry)"></v-icon>{{ chipLabel(entry) }}
            </span>
          </div>
        </article>
      </template>
    </section>

    <button v-if="archive.nextBeforeDay && !searching" type="button" class="archive-load-more" data-testid="archive-load-more"
            @click="loadMore">
      {{ lang.archiveLoadMore }}
    </button>
  </div>
</template>

<script>
import { mapGetters, mapState } from 'vuex'
import { ToggleButton } from 'vue-js-toggle-button'
import Constants from '../constants'
import { faviconUrl } from '../favicon'
import { highlightedTextParts, matchingSiteEntries } from '../search'
import WebPageIcon from '../assets/img/icon-webpage.svg'

const dayMs = 86400000

export default {
  name: "ArchiveView",
  components: { ToggleButton },
  data() {
    return {
      collapsedVisibleLimit: 10,
      expanded: {},
      unfolded: {},
      pendingId: "",
      pendingWindow: "",
      keptTimer: null,
      openPopover: "",
      fallbackIcon: WebPageIcon,
      now: Date.now()
    }
  },
  computed: {
    ...mapState(["lang", "bridge", "archive", "archiveKeptWindow", "tabSpaceSettings", "sessionViewMode"]),
    ...mapGetters(["displayArchiveEntries", "archiveQuery"]),
    // A search shows each match's matching pages in full cards, as the
    // session list does.
    searching() {
      return Boolean(this.archiveQuery)
    },
    titlesOnlyView() {
      return this.sessionViewMode === "titles" && !this.searching
    },
    locale() {
      return this.tabSpaceSettings[Constants.preferredLanguageKey] || undefined
    },
    lastSavedText() {
      return this.lang.archiveLastCaptured.replace("{time}", this.relativeTime(this.archive.lastCapturedAt))
    },
    // Free and Plus see fewer days than the Mac keeps; Pro sees them all.
    // An app that sends no storageDays only ever sent retentionDays to Free.
    retentionLimited() {
      const { retentionDays, storageDays } = this.archive
      return Boolean(retentionDays) && (!storageDays || retentionDays < storageDays)
    },
    retentionText() {
      return this.lang.archiveRetention.replace("{days}", this.archive.retentionDays)
    }
  },
  watch: {
    // The check on a kept window's button is a moment's feedback.
    archiveKeptWindow(key) {
      if (!key) return
      if (key === this.pendingWindow) this.pendingWindow = ""
      clearTimeout(this.keptTimer)
      this.keptTimer = setTimeout(() => this.$store.commit("setArchiveKeptWindow", ""), 2000)
    }
  },
  mounted() {
    this.refresh()
    document.addEventListener("visibilitychange", this.onVisibilityChange)
    document.addEventListener("keydown", this.onKeydown)
    document.addEventListener("click", this.onDocumentClick)
  },
  beforeDestroy() {
    clearTimeout(this.keptTimer)
    document.removeEventListener("visibilitychange", this.onVisibilityChange)
    document.removeEventListener("keydown", this.onKeydown)
    document.removeEventListener("click", this.onDocumentClick)
  },
  methods: {
    showUpgrade() {
      this.$store.commit("setShowSubscriptionModal", true)
    },
    refresh() {
      this.now = Date.now()
      if (this.bridge) this.bridge.send(this.withQuery({ cmd: "ListArchive" }))
    },
    // Commands that answer with a list carry the search, so the answer is
    // still the matches.
    withQuery(message) {
      return this.searching ? { ...message, query: this.archiveQuery } : message
    },
    highlightParts(value) {
      return highlightedTextParts(value, this.archiveQuery)
    },
    onVisibilityChange() {
      if (document.visibilityState === "visible") this.refresh()
    },
    loadMore() {
      if (this.bridge && this.archive.nextBeforeDay) {
        this.bridge.send({ cmd: "ListArchive", beforeDay: this.archive.nextBeforeDay })
      }
    },
    onKeydown(event) {
      if (event.key === "Escape") this.openPopover = ""
    },
    onDocumentClick(event) {
      if (this.openPopover && this.$refs.chips && !this.$refs.chips.contains(event.target)) this.openPopover = ""
    },
    togglePopover(name) {
      this.openPopover = this.openPopover === name ? "" : name
    },
    // The same setting as the switch in General Preferences.
    setEnabled(event) {
      if (!this.bridge) return
      const value = event.value ? "true" : "false"
      this.bridge.send({ cmd: "SetDefault", name: "auto-archive-enabled", value })
      this.$store.commit("setTabSpaceSetting", { key: "auto-archive-enabled", value })
      this.$store.commit("setArchiveEnabled", event.value)
    },
    // A period from several windows comes back as several windows; one
    // window opens in this one, like a session. Windows this browser still
    // has open are left out, so restoring never duplicates them.
    openAll(entry) {
      if (!this.bridge) return
      const windows = this.restorableWindows(entry)
      if (windows.length > 1) {
        this.bridge.send({
          cmd: "RestoreArchiveWindows",
          windows: windows.map(window => window.pages.map(page => ({ title: page.title, url: page.url })))
        })
      } else if (windows.length === 1) {
        this.openWindow(entry, windows[0])
      }
    },
    restorableWindows(entry) {
      const windows = this.windowsOf(entry).filter(window => window.pages.length > 0)
      return this.isLive(entry) ? windows.filter(window => !this.windowOpen(entry, window)) : windows
    },
    keep(entry) {
      if (!this.bridge) return
      this.pendingId = entry.id
      // The app names the new session the way it names every save, so the
      // automatic AI naming applies to it as well.
      this.bridge.send(this.withQuery({ cmd: "KeepArchiveEntry", id: entry.id, title: "" }))
      setTimeout(() => { if (this.pendingId === entry.id) this.pendingId = "" }, 3000)
    },
    remove(entry) {
      if (this.bridge) this.bridge.send(this.withQuery({ cmd: "DeleteArchiveEntries", ids: [entry.id] }))
    },
    // Whether this library's browser records the entry's period, so it can
    // close the entry's windows.
    isLive(entry) {
      const live = this.archive.live
      return Boolean(live && live.id === entry.id)
    },
    // Open now, as the recording browser says; elsewhere, open as of the
    // last capture of a period still going on.
    windowOpen(entry, window) {
      if (this.isLive(entry) && window.windowId) return this.archive.live.openWindowIds.includes(window.windowId)
      return Boolean(entry.ongoing) && !window.closed
    },
    entryOpen(entry) {
      return this.windowsOf(entry).some(window => this.windowOpen(entry, window))
    },
    closable(entry, window) {
      return this.isLive(entry) && Boolean(window.windowId) && this.windowOpen(entry, window)
    },
    closableWindows(entry) {
      return this.windowsOf(entry).filter(window => this.closable(entry, window))
    },
    // A closed window of a period going on is deleted only where it is
    // recorded; elsewhere the next capture would bring it back.
    windowDeletable(entry, window) {
      return !this.windowOpen(entry, window) && (!entry.ongoing || this.isLive(entry))
    },
    closeEntry(entry) {
      this.closeWindows(entry, this.closableWindows(entry))
    },
    // The browser closes them and keeps their pages in the entry.
    closeWindows(entry, windows) {
      if (!this.bridge || windows.length === 0) return
      this.bridge.send(this.withQuery({
        cmd: "CloseArchiveWindows",
        id: entry.id,
        windowIds: windows.map(window => window.windowId)
      }))
    },
    // A window is kept as a session of its own and stays in the entry.
    keepWindow(entry, row) {
      if (!this.bridge) return
      const key = row.windowKey
      this.pendingWindow = key
      this.bridge.send(this.withQuery({
        cmd: "KeepArchiveEntry",
        id: entry.id,
        title: "",
        ...this.windowParams(row)
      }))
      setTimeout(() => { if (this.pendingWindow === key) this.pendingWindow = "" }, 3000)
    },
    removeWindow(entry, row) {
      if (this.bridge) this.bridge.send(this.withQuery({ cmd: "DeleteArchiveWindow", id: entry.id, ...this.windowParams(row) }))
    },
    windowParams(row) {
      return { windowIndex: row.index, ...(row.window.windowId ? { windowId: row.window.windowId } : {}) }
    },
    isCompact(entry) {
      return this.sessionViewMode === "compact" && !this.searching && !this.expanded[entry.id]
    },
    toggle(entry) {
      this.$set(this.expanded, entry.id, !this.expanded[entry.id])
    },
    toggleFold(key) {
      this.$set(this.unfolded, key, !this.unfolded[key])
    },
    countLabel(entry) {
      const count = entry.sites.length
      return `${count} ${count === 1 ? (this.lang.tab || "tab") : (this.lang.tabs || "tabs")}`
    },
    handleCardClick(event, entry) {
      if (this.sessionViewMode !== "compact") return
      if (event.target.closest("a, button, .tag")) return
      this.$set(this.expanded, entry.id, !this.expanded[entry.id])
    },
    visibleSites(entry) {
      if (this.searching) return matchingSiteEntries(entry, this.archiveQuery).map(match => match.site)
      if (!this.isCompact(entry)) return entry.sites
      // The strip leads with what this period alone has.
      const continued = new Set(this.windowsOf(entry).flatMap(window =>
        window.pages.filter(page => page.continued).map(page => page.url)))
      const ordered = continued.size === 0
        ? entry.sites
        : [...entry.sites.filter(site => !continued.has(site.url)), ...entry.sites.filter(site => continued.has(site.url))]
      return ordered.slice(0, this.collapsedVisibleLimit)
    },
    favicon(url) {
      return faviconUrl(url)
    },
    useFallbackIcon(event) {
      if (event && event.target && event.target.src !== this.fallbackIcon) event.target.src = this.fallbackIcon
    },
    // Named the way an untitled saved session is.
    entryTitle(entry) {
      return `${this.lang.saveAt} ${new Date(entry.updatedAt * 1000).Format('yyyy-MM-dd hh:mm')}`
    },
    // "Yesterday 14:02–16:30"; the end is dated as well when the period
    // ran past midnight, and a period going on shows only its start.
    periodLabel(entry) {
      const end = new Date(entry.updatedAt * 1000)
      const start = new Date((entry.startedAt || entry.updatedAt) * 1000)
      const from = `${this.dayLabel(start)} ${start.Format('hh:mm')}`
      if (entry.ongoing) return from
      return start.toDateString() === end.toDateString()
        ? `${from}–${end.Format('hh:mm')}`
        : `${from} – ${this.dayLabel(end)} ${end.Format('hh:mm')}`
    },
    windowsOf(entry) {
      return Array.isArray(entry.windows) && entry.windows.length > 0
        ? entry.windows
        : [{ closed: false, pages: entry.sites }]
    },
    chipIcon(entry) {
      return entry.ongoing ? "clock" : "layout"
    },
    chipLabel(entry) {
      if (entry.ongoing) return this.lang.archiveOngoing
      const count = this.windowsOf(entry).length
      return count > 1 ? this.lang.archiveWindowCount.replace("{count}", count) : ""
    },
    // The pages shown, with a heading before each window's when the period
    // had several and the full list is on screen. Windows still open come
    // first, being what is in use now; then the latest window first. Each
    // keeps the number it had in the order the windows appeared.
    // While the period goes on, the windows still open say so; an ended period
    // is a record and marks none, so nothing in it goes stale.
    //
    // Pages the next period still had open (`continued`, from the app) fold
    // into one line at the end of their window: each page is shown in full
    // where it last appears, so the newest period reads as the state now and
    // an older one as what was let go then.
    siteRows(entry, sites) {
      const windows = this.windowsOf(entry)
      if (this.searching || this.isCompact(entry)) {
        return sites.map((site, index) => ({ key: `s${index}-${site.url}`, site }))
      }
      const several = windows.length > 1
      const rows = []
      const ordered = windows.map((window, index) => [window, index]).reverse()
      const open = ordered.filter(([window]) => this.windowOpen(entry, window))
      const closed = ordered.filter(([window]) => !this.windowOpen(entry, window))
      ;[...open, ...closed].forEach(([window, index]) => {
        if (several) {
          const label = this.lang.archiveWindowLabel.replace("{n}", index + 1)
          rows.push({
            key: `w${index}`,
            window,
            index,
            windowKey: `${entry.id}:${index}`,
            open: this.windowOpen(entry, window),
            label: this.windowOpen(entry, window) ? `${label} · ${this.lang.archiveWindowOpen}` : label
          })
        }
        const liveWindowId = this.closable(entry, window) ? window.windowId : null
        const pages = window.pages.map((site, page) => ({ key: `w${index}-${page}-${site.url}`, site, liveWindowId }))
        const continued = pages.filter(row => row.site.continued)
        rows.push(...pages.filter(row => !row.site.continued))
        if (continued.length === 0) return
        const foldKey = `${entry.id}:${index}`
        rows.push({
          key: `f${index}`,
          fold: true,
          foldKey,
          label: this.lang.archiveContinued.replace("{count}", continued.length)
        })
        if (this.unfolded[foldKey]) rows.push(...continued.map(row => ({ ...row, continued: true })))
      })
      return rows
    },
    // A page of a window this browser still has open switches to its tab
    // rather than opening it again; modified clicks stay plain links.
    openPage(event, row) {
      if (!this.bridge || !row.liveWindowId) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      event.preventDefault()
      this.bridge.send({ cmd: "OpenArchivePage", url: row.site.url, windowId: row.liveWindowId })
    },
    openWindow(entry, window) {
      if (!this.bridge) return
      this.bridge.send({
        cmd: "RestoreSession",
        bookmarks: [{ title: this.entryTitle(entry), sites: window.pages.map(page => ({ title: page.title, url: page.url })), tags: [], timestamp: entry.updatedAt }]
      })
    },
    dayLabel(date) {
      const today = new Date(this.now)
      today.setHours(0, 0, 0, 0)
      const start = new Date(date)
      start.setHours(0, 0, 0, 0)
      const days = Math.round((today - start) / dayMs)
      if (days === 0) return this.lang.archiveToday
      if (days === 1) return this.lang.archiveYesterday
      return date.toLocaleDateString(this.locale, { weekday: "short", month: "short", day: "numeric" })
    },
    relativeTime(seconds) {
      const elapsed = Math.max(0, Math.round((this.now - seconds * 1000) / 60000))
      try {
        const format = new Intl.RelativeTimeFormat(this.locale, { numeric: "auto" })
        if (elapsed < 60) return format.format(-elapsed, "minute")
        if (elapsed < 1440) return format.format(-Math.round(elapsed / 60), "hour")
        return format.format(-Math.round(elapsed / 1440), "day")
      } catch (_) {
        return new Date(seconds * 1000).toLocaleString(this.locale)
      }
    }
  }
}
</script>

<style scoped>
.archive-view {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.archive-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.archive-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.archive-help {
  position: relative;
}

.archive-help-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px 4px 8px;
  border: 0;
  border-radius: 999px;
  background-color: rgba(250, 128, 114, 0.08);
  color: var(--text-secondary, #666);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}

.archive-help-chip:hover,
.archive-help-chip[aria-expanded="true"] {
  background-color: rgba(250, 128, 114, 0.16);
  color: var(--text-primary, #2d3748);
}

.archive-help-icon {
  width: 14px;
  height: 14px;
  stroke: var(--primary-color, #fa8072);
}

/* The switcher hint's popover: a floating card with a caret toward the chip. */
.archive-help-popover {
  position: absolute;
  top: calc(100% + 10px);
  left: 0;
  z-index: 1100;
  width: 340px;
  max-width: calc(100vw - 32px);
  padding: 14px 16px 12px;
  border: 1px solid var(--border-color);
  border-radius: 12px;
  background: var(--card-bg, #fff);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.14), 0 2px 8px rgba(0, 0, 0, 0.08);
  animation: archive-help-in 0.14s ease-out;
}

.archive-help-popover::before {
  content: "";
  position: absolute;
  top: -6px;
  left: 22px;
  width: 10px;
  height: 10px;
  background: var(--card-bg, #fff);
  border-left: 1px solid var(--border-color);
  border-top: 1px solid var(--border-color);
  transform: rotate(45deg);
}

@keyframes archive-help-in {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: none; }
}

.archive-help-title {
  margin: 0 0 10px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.archive-help-points {
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* Undo the library's global row style for list items. */
.archive-help-points li {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0;
  padding: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.archive-help-points li:hover {
  background: none;
}

.archive-help-point-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 24px;
  height: 24px;
  border-radius: 7px;
  background-color: rgba(250, 128, 114, 0.12);
}

.archive-help-point-icon svg {
  width: 13px;
  height: 13px;
  stroke: var(--primary-color, #fa8072);
}

.archive-help-note {
  margin: 12px 0 0;
  padding-top: 10px;
  border-top: 1px solid var(--border-color, #e2e8f0);
  font-size: 11.5px;
  color: var(--text-secondary);
}

.archive-switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary, #666);
  cursor: pointer;
}

.archive-note {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary, #888);
}

.archive-upgrade-link {
  margin-left: 4px;
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  color: #fa8072;
  cursor: pointer;
}

.archive-upgrade-link:hover {
  text-decoration: underline;
}

.archive-empty {
  padding: 40px 16px;
  text-align: center;
  color: var(--text-secondary, #888);
  font-size: 14px;
}

.archive-fold {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 2px 0;
  font-size: 12px;
  color: #888;
  cursor: pointer;
}

.archive-fold:hover {
  color: var(--text-primary, #333);
}

.archive-fold-icon {
  width: 14px;
  height: 14px;
}

.continued-site:not(.collapsed-site) {
  opacity: 0.75;
}

/* The card, header, buttons and page rows follow SessionCard. */
.archive-entry {
  border-radius: var(--radius-lg, 12px);
  width: 100%;
  box-sizing: border-box;
  margin: 0 auto 16px;
  padding: 14px 18px 10px 28px;
  background-color: var(--card-bg, white);
  border: 1px solid var(--border-color, #e2e8f0);
  box-shadow: var(--shadow-sm, 0 1px 2px 0 rgba(0, 0, 0, 0.05));
  transition: transform 0.2s ease, box-shadow 0.2s ease;
  position: relative;
}

.archive-entry:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-md, 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06));
  z-index: 50;
}

.archive-entry-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}

.archive-entry-title {
  font-size: 18px;
  font-weight: bold;
  box-shadow: inset 0 -10px #fadc23;
  display: inline-block;
  min-height: 22px;
  max-width: 350px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-right: 20px;
}

.archive-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  margin-top: 6px;
}

.tag {
  background-color: #f0f0f0;
  border: 1px solid #e0e0e0;
  padding: 5px 10px;
  color: #666666;
  font-size: 11px;
  border-radius: 999px;
  margin-right: 5px;
  margin-top: 1px;
  margin-bottom: 5px;
  display: inline-flex;
  align-items: center;
  line-height: 1;
}

.source-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin: 1px 5px 5px 0;
  padding: 5px 10px 5px 8px;
  border: 1px solid rgba(250, 128, 114, 0.22);
  border-radius: 999px;
  background-color: rgba(250, 128, 114, 0.08);
  color: #c4594b;
  font-size: 11px;
  line-height: 1;
  cursor: default;
}

.source-chip svg {
  width: 11px;
  height: 11px;
  stroke: currentColor;
}


.archive-entry-actions {
  display: flex;
  align-items: center;
  white-space: nowrap;
  flex-shrink: 0;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 6px;
  margin-right: 4px;
  border: 0;
  font: inherit;
  color: var(--text-secondary, #718096);
  cursor: pointer;
  border-radius: 6px;
  transition: background-color 0.15s ease, color 0.15s ease;
  background: transparent;
}

.btn:hover {
  background-color: rgba(0, 0, 0, 0.06);
}

.btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.btn-icon {
  width: 16px;
  height: 16px;
}

.btn svg {
  stroke: var(--text-secondary, #718096) !important;
  transition: stroke 0.15s ease;
}

.btn:hover svg {
  stroke: var(--text-primary, #2d3748) !important;
}

.restore-btn svg {
  stroke: var(--primary-color, #fa8072) !important;
}

.restore-btn:hover {
  background-color: rgba(250, 128, 114, 0.12);
}

.restore-btn:hover svg {
  stroke: var(--primary-color-hover, #e07060) !important;
}

.keep-btn:hover {
  background-color: rgba(53, 171, 229, 0.12);
}

.keep-btn:hover svg {
  stroke: #35abe5 !important;
}

.del-btn:hover,
.close-btn:hover {
  background-color: rgba(235, 82, 5, 0.1);
}

.close-btn:hover svg {
  stroke: #eb5205 !important;
}

.del-btn:hover svg {
  stroke: #eb5205 !important;
}

.archive-window {
  display: flex;
  align-items: center;
  margin-top: 6px;
  font-size: 12px;
  font-weight: 600;
  color: #888;
}

/* Only the label stands apart; the buttons keep the card header's spacing. */
.archive-window > span {
  margin-right: 6px;
}

/* A window still open: told apart at a glance, without a badge. */
.archive-window-open {
  color: var(--primary-color, #fa8072);
}

.archive-window > span {
  display: inline-flex;
  align-items: center;
}

.archive-window-dot {
  width: 6px;
  height: 6px;
  margin-right: 6px;
  border-radius: 50%;
  background-color: var(--primary-color, #fa8072);
}

.archive-window:first-child {
  margin-top: 0;
}

.archive-sites {
  margin: 0 0 0 -45px;
}

.fav {
  display: flex;
  align-items: center;
  justify-content: center;
  margin-right: 5px;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}

.fav-img {
  width: 14px;
  height: 14px;
  vertical-align: middle;
}

.site-title {
  flex: 1;
  min-width: 0;
}

.site-title .link {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: calc(100% - 50px);
}

/* Titles only: the session list's view of the same name. */
.titles-card {
  width: 100%;
  box-sizing: border-box;
  margin: 0 auto 16px;
  padding: 6px 18px;
  border: 1px solid var(--border-color, #e2e8f0);
  border-radius: var(--radius-lg, 12px);
  background-color: var(--card-bg, white);
  box-shadow: var(--shadow-sm, 0 1px 2px 0 rgba(0, 0, 0, 0.05));
}

.titles-row {
  min-width: 0;
  padding: 8px 4px;
}

.titles-row + .titles-row {
  border-top: 1px solid var(--border-color, #e2e8f0);
}

.titles-summary {
  display: flex;
  align-items: center;
  min-width: 0;
  min-height: 30px;
  margin: -4px;
  padding: 4px;
  border-radius: 6px;
  cursor: default;
  transition: background-color 0.15s ease-out;
}

.titles-summary:hover {
  background-color: rgba(0, 0, 0, 0.035);
}

.titles-title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: 15px;
  line-height: 20px;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-right: 10px;
}

.titles-tag {
  margin: 0 5px 0 0;
  flex-shrink: 0;
}

.titles-spacer {
  flex: 1;
  min-width: 12px;
}

.titles-count {
  flex-shrink: 0;
  margin: 0 10px;
  color: var(--text-secondary, #718096);
  font-size: 12px;
  white-space: nowrap;
}

.titles-summary .btn {
  margin-right: 0;
}

.titles-sites {
  margin: 8px 0 0 -45px;
}

.collapsed-sites {
  display: flex;
  align-items: center;
  min-height: 28px;
  margin: 6px 0 0;
  padding: 0 25px 0 0;
}

.collapsed-site {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  box-sizing: border-box;
  margin: 0;
  padding: 0;
  border: 2px solid var(--card-bg, #ffffff);
  border-radius: 50%;
  background: var(--code-bg, #edf2f7);
  position: relative;
}

.collapsed-site + .collapsed-site {
  margin-left: -8px;
}

.collapsed-site:hover {
  background: var(--code-bg, #edf2f7);
}

.collapsed-site-overflow {
  color: var(--text-secondary, #718096);
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
}

.fav.collapsed-fav {
  width: 16px;
  height: 16px;
  margin-right: 0;
}

.fav .collapsed-fav-img {
  display: block;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  object-fit: contain;
  background-color: transparent;
}

.archive-load-more {
  align-self: center;
  border: 1px solid var(--border-color, #ddd);
  background: transparent;
  border-radius: 8px;
  padding: 6px 14px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  color: inherit;
}

@media (prefers-color-scheme: dark) {
  .titles-card {
    color: #d0d0d0;
    border-color: #3a3a3a;
    background-color: var(--card-bg, #2a2a2a);
  }

  .titles-summary:hover {
    background-color: rgba(255, 255, 255, 0.05);
  }

  .archive-help-popover {
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.55), 0 2px 8px rgba(0, 0, 0, 0.3);
  }

  .archive-entry {
    background-color: var(--card-bg, #2a2a2a);
    color: #d0d0d0;
    border-color: #3a3a3a;
  }

  .tag {
    background-color: #404040;
    border-color: #555555;
    color: #d0d0d0;
  }


  .source-chip {
    color: #f4a497;
    background-color: rgba(250, 128, 114, 0.12);
    border-color: rgba(250, 128, 114, 0.28);
  }

  .archive-entry-title {
    color: #f5f5f5;
    box-shadow: inset 0 -10px #685e02;
  }

  .btn:hover {
    background-color: rgba(255, 255, 255, 0.08);
  }

  .btn:hover svg {
    stroke: #e2e8f0 !important;
  }

  .fav > img {
    background-color: #aaaaaa;
    border-radius: 2px;
  }
}
</style>
