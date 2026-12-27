const assert = require('node:assert/strict')
const test = require('node:test')

const background = require('../src/background.js')

// A tracker on fake storage, a fake clock and timers that only fire when the
// test says so.
function harness(options = {}) {
  const store = { ...(options.stored || {}) }
  let clock = options.clock || 1_000_000
  let tabs = options.tabs || []
  let queries = 0
  const timers = []
  const sent = []
  let failing = options.failing || null
  let reply = options.reply || (() => ({ archived: true }))
  let hanging = false
  let captured = 0
  const tracker = background.createArchiveTracker({
    storage: {
      async get(key) { return { [key]: store[key] } },
      async set(values) { Object.assign(store, JSON.parse(JSON.stringify(values))) }
    },
    queryTabs: async () => { queries += 1; return tabs },
    canReadTabs: options.canReadTabs,
    send: async payload => {
      if (hanging) return new Promise(() => {})
      if (failing) throw failing
      sent.push(payload)
      return reply(payload)
    },
    onCaptured: () => { captured += 1 },
    checkEnabled: options.checkEnabled,
    now: () => clock,
    setTimer: (callback, delay) => {
      const timer = { callback, at: clock + delay, done: false }
      timers.push(timer)
      return timer
    },
    clearTimer: timer => { if (timer) timer.done = true }
  })
  return {
    tracker,
    store,
    sent,
    setTabs(next) { tabs = next },
    fail(error) { failing = error },
    replyWith(next) { reply = next },
    get clock() { return clock },
    hang() { hanging = true },
    get captured() { return captured },
    get queries() { return queries },
    async advance(milliseconds) {
      // Let queued events run (and arm their timers) before time moves.
      await tracker.idle()
      clock += milliseconds
      for (const timer of timers) {
        if (!timer.done && timer.at <= clock) {
          timer.done = true
          timer.callback()
        }
      }
      await tracker.idle()
      await tracker.idle()
    }
  }
}

const tab = (id, windowId, path, extra = {}) =>
  ({ id, windowId, url: `https://example.com/${path}`, title: path, ...extra })

const titles = payload => payload.windows.map(window => window.pages.map(page => page.title))
const carried = payload => payload.windows.map(window => window.pages.map(page => page.carried))
const last = h => h.sent[h.sent.length - 1]
const MINUTE = 60_000

async function open(h, tabs) {
  h.setTabs(tabs)
  h.tracker.tabChanged()
  await h.advance(1000)
}

test('pages opened in a period stay once closed; earlier ones only while open', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a', { index: 0 }), tab(2, 10, 'b', { index: 1 })] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a', { index: 0 }), tab(2, 10, 'b', { index: 1 }), tab(3, 10, 'c', { index: 2 })])
  h.tracker.tabRemoved(3, { windowId: 10, isWindowClosing: false })
  h.tracker.tabRemoved(2, { windowId: 10, isWindowClosing: false })
  h.setTabs([tab(1, 10, 'a', { index: 0 })])
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a', 'c']])
  assert.deepEqual(carried(last(h)), [[true, false]])
  assert.equal(last(h).windows[0].closed, false)
})

test('thirty quiet minutes end a period; the next one carries what is still open', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a', { index: 0 })] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a', { index: 0 }), tab(2, 10, 'b', { index: 1 })])
  const openedB = h.clock
  await h.advance(3000)
  const first = last(h)
  assert.deepEqual(titles(first), [['a', 'b']])

  await h.advance(31 * MINUTE)
  await open(h, [tab(1, 10, 'a', { index: 0 }), tab(2, 10, 'b', { index: 1 }), tab(3, 10, 'c', { index: 2 })])
  await h.advance(3000)
  const ended = h.sent.filter(payload => payload.id === first.id)
  assert.equal(ended[ended.length - 1].endedAt, openedB, 'the first period ends at its last activity')
  const second = last(h)
  assert.notEqual(second.id, first.id)
  assert.deepEqual(titles(second), [['a', 'b', 'c']])
  assert.deepEqual(carried(second), [[true, true, false]])
})

test('switching tabs keeps a period going without adding pages', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  const first = last(h)
  for (let i = 0; i < 3; i += 1) {
    await h.advance(20 * MINUTE)
    h.tracker.activity()
  }
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b'), tab(3, 10, 'c')])
  await h.advance(3000)
  assert.equal(last(h).id, first.id)
  assert.deepEqual(titles(last(h)), [['a', 'b', 'c']])
})

