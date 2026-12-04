const assert = require("node:assert/strict")
const test = require("node:test")

const nativeCalls = []
const nativeOptions = []
let nativeResponder = null
let nativeResets = 0
global.TabSpaceSafariNative = {
  send: async (message, options) => {
    nativeCalls.push(message)
    nativeOptions.push(options)
    if (nativeResponder) return nativeResponder(message)
    if (message.op === "ui.probe") return { available: true }
    if (message.op === "bridge.command") return { ok: true, result: { source: "native" } }
    return { ok: true }
  },
  resetBackoff: () => { nativeResets += 1 }
}
const menu = require("../src/safari/menu.js")

// The fallback remembers a helper it could not reach; no test inherits that.
test.beforeEach(() => menu.resetTransportState())

function probeApi(forced = false) {
  const popups = []
  return {
    popups,
    action: { setPopup: async value => popups.push(value) },
    storage: {
      local: {
        get: async () => ({ "tabspace-force-popup-fallback": forced })
      }
    }
  }
}

test("uses native fallback only for WebSocket transport failures", async () => {
  nativeCalls.length = 0
  const result = await menu.requestWithFallback({
    request: async () => { throw Object.assign(new Error("offline"), { code: "not_connected" }) }
  }, "sessions.list", {})
  assert.deepEqual(result, { source: "native" })
  assert.equal(nativeCalls.filter(call => call.op === "bridge.command").length, 1)
  // The fallback is reported to the system log, content-free.
  const traces = nativeCalls.filter(call => call.op === "diagnostics.trace")
  assert.deepEqual(traces.map(call => call.step), ["fallback", "fallback-done"])
  assert.match(traces[0].detail, /^sessions\.list after not_connected \d+ms$/)

  // An application error from a reachable helper is never retried natively.
  menu.resetTransportState()
  await assert.rejects(menu.requestWithFallback({
    request: async () => { throw Object.assign(new Error("limit"), { code: "session_limit_reached" }) }
  }, "sessions.append", {}), error => error.code === "session_limit_reached")
})

test("after one unreachable helper, the next requests go native without probing the ports again", async () => {
  nativeCalls.length = 0
  let wsAttempts = 0
  const down = {
    request: async () => {
      wsAttempts += 1
      throw Object.assign(new Error("offline"), { code: "helper_unavailable" })
    }
  }
  await menu.requestWithFallback(down, "settings.get", { name: "ignore-pinned-tabs" })
  await menu.requestWithFallback(down, "settings.get", { name: "save-all-windows" })
  await menu.requestWithFallback(down, "sessions.append", { sessions: [] })
  assert.equal(wsAttempts, 1)
  assert.equal(nativeCalls.filter(call => call.op === "bridge.command").length, 3)

  // A socket the background reconnect opened meanwhile is used at once.
  let reached = 0
  const back = {
    socket: { readyState: 1 },
    request: async () => { reached += 1; return { value: "false" } }
  }
  assert.deepEqual(await menu.requestWithFallback(back, "settings.get", { name: "x" }), { value: "false" })
  assert.equal(reached, 1)
  // And a success clears the memory, so a client without a socket probes again.
  let probed = 0
  await menu.requestWithFallback({ request: async () => { probed += 1; return {} } }, "settings.get", {})
  assert.equal(probed, 1)
})

test("a connection that could not be paired falls back too: no command reached the helper", async () => {
  nativeCalls.length = 0
  const result = await menu.requestWithFallback({
    request: async () => { throw Object.assign(new Error("no code"), { code: "pairing_code_unavailable" }) }
  }, "sessions.append", { sessions: [] })
  assert.deepEqual(result, { source: "native" })
  assert.equal(nativeCalls.filter(call => call.op === "bridge.command").length, 1)
})

test("a helper from before Safari joined the bridge is skipped: the appex runs the command", async () => {
  nativeCalls.length = 0
  let reached = 0
  const stale = {
    socket: { readyState: 1 },
    connect: async () => ({ authenticated: true, capabilities: ["sessions.read", "sessions.write"] }),
    request: async () => { reached += 1; throw Object.assign(new Error("pro"), { code: "pro_required" }) }
  }
  assert.deepEqual(await menu.requestWithFallback(stale, "sessions.append", { sessions: [] }), { source: "native" })
  assert.equal(reached, 0)
  const traces = nativeCalls.filter(call => call.op === "diagnostics.trace")
  assert.match(traces[0].detail, /^sessions\.append after helper_outdated \d+ms$/)

  // A current helper is used as before.
  const current = {
    socket: { readyState: 1 },
    connect: async () => ({ authenticated: true, capabilities: ["sessions.read", "switcher.tabs.v1"] }),
    request: async () => { reached += 1; return { saved: true } }
  }
  assert.deepEqual(await menu.requestWithFallback(current, "sessions.append", { sessions: [] }), { saved: true })
  assert.equal(reached, 1)
})

test("setPopup switches in both native-menu and forced-fallback directions", async () => {
  const nativeApi = probeApi(false)
  assert.equal(await menu.probe(nativeApi), true)
  assert.deepEqual(nativeApi.popups, [{ popup: "" }])

  const fallbackApi = probeApi(true)
  assert.equal(await menu.probe(fallbackApi), false)
  assert.deepEqual(fallbackApi.popups, [{ popup: menu.FALLBACK_POPUP }])
})

