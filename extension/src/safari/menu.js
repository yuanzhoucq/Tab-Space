(function (root, factory) {
  const exported = factory(root)
  if (typeof module === "object" && module.exports) module.exports = exported
  else root.TabSpaceSafariMenu = exported
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict"

  const MENU_INSET_KEY = "tabspace-safari-menu-inset"
  const FALLBACK_POPUP = "popup.html"
  const MENU_TIMEOUT_MS = 24 * 60 * 60 * 1000
  // What the toolbar menu draws: this many recent sessions plus the favorites.
  // NativeMenu.swift takes the same prefix; the host trims the list so the
  // whole library no longer crosses the socket and the native hop per click.
  const MENU_RECENT_LIMIT = 25
  // The menu's last library slice, and how long a click waits for a fresh one
  // before opening with it. The helper answers on the same main thread a
  // CloudKit import occupies, so the wait is occasionally seconds long — and a
  // toolbar button that has not opened a menu reads as broken, not as slow.
  // The request is not abandoned; it refreshes the slice for the next click.
  const MENU_SESSIONS_CACHE_KEY = "tabspace-safari-menu-sessions-v1"
  const MENU_SESSIONS_DEADLINE_MS = 1200
  const SETTINGS_CACHE_KEY = "tabspace-safari-settings-v1"
  const SETTINGS_CACHED_AT_KEY = "tabspace-safari-settings-cached-at-v1"
  // Every page load asks for the shortcut settings, so they are served from
  // storage.local and refreshed at most this often (or when the dashboard
  // writes one). Without the cache each page load cost five bridge round trips
  // — and, with the Helper down, five appex launches.
  const SETTINGS_MAX_AGE_MS = 5 * 60 * 1000
  // Whether the handler can draw the menu only changes with the system or the
  // extension, yet every background start asked again: once a minute when the
  // helper is not running, each a native round trip. A positive answer is
  // reused for a day within one extension version; the probe after a failed
  // click always asks.
  const PROBE_CACHE_KEY = "tabspace-safari-menu-probe-v1"
  // Whether a save from Safari ends on the dashboard. Unset reads as on, the
  // behaviour every earlier build had. The toolbar menu's Settings submenu
  // writes it; NativeMenu.swift sends its value with each menu save.
  const OPEN_DASHBOARD_AFTER_SAVE = "open-dashboard-after-save"
  const PROBE_MAX_AGE_MS = 24 * 60 * 60 * 1000
  // ai.* waits on the Tab Space service, which can take up to a minute before
  // it answers or explains a refusal. The default deadline would discard that
  // answer and report a slow request as a handler that stopped answering.
  const AI_NATIVE_TIMEOUT_MS = 90 * 1000
  // The page context menu: one-click saves to a new session, and "… To"
  // submenus that save to a session from the toolbar menu's cached slice.
  // Safari has no menus.onShown, so the list is rebuilt ahead of time — at
  // start, after a save, and whenever the library changes — and a pick that
  // has gone stale (deleted, trashed) is saved as a new session instead.
  const CONTEXT_SAVE_PAGE = "SaveCurrentPageToTabSpace"
  const CONTEXT_SAVE_ALL = "SaveAllPagesToTabSpace"
  const CONTEXT_SAVE_LINK = "SaveLinkToTabSpace"
  const CONTEXT_SAVE_PAGE_TO = "SaveCurrentPageToTabSpaceSession"
  const CONTEXT_SAVE_ALL_TO = "SaveAllPagesToTabSpaceSession"
  const CONTEXT_SAVE_LINK_TO = "SaveLinkToTabSpaceSession"
  const CONTEXT_MENU_RECENT_LIMIT = 10
  const CONTEXT_MENU_TITLE_LIMIT = 60
  const CONTEXT_REFRESH_DELAY_MS = 1500
  // English, for a host without the i18n API; _locales carries the rest.
  const CONTEXT_MESSAGES = {
    contextSaveCurrentPage: "Save Current Page",
    contextSaveAllPages: "Save All Pages",
    contextSaveLink: "Save Link",
    contextSavePageTo: "Save Current Page To",
    contextSaveAllPagesTo: "Save All Pages To",
    contextSaveLinkTo: "Save Link To",
    contextUntitledSession: "Untitled session"
  }
  const REDIRECT_HOSTS = new Set(["mytab.space", "tabspacestatic.joyuer.cn"])
  const REDIRECT_GITHUB_HOSTS = new Set(["joyuer.cn", "yuanzhoucq.github.io"])

  function call(target, method, ...args) {
    if (!target || typeof target[method] !== "function") return Promise.reject(new Error(`Missing Safari API: ${method}`))
    try {
      const result = target[method](...args)
      return result && typeof result.then === "function" ? result : Promise.resolve(result)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  function isTransportError(error) {
    return !!error && [
      "not_connected", "helper_unavailable", "connection_failed",
      "connection_timeout", "connection_closed", "request_timeout",
      // The connection could not be authorized. Only connect() raises these,
      // before any command is sent, so the native handler running the command
      // instead cannot make it run twice.
      "pairing_required", "pairing_code_unavailable", "invalid_pairing_code",
      "pairing_rate_limited", "authentication_failed", "invalid_client",
      "credential_store_failed"
    ].includes(error.code)
  }

  // Only these mean the native menu could not be put on screen. Everything
  // else — a session limit, a lost session, a command that failed after the
  // menu closed — is an ordinary error and must not take the native menu away.
  function isMenuUnavailableError(error) {
    return !!error && [
      "native_unavailable", "native_transport_failed", "native_timeout", "native_unresponsive",
      "menu_unavailable", "menu_not_shown"
    ].includes(error.code)
  }

  // The native handler itself reported that AppKit could not draw a menu. A
  // transport failure is different: the handler process may simply have been
  // replaced (an update, a rebuild) and the next message relaunches it.
  function isMenuDrawFailure(error) {
    return !!error && ["menu_unavailable", "menu_not_shown"].includes(error.code)
  }

  // The handler declined this click on purpose — it arrived too late to be
  // the menu the user is waiting for, or a menu is already open. Nothing to
  // fall back from; the next click is answered normally.
  function isMenuDeclined(error) {
    return !!error && ["menu_stale", "menu_busy"].includes(error.code)
  }

  // Progress of the flows that end in a write, sent to the native handler so
  // it reaches the system log: a menu pick that saves nothing leaves no other
  // trace outside the background page. Operation names, error codes, counts
  // and durations only — never a URL or a title.
  function trace(step, detail) {
    try {
      const native = root.TabSpaceSafariNative
      if (!native || typeof native.send !== "function") return
      const sent = native.send({
        op: "diagnostics.trace",
        step: String(step).slice(0, 60),
        detail: String(detail === undefined ? "" : detail).slice(0, 160)
      }, { timeoutMs: 3000 })
      if (sent && typeof sent.catch === "function") sent.catch(() => {})
    } catch (_) {}
  }

  async function nativeCommand(method, params) {
    return root.TabSpaceSafariNative.send({
      op: "bridge.command",
      command: method,
      params: params || {}
    }, String(method).indexOf("ai.") === 0 ? { timeoutMs: AI_NATIVE_TIMEOUT_MS } : undefined)
  }

  // After the helper could not be reached, the next requests of the same flow
  // go straight to the native handler for a while instead of each probing all
  // ten ports again: a Save & Close with the helper down made three requests
  // and spent ~0.8 s per probe, ~3 s in all, against ~0.15 s of actual work.
  // An open socket (the background reconnect found the helper) always wins.
  const TRANSPORT_DOWN_MS = 30 * 1000
  let transportDownAt = 0

  function socketOpen(client) {
    return !!(client && client.socket && client.socket.readyState === 1)
  }

  async function runNative(method, params, started, reason, traced) {
    const note = traced ? trace : () => {}
    note("fallback", `${method} after ${reason} ${Date.now() - started}ms`)
    let response
    try {
      response = await nativeCommand(method, params)
    } catch (nativeError) {
      note("fallback-failed", `${method} ${nativeError && nativeError.code} ${Date.now() - started}ms`)
      throw nativeError
    }
    if (response && response.error) {
      note("fallback-failed", `${method} ${response.error.code} ${Date.now() - started}ms`)
      const bridged = new Error(response.error.message || response.error.code)
      bridged.code = response.error.code || "native_error"
      throw bridged
    }
    note("fallback-done", `${method} ${Date.now() - started}ms`)
    return response && response.result ? response.result : response
  }

  // An update replaces the app bundle but leaves the old helper running until
  // its ten-minute bundle check restarts it. A helper from before Safari joined
  // the bridge (4.2 and older) treats Safari as a companion browser, so a save
  // there is refused with pro_required — an answer, not a transport failure,
  // which would never fall back. Only helpers that serve Safari advertise the
  // switcher capability; anything older is treated as no helper at all.
  const SAFARI_HELPER_CAPABILITY = "switcher.tabs.v1"

  function helperPredatesSafari(handshake) {
    const capabilities = handshake && handshake.capabilities
    return Array.isArray(capabilities) && !capabilities.includes(SAFARI_HELPER_CAPABILITY)
  }

  // `trace: false` keeps a background read out of the system log: each trace
  // is a native message of its own, and a read leaves nothing to explain.
  async function requestWithFallback(client, method, params, options = {}) {
    const started = Date.now()
    const traced = options.trace !== false
    if (!socketOpen(client) && transportDownAt && started - transportDownAt < TRANSPORT_DOWN_MS) {
      return runNative(method, params, started, "recent helper_unavailable", traced)
    }
    let outdated = false
    try {
      if (typeof client.connect === "function") outdated = helperPredatesSafari(await client.connect())
      if (!outdated) {
        const result = await client.request(method, params || {})
        transportDownAt = 0
        return result
      }
    } catch (error) {
      if (!isTransportError(error)) throw error
      transportDownAt = Date.now()
      return runNative(method, params, started, error.code, traced)
    }
    return runNative(method, params, started, "helper_outdated", traced)
  }

  function resetTransportState() { transportDownAt = 0 }

  async function recordMenu(client, menu) {
    if (!["native", "fallback"].includes(menu)) return
    await requestWithFallback(client, "diagnostics.safariMenu", { menu })
  }

  function commandClient(client) {
    return {
      request(method, params) { return requestWithFallback(client, method, params) },
      pair(code) { return client.pair(code) },
      // Options carry who asked for the connection; dropping them made every
      // Safari popup look like a background wake-up to the helper.
      connect(options) { return client.connect(options) }
    }
  }

  function currentWindowRect(window) {
    if (!window) return null
    return {
      left: window.left,
      top: window.top,
      width: window.width,
      height: window.height
    }
  }

  async function setPopup(api, popup) {
    await call(api.action, "setPopup", { popup })
  }

  function extensionVersion(api) {
    try {
      return String(api.runtime.getManifest().version || "")
    } catch (_) {
      return ""
    }
  }

  async function probe(api, options = {}) {
    try {
      const stored = await call(api.storage.local, "get", ["tabspace-force-popup-fallback", PROBE_CACHE_KEY])
      if (stored && stored["tabspace-force-popup-fallback"] === true) {
        await setPopup(api, FALLBACK_POPUP)
        return false
      }
      const version = extensionVersion(api)
      const cached = stored && stored[PROBE_CACHE_KEY]
      const age = cached && typeof cached.at === "number" ? Date.now() - cached.at : -1
      if (!options.force && cached && cached.version === version && age >= 0 && age < PROBE_MAX_AGE_MS) {
        await setPopup(api, "")
        return true
      }
      const result = await root.TabSpaceSafariNative.send({ op: "ui.probe" })
      const available = !!(result && result.available)
      if (available) {
        call(api.storage.local, "set", { [PROBE_CACHE_KEY]: { version, at: Date.now() } }).catch(() => {})
      } else {
        call(api.storage.local, "remove", [PROBE_CACHE_KEY]).catch(() => {})
      }
      await setPopup(api, available ? "" : FALLBACK_POPUP)
      return available
    } catch (_) {
      call(api.storage.local, "remove", [PROBE_CACHE_KEY]).catch(() => {})
      await setPopup(api, FALLBACK_POPUP).catch(() => {})
      return false
    }
  }

  function sessionByUuid(sessions, uuid) {
    return (sessions || []).find(session => session && session.uuid === uuid)
  }

  async function restoreUrls(api, urls, concurrency = 8) {
    const queue = (urls || []).filter(url => typeof url === "string" && url.length > 0)
    let next = 0
    let opened = 0
    async function worker() {
      while (next < queue.length) {
        const index = next++
        await call(api.tabs, "create", { url: queue[index], active: index === 0 })
        opened += 1
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
    return { restoredCount: opened }
  }

  // An auto-saved period from several windows: each list of addresses opens
  // as a window of its own, in order, so the last one ends up in front.
  async function restoreWindows(api, windows) {
    let opened = 0
    for (const list of windows || []) {
      const urls = (Array.isArray(list) ? list : []).filter(url => typeof url === "string" && url.length > 0)
      if (urls.length === 0) continue
      try {
        await call(api.windows, "create", { url: urls, focused: true })
      } catch (_) {
        const created = await call(api.windows, "create", { url: urls[0], focused: true })
        for (const url of urls.slice(1)) {
          await call(api.tabs, "create", { windowId: created && created.id, url, active: false })
        }
      }
      opened += urls.length
    }
    return { restoredCount: opened }
  }

  async function topDomain(url) {
    const response = await root.TabSpaceSafariNative.send({ op: "url.topDomain", url })
    return response && response.domain
  }

  // Same rules as the Safari App Extension's `getTabs(at:)`: closing to the
  // left or right never touches pinned tabs (they sit at the far left, so
  // Close Left would otherwise take every one of them), Close Other Tabs
  // spares them only when the user asked to ignore pinned tabs, and Close
  // Same Domain treats them like any other tab.
  async function closeRelativeTabs(api, mode, settings = {}) {
    const tabs = await call(api.tabs, "query", { currentWindow: true })
    const active = tabs.find(tab => tab.active)
    if (!active) return { closed: 0 }
    const ignorePinned = settings["ignore-pinned-tabs"] === "true"
    let doomed = []
    if (mode === "right") doomed = tabs.filter(tab => tab.index > active.index && !tab.pinned)
    if (mode === "left") doomed = tabs.filter(tab => tab.index < active.index && !tab.pinned)
    if (mode === "other") doomed = tabs.filter(tab => tab.id !== active.id && !(ignorePinned && tab.pinned))
    if (mode === "domain") {
      const activeDomain = await topDomain(active.url)
      if (activeDomain) {
        const domains = await Promise.all(tabs.map(tab => topDomain(tab.url).catch(() => null)))
        doomed = tabs.filter((tab, index) => tab.id !== active.id && domains[index] === activeDomain)
      }
    }
    const ids = doomed.map(tab => tab.id).filter(Number.isInteger)
    if (ids.length > 0) await call(api.tabs, "remove", ids)
    return { closed: ids.length }
  }

  async function readSettings(context) {
    const names = [
      "disable-shortcuts", "shift-shortcuts", "disable-context-menus",
      "ignore-pinned-tabs", "externalBrowser1", "externalBrowser2",
      OPEN_DASHBOARD_AFTER_SAVE
    ]
    const entries = await Promise.all(names.map(async name => {
      let result
      try {
        result = await requestWithFallback(context.client, "settings.get", { name }, { trace: false })
      } catch (error) {
        // A helper from before a setting existed refuses its name; that one
        // reads as unset instead of failing the whole refresh.
        if (!error || error.code !== "invalid_setting") throw error
      }
      return [name, result && result.value || ""]
    }))
    const settings = Object.fromEntries(entries)
    await call(context.api.storage.local, "set", {
      [SETTINGS_CACHE_KEY]: settings,
      [SETTINGS_CACHED_AT_KEY]: Date.now()
    })
    return settings
  }

  // The cached copy when it is fresh enough, otherwise a refresh. A cache with
  // no timestamp (written by an earlier build) counts as stale. A refresh that
  // fails keeps the last settings read in force: Tab Space being unreachable
  // must not switch shortcuts or context menus back on.
  async function cachedSettings(context, maxAgeMs = SETTINGS_MAX_AGE_MS) {
    let stored = null
    try {
      stored = await call(context.api.storage.local, "get", [SETTINGS_CACHE_KEY, SETTINGS_CACHED_AT_KEY])
    } catch (_) {}
    const settings = stored && stored[SETTINGS_CACHE_KEY]
    const cachedAt = stored && stored[SETTINGS_CACHED_AT_KEY]
    if (settings && typeof cachedAt === "number" && Date.now() - cachedAt < maxAgeMs) return settings
    try {
      return await readSettings(context)
    } catch (error) {
      if (settings) return settings
      throw error
    }
  }

  // The dashboard's Settings page wrote a value: the next reader refreshes.
  async function invalidateSettings(api) {
    await call(api.storage.local, "remove", [SETTINGS_CACHED_AT_KEY]).catch(() => {})
  }

  function opensDashboardAfterSave(settings) {
    return !settings || settings[OPEN_DASHBOARD_AFTER_SAVE] !== "false"
  }

  async function performCommand(command, data, context) {
    const { api, controller, client } = context
    const tabs = await call(api.tabs, "query", { currentWindow: true })
    const active = tabs.find(tab => tab.active) || tabs[0]
    switch (command) {
      case "DuplicateTab":
        if (active) await call(api.tabs, "duplicate", active.id)
        return { duplicated: !!active }
      case "GoToSpace": return controller.openDashboard()
      case "SaveTabs":
      case "SaveAllPagesToTabSpace":
        return controller.saveTabIds(tabs.map(tab => tab.id), {
          allWindowsIfEnabled: true,
          closeTabsAfterSave: true,
          openDashboardAfterSave: opensDashboardAfterSave(await cachedSettings(context).catch(() => null)),
          preserveActiveTab: true,
          destinationSessionUuid: data && typeof data.destinationSessionUuid === "string" ? data.destinationSessionUuid : ""
        })
      case "SaveCurrentTab":
      case "SaveCurrentPageToTabSpace":
        return controller.saveTabIds(active ? [active.id] : [], {
          closeTabsAfterSave: false,
          openDashboardAfterSave: opensDashboardAfterSave(await cachedSettings(context).catch(() => null)),
          destinationSessionUuid: data && typeof data.destinationSessionUuid === "string" ? data.destinationSessionUuid : ""
        })
      case "CloseRightTabs": return closeRelativeTabs(api, "right")
      case "CloseLeftTabs": return closeRelativeTabs(api, "left")
      case "CloseOtherTabs": return closeRelativeTabs(api, "other", await cachedSettings(context))
      case "CloseSameDomainTabs": return closeRelativeTabs(api, "domain")
      case "OpenInExternalBrowser1":
      case "OpenInExternalBrowser2": {
        if (!active || !active.url) return { opened: false }
        const setting = command.endsWith("1") ? "externalBrowser1" : "externalBrowser2"
        const fallback = command.endsWith("1") ? "Google Chrome" : "Microsoft Edge"
        const result = await requestWithFallback(client, "settings.get", { name: setting })
        return root.TabSpaceSafariNative.send({
          op: "system.openInBrowser",
          browser: result && result.value || fallback,
          url: active.url
        })
      }
      case "AddToNotes": {
        const note = `${data && data.content || ""} \n \n [Link](${data && data.url || ""})`
        const url = `bear://x-callback-url/create?text=${encodeURIComponent(note)}&tags=${encodeURIComponent("From Tab Space")}`
        return root.TabSpaceSafariNative.send({ op: "system.openURL", url })
      }
      default: throw Object.assign(new Error(`Unsupported Safari command: ${command}`), { code: "unsupported_command" })
    }
  }

  async function perform(chosen, context) {
    if (!chosen || typeof chosen.action !== "string") return null
    const started = Date.now()
    trace("perform", chosen.action)
    try {
      const result = await performChosen(chosen, context)
      const outcome = result && typeof result === "object"
        ? [
            Number.isInteger(result.savedCount) ? `saved=${result.savedCount}` : "",
            "closedTabs" in result ? `closed=${result.closedTabs}` : "",
            "openedDashboard" in result ? `dashboard=${result.openedDashboard}` : "",
            Array.isArray(result.postSaveErrors) && result.postSaveErrors.length
              ? `errors=${result.postSaveErrors.map(entry => `${entry.action}:${entry.error && entry.error.code}`).join(",")}`
              : ""
          ].filter(Boolean).join(" ")
        : ""
      trace("perform-done", `${chosen.action} ${Date.now() - started}ms ${outcome}`.trim())
      return result
    } catch (error) {
      trace("perform-failed", `${chosen.action} ${error && error.code} ${error && error.name} ${Date.now() - started}ms`)
      throw error
    }
  }

  async function performChosen(chosen, context) {
    const { api, controller, client, sessions, currentTabs } = context
    switch (chosen.action) {
      // The handler read the setting when it drew the menu; a handler too
      // old to send it meant "always".
      case "save":
        return controller.saveTabIds(currentTabs.map(tab => tab.id), {
          allWindowsIfEnabled: true,
          closeTabsAfterSave: chosen.closeTabs === true,
          openDashboardAfterSave: chosen.openDashboard !== false,
          preserveActiveTab: true,
          destinationSessionUuid: chosen.sessionUuid || ""
        })
      case "saveCurrent": {
        const active = currentTabs.find(tab => tab.active) || currentTabs[0]
        return controller.saveTabIds(active ? [active.id] : [], {
          closeTabsAfterSave: false,
          openDashboardAfterSave: chosen.openDashboard !== false,
          destinationSessionUuid: chosen.sessionUuid || ""
        })
      }
      case "openSpace": return controller.openDashboard(chosen.view ? { view: chosen.view } : undefined)
      case "restore": return restoreUrls(api, chosen.urls)
      case "restoreWindows": return restoreWindows(api, chosen.windows)
      case "deleteSession": {
        const session = sessionByUuid(sessions, chosen.sessionUuid)
        if (!session) throw Object.assign(new Error("The selected session no longer exists."), { code: "session_not_found" })
        return requestWithFallback(client, "sessions.delete", { sessions: [session] })
      }
      case "openSwitcher": return root.TabSpaceSafariNative.send({ op: "system.openSwitcher" })
      case "openMultiBrowserSetup": return root.TabSpaceSafariNative.send({ op: "system.openMultiBrowserSetup" })
      default: throw Object.assign(new Error(`Unsupported Safari menu action: ${chosen.action}`), { code: "unsupported_menu_action" })
    }
  }

  // Which save items the menu may enable: the same rule the App Extension's
  // popover applied, computed from the tabs the controller would actually
  // save. A tab whose URL Safari withholds (no website access, a start page)
  // just disables Save Current Tab — it never takes the native menu away.
  async function saveAvailability(controller) {
    if (!controller || typeof controller.listPopupTabs !== "function") {
      return { hasValidTabs: true, currentTabValid: true }
    }
    try {
      const savable = await controller.listPopupTabs()
      return {
        hasValidTabs: savable.length > 0,
        currentTabValid: savable.some(tab => tab.isCurrent)
      }
    } catch (_) {
      return { hasValidTabs: true, currentTabValid: true }
    }
  }

  // Only the slice the menu draws is requested; a host too old to know the
  // method still answers with the whole library.
  async function fetchMenuSessions(client) {
    let result
    try {
      result = await requestWithFallback(client, "sessions.listRecent", { limit: MENU_RECENT_LIMIT })
    } catch (error) {
      if (!error || error.code !== "unsupported_method") throw error
      result = await requestWithFallback(client, "sessions.list", {})
    }
    return result && Array.isArray(result.sessions) ? result.sessions : []
  }

  // The menu is worth showing even when the library cannot be read right now:
  // its save and dashboard items do not need it, and the session submenus come
  // up from the last slice this menu drew — or empty, the way the popover did
  // on a cold store.
  async function menuSessions(context) {
    const { api, client } = context
    const refresh = fetchMenuSessions(client).then(sessions => {
      call(api.storage.local, "set", { [MENU_SESSIONS_CACHE_KEY]: sessions })
        .then(() => refreshContextMenusIfChanged(context, sessions))
        .catch(() => {})
      return sessions
    }, error => {
      console.warn("[safari-menu] sessions unavailable for the menu:", error)
      return null
    })
    const fresh = await Promise.race([
      refresh,
      new Promise(resolve => setTimeout(() => resolve(undefined), MENU_SESSIONS_DEADLINE_MS))
    ])
    if (Array.isArray(fresh)) return fresh
    let cached = null
    try {
      cached = await call(api.storage.local, "get", [MENU_SESSIONS_CACHE_KEY])
    } catch (_) {}
    const sessions = cached && cached[MENU_SESSIONS_CACHE_KEY]
    return Array.isArray(sessions) ? sessions : []
  }

  async function show(context, clickedTab, clickedAt = Date.now()) {
    const { api, client, controller } = context
    const [window, currentTabs, sessions, stored, availability] = await Promise.all([
      call(api.windows, "getCurrent", { populate: false }),
      call(api.tabs, "query", { currentWindow: true }),
      menuSessions(context),
      call(api.storage.local, "get", [MENU_INSET_KEY]),
      saveAvailability(controller)
    ])
    const response = await root.TabSpaceSafariNative.send({
      op: "ui.menu",
      window: currentWindowRect(window),
      inset: stored && stored[MENU_INSET_KEY],
      // The click itself and the moment its data was ready: the handler
      // declines a click that has gone stale and logs both latencies.
      clickedAt,
      sentAt: Date.now(),
      sessions,
      hasValidTabs: availability.hasValidTabs,
      currentTabValid: availability.currentTabValid
    }, { timeoutMs: MENU_TIMEOUT_MS })

    if (response && Number.isFinite(response.measuredInset)) {
      await call(api.storage.local, "set", { [MENU_INSET_KEY]: response.measuredInset })
    }
    if (!response || response.shown !== true) {
      const declined = response && response.error && ["menu_stale", "menu_busy"].includes(response.error.code)
      if (declined) {
        throw Object.assign(new Error(response.error.message || response.error.code), { code: response.error.code })
      }
      // The one case the HTML popup exists for: AppKit could not draw the
      // menu. The click handler switches the button over to the popup.
      throw Object.assign(new Error("Safari could not display the native Tab Space menu."), { code: "menu_not_shown" })
    }
    // NSMenu runs a native tracking loop for an arbitrary amount of time.
    // Safari can discard the background page's loopback socket during that
    // interval without delivering `onclose` to this JS context, leaving a
    // readyState=OPEN socket whose requests only fail at the 10 s timeout.
    // Recycle it after the menu closes so the selected command reconnects to
    // the Helper immediately and still uses the WS-first transport policy.
    if (client && typeof client.close === "function") client.close()
    recordMenu(client, "native").catch(() => {})
    // The Settings submenu writes the shared defaults itself, so the cached
    // copy is stale the moment the menu closes: shortcuts read the new values
    // on the next page load, and the page context menu is rebuilt now.
    if (response.settingsChanged === true) {
      await invalidateSettings(api)
      await syncContextMenus(api, await cachedSettings(context).catch(() => null))
    }
    const result = await perform(response.chosen, {
      ...context,
      sessions,
      currentTabs,
      clickedTab
    })
    return { shown: true, result }
  }

  function message(api, key) {
    try {
      const text = api.i18n && typeof api.i18n.getMessage === "function" ? api.i18n.getMessage(key) : ""
      if (text) return text
    } catch (_) {}
    return CONTEXT_MESSAGES[key] || key
  }

  function hasTag(session, name) {
    return Array.isArray(session && session.tags) && session.tags.some(tag =>
      tag && typeof tag.name === "string" && tag.name.toLowerCase() === name.toLowerCase())
  }

  function sessionTitle(api, session) {
    const sites = Array.isArray(session.sites) ? session.sites : []
    const title = (typeof session.title === "string" && session.title.trim()) ||
      (sites[0] && typeof sites[0].title === "string" && sites[0].title.trim()) ||
      message(api, "contextUntitledSession")
    // An escape, not the character: Safari decoded a literal ellipsis in this
    // file with the code that follows it and lost the closing backtick.
    return title.length > CONTEXT_MENU_TITLE_LIMIT ? title.slice(0, CONTEXT_MENU_TITLE_LIMIT - 1) + "\u2026" : title
  }

  // What the submenus list, in order: favorites, then recent sessions, each
  // session once and none in Trash — the toolbar menu's sections, shorter.
  // Pinned sessions ("@Pinned", a reserved tag) lead both sections.
  function contextMenuDestinations(api, sessions) {
    const unpinnedLast = (Array.isArray(sessions) ? sessions : []).filter(session =>
      session && typeof session.uuid === "string" && session.uuid && !hasTag(session, "@Trash"))
    const live = unpinnedLast.filter(session => hasTag(session, "@Pinned"))
      .concat(unpinnedLast.filter(session => !hasTag(session, "@Pinned")))
    const favorites = live.filter(session => hasTag(session, "@Favorite"))
    const recent = live.filter(session => !hasTag(session, "@Favorite")).slice(0, CONTEXT_MENU_RECENT_LIMIT)
    const entry = session => ({ uuid: session.uuid, title: sessionTitle(api, session) })
    return { favorites: favorites.map(entry), recent: recent.map(entry) }
  }

  async function cachedMenuSessions(api) {
    try {
      const stored = await call(api.storage.local, "get", [MENU_SESSIONS_CACHE_KEY])
      const sessions = stored && stored[MENU_SESSIONS_CACHE_KEY]
      return Array.isArray(sessions) ? sessions : []
    } catch (_) {
      return []
    }
  }

  // Safari's menus.create returns the new id at once but registers the item
  // later: a child created right after its parent fails with "Parent menu
  // item not found". So every call waits for its callback (or the promise a
  // host returns instead), and gives up waiting after a while rather than
  // stall every later build behind one call Safari never answers.
  const CONTEXT_MENU_CALL_TIMEOUT_MS = 3000

  function contextMenuCall(api, method, ...args) {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      const finish = error => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        error ? reject(error) : resolve()
      }
      const callback = () => {
        const lastError = api.runtime && api.runtime.lastError
        finish(lastError ? Object.assign(new Error(lastError.message || String(lastError)), { code: "context_menu_failed" }) : null)
      }
      try {
        const result = api.contextMenus[method](...args, callback)
        if (result && typeof result.then === "function") result.then(() => finish(null), finish)
      } catch (error) {
        finish(error)
        return
      }
      if (!settled) timer = setTimeout(() => finish(null), CONTEXT_MENU_CALL_TIMEOUT_MS)
    })
  }

  // The signature the context menu was last built from, so an unchanged
  // library does not rebuild it on every toolbar click.
  let contextMenuSignature = null
  // Builds run one after another: removeAll racing a create would leave a
  // duplicate id behind and fail the rest of the build.
  let contextMenuBuild = Promise.resolve()

  // The page context menu, as the settings ask for it. Settings that could not
  // be read leave the menu as it is rather than add or remove it on a guess.
  // `settings` may be a function, read when the build's turn comes, so a build
  // queued earlier cannot put back what a settings change just took away.
  function syncContextMenus(api, settings, sessions, options = {}) {
    if (!api.contextMenus || !settings) return Promise.resolve()
    const build = contextMenuBuild.then(async () => {
      let current = settings
      if (typeof settings === "function") current = await settings()
      if (!current) return
      let listed = sessions
      if (listed === undefined) listed = await cachedMenuSessions(api)
      const destinations = contextMenuDestinations(api, listed)
      const disabled = current["disable-context-menus"] === "true"
      const signature = JSON.stringify({ disabled, destinations })
      if (options.onlyIfChanged && signature === contextMenuSignature) return
      contextMenuSignature = signature
      await contextMenuCall(api, "removeAll").catch(() => {})
      if (disabled) return
      const create = item => contextMenuCall(api, "create", item)
      await create({ id: CONTEXT_SAVE_PAGE, title: message(api, "contextSaveCurrentPage"), contexts: ["page"] })
      await create({ id: CONTEXT_SAVE_ALL, title: message(api, "contextSaveAllPages"), contexts: ["page"] })
      await create({ id: CONTEXT_SAVE_LINK, title: message(api, "contextSaveLink"), contexts: ["link"] })
      const { favorites, recent } = destinations
      if (favorites.length + recent.length === 0) return
      for (const [parentId, titleKey, contexts] of [
        [CONTEXT_SAVE_PAGE_TO, "contextSavePageTo", ["page"]],
        [CONTEXT_SAVE_ALL_TO, "contextSaveAllPagesTo", ["page"]],
        [CONTEXT_SAVE_LINK_TO, "contextSaveLinkTo", ["link"]]
      ]) {
        await create({ id: parentId, title: message(api, titleKey), contexts })
        // Favorites, a separator, then recent sessions. No section headers:
        // Safari ignores `enabled: false`, so a header was drawn and picked
        // like any session.
        const sections = [favorites, recent].filter(section => section.length > 0)
        for (const [index, section] of sections.entries()) {
          if (index > 0) await create({ id: `${parentId}:separator-${index}`, parentId, type: "separator", contexts })
          for (const destination of section) {
            await create({ id: `${parentId}:${destination.uuid}`, parentId, title: destination.title, contexts })
          }
        }
      }
    })
    contextMenuBuild = build.catch(error => {
      contextMenuSignature = null
      console.warn("[safari-menu] context menu build failed:", error)
    })
    return contextMenuBuild
  }

  // Settings as last read, however old: this runs beside the toolbar menu,
  // whose native handler is busy until it closes, so it never asks the bridge
  // for them. A settings change rebuilds the menu on its own path.
  async function lastReadSettings(context) {
    try {
      const stored = await call(context.api.storage.local, "get", [SETTINGS_CACHE_KEY])
      if (stored && stored[SETTINGS_CACHE_KEY]) return stored[SETTINGS_CACHE_KEY]
    } catch (_) {}
    return null
  }

  function refreshContextMenusIfChanged(context, sessions) {
    return syncContextMenus(context.api, () => lastReadSettings(context), sessions, { onlyIfChanged: true })
  }

  // Reads the library again and rebuilds the menu if its list changed. A burst
  // of changes (a sync import, a multi-window save) costs one read.
  let contextRefreshTimer = null
  function scheduleContextMenuRefresh(context, delayMs = CONTEXT_REFRESH_DELAY_MS) {
    if (!context.api.contextMenus) return
    if (contextRefreshTimer) clearTimeout(contextRefreshTimer)
    contextRefreshTimer = setTimeout(() => {
      contextRefreshTimer = null
      refreshContextMenuSessions(context).catch(() => {})
    }, delayMs)
  }

  async function refreshContextMenuSessions(context) {
    const sessions = await fetchMenuSessions(context.client)
    await call(context.api.storage.local, "set", { [MENU_SESSIONS_CACHE_KEY]: sessions }).catch(() => {})
    await refreshContextMenusIfChanged(context, sessions)
  }

  function isStaleDestination(error) {
    return !!error && ["session_not_found", "session_in_trash"].includes(error.code)
  }

  // A context-menu pick. The destination is from a list built ahead of time;
  // one that is gone by now gets a new session rather than a lost save.
  async function performContextMenuClick(info, context) {
    const { controller } = context
    const id = String(info && info.menuItemId || "")
    const destinationOf = parentId => id.startsWith(`${parentId}:`) ? id.slice(parentId.length + 1) : null
    const pageDestination = destinationOf(CONTEXT_SAVE_PAGE_TO)
    const allDestination = destinationOf(CONTEXT_SAVE_ALL_TO)
    const linkDestination = destinationOf(CONTEXT_SAVE_LINK_TO)
    // Separators share the prefix but name no session.
    if ([pageDestination, allDestination, linkDestination].some(value =>
      value !== null && /^separator-/.test(value))) return null
    let save
    if (id === CONTEXT_SAVE_PAGE || id === CONTEXT_SAVE_ALL) {
      save = destination => performCommand(id, { destinationSessionUuid: destination }, context)
    } else if (pageDestination) {
      save = destination => performCommand(CONTEXT_SAVE_PAGE, { destinationSessionUuid: destination }, context)
    } else if (allDestination) {
      save = destination => performCommand(CONTEXT_SAVE_ALL, { destinationSessionUuid: destination }, context)
    } else if (id === CONTEXT_SAVE_LINK || linkDestination) {
      const url = info.linkUrl
      const title = typeof info.linkText === "string" && info.linkText.trim() ? info.linkText.trim() : url
      save = async destination => controller.saveSites([{ title, url }], {
        destinationSessionUuid: destination,
        openDashboardAfterSave: opensDashboardAfterSave(await cachedSettings(context).catch(() => null))
      })
    } else {
      return null
    }
    const destination = pageDestination || allDestination || linkDestination || ""
    trace("context-menu", destination ? `${id.split(":")[0]} existing` : id)
    let result
    try {
      result = await save(destination)
    } catch (error) {
      if (!destination || !isStaleDestination(error)) throw error
      trace("context-menu-stale", error.code)
      result = await save("")
    }
    scheduleContextMenuRefresh(context, 0)
    return result
  }

  function install(context) {
    const { api } = context
    // A new Safari session or extension version runs a new native handler, so
    // a handler that had stopped answering is no reason to wait any longer.
    const resetNative = () => {
      const native = root.TabSpaceSafariNative
      if (native && typeof native.resetBackoff === "function") native.resetBackoff()
    }
    if (api.runtime && api.runtime.onStartup) api.runtime.onStartup.addListener(resetNative)
    if (api.runtime && api.runtime.onInstalled) api.runtime.onInstalled.addListener(resetNative)
    probe(api).then(available => call(api.storage.local, "set", {
      "tabspace-safari-menu-last-result": available ? "menu_native" : "menu_fallback"
    })).catch(() => {})
    const settingsAtStartup = cachedSettings(context).catch(() => ({}))
    // The click being served, if any. `popUp` holds the native handler's
    // main thread until the menu closes, so a second click meanwhile would
    // only queue another menu behind it; it is the user closing this one.
    let menuInFlight = null
    if (api.action && api.action.onClicked) {
      api.action.onClicked.addListener(tab => {
        if (menuInFlight) return menuInFlight
        // Keep Safari's MV3 background context alive while the native NSMenu
        // tracks and while the selected action crosses the bridge. Without
        // returning this promise Safari may tear down the event immediately
        // after the listener returns, before `sendNativeMessage` resolves.
        menuInFlight = show(context, tab, Date.now()).then(() => call(api.storage.local, "set", {
          "tabspace-safari-menu-last-result": "menu_native"
        })).catch(async error => {
          if (isMenuDeclined(error)) return
          // Only a menu that never appeared hands the button to the HTML
          // popup. A command that failed after the menu closed keeps the
          // native menu for the next click; it is logged, not punished.
          if (!isMenuUnavailableError(error)) {
            console.warn("[safari-menu] menu action failed:", error)
            return
          }
          // A dead or replaced handler is asked again before the button is
          // taken away: the probe relaunches it, and only a handler that
          // answers "not available" (or none at all) gets the popup. The
          // probe sets the popup itself either way.
          if (!isMenuDrawFailure(error)) {
            if (await probe(api, { force: true })) {
              console.warn("[safari-menu] native handler recovered after:", error)
              return
            }
          } else {
            // The next background start asks the handler again rather than
            // handing the button back to a menu that could not be drawn.
            call(api.storage.local, "remove", [PROBE_CACHE_KEY]).catch(() => {})
            await setPopup(api, FALLBACK_POPUP).catch(() => {})
          }
          await call(api.storage.local, "set", {
            "tabspace-safari-menu-last-result": "menu_fallback"
          }).catch(() => {})
        }).finally(() => { menuInFlight = null })
        return menuInFlight
      })
    }
    if (api.contextMenus) {
      settingsAtStartup.then(settings => syncContextMenus(api, settings)).catch(() => {})
      // Before the toolbar menu has ever drawn, there is no slice to list; read
      // one once. Later starts reuse the cache rather than ask on every wake.
      call(api.storage.local, "get", [MENU_SESSIONS_CACHE_KEY]).then(stored => {
        if (!stored || !Array.isArray(stored[MENU_SESSIONS_CACHE_KEY])) scheduleContextMenuRefresh(context)
      }).catch(() => {})
      if (api.contextMenus.onClicked) {
        // Returned, so Safari keeps the background page alive until the save
        // has crossed the bridge.
        api.contextMenus.onClicked.addListener(info => performContextMenuClick(info, context).catch(error => {
          console.warn("[safari-menu] context menu action failed:", error)
        }))
      }
    }
    if (api.webNavigation && api.webNavigation.onBeforeNavigate) {
      api.webNavigation.onBeforeNavigate.addListener(details => {
        if (details.frameId !== 0) return
        let url
        try { url = new URL(details.url) } catch (_) { return }
        const redirect = (REDIRECT_HOSTS.has(url.host) && url.pathname === "/redirect.html") ||
          (REDIRECT_GITHUB_HOSTS.has(url.host) && url.pathname === "/Tab-Space/redirect.html") ||
          details.url === "http://tabspace/"
        if (redirect) call(api.tabs, "update", details.tabId, {
          url: "https://app.mytab.space"
        }).catch(() => {})
      })
    }
  }

  return {
    FALLBACK_POPUP,
    MENU_INSET_KEY,
    MENU_RECENT_LIMIT,
    MENU_SESSIONS_CACHE_KEY,
    MENU_SESSIONS_DEADLINE_MS,
    menuSessions,
    OPEN_DASHBOARD_AFTER_SAVE,
    AI_NATIVE_TIMEOUT_MS,
    PROBE_CACHE_KEY,
    PROBE_MAX_AGE_MS,
    SETTINGS_CACHE_KEY,
    SETTINGS_CACHED_AT_KEY,
    SETTINGS_MAX_AGE_MS,
    cachedSettings,
    closeRelativeTabs,
    commandClient,
    invalidateSettings,
    isMenuDeclined,
    isMenuDrawFailure,
    isMenuUnavailableError,
    isTransportError,
    perform,
    performCommand,
    performContextMenuClick,
    scheduleContextMenuRefresh,
    contextMenuDestinations,
    probe,
    requestWithFallback,
    resetTransportState,
    restoreUrls,
    restoreWindows,
    recordMenu,
    readSettings,
    show,
    syncContextMenus,
    install
  }
})
