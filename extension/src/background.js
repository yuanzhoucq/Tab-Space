(function (root, factory) {
  const exported = factory(root)
  if (typeof module === "object" && module.exports) {
    module.exports = exported
  } else {
    exported.install()
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict"

  // build.mjs rewrites this literal for the Safari package. Keeping the source
  // value companion-safe prevents Chrome, Edge, and Firefox from loading any
  // Safari-only API surface.
  const BUILD_TARGET = "companion"

  const PROTOCOL_VERSION = 2
  const INITIAL_PORT = 53791
  const PORT_STEP = 17
  const PORT_ATTEMPTS = 10
  const SWITCHER_CAPABILITY = "switcher.tabs.v1"
  // Advertised separately from listing so an app build that predates
  // save-and-close still gets tabs from this extension, and a newer app knows
  // not to ask an older extension to close anything it cannot.
  const SWITCHER_CLOSE_CAPABILITY = "switcher.tabs.close.v1"
  const RECONNECT_ALARM_NAME = "tabspace-bridge-reconnect"
  const KEEPALIVE_STORAGE_KEY = "tabspace-bridge-heartbeat"
  const ACTIVATION_STORAGE_KEY = "tabspace-tab-activations"
  // Tab ids are not reused within a browser run, so closed tabs only ever add
  // entries. The cap keeps a long run with thousands of short-lived tabs from
  // growing the record without bound; the oldest entries go first.
  const ACTIVATION_LIMIT = 2000
  // build.mjs rewrites these two lines for development builds. The first entry
  // is the origin the extension opens; the suffixes cover Cloudflare Pages
  // preview deployments, which get a new hostname per branch.
  const DASHBOARD_ORIGINS = ["https://app.mytab.space"]
  const DASHBOARD_ORIGIN_SUFFIXES = []
  const DASHBOARD_ORIGIN = DASHBOARD_ORIGINS[0]
  // How long opening a dashboard waits for the app to start timing it.
  const DASHBOARD_TIMING_WAIT_MS = 250
  // How long a save waits for an open dashboard to take its refresh, and for
  // the dashboard to come forward, before it goes on without them.
  const DASHBOARD_REFRESH_WAIT_MS = 1000
  const DASHBOARD_OPEN_WAIT_MS = 5000
  const SITE_ACCESS_REPORT_KEY = "tabspace-safari-site-access-report"
  const STORAGE_KEYS = {
    clientId: "tabspace-client-id",
    authToken: "tabspace-auth-token",
    bridgePort: "tabspace-bridge-port"
  }

  class BridgeError extends Error {
    constructor(code, message, details) {
      super(message || code)
      this.name = "BridgeError"
      this.code = code
      this.details = details
    }
  }

  function isDashboardOrigin(origin) {
    if (typeof origin !== "string" || origin.length === 0) return false
    if (DASHBOARD_ORIGINS.includes(origin)) return true
    if (!origin.startsWith("https://")) return false
    return DASHBOARD_ORIGIN_SUFFIXES.some(suffix =>
      origin === `https://${suffix}` || origin.endsWith(`.${suffix}`))
  }

  function isDashboardUrl(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.length === 0) return false
    try {
      return isDashboardOrigin(new URL(rawUrl).origin)
    } catch (_) {
      return false
    }
  }

  // Background lookups ask tabs.query for dashboard tabs only. Safari treats
  // reading another site's tab URL as a request for access to that site, so
  // scanning every tab on each connection badged the toolbar button and turned
  // the next click into a permission prompt for whatever page was open. Ports
  // are left out of the patterns (Firefox rejects them, and a pattern without
  // one matches any port); isDashboardUrl still has the final say.
  function dashboardTabPatterns() {
    const patterns = []
    for (const origin of DASHBOARD_ORIGINS) {
      try {
        const url = new URL(origin)
        patterns.push(`${url.protocol}//${url.hostname}/*`)
      } catch (_) {}
    }
    for (const suffix of DASHBOARD_ORIGIN_SUFFIXES) {
      patterns.push(`https://${suffix}/*`, `https://*.${suffix}/*`)
    }
    return patterns
  }

  // Rejects once `milliseconds` pass without an answer. Safari can leave a call
  // about a tab that is still loading unanswered for as long as it loads.
  function answerWithin(promise, milliseconds, code) {
    return new Promise((resolve, reject) => {
      const timer = root.setTimeout(
        () => reject(new BridgeError(code, `No answer within ${milliseconds} ms.`)), milliseconds)
      Promise.resolve(promise).then(resolve, reject).finally(() => root.clearTimeout(timer))
    })
  }

  async function queryDashboardTabs(browserApi) {
    const tabs = await browserApi.queryTabs({ url: dashboardTabPatterns() })
    return (tabs || []).filter(tab => isDashboardUrl(tab.url))
  }

  // The port that answered last time is tried first. That is an ordering hint
  // and nothing more: any unrelated process can take a loopback port at any
  // moment, so the full sweep stays the authoritative way to find the helper.
  function portCandidates(preferredPort) {
    const ports = Array.from({ length: PORT_ATTEMPTS }, (_, index) => INITIAL_PORT + PORT_STEP * index)
    if (!ports.includes(preferredPort)) return ports
    return [preferredPort, ...ports.filter(port => port !== preferredPort)]
  }

  // Codes that describe the connection rather than an answer from a helper.
  // Reaching one of these means nothing was listening, or nothing replied.
  const TRANSPORT_ERROR_CODES = [
    "connection_failed",
    "connection_timeout",
    "connection_closed",
    "request_timeout",
    "not_connected"
  ]

  function isTransportError(error) {
    return Boolean(error) && TRANSPORT_ERROR_CODES.includes(error.code)
  }

  // The refusals an approval prompt can actually resolve. A helper that already
  // recognizes this browser and refuses it on entitlement is deliberately left
  // out: no one approving a prompt can turn that into access, and asking would
  // offer an upgrade as if it were a connection problem.
  const APPROVABLE_ERROR_CODES = ["pairing_required", "authentication_failed"]

  // Which refusal to report when several helpers answered.
  //
  // A Mac with more than one logged-in account runs one helper per account, and
  // loopback ports are machine-wide, so this browser hears from all of them.
  // The answer worth showing is the most specific one: an entitlement or code
  // problem is actionable, "this browser is unknown" is the normal first-run
  // state, and a transport failure says only that nobody was there.
  const BRIDGE_ERROR_RANK = [
    "connection_failed",
    "connection_timeout",
    "connection_closed",
    "not_connected",
    "request_timeout",
    "pairing_required",
    "pairing_not_visible",
    "pairing_timeout",
    "pairing_declined",
    "authentication_failed",
    "credential_store_failed",
    "pairing_rate_limited",
    "invalid_pairing_code",
    "pro_required"
  ]

  // An unexpected code still came from a helper, so it outranks the states that
  // merely describe a first run, but it loses to the answers above that name
  // something the person can act on.
  const UNRANKED_BRIDGE_ERROR = BRIDGE_ERROR_RANK.indexOf("authentication_failed")

  function preferredBridgeError(current, next) {
    if (!next) return current || null
    if (!current) return next
    const rank = error => {
      const index = BRIDGE_ERROR_RANK.indexOf(error && error.code)
      return index === -1 ? UNRANKED_BRIDGE_ERROR : index
    }
    return rank(next) >= rank(current) ? next : current
  }

  function randomId(prefix) {
    if (root.crypto && typeof root.crypto.randomUUID === "function") {
      return `${prefix}-${root.crypto.randomUUID()}`
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  }

  function browserFamily(userAgent = "") {
    if (/Firefox\//i.test(userAgent)) return "firefox"
    if (/Edg\//i.test(userAgent)) return "edge"
    if (/Chrome\//i.test(userAgent)) return "chrome"
    return "unknown"
  }

  function isSavableUrl(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.length === 0) return false
    let url
    try {
      url = new URL(rawUrl)
    } catch (_) {
      return false
    }
    if (isDashboardOrigin(url.origin)) return false
    return ["http:", "https:", "file:", "ftp:"].includes(url.protocol)
  }

  function isSavableTab(tab) {
    return Boolean(tab && Number.isInteger(tab.id) && isSavableUrl(tab.url))
  }

  function normalizeTabs(tabs, options = {}) {
    const ignorePinned = Boolean(options.ignorePinned)
    const ignoreDuplicates = Boolean(options.ignoreDuplicates)
    const seenUrls = new Set()
    return (tabs || []).filter(tab => {
      if (!isSavableTab(tab)) return false
      if (ignorePinned && tab.pinned) return false
      if (ignoreDuplicates && seenUrls.has(tab.url)) return false
      seenUrls.add(tab.url)
      return true
    }).map(tabSummary)
  }

  function tabSummary(tab) {
    return {
      id: tab.id,
      windowId: tab.windowId,
      active: Boolean(tab.active),
      pinned: Boolean(tab.pinned),
      title: tab.title || tab.url,
      url: tab.url
    }
  }

  // When each tab last came to the front, for the switcher's "most recent
  // first" order. Chrome, Edge and Firefox report tab.lastAccessed, but only
  // for switches inside a window; Safari reports nothing. Recording tab and
  // window activations here covers both. Session storage matches the life of a
  // tab id and survives the background context being suspended between events.
  function createActivationTracker(options = {}) {
    const storage = options.storage || null
    const now = options.now || (() => Date.now())
    let times = null
    let pending = Promise.resolve()

    async function load() {
      if (times) return times
      let stored = null
      if (storage) {
        try {
          stored = ((await storage.get(ACTIVATION_STORAGE_KEY)) || {})[ACTIVATION_STORAGE_KEY]
        } catch (_) {}
      }
      if (!times) times = stored && typeof stored === "object" ? { ...stored } : {}
      return times
    }

    // `at` is when the activation happened. A focus change has to look its
    // tab up first, and those lookups can finish out of order, so a late
    // answer must not stamp its tab as newer than one activated after it.
    function record(tabId, at = now()) {
      if (!Number.isInteger(tabId)) return pending
      pending = pending.then(async () => {
        const loaded = await load()
        loaded[tabId] = Math.max(Number(loaded[tabId]) || 0, at)
        const ids = Object.keys(loaded)
        if (ids.length > ACTIVATION_LIMIT) {
          ids.sort((a, b) => loaded[a] - loaded[b])
            .slice(0, ids.length - ACTIVATION_LIMIT)
            .forEach(id => { delete loaded[id] })
        }
        if (storage) await storage.set({ [ACTIVATION_STORAGE_KEY]: loaded })
      }).catch(() => {})
      return pending
    }

    async function snapshot() {
      await pending
      return { ...(await load()) }
    }

    return { record, snapshot }
  }

  // Auto-save: the browsing state of each period is handed to the app, which
  // keeps it on this Mac. A period runs until no window has seen activity for
  // ARCHIVE_PERIOD_GAP_MS; the next activity starts another. Each window in a
  // period holds the pages opened during it, closed or not, and the pages
  // from before it that are still open when it ends, so an entry reads as
  // the windows looked then. A page from before that closes during the period
  // stays only in the earlier one.
  //
  // Everything here runs on browser events. There is no polling: the cache of
  // open tabs is refreshed after tabs change, the period is written a few
  // seconds after it changes, and a write that could not be delivered waits
  // for the next event instead of a retry timer.
  const ARCHIVE_TABS_KEY = "tabspace-archive-tabs"
  const ARCHIVE_PERIOD_KEY = "tabspace-archive-period"
  const ARCHIVE_OUTBOX_KEY = "tabspace-archive-outbox"
  const ARCHIVE_ALIVE_KEY = "tabspace-archive-alive"
  // Present while the user has auto-save turned off: nothing is recorded,
  // and the app is asked now and then whether it is back on.
  const ARCHIVE_OFF_KEY = "tabspace-archive-off"
  const ARCHIVE_ENABLED_SETTING = "auto-archive-enabled"
  // The same gap as AutoArchiveStore.periodGap in the app.
  const ARCHIVE_PERIOD_GAP_MS = 30 * 60000
  // A relaunch restores windows gradually; tabs that appear this soon after
  // it are the last run's, not new ones.
  const ARCHIVE_RESTART_SETTLE_MS = 15000
  const ARCHIVE_REFRESH_DELAY_MS = 1000
  // Tab events keep putting a refresh off, but no longer than this: a page
  // that changes its title every second would otherwise hold it off for good.
  const ARCHIVE_REFRESH_MAX_WAIT_MS = 5000
  // A change to the pages is written this soon; activity alone, which only
  // moves the period's end, less often.
  const ARCHIVE_WRITE_DELAY_MS = 3000
  const ARCHIVE_ACTIVITY_WRITE_DELAY_MS = 60000
  const ARCHIVE_SUPPRESS_MS = 30000
  const ARCHIVE_OUTBOX_LIMIT = 20
  const ARCHIVE_OUTBOX_MAX_AGE_MS = 7 * 86400000
  // A waiting write is retried on ordinary tab events, but not more often.
  const ARCHIVE_OUTBOX_RETRY_MS = 60000
  // While auto-save is off, tab events ask whether it is back on, but not
  // more often.
  const ARCHIVE_ENABLED_CHECK_MS = 60000
  // The app cannot take captures at all, so keeping them would be pointless.
  const ARCHIVE_FINAL_ERRORS = ["unsupported_method", "unsupported_command", "pro_required", "invalid_archive"]

  function isArchivableTab(tab) {
    return Boolean(tab && Number.isInteger(tab.id) && !tab.incognito && !tab.pinned && isSavableUrl(tab.url))
  }

  function newArchivePeriod(at) {
    return {
      id: `${at}-${Math.random().toString(36).slice(2, 10)}`,
      startedAt: at,
      lastActivityAt: at,
      carryUntil: 0,
      windowOrder: [],
      closedWindows: [],
      pages: {}
    }
  }

  // The period as the app keeps it: its windows in the order they were first
  // seen, each with its pages in tab order. A page from before the period
  // counts only while it is open, or as part of a window that closed. Each
  // window carries its key in the period, which the library hands back to
  // close or delete it.
  function archivePeriodPayload(period, openTabs) {
    const windows = []
    for (const windowId of period.windowOrder) {
      const pages = Object.entries(period.pages)
        .filter(([tabId, page]) => page.windowId === windowId && (!page.carried || page.windowClosed
          || (!page.closedAlone && openTabs[tabId])))
        .map(([, page]) => page)
        .sort((a, b) => (a.index || 0) - (b.index || 0))
      if (pages.length === 0) continue
      windows.push({
        windowId: String(windowId),
        closed: period.closedWindows.includes(windowId),
        pages: pages.map(page => ({ title: page.title || page.url, url: page.url, carried: Boolean(page.carried) }))
      })
    }
    if (windows.length === 0) return null
    return { id: period.id, startedAt: period.startedAt, endedAt: period.lastActivityAt, windows }
  }

  function createArchiveTracker(options) {
    const storage = options.storage
    const queryTabs = options.queryTabs
    const send = options.send
    const now = options.now || (() => Date.now())
    const setTimer = options.setTimer || ((callback, delay) => root.setTimeout(callback, delay))
    const clearTimer = options.clearTimer || (timer => root.clearTimeout(timer))
    const onCaptured = options.onCaptured || (() => {})
    // Whether the user has auto-save on, as the app has it.
    const checkEnabled = options.checkEnabled || null
    // Whether tab addresses may be read without asking. Safari treats reading
    // a tab's address as a request for access to its site: without access to
    // every website, each refresh put a "would like to access" prompt over
    // the page and turned the next toolbar click into one. Unset means yes.
    const canReadTabs = options.canReadTabs || null

    // Open tabs worth keeping, by id, as last refreshed.
    let cache = null
    let period
    // `{ checkedAt }` while auto-save is off, null while it is on.
    let off
    // The app said auto-save is off: recording stops once the task that
    // heard it is done.
    let turningOff = false
    const suppressed = new Map()
    let refreshTimer = null
    // When the first tab event since the last refresh came.
    let refreshWaitingSince = null
    let writeTimer = null
    let writeDue = 0
    let queue = Promise.resolve()
    // Whether the outbox may hold something, and when it was last tried.
    let outboxWaiting = true
    let outboxTriedAt = 0
    // Events that arrive before `start` has decided whether the browser was
    // just launched wait for it: applied to the last run's period, they
    // would end it with tabs that are already gone.
    let started = false
    const early = []

    function serial(task) {
      queue = queue.then(async () => {
        try {
          return await task()
        } finally {
          if (turningOff) await turnOff()
        }
      }).catch(() => {})
      return queue
    }

    function afterStart(task) {
      if (started) return serial(task)
      early.push(task)
      return Promise.resolve()
    }

    async function read(key) {
      try {
        return ((await storage.get(key)) || {})[key]
      } catch (_) {
        return undefined
      }
    }

    async function load() {
      if (!cache) {
        const stored = await read(ARCHIVE_TABS_KEY)
        cache = stored && typeof stored.tabs === "object" && stored.tabs
          ? { tabs: { ...stored.tabs } }
          : { tabs: {} }
      }
      if (period === undefined) {
        const stored = await read(ARCHIVE_PERIOD_KEY)
        period = stored && typeof stored.id === "string" && stored.pages && typeof stored.pages === "object"
          ? stored
          : null
      }
      if (off === undefined) {
        const stored = await read(ARCHIVE_OFF_KEY)
        if (stored && Number.isFinite(stored.checkedAt)) off = stored
        // The first run: auto-save waits for the user to turn it on, so the
        // app is asked before anything is kept, even here.
        else off = stored === undefined && !period && checkEnabled ? { checkedAt: 0 } : null
      }
    }

    // Auto-save turned off: what was recorded and not yet written is
    // dropped, so turning it back on cannot bring in pages from the time it
    // was off.
    async function turnOff() {
      turningOff = false
      if (writeTimer !== null) {
        clearTimer(writeTimer)
        writeTimer = null
      }
      if (refreshTimer !== null) {
        clearTimer(refreshTimer)
        refreshTimer = null
        refreshWaitingSince = null
      }
      await load()
      period = null
      cache.tabs = {}
      off = { checkedAt: now() }
      outboxWaiting = false
      await storage.set({
        [ARCHIVE_OFF_KEY]: off,
        [ARCHIVE_PERIOD_KEY]: null,
        [ARCHIVE_TABS_KEY]: { tabs: {}, updatedAt: now() },
        [ARCHIVE_OUTBOX_KEY]: []
      })
    }

    // Auto-save back on: a new period begins with the tabs open now as
    // pages from before it, as on the first run.
    async function turnOn() {
      off = null
      period = null
      cache.tabs = {}
      await storage.set({ [ARCHIVE_OFF_KEY]: null })
      if (await readable()) await refresh()
    }

    // Whether events are recorded. While auto-save is off, an event asks the
    // app, at most once a minute, whether it is back on.
    async function recording() {
      await load()
      if (!(await readable())) return false
      if (!off) return true
      if (!checkEnabled || now() - off.checkedAt < ARCHIVE_ENABLED_CHECK_MS) return false
      off = { checkedAt: now() }
      await storage.set({ [ARCHIVE_OFF_KEY]: off })
      let enabled = false
      try { enabled = Boolean(await checkEnabled()) } catch (_) {}
      if (enabled) await turnOn()
      return !off
    }

    async function readable() {
      if (!canReadTabs) return true
      try { return Boolean(await canReadTabs()) } catch (_) { return false }
    }

    function save() {
      return storage.set({ [ARCHIVE_TABS_KEY]: { tabs: cache.tabs, updatedAt: now() }, [ARCHIVE_PERIOD_KEY]: period })
    }

    function addPage(tabId, tab, carried) {
      period.pages[tabId] = { url: tab.url, title: tab.title || tab.url, windowId: tab.windowId, index: tab.index, carried, seenAt: now() }
      if (!period.windowOrder.includes(tab.windowId)) period.windowOrder.push(tab.windowId)
    }

    // The keys of the period's windows that have a page open now.
    function openWindowKeys() {
      const keys = new Set()
      for (const [tabId, page] of Object.entries(period.pages)) {
        if (cache.tabs[tabId] && !page.closedAlone && !page.windowClosed) keys.add(String(page.windowId))
      }
      return keys
    }

    // A new period holds every open tab as a page from before it.
    function beginPeriod(at) {
      period = newArchivePeriod(at)
      for (const [tabId, tab] of Object.entries(cache.tabs)) addPage(tabId, tab, true)
    }

    // The user deleted or kept the period while it was going on: what is open
    // now starts a new one, and what the app had of it stays gone. Pages the
    // app never had were opened since, so they move to the new period as its
    // own, closed ones included.
    function replaceDismissedPeriod() {
      const { pages, closedWindows, filedAt, lastActivityAt } = period
      beginPeriod(lastActivityAt)
      for (const [tabId, page] of Object.entries(pages)) {
        if (page.carried || (filedAt && !(page.seenAt > filedAt))) continue
        period.pages[tabId] = page
        if (!period.windowOrder.includes(page.windowId)) period.windowOrder.push(page.windowId)
        if (closedWindows.includes(page.windowId) && !period.closedWindows.includes(page.windowId)) {
          period.closedWindows.push(page.windowId)
        }
      }
    }

    // Writes the period as it ended. When the app turns out to have dropped
    // it, the pages it never had are written as a period of their own.
    async function endPeriod() {
      const { id } = period
      await write()
      if (period && period.id !== id && Object.values(period.pages).some(page => !page.carried)) await write()
    }

    // Activity at `at`. After a long enough pause the current period is
    // written as it ended and a new one begins.
    async function touch(at) {
      if (!period) {
        beginPeriod(at)
        return
      }
      if (at - period.lastActivityAt > ARCHIVE_PERIOD_GAP_MS) {
        await endPeriod()
        beginPeriod(at)
        scheduleWrite(ARCHIVE_WRITE_DELAY_MS)
        return
      }
      if (at > period.lastActivityAt) period.lastActivityAt = at
      scheduleWrite(ARCHIVE_ACTIVITY_WRITE_DELAY_MS)
    }

    function isSuppressed(tabId, at) {
      const until = suppressed.get(Number(tabId))
      if (until === undefined) return false
      if (until < at) {
        suppressed.delete(Number(tabId))
        return false
      }
      return true
    }

    // Brings the cache and the period's pages up to date with the browser. A
    // tab the period has not seen was opened during it, unless the browser
    // is still restoring the last run's windows; a page from before the
    // period that moves to another address now counts as opened during it,
    // since that is the last address its tab showed.
    async function refresh() {
      await load()
      const tabs = (await queryTabs({})) || []
      const at = now()
      // The first period ever, or one lost from storage: the tabs open now
      // were there before it.
      if (!period) {
        beginPeriod(at)
        period.carryUntil = at
      }
      // A tab the period has never seen is the user opening a page, which
      // may be what ends a pause: the period it joins is settled first.
      if (at > period.carryUntil && tabs.some(tab => isArchivableTab(tab) && !period.pages[tab.id])) {
        await touch(at)
      }
      const open = {}
      let changed = false
      let retitled = false
      for (const tab of tabs) {
        if (!tab || !Number.isInteger(tab.id)) continue
        if (tab.incognito || tab.pinned) {
          if (period.pages[tab.id]) {
            delete period.pages[tab.id]
            changed = true
          }
          continue
        }
        if (!isArchivableTab(tab)) continue
        const seen = { url: tab.url, title: tab.title || tab.url, windowId: tab.windowId, index: tab.index }
        const page = period.pages[tab.id]
        // Tab ids are not reused, so a closed tab the browser still lists is
        // on its way out.
        if (page && (page.closedAlone || page.windowClosed)) continue
        open[tab.id] = seen
        if (!page) {
          addPage(tab.id, seen, at <= period.carryUntil)
          changed = true
          continue
        }
        if (page.url !== seen.url) {
          page.carried = false
          page.seenAt = at
          changed = true
        }
        if (page.windowId !== seen.windowId || page.index !== seen.index) changed = true
        if (page.title !== seen.title) retitled = true
        Object.assign(page, seen)
        if (!period.windowOrder.includes(seen.windowId)) period.windowOrder.push(seen.windowId)
      }
      cache.tabs = open
      await save()
      if (changed) scheduleWrite(ARCHIVE_WRITE_DELAY_MS)
      // A title can change every second for as long as its page is open.
      else if (retitled) scheduleWrite(ARCHIVE_ACTIVITY_WRITE_DELAY_MS)
    }

    // Sends what is waiting, oldest first, and stops at the first failure: an
    // app that is not running now will be tried again on the next event. A
    // write is put in the outbox before it is sent, replacing any earlier one
    // of the same period, so a background context ended mid-request loses
    // nothing and sending it twice only rewrites the app's entry.
    async function drainOutbox(extra) {
      outboxTriedAt = now()
      const stored = ((await read(ARCHIVE_OUTBOX_KEY)) || []).filter(item => item && typeof item.id === "string")
      const pending = (extra ? [...stored.filter(item => item.id !== extra.id), { ...extra, at: now() }] : stored)
        .filter(item => now() - item.at <= ARCHIVE_OUTBOX_MAX_AGE_MS)
        .slice(-ARCHIVE_OUTBOX_LIMIT)
      if (pending.length === 0) {
        outboxWaiting = false
        if (stored.length > 0) await storage.set({ [ARCHIVE_OUTBOX_KEY]: [] })
        return
      }
      if (extra) await storage.set({ [ARCHIVE_OUTBOX_KEY]: pending })
      let sent = 0
      let dismissed = false
      for (const item of pending) {
        try {
          const result = await send({ id: item.id, startedAt: item.startedAt, endedAt: item.endedAt, windows: item.windows })
          if (result && result.disabled) turningOff = true
          if (period && item.id === period.id) {
            if (result && result.dismissed) dismissed = true
            // The app has every page seen up to when this write was made.
            else if (result && result.archived) {
              period.filedAt = item.at
              await save()
            }
          }
          sent += 1
        } catch (error) {
          if (error && ARCHIVE_FINAL_ERRORS.includes(error.code)) {
            sent = pending.length
          }
          break
        }
      }
      const left = pending.slice(sent)
      outboxWaiting = left.length > 0
      await storage.set({ [ARCHIVE_OUTBOX_KEY]: left })
      if (sent > 0) {
        try { onCaptured() } catch (_) {}
      }
      if (dismissed) {
        replaceDismissedPeriod()
        await save()
        scheduleWrite(ARCHIVE_WRITE_DELAY_MS)
      }
    }

    async function write() {
      if (writeTimer !== null) {
        clearTimer(writeTimer)
        writeTimer = null
      }
      await load()
      if (!period) return
      const payload = archivePeriodPayload(period, cache.tabs)
      if (payload) {
        if (!period.written) {
          period.written = true
          await save()
        }
        await drainOutbox(payload)
      } else if (period.written) {
        // Every page the app has for this period has left it, such as a
        // page from before it closed on its own: the entry goes too.
        const id = period.id
        await drainOutbox({ id, startedAt: period.startedAt, endedAt: period.lastActivityAt, windows: [] })
        if (period && period.id === id) {
          period.written = false
          await save()
        }
      }
    }

    function scheduleWrite(delay) {
      const due = now() + delay
      if (writeTimer !== null) {
        if (writeDue <= due) return
        clearTimer(writeTimer)
      }
      writeDue = due
      writeTimer = setTimer(() => {
        writeTimer = null
        serial(write)
      }, delay)
    }

    // Ordinary tab events retry a waiting write, at most once a minute, so an
    // app that comes back is caught up without a timer of its own.
    async function finishStart() {
      started = true
      for (const task of early.splice(0)) {
        try { await task() } catch (_) {}
      }
    }

    function retryOutboxSoon() {
      if (!outboxWaiting || now() - outboxTriedAt < ARCHIVE_OUTBOX_RETRY_MS) return
      return drainOutbox(null)
    }

    return {
      // Called once per wake-up. `freshBrowser` means the browser itself was
      // started since the last run: the period that run left is written as
      // the browser quit, with its open windows as closed ones, and a new
      // period takes the restored tabs as pages from before it.
      start(freshBrowser) {
        return serial(async () => {
          await load()
          if (off) {
            await recording()
            await finishStart()
            return
          }
          if (freshBrowser) {
            if (period) {
              for (const [tabId, page] of Object.entries(period.pages)) {
                if (cache.tabs[tabId] && !page.closedAlone && !page.windowClosed) {
                  page.windowClosed = true
                  if (!period.closedWindows.includes(page.windowId)) period.closedWindows.push(page.windowId)
                }
              }
              await endPeriod()
            }
            cache.tabs = {}
            beginPeriod(now())
            period.carryUntil = now() + ARCHIVE_RESTART_SETTLE_MS
          }
          if (await readable()) await refresh()
          await drainOutbox(null)
          await finishStart()
        })
      },
      // Something the user did: switching tabs or windows, or a page loaded
      // in the tab they are looking at.
      activity() {
        const at = now()
        return afterStart(async () => {
          if (!(await recording())) return
          await touch(at)
          await save()
        })
      },
      tabChanged() {
        if (!started) return
        const at = now()
        if (refreshTimer === null) refreshWaitingSince = at
        const latest = refreshWaitingSince + ARCHIVE_REFRESH_MAX_WAIT_MS
        if (refreshTimer !== null) {
          if (at >= latest) return
          clearTimer(refreshTimer)
        }
        refreshTimer = setTimer(() => {
          refreshTimer = null
          serial(async () => {
            if (!(await recording())) return
            await refresh()
            await retryOutboxSoon()
          })
        }, Math.min(ARCHIVE_REFRESH_DELAY_MS, latest - at))
      },
      // The library is being opened: deliver what is waiting first, so the
      // list it asks for already holds it.
      retryOutbox() {
        return serial(() => outboxWaiting ? drainOutbox(null) : undefined)
      },
      // A page opened during the period stays in it once closed. One from
      // before it leaves the period, unless its whole window is closing.
      tabRemoved(tabId, removeInfo) {
        const at = now()
        return afterStart(async () => {
          if (!(await recording())) return
          await touch(at)
          delete cache.tabs[tabId]
          const page = period.pages[tabId]
          // A page the library closed is already filed with its window.
          if (page && !page.windowClosed) {
            if (isSuppressed(tabId, at)) delete period.pages[tabId]
            else if (removeInfo && removeInfo.isWindowClosing) page.windowClosed = true
            else page.closedAlone = true
          }
          await save()
          scheduleWrite(ARCHIVE_WRITE_DELAY_MS)
        })
      },
      // Some browsers close a window's tabs without a tab event each, so the
      // window's pages are closed here as well.
      windowRemoved(windowId) {
        const at = now()
        return afterStart(async () => {
          if (!(await recording())) return
          await touch(at)
          for (const [tabId, page] of Object.entries(period.pages)) {
            if (page.windowId !== windowId || page.closedAlone) continue
            const tab = cache.tabs[tabId]
            if (tab && tab.windowId !== windowId) continue
            delete cache.tabs[tabId]
            if (isSuppressed(tabId, at)) delete period.pages[tabId]
            else page.windowClosed = true
          }
          if (!period.closedWindows.includes(windowId)) period.closedWindows.push(windowId)
          await save()
          scheduleWrite(ARCHIVE_WRITE_DELAY_MS)
        })
      },
      // Tabs Tab Space closes itself are already saved somewhere.
      suppress(tabIds) {
        const until = now() + ARCHIVE_SUPPRESS_MS
        for (const id of [].concat(tabIds || [])) {
          if (Number.isInteger(id)) suppressed.set(id, until)
        }
      },
      // False while Safari would prompt for every tab read: nothing is
      // recorded then, and the library says how to give access.
      readsTabs() {
        return readable()
      },
      // The period this browser is recording and the keys of its windows
      // that are open now: what the library may close here.
      live() {
        return serial(async () => {
          await load()
          if (!period) return null
          return { id: period.id, openWindowIds: [...openWindowKeys()] }
        })
      },
      // The library closes these windows of period `id`. Their pages stay in
      // the period as a closed window's do, whatever events the browser sends
      // as the tabs go, and the ids of the tabs to close are returned. The
      // closed pages are filed under a key of their own, so a window that
      // stays open, such as the library's, files later pages as a new one.
      closeWindows(id, windowIds) {
        const at = now()
        return serial(async () => {
          await load()
          if (!period || period.id !== id) return []
          const open = openWindowKeys()
          const closing = new Set([].concat(windowIds || []).map(String).filter(key => open.has(key)))
          const renamed = new Map()
          const tabIds = []
          for (const [tabId, page] of Object.entries(period.pages)) {
            const key = String(page.windowId)
            if (!closing.has(key)) continue
            if (!renamed.has(key)) renamed.set(key, `${key}@${at}`)
            page.windowId = renamed.get(key)
            if (page.closedAlone || page.windowClosed) continue
            page.windowClosed = true
            if (cache.tabs[tabId]) tabIds.push(Number(tabId))
            delete cache.tabs[tabId]
          }
          for (const [key, closedKey] of renamed) {
            const index = period.windowOrder.findIndex(windowId => String(windowId) === key)
            if (index >= 0) period.windowOrder.splice(index, 1, closedKey)
            else period.windowOrder.push(closedKey)
            period.closedWindows.push(closedKey)
          }
          if (renamed.size > 0) await save()
          return tabIds
        })
      },
      // Tabs the browser did not close after all go back to their window as
      // open pages, so the library does not call them closed and browsing on
      // in them is recorded.
      reopenTabs(id, tabIds) {
        return serial(async () => {
          await load()
          if (!period || period.id !== id) return
          const windows = new Map()
          for (const tabId of [].concat(tabIds || [])) {
            const page = period.pages[tabId]
            if (!page || !page.windowClosed || typeof page.windowId !== "string") continue
            const closedKey = page.windowId
            const windowId = Number(closedKey.split("@")[0])
            windows.set(closedKey, windowId)
            page.windowClosed = false
            page.windowId = windowId
            cache.tabs[tabId] = { url: page.url, title: page.title, windowId, index: page.index }
          }
          if (windows.size === 0) return
          for (const [closedKey, windowId] of windows) {
            const left = Object.values(period.pages).filter(page => page.windowId === closedKey)
            if (!left.some(page => page.windowClosed)) {
              // None of its tabs closed: the window is as it was.
              for (const page of left) page.windowId = windowId
              period.closedWindows = period.closedWindows.filter(key => key !== closedKey)
              period.windowOrder = [...new Set(period.windowOrder.map(key => key === closedKey ? windowId : key))]
            }
            if (!period.windowOrder.includes(windowId)) period.windowOrder.push(windowId)
          }
          await save()
        })
      },
      // The library deleted a closed window of period `id`: its pages leave
      // the period, so the next write does not bring the window back. An
      // open window is left alone; its tabs would only come back as new pages.
      dropWindow(id, windowId) {
        return serial(async () => {
          await load()
          if (!period || period.id !== id || typeof windowId !== "string") return
          if (openWindowKeys().has(windowId)) return
          let dropped = false
          for (const [tabId, page] of Object.entries(period.pages)) {
            if (String(page.windowId) !== windowId) continue
            delete period.pages[tabId]
            dropped = true
          }
          if (!dropped) return
          await save()
          await write()
        })
      },
      writeNow() {
        return serial(write)
      },
      // The user turned auto-save on or off from a library in this browser.
      // Elsewhere, the app's answer to the next write says it is off.
      setEnabled(enabled) {
        return serial(async () => {
          await load()
          if (!enabled && !off) turningOff = true
          else if (enabled && off) await turnOn()
        })
      },
      idle() {
        return queue
      }
    }
  }

  function lastAccessedFor(tab, activations) {
    const candidates = [tab.lastAccessed, activations && activations[tab.id]]
      .filter(value => Number.isFinite(value) && value > 0)
    return candidates.length > 0 ? Math.round(Math.max(...candidates)) : null
  }

  function popupSessionOptions(sessions) {
    return (sessions || []).filter(session => {
      if (!session || typeof session.uuid !== "string" || session.uuid.length === 0) return false
      return !(session.tags || []).some(tag => tag && tag.name === "@Trash")
    }).map(session => ({
      uuid: session.uuid,
      title: typeof session.title === "string" ? session.title : "",
      timestamp: Number(session.timestamp) || 0,
      siteCount: Array.isArray(session.sites) ? session.sites.length : 0
    }))
  }

  function dashboardCapabilities(nativeCapabilities) {
    const capabilities = Array.isArray(nativeCapabilities) ? [...nativeCapabilities] : []
    // This marker belongs to the WebExtension adapter, not the native helper.
    // Requiring it keeps a newly updated app from exposing AI through an older
    // extension release that forwards `ai.v1` but cannot map its commands.
    if (capabilities.includes("ai.v1") && !capabilities.includes("dashboard.ai.v1")) {
      capabilities.push("dashboard.ai.v1")
    }
    return capabilities
  }

  // A new window with these pages in order. A browser that refuses a list of
  // addresses opens the window with the first and adds the rest to it.
  async function openWindowWithUrls(api, urls) {
    try {
      return await api.createWindow({ url: urls, focused: true })
    } catch (_) {
      const created = await api.createWindow({ url: urls[0], focused: true })
      for (const url of urls.slice(1)) {
        await api.createTab({ windowId: created && created.id, url, active: false })
      }
      return created
    }
  }

  function parseBookmarks(bookmarks) {
    if (typeof bookmarks !== "string") return bookmarks || []
    try {
      return JSON.parse(bookmarks)
    } catch (_) {
      throw new BridgeError("invalid_bookmarks", "The dashboard sent invalid session data.")
    }
  }

  function dashboardCommandToOperation(message) {
    const msg = message || {}
    switch (msg.cmd) {
      case "VerifyOnboardingWebsiteAccess":
        return { kind: "native", method: "onboarding.websiteAccessVerified", params: {} }
      case "DuplicateTab":
      case "SaveTabs":
      case "SaveCurrentTab":
      case "OpenInExternalBrowser1":
      case "OpenInExternalBrowser2":
      case "CloseRightTabs":
      case "CloseLeftTabs":
      case "CloseSameDomainTabs":
      case "CloseOtherTabs":
      case "AddToNotes":
        return { kind: "browser-command", method: msg.cmd, params: msg }
      case "RedirectToSpace":
      case "GoToSpace":
        return { kind: "browser", method: "dashboard.open", params: {} }
      case "CheckBookmarks":
        // `origin` lets the app hand back an upgrade prompt a toolbar save
        // earned: only a dashboard can show one, and taking it consumes it.
        return { kind: "native", method: "sessions.list", params: { origin: "dashboard" } }
      case "AppendSessions":
        // `origin` tells the app this save came from the dashboard rather than
        // the toolbar; its analytics label the two differently for Safari.
        return { kind: "native", method: "sessions.append", params: { sessions: parseBookmarks(msg.bookmarks), origin: "dashboard" } }
      case "UpdateSession":
        return { kind: "native", method: "sessions.update", params: { sessions: parseBookmarks(msg.bookmarks), ...(["enhance", "orphan_tags"].includes(msg.aiApplied) ? { aiApplied: msg.aiApplied } : {}) } }
      case "DeleteSession":
        return { kind: "native", method: "sessions.delete", params: { sessions: parseBookmarks(msg.bookmarks) } }
      case "MergeSessions":
        return {
          kind: "native",
          method: "sessions.merge",
          params: {
            sessions: parseBookmarks(msg.bookmarks),
            deduplicateSites: msg.deduplicateSites === true, aiApplied: msg.aiApplied === true
          }
        }
      case "UpSession":
        return { kind: "native", method: "sessions.up", params: { sessions: parseBookmarks(msg.bookmarks) } }
      case "SwapSession":
        return { kind: "native", method: "sessions.swap", params: { uuids: msg.uuids || [] } }
      case "MoveSession":
        return { kind: "native", method: "sessions.move", params: { uuids: msg.uuids || [] } }
      case "CheckDefault":
        if (msg.name === "tabspace-native-protocol-version") {
          return { kind: "local", method: "settings.get", params: {}, result: { name: msg.name, value: "3" } }
        }
        return { kind: "native", method: "settings.get", params: { name: msg.name } }
      case "SetDefault":
        return { kind: "native", method: "settings.set", params: { name: msg.name, value: msg.value } }
      case "CheckSwitcherHelperStatus":
        return { kind: "native", method: "sync.status", params: {}, response: "helper" }
      case "CheckSyncStatus":
        return { kind: "native", method: "sync.status", params: {}, response: "sync" }
      case "OpenTabSpaceApp":
        return { kind: "native", method: "app.open", params: {} }
      case "ReportDashboardTiming":
        return {
          kind: "native",
          method: "diagnostics.dashboardTiming",
          params: {
            ...(msg.payloadDeliveryMs !== undefined ? { payloadDeliveryMs: msg.payloadDeliveryMs } : {}),
            ...(msg.dashboardRenderMs !== undefined ? { dashboardRenderMs: msg.dashboardRenderMs } : {})
          }
        }
      case "ListBackups":
        return { kind: "native", method: "backups.list", params: {} }
      case "ForceBackup":
        return { kind: "native", method: "backups.create", params: {} }
      case "RestoreBackup":
        return { kind: "native", method: "backups.restore", params: { filename: msg.filename } }
      case "PrepareAI":
        return { kind: "native", method: "ai.prepare", params: {} }
      case "EnhanceSession": {
        const session = parseBookmarks(msg.bookmarks)[0] || {}
        return {
          kind: "native",
          method: "ai.enhance",
          params: {
            uuid: msg.uuid || session.uuid || "",
            sites: session.sites || []
          }
        }
      }
      case "ClusterTabs": {
        const session = parseBookmarks(msg.bookmarks)[0] || {}
        return {
          kind: "native",
          method: "ai.cluster",
          params: {
            uuid: msg.uuid || session.uuid || "",
            sites: session.sites || []
          }
        }
      }
      case "SaveSplitSessions":
        return {
          kind: "native",
          method: "sessions.saveSplit",
          params: {
            clusters: parseBookmarks(msg.clusters),
            originalUuid: msg.originalUuid || "",
            origin: "dashboard"
          }
        }
      // `query` searches the archive; the answer to a delete or keep made
      // during a search lists the same matches.
      case "ListArchive":
        return {
          kind: "native",
          method: "archive.list",
          params: {
            ...(typeof msg.beforeDay === "string" ? { beforeDay: msg.beforeDay } : {}),
            ...archiveQueryParam(msg)
          }
        }
      case "DeleteArchiveEntries":
        return {
          kind: "native",
          method: "archive.delete",
          params: {
            // Everything, the entries the library was never sent included.
            ...(msg.all === true ? { all: true } : {}),
            ids: Array.isArray(msg.ids) ? msg.ids.filter(id => typeof id === "string") : [],
            ...archiveQueryParam(msg)
          }
        }
      // With a window, only that window's pages are kept, and the entry
      // stays.
      case "KeepArchiveEntry":
        return {
          kind: "native",
          method: "archive.keep",
          params: {
            id: typeof msg.id === "string" ? msg.id : "",
            title: typeof msg.title === "string" ? msg.title : "",
            ...archiveWindowParams(msg),
            ...archiveQueryParam(msg)
          }
        }
      case "DeleteArchiveWindow":
        return {
          kind: "native",
          method: "archive.deleteWindow",
          params: {
            id: typeof msg.id === "string" ? msg.id : "",
            ...archiveWindowParams(msg),
            ...archiveQueryParam(msg)
          }
        }
      // Closing happens in this browser, which records the period; the app
      // only lists the result.
      case "CloseArchiveWindows":
        return {
          kind: "archive-close",
          method: "archive.close",
          params: {
            id: typeof msg.id === "string" ? msg.id : "",
            windowIds: Array.isArray(msg.windowIds) ? msg.windowIds.filter(id => typeof id === "string") : [],
            ...archiveQueryParam(msg)
          }
        }
      case "GetSuggestions":
        return { kind: "native", method: "suggestions.list", params: {} }
      case "DismissSuggestion":
        return {
          kind: "native",
          method: "suggestions.dismiss",
          params: {
            id: msg.id || "",
            muteType: msg.muteType === true,
            type: msg.type || ""
          }
        }
      case "CheckSubscriptionStatus":
        return { kind: "native", method: "subscription.status", params: {} }
      case "PurchaseSubscription":
        return {
          kind: "native",
          method: "subscription.purchase",
          params: { ...(typeof msg.productId === "string" ? { productId: msg.productId } : {}),
            ...(["ai_quota", "ai_action", "dashboard_session_limit"].includes(msg.source) ? { source: msg.source } : {}) }
        }
      case "RestorePurchases":
        return { kind: "native", method: "subscription.restore", params: {} }
      case "RestoreSession":
        return { kind: "browser", method: "tabs.restore", params: { sessions: parseBookmarks(msg.bookmarks) } }
      // An auto-saved period from several windows, each back as a window.
      case "RestoreArchiveWindows":
        return {
          kind: "browser",
          method: "windows.restore",
          params: { windows: Array.isArray(msg.windows) ? msg.windows.filter(Array.isArray) : [] }
        }
      // A page of a window still open: its tab comes forward instead of a
      // second copy opening.
      case "OpenArchivePage":
        return {
          kind: "browser",
          method: "tabs.focusPage",
          params: {
            url: typeof msg.url === "string" ? msg.url : "",
            windowId: /^\d+$/.test(String(msg.windowId)) ? Number(msg.windowId) : null
          }
        }
      case "CheckDevBridge":
        return { kind: "local", method: "dev.bridge", params: {}, result: {} }
      default:
        throw new BridgeError("unsupported_command", `Unsupported dashboard command: ${msg.cmd || "(missing)"}`)
    }
  }

  // ReturnSplitSaved, as the Safari App Extension sends it: `ok`, or the local
  // bridge's error code (session_limit_reached, nothing_to_save, save_failed).
  function splitSavedMessage(operation, error) {
    const message = {
      cmd: "ReturnSplitSaved",
      originalUuid: (operation.params && operation.params.originalUuid) || "",
      ok: !error
    }
    if (error) {
      message.error = error.code || "save_failed"
      if (error.details && error.details.limit !== undefined) message.limit = error.details.limit
    }
    return message
  }

  // A search of the archive, trimmed; absent when there is none.
  function archiveQueryParam(msg) {
    const query = typeof msg.query === "string" ? msg.query.trim() : ""
    return query ? { query } : {}
  }

  // One window of an entry: its place in the entry, and its key in the
  // period when the browser sent one.
  function archiveWindowParams(msg) {
    return {
      ...(Number.isInteger(msg.windowIndex) && msg.windowIndex >= 0 ? { windowIndex: msg.windowIndex } : {}),
      ...(typeof msg.windowId === "string" && msg.windowId ? { windowId: msg.windowId } : {})
    }
  }

  // ArchiveKept answers KeepArchiveEntry either way. Like ReturnSplitSaved it
  // carries a refusal as a message, because the Safari direct bridge has no
  // request-error channel.
  function archiveKeptMessage(operation, error) {
    const params = operation.params || {}
    const message = {
      cmd: "ArchiveKept",
      id: params.id || "",
      ...(params.windowIndex !== undefined ? { windowIndex: params.windowIndex } : {}),
      ok: !error
    }
    if (error) {
      message.error = error.code || "save_failed"
      if (error.details && error.details.limit !== undefined) message.limit = error.details.limit
    }
    return message
  }

  function dashboardMessagesFor(operation, result) {
    if (operation.method === "dev.bridge") return [{ cmd: "DevBridgeAllowed" }]
    if (operation.response === "helper") {
      return [{ cmd: "ReturnSwitcherHelperStatus", status: result && result.helperRunning ? "ready" : "needsAppLaunch" }]
    }
    if (operation.response === "sync") return [{ cmd: "ReturnSyncStatus", ...(result || {}) }]
    if (operation.kind === "browser" || operation.kind === "browser-command") return []
    if (operation.method.startsWith("sessions.") || operation.method === "backups.restore") {
      const messages = []
      if (Array.isArray(result && result.sessions)) {
        messages.push({
          cmd: "ReturnBookmarks",
          bookmarks: result.sessions,
          value: JSON.stringify(result.sessions),
          source: "local-bridge",
          dispatchedAtMs: Date.now()
        })
      }
      // The upgrade prompt this save earned, or one a toolbar save left
      // queued. It follows the library so the modal opens over the session the
      // user just saved. Named by the app; the dashboard has switched on
      // SessionUpgradeSuggested / SessionQuotaExhausted since the App
      // Extension sent them.
      const milestone = result && result.milestone
      if (milestone && typeof milestone.message === "string") {
        messages.push({ cmd: milestone.message, limit: milestone.limit })
      }
      // The split preview waits for this acknowledgement; it follows the
      // bookmarks so the new sessions are on screen when the preview closes.
      if (operation.method === "sessions.saveSplit") messages.push(splitSavedMessage(operation))
      return messages
    }
    if (operation.method === "settings.get" || operation.method === "settings.set") {
      return [{ cmd: "ReturnDefault", id: result.name, value: result.value }]
    }
    if (operation.method === "backups.list") {
      return [{ cmd: "ReturnBackups", backups: JSON.stringify(result.backups || []) }]
    }
    if (operation.method === "backups.create") {
      return [{ cmd: "BackupComplete" }]
    }
    if (operation.method === "ai.enhance") {
      return [{
        cmd: "ReturnEnhancedSession",
        ...result,
        ...(result && result.tags !== undefined
          ? { tags: typeof result.tags === "string" ? result.tags : JSON.stringify(result.tags) }
          : {})
      }]
    }
    if (operation.method === "ai.cluster") {
      return [{
        cmd: "ReturnSplitPreview",
        ...result,
        ...(result && result.clusters !== undefined
          ? { clusters: typeof result.clusters === "string" ? result.clusters : JSON.stringify(result.clusters) }
          : {})
      }]
    }
    if (["archive.list", "archive.delete", "archive.deleteWindow", "archive.close"].includes(operation.method)) {
      return [{ cmd: "ReturnArchive", archive: result || {} }]
    }
    if (operation.method === "archive.keep") {
      const messages = []
      if (Array.isArray(result && result.sessions)) {
        messages.push({
          cmd: "ReturnBookmarks",
          bookmarks: result.sessions,
          value: JSON.stringify(result.sessions),
          source: "local-bridge",
          dispatchedAtMs: Date.now()
        })
      }
      if (result && result.archive) messages.push({ cmd: "ReturnArchive", archive: result.archive })
      messages.push(archiveKeptMessage(operation))
      return messages
    }
    if (operation.method === "suggestions.list") {
      return [{
        cmd: "ReturnSuggestions",
        suggestions: JSON.stringify((result && result.suggestions) || [])
      }]
    }
    if (operation.method === "subscription.status"
      || operation.method === "subscription.restore") {
      return [{ cmd: "ReturnSubscriptionStatus", ...(result || {}) }]
    }
    if (operation.method === "subscription.purchase") {
      return [{ cmd: "PurchaseResult", ...(result || {}) }]
    }
    return []
  }

  function dashboardMessageForEvent(event) {
    if (!event || typeof event.event !== "string") return null
    if (event.event === "sessions.changed") {
      return { cmd: "SessionsChangedRemotely", revision: event.revision }
    }
    if (event.event === "archive.changed") {
      return { cmd: "ArchiveChanged" }
    }
    return null
  }

  async function sendDashboardEvent(browserApi, event) {
    const message = dashboardMessageForEvent(event)
    if (!message) return { sent: 0 }
    const dashboards = await queryDashboardTabs(browserApi)
    await Promise.all(dashboards.map(tab =>
      browserApi.sendTabMessage(tab.id, { type: "dashboard.nativeMessage", message }).catch(() => {})))
    return { sent: dashboards.length }
  }

  // A saved session reaches an open dashboard two ways: the helper broadcasts
  // `sessions.changed` to every socket, and the extension that made the save
  // reports it itself right after the acknowledgement. The second path exists
  // because the first is not reliable from the saving extension's own side:
  // Safari suspends the background context as soon as the toolbar action's
  // promise settles, and the helper sends the request's result before the
  // broadcast, so the event arrived after the context was gone — the
  // dashboard only showed the new session after a manual reload. It also
  // covers Safari's native-messaging fallback, which has no socket to be
  // broadcast on at all. The revision tells the two reports of one change
  // apart, so a dashboard is asked to refresh once, not twice.
  function createDashboardChangeNotifier(browserApi) {
    let lastRevision = null
    return async function notify(revision) {
      const known = Number.isFinite(revision) && revision > 0
      if (known && revision === lastRevision) return { sent: 0, duplicate: true }
      if (known) lastRevision = revision
      return sendDashboardEvent(browserApi, { event: "sessions.changed", revision })
    }
  }

  // Tells the app what Safari lets this extension see. Without the dashboard's
  // site the page gets no bridge and never asks for its data, and the app uses
  // this to tell that apart from a dashboard that broke. Sent when the answer
  // changes and once a day at most otherwise, so most wake-ups send nothing; an
  // app too old to know the command is not asked again until the next day.
  // Checking never prompts. Resolves to whether the app was asked.
  async function reportSafariSiteAccess(api, client, now = Date.now()) {
    if (!api || typeof api.hasDashboardAccess !== "function") return false
    const [dashboard, everySite] = await Promise.all([api.hasDashboardAccess(), api.hasEverySiteAccess()])
    if (typeof dashboard !== "boolean" || typeof everySite !== "boolean") return false
    const stamp = `${dashboard}/${everySite}/${new Date(now).toISOString().slice(0, 10)}`
    const stored = await api.getStorage([SITE_ACCESS_REPORT_KEY])
    if (stored && stored[SITE_ACCESS_REPORT_KEY] === stamp) return false
    try {
      await client.request("diagnostics.safariSiteAccess", { dashboard, everySite })
    } catch (error) {
      if (!error || error.code !== "unsupported_method") throw error
    }
    await api.setStorage({ [SITE_ACCESS_REPORT_KEY]: stamp })
    return true
  }

  // How the Safari extension pairs: it asks its own app over native messaging,
  // a channel no other extension can reach. A token issued there pairs Safari
  // without touching the one-time code, which a person may be copying for
  // another browser at that very moment. An app that predates the operation
  // refuses it, and the code is read instead.
  async function safariBridgeCredential(native, clientId) {
    if (!native || typeof native.send !== "function") {
      throw new BridgeError("native_unavailable", "Tab Space native messaging is unavailable.")
    }
    try {
      const issued = await native.send({ op: "bridge.credential", clientId })
      if (issued && typeof issued.token === "string" && issued.token.length > 0) {
        return { token: issued.token }
      }
    } catch (error) {
      if (!error || error.code !== "unsupported_operation") throw error
    }
    const response = await native.send({ op: "bridge.pairingCode" })
    return response && response.code
  }

  function createBrowserApi(extensionApi, preferPromises) {
    function callbackCall(target, method, args) {
      return new Promise((resolve, reject) => {
        target[method](...args, result => {
          const runtimeError = extensionApi.runtime && extensionApi.runtime.lastError
          if (runtimeError) reject(new BridgeError("browser_api_error", runtimeError.message))
          else resolve(result)
        })
      })
    }

    function call(target, method, ...args) {
      if (preferPromises) return Promise.resolve(target[method](...args))
      return callbackCall(target, method, args)
    }

    return {
      queryTabs(query) { return call(extensionApi.tabs, "query", query) },
      // Checking never prompts; only reading a tab's address does. Safari's
      // "Always Allow on Every Website" grants web pages, not <all_urls>,
      // which also covers file: and the like, so asking for <all_urls> was
      // always false there (CI E2E, Safari 17–27). Either grant covers this.
      hasEverySiteAccess() {
        if (!extensionApi.permissions || !extensionApi.permissions.contains) return Promise.resolve(true)
        return call(extensionApi.permissions, "contains", { origins: ["*://*/*"] })
      },
      // Whether the dashboard's own site is allowed, which is what gives the
      // dashboard its bridge. Null when the browser cannot say.
      hasDashboardAccess() {
        if (!extensionApi.permissions || !extensionApi.permissions.contains) return Promise.resolve(null)
        return call(extensionApi.permissions, "contains", { origins: [`${DASHBOARD_ORIGIN}/*`] })
          .catch(() => null)
      },
      createTab(properties) { return call(extensionApi.tabs, "create", properties) },
      updateTab(id, properties) { return call(extensionApi.tabs, "update", id, properties) },
      updateWindow(id, properties) { return call(extensionApi.windows, "update", id, properties) },
      createWindow(properties) { return call(extensionApi.windows, "create", properties) },
      removeTabs(ids) { return call(extensionApi.tabs, "remove", ids) },
      sendTabMessage(id, message) { return call(extensionApi.tabs, "sendMessage", id, message) },
      getStorage(keys) { return call(extensionApi.storage.local, "get", keys) },
      setStorage(values) { return call(extensionApi.storage.local, "set", values) },
      removeStorage(keys) { return call(extensionApi.storage.local, "remove", keys) },
      // Deliberately a write to session storage rather than a no-op: the write
      // fires storage.onChanged, and a dispatched WebExtension event is what
      // resets Firefox's background idle timer. See the keepalive handler.
      touchSessionStorage(value) {
        const session = extensionApi.storage && extensionApi.storage.session
        if (!session) return Promise.resolve()
        return call(session, "set", { [KEEPALIVE_STORAGE_KEY]: value })
      },
      manifest() { return extensionApi.runtime.getManifest() },
      dashboardUrl() { return `${DASHBOARD_ORIGIN}/` },
      raw: extensionApi
    }
  }

  class LocalBridgeClient {
    constructor(options) {
      this.WebSocket = options.WebSocket
      this.alarmApi = options.alarmApi || null
      this.storage = options.storage
      this.client = options.client
      this.connectTimeout = options.connectTimeout || 650
      this.requestTimeout = options.requestTimeout || 10000
      this.aiRequestTimeout = options.aiRequestTimeout || 90000
      this.pairingRequestTimeout = options.pairingRequestTimeout || 120000
      this.reconnectDelays = options.reconnectDelays || [500, 1000, 2000, 4000, 8000, 15000]
      this.socket = null
      this.handshake = null
      this.pending = new Map()
      this.connectPromise = null
      // What the in-flight attempt is allowed to do: "plain", "approval" (may
      // ask the Mac app to approve this browser) or "code" (carries a pairing
      // code). Callers only share an attempt that can do what they need.
      this.connectKind = null
      this.approvalAborted = false
      this.awaitingApproval = false
      this.approvalAnnounceDelay = options.approvalAnnounceDelay === undefined
        ? 350
        : options.approvalAnnounceDelay
      this.listeners = new Set()
      this.reconnectTimer = null
      this.reconnectAttempts = 0
      this.reconnectAlarmArmed = false
      this.pairingCodeProvider = options.pairingCodeProvider || null
      // Fired on every successful handshake, not only after the user typed a
      // pairing code: a dashboard left open while the app was started has no
      // other way to learn that the bridge came up.
      this.onConnected = options.onConnected || null
      this.onAwaitingApproval = options.onAwaitingApproval || null
    }

    addEventListener(listener) {
      this.listeners.add(listener)
      return () => this.listeners.delete(listener)
    }

    async identity() {
      const values = await this.storage.get([
        STORAGE_KEYS.clientId,
        STORAGE_KEYS.authToken,
        STORAGE_KEYS.bridgePort
      ])
      let clientId = values[STORAGE_KEYS.clientId]
      if (!clientId) {
        clientId = randomId("browser")
        await this.storage.set({ [STORAGE_KEYS.clientId]: clientId })
      }
      return {
        clientId,
        authToken: values[STORAGE_KEYS.authToken] || "",
        port: Number(values[STORAGE_KEYS.bridgePort]) || 0
      }
    }

    // Whether this browser has ever been paired. A background wake-up with no
    // credential has nothing to authenticate with, so it stays silent instead
    // of knocking on every helper on the machine once a minute.
    async hasCredential() {
      const values = await this.storage.get([STORAGE_KEYS.authToken])
      const token = values[STORAGE_KEYS.authToken]
      return typeof token === "string" && token.length > 0
    }

    // `trigger` separates a connect the person asked for from a background
    // wake-up, and only the first may ask a Mac session to approve this
    // browser. An unattended reconnect that could be approved would be
    // approved by whoever happens to be at the machine, which on a shared Mac
    // is not necessarily this browser's owner.
    async connect(options = {}) {
      const kind = options.pairingCode
        ? "code"
        : (options.requestApproval === true ? "approval" : "plain")
      this.cancelReconnect()
      for (;;) {
        if (this.isAuthenticated()) return this.handshake
        if (!this.connectPromise) break
        const running = this.connectKind
        // An attempt is shared only when it can do what this caller needs.
        // Anything can wait on an attempt that may pair; a plain attempt can
        // not answer a caller who brought a code or wants approval — that is
        // how a code the user had just typed came back as "pairing required".
        if (kind === "plain" || kind === running || (kind === "approval" && running === "code")) {
          // A popup opened while the app is already asking has to show the
          // wait it joined, not "Loading" for the next two minutes.
          if (kind === "approval" && this.awaitingApproval) this.announceAwaitingApproval()
          return this.connectPromise
        }
        // A typed code is the person choosing the fallback; the prompt they
        // did not see is abandoned rather than raised on the next helper.
        if (kind === "code" && running === "approval") this.abortApproval()
        try { await this.connectPromise } catch (_) {}
      }
      this.connectKind = kind
      this.approvalAborted = false
      this.connectPromise = this.connectWithAutomaticPairing(options).finally(() => {
        this.connectPromise = null
        this.connectKind = null
      })
      return this.connectPromise
    }

    // An open socket is not a connection: during the sweep and while the app is
    // asking for approval the socket is open but unauthenticated, and treating
    // it as connected handed a second popup an empty handshake.
    isAuthenticated() {
      return Boolean(this.socket && this.socket.readyState === 1 && this.handshake)
    }

    abortApproval() {
      if (this.connectKind !== "approval") return
      this.approvalAborted = true
      // Interrupts the request the helper is holding open for its prompt.
      this.close()
    }

    announceAwaitingApproval() {
      this.awaitingApproval = true
      if (!this.onAwaitingApproval) return
      try { this.onAwaitingApproval({ browser: this.client && this.client.browser }) } catch (_) {}
    }

    async connectWithAutomaticPairing(options) {
      try {
        // A browser with its own pairing channel never raises a prompt: the
        // Safari extension is paired by the app over native messaging, without
        // asking anyone.
        return await this.connectAcrossPorts(this.pairingCodeProvider
          ? { ...options, requestApproval: false }
          : options)
      } catch (error) {
        if (options.pairingCode || !this.pairingCodeProvider
          || !error || error.code !== "pairing_required") {
          throw error
        }
        // The provider answers with a token the app issued directly, or — from
        // an app that predates that — the six-digit code to pair with.
        const credential = await this.pairingCodeProvider()
        this.close()
        if (credential && typeof credential === "object" && typeof credential.token === "string"
          && credential.token.length > 0) {
          await this.storage.set({ [STORAGE_KEYS.authToken]: credential.token })
          return this.connectAcrossPorts(options)
        }
        const code = credential && typeof credential === "object" ? credential.code : credential
        if (!/^\d{6}$/.test(String(code || ""))) {
          throw new BridgeError("invalid_pairing_code", "Tab Space did not provide a valid pairing code.")
        }
        return this.connectAcrossPorts({ ...options, pairingCode: String(code) })
      }
    }

    // Every port is tried, even after a helper has answered.
    //
    // Each logged-in account runs its own helper and loopback ports are
    // machine-wide, so the first helper to answer is often another account's,
    // which does not know this browser. Stopping at that refusal is what left
    // an already-paired browser permanently unable to find its own helper.
    async connectAcrossPorts(options = {}) {
      const identity = await this.identity()
      const pairingCode = options.pairingCode || ""
      const helperPorts = []
      let bestError = null

      for (const port of portCandidates(identity.port)) {
        let result
        try {
          const socket = await this.openSocket(port)
          this.attachSocket(socket)
          result = await this.requestOnOpenSocket("hello", {
            clientId: identity.clientId,
            // An explicit code means the user is deliberately pairing this
            // browser again, so the stored token is left out: with it present
            // the helper would authenticate and never consume the code.
            token: pairingCode ? "" : identity.authToken,
            pairingCode,
            trigger: options.trigger || "background",
            ...this.client
          })
        } catch (error) {
          this.close()
          // The client identifier travels unchanged to every helper, so a
          // helper rejecting it is the one answer no other helper can improve.
          if (error && error.code === "invalid_client") throw error
          if (error && APPROVABLE_ERROR_CODES.includes(error.code)) helperPorts.push(port)
          bestError = preferredBridgeError(bestError, error)
          continue
        }
        if (!result || result.authenticated !== true) {
          this.close()
          helperPorts.push(port)
          bestError = preferredBridgeError(bestError, new BridgeError(
            "authentication_failed", "Tab Space rejected the browser connection."))
          continue
        }
        return this.adoptHandshake(result, port)
      }

      if (options.requestApproval === true && !pairingCode && helperPorts.length > 0) {
        const approval = await this.requestApprovalAcrossPorts(identity, helperPorts)
        if (approval.handshake) return approval.handshake
        if (approval.superseded) throw approval.error
        bestError = preferredBridgeError(bestError, approval.error)
      }

      if (!bestError || isTransportError(bestError)) {
        throw new BridgeError("helper_unavailable", "Open Tab Space once to enable its browser helper.")
      }
      throw bestError
    }

    // Ask the Mac app to approve this browser, instead of asking the person to
    // carry a six-digit code between the two.
    //
    // The request goes to every helper that answered, in port order, because
    // the helper belonging to the person at the keyboard is not necessarily
    // the first one found. A helper whose session is not on screen is expected
    // to refuse immediately rather than raise a prompt nobody can see, which
    // is what keeps this from stalling on a backgrounded account.
    async requestApprovalAcrossPorts(identity, ports) {
      const superseded = () => ({
        superseded: true,
        error: new BridgeError("pairing_superseded", "A pairing code replaced the approval request.")
      })
      let bestError = null
      // Announced only once a request has been pending for a moment. An app
      // that predates approval refuses at once, and announcing straight away
      // flashed a "waiting for your Mac" state that was never going to resolve.
      const announce = this.approvalAnnounceDelay > 0
        ? setTimeout(() => this.announceAwaitingApproval(), this.approvalAnnounceDelay)
        : null
      if (!announce) this.announceAwaitingApproval()
      try {
        for (const port of ports) {
          if (this.approvalAborted) return superseded()
          try {
            const socket = await this.openSocket(port)
            this.attachSocket(socket)
            if (this.approvalAborted) {
              this.close()
              return superseded()
            }
            const result = await this.requestOnOpenSocket("pairing.request", {
              clientId: identity.clientId,
              trigger: "user",
              ...this.client
            })
            if (result && result.authenticated === true) {
              return { handshake: await this.adoptHandshake(result, port) }
            }
            this.close()
            bestError = preferredBridgeError(bestError, new BridgeError(
              "pairing_declined", "Tab Space did not approve this browser."))
          } catch (error) {
            this.close()
            if (this.approvalAborted) return superseded()
            // An app that predates approval answers the unknown method with
            // `pairing_required`, which is also the honest thing to report.
            bestError = preferredBridgeError(bestError, error)
          }
        }
        return { error: bestError }
      } finally {
        if (announce) clearTimeout(announce)
        this.awaitingApproval = false
      }
    }

    async adoptHandshake(result, port) {
      const values = { [STORAGE_KEYS.bridgePort]: port }
      if (result.token) values[STORAGE_KEYS.authToken] = result.token
      await this.storage.set(values)
      this.handshake = result
      this.resetReconnect()
      if (this.onConnected) {
        try { this.onConnected(result) } catch (_) {}
      }
      return result
    }

    openSocket(port) {
      return new Promise((resolve, reject) => {
        let settled = false
        let socket
        try {
          socket = new this.WebSocket(`ws://127.0.0.1:${port}/tabspace/v2`)
        } catch (error) {
          // The browser refused to create the socket at all — Safari throws a
          // SecurityError from the constructor in some contexts. Nothing was
          // connected, so this is a transport failure like a refused port,
          // and callers that fall back on those must fall back on it too.
          reject(new BridgeError(
            "connection_failed",
            `Could not open a connection to Tab Space (${error && error.name || "error"}).`
          ))
          return
        }
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          try { socket.close() } catch (_) {}
          reject(new BridgeError("connection_timeout", "Timed out connecting to Tab Space."))
        }, this.connectTimeout)
        socket.onopen = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(socket)
        }
        socket.onerror = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(new BridgeError("connection_failed", "Could not connect to Tab Space."))
        }
      })
    }

    attachSocket(socket) {
      this.socket = socket
      this.handshake = null
      socket.onmessage = message => this.handleMessage(message.data)
      socket.onclose = () => {
        if (this.socket === socket) {
          this.socket = null
          this.handshake = null
        }
        this.rejectPending(new BridgeError("connection_closed", "The Tab Space connection closed."))
        // The helper restarts whenever Tab Space is rebuilt or updated, which
        // drops every browser's socket. Reconnect on our own instead of waiting
        // for the user to open the popup again.
        this.scheduleReconnect()
      }
      socket.onerror = () => {}
    }

    scheduleReconnect() {
      if (this.reconnectTimer) return
      const delay = this.reconnectDelays[
        Math.min(this.reconnectAttempts, this.reconnectDelays.length - 1)
      ]
      this.reconnectAttempts += 1
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        // An unpaired browser whose approval socket the helper closed has
        // nothing to reconnect with, and retrying would knock on every helper
        // on the machine every fifteen seconds for as long as it ran.
        this.hasCredential()
          .then(paired => {
            if (paired) return this.connect({ trigger: "background" })
          })
          .catch(() => this.scheduleReconnect())
      }, delay)
      this.ensureReconnectAlarm()
    }

    cancelReconnect() {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
    }

    resetReconnect() {
      this.cancelReconnect()
      this.reconnectAttempts = 0
    }

    // The durable wake-up. A suspended background context loses setTimeout, and
    // it is only revived by an event it holds a listener for, so the alarm is
    // the floor under every other recovery path.
    //
    // It stays armed for the life of the extension instead of only while a
    // retry is pending, because the context is normally suspended *while
    // connected* — the socket dies with it and there is no pending retry left
    // to carry an alarm. Re-creating it on each wake-up is harmless: a context
    // that stays suspended keeps the alarm it was started by.
    ensureReconnectAlarm() {
      if (!this.alarmApi || this.reconnectAlarmArmed) return
      this.reconnectAlarmArmed = true
      try {
        this.alarmApi.create(RECONNECT_ALARM_NAME, { periodInMinutes: 1 })
      } catch (_) {}
    }

    handleMessage(rawMessage) {
      let message
      try {
        message = JSON.parse(rawMessage)
      } catch (_) {
        return
      }
      if (message.version !== PROTOCOL_VERSION) return
      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id)
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.error) {
          pending.reject(new BridgeError(message.error.code || "native_error", message.error.message, message.error.details))
        } else {
          pending.resolve(message.result || {})
        }
        return
      }
      if (message.event) {
        for (const listener of this.listeners) listener(message)
      }
    }

    rejectPending(error) {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(error)
      }
      this.pending.clear()
    }

    // Ten seconds is the right budget for what Tab Space answers locally — a
    // database read, a settings write. It is the wrong one for the ai.* methods:
    // those go out to the Tab Space worker and then to a model, and a large
    // split is allowed up to 60 s there (AIClient.swift) before it gives up and
    // reports WHY. Timing out first threw that answer away and left the
    // dashboard waiting on a reply that would never come — a user with a
    // 449-tab group saw a spinner that never stopped, for a request the worker
    // had in fact refused in two milliseconds. The AI budget is deliberately
    // longer than the app's own, so the typed error always wins the race.
    timeoutFor(method) {
      const name = String(method)
      if (name.indexOf("ai.") === 0) return this.aiRequestTimeout
      // An approval request waits on a person reading a prompt on their Mac.
      // Deliberately longer than the app's own prompt timeout, for the same
      // reason the AI budget is: the app's typed answer — approved, declined,
      // or not visible — has to win the race against this timer.
      if (name.indexOf("pairing.") === 0) return this.pairingRequestTimeout
      return this.requestTimeout
    }

    requestOnOpenSocket(method, params) {
      if (!this.socket || this.socket.readyState !== 1) {
        return Promise.reject(new BridgeError("not_connected", "Tab Space is not connected."))
      }
      const id = randomId("request")
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new BridgeError("request_timeout", `Tab Space did not answer ${method}.`))
        }, this.timeoutFor(method))
        this.pending.set(id, { resolve, reject, timer })
        this.socket.send(JSON.stringify({ version: PROTOCOL_VERSION, id, method, params: params || {} }))
      })
    }

    async request(method, params) {
      await this.connect()
      return this.requestOnOpenSocket(method, params)
    }

    async pair(pairingCode) {
      if (!/^\d{6}$/.test(String(pairingCode || ""))) {
        throw new BridgeError("invalid_pairing_code", "Enter the six-digit code shown by the Tab Space app.")
      }
      // The stored token is deliberately left alone. It is already left out of
      // a code handshake, and discarding it up front meant a code typed at the
      // wrong moment — a helper not running yet, a rate limit — destroyed a
      // credential that still worked.
      this.abortApproval()
      this.close()
      const handshake = await this.connect({ pairingCode: String(pairingCode), trigger: "user" })
      return {
        paired: true,
        protocolVersion: handshake.protocolVersion,
        capabilities: handshake.capabilities || []
      }
    }

    close() {
      const socket = this.socket
      this.socket = null
      this.handshake = null
      if (socket) {
        socket.onclose = null
        try { socket.close() } catch (_) {}
      }
      this.rejectPending(new BridgeError("connection_closed", "The Tab Space connection closed."))
    }
  }

  function createController(options) {
    const browserApi = options.browserApi
    const client = options.client
    const browserCommand = options.browserCommand || (() => Promise.reject(
      new BridgeError("unsupported_command", "This dashboard browser command is unavailable.")))
    const delay = options.delay || (milliseconds =>
      new Promise(resolve => root.setTimeout(resolve, milliseconds)))
    const tellDashboards = options.notifyDashboards || createDashboardChangeNotifier(browserApi)
    // Pages are saved by the time either of these runs, and what follows — for
    // Save & Close, closing them — must not depend on the dashboard: offline its
    // tab never finishes loading.
    const notifyDashboards = revision =>
      answerWithin(tellDashboards(revision), options.dashboardRefreshWaitMs || DASHBOARD_REFRESH_WAIT_MS, "dashboard_timeout")
    const openDashboardAfterSave = () =>
      answerWithin(openDashboard(), options.dashboardOpenWaitMs || DASHBOARD_OPEN_WAIT_MS, "dashboard_timeout")
    const activations = options.activations || null
    const archive = options.archive || null
    const timesDashboardOpens = options.timesDashboardOpens === true

    // The app times a dashboard this extension opens in a new tab, from here
    // to the new page's first request for its data, so an open that never
    // arrives is counted. A reused dashboard sends no such request and is not
    // timed. The wait is short and capped: the tab opens either way, and an app
    // too old to know the command simply refuses it.
    async function startDashboardOpenTiming() {
      if (!timesDashboardOpens || !client || typeof client.request !== "function") return
      const started = Promise.resolve()
        .then(() => client.request("diagnostics.dashboardOpen", { navigationMode: "new_tab" }))
        .catch(() => {})
      await Promise.race([started, delay(DASHBOARD_TIMING_WAIT_MS)])
    }

    function removeOwnTabs(ids) {
      if (archive) archive.suppress(ids)
      return browserApi.removeTabs(ids)
    }

    async function listPopupTabs() {
      const [tabs, activeTabs] = await Promise.all([
        browserApi.queryTabs({ currentWindow: true }),
        browserApi.queryTabs({ active: true, currentWindow: true })
      ])
      const activeId = activeTabs && activeTabs[0] && activeTabs[0].id
      if (activeTabs && activeTabs[0] && activeTabs[0].url === "") {
        throw new BridgeError(
          "website_access_required",
          "Allow Tab Space access to this website in Safari, then try again."
        )
      }
      return normalizeTabs(tabs).map(tab => ({ ...tab, isCurrent: tab.id === activeId }))
    }

    // Unlike saving, switching has no reason to hide a tab: the dashboard and
    // browser pages such as chrome://settings are places people go back to.
    async function listSwitcherTabs() {
      const [tabs, times] = await Promise.all([
        browserApi.queryTabs({}),
        activations ? activations.snapshot().catch(() => null) : null
      ])
      return (tabs || []).filter(tab =>
        tab && Number.isInteger(tab.id) && typeof tab.url === "string" && tab.url.length > 0
      ).map(tab => {
        const summary = tabSummary(tab)
        const lastAccessed = lastAccessedFor(tab, times)
        return lastAccessed === null ? summary : { ...summary, lastAccessed }
      })
    }

    async function activateSwitcherTab(tabId, windowId) {
      if (!Number.isInteger(tabId)) {
        throw new BridgeError("invalid_tab", "The requested browser tab is invalid.")
      }
      if (Number.isInteger(windowId)) {
        // Firefox only switches the focused tab within a window; bringing the
        // target window forward first makes cross-window activation work there.
        // Restoring minimized windows requires the explicit normal state.
        await browserApi.updateWindow(windowId, { state: "normal", focused: true })
      }
      await browserApi.updateTab(tabId, { active: true })
      return { activated: true }
    }

    // `saved` is true when the app closes tabs the store has just confirmed
    // saving; only those stay out of auto-save. ⌘W and ⌘⌫ close without
    // saving, so those pages are kept as any tab the user closes is.
    async function closeSwitcherTabs(tabIds, saved = false) {
      const ids = Array.isArray(tabIds)
        ? Array.from(new Set(tabIds.filter(Number.isInteger)))
        : []
      if (ids.length === 0) return { closed: 0 }
      const left = await closeTabs(ids, saved ? removeOwnTabs : target => browserApi.removeTabs(target))
      return { closed: ids.length - left.length }
    }

    // Closes tabs and returns the ids of those still open afterwards.
    async function closeTabs(ids, remove) {
      try {
        await remove(ids)
      } catch (error) {
        // A single id the user closed in the meantime rejects the whole batch,
        // so retry one at a time before giving up on the rest. Pass the scalar
        // form here: Safari accepts a tab id but rejects a one-element array,
        // while Chromium and Firefox accept both forms.
        for (const id of ids) {
          try {
            await remove(id)
          } catch (singleError) {
            // Counted below, not here.
          }
        }
      }

      // Safari resolves tabs.remove before tabs.query stops returning the
      // removed tab. Poll that eventually-consistent snapshot briefly so the
      // app does not report a successful close as a failure. Chromium and
      // Firefox normally finish on the first query and pay no delay.
      let left = ids
      for (const wait of [0, 25, 50, 100, 200, 400]) {
        if (wait > 0) await delay(wait)
        const remaining = new Set((await browserApi.queryTabs({})).map(tab => tab.id))
        left = ids.filter(id => remaining.has(id))
        if (left.length === 0) break
      }
      return left
    }

    async function settingEnabled(name) {
      const result = await client.request("settings.get", { name })
      return result && result.value === "true"
    }

    function sessionForTabs(tabs) {
      return {
        timestamp: Math.floor(Date.now() / 1000),
        title: "",
        sites: tabs.map(tab => ({ title: tab.title, url: tab.url })),
        tags: []
      }
    }

    async function appendTabs(tabs, options = {}) {
      const ignorePinned = await settingEnabled("ignore-pinned-tabs")
      let normalizedTabs = normalizeTabs(tabs, { ignorePinned })
      let sessions

      if (options.allWindowsIfEnabled && await settingEnabled("save-all-windows")) {
        normalizedTabs = normalizeTabs(await browserApi.queryTabs({}), { ignorePinned })
        const tabsByWindow = new Map()
        for (const tab of normalizedTabs) {
          if (!tabsByWindow.has(tab.windowId)) tabsByWindow.set(tab.windowId, [])
          tabsByWindow.get(tab.windowId).push(tab)
        }
        sessions = Array.from(tabsByWindow.values(), sessionForTabs)
      } else {
        sessions = normalizedTabs.length > 0 ? [sessionForTabs(normalizedTabs)] : []
      }

      if (normalizedTabs.length === 0) {
        throw new BridgeError("no_web_tabs", "There are no web tabs to save.")
      }
      const destinationSessionUuid = typeof options.destinationSessionUuid === "string"
        ? options.destinationSessionUuid
        : ""
      const result = destinationSessionUuid
        ? await client.request("sessions.appendTo", {
            uuid: destinationSessionUuid,
            sites: normalizedTabs.map(tab => ({ title: tab.title, url: tab.url }))
          })
        : await client.request("sessions.append", { sessions })
      // Awaited, not fire-and-forget: on Safari the work has to finish inside
      // the action's promise or the suspended context drops it.
      await notifyDashboards(result && result.revision).catch(() => {})
      return {
        savedCount: normalizedTabs.length,
        tabIds: normalizedTabs.map(tab => tab.id),
        appendedToExisting: destinationSessionUuid.length > 0,
        result
      }
    }

    // Addresses that are not open in a tab — a link from the page context
    // menu — saved as a new session or added to an existing one.
    async function saveSites(sites, options = {}) {
      const normalized = (sites || [])
        .filter(site => site && isSavableUrl(site.url))
        .map(site => ({ title: site.title || site.url, url: site.url }))
      if (normalized.length === 0) {
        throw new BridgeError("no_web_tabs", "There are no web pages to save.")
      }
      const destinationSessionUuid = typeof options.destinationSessionUuid === "string"
        ? options.destinationSessionUuid
        : ""
      const result = destinationSessionUuid
        ? await client.request("sessions.appendTo", { uuid: destinationSessionUuid, sites: normalized })
        : await client.request("sessions.append", {
            sessions: [{ timestamp: Math.floor(Date.now() / 1000), title: "", sites: normalized, tags: [] }]
          })
      await notifyDashboards(result && result.revision).catch(() => {})
      const postSaveErrors = []
      let openedDashboard = false
      if (options.openDashboardAfterSave) {
        try {
          await openDashboardAfterSave()
          openedDashboard = true
        } catch (error) {
          postSaveErrors.push({ action: "openDashboard", error: serializeError(error) })
        }
      }
      return {
        savedCount: normalized.length,
        appendedToExisting: destinationSessionUuid.length > 0,
        result,
        openedDashboard,
        postSaveErrors
      }
    }

    async function saveTabIds(tabIds, options = {}) {
      const wanted = new Set((tabIds || []).filter(Number.isInteger))
      const tabs = await browserApi.queryTabs({ currentWindow: true })
      const activeTabId = options.preserveActiveTab
        ? (tabs.find(tab => tab.active) || {}).id
        : null
      const result = await appendTabs(tabs.filter(tab => wanted.has(tab.id)), options)
      const postSaveErrors = []
      let closedTabs = false
      let openedDashboard = false

      // Preserving the active tab only keeps the window alive while its other
      // tabs close. So the dashboard opens first; once it is in this window it
      // carries the window, and the active tab — saved like the rest — closes
      // too. It is kept only when the dashboard did not land here.
      let dashboardWindowId
      const dashboardFirst = Number.isInteger(activeTabId) && options.openDashboardAfterSave
      if (dashboardFirst) {
        try {
          const opened = await openDashboardAfterSave()
          openedDashboard = true
          dashboardWindowId = opened && opened.windowId
        } catch (error) {
          postSaveErrors.push({ action: "openDashboard", error: serializeError(error) })
        }
      }
      if (options.closeTabsAfterSave && result.tabIds.length > 0) {
        try {
          const activeWindowId = (tabs.find(tab => tab.id === activeTabId) || {}).windowId
          const keepActive = Number.isInteger(activeTabId) &&
            !(Number.isInteger(dashboardWindowId) && dashboardWindowId === activeWindowId)
          const idsToClose = keepActive
            ? result.tabIds.filter(id => id !== activeTabId)
            : result.tabIds
          if (idsToClose.length > 0) await removeOwnTabs(idsToClose)
          closedTabs = true
        } catch (error) {
          postSaveErrors.push({ action: "closeTabs", error: serializeError(error) })
        }
      }
      if (options.openDashboardAfterSave && !dashboardFirst) {
        try {
          await openDashboardAfterSave()
          openedDashboard = true
        } catch (error) {
          postSaveErrors.push({ action: "openDashboard", error: serializeError(error) })
        }
      }

      return { ...result, closedTabs, openedDashboard, postSaveErrors }
    }

    async function saveCurrentTab() {
      const tabs = await browserApi.queryTabs({ active: true, currentWindow: true })
      return appendTabs(tabs)
    }

    async function listPopupSessions() {
      const result = await client.request("sessions.list", {})
      return popupSessionOptions(result && result.sessions)
    }

    async function restoreSessions(sessions) {
      const sites = (sessions || []).flatMap(session => Array.isArray(session.sites) ? session.sites : [])
      let first = true
      let restoredCount = 0
      for (const site of sites) {
        if (!isSavableUrl(site.url)) continue
        await browserApi.createTab({ url: site.url, active: first })
        first = false
        restoredCount += 1
      }
      return { restoredCount }
    }

    // One browser window for each list of pages, in order, so the last one
    // ends up in front.
    async function restoreWindows(windows) {
      let restoredCount = 0
      for (const sites of windows || []) {
        const urls = (Array.isArray(sites) ? sites : [])
          .map(site => site && site.url)
          .filter(url => isSavableUrl(url))
        if (urls.length === 0) continue
        await openWindowWithUrls(browserApi, urls)
        restoredCount += urls.length
      }
      return { restoredCount }
    }

    // The tab showing `url`, preferably in window `windowId`, is brought
    // forward; with none, the page opens in a new tab as a link would.
    async function focusPage(params) {
      const url = params && params.url
      const tabs = url ? ((await browserApi.queryTabs({})) || []).filter(tab =>
        tab && Number.isInteger(tab.id) && tab.url === url) : []
      const tab = tabs.find(item => item.windowId === params.windowId) || tabs[0]
      if (tab) return activateSwitcherTab(tab.id, tab.windowId)
      if (!isSavableUrl(url)) throw new BridgeError("invalid_url", "The requested page is invalid.")
      await browserApi.createTab({ url, active: true })
      return { activated: false }
    }

    // Where the dashboard ended up, when the browser says: Save & Close uses it
    // to decide whether the saving window still needs a tab of its own.
    function withWindow(result, windowId) {
      return Number.isInteger(windowId) ? { ...result, windowId } : result
    }

    // `view: "auto-saved"` lands on the Auto-saved view: a new dashboard
    // loads with the hash, an open one gets it set, which does not reload it.
    async function openDashboard(options = {}) {
      const hash = options.view === "auto-saved" ? "#/auto-saved" : ""
      // Filtering by URL here avoids browser-specific match-pattern handling
      // for the localhost development origin, especially Firefox's rejection
      // of explicit ports in match patterns.
      const matches = (await browserApi.queryTabs({})).filter(tab => isDashboardUrl(tab.url))
      if (!matches || matches.length === 0) {
        await startDashboardOpenTiming()
        const created = await browserApi.createTab({ url: browserApi.dashboardUrl() + hash, active: true })
        return withWindow({ reused: false }, created && created.windowId)
      }
      // Prefer the dashboard in the window the user is looking at. After a
      // Save & Close that window is nearly empty, and a dashboard activated in
      // some other window would leave them staring at the wrong one — so a
      // dashboard elsewhere is only reused together with its window.
      const [current] = await browserApi.queryTabs({ active: true, currentWindow: true })
      const currentWindowId = current ? current.windowId : undefined
      const match = matches.find(tab => tab.windowId === currentWindowId) || matches[0]
      const update = { active: true }
      if (hash) {
        const url = new URL(match.url)
        url.hash = hash
        update.url = url.href
      }
      await browserApi.updateTab(match.id, update)
      if (Number.isInteger(match.windowId) && match.windowId !== currentWindowId
          && typeof browserApi.updateWindow === "function") {
        await browserApi.updateWindow(match.windowId, { state: "normal", focused: true })
      }
      return withWindow({ reused: true }, match.windowId)
    }

    async function handleDashboard(message) {
      const operation = dashboardCommandToOperation(message)
      let result
      // What is waiting to be written goes first: a list shows it, and a
      // cleared archive must not get it back later. Clearing also writes the
      // period now, so a page closed in the last seconds is cleared with it
      // instead of returning in the period that follows.
      if (archive && operation.method === "archive.list") await archive.retryOutbox()
      if (archive && operation.method === "archive.delete" && operation.params.all) await archive.writeNow()
      // A deleted window of the period this browser is recording leaves it
      // here first, so no later write brings it back.
      if (operation.method === "archive.deleteWindow" && archive) {
        await archive.dropWindow(operation.params.id, operation.params.windowId)
      }
      if (operation.kind === "native") {
        try {
          result = await client.request(operation.method, operation.params)
          if (operation.method === "settings.set" && BUILD_TARGET === "safari" && root.TabSpaceSafariMenu) {
            await browserApi.removeStorage([root.TabSpaceSafariMenu.SETTINGS_CACHED_AT_KEY]).catch(() => {})
          }
          if (operation.method === "settings.set" && archive && operation.params.name === ARCHIVE_ENABLED_SETTING) {
            await archive.setEnabled(operation.params.value !== "false")
          }
        } catch (error) {
          // A refused split is the answer the preview dialog is waiting for,
          // not a transport failure — and the Safari direct bridge has no
          // request-error channel at all, so it has to travel as a message.
          // Duck-typed: the Safari native fallback rethrows a plain Error that
          // carries only the code.
          if (operation.method === "sessions.saveSplit" && error && typeof error.code === "string") {
            return { messages: [splitSavedMessage(operation, error)], result: null }
          }
          if (operation.method === "archive.keep" && error && typeof error.code === "string") {
            return { messages: [archiveKeptMessage(operation, error)], result: null }
          }
          throw error
        }
      } else if (operation.kind === "local") {
        result = operation.result
      } else if (operation.kind === "browser-command") {
        result = await browserCommand(operation.method, operation.params)
      } else if (operation.kind === "archive-close") {
        result = await closeArchiveWindows(operation.params)
      } else if (operation.method === "dashboard.open") {
        result = await openDashboard()
      } else if (operation.method === "windows.restore") {
        result = await restoreWindows(operation.params.windows)
      } else if (operation.method === "tabs.focusPage") {
        result = await focusPage(operation.params)
      } else {
        result = await restoreSessions(operation.params.sessions)
      }
      const messages = dashboardMessagesFor(operation, result)
      // What this browser can close is known only here, so it rides along
      // with every list the library gets through it.
      if (archive && messages.some(item => item.cmd === "ReturnArchive")) {
        const live = await archive.live()
        const needsSiteAccess = !(await archive.readsTabs())
        for (const item of messages) {
          if (item.cmd !== "ReturnArchive") continue
          if (live) item.archive = { ...item.archive, live }
          if (needsSiteAccess) item.archive = { ...item.archive, needsSiteAccess }
        }
      }
      return { messages, result }
    }

    // Closes windows of the period this browser is recording, then answers
    // with the archive as the app now has it. The tabs go without being
    // suppressed: their pages are what the period keeps.
    async function closeArchiveWindows(params) {
      if (!archive) throw new BridgeError("archive_unavailable", "This browser does not auto-save.")
      const tabIds = await archive.closeWindows(params.id, params.windowIds)
      if (tabIds.length > 0) {
        const left = await closeTabs(tabIds, target => browserApi.removeTabs(target))
        if (left.length > 0) await archive.reopenTabs(params.id, left)
      }
      await archive.writeNow()
      return client.request("archive.list", params.query ? { query: params.query } : {})
    }

    return {
      listPopupTabs,
      listSwitcherTabs,
      listPopupSessions,
      saveTabIds,
      saveSites,
      saveCurrentTab,
      restoreSessions,
      restoreWindows,
      openDashboard,
      handleDashboard,
      activateSwitcherTab,
      closeSwitcherTabs,
      closeTabs(tabIds) { return removeOwnTabs(tabIds) },
      pair(code) { return client.pair(code) },
      connect(options) {
        return client.connect(options).then(handshake => ({
          connected: true,
          protocolVersion: handshake.protocolVersion,
          capabilities: dashboardCapabilities(handshake.capabilities)
        }))
      }
    }
  }

  function handleSwitcherEvent(event, controller, client) {
    if (!event || typeof event.requestID !== "string" || event.requestID.length === 0) {
      return null
    }
    if (event.event === "switcher.tabs.request") {
      return controller.listSwitcherTabs().then(tabs => client.request("switcher.tabs.publish", {
        requestID: event.requestID,
        tabs
      }))
    }
    if (event.event === "switcher.tab.activate") {
      return controller.activateSwitcherTab(event.tabID, event.windowID).then(
        () => client.request("switcher.tab.activated", {
          requestID: event.requestID,
          activated: true
        }),
        () => client.request("switcher.tab.activated", {
          requestID: event.requestID,
          activated: false
        })
      )
    }
    if (event.event === "switcher.tabs.close") {
      // Always answer, even on failure. The app waits on this reply to decide
      // whether to tell the user their tabs are saved but still open; staying
      // silent would leave it waiting for the 3 s timeout to say the same thing.
      return controller.closeSwitcherTabs(event.tabIDs, event.saved === true).then(
        result => client.request("switcher.tabs.closed", {
          requestID: event.requestID,
          closed: result.closed
        }),
        error => client.request("switcher.tabs.closed", {
          requestID: event.requestID,
          closed: 0,
          error: serializeError(error)
        })
      )
    }
    return null
  }

  function serializeError(error) {
    return {
      code: error && error.code ? error.code : "unexpected_error",
      message: error && error.message ? error.message : "Unexpected Tab Space error."
    }
  }

  function install() {
    const extensionApi = root.browser || root.chrome
    if (!extensionApi || !root.WebSocket) return
    const preferPromises = Boolean(root.browser)
    const api = createBrowserApi(extensionApi, preferPromises)
    const manifest = api.manifest()
    const client = new LocalBridgeClient({
      WebSocket: root.WebSocket,
      alarmApi: extensionApi.alarms,
      storage: {
        get: keys => api.getStorage(keys),
        set: values => api.setStorage(values),
        remove: keys => api.removeStorage(keys)
      },
      client: {
        browser: BUILD_TARGET === "safari"
          ? "safari"
          : browserFamily(root.navigator && root.navigator.userAgent),
        extensionVersion: manifest.version,
        protocolVersion: PROTOCOL_VERSION,
        capabilities: [SWITCHER_CAPABILITY, SWITCHER_CLOSE_CAPABILITY]
      },
      onConnected: handshake => announceBridgeConnected(handshake),
      onAwaitingApproval: details => announceAwaitingApproval(details),
      pairingCodeProvider: BUILD_TARGET === "safari"
        ? async () => safariBridgeCredential(root.TabSpaceSafariNative, (await client.identity()).clientId)
        : null
    })
    const commandClient = BUILD_TARGET === "safari" && root.TabSpaceSafariMenu
      ? root.TabSpaceSafariMenu.commandClient(client)
      : client
    const notifyDashboards = createDashboardChangeNotifier(api)
    const sessionStorage = extensionApi.storage && extensionApi.storage.session
    const activations = createActivationTracker({
      storage: sessionStorage
        ? {
            get: key => preferPromises
              ? sessionStorage.get(key)
              : new Promise(resolve => sessionStorage.get(key, resolve)),
            set: values => preferPromises
              ? sessionStorage.set(values)
              : new Promise(resolve => sessionStorage.set(values, resolve))
          }
        : null
    })
    // Archiving is Safari-only for now; companion browsers collect tabs only
    // with Pro and get it in a later release.
    const archive = BUILD_TARGET === "safari" && extensionApi.tabs && extensionApi.tabs.onRemoved
      ? createArchiveTracker({
          storage: { get: keys => api.getStorage(keys), set: values => api.setStorage(values) },
          queryTabs: query => api.queryTabs(query),
          canReadTabs: () => api.hasEverySiteAccess(),
          send: payload => commandClient.request("archive.capture", payload),
          // The app always answers with its effective value, "false" until
          // the user has been asked; no answer leaves auto-save off until the
          // next check.
          checkEnabled: async () => {
            const result = await commandClient.request("settings.get", { name: ARCHIVE_ENABLED_SETTING })
            return Boolean(result) && result.value !== "false"
          },
          // A library left open on the archive shows the new entry.
          onCaptured: () => { sendDashboardEvent(api, { event: "archive.changed" }).catch(() => {}) }
        })
      : null
    let controller
    controller = createController({
      browserApi: api,
      client: commandClient,
      notifyDashboards,
      activations,
      archive,
      // Only Safari's opens complete in the app; a companion browser's
      // dashboard is not counted as one.
      timesDashboardOpens: BUILD_TARGET === "safari",
      browserCommand: (command, data) => {
        if (BUILD_TARGET !== "safari" || !root.TabSpaceSafariMenu) {
          return Promise.reject(new BridgeError("unsupported_command", `Unsupported browser command: ${command}`))
        }
        return root.TabSpaceSafariMenu.performCommand(command, data || {}, {
          api: extensionApi,
          controller,
          client: commandClient
        })
      }
    })
    const dashboardPorts = new Set()

    // Dashboards are found at the moment of the announcement rather than
    // through the port each one opened at load. That port does not survive the
    // background going idle, and an unpaired browser has no socket traffic to
    // keep it awake — so by the time someone approves the browser, the port to
    // the dashboard they are looking at is usually already gone.
    async function postToDashboards(payload) {
      const dashboards = await queryDashboardTabs(api)
      await Promise.all(dashboards.map(tab =>
        api.sendTabMessage(tab.id, payload).catch(() => {})))
    }

    // Extension pages — the popup — are told through runtime messages, because
    // the popup can be closed and reopened while the app is still waiting for
    // the person to answer the prompt.
    function postToExtensionPages(payload) {
      try {
        if (preferPromises) {
          const sent = extensionApi.runtime.sendMessage(payload)
          if (sent && typeof sent.catch === "function") sent.catch(() => {})
          return
        }
        extensionApi.runtime.sendMessage(payload, () => {
          // Read so a closed popup does not log an unchecked lastError.
          void (extensionApi.runtime && extensionApi.runtime.lastError)
        })
      } catch (_) {}
    }

    function announceBridgeConnected(handshake) {
      const result = {
        connected: true,
        protocolVersion: handshake && handshake.protocolVersion,
        capabilities: dashboardCapabilities(handshake && handshake.capabilities)
      }
      postToDashboards({ type: "dashboard.bridgeConnected", result }).catch(() => {})
      postToExtensionPages({ type: "bridge-connected", result })
    }

    function announceAwaitingApproval(details) {
      postToExtensionPages({ type: "pairing-awaiting", ...(details || {}) })
    }

    client.addEventListener(event => {
      if (event.event === "bridge.keepalive") {
        // Chrome and Edge treat WebSocket traffic as service worker activity,
        // so their keepalive needs no help. Firefox does not: it terminates an
        // idle event page after ~30s and only counts WebExtension API events,
        // which would drop this browser off the switcher a few seconds after
        // every wake-up. Turning the keepalive into a storage write that the
        // listener below observes is the event Firefox does count.
        Promise.resolve(api.touchSessionStorage(Date.now())).catch(() => {})
        return
      }
      const switcherAction = handleSwitcherEvent(event, controller, client)
      if (switcherAction) {
        switcherAction.catch(() => {})
        return
      }
      // Query at event time so every open dashboard receives the invalidation,
      // including pages whose long-lived port was discarded while Safari's
      // background context slept.
      if (event.event === "sessions.changed") {
        notifyDashboards(event.revision).catch(() => {})
        // The page context menu lists sessions to add to; keep it current.
        if (BUILD_TARGET === "safari" && root.TabSpaceSafariMenu) {
          root.TabSpaceSafariMenu.scheduleContextMenuRefresh({ api: extensionApi, controller, client })
        }
        return
      }
      sendDashboardEvent(api, event).catch(() => {})
    })

    function wakeBridge() {
      // An unpaired browser has nothing to say: knocking anyway woke every
      // helper on the machine once a minute, and each refusal was recorded as a
      // failed setup on the Mac side.
      client.hasCredential()
        .then(paired => { if (paired) return client.connect({ trigger: "background" }) })
        .catch(() => {})
    }

    // Wake-ups. A suspended background context is revived only by an event it
    // registered a listener for, and the extension's other listeners all need
    // the user to act: closing a browser's last window suspends the context,
    // and opening a new one woke nothing, so that browser stayed off the
    // switcher until its toolbar button was clicked. Reproduced on Edge.
    //
    // onFocusChanged is included because it also fires when the browser loses
    // focus, which is the moment right before the global hot key is pressed.
    if (extensionApi.alarms && extensionApi.alarms.onAlarm) {
      extensionApi.alarms.onAlarm.addListener(alarm => {
        if (alarm.name !== RECONNECT_ALARM_NAME) return
        wakeBridge()
      })
    }
    if (extensionApi.runtime.onStartup) extensionApi.runtime.onStartup.addListener(wakeBridge)
    if (extensionApi.runtime.onInstalled) extensionApi.runtime.onInstalled.addListener(wakeBridge)
    if (extensionApi.windows) {
      if (extensionApi.windows.onCreated) extensionApi.windows.onCreated.addListener(wakeBridge)
      if (extensionApi.windows.onFocusChanged) {
        extensionApi.windows.onFocusChanged.addListener(windowId => {
          wakeBridge()
          // Bringing another window forward shows its active tab without
          // activating it, so tab.lastAccessed does not move. Negative ids
          // mean the browser itself lost focus.
          if (!Number.isInteger(windowId) || windowId < 0) return
          const focusedAt = Date.now()
          // Safari counts reading the focused tab as a request for its site:
          // without every-site access (the state right after Safari 18
          // migrates the legacy extension) each focus raised "would like to
          // access <site>" over the page, unasked. Ordering then falls back
          // to tab activations alone.
          const allowed = BUILD_TARGET === "safari" ? api.hasEverySiteAccess() : Promise.resolve(true)
          allowed
            .then(ok => ok ? api.queryTabs({ active: true, windowId }) : null)
            .then(tabs => { if (tabs && tabs[0]) return activations.record(tabs[0].id, focusedAt) })
            .catch(() => {})
        })
      }
    }
    if (extensionApi.tabs && extensionApi.tabs.onActivated) {
      extensionApi.tabs.onActivated.addListener(info => {
        activations.record(info && info.tabId)
      })
    }
    if (archive) {
      extensionApi.tabs.onRemoved.addListener((tabId, removeInfo) => {
        archive.tabRemoved(tabId, removeInfo)
      })
      // A new tab counts as activity once the refresh finds it.
      if (extensionApi.tabs.onCreated) extensionApi.tabs.onCreated.addListener(() => archive.tabChanged())
      // A tab dragged to another window or reordered keeps its id, so the
      // cache must hear about it, or its page would stay filed under the old
      // window.
      for (const event of ["onAttached", "onDetached", "onMoved"]) {
        if (extensionApi.tabs[event]) extensionApi.tabs[event].addListener(() => archive.tabChanged())
      }
      if (extensionApi.tabs.onUpdated) {
        extensionApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
          if (!changeInfo) return
          // A page loading in a background tab is not the user at work.
          if (changeInfo.url && tab && tab.active) archive.activity()
          if (changeInfo.url || changeInfo.title || changeInfo.pinned !== undefined
              || changeInfo.status === "complete") archive.tabChanged()
        })
      }
      if (extensionApi.tabs.onActivated) extensionApi.tabs.onActivated.addListener(() => archive.activity())
      if (extensionApi.windows && extensionApi.windows.onFocusChanged) {
        extensionApi.windows.onFocusChanged.addListener(windowId => {
          if (Number.isInteger(windowId) && windowId >= 0) archive.activity()
        })
      }
      if (extensionApi.windows && extensionApi.windows.onRemoved) {
        extensionApi.windows.onRemoved.addListener(windowId => archive.windowRemoved(windowId))
      }
      // Session storage lives as long as the browser does, so a missing mark
      // means the browser was started since the tabs were last remembered.
      const browserSession = extensionApi.storage && extensionApi.storage.session
      if (browserSession) {
        const getMark = preferPromises
          ? browserSession.get(ARCHIVE_ALIVE_KEY)
          : new Promise(resolve => browserSession.get(ARCHIVE_ALIVE_KEY, resolve))
        Promise.resolve(getMark).then(values => {
          const fresh = !(values && values[ARCHIVE_ALIVE_KEY])
          if (fresh) {
            const marked = browserSession.set({ [ARCHIVE_ALIVE_KEY]: Date.now() })
            if (marked && typeof marked.catch === "function") marked.catch(() => {})
          }
          return archive.start(fresh)
        }).catch(() => archive.start(false))
      } else {
        archive.start(false)
        if (extensionApi.runtime.onStartup) extensionApi.runtime.onStartup.addListener(() => archive.start(true))
      }
    }
    // Registered so the keepalive write above dispatches an event at all; the
    // dispatch is the whole point, so the listener itself has nothing to do.
    if (extensionApi.storage && extensionApi.storage.onChanged) {
      extensionApi.storage.onChanged.addListener(() => {})
    }

    extensionApi.runtime.onConnect.addListener(port => {
      if (port.name !== "tabspace-dashboard") return
      dashboardPorts.add(port)
      port.onDisconnect.addListener(() => dashboardPorts.delete(port))
    })

    extensionApi.runtime.onMessage.addListener((message, sender) => {
      const type = message && message.type
      const dashboardRequest = type && type.startsWith("dashboard.")
      if (dashboardRequest && !(sender && isDashboardUrl(sender.url))) {
        return Promise.resolve({ ok: false, error: { code: "invalid_sender", message: "Dashboard origin rejected." } })
      }

      const action = (() => {
        switch (type) {
          // Loading the dashboard is not a request to pair: a restored session
          // reopens dashboard tabs with nobody at the keyboard, and a refused
          // browser would be asked again on every reload. The popup is where a
          // person asks to connect.
          case "dashboard.connect": return controller.connect({ trigger: "user" })
          case "dashboard.request": return controller.handleDashboard(message.message)
          case "popup.connect": return controller.connect({ trigger: "user", requestApproval: true })
          case "popup.subscriptionStatus": return client.request("subscription.status", {})
          case "popup.openPaywall": return client.request("subscription.purchase", typeof message.productId === "string" ? { productId: message.productId } : {})
          case "popup.listTabs": return controller.listPopupTabs()
          case "popup.listSessions": return controller.listPopupSessions()
          case "popup.saveTabs": return controller.saveTabIds(message.tabIds, {
            allWindowsIfEnabled: message.allWindowsIfEnabled === true,
            openDashboardAfterSave: message.openDashboardAfterSave === true,
            closeTabsAfterSave: message.closeTabsAfterSave === true,
            destinationSessionUuid: typeof message.destinationSessionUuid === "string"
              ? message.destinationSessionUuid
              : ""
          })
          case "popup.closeTabs": return controller.closeTabs(message.tabIds).then(() => ({ closed: true }))
          case "popup.openDashboard": return controller.openDashboard()
          case "safari.settings":
            if (BUILD_TARGET !== "safari" || !root.TabSpaceSafariMenu) {
              return Promise.reject(new BridgeError("unsupported_message", "Safari settings are unavailable."))
            }
            return root.TabSpaceSafariMenu.cachedSettings({ api: extensionApi, controller, client })
          case "safari.menuTelemetry":
            if (BUILD_TARGET !== "safari" || !root.TabSpaceSafariMenu) {
              return Promise.reject(new BridgeError("unsupported_message", "Safari menu telemetry is unavailable."))
            }
            return root.TabSpaceSafariMenu.recordMenu(commandClient, "fallback")
          case "safari.command":
            if (BUILD_TARGET !== "safari" || !root.TabSpaceSafariMenu) {
              return Promise.reject(new BridgeError("unsupported_message", "Safari commands are unavailable."))
            }
            return root.TabSpaceSafariMenu.performCommand(message.command, message.data || {}, {
              api: extensionApi,
              controller,
              client
            })
          case "safari.redirect":
            if (BUILD_TARGET !== "safari" || !(sender && sender.tab && Number.isInteger(sender.tab.id))) {
              return Promise.reject(new BridgeError("invalid_sender", "Safari redirect sender rejected."))
            }
            return api.updateTab(sender.tab.id, { url: api.dashboardUrl() })
          // The dashboards are told by the client's own connected callback, so
          // this no longer has to announce the handshake itself.
          case "popup.pair": return controller.pair(message.code)
          default: return Promise.reject(new BridgeError("unsupported_message", `Unsupported extension message: ${type}`))
        }
      })()
      return Promise.resolve(action)
        .then(result => ({ ok: true, result }))
        .catch(error => ({ ok: false, error: serializeError(error) }))
    })

    if (extensionApi.commands && extensionApi.commands.onCommand) {
      extensionApi.commands.onCommand.addListener(command => {
        if (command === "open-tab-space") controller.openDashboard().catch(() => {})
        if (command === "save-current-tab") {
          controller.saveCurrentTab().then(() => controller.openDashboard()).catch(() => {})
        }
      })
    }

    if (BUILD_TARGET === "safari" && root.TabSpaceSafariMenu) {
      root.TabSpaceSafariMenu.install({ api: extensionApi, controller, client })
    }

    if (BUILD_TARGET === "safari") {
      const reportSiteAccess = () => { reportSafariSiteAccess(api, commandClient).catch(() => {}) }
      reportSiteAccess()
      const permissions = extensionApi.permissions
      if (permissions && permissions.onAdded) permissions.onAdded.addListener(reportSiteAccess)
      if (permissions && permissions.onRemoved) permissions.onRemoved.addListener(reportSiteAccess)
    }

    client.ensureReconnectAlarm()
    // A paired extension must be ready before its popup or dashboard is opened,
    // otherwise the global switcher cannot discover this browser. Every wake-up
    // re-runs this file, so this is also the reconnect for all of them.
    wakeBridge()
  }

  return {
    BridgeError,
    LocalBridgeClient,
    PROTOCOL_VERSION,
    SWITCHER_CAPABILITY,
    SWITCHER_CLOSE_CAPABILITY,
    dashboardCommandToOperation,
    dashboardCapabilities,
    dashboardMessageForEvent,
    dashboardMessagesFor,
    sendDashboardEvent,
    createDashboardChangeNotifier,
    browserFamily,
    createActivationTracker,
    createArchiveTracker,
    archivePeriodPayload,
    isArchivableTab,
    createController,
    handleSwitcherEvent,
    isDashboardOrigin,
    isDashboardUrl,
    isSavableTab,
    isSavableUrl,
    normalizeTabs,
    popupSessionOptions,
    portCandidates,
    preferredBridgeError,
    isTransportError,
    safariBridgeCredential,
    reportSafariSiteAccess,
    serializeError,
    install
  }
})