test("a tab without a URL only disables Save Current Tab; the native menu still opens", async () => {
  const popups = []
  const sent = []
  nativeResponder = async message => {
    sent.push(message)
    return message.op === "ui.menu" ? { shown: true, chosen: null } : { available: true }
  }
  const api = {
    action: { setPopup: async value => popups.push(value) },
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [{ id: 1, url: "", active: true }, { id: 2, url: "https://a.test" }] },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  }
  const controller = {
    listPopupTabs: async () => [{ id: 2, url: "https://a.test", isCurrent: false }]
  }
  try {
    const result = await menu.show({ api, client: { request: async () => ({ sessions: [] }) }, controller }, { url: "" })
    assert.equal(result.shown, true)
    const request = sent.find(message => message.op === "ui.menu")
    assert.equal(request.hasValidTabs, true)
    assert.equal(request.currentTabValid, false)
    assert.deepEqual(popups, [])
  } finally {
    nativeResponder = null
  }
})

test("the menu still opens when the library cannot be read", async () => {
  const sent = []
  nativeResponder = async message => {
    sent.push(message)
    return message.op === "ui.menu" ? { shown: true, chosen: null } : { available: true }
  }
  const api = {
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  }
  const client = {
    request: async () => { throw Object.assign(new Error("store is loading"), { code: "internal_error" }) }
  }
  try {
    const result = await menu.show({ api, client, controller: {} }, {})
    assert.equal(result.shown, true)
    assert.deepEqual(sent.find(message => message.op === "ui.menu").sessions, [])
  } finally {
    nativeResponder = null
  }
})

test("only a menu that never appeared hands the button to the HTML popup", async () => {
  const popups = []
  const results = []
  let listener
  const api = {
    action: {
      setPopup: async value => popups.push(value),
      onClicked: { addListener: value => { listener = value } }
    },
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [] },
    storage: {
      local: {
        get: async () => ({}),
        set: async values => {
          if ("tabspace-safari-menu-last-result" in values) results.push(values["tabspace-safari-menu-last-result"])
        }
      }
    }
  }
  const client = { request: async method => method === "sessions.listRecent" ? { sessions: [] } : { value: "" } }
  menu.install({ api, client, controller: {} })
  // Let the startup probe finish its own setPopup before counting the click's.
  await new Promise(resolve => setTimeout(resolve, 0))
  popups.length = 0

  // A command that fails after the menu closed keeps the native menu.
  nativeResponder = async message => message.op === "ui.menu"
    ? { shown: true, chosen: { action: "deleteSession", sessionUuid: "missing" } }
    : { available: true }
  try {
    await listener({})
    assert.deepEqual(popups, [])
    assert.equal(results.includes("menu_fallback"), false)

    // AppKit could not draw the menu: the next click gets the popup.
    nativeResponder = async message => message.op === "ui.menu" ? { shown: false } : { available: true }
    await listener({})
    assert.deepEqual(popups, [{ popup: menu.FALLBACK_POPUP }])
    assert.equal(results.at(-1), "menu_fallback")
  } finally {
    nativeResponder = null
  }
})

test("closing to the left or right spares pinned tabs; Close Other Tabs follows the setting", async () => {
  const tabs = [
    { id: 1, index: 0, pinned: true, url: "https://pinned.test" },
    { id: 2, index: 1, pinned: false, url: "https://left.test" },
    { id: 3, index: 2, pinned: false, url: "https://active.test", active: true },
    { id: 4, index: 3, pinned: false, url: "https://right.test" }
  ]
  function api() {
    const removed = []
    return { removed, tabs: { query: async () => tabs, remove: async ids => removed.push(ids) } }
  }
  const left = api()
  assert.deepEqual(await menu.closeRelativeTabs(left, "left"), { closed: 1 })
  assert.deepEqual(left.removed, [[2]])

  const right = api()
  assert.deepEqual(await menu.closeRelativeTabs(right, "right"), { closed: 1 })
  assert.deepEqual(right.removed, [[4]])

  const other = api()
  assert.deepEqual(await menu.closeRelativeTabs(other, "other"), { closed: 3 })
  assert.deepEqual(other.removed, [[1, 2, 4]])

  const otherIgnoringPinned = api()
  assert.deepEqual(await menu.closeRelativeTabs(otherIgnoringPinned, "other", { "ignore-pinned-tabs": "true" }), { closed: 2 })
  assert.deepEqual(otherIgnoringPinned.removed, [[2, 4]])
})

test("shortcut settings are served from the cache and refreshed when it expires or is invalidated", async () => {
  const stored = {}
  const removed = []
  const requests = []
  const api = {
    storage: {
      local: {
        get: async keys => Object.fromEntries(keys.filter(key => key in stored).map(key => [key, stored[key]])),
        set: async values => Object.assign(stored, values),
        remove: async keys => { removed.push(keys); for (const key of keys) delete stored[key] }
      }
    }
  }
  const client = {
    request: async (method, params) => { requests.push(params.name); return { value: params.name === "shift-shortcuts" ? "true" : "" } }
  }
  const context = { api, client, controller: {} }

  const first = await menu.cachedSettings(context)
  assert.equal(first["shift-shortcuts"], "true")
  assert.ok(requests.includes("ignore-pinned-tabs"))
  const fetched = requests.length

  const second = await menu.cachedSettings(context)
  assert.deepEqual(second, first)
  assert.equal(requests.length, fetched)

  stored[menu.SETTINGS_CACHED_AT_KEY] = Date.now() - menu.SETTINGS_MAX_AGE_MS - 1
  await menu.cachedSettings(context)
  assert.equal(requests.length, fetched * 2)

  await menu.invalidateSettings(api)
  assert.deepEqual(removed, [[menu.SETTINGS_CACHED_AT_KEY]])
  await menu.cachedSettings(context)
  assert.equal(requests.length, fetched * 3)
})