test('activity alone moves the end of the period, written within a minute', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  await h.advance(5 * MINUTE)
  h.tracker.activity()
  const at = h.clock
  await h.advance(3000)
  assert.notEqual(last(h).endedAt, at, 'not written at once')
  await h.advance(MINUTE)
  assert.equal(last(h).endedAt, at)
})

test('a closed window keeps the pages it had, earlier ones included', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a', { index: 0 }), tab(2, 10, 'b', { index: 1 }), tab(3, 11, 'c')] })
  await h.tracker.start(false)
  for (const id of [2, 1]) h.tracker.tabRemoved(id, { windowId: 10, isWindowClosing: true })
  h.tracker.windowRemoved(10)
  h.setTabs([tab(3, 11, 'c')])
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a', 'b'], ['c']])
  assert.deepEqual(last(h).windows.map(window => window.closed), [true, false])
})

test('a window whose tabs closed without tab events is closed from the period', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a'), tab(2, 10, 'b'), tab(3, 11, 'c')] })
  await h.tracker.start(false)
  h.tracker.windowRemoved(10)
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a', 'b'], ['c']])
  assert.equal(last(h).windows[0].closed, true)
})

test('a refresh that still lists a closed tab does not bring it back', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a'), tab(2, 10, 'b')] })
  await h.tracker.start(false)
  h.tracker.tabRemoved(2, { windowId: 10, isWindowClosing: false })
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a']])
})

test('a tab keeps its last address, and an earlier page that moves counts as new', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'x')])
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['x']])
  assert.deepEqual(carried(last(h)), [[false]])
})

test('a page moved to another window is filed under that window', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a'), tab(2, 10, 'b')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 11, 'b')])
  h.tracker.windowRemoved(10)
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a'], ['b']])
  assert.deepEqual(last(h).windows.map(window => window.closed), [true, false])
})

test('tabs Tab Space closes itself, pinned and private tabs are left out', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a'), tab(2, 10, 'p', { pinned: true }), tab(3, 12, 'i', { incognito: true })] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'p', { pinned: true }), tab(3, 12, 'i', { incognito: true }), tab(4, 10, 'd')])
  h.tracker.suppress([4])
  h.tracker.tabRemoved(4, { windowId: 10, isWindowClosing: false })
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a']])
})

test('a relaunch ends the last run\'s period as Safari quit and carries the restored tabs', async () => {
  const first = harness({ tabs: [tab(1, 10, 'a', { index: 0 }), tab(2, 10, 'b', { index: 1 })] })
  await first.tracker.start(false)
  await open(first, [tab(1, 10, 'a', { index: 0 }), tab(2, 10, 'b', { index: 1 }), tab(3, 10, 'c', { index: 2 })])
  // Quit before the write timer fired.
  const lastRun = JSON.parse(JSON.stringify(first.store['tabspace-archive-period']))

  const second = harness({ stored: first.store, clock: first.clock + 5 * MINUTE, tabs: [tab(9, 20, 'a')] })
  // An event from before `start` waits for it.
  second.tracker.tabRemoved(1, { windowId: 10, isWindowClosing: false })
  await second.tracker.start(true)
  assert.equal(second.sent[0].id, lastRun.id)
  assert.deepEqual(titles(second.sent[0]), [['a', 'b', 'c']])
  assert.equal(second.sent[0].windows[0].closed, true)

  // Restored windows arrive over a few seconds.
  await open(second, [tab(9, 20, 'a', { index: 0 }), tab(10, 20, 'b', { index: 1 })])
  await second.advance(20_000)
  await open(second, [tab(9, 20, 'a', { index: 0 }), tab(10, 20, 'b', { index: 1 }), tab(11, 20, 'd', { index: 2 })])
  await second.advance(3000)
  assert.notEqual(last(second).id, lastRun.id)
  assert.deepEqual(titles(last(second)), [['a', 'b', 'd']])
  assert.deepEqual(carried(last(second)), [[true, true, false]])
})

test('each window carries its key in the period', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a'), tab(2, 11, 'b')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 11, 'b'), tab(3, 11, 'c')])
  await h.advance(3000)
  assert.deepEqual(last(h).windows.map(window => window.windowId), ['10', '11'])
  const live = await h.tracker.live()
  assert.equal(live.id, last(h).id)
  assert.deepEqual(live.openWindowIds.sort(), ['10', '11'])
})