test("menu telemetry accepts only the two rollout paths", async () => {
  const calls = []
  const client = { request: async (method, params) => { calls.push({ method, params }); return {} } }
  await menu.recordMenu(client, "native")
  await menu.recordMenu(client, "fallback")
  await menu.recordMenu(client, "popup")
  assert.deepEqual(calls, [
    { method: "diagnostics.safariMenu", params: { menu: "native" } },
    { method: "diagnostics.safariMenu", params: { menu: "fallback" } }
  ])
})

test("open tabs belong to the switcher: the menu neither sends them nor activates one", async () => {
  const sent = []
  const updated = []
  nativeResponder = async message => {
    sent.push(message)
    return message.op === "ui.menu"
      ? { shown: true, chosen: { action: "activateTab", tabId: 2 } }
      : { available: true }
  }
  const api = {
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: {
      query: async () => [{ id: 1, url: "https://a.test", active: true }, { id: 2, url: "https://b.test" }],
      update: async (...args) => updated.push(args)
    },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  }
  try {
    await assert.rejects(
      menu.show({ api, client: { request: async () => ({ sessions: [] }) }, controller: {} }, {}),
      error => error.code === "unsupported_menu_action"
    )
    const request = sent.find(message => message.op === "ui.menu")
    assert.equal("tabs" in request, false)
    assert.deepEqual(updated, [])
  } finally {
    nativeResponder = null
  }
})

test("the menu asks for its own slice of the library and stamps the click", async () => {
  const requests = []
  const sent = []
  nativeResponder = async message => {
    sent.push(message)
    return message.op === "ui.menu" ? { shown: true, chosen: null } : { available: true }
  }
  const api = {
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  }
  const client = {
    request: async (method, params) => {
      requests.push([method, params])
      return { sessions: [{ uuid: "recent" }] }
    }
  }
  try {
    const before = Date.now()
    await menu.show({ api, client, controller: {} }, {}, before)
    assert.deepEqual(requests.filter(([method]) => method.startsWith("sessions.")), [
      ["sessions.listRecent", { limit: menu.MENU_RECENT_LIMIT }]
    ])
    const request = sent.find(message => message.op === "ui.menu")
    assert.deepEqual(request.sessions, [{ uuid: "recent" }])
    assert.equal(request.clickedAt, before)
    assert.ok(request.sentAt >= before)

    // A host too old to know the method still gets the menu, from the whole list.
    requests.length = 0
    client.request = async (method, params) => {
      requests.push([method, params])
      if (method === "sessions.listRecent") {
        throw Object.assign(new Error("old host"), { code: "unsupported_method" })
      }
      return { sessions: [{ uuid: "everything" }] }
    }
    await menu.show({ api, client, controller: {} }, {})
    assert.deepEqual(
      requests.map(([method]) => method).filter(method => method.startsWith("sessions.")),
      ["sessions.listRecent", "sessions.list"]
    )
    assert.deepEqual(sent.at(-1).sessions, [{ uuid: "everything" }])
  } finally {
    nativeResponder = null
  }
})