test('windows the library closes keep every page, earlier ones included', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a', { index: 0 }), tab(2, 11, 'b', { index: 0 })] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a', { index: 0 }), tab(3, 10, 'c', { index: 1 }), tab(2, 11, 'b', { index: 0 })])
  await h.advance(3000)
  const id = last(h).id

  const closing = await h.tracker.closeWindows(id, ['10', '99'])
  assert.deepEqual(closing.sort(), [1, 3])
  // The browser closes them one by one, as it does when the library's own
  // window stays open: a page from before the period is still kept.
  h.tracker.tabRemoved(1, { windowId: 10, isWindowClosing: false })
  h.tracker.tabRemoved(3, { windowId: 10, isWindowClosing: false })
  h.setTabs([tab(2, 11, 'b', { index: 0 })])
  await h.tracker.writeNow()
  assert.deepEqual(titles(last(h)), [['a', 'c'], ['b']])
  assert.deepEqual(carried(last(h)), [[true, false], [true]])
  assert.deepEqual(last(h).windows.map(window => window.closed), [true, false])
  assert.match(last(h).windows[0].windowId, /^10@/)
  assert.deepEqual((await h.tracker.live()).openWindowIds, ['11'])

  // Browsing on in the window that stayed open is a new window of the period.
  await open(h, [tab(4, 10, 'd', { index: 1 }), tab(2, 11, 'b', { index: 0 })])
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a', 'c'], ['b'], ['d']])
  assert.deepEqual(last(h).windows.map(window => window.windowId).slice(1), ['11', '10'])
})

test('only the period being recorded can be closed from the library', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  assert.deepEqual(await h.tracker.closeWindows('some-other-period', ['10']), [])
})

test('a closed window the library deletes leaves the period; an open one stays', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a'), tab(2, 11, 'b')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 11, 'b'), tab(3, 11, 'c')])
  h.tracker.windowRemoved(10)
  h.setTabs([tab(2, 11, 'b'), tab(3, 11, 'c')])
  await h.advance(3000)
  const id = last(h).id
  assert.deepEqual(titles(last(h)), [['a'], ['b', 'c']])

  await h.tracker.dropWindow(id, '11')
  await h.tracker.dropWindow(id, '10')
  assert.deepEqual(titles(last(h)), [['b', 'c']])
  await open(h, [tab(2, 11, 'b'), tab(3, 11, 'c'), tab(4, 11, 'd')])
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['b', 'c', 'd']])
})

test('a period the user deleted while it went on gives way to a new one', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  const deleted = last(h)
  assert.deepEqual(titles(deleted), [['a', 'b']])

  // The app has a and b, and the user deletes them. c is opened next, and
  // d is opened and closed again, before the app says the period is gone.
  h.replyWith(() => ({ archived: false, dismissed: true }))
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b'), tab(3, 10, 'c'), tab(4, 11, 'd')])
  h.tracker.tabRemoved(4, { windowId: 11, isWindowClosing: true })
  h.tracker.windowRemoved(11)
  h.setTabs([tab(1, 10, 'a'), tab(2, 10, 'b'), tab(3, 10, 'c')])
  await h.advance(3000)
  assert.equal(last(h).id, deleted.id)

  h.replyWith(() => ({ archived: true }))
  h.tracker.tabRemoved(2, { windowId: 10, isWindowClosing: false })
  h.tracker.tabRemoved(3, { windowId: 10, isWindowClosing: false })
  h.setTabs([tab(1, 10, 'a')])
  await h.advance(3000)
  assert.notEqual(last(h).id, deleted.id)
  // b went with the period it was filed in; c and d are new to the app.
  assert.deepEqual(titles(last(h)), [['a', 'c'], ['d']])
  assert.deepEqual(carried(last(h)), [[true, false], [false]])
  assert.deepEqual(last(h).windows.map(window => window.closed), [false, true])
})

test('a period filed by a retry and then deleted does not bring its closed pages back', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  h.fail(Object.assign(new Error('offline'), { code: 'bridge_unavailable' }))
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  h.tracker.tabRemoved(2, { windowId: 10, isWindowClosing: false })
  h.setTabs([tab(1, 10, 'a')])
  await h.advance(3000)
  h.fail(null)
  await h.tracker.retryOutbox()
  const deleted = last(h)
  assert.deepEqual(titles(deleted), [['a', 'b']])

  h.replyWith(payload => payload.id === deleted.id ? { archived: false, dismissed: true } : { archived: true })
  await open(h, [tab(1, 10, 'a'), tab(3, 10, 'c')])
  await h.advance(3000)
  await h.advance(3000)
  assert.notEqual(last(h).id, deleted.id)
  assert.deepEqual(titles(last(h)), [['a', 'c']])
})

test('a page closed just before the archive is cleared does not come back', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  const cleared = last(h)

  // c is opened and closed, and the archive is cleared before its write is due.
  await open(h, [tab(1, 10, 'a'), tab(3, 10, 'c')])
  h.tracker.tabRemoved(3, { windowId: 10, isWindowClosing: false })
  h.setTabs([tab(1, 10, 'a')])
  await h.tracker.writeNow()
  assert.deepEqual(titles(last(h)), [['a', 'b', 'c']])

  h.replyWith(payload => payload.id === cleared.id ? { archived: false, dismissed: true } : { archived: true })
  await open(h, [tab(1, 10, 'a'), tab(4, 10, 'd')])
  await h.advance(3000)
  await h.advance(3000)
  assert.notEqual(last(h).id, cleared.id)
  assert.deepEqual(titles(last(h)), [['a', 'd']])
})

test('pages opened after a deletion are kept when a pause ends the period first', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  const deleted = last(h)
  h.fail(Object.assign(new Error('offline'), { code: 'bridge_unavailable' }))
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b'), tab(3, 10, 'c')])
  h.tracker.tabRemoved(3, { windowId: 10, isWindowClosing: false })
  h.setTabs([tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  h.fail(null)
  h.replyWith(payload => payload.id === deleted.id ? { archived: false, dismissed: true } : { archived: true })
  await h.advance(31 * MINUTE)
  h.tracker.activity()
  await h.advance(3000)
  const ended = h.sent.filter(payload => payload.id !== deleted.id)
  assert.deepEqual(titles(ended[0]), [['a', 'b', 'c']])
  assert.deepEqual(carried(ended[0]), [[true, true, false]])
  assert.notEqual(last(h).id, ended[0].id)
})

test('a title that keeps changing neither holds refreshes off nor writes each time', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  h.setTabs([tab(1, 10, 'a'), tab(2, 10, 'b')])
  for (let i = 0; i < 12; i += 1) {
    h.tracker.tabChanged()
    await h.advance(900)
  }
  assert.deepEqual(last(h) && titles(last(h)), [['a', 'b']])

  const writes = h.sent.length
  for (let i = 0; i < 30; i += 1) {
    h.setTabs([tab(1, 10, 'a', { title: `a ${i}` }), tab(2, 10, 'b')])
    h.tracker.tabChanged()
    await h.advance(900)
  }
  assert.equal(h.sent.length, writes, 'titles alone wait for the minute write')
  await h.advance(MINUTE)
  assert.equal(h.sent.length, writes + 1)
  assert.deepEqual(titles(last(h)), [['a 29', 'b']])
})

test('a write the app could not take waits, one per period', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  h.fail(Object.assign(new Error('offline'), { code: 'bridge_unavailable' }))
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b'), tab(3, 10, 'c')])
  await h.advance(3000)
  assert.equal(h.store['tabspace-archive-outbox'].length, 1)
  assert.deepEqual(titles(h.store['tabspace-archive-outbox'][0]), [['a', 'b', 'c']])

  h.fail(null)
  await h.tracker.retryOutbox()
  assert.equal(h.sent.length, 1)
  assert.deepEqual(h.store['tabspace-archive-outbox'], [])
  assert.equal(h.captured, 1)
})

test('a waiting write is retried on tab changes, at most once a minute', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  h.fail(Object.assign(new Error('offline'), { code: 'bridge_unavailable' }))
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  h.fail(null)
  h.tracker.tabChanged()
  await h.advance(1000)
  assert.deepEqual(h.sent, [], 'too soon after the failed try')
  await h.advance(MINUTE)
  h.tracker.tabChanged()
  await h.advance(1000)
  assert.equal(h.sent.length, 1)
})

test('an app without the archive drops writes instead of hoarding them', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  h.fail(Object.assign(new Error('old app'), { code: 'unsupported_method' }))
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  assert.deepEqual(h.store['tabspace-archive-outbox'], [])
})

test('a write is put in the outbox before it is sent', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  h.hang()
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  h.advance(3000)
  for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.store['tabspace-archive-outbox'].length, 1)
})