test("a click the handler declined is neither a failure nor a fallback", async () => {
  const popups = []
  const warnings = []
  let listener
  const api = {
    action: {
      setPopup: async value => popups.push(value),
      onClicked: { addListener: value => { listener = value } }
    },
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  }
  const client = { request: async () => ({ sessions: [] }) }
  menu.install({ api, client, controller: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  popups.length = 0
  const warn = console.warn
  console.warn = (...args) => warnings.push(args)
  nativeResponder = async message => message.op === "ui.menu"
    ? { shown: false, error: { code: "menu_stale", message: "too old" } }
    : { available: true }
  try {
    await listener({})
    nativeResponder = async message => message.op === "ui.menu"
      ? { shown: false, error: { code: "menu_busy", message: "open" } }
      : { available: true }
    await listener({})
    assert.deepEqual(popups, [])
    assert.deepEqual(warnings, [])
  } finally {
    console.warn = warn
    nativeResponder = null
  }
})

test("a second click while the menu is being served does not queue another menu", async () => {
  const sent = []
  let release
  const opened = new Promise(resolve => { release = resolve })
  nativeResponder = async message => {
    sent.push(message)
    if (message.op !== "ui.menu") return { available: true }
    await opened
    return { shown: true, chosen: null }
  }
  let listener
  const api = {
    action: { setPopup: async () => {}, onClicked: { addListener: value => { listener = value } } },
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  }
  const client = { request: async () => ({ sessions: [] }) }
  menu.install({ api, client, controller: {} })
  try {
    const first = listener({})
    await new Promise(resolve => setTimeout(resolve, 0))
    const second = listener({})
    assert.equal(second, first)
    release()
    await Promise.all([first, second])
    assert.equal(sent.filter(message => message.op === "ui.menu").length, 1)

    // Once the menu has closed the next click is served again.
    await listener({})
    assert.equal(sent.filter(message => message.op === "ui.menu").length, 2)
  } finally {
    nativeResponder = null
  }
})

test("a transport failure re-probes the handler before handing over the popup", async () => {
  const popups = []
  const results = []
  let listener
  const api = {
    action: {
      setPopup: async value => popups.push(value),
      onClicked: { addListener: value => { listener = value } }
    },
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [] },
    storage: {
      local: {
        get: async () => ({}),
        set: async values => {
          if ("tabspace-safari-menu-last-result" in values) results.push(values["tabspace-safari-menu-last-result"])
        }
      }
    }
  }
  const client = { request: async () => ({ sessions: [] }) }
  menu.install({ api, client, controller: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  popups.length = 0
  const warn = console.warn
  console.warn = () => {}
  try {
    // The handler process was replaced mid-click (native.js reports the
    // rejected sendNativeMessage as a transport failure); the probe relaunches it.
    const gone = () => Object.assign(new Error("Could not find specified service"), { code: "native_transport_failed" })
    nativeResponder = async message => {
      if (message.op === "ui.menu") throw gone()
      return { available: true }
    }
    await listener({})
    assert.deepEqual(popups, [{ popup: "" }])
    assert.equal(results.includes("menu_fallback"), false)

    // Nothing answers the probe either: the popup takes over.
    popups.length = 0
    nativeResponder = async () => { throw gone() }
    await listener({})
    assert.deepEqual(popups, [{ popup: menu.FALLBACK_POPUP }])
    assert.equal(results.at(-1), "menu_fallback")
  } finally {
    console.warn = warn
    nativeResponder = null
  }
})

test("action listener returns the native-menu workflow promise", async () => {
  let listener
  const api = {
    action: {
      setPopup: async () => {},
      onClicked: { addListener: value => { listener = value } }
    },
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  }
  const client = { request: async method => method === "sessions.listRecent" ? { sessions: [] } : { value: "" } }
  menu.install({ api, client, controller: {} })

  assert.equal(typeof listener, "function")
  const workflow = listener({})
  assert.equal(typeof workflow.then, "function")
  await workflow
})

test("recycles the possibly stale WebSocket before performing a menu action", async () => {
  let closed = false
  nativeResponder = async message => message.op === "ui.menu"
    ? { shown: true, chosen: { action: "save", closeTabs: true } }
    : { available: true }
  const api = {
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  }
  const client = {
    request: async () => ({ sessions: [] }),
    close: () => { closed = true }
  }
  const controller = {
    saveTabIds: async () => {
      assert.equal(closed, true)
      return { savedCount: 1 }
    }
  }

  try {
    const result = await menu.show({ api, client, controller }, {})
    assert.equal(result.result.savedCount, 1)
  } finally {
    nativeResponder = null
  }
})

test("a slow library does not hold the menu shut; the last slice opens it instead", async () => {
  const stored = { "tabspace-safari-menu-sessions-v1": [{ uuid: "cached", title: "Cached" }] }
  const api = {
    storage: {
      local: {
        get: async keys => Object.fromEntries(keys.filter(key => key in stored).map(key => [key, stored[key]])),
        set: async values => Object.assign(stored, values)
      }
    }
  }
  let release
  const slow = new Promise(resolve => { release = resolve })
  const slowClient = { request: async () => { await slow; return { sessions: [{ uuid: "fresh" }] } } }

  const opened = await menu.menuSessions({ api, client: slowClient })
  assert.deepEqual(opened.map(session => session.uuid), ["cached"])

  // The request was not abandoned: it refreshes the slice for the next click.
  release()
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.deepEqual(
    stored["tabspace-safari-menu-sessions-v1"].map(session => session.uuid),
    ["fresh"]
  )

  const fastClient = { request: async () => ({ sessions: [{ uuid: "now" }] }) }
  assert.deepEqual(
    (await menu.menuSessions({ api, client: fastClient })).map(session => session.uuid),
    ["now"]
  )
})

test("a library that cannot be read falls back to the last slice, then to nothing", async () => {
  const stored = {}
  const api = {
    storage: {
      local: {
        get: async keys => Object.fromEntries(keys.filter(key => key in stored).map(key => [key, stored[key]])),
        set: async values => Object.assign(stored, values)
      }
    }
  }
  const failing = { request: async () => { throw Object.assign(new Error("cold"), { code: "internal_error" }) } }
  nativeResponder = async () => ({ ok: false, error: { code: "internal_error", message: "cold" } })
  try {
    assert.deepEqual(await menu.menuSessions({ api, client: failing }), [])
    stored["tabspace-safari-menu-sessions-v1"] = [{ uuid: "cached" }]
    assert.deepEqual(
      (await menu.menuSessions({ api, client: failing })).map(session => session.uuid),
      ["cached"]
    )
  } finally {
    nativeResponder = null
  }
})

test("restore uses bounded concurrency and opens the first URL active", async () => {
  let active = 0
  let peak = 0
  const created = []
  const api = {
    tabs: {
      create: async properties => {
        active += 1
        peak = Math.max(peak, active)
        created.push(properties)
        await new Promise(resolve => setTimeout(resolve, 1))
        active -= 1
      }
    }
  }
  assert.deepEqual(await menu.restoreUrls(api, ["https://a.test", "https://b.test", "https://c.test"], 2), {
    restoredCount: 3
  })
  assert.equal(peak, 2)
  assert.deepEqual(created.map(item => item.active), [true, false, false])
})

function memoryLocal(stored) {
  return {
    get: async keys => Object.fromEntries(keys.filter(key => key in stored).map(key => [key, stored[key]])),
    set: async values => { Object.assign(stored, values) },
    remove: async keys => { for (const key of keys) delete stored[key] }
  }
}

const helperDown = {
  request: async () => { throw Object.assign(new Error("offline"), { code: "helper_unavailable" }) }
}

test("a settings refresh through the native handler sends no trace messages", async () => {
  nativeCalls.length = 0
  const stored = {}
  const settings = await menu.readSettings({ api: { storage: { local: memoryLocal(stored) } }, client: helperDown })
  assert.equal(Object.keys(settings).length, 7)
  assert.equal(nativeCalls.filter(call => call.op === "bridge.command").length, 7)
  assert.equal(nativeCalls.filter(call => call.op === "diagnostics.trace").length, 0)
})

test("a failed refresh keeps the last settings read in force", async () => {
  const stored = {
    [menu.SETTINGS_CACHE_KEY]: { "disable-shortcuts": "true" },
    [menu.SETTINGS_CACHED_AT_KEY]: Date.now() - menu.SETTINGS_MAX_AGE_MS - 1
  }
  const context = { api: { storage: { local: memoryLocal(stored) } }, client: helperDown, controller: {} }
  nativeResponder = async message => {
    if (message.op === "bridge.command") throw Object.assign(new Error("paused"), { code: "native_unresponsive" })
    return { ok: true }
  }
  try {
    assert.deepEqual(await menu.cachedSettings(context), { "disable-shortcuts": "true" })
    // With nothing read before, the failure is the caller's to handle.
    delete stored[menu.SETTINGS_CACHE_KEY]
    await assert.rejects(menu.cachedSettings(context), error => error.code === "native_unresponsive")
  } finally {
    nativeResponder = null
  }
})

test("ai commands get a native deadline long enough for the service to answer", async () => {
  nativeCalls.length = 0
  nativeOptions.length = 0
  await menu.requestWithFallback(helperDown, "ai.enhance", { uuid: "a" })
  await menu.requestWithFallback(helperDown, "sessions.list", {})
  const commands = nativeCalls
    .map((call, index) => ({ call, options: nativeOptions[index] }))
    .filter(entry => entry.call.op === "bridge.command")
  assert.deepEqual(commands.map(entry => entry.call.command), ["ai.enhance", "sessions.list"])
  assert.deepEqual(commands[0].options, { timeoutMs: menu.AI_NATIVE_TIMEOUT_MS })
  assert.equal(commands[1].options, undefined)
})

test("a positive probe is reused within its day and version; anything else asks again", async () => {
  const stored = {}
  const popups = []
  let version = "1.5.0"
  const api = {
    action: { setPopup: async value => popups.push(value) },
    runtime: { getManifest: () => ({ version }) },
    storage: { local: memoryLocal(stored) }
  }
  const probes = () => nativeCalls.filter(call => call.op === "ui.probe").length
  nativeCalls.length = 0

  assert.equal(await menu.probe(api), true)
  assert.equal(await menu.probe(api), true)
  assert.equal(probes(), 1)
  assert.deepEqual(popups, [{ popup: "" }, { popup: "" }])

  assert.equal(await menu.probe(api, { force: true }), true)
  assert.equal(probes(), 2)
  version = "1.6.0"
  await menu.probe(api)
  assert.equal(probes(), 3)
  stored[menu.PROBE_CACHE_KEY].at = Date.now() - menu.PROBE_MAX_AGE_MS - 1
  await menu.probe(api)
  assert.equal(probes(), 4)

  // A handler that stops answering is asked again at the next start.
  nativeResponder = async () => { throw Object.assign(new Error("paused"), { code: "native_unresponsive" }) }
  try {
    assert.equal(await menu.probe(api, { force: true }), false)
    assert.equal(menu.PROBE_CACHE_KEY in stored, false)
    assert.deepEqual(popups.at(-1), { popup: menu.FALLBACK_POPUP })
  } finally {
    nativeResponder = null
  }
})

test("a paused native handler counts as a menu that could not appear", () => {
  assert.equal(menu.isMenuUnavailableError({ code: "native_unresponsive" }), true)
  assert.equal(menu.isMenuDrawFailure({ code: "native_unresponsive" }), false)
})

test("a new Safari session or extension version lifts the native pause", () => {
  const listeners = {}
  const api = {
    runtime: {
      onStartup: { addListener: listener => { listeners.startup = listener } },
      onInstalled: { addListener: listener => { listeners.installed = listener } }
    },
    action: { setPopup: async () => {} },
    storage: { local: memoryLocal({}) }
  }
  menu.install({ api, client: helperDown, controller: {} })
  const before = nativeResets
  listeners.startup()
  listeners.installed()
  assert.equal(nativeResets, before + 2)
})

function menuSaveApi(stored = {}, contextMenuCalls = []) {
  return {
    windows: { getCurrent: async () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    tabs: { query: async () => [{ id: 7, url: "https://a.test", active: true }] },
    contextMenus: {
      removeAll: async () => { contextMenuCalls.push("removeAll") },
      create: async item => { contextMenuCalls.push(item.id) }
    },
    storage: {
      local: {
        get: async keys => Object.fromEntries([].concat(keys).filter(key => key in stored).map(key => [key, stored[key]])),
        set: async values => Object.assign(stored, values),
        remove: async keys => { for (const key of keys) delete stored[key] }
      }
    }
  }
}

test("a menu save opens the dashboard only when the handler says so; an older handler's always does", async () => {
  const saves = []
  const controller = { saveTabIds: async (ids, options) => { saves.push(options); return { savedCount: ids.length } } }
  const client = { request: async () => ({ sessions: [] }) }
  try {
    for (const chosen of [
      { action: "save", closeTabs: true, openDashboard: false, sessionUuid: "s-1" },
      { action: "saveCurrent", openDashboard: false },
      { action: "save", closeTabs: false }
    ]) {
      nativeResponder = async message => message.op === "ui.menu" ? { shown: true, chosen } : { available: true }
      await menu.show({ api: menuSaveApi(), client, controller }, {})
    }
  } finally {
    nativeResponder = null
  }
  assert.deepEqual(saves.map(options => options.openDashboardAfterSave), [false, false, true])
  assert.equal(saves[0].destinationSessionUuid, "s-1")
})

test("shortcut and context-menu saves follow open-dashboard-after-save", async () => {
  for (const [value, expected] of [["false", false], ["true", true], ["", true]]) {
    const saves = []
    const client = {
      request: async (method, params) => ({ value: params.name === menu.OPEN_DASHBOARD_AFTER_SAVE ? value : "" })
    }
    const controller = { saveTabIds: async (ids, options) => { saves.push(options); return {} } }
    const context = { api: menuSaveApi(), client, controller }
    await menu.performCommand("SaveTabs", {}, context)
    await menu.performCommand("SaveCurrentPageToTabSpace", {}, context)
    assert.deepEqual(saves.map(options => options.openDashboardAfterSave), [expected, expected], `value "${value}"`)
  }

  // Settings that cannot be read keep the old behaviour rather than fail the save.
  const saves = []
  const down = { request: async () => { throw Object.assign(new Error("store is loading"), { code: "internal_error" }) } }
  const controller = { saveTabIds: async (ids, options) => { saves.push(options); return {} } }
  await menu.performCommand("SaveCurrentTab", {}, { api: menuSaveApi(), client: down, controller })
  assert.equal(saves[0].openDashboardAfterSave, true)
})

test("settings changed in the menu drop the cached copy and rebuild the page context menu", async () => {
  const stored = {
    [menu.SETTINGS_CACHE_KEY]: { "disable-context-menus": "" },
    [menu.SETTINGS_CACHED_AT_KEY]: Date.now()
  }
  const contextMenuCalls = []
  const client = {
    request: async (method, params) => method === "settings.get"
      ? { value: params.name === "disable-context-menus" ? "true" : "" }
      : { sessions: [] }
  }
  try {
    nativeResponder = async message => message.op === "ui.menu"
      ? { shown: true, chosen: null, settingsChanged: true }
      : { available: true }
    await menu.show({ api: menuSaveApi(stored, contextMenuCalls), client, controller: {} }, {})
  } finally {
    nativeResponder = null
  }
  assert.equal(stored[menu.SETTINGS_CACHE_KEY]["disable-context-menus"], "true")
  // The menu's own library refresh may rebuild first; the last word is the
  // settings change, and it leaves no item behind.
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(contextMenuCalls.at(-1), "removeAll")

  // A menu that changed nothing leaves the cache and the context menu alone.
  contextMenuCalls.length = 0
  const cachedAt = stored[menu.SETTINGS_CACHED_AT_KEY]
  try {
    nativeResponder = async message => message.op === "ui.menu" ? { shown: true, chosen: null } : { available: true }
    await menu.show({ api: menuSaveApi(stored, contextMenuCalls), client, controller: {} }, {})
  } finally {
    nativeResponder = null
  }
  assert.equal(stored[menu.SETTINGS_CACHED_AT_KEY], cachedAt)
  assert.deepEqual(contextMenuCalls, [])
})

test("a helper that does not know a setting yet reads it as unset; the other settings still refresh", async () => {
  const stored = {}
  const client = {
    socket: { readyState: 1 },
    request: async (method, params) => {
      if (params.name === menu.OPEN_DASHBOARD_AFTER_SAVE) {
        throw Object.assign(new Error("unknown"), { code: "invalid_setting" })
      }
      return { value: params.name === "shift-shortcuts" ? "true" : "" }
    }
  }
  const settings = await menu.readSettings({ api: { storage: { local: memoryLocal(stored) } }, client })
  assert.equal(settings["shift-shortcuts"], "true")
  assert.equal(settings[menu.OPEN_DASHBOARD_AFTER_SAVE], "")
})

test("restoreWindows opens each list as a window of its own, in order", async () => {
  const created = []
  const api = {
    windows: { create: async properties => { created.push(properties); return { id: created.length } } },
    tabs: { create: async () => { throw new Error("not expected") } }
  }
  assert.deepEqual(await menu.restoreWindows(api, [["https://a.test", "https://b.test"], [], ["https://c.test"]]), {
    restoredCount: 3
  })
  assert.deepEqual(created, [
    { url: ["https://a.test", "https://b.test"], focused: true },
    { url: ["https://c.test"], focused: true }
  ])
})

function contextMenuApi(stored = {}) {
  const items = []
  return {
    items,
    tabs: { query: async () => [{ id: 7, url: "https://a.test", active: true }] },
    i18n: { getMessage: key => ({ contextSaveLink: "保存链接" })[key] || "" },
    contextMenus: {
      removeAll: async () => { items.length = 0 },
      create: async item => {
        if (items.some(existing => existing.id === item.id)) throw new Error(`duplicate ${item.id}`)
        items.push(item)
      }
    },
    storage: { local: memoryLocal(stored) }
  }
}

const tagged = (uuid, title, tags = []) => ({ uuid, title, sites: [{ title: `${uuid} page`, url: "https://x.test" }], tags: tags.map(name => ({ name })) })

test("the page context menu lists favorites, then recent sessions, never Trash", async () => {
  const api = contextMenuApi()
  const sessions = [
    tagged("r1", "Research"),
    tagged("t1", "Gone", ["@Trash"]),
    tagged("f1", "Reading", ["@Favorite"]),
    tagged("r2", ""),
    ...Array.from({ length: 12 }, (_, index) => tagged(`n${index}`, "x".repeat(80)))
  ]
  await menu.syncContextMenus(api, { "disable-context-menus": "" }, sessions)
  const ids = api.items.map(item => item.id)
  assert.deepEqual(ids.slice(0, 3), ["SaveCurrentPageToTabSpace", "SaveAllPagesToTabSpace", "SaveLinkToTabSpace"])
  // Localized where a translation exists, English otherwise.
  assert.equal(api.items[2].title, "保存链接")
  assert.equal(api.items[0].title, "Save Current Page")
  assert.deepEqual(api.items[2].contexts, ["link"])
  const pageChildren = api.items.filter(item => item.parentId === "SaveCurrentPageToTabSpaceSession")
  assert.deepEqual(pageChildren.slice(0, 4).map(item => item.id.split(":")[1]), ["f1", "separator-1", "r1", "r2"])
  // Ten recent sessions after the favorites; the untitled one is named by its first page.
  assert.equal(pageChildren.filter(item => item.type !== "separator").length, 11)
  assert.equal(pageChildren[3].title, "r2 page")
  // Save All Pages To lists the same sessions, on pages only.
  const allChildren = api.items.filter(item => item.parentId === "SaveAllPagesToTabSpaceSession")
  assert.deepEqual(allChildren.map(item => item.id.split(":")[1]), pageChildren.map(item => item.id.split(":")[1]))
  assert.ok(allChildren.every(item => item.contexts[0] === "page"))
  assert.deepEqual(api.items.filter(item => !item.parentId).map(item => item.id), [
    "SaveCurrentPageToTabSpace", "SaveAllPagesToTabSpace", "SaveLinkToTabSpace",
    "SaveCurrentPageToTabSpaceSession", "SaveAllPagesToTabSpaceSession", "SaveLinkToTabSpaceSession"
  ])
  assert.ok(pageChildren.at(-1).title.length <= 60)
  assert.equal(ids.includes("SaveCurrentPageToTabSpaceSession:t1"), false)
  assert.ok(api.items.filter(item => item.parentId === "SaveLinkToTabSpaceSession").every(item => item.contexts[0] === "link"))

  // No library yet: only the one-click items.
  const empty = contextMenuApi()
  await menu.syncContextMenus(empty, { "disable-context-menus": "" }, [])
  assert.equal(empty.items.length, 3)
  // Disabled: nothing.
  await menu.syncContextMenus(empty, { "disable-context-menus": "true" }, sessions)
  assert.equal(empty.items.length, 0)
})

test("the page context menu lists pinned sessions first in each section", async () => {
  const api = contextMenuApi()
  const sessions = [
    tagged("r1", "Recent"),
    tagged("p1", "Pinned", ["@pinned"]),
    tagged("f1", "Favorite", ["@Favorite"]),
    tagged("pf", "Pinned favorite", ["@Favorite", "@Pinned"]),
    tagged("pt", "Pinned in Trash", ["@Pinned", "@Trash"])
  ]
  await menu.syncContextMenus(api, {}, sessions)
  const pageChildren = api.items.filter(item => item.parentId === "SaveCurrentPageToTabSpaceSession")
  assert.deepEqual(pageChildren.map(item => item.id.split(":")[1]), ["pf", "f1", "separator-1", "p1", "r1"])
})

test("overlapping context-menu builds never create an item twice", async () => {
  const api = contextMenuApi()
  const sessions = [tagged("r1", "A"), tagged("r2", "B")]
  await Promise.all([
    menu.syncContextMenus(api, {}, sessions),
    menu.syncContextMenus(api, {}, sessions.slice(1)),
    menu.syncContextMenus(api, {}, sessions)
  ])
  assert.equal(new Set(api.items.map(item => item.id)).size, api.items.length)
  assert.ok(api.items.some(item => item.id === "SaveCurrentPageToTabSpaceSession:r1"))
})

test("context-menu saves reach the chosen session, and a stale one becomes a new session", async () => {
  const stored = {
    [menu.SETTINGS_CACHE_KEY]: { [menu.OPEN_DASHBOARD_AFTER_SAVE]: "false" },
    [menu.SETTINGS_CACHED_AT_KEY]: Date.now()
  }
  const pageSaves = []
  const linkSaves = []
  const controller = {
    saveTabIds: async (ids, options) => { pageSaves.push({ ids, options }); return {} },
    saveSites: async (sites, options) => {
      linkSaves.push({ sites, options })
      if (options.destinationSessionUuid === "gone") throw Object.assign(new Error("gone"), { code: "session_not_found" })
      return {}
    }
  }
  const client = { request: async () => ({ sessions: [] }) }
  const context = { api: contextMenuApi(stored), client, controller }

  await menu.performContextMenuClick({ menuItemId: "SaveCurrentPageToTabSpaceSession:s-1" }, context)
  assert.deepEqual(pageSaves[0].ids, [7])
  assert.equal(pageSaves[0].options.destinationSessionUuid, "s-1")
  assert.equal(pageSaves[0].options.openDashboardAfterSave, false)
  await menu.performContextMenuClick({ menuItemId: "SaveCurrentPageToTabSpace" }, context)
  assert.equal(pageSaves[1].options.destinationSessionUuid, "")
  await menu.performContextMenuClick({ menuItemId: "SaveAllPagesToTabSpaceSession:s-2" }, context)
  assert.equal(pageSaves[2].options.destinationSessionUuid, "s-2")
  assert.equal(pageSaves[2].options.closeTabsAfterSave, true)
  // A separator that reaches the listener saves nothing.
  assert.equal(await menu.performContextMenuClick({ menuItemId: "SaveAllPagesToTabSpaceSession:separator-1" }, context), null)
  assert.equal(pageSaves.length, 3)

  await menu.performContextMenuClick({ menuItemId: "SaveLinkToTabSpace", linkUrl: "https://b.test/", linkText: " B " }, context)
  assert.deepEqual(linkSaves[0].sites, [{ title: "B", url: "https://b.test/" }])
  assert.equal(linkSaves[0].options.destinationSessionUuid, "")
  assert.equal(linkSaves[0].options.openDashboardAfterSave, false)

  await menu.performContextMenuClick({ menuItemId: "SaveLinkToTabSpaceSession:gone", linkUrl: "https://c.test/" }, context)
  assert.deepEqual(linkSaves.slice(1).map(save => save.options.destinationSessionUuid), ["gone", ""])
  assert.deepEqual(linkSaves[2].sites, [{ title: "https://c.test/", url: "https://c.test/" }])

  // Any other failure is not retried.
  controller.saveSites = async () => { throw Object.assign(new Error("limit"), { code: "session_limit_reached" }) }
  await assert.rejects(menu.performContextMenuClick({ menuItemId: "SaveLinkToTabSpaceSession:s-1", linkUrl: "https://c.test/" }, context),
    error => error.code === "session_limit_reached")
  assert.equal(await menu.performContextMenuClick({ menuItemId: "SomethingElse" }, context), null)
})

test("the toolbar menu's fresh slice rebuilds the context menu only when its list changed", async () => {
  // A refresh scheduled by an earlier test runs first; the last build is shared.
  await new Promise(resolve => setTimeout(resolve, 20))
  const stored = {
    [menu.SETTINGS_CACHE_KEY]: { "disable-context-menus": "" },
    [menu.SETTINGS_CACHED_AT_KEY]: Date.now()
  }
  const api = contextMenuApi(stored)
  let removeAlls = 0
  const removeAll = api.contextMenus.removeAll
  api.contextMenus.removeAll = async () => { removeAlls += 1; return removeAll() }
  let sessions = [tagged("r1", "A")]
  const client = { request: async () => ({ sessions }) }
  await menu.menuSessions({ api, client })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(removeAlls, 1)
  assert.ok(api.items.some(item => item.id === "SaveLinkToTabSpaceSession:r1"))
  await menu.menuSessions({ api, client })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(removeAlls, 1)
  sessions = [tagged("r1", "Renamed")]
  await menu.menuSessions({ api, client })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(removeAlls, 2)
  assert.equal(api.items.find(item => item.id === "SaveLinkToTabSpaceSession:r1").title, "Renamed")
})

test("each context-menu item waits for Safari to register the one before it", async () => {
  // Safari returns the id at once and registers the item later; a child whose
  // parent is not registered yet is refused, as Safari logs it.
  const registered = new Set()
  const errors = []
  const runtime = { lastError: undefined }
  const api = {
    runtime,
    contextMenus: {
      removeAll: callback => { setTimeout(() => { registered.clear(); callback() }, 1) },
      create: (item, callback) => {
        setTimeout(() => {
          if (item.parentId && !registered.has(item.parentId)) {
            errors.push(item.id)
            runtime.lastError = { message: "Invalid call to menus.create(). Parent menu item not found." }
          } else {
            registered.add(item.id)
          }
          callback()
          runtime.lastError = undefined
        }, 1)
        return item.id
      }
    },
    storage: { local: memoryLocal({}) }
  }
  await menu.syncContextMenus(api, {}, [tagged("f1", "A", ["@Favorite"]), tagged("r1", "B")])
  assert.deepEqual(errors, [])
  assert.ok(registered.has("SaveLinkToTabSpaceSession:r1"))
  assert.ok(registered.has("SaveCurrentPageToTabSpaceSession:separator-1"))
})