test('maps the dashboard archive commands and answers', () => {
  assert.deepEqual(background.dashboardCommandToOperation({ cmd: 'ListArchive', beforeDay: '2026-11-01' }),
    { kind: 'native', method: 'archive.list', params: { beforeDay: '2026-11-01' } })
  assert.deepEqual(background.dashboardCommandToOperation({ cmd: 'DeleteArchiveEntries', ids: ['x', 3] }),
    { kind: 'native', method: 'archive.delete', params: { ids: ['x'] } })
  assert.deepEqual(background.dashboardCommandToOperation({ cmd: 'DeleteArchiveEntries', all: true }),
    { kind: 'native', method: 'archive.delete', params: { all: true, ids: [] } })
  const keep = background.dashboardCommandToOperation({ cmd: 'KeepArchiveEntry', id: 'x', title: 'T' })
  assert.deepEqual(keep, { kind: 'native', method: 'archive.keep', params: { id: 'x', title: 'T' } })
  const keepWindow = background.dashboardCommandToOperation(
    { cmd: 'KeepArchiveEntry', id: 'x', title: '', windowIndex: 1, windowId: '11' })
  assert.deepEqual(keepWindow,
    { kind: 'native', method: 'archive.keep', params: { id: 'x', title: '', windowIndex: 1, windowId: '11' } })
  assert.deepEqual(background.dashboardCommandToOperation(
    { cmd: 'DeleteArchiveWindow', id: 'x', windowIndex: -1, windowId: 3, query: 'swift' }),
  { kind: 'native', method: 'archive.deleteWindow', params: { id: 'x', query: 'swift' } })
  assert.deepEqual(background.dashboardCommandToOperation(
    { cmd: 'CloseArchiveWindows', id: 'x', windowIds: ['10', 11] }),
  { kind: 'archive-close', method: 'archive.close', params: { id: 'x', windowIds: ['10'] } })
  assert.deepEqual(background.dashboardMessagesFor(keepWindow, { sessions: [] }).pop(),
    { cmd: 'ArchiveKept', id: 'x', windowIndex: 1, ok: true })

  // A search rides along, trimmed, on every command that answers with a list.
  assert.deepEqual(background.dashboardCommandToOperation({ cmd: 'ListArchive', query: ' swift ' }),
    { kind: 'native', method: 'archive.list', params: { query: 'swift' } })
  assert.deepEqual(background.dashboardCommandToOperation({ cmd: 'ListArchive', query: '  ' }),
    { kind: 'native', method: 'archive.list', params: {} })
  assert.deepEqual(background.dashboardCommandToOperation({ cmd: 'DeleteArchiveEntries', ids: ['x'], query: 'swift' }),
    { kind: 'native', method: 'archive.delete', params: { ids: ['x'], query: 'swift' } })
  assert.deepEqual(background.dashboardCommandToOperation({ cmd: 'KeepArchiveEntry', id: 'x', title: '', query: 'swift' }),
    { kind: 'native', method: 'archive.keep', params: { id: 'x', title: '', query: 'swift' } })

  const archive = { entries: [], enabled: true }
  assert.deepEqual(background.dashboardMessagesFor({ method: 'archive.list' }, archive),
    [{ cmd: 'ReturnArchive', archive }])
  const messages = background.dashboardMessagesFor(keep, { sessions: [], archive })
  assert.deepEqual(messages.map(message => message.cmd), ['ReturnBookmarks', 'ReturnArchive', 'ArchiveKept'])
  assert.equal(messages[2].ok, true)
})

test('an archive change reaches open dashboards as ArchiveChanged', () => {
  assert.deepEqual(background.dashboardMessageForEvent({ event: 'archive.changed' }), { cmd: 'ArchiveChanged' })
})

test('the library closes a period\'s windows here and gets the list with what is still open', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a'), tab(2, 11, 'b')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 11, 'b'), tab(3, 11, 'c')])
  await h.advance(3000)
  const id = last(h).id
  const removed = []
  const requests = []
  const controller = background.createController({
    browserApi: {
      async removeTabs(ids) {
        removed.push(...ids)
        h.setTabs([tab(1, 10, 'a')])
      },
      async queryTabs() { return [tab(1, 10, 'a')] }
    },
    client: {
      async request(method, params) {
        requests.push([method, params])
        return { entries: [], enabled: true }
      }
    },
    archive: h.tracker
  })

  const answer = await controller.handleDashboard({ cmd: 'CloseArchiveWindows', id, windowIds: ['11'], query: 'b' })
  assert.deepEqual(removed.sort(), [2, 3])
  assert.deepEqual(titles(last(h)), [['a'], ['b', 'c']], 'written before the list is asked for')
  assert.deepEqual(last(h).windows.map(window => window.closed), [false, true])
  assert.deepEqual(requests, [['archive.list', { query: 'b' }]])
  assert.deepEqual(answer.messages, [{
    cmd: 'ReturnArchive',
    archive: { entries: [], enabled: true, live: { id, openWindowIds: ['10'] } }
  }])

  // A deleted window leaves the period before the app is asked.
  await controller.handleDashboard({ cmd: 'DeleteArchiveWindow', id, windowIndex: 1, windowId: last(h).windows[1].windowId })
  assert.deepEqual(titles(last(h)), [['a']])
  assert.equal(requests[requests.length - 1][0], 'archive.deleteWindow')
})

test('a one-tab window closes in Safari, and a tab that stays open is not called closed', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a'), tab(2, 11, 'b')] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a'), tab(2, 11, 'b', { index: 0 }), tab(3, 11, 'c', { index: 1 })])
  await h.advance(3000)
  const id = last(h).id
  let browserTabs = [tab(1, 10, 'a'), tab(2, 11, 'b', { index: 0 }), tab(3, 11, 'c', { index: 1 })]
  const stuck = new Set([1, 2])
  const controller = background.createController({
    browserApi: {
      // Safari takes a tab id but rejects an array of one.
      async removeTabs(target) {
        if (Array.isArray(target) && target.length === 1) throw new Error('Invalid call to tabs.remove()')
        const ids = [].concat(target).filter(tabId => !stuck.has(tabId))
        browserTabs = browserTabs.filter(item => !ids.includes(item.id))
        h.setTabs(browserTabs)
      },
      async queryTabs() { return browserTabs }
    },
    client: { async request() { return { entries: [], enabled: true } } },
    archive: h.tracker
  })

  // Its page refused to close: the window is still open, under its own key.
  let answer = await controller.handleDashboard({ cmd: 'CloseArchiveWindows', id, windowIds: ['10'] })
  assert.deepEqual(answer.messages[0].archive.live.openWindowIds.sort(), ['10', '11'])
  assert.deepEqual(last(h).windows.map(window => [window.windowId, window.closed]), [['10', false], ['11', false]])

  // Half of the other window closed: that half is kept as a closed window.
  answer = await controller.handleDashboard({ cmd: 'CloseArchiveWindows', id, windowIds: ['11'] })
  assert.deepEqual(answer.messages[0].archive.live.openWindowIds.sort(), ['10', '11'])
  assert.deepEqual(titles(last(h)), [['a'], ['c'], ['b']])
  assert.deepEqual(last(h).windows.map(window => window.closed), [false, true, false])

  stuck.clear()
  answer = await controller.handleDashboard({ cmd: 'CloseArchiveWindows', id, windowIds: ['10'] })
  assert.deepEqual(browserTabs.map(item => item.id), [2])
  assert.deepEqual(answer.messages[0].archive.live.openWindowIds, ['11'])
})

test('the library restores a period from several windows as several windows', async () => {
  assert.deepEqual(background.dashboardCommandToOperation({ cmd: 'RestoreArchiveWindows', windows: [[{ url: 'https://a.test' }], 'x'] }),
    { kind: 'browser', method: 'windows.restore', params: { windows: [[{ url: 'https://a.test' }]] } })

  const calls = []
  let nextWindow = 100
  const controller = background.createController({
    browserApi: {
      async createWindow(properties) {
        calls.push(['window', properties])
        return { id: nextWindow++ }
      }
    },
    client: { async request() { return {} } }
  })
  const answer = await controller.handleDashboard({
    cmd: 'RestoreArchiveWindows',
    windows: [
      [{ title: 'A', url: 'https://a.test/' }, { title: 'Settings', url: 'about:preferences' }, { title: 'B', url: 'https://b.test/' }],
      [],
      [{ title: 'C', url: 'https://c.test/' }]
    ]
  })
  assert.deepEqual(answer.messages, [])
  assert.deepEqual(answer.result, { restoredCount: 3 })
  assert.deepEqual(calls, [
    ['window', { url: ['https://a.test/', 'https://b.test/'], focused: true }],
    ['window', { url: ['https://c.test/'], focused: true }]
  ])
})

test('a page of a window still open switches to its tab, else opens anew', async () => {
  assert.deepEqual(background.dashboardCommandToOperation({ cmd: 'OpenArchivePage', url: 'https://a.test/', windowId: '7' }),
    { kind: 'browser', method: 'tabs.focusPage', params: { url: 'https://a.test/', windowId: 7 } })
  assert.equal(background.dashboardCommandToOperation({ cmd: 'OpenArchivePage', url: 'https://a.test/', windowId: '7@123' }).params.windowId, null)

  const calls = []
  const controller = background.createController({
    browserApi: {
      async queryTabs() {
        return [
          { id: 1, windowId: 3, url: 'https://a.test/' },
          { id: 2, windowId: 7, url: 'https://a.test/' },
          { id: 3, windowId: 7, url: 'https://b.test/' }
        ]
      },
      async updateWindow(id, properties) { calls.push(['window', id, properties]) },
      async updateTab(id, properties) { calls.push(['tab', id, properties]) },
      async createTab(properties) { calls.push(['create', properties]) }
    },
    client: { async request() { return {} } }
  })
  let answer = await controller.handleDashboard({ cmd: 'OpenArchivePage', url: 'https://a.test/', windowId: '7' })
  assert.deepEqual(answer.messages, [])
  assert.deepEqual(answer.result, { activated: true })
  assert.deepEqual(calls, [['window', 7, { state: 'normal', focused: true }], ['tab', 2, { active: true }]])

  calls.length = 0
  answer = await controller.handleDashboard({ cmd: 'OpenArchivePage', url: 'https://c.test/', windowId: '7' })
  assert.deepEqual(answer.result, { activated: false })
  assert.deepEqual(calls, [['create', { url: 'https://c.test/', active: true }]])
})

test('a browser that refuses a list of addresses gets the window filled tab by tab', async () => {
  const calls = []
  const controller = background.createController({
    browserApi: {
      async createWindow(properties) {
        if (Array.isArray(properties.url)) throw new Error('url must be a string')
        calls.push(['window', properties])
        return { id: 7 }
      },
      async createTab(properties) { calls.push(['tab', properties]) }
    },
    client: { async request() { return {} } }
  })
  await controller.restoreWindows([[{ url: 'https://a.test/' }, { url: 'https://b.test/' }]])
  assert.deepEqual(calls, [
    ['window', { url: 'https://a.test/', focused: true }],
    ['tab', { windowId: 7, url: 'https://b.test/', active: false }]
  ])
})

test('a period whose every page left it clears what the app has for it', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')] })
  await h.tracker.start(false)
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a']])
  const id = last(h).id
  h.tracker.tabRemoved(1, { windowId: 10, isWindowClosing: false })
  h.setTabs([])
  await h.advance(3000)
  assert.equal(last(h).id, id)
  assert.deepEqual(last(h).windows, [])
  const count = h.sent.length
  h.tracker.activity()
  await h.advance(MINUTE)
  assert.equal(h.sent.length, count, 'an empty period is cleared once')
  await open(h, [tab(2, 10, 'b')])
  await h.advance(3000)
  assert.equal(last(h).id, id)
  assert.deepEqual(titles(last(h)), [['b']])
})

test('a period that never had pages is not sent', async () => {
  const h = harness({ tabs: [] })
  await h.tracker.start(false)
  await open(h, [tab(1, 10, 'a', { pinned: true })])
  await h.advance(3000)
  assert.deepEqual(h.sent, [])
})

test('a first run keeps nothing until the user has turned auto-save on', async () => {
  let enabled = false
  const h = harness({ tabs: [tab(1, 10, 'a')], checkEnabled: async () => enabled })
  await h.tracker.start(true)
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  h.tracker.activity()
  h.tracker.tabRemoved(2, { windowId: 10, isWindowClosing: false })
  h.setTabs([tab(1, 10, 'a')])
  await h.advance(3 * MINUTE)
  assert.equal(h.queries, 0, 'no tab is read')
  assert.deepEqual(h.sent, [])
  assert.equal(h.store['tabspace-archive-period'], undefined)
  assert.equal(h.store['tabspace-archive-tabs'], undefined)

  enabled = true
  await h.tracker.setEnabled(true)
  await open(h, [tab(1, 10, 'a'), tab(3, 10, 'c')])
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a', 'c']])
  assert.deepEqual(carried(last(h)), [[true, false]])
})

test('auto-save turned off stops recording; turned back on, the time it was off stays out', async () => {
  let enabled = true
  let checks = 0
  const h = harness({ tabs: [tab(1, 10, 'a')], checkEnabled: async () => { checks += 1; return enabled } })
  await h.tracker.start(false)
  await h.advance(3000)
  const before = last(h).id
  enabled = false
  h.replyWith(() => ({ archived: false, disabled: true }))
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.advance(3000)
  assert.equal(h.store['tabspace-archive-period'], null)
  assert.deepEqual(h.store['tabspace-archive-outbox'], [])
  h.replyWith(() => ({ archived: true }))

  // Browsing while it is off: c opens and closes, b closes.
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b'), tab(3, 10, 'c')])
  h.tracker.tabRemoved(3, { windowId: 10, isWindowClosing: false })
  h.tracker.tabRemoved(2, { windowId: 10, isWindowClosing: false })
  h.setTabs([tab(1, 10, 'a')])
  await h.advance(3000)
  const sentWhileOff = h.sent.length
  assert.equal(h.store['tabspace-archive-period'], null)

  enabled = true
  await h.advance(MINUTE)
  await open(h, [tab(1, 10, 'a'), tab(4, 10, 'd')])
  await h.advance(3000)
  assert.ok(checks >= 1)
  assert.ok(h.sent.length > sentWhileOff)
  assert.notEqual(last(h).id, before)
  for (const payload of h.sent.slice(sentWhileOff)) {
    assert.ok(!payload.windows.some(window => window.pages.some(page => ['b', 'c'].includes(page.title))))
  }
  assert.deepEqual(titles(last(h)), [['a', 'd']])
  assert.deepEqual(carried(last(h)), [[true, true]], 'what was open when it came back on came from before')
})

test('the library turning auto-save off and on takes effect at once', async () => {
  const h = harness({ tabs: [tab(1, 10, 'a')], checkEnabled: async () => true })
  await h.tracker.start(false)
  await h.advance(3000)
  const count = h.sent.length
  await open(h, [tab(1, 10, 'a'), tab(2, 10, 'b')])
  await h.tracker.setEnabled(false)
  await h.advance(3000)
  assert.equal(h.sent.length, count, 'the pending write is dropped')
  await open(h, [tab(1, 10, 'a')])
  h.setTabs([tab(1, 10, 'a'), tab(3, 10, 'c')])
  await h.tracker.setEnabled(true)
  await h.advance(3000)
  assert.deepEqual(titles(last(h)), [['a', 'c']])
  assert.deepEqual(carried(last(h)), [[true, true]])
})

test('turning auto-save on without access to every website reads no tab', async () => {
  let access = true
  const h = harness({ tabs: [tab(1, 10, 'a')], canReadTabs: async () => access })
  await h.tracker.start(false)
  await h.tracker.setEnabled(false)
  access = false
  const queries = h.queries
  await h.tracker.setEnabled(true)
  assert.equal(h.queries, queries)
})

test('without access to every website, no tab is read until access is given', async () => {
  let access = false
  const h = harness({ tabs: [tab(1, 10, 'a', { index: 0 })], canReadTabs: async () => access })
  await h.tracker.start(true)
  await open(h, [tab(1, 10, 'a', { index: 0 }), tab(2, 10, 'b', { index: 1 })])
  h.tracker.activity()
  h.tracker.tabRemoved(2, { windowId: 10, isWindowClosing: false })
  await h.advance(3 * MINUTE)
  assert.equal(h.queries, 0)
  assert.equal(h.sent.length, 0)
  assert.equal(await h.tracker.readsTabs(), false)

  access = true
  await open(h, [tab(1, 10, 'a', { index: 0 }), tab(3, 10, 'c', { index: 1 })])
  h.tracker.tabRemoved(3, { windowId: 10, isWindowClosing: false })
  h.setTabs([tab(1, 10, 'a', { index: 0 })])
  await h.advance(3000)
  assert.ok(h.queries > 0)
  assert.equal(await h.tracker.readsTabs(), true)
  assert.ok(titles(last(h))[0].includes('c'))
})

// The auto-saved list shows local files, so unlike a session it can hold them,
// and it can open them again.
test('local files are auto-saved and can be reopened, though a session cannot hold them', async () => {
  const url = 'file:///Users/me/report.pdf'
  const tab = { id: 1, windowId: 1, url, title: 'report.pdf' }
  assert.equal(background.isArchivableTab(tab), true)
  assert.equal(background.isSavableTab(tab), false)
  const created = []
  const controller = background.createController({
    browserApi: { queryTabs: async () => [], createTab: async properties => { created.push(properties.url) } },
    client: { request: async () => ({}) }
  })
  assert.deepEqual(await controller.restoreSessions([{ sites: [{ url }] }]), { restoredCount: 1 })
  assert.deepEqual(created, [url])
})
