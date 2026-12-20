const fs = require('fs/promises')
const path = require('path')
const { test, expect } = require('@playwright/test')

const sessions = [
  {
    uuid: 'session-research',
    title: 'Research',
    timestamp: 1767225600000,
    comment: '',
    sites: [
      { title: 'OpenAI', url: 'https://openai.com' },
      { title: 'Cloudflare Pages', url: 'https://developers.cloudflare.com/pages/' }
    ],
    tags: [{ name: 'Work' }]
  },
  {
    uuid: 'session-reading',
    title: 'Reading list',
    timestamp: 1767312000000,
    comment: '',
    sites: [{ title: 'GitHub Actions', url: 'https://docs.github.com/actions' }],
    tags: []
  }
]

// The rating banner only shows up once a few sessions have piled up.
const ratingSessions = [
  ...sessions,
  {
    uuid: 'session-third',
    title: 'Third session',
    timestamp: 1767398400000,
    comment: '',
    sites: [{ title: 'Example', url: 'https://example.com' }],
    tags: []
  }
]

// The view-switcher note only shows up once a library outgrows a single read
// through the list.
const manySessions = Array.from({ length: 11 }, (unused, index) => ({
  uuid: `session-bulk-${index}`,
  title: `Session ${index + 1}`,
  timestamp: 1767225600000 + index * 60000,
  comment: '',
  sites: [{ title: 'Example', url: 'https://example.com' }],
  tags: []
}))

const backups = [
  {
    filename: 'backup-2026-07-15.tabspace',
    createdAt: 1784073600,
    sessionCount: 2,
    fileSize: 2048
  }
]

const runtimeErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  const errors = []
  runtimeErrors.set(page, errors)
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
})

test.afterEach(async ({ page }) => {
  expect(runtimeErrors.get(page)).toEqual([])
})

async function openDashboard(page, options = {}) {
  const initialSessions = options.initialSessions || []
  const expectedSessionCount = options.expectedSessionCount === undefined
    ? initialSessions.length
    : options.expectedSessionCount

  await page.addInitScript(({
    testSessions,
    testBackups,
    testSuggestions,
    nativeProtocolVersion,
    deferBridge,
    malformedBookmarks,
    bundledDashboard,
    collapseSessions,
    preferredViewMode,
    serializedBookmarks,
    preferredLanguage,
    bannerStorageUnavailable,
    ratingBannerReady,
    subscriptionStatus,
    entitlementTier,
    plusDisplayPrice,
    hasLifetimePro,
    hasActiveSubscription,
    proLifetimeDisplayPrice,
    proLifetimeOnSale,
    proYearlyFreeTrial,
    freeSessionLimit,
    enforcesSessionLimit,
    quotaRemaining,
    aiConsentAccepted,
    switcherHelperStatus,
    trialEligible,
    splitSaveStoresNothing,
    splitSaveError,
    holdSplitPreview,
    splitPreviewOmitsOriginalUuid,
    archiveEntries,
    archiveOlderEntries,
    archiveRetentionDays,
    archiveHiddenCount,
    archiveLive,
    archiveNeedsSiteAccess,
    archiveUndecided
  }) => {
    const clone = value => JSON.parse(JSON.stringify(value))
    const settingsKey = 'tabspace-e2e-settings'
    if (collapseSessions) localStorage.setItem('tabspace-session-cards-collapsed', 'true')
    if (preferredViewMode) localStorage.setItem('tabspace-session-cards-view-mode', preferredViewMode)
    if (ratingBannerReady) {
      localStorage.setItem('tabspace-ios-banner-dismissed', 'true')
      localStorage.setItem('tabspace-rating-banner-first-seen', String(Date.now() - 30 * 24 * 60 * 60 * 1000))
    }
    const storedSettings = JSON.parse(localStorage.getItem(settingsKey) || '{}')
    if (preferredLanguage) storedSettings['preferred-language'] = preferredLanguage
    // The AI data-flow disclosure is a one-time first-run step. Tests that are
    // about anything else start from a user who has already accepted it.
    if (aiConsentAccepted) storedSettings['ai-data-disclosure-accepted-version'] = '1'
    else delete storedSettings['ai-data-disclosure-accepted-version']
    let currentSessions = clone(testSessions)
    // Mutable so a test can play out a purchase: the host app grants the new
    // tier while the dashboard is in the background, exactly as StoreKit does.
    let currentTier = entitlementTier || (subscriptionStatus === 'active' ? 'pro' : 'free')
    let currentStatus = subscriptionStatus
    let currentFreeSessionLimit = freeSessionLimit
    let currentEnforcesSessionLimit = enforcesSessionLimit
    let currentSwitcherHelperStatus = switcherHelperStatus
    window.__tabspaceBridgeCommands = []
    window.__tabspaceRestoredSessions = []
    let currentArchive = clone(archiveEntries || [])
    // Days past the first page of the list, which only a search reaches.
    let olderArchive = clone(archiveOlderEntries || [])
    // The period this browser records, as the extension adds it to a list.
    let currentLive = archiveLive ? clone(archiveLive) : null
    const archiveMatches = query => {
      const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
      if (terms.length === 0) return currentArchive
      return [...currentArchive, ...olderArchive].filter(entry => entry.sites.some(site =>
        terms.every(term => `${site.title}\n${site.url}`.toLowerCase().includes(term))))
    }
    const returnArchive = (payload = {}) => emit('ReturnArchive', {
      archive: {
        entries: archiveMatches(payload.query),
        ...(payload.query ? { query: payload.query } : {}),
        // Off until the person answers the What's New dialog, which a test
        // for anything else starts out having done.
        enabled: !archiveUndecided || storedSettings['auto-archive-enabled'] === 'true',
        ...(archiveUndecided && !storedSettings['auto-archive-enabled'] ? { undecided: true } : {}),
        firstPage: true,
        lastCapturedAt: currentArchive.length > 0 ? currentArchive[0].updatedAt : undefined,
        ...(archiveRetentionDays ? { retentionDays: archiveRetentionDays, storageDays: 365 } : {}),
        ...(archiveHiddenCount ? { hiddenCount: archiveHiddenCount } : {}),
        ...(currentLive ? { live: currentLive } : {}),
        ...(archiveNeedsSiteAccess ? { needsSiteAccess: true } : {})
      }
    })

    const emit = (messageName, message = {}) => {
      setTimeout(() => {
        if (typeof window.__tabspace_bridge.onMessage === 'function') {
          window.__tabspace_bridge.onMessage(messageName, clone(message))
        }
      }, 0)
    }

    const returnBookmarks = () => {
      emit('ReturnBookmarks', {
        value: malformedBookmarks
          ? '{invalid-json'
          : (serializedBookmarks ? JSON.stringify(currentSessions) : currentSessions)
      })
    }

    window.__tabspaceTest = {
      setSessions(value) {
        currentSessions = clone(value)
      },
      // A window the extension archived after the dashboard asked.
      addArchiveEntry(entry) {
        currentArchive.unshift(clone(entry))
      },
      // Stands in for a purchase completed in the host app while the dashboard
      // was in the background.
      setEntitlement(tier) {
        currentTier = tier
        currentStatus = tier === 'free' ? 'free' : 'active'
      },
      // With holdSplitPreview, the ClusterTabs reply waits here so a test can
      // look at the dashboard while the AI request is in flight.
      releaseSplitPreview() {
        const release = heldSplitPreview
        heldSplitPreview = null
        if (release) release()
      },
      emit
    }
    let heldSplitPreview = null

    const nativeBridge = {
      onMessage: null,
      markReady() {},
      send(name, payload) {
        window.__tabspaceBridgeCommands.push({ name, payload: clone(payload) })

        if (name === 'CheckBookmarks') {
          returnBookmarks()
          return
        }

        if (name === 'CheckDefault') {
          emit('ReturnDefault', {
            id: payload.name,
            value: payload.name === 'tabspace-native-protocol-version'
              ? nativeProtocolVersion
              : (storedSettings[payload.name] || '')
          })
          return
        }

        if (name === 'CheckSwitcherHelperStatus') {
          if (currentSwitcherHelperStatus) {
            emit('ReturnSwitcherHelperStatus', { status: currentSwitcherHelperStatus })
          }
          return
        }

        if (name === 'OpenTabSpaceApp') {
          currentSwitcherHelperStatus = 'ready'
          return
        }

        if (name === 'GetSuggestions') {
          emit('ReturnSuggestions', { suggestions: JSON.stringify(testSuggestions) })
          return
        }

        if (name === 'CheckSubscriptionStatus') {
          emit('ReturnSubscriptionStatus', {
            status: currentStatus,
            ...(Number(nativeProtocolVersion) >= 2
              ? {
                  tier: currentTier,
                  hasPermanentPlus: currentTier === 'plus',
                  freeSessionLimit: currentFreeSessionLimit,
                  enforcesSessionLimit: currentEnforcesSessionLimit,
                  ...(plusDisplayPrice ? { plusDisplayPrice } : {}),
                  ...(hasLifetimePro ? { hasLifetimePro: true } : {}),
                  ...(hasActiveSubscription !== undefined ? { hasActiveSubscription } : {}),
                  ...(proLifetimeDisplayPrice ? { proLifetimeDisplayPrice } : {}),
                  ...(proLifetimeOnSale ? { proLifetimeOnSale: true } : {}),
                  ...(proYearlyFreeTrial ? { proYearlyFreeTrial } : {}),
                  ...(Number(nativeProtocolVersion) >= 3
                    ? {
                        trialEligible
                      }
                    : {})
                }
              : {}),
            quotaRemaining: quotaRemaining !== undefined
              ? quotaRemaining
              : (currentStatus === 'active' ? -1 : 5)
          })
          return
        }

        if (name === 'PurchaseSubscription' || name === 'RestorePurchases') {
          // Purchases live in the host app; the extension only reports that it
          // brought the app forward.
          emit('PurchaseResult', { redirected: true })
          return
        }

        if (name === 'SetDefault') {
          storedSettings[payload.name] = payload.value
          localStorage.setItem(settingsKey, JSON.stringify(storedSettings))
          emit('ReturnDefault', { id: payload.name, value: payload.value })
          return
        }

        if (name === 'EnhanceSession') {
          // Mirrors the native gate: AIClient refuses every AI request with
          // consent_required until the data-flow disclosure has been accepted at
          // the current version (AIConsent.currentVersion).
          const accepted = Number(storedSettings['ai-data-disclosure-accepted-version'] || 0)
          const uuid = payload.uuid
          if (accepted < 1) {
            emit('ReturnEnhancedSession', { uuid, error: 'consent_required' })
            return
          }
          emit('ReturnEnhancedSession', {
            uuid,
            title: 'Enhanced by AI',
            tags: JSON.stringify([{ name: 'Research' }]),
            quotaRemaining: 4
          })
          return
        }

        if (name === 'ClusterTabs') {
          const session = (payload.bookmarks || [])[0] || { sites: [] }
          const half = Math.ceil(session.sites.length / 2)
          const reply = () => emit('ReturnSplitPreview', {
            clusters: JSON.stringify([
              { name: 'Topic A', tags: ['Work'], sites: session.sites.slice(0, half) },
              { name: 'Topic B', tags: ['Reading'], sites: session.sites.slice(half) }
            ].filter(cluster => cluster.sites.length > 0)),
            totalTabs: session.sites.length,
            // Native before 4.2 did not echo the session back.
            ...(splitPreviewOmitsOriginalUuid ? {} : { originalUuid: payload.uuid }),
            quotaRemaining: subscriptionStatus === 'active' ? -1 : 4
          })
          if (holdSplitPreview) heldSplitPreview = reply
          else reply()
          return
        }

        if (name === 'SaveSplitSessions') {
          // Native before 4.2 never reports a refused split (Free limit,
          // duplicate-tab filter, nothing left after dedup): it only re-sends
          // the library.
          if (splitSaveStoresNothing) {
            returnBookmarks()
            return
          }
          // 4.2 names the refusal, after the unchanged library.
          if (splitSaveError) {
            returnBookmarks()
            emit('ReturnSplitSaved', {
              originalUuid: payload.originalUuid,
              ok: false,
              error: splitSaveError,
              ...(splitSaveError === 'session_limit_reached' ? { limit: currentFreeSessionLimit } : {})
            })
            return
          }
          const now = Date.now()
          const clusters = JSON.parse(payload.clusters || '[]')
          currentSessions.unshift(...clusters.map((cluster, index) => ({
            uuid: `split-${now}-${index}`,
            title: cluster.name,
            timestamp: now,
            comment: '',
            sites: cluster.sites,
            tags: cluster.tags || []
          })))
          // Native never hard-deletes the original; it tags it @Trash.
          const original = currentSessions.find(session => session.uuid === payload.originalUuid)
          if (original && !(original.tags || []).some(tag => tag.name === '@Trash')) {
            original.tags = [...(original.tags || []), { name: '@Trash' }]
          }
          returnBookmarks()
          // Bookmarks first, then the acknowledgement — the order native keeps.
          emit('ReturnSplitSaved', { originalUuid: payload.originalUuid, ok: true })
          return
        }

        if (name === 'ListBackups') {
          emit('ReturnBackups', { backups: JSON.stringify(testBackups) })
          return
        }

        if (name === 'ForceBackup') {
          emit('BackupComplete')
          return
        }

        if (name === 'RestoreBackup') {
          returnBookmarks()
          return
        }

        if (name === 'UpdateSession') {
          for (const updatedSession of payload.bookmarks || []) {
            const index = currentSessions.findIndex(session => session.uuid === updatedSession.uuid)
            if (index !== -1) currentSessions.splice(index, 1, clone(updatedSession))
          }
          returnBookmarks()
          return
        }

        if (name === 'AppendSessions') {
          // Mirrors CommercializationConfig.canCreateSessions: Free stores up
          // to the reported limit and the native side saves none of a batch that
          // would cross the line. Only protocol v2 reports a tier, and only
          // those builds enforce the limit.
          const requested = (payload.bookmarks || []).length
          const tier = currentTier
          if (Number(nativeProtocolVersion) >= 2 && tier === 'free'
            && currentEnforcesSessionLimit
            && currentSessions.length + requested > currentFreeSessionLimit) {
            emit('SessionLimitReached', { limit: currentFreeSessionLimit })
            return
          }
          const previousCount = currentSessions.length
          for (const [index, appendedSession] of (payload.bookmarks || []).entries()) {
            const normalizedSession = clone(appendedSession)
            normalizedSession.uuid ||= `imported-${Date.now()}-${index}`
            currentSessions.unshift(normalizedSession)
          }
          returnBookmarks()
          if (Number(nativeProtocolVersion) >= 2 && tier === 'free' && currentEnforcesSessionLimit) {
            if (previousCount < currentFreeSessionLimit
              && currentSessions.length >= currentFreeSessionLimit) {
              emit('SessionQuotaExhausted', { limit: currentFreeSessionLimit })
            } else if (previousCount === 0 && currentSessions.length === 1) {
              emit('SessionUpgradeSuggested', { limit: currentFreeSessionLimit })
            }
          }
          return
        }

        if (name === 'DeleteSession') {
          const deletedIds = new Set((payload.bookmarks || []).map(session => session.uuid))
          currentSessions = currentSessions.filter(session => !deletedIds.has(session.uuid))
          returnBookmarks()
          return
        }

        if (name === 'UpSession') {
          const sessionId = payload.bookmarks && payload.bookmarks[0] && payload.bookmarks[0].uuid
          const index = currentSessions.findIndex(session => session.uuid === sessionId)
          if (index > 0) currentSessions.unshift(currentSessions.splice(index, 1)[0])
          returnBookmarks()
          return
        }

        if (name === 'MergeSessions') {
          const [targetSession, sourceSession] = payload.bookmarks || []
          const targetIndex = targetSession ? currentSessions.findIndex(session => session.uuid === targetSession.uuid) : -1
          const sourceIndex = sourceSession ? currentSessions.findIndex(session => session.uuid === sourceSession.uuid) : -1
          if (targetIndex !== -1 && sourceIndex !== -1) {
            const target = currentSessions[targetIndex]
            const source = currentSessions[sourceIndex]
            target.sites.push(...source.sites)
            const targetTagNames = new Set(target.tags.map(tag => tag.name))
            target.tags.push(...source.tags.filter(tag => {
              if (targetTagNames.has(tag.name)) return false
              targetTagNames.add(tag.name)
              return true
            }))
            currentSessions = currentSessions.filter(session => session.uuid !== sourceSession.uuid)
          }
          returnBookmarks()
          return
        }

        if (name === 'RestoreSession') {
          window.__tabspaceRestoredSessions = (payload.bookmarks || []).map(session => session.uuid)
        }

        // An app without the archive never answers, which keeps it hidden.
        if (archiveEntries && name === 'ListArchive') {
          returnArchive(payload)
          return
        }

        if (archiveEntries && name === 'DeleteArchiveEntries') {
          const ids = new Set(payload.ids || [])
          currentArchive = currentArchive.filter(entry => !payload.all && !ids.has(entry.id))
          olderArchive = olderArchive.filter(entry => !payload.all && !ids.has(entry.id))
          returnArchive(payload)
          return
        }

        // The browser closes the windows; their pages stay in the entry.
        if (archiveEntries && name === 'CloseArchiveWindows') {
          const closing = new Set(payload.windowIds || [])
          const entry = currentArchive.find(item => item.id === payload.id)
          for (const window of (entry && entry.windows) || []) {
            if (closing.has(window.windowId)) window.closed = true
          }
          if (currentLive) currentLive.openWindowIds = currentLive.openWindowIds.filter(id => !closing.has(id))
          returnArchive(payload)
          return
        }

        if (archiveEntries && name === 'DeleteArchiveWindow') {
          const entry = currentArchive.find(item => item.id === payload.id)
          if (entry && entry.windows) {
            entry.windows.splice(payload.windowIndex, 1)
            entry.sites = entry.windows.flatMap(window => window.pages).map(({ title, url }) => ({ title, url }))
          }
          returnArchive(payload)
          return
        }

        if (archiveEntries && name === 'KeepArchiveEntry') {
          const entry = currentArchive.find(item => item.id === payload.id)
          if (currentTier === 'free' && currentEnforcesSessionLimit
            && currentSessions.length >= currentFreeSessionLimit) {
            emit('ArchiveKept', { id: payload.id, ok: false, error: 'session_limit_reached', limit: currentFreeSessionLimit })
            return
          }
          // A kept window becomes a session and stays in its entry.
          if (Number.isInteger(payload.windowIndex)) {
            const window = entry && entry.windows && entry.windows[payload.windowIndex]
            currentSessions.unshift({
              uuid: `kept-${payload.id}-${payload.windowIndex}`, title: 'Saved at 2026-11-04 10:00',
              timestamp: Date.now(), comment: '', tags: [],
              sites: window ? window.pages.map(({ title, url }) => ({ title, url })) : []
            })
            returnBookmarks()
            returnArchive(payload)
            emit('ArchiveKept', { id: payload.id, windowIndex: payload.windowIndex, ok: true })
            return
          }
          currentArchive = currentArchive.filter(item => item.id !== payload.id)
          currentSessions.unshift({
            uuid: `kept-${payload.id}`, title: 'Saved at 2026-11-04 10:00', timestamp: Date.now(), comment: '',
            sites: entry ? entry.sites : [], tags: []
          })
          returnBookmarks()
          returnArchive()
          emit('ArchiveKept', { id: payload.id, ok: true })
        }
      }
    }

    if (bundledDashboard) {
      nativeBridge.fallbackToBundled = () => {
        window.__tabspaceBundledDashboardOpened = true
      }
    }

    window.__tabspaceInstallBridge = () => {
      window.__tabspace_bridge = nativeBridge
      window.dispatchEvent(new Event('tabspace:bridge-ready'))
    }
    if (!deferBridge) window.__tabspace_bridge = nativeBridge

    if (bannerStorageUnavailable) {
      const storageGetItem = Storage.prototype.getItem
      const storageSetItem = Storage.prototype.setItem
      Storage.prototype.getItem = function(key) {
        if (key === 'tabspace-ios-banner-dismissed') throw new Error('Storage unavailable')
        return storageGetItem.call(this, key)
      }
      Storage.prototype.setItem = function(key, value) {
        if (key === 'tabspace-ios-banner-dismissed') throw new Error('Storage unavailable')
        return storageSetItem.call(this, key, value)
      }
    }
  }, {
    testSessions: initialSessions,
    testBackups: options.backups || [],
    testSuggestions: options.suggestions || [],
    nativeProtocolVersion: options.nativeProtocolVersion || '1',
    deferBridge: Boolean(options.deferBridge),
    malformedBookmarks: Boolean(options.malformedBookmarks),
    bundledDashboard: Boolean(options.bundledDashboard),
    collapseSessions: Boolean(options.collapseSessions),
    preferredViewMode: options.preferredViewMode || '',
    serializedBookmarks: Boolean(options.serializedBookmarks),
    preferredLanguage: options.preferredLanguage || '',
    bannerStorageUnavailable: Boolean(options.bannerStorageUnavailable),
    ratingBannerReady: Boolean(options.ratingBannerReady),
    subscriptionStatus: options.subscriptionStatus || 'free',
    entitlementTier: options.entitlementTier || '',
    plusDisplayPrice: options.plusDisplayPrice || '',
    hasLifetimePro: Boolean(options.hasLifetimePro),
    hasActiveSubscription: options.hasActiveSubscription,
    proLifetimeDisplayPrice: options.proLifetimeDisplayPrice || '',
    proLifetimeOnSale: Boolean(options.proLifetimeOnSale),
    proYearlyFreeTrial: options.proYearlyFreeTrial || null,
    freeSessionLimit: options.freeSessionLimit || 5,
    enforcesSessionLimit: options.enforcesSessionLimit !== false,
    quotaRemaining: options.quotaRemaining,
    aiConsentAccepted: options.aiConsentAccepted !== false,
    switcherHelperStatus: options.switcherHelperStatus || '',
    trialEligible: Boolean(options.trialEligible),
    splitSaveStoresNothing: Boolean(options.splitSaveStoresNothing),
    splitSaveError: options.splitSaveError || '',
    holdSplitPreview: Boolean(options.holdSplitPreview),
    splitPreviewOmitsOriginalUuid: Boolean(options.splitPreviewOmitsOriginalUuid),
    archiveEntries: options.archiveEntries || null,
    archiveOlderEntries: options.archiveOlderEntries || null,
    archiveRetentionDays: options.archiveRetentionDays || 0,
    archiveHiddenCount: options.archiveHiddenCount || 0,
    archiveLive: options.archiveLive || null,
    archiveNeedsSiteAccess: Boolean(options.archiveNeedsSiteAccess),
    archiveUndecided: Boolean(options.archiveUndecided)
  })

  await page.route('**/favicon.ico', route => route.fulfill({ status: 204, body: '' }))
  await page.goto(options.path || '/')

  if (expectedSessionCount !== null) {
    await expect(page.locator('.session')).toHaveCount(expectedSessionCount)
  }
}

test('opens AI organization suggestions from the right toolbar without showing a banner', async ({ page }) => {
  const sessionsWithMatchingTabs = [
    sessions[0],
    {
      ...sessions[0],
      uuid: 'session-reading',
      title: 'Reading list',
      timestamp: 1767312000000,
      sites: sessions[0].sites.map(site => ({ ...site })),
      tags: [{ name: 'Personal' }]
    }
  ]
  await openDashboard(page, {
    initialSessions: sessionsWithMatchingTabs,
    nativeProtocolVersion: '2',
    subscriptionStatus: 'active',
    entitlementTier: 'pro',
    suggestions: [{
      id: 'duplicate-sessions',
      type: 'exactDuplicate',
      sessionUuids: ['session-research', 'session-reading'],
      tagNames: [],
      confidence: 1,
      impact: 3
    }]
  })

  await expect.poll(() => lastBridgeCommand(page, 'PrepareAI')).not.toBeNull()
  await expect(page.getByTestId('ai-suggestion-card')).toHaveCount(0)
  const organize = page.getByTestId('organize-library')
  await expect(organize).toBeVisible()
  await expect(organize).toHaveAttribute('aria-label', 'View all 1 suggestions')
  await expect(organize.getByTestId('organize-suggestion-count')).toHaveText('1')

  await organize.click()
  const report = page.getByRole('dialog')
  await expect(report).toBeVisible()
  await expect(report.getByRole('heading', { name: 'Cleanup report' })).toBeVisible()
  await expect(report).toContainText('Duplicate sessions')
  await expect(report).not.toContainText('⭐')

  const review = report.getByTestId('review-suggestion-duplicate-sessions')
  await expect(review).toHaveAttribute('aria-expanded', 'false')
  await review.click()
  const details = report.getByTestId('review-details-duplicate-sessions')
  await expect(details.getByTestId('review-session-session-research')).toContainText('Research')
  await expect(details.getByTestId('review-session-session-research')).toContainText('OpenAI')
  await expect(details.getByTestId('review-session-session-reading')).toContainText('Reading list')
  await expect(details.getByTestId('review-session-session-reading')).toContainText('OpenAI')
  await expect(details.getByTestId('review-session-session-reading')).toContainText('Personal')
  const item = report.getByTestId('report-item-duplicate-sessions')
  // The panel slides down from translateY(-4px); measuring mid-transition puts
  // it above the row it belongs under.
  await expect.poll(() => details.evaluate(element => getComputedStyle(element).transform)).toBe('none')
  const layout = await item.evaluate(element => {
    const row = element.querySelector('.report-item-main').getBoundingClientRect()
    const preview = element.querySelector('.report-item-detail').getBoundingClientRect()
    return {
      rowBottom: row.bottom,
      previewTop: preview.top,
      rowLeft: row.left,
      previewLeft: preview.left,
      rowRight: row.right,
      previewRight: preview.right
    }
  })
  expect(layout.previewTop).toBeGreaterThanOrEqual(layout.rowBottom - 1)
  expect(Math.abs(layout.previewLeft - layout.rowLeft)).toBeLessThanOrEqual(1)
  expect(Math.abs(layout.previewRight - layout.rowRight)).toBeLessThanOrEqual(1)
  await expect(review).toHaveAttribute('aria-expanded', 'true')
  await expect(report).toBeVisible()
})

test('splits an oversized session from the cleanup report', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    subscriptionStatus: 'active',
    entitlementTier: 'pro',
    holdSplitPreview: true,
    suggestions: [{
      id: 'large-research',
      type: 'oversizedSession',
      sessionUuids: ['session-research'],
      tagNames: [],
      confidence: 1,
      impact: 2
    }]
  })

  await expect.poll(() => lastBridgeCommand(page, 'PrepareAI')).not.toBeNull()
  await page.getByTestId('organize-library').click()
  const report = page.getByRole('dialog', { name: 'Cleanup report' })
  await expect(report).toBeVisible()

  // The split waits on a native AI reply, so the row spins like the session
  // card's own button does instead of looking like the click was ignored.
  const split = report.getByTestId('apply-suggestion-large-research')
  await expect(split).toHaveAttribute('aria-busy', 'false')
  await split.click()
  await expect.poll(() => lastBridgeCommand(page, 'ClusterTabs')).toMatchObject({
    payload: { uuid: 'session-research' }
  })
  await expect(split).toHaveAttribute('aria-busy', 'true')
  await expect(split).toBeDisabled()
  await expect(split.locator('.spinner')).toHaveCount(1)
  await expect(page.getByRole('dialog', { name: 'Multiple Topics Detected' })).toHaveCount(0)

  await page.evaluate(() => window.__tabspaceTest.releaseSplitPreview())
  const preview = page.getByRole('dialog', { name: 'Multiple Topics Detected' })
  await expect(preview).toBeVisible()
  await expect(split).toHaveAttribute('aria-busy', 'false')

  // The preview opens from the report, so it has to stack above it: the
  // report stays open underneath, and a click in the preview reaches the
  // preview rather than the report behind it.
  await expect(report).toBeVisible()
  const topmost = await preview.evaluate(element => {
    const rect = element.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return element.contains(hit)
  })
  expect(topmost).toBe(true)
  await preview.getByRole('button', { name: 'Keep as 1 Session' }).click()
  await expect(preview).toHaveCount(0)
  await expect(report).toBeVisible()
})

test('drops a suggestion whose sessions are gone instead of ignoring the click', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    subscriptionStatus: 'active',
    entitlementTier: 'pro',
    suggestions: [{
      id: 'gone-session',
      type: 'oversizedSession',
      sessionUuids: ['session-deleted-elsewhere'],
      tagNames: [],
      confidence: 1,
      impact: 2
    }]
  })

  await expect.poll(() => lastBridgeCommand(page, 'PrepareAI')).not.toBeNull()
  await page.getByTestId('organize-library').click()
  const report = page.getByRole('dialog', { name: 'Cleanup report' })
  await expect(report).toBeVisible()

  const split = report.getByTestId('apply-suggestion-gone-session')
  await split.click()

  // Nothing to split: no AI request goes out, the dead row leaves the report
  // and the user is told why rather than watching the click do nothing.
  await expect(page.locator('.ai-toast')).toContainText('That suggestion is out of date')
  await expect(split).toHaveCount(0)
  expect(await lastBridgeCommand(page, 'ClusterTabs')).toBeNull()
})

test('stops the split spinner when an older native reply omits the session id', async ({ page }) => {
  // Split only offers itself on sessions with three or more tabs.
  const extra = { title: 'Hacker News', url: 'https://news.ycombinator.com' }
  const extra2 = { title: 'Lobsters', url: 'https://lobste.rs' }
  await openDashboard(page, {
    initialSessions: [
      { ...sessions[0], sites: [...sessions[0].sites, extra] },
      { ...sessions[1], sites: [...sessions[1].sites, extra, extra2] }
    ],
    nativeProtocolVersion: '2',
    subscriptionStatus: 'active',
    entitlementTier: 'pro',
    splitPreviewOmitsOriginalUuid: true
  })

  const card = page.getByTestId('session-session-research')
  await card.getByTestId('ai-split-session').click()
  const preview = page.getByRole('dialog', { name: 'Multiple Topics Detected' })
  await expect(preview).toBeVisible()
  await expect(card.getByTestId('ai-split-session').locator('.spinner')).toHaveCount(0)

  // With the in-flight id cleared, a second split is accepted rather than
  // swallowed by the "one at a time" guard.
  await preview.getByRole('button', { name: 'Keep as 1 Session' }).click()
  await expect(preview).toHaveCount(0)
  await page.getByTestId('session-session-reading').getByTestId('ai-split-session').click()
  await expect.poll(() => lastBridgeCommand(page, 'ClusterTabs')).toMatchObject({
    payload: { uuid: 'session-reading' }
  })
  await expect(preview).toBeVisible()
})

test('shows the iOS launch banner at card width and persists dismissal', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  const banner = page.getByTestId('ios-banner')
  await expect(banner).toBeVisible()
  // A desktop browser gets the QR code, not a link: the Mac App Store reports
  // the iPhone app as incompatible and cannot sell it, so only the phone can
  // act on this. The encoded destination is mirrored onto data-url because the
  // code itself renders to a canvas.
  await expect(banner.getByTestId('ios-banner-qr')).toHaveAttribute(
    'data-url',
    /apps\.apple\.com\/us\/app\/tab-space-tab-saver\/id6790127383/
  )
  await expect(banner.getByTestId('ios-banner-cta')).toHaveCount(0)
  // Links handed out by the dashboard carry a campaign token, so downloads
  // they produce can be told apart from organic App Store search.
  await expect(banner.getByTestId('ios-banner-qr')).toHaveAttribute('data-url', /ct=mac-dashboard/)
  // ...and the provider token that App Analytics needs alongside it.
  await expect(banner.getByTestId('ios-banner-qr')).toHaveAttribute('data-url', /pt=120285779/)
  await expect(page.getByTestId('ios-app-link')).toHaveAttribute(
    'href',
    /apps\.apple\.com\/us\/app\/tab-space-tab-saver\/id6790127383/
  )

  await expect.poll(() => page.evaluate(() => {
    const bannerRect = document.querySelector('[data-testid="ios-banner"]').getBoundingClientRect()
    const cardRect = document.querySelector('.session').getBoundingClientRect()
    const sidebarRect = document.querySelector('.session-sidebar').getBoundingClientRect()
    return Math.max(
      Math.abs(bannerRect.left - cardRect.left),
      Math.abs(bannerRect.right - cardRect.right),
      Math.abs(bannerRect.top - sidebarRect.top)
    )
  })).toBeLessThanOrEqual(1)

  await banner.getByRole('button', { name: 'Dismiss' }).click()
  await expect(banner).toHaveCount(0)
  await page.reload()
  await expect(page.getByTestId('ios-banner')).toHaveCount(0)
  await expect(page.getByTestId('ios-app-link')).toBeVisible()

  // Once dismissed, the navbar entry is the only remaining path — and on a Mac
  // it must reopen the banner rather than navigate to a listing that cannot be
  // bought.
  await page.getByTestId('ios-app-link').click()
  await expect(page.getByTestId('ios-banner')).toBeVisible()
  await expect(page.getByTestId('ios-banner-qr')).toBeVisible()
})

test('uses the China App Store link and dismisses without browser storage', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    preferredLanguage: 'zh-cn',
    bannerStorageUnavailable: true
  })

  const banner = page.getByTestId('ios-banner')
  await expect(banner.getByTestId('ios-banner-qr')).toHaveAttribute(
    'data-url',
    /apps\.apple\.com\/cn\/app\//
  )
  await expect(page.getByTestId('ios-app-link')).toHaveAttribute(
    'href',
    /apps\.apple\.com\/cn\/app\//
  )
  await banner.getByRole('button', { name: '关闭' }).click()
  await expect(banner).toHaveCount(0)

  await page.getByRole('link', { name: '设置' }).click()
  await page.getByRole('link', { name: '返回' }).click()
  await expect(page.getByTestId('ios-banner')).toHaveCount(0)
})

test('keeps the tab switcher hint hidden when an older bridge cannot prove support', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await expect(page.getByTestId('switcher-hint')).toHaveCount(0)
  await expect(page.getByTestId('switcher-hint-chip')).toHaveCount(0)
  await expect(page.getByTestId('switcher-hint-popover')).toHaveCount(0)
  await expect(page.getByTestId('helper-banner')).toHaveCount(0)
})

test('guides an updated Safari user to launch the helper, then reveals the switcher', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    switcherHelperStatus: 'needsAppLaunch'
  })

  const hint = page.getByTestId('switcher-hint')
  await expect(hint).toBeVisible()
  await expect(page.getByTestId('switcher-hint-chip')).toContainText('open Tab Space to finish setup')
  await page.getByTestId('switcher-hint-chip').click()
  await expect(page.getByTestId('switcher-open-app')).toBeVisible()
  await page.getByTestId('switcher-open-app').click()
  await expect.poll(() => bridgeCommandCount(page, 'OpenTabSpaceApp')).toBe(1)
  await expect(page.getByTestId('switcher-hint-chip')).toContainText('search your open tabs')
})

test('shows the switcher shortcut when Safari reports a current live helper', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    switcherHelperStatus: 'ready'
  })

  await expect(page.getByTestId('switcher-hint-chip')).toContainText('search your open tabs')
  await page.getByTestId('switcher-hint-chip').click()
  await expect(page.getByTestId('switcher-hint-popover')).toContainText('Press ⌥Tab anywhere on your Mac')
  await expect(page.getByTestId('switcher-open-app')).toHaveCount(0)
  await expect(page.getByTestId('helper-banner')).toHaveCount(0)
})

test('asks to start the helper when Safari reports it stopped, and steps aside once it runs', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    switcherHelperStatus: 'needsAppLaunch'
  })

  const banner = page.getByTestId('helper-banner')
  await expect(banner).toBeVisible()
  await expect(banner).toContainText('iCloud sync and the tab switcher are off on this Mac')
  // The column shows one banner at a time; this one comes first.
  await expect(page.getByTestId('ios-banner')).toHaveCount(0)

  await page.getByTestId('helper-banner-open').click()
  await expect.poll(() => bridgeCommandCount(page, 'OpenTabSpaceApp')).toBe(1)
  await expect(banner).toHaveCount(0)
  await expect(page.getByTestId('ios-banner')).toBeVisible()
})

test('closing the helper banner snoozes it for a week, and the third close ends it', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    switcherHelperStatus: 'needsAppLaunch'
  })

  const banner = page.getByTestId('helper-banner')
  await expect(banner).toBeVisible()
  await page.getByTestId('helper-banner-close').click()
  await expect(banner).toHaveCount(0)
  expect(await bridgeCommandCount(page, 'OpenTabSpaceApp')).toBe(0)

  await page.reload()
  await expect(page.getByTestId('switcher-hint-chip')).toContainText('open Tab Space to finish setup')
  await expect(banner).toHaveCount(0)

  await page.evaluate(() => {
    localStorage.setItem('tabspace-helper-banner-snoozed-at', String(Date.now() - 8 * 24 * 60 * 60 * 1000))
  })
  await page.reload()
  await expect(banner).toBeVisible()

  await page.evaluate(() => localStorage.setItem('tabspace-helper-banner-snooze-count', '2'))
  await page.reload()
  await page.getByTestId('helper-banner-close').click()
  await page.evaluate(() => {
    localStorage.setItem('tabspace-helper-banner-snoozed-at', String(Date.now() - 30 * 24 * 60 * 60 * 1000))
  })
  await page.reload()
  await expect(page.getByTestId('switcher-hint-chip')).toContainText('open Tab Space to finish setup')
  await expect(banner).toHaveCount(0)
})

test('keeps the rating banner out of the way of the iOS banner', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await expect(page.getByTestId('ios-banner')).toBeVisible()
  await expect(page.getByTestId('rating-banner')).toHaveCount(0)
})

test('asks for a rating once enough sessions pile up and remembers the answer', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions, ratingBannerReady: true })

  const banner = page.getByTestId('rating-banner')
  await expect(page.getByTestId('ios-banner')).toHaveCount(0)
  await expect(banner).toHaveCount(0)

  await page.evaluate(sessionFixtures => {
    window.__tabspaceTest.setSessions(sessionFixtures)
    window.__tabspaceTest.emit('SessionsChangedRemotely')
  }, ratingSessions)
  await expect(page.locator('.session')).toHaveCount(3)

  await expect(banner).toBeVisible()
  await expect(page.getByTestId('rating-banner-rate')).toHaveAttribute(
    'href',
    /apps\.apple\.com\/app\/tab-space\/id1473726602\?mt=12&action=write-review/
  )
  await expect(page.getByTestId('rating-banner-feedback')).toHaveAttribute(
    'href',
    /^mailto:support@mytab\.space\?subject=Tab%20Space%20feedback/
  )

  // Keep the click local: the App Store link would otherwise open a real tab.
  await page.evaluate(() => {
    document.querySelector('[data-testid=rating-banner-rate]')
      .addEventListener('click', event => event.preventDefault())
  })
  await banner.getByRole('link', { name: 'Yes, rate it' }).click()
  await expect(banner).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('tabspace-rating-banner-answered'))).toBe('true')

  await page.getByTestId('settings-link').click()
  await page.getByRole('link', { name: 'Back' }).click()
  await expect(page.getByTestId('rating-banner')).toHaveCount(0)
})

test('goes quiet for a while when the rating banner is closed, then gives up', async ({ page }) => {
  await openDashboard(page, { initialSessions: ratingSessions, ratingBannerReady: true })

  const banner = page.getByTestId('rating-banner')
  await banner.getByRole('button', { name: 'Maybe later' }).click()
  await expect(banner).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('tabspace-rating-banner-answered'))).toBeNull()

  // A fresh dashboard within the quiet period stays silent.
  await page.reload()
  await expect(page.locator('.session')).toHaveCount(3)
  await expect(banner).toHaveCount(0)

  // Once the quiet period is over the banner comes back one last time.
  await page.evaluate(() => {
    localStorage.setItem('tabspace-rating-banner-snoozed-at', String(Date.now() - 91 * 24 * 60 * 60 * 1000))
  })
  await page.reload()
  await expect(banner).toBeVisible()

  await banner.getByRole('button', { name: 'Maybe later' }).click()
  await expect(banner).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('tabspace-rating-banner-answered'))).toBe('true')

  await page.evaluate(() => {
    localStorage.setItem('tabspace-rating-banner-snoozed-at', String(Date.now() - 400 * 24 * 60 * 60 * 1000))
  })
  await page.reload()
  await expect(page.locator('.session')).toHaveCount(3)
  await expect(banner).toHaveCount(0)
})

async function openAppExtensionDashboard(page, initialSessions) {
  await page.addInitScript(testSessions => {
    const clone = value => JSON.parse(JSON.stringify(value))
    const bridgeEvent = name => `tabspace:app-extension:${name}`
    // These bridge tests are not about the one-time release introduction.
    localStorage.setItem('tabspace-whats-new-seen-version', '4.1')
    window.__tabspaceBridgeCommands = []

    const emit = (name, message = {}) => {
      document.dispatchEvent(new CustomEvent(bridgeEvent('message'), {
        detail: JSON.stringify({ name, message: clone(message) })
      }))
    }
    const announce = () => {
      document.dispatchEvent(new CustomEvent(bridgeEvent('ready'), {
        detail: JSON.stringify({ protocolVersion: 1 })
      }))
    }

    document.addEventListener(bridgeEvent('probe'), announce)
    document.addEventListener(bridgeEvent('command'), event => {
      const command = JSON.parse(event.detail)
      window.__tabspaceBridgeCommands.push(clone(command))
      if (command.name === 'CheckBookmarks') {
        emit('ReturnBookmarks', { value: clone(testSessions) })
      } else if (command.name === 'CheckDefault') {
        emit('ReturnDefault', {
          id: command.data.name,
          value: command.data.name === 'tabspace-native-protocol-version' ? '1' : ''
        })
      }
    })
  }, initialSessions)

  await page.route('**/favicon.ico', route => route.fulfill({ status: 204, body: '' }))
  await page.goto('http://localhost:47317/')
}

async function openWebExtensionDashboard(page, capabilities, settings = {}) {
  await page.addInitScript(({ testSessions, bridgeCapabilities, bridgeSettings }) => {
    const clone = value => JSON.parse(JSON.stringify(value))
    const channel = 'tabspace-webextension-v2'
    // These bridge tests are not about the one-time release introduction.
    localStorage.setItem('tabspace-whats-new-seen-version', '4.1')
    window.__tabspaceBridgeCommands = []

    const post = (type, payload = {}) => {
      window.postMessage({
        channel,
        source: 'extension',
        type,
        ...payload
      }, window.location.origin)
    }
    const nativeMessage = message => post('native-message', { message })

    window.addEventListener('message', event => {
      const data = event.data
      if (event.source !== window || data.channel !== channel || data.source !== 'dashboard') return
      if (data.type === 'probe') {
        post('ready', { protocolVersion: 2 })
        post('connected', {
          bridgeInfo: {
            connected: true,
            protocolVersion: 2,
            capabilities: bridgeCapabilities
          }
        })
        return
      }
      if (data.type !== 'request' || !data.message) return
      const command = clone(data.message)
      window.__tabspaceBridgeCommands.push({ name: command.cmd, payload: command })
      if (command.cmd === 'CheckBookmarks') {
        nativeMessage({ cmd: 'ReturnBookmarks', bookmarks: clone(testSessions) })
      } else if (command.cmd === 'CheckDefault') {
        // An app older than a setting refuses its name.
        if (bridgeSettings[command.name] === 'refuse') {
          post('request-error', {
            requestId: data.requestId,
            error: { code: 'invalid_setting', message: 'The setting is not available to browser extensions.' }
          })
          return
        }
        nativeMessage({
          cmd: 'ReturnDefault',
          id: command.name,
          value: command.name === 'tabspace-native-protocol-version' ? '2' : (bridgeSettings[command.name] || '')
        })
      } else if (command.cmd === 'GetSuggestions') {
        nativeMessage({ cmd: 'ReturnSuggestions', suggestions: '[]' })
      } else if (command.cmd === 'CheckSubscriptionStatus') {
        nativeMessage({
          cmd: 'ReturnSubscriptionStatus',
          status: 'free',
          tier: 'free',
          quotaRemaining: 5
        })
      }
      post('request-complete', { requestId: data.requestId })
    })
  }, { testSessions: sessions, bridgeCapabilities: capabilities, bridgeSettings: settings })

  const distRoot = path.resolve(__dirname, '..', 'dist')
  await page.route('http://127.0.0.1:8080/**', async route => {
    const pathname = new URL(route.request().url()).pathname
    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    const filePath = path.resolve(distRoot, relativePath)
    if (!filePath.startsWith(`${distRoot}${path.sep}`)) {
      await route.fulfill({ status: 404, body: '' })
      return
    }
    try {
      await fs.access(filePath)
      await route.fulfill({ path: filePath })
    } catch (_) {
      await route.fulfill({ status: 404, body: '' })
    }
  })
  await page.goto('http://127.0.0.1:8080/')
}

// The extension's content script is on the page but its connection to the app
// failed with `errorCode`. `window.__tabspaceConnectBrowser()` then plays the
// popup having connected the browser: the background announces it to every
// dashboard tab.
async function openUnconnectedWebExtensionDashboard(page, errorCode) {
  await page.addInitScript(({ testSessions, code }) => {
    const clone = value => JSON.parse(JSON.stringify(value))
    const channel = 'tabspace-webextension-v2'
    localStorage.setItem('tabspace-whats-new-seen-version', '4.1')
    window.__tabspaceBridgeCommands = []
    const post = (type, payload = {}) => {
      window.postMessage({ channel, source: 'extension', type, ...payload }, window.location.origin)
    }
    window.__tabspaceConnectBrowser = () => post('connected', {
      bridgeInfo: { connected: true, protocolVersion: 2, capabilities: ['sessions.read'] }
    })
    window.addEventListener('message', event => {
      const data = event.data
      if (event.source !== window || data.channel !== channel || data.source !== 'dashboard') return
      if (data.type === 'probe') {
        post('ready', { protocolVersion: 2 })
        post('connection-error', { error: { code, message: code } })
        return
      }
      if (data.type !== 'request' || !data.message) return
      const command = clone(data.message)
      window.__tabspaceBridgeCommands.push({ name: command.cmd, payload: command })
      if (command.cmd === 'CheckBookmarks') {
        post('native-message', { message: { cmd: 'ReturnBookmarks', bookmarks: clone(testSessions) } })
      } else if (command.cmd === 'CheckDefault') {
        post('native-message', {
          message: {
            cmd: 'ReturnDefault',
            id: command.name,
            value: command.name === 'tabspace-native-protocol-version' ? '2' : ''
          }
        })
      }
      post('request-complete', { requestId: data.requestId })
    })
  }, { testSessions: sessions, code: errorCode })

  const distRoot = path.resolve(__dirname, '..', 'dist')
  await page.route('http://127.0.0.1:8080/**', async route => {
    const pathname = new URL(route.request().url()).pathname
    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    const filePath = path.resolve(distRoot, relativePath)
    if (!filePath.startsWith(`${distRoot}${path.sep}`)) {
      await route.fulfill({ status: 404, body: '' })
      return
    }
    try {
      await fs.access(filePath)
      await route.fulfill({ path: filePath })
    } catch (_) {
      await route.fulfill({ status: 404, body: '' })
    }
  })
  await page.goto('http://127.0.0.1:8080/')
}

async function lastBridgeCommand(page, name) {
  return page.evaluate(commandName => {
    const commands = window.__tabspaceBridgeCommands.filter(command => command.name === commandName)
    return commands.at(-1) || null
  }, name)
}

async function bridgeCommands(page) {
  return page.evaluate(() => window.__tabspaceBridgeCommands)
}

async function bridgeCommandCount(page, name) {
  return page.evaluate(commandName => (
    window.__tabspaceBridgeCommands.filter(command => command.name === commandName).length
  ), name)
}

test('selects and moves multiple tabs to an existing session', async ({ page }) => {
  const bulkMoveSessions = [
    {
      ...sessions[0],
      sites: [
        ...sessions[0].sites,
        { title: 'Keep in Research', url: 'https://example.com/keep' }
      ]
    },
    sessions[1]
  ]
  await openDashboard(page, { initialSessions: bulkMoveSessions })

  const research = page.getByTestId('session-session-research')
  await research.hover()
  await research.getByTestId('bulk-select-tabs').click()
  await expect(research.getByTestId('bulk-move-bar')).toBeVisible()
  await expect(research.getByTestId('selected-tabs-count')).toHaveText('0 selected')
  await expect(research.locator('.del-item')).toHaveCount(0)
  await expect(research.getByTestId('restore-session')).toHaveCount(0)

  await research.getByTestId('select-site').nth(0).click()
  await research.getByTestId('select-site').nth(1).click()
  await expect(research.getByTestId('selected-tabs-count')).toHaveText('2 selected')
  await expect(research.getByTestId('bulk-move-submit')).toBeDisabled()

  await research.getByTestId('bulk-move-target').selectOption('session-reading')
  await expect(research.getByTestId('bulk-move-submit')).toBeEnabled()
  await research.getByTestId('bulk-move-submit').click()

  await expect.poll(() => page.evaluate(() => {
    return window.__tabspaceBridgeCommands
      .filter(command => command.name === 'UpdateSession')
      .map(command => ({
        uuid: command.payload.bookmarks[0].uuid,
        titles: command.payload.bookmarks[0].sites.map(site => site.title)
      }))
  })).toEqual([
    {
      uuid: 'session-reading',
      titles: ['GitHub Actions', 'OpenAI', 'Cloudflare Pages']
    },
    {
      uuid: 'session-research',
      titles: ['Keep in Research']
    }
  ])

  await expect(research.getByTestId('visible-site')).toHaveCount(1)
  await expect(research).toContainText('Keep in Research')
  const reading = page.getByTestId('session-session-reading')
  await expect(reading.getByTestId('visible-site')).toHaveCount(3)
  await expect(reading).toContainText('OpenAI')
  await expect(reading).toContainText('Cloudflare Pages')
})

test('moves selected tabs into a new session', async ({ page }) => {
  const bulkMoveSessions = [
    {
      ...sessions[0],
      sites: [
        ...sessions[0].sites,
        { title: 'Keep in Research', url: 'https://example.com/keep' }
      ]
    },
    sessions[1]
  ]
  await openDashboard(page, { initialSessions: bulkMoveSessions })

  const research = page.getByTestId('session-session-research')
  await research.hover()
  await research.getByTestId('bulk-select-tabs').click()
  await research.getByTestId('select-site').nth(0).click()
  await research.getByTestId('select-site').nth(1).click()
  await research.getByTestId('bulk-move-target').selectOption({ label: 'New Session' })
  await expect(research.getByTestId('bulk-move-submit')).toBeEnabled()

  // Every tab in a new session is this session again: the target goes away
  // and the choice made for part of the session does not carry over.
  await research.getByTestId('select-site').nth(2).click()
  await expect(research.getByTestId('bulk-move-new-session')).toHaveCount(0)
  await expect(research.getByTestId('bulk-move-submit')).toBeDisabled()
  await research.getByTestId('select-site').nth(2).click()
  await expect(research.getByTestId('bulk-move-new-session')).toHaveCount(1)

  const commandCount = await page.evaluate(() => window.__tabspaceBridgeCommands.length)
  await research.getByTestId('bulk-move-target').selectOption({ label: 'New Session' })
  await research.getByTestId('bulk-move-submit').click()

  // The source gives the tabs up before the new session claims them.
  await expect.poll(() => page.evaluate(start => (
    window.__tabspaceBridgeCommands.slice(start)
      .filter(command => ['UpdateSession', 'AppendSessions'].includes(command.name))
      .map(command => ({
        name: command.name,
        uuid: command.payload.bookmarks[0].uuid,
        titles: command.payload.bookmarks[0].sites.map(site => site.title)
      }))
  ), commandCount)).toEqual([
    { name: 'UpdateSession', uuid: 'session-research', titles: ['Keep in Research'] },
    { name: 'AppendSessions', titles: ['OpenAI', 'Cloudflare Pages'] }
  ])

  await expect(research.getByTestId('bulk-move-bar')).toHaveCount(0)
  await expect(research.getByTestId('visible-site')).toHaveCount(1)
  await expect(page.locator('.session')).toHaveCount(3)
  await expect(page.locator('.session').first()).toContainText('OpenAI')
})

test('splits the only session into a new one, with nothing to merge with', async ({ page }) => {
  await openDashboard(page, { initialSessions: [sessions[0]] })

  const research = page.getByTestId('session-session-research')
  await research.hover()
  await expect(research.getByTestId('merge-session')).toHaveCount(0)
  await research.getByTestId('bulk-select-tabs').click()
  await research.getByTestId('select-site').nth(0).click()
  await research.getByTestId('bulk-move-target').selectOption({ label: 'New Session' })
  await research.getByTestId('bulk-move-submit').click()

  await expect.poll(() => lastBridgeCommand(page, 'AppendSessions')).toMatchObject({
    payload: { bookmarks: [{ title: '', sites: [{ title: 'OpenAI', url: 'https://openai.com' }] }] }
  })
  await expect(page.locator('.session')).toHaveCount(2)
})

test('offers the upgrade instead of moving tabs into a new session past the Free limit', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    freeSessionLimit: 2
  })
  const commandCount = await page.evaluate(() => window.__tabspaceBridgeCommands.length)

  const research = page.getByTestId('session-session-research')
  await research.hover()
  await research.getByTestId('bulk-select-tabs').click()
  await research.getByTestId('select-site').nth(0).click()
  await research.getByTestId('bulk-move-target').selectOption({ label: 'New Session' })
  await research.getByTestId('bulk-move-submit').click()

  // Nothing leaves the source: the new session that would hold the tabs could
  // not be stored.
  await expect(page.getByTestId('plan-comparison')).toBeVisible()
  expect(await page.evaluate(start => (
    window.__tabspaceBridgeCommands.slice(start)
      .filter(command => ['UpdateSession', 'AppendSessions'].includes(command.name)).length
  ), commandCount)).toBe(0)
  await expect(research.getByTestId('visible-site')).toHaveCount(2)
})

test('keeps the dragged tab preview under the pointer', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  const research = page.getByTestId('session-session-research')
  const reading = page.getByTestId('session-session-reading')
  const sourceTabs = research.getByTestId('visible-site')
  await expect(sourceTabs).toHaveCount(2)

  const sourceBox = await sourceTabs.nth(0).boundingBox()
  const targetBox = await reading.getByTestId('visible-site').boundingBox()
  const start = {
    x: sourceBox.x + sourceBox.width - 12,
    y: sourceBox.y + sourceBox.height / 2
  }
  const target = {
    x: targetBox.x + targetBox.width - 12,
    y: targetBox.y + targetBox.height / 2
  }

  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x, start.y + 20, { steps: 4 })
  const preview = page.locator('.site-drag-fallback')
  await expect(preview).toBeVisible()
  await expect.poll(() => preview.evaluate(element => element.parentElement.tagName)).toBe('BODY')
  await page.mouse.move(target.x, target.y, { steps: 8 })

  const previewBox = await preview.boundingBox()
  expect(target.x).toBeGreaterThanOrEqual(previewBox.x)
  expect(target.x).toBeLessThanOrEqual(previewBox.x + previewBox.width)
  expect(target.y).toBeGreaterThanOrEqual(previewBox.y)
  expect(target.y).toBeLessThanOrEqual(previewBox.y + previewBox.height)
  await page.mouse.up()
})

// Homes in on the target while the drag is live: dropping a tab removes it from
// the source list and inserts a placeholder session, so the target keeps moving
// under the pointer.
async function dragTabOnto(page, sourceTab, targetTab) {
  const sourceBox = await sourceTab.boundingBox()
  let x = sourceBox.x + sourceBox.width - 12
  let y = sourceBox.y + sourceBox.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  y += 15
  await page.mouse.move(x, y, { steps: 4 })
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await page.waitForTimeout(50)
    const targetBox = await targetTab.boundingBox()
    const deltaX = targetBox.x + targetBox.width - 12 - x
    const deltaY = targetBox.y + targetBox.height / 2 - y
    if (Math.abs(deltaX) < 3 && Math.abs(deltaY) < 3) break
    x += Math.max(-15, Math.min(15, deltaX))
    y += Math.max(-15, Math.min(15, deltaY))
    await page.mouse.move(x, y)
  }
  await page.waitForTimeout(150)
  await page.mouse.up()
}

test('offers the AI actions on titles-only rows', async ({ page }) => {
  const splittableSessions = [
    {
      ...sessions[0],
      sites: [...sessions[0].sites, { title: 'Hacker News', url: 'https://news.ycombinator.com' }]
    },
    sessions[1]
  ]
  await openDashboard(page, {
    initialSessions: splittableSessions,
    nativeProtocolVersion: '2',
    subscriptionStatus: 'active',
    entitlementTier: 'pro'
  })
  // The menu overlays the list while the pointer rests on it, so step away
  // before touching a row.
  const chooseView = async mode => {
    await page.getByTestId('view-mode-menu').hover()
    await page.getByTestId(`view-mode-${mode}`).click()
    await page.mouse.move(0, 300)
    await expect(page.getByTestId('view-mode-titles')).toBeHidden()
  }
  await chooseView('titles')

  const research = page.getByTestId('titles-only-session-card').getByTestId('session-session-research')
  const reading = page.getByTestId('titles-only-session-card').getByTestId('session-session-reading')

  // Open stays the rightmost control on the row, with delete just ahead of it.
  const order = await research.locator('.titles-only-session-summary').evaluate(row => (
    [...row.querySelectorAll('button')].map(button => button.dataset.testid)
  ))
  expect(order.slice(-4)).toEqual(['ai-enhance-session', 'ai-split-session', 'delete-session', 'restore-session'])

  // Splitting needs at least three tabs; the single-tab session only enhances.
  await expect(reading.getByTestId('ai-enhance-session')).toHaveCount(1)
  await expect(reading.getByTestId('ai-split-session')).toHaveCount(0)

  await research.getByTestId('ai-enhance-session').click()
  await expect.poll(() => lastBridgeCommand(page, 'EnhanceSession')).toMatchObject({
    payload: { uuid: 'session-research' }
  })

  await chooseView('expanded')
  await chooseView('titles')
  await research.getByTestId('ai-split-session').click()
  await expect.poll(() => lastBridgeCommand(page, 'ClusterTabs')).toMatchObject({
    payload: { uuid: 'session-research' }
  })
})

test('trashes a session from a titles-only row', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [
      ...sessions,
      {
        uuid: 'session-discarded',
        title: 'Already trashed',
        timestamp: 1767398400000,
        comment: '',
        sites: [{ title: 'Example', url: 'https://example.com' }],
        tags: [{ name: '@Trash' }]
      }
    ],
    // The trashed session is filtered out of the default library view.
    expectedSessionCount: 2
  })

  const toggle = page.getByTestId('toggle-collapse')
  await page.getByTestId('view-mode-menu').hover()
  await page.getByTestId('view-mode-titles').click()
  await page.mouse.move(0, 300)
  await expect(toggle).toHaveAttribute('data-view-mode', 'titles')

  const titlesCard = page.getByTestId('titles-only-session-card')
  await titlesCard.getByTestId('session-session-research').getByTestId('delete-session').click()
  // A live session is tagged for the trash, not dropped: the same two-step
  // disposal the expanded cards use.
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-research', tags: [{ name: 'Work' }, { name: '@Trash' }] }] }
  })
  await expect(titlesCard.getByTestId('session-session-research')).toHaveCount(0)

  // A session already in the trash has nowhere left to go, so it is deleted.
  await page.getByTestId('filter-@Trash').click()
  await titlesCard.getByTestId('session-session-discarded').getByTestId('delete-session').click()
  await expect.poll(() => lastBridgeCommand(page, 'DeleteSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-discarded' }] }
  })
})

test('points a large library at the view switcher once', async ({ page }) => {
  await openDashboard(page, { initialSessions: manySessions })

  const hint = page.getByTestId('view-mode-hint')
  await expect(hint).toContainText('Three ways to see your sessions')
  await page.getByTestId('view-mode-hint-dismiss').click()
  await expect(hint).toBeHidden()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('tabspace-view-mode-hint-dismissed'))).toBe('true')
  await page.reload()
  await expect(page.getByTestId('toggle-collapse')).toBeVisible()
  await expect(page.getByTestId('view-mode-hint')).toBeHidden()
})

test('leaves a short library alone rather than pointing at the view switcher', async ({ page }) => {
  await openDashboard(page, { initialSessions: manySessions.slice(0, 10) })

  await expect(page.getByTestId('toggle-collapse')).toBeVisible()
  await expect(page.getByTestId('view-mode-hint')).toBeHidden()
})

test('keeps the view-switcher note away from people who already switched', async ({ page }) => {
  await openDashboard(page, { initialSessions: manySessions, preferredViewMode: 'compact' })

  await expect(page.getByTestId('toggle-collapse')).toHaveAttribute('data-view-mode', 'compact')
  await expect(page.getByTestId('view-mode-hint')).toBeHidden()
})

test('retires the view-switcher note when the switcher is used', async ({ page }) => {
  await openDashboard(page, { initialSessions: manySessions })

  await expect(page.getByTestId('view-mode-hint')).toBeVisible()
  await page.getByTestId('toggle-collapse').click()
  await expect(page.getByTestId('view-mode-hint')).toBeHidden()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('tabspace-view-mode-hint-dismissed'))).toBe('true')
})

test('lets a free user apply the split their weekly AI request paid for', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [
      {
        ...sessions[0],
        sites: [...sessions[0].sites, { title: 'Hacker News', url: 'https://news.ycombinator.com' }]
      },
      sessions[1]
    ],
    nativeProtocolVersion: '2',
    entitlementTier: 'free'
  })

  await page.getByTestId('session-session-research').getByTestId('ai-split-session').click()

  const modal = page.locator('.split-modal')
  await expect(modal).toBeVisible()
  await modal.locator('.split-btn-primary').click()

  // The split lands instead of hitting a paywall: Pro sells volume, not the feature.
  await expect(page.locator('.subscription-modal')).toHaveCount(0)
  await expect.poll(() => lastBridgeCommand(page, 'SaveSplitSessions')).toMatchObject({
    payload: { originalUuid: 'session-research' }
  })
  await expect(modal).toBeHidden()
  await expect(page.getByTestId('session-session-research')).toHaveCount(0)
  await expect(page.locator('.sessions-list')).toContainText('Topic A')

  // The original goes to Trash BEFORE the clusters are saved. Every tab in the
  // split is still saved in the original, and native's duplicate-tab filter
  // skips Trash but counts a live session: saved the other way round with
  // "Don't save duplicated tabs" on, every cluster is filtered down to nothing.
  const commands = await bridgeCommands(page)
  const trashIndex = commands.findIndex(command => command.name === 'UpdateSession'
    && command.payload.bookmarks[0].uuid === 'session-research'
    && command.payload.bookmarks[0].tags.some(tag => tag.name === '@Trash'))
  const saveIndex = commands.findIndex(command => command.name === 'SaveSplitSessions')
  expect(trashIndex).toBeGreaterThan(-1)
  expect(trashIndex).toBeLessThan(saveIndex)
  expect(commands[trashIndex].payload.bookmarks[0].tags).toEqual([{ name: 'Work' }, { name: '@Trash' }])
})

test('keeps the split preview open and restores the original when native stores nothing', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [
      {
        ...sessions[0],
        sites: [...sessions[0].sites, { title: 'Hacker News', url: 'https://news.ycombinator.com' }]
      },
      sessions[1]
    ],
    nativeProtocolVersion: '2',
    subscriptionStatus: 'active',
    entitlementTier: 'pro',
    splitSaveStoresNothing: true
  })

  await page.getByTestId('session-session-research').getByTestId('ai-split-session').click()
  const modal = page.locator('.split-modal')
  await expect(modal).toBeVisible()
  await modal.locator('.split-btn-primary').click()

  // The original is parked in Trash while the save is in flight …
  await expect(modal.locator('.split-btn-primary')).toBeDisabled()
  await expect(page.getByTestId('session-session-research')).toHaveCount(0)
  await expect.poll(() => lastBridgeCommand(page, 'SaveSplitSessions')).toMatchObject({
    payload: { originalUuid: 'session-research' }
  })

  // … and comes back once the refresh proves nothing was stored. The dialog
  // used to close here regardless, which read as "the button does nothing".
  await expect(page.getByTestId('split-save-error')).toContainText('could not save', { timeout: 15000 })
  await expect(modal).toBeVisible()
  await expect(modal.locator('.split-btn-primary')).toBeEnabled()
  await expect(page.getByTestId('session-session-research')).toHaveCount(1)
  await expect(page.locator('.session')).toHaveCount(2)
  expect(await lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-research', tags: [{ name: 'Work' }] }] }
  })
  expect(await bridgeCommandCount(page, 'SaveSplitSessions')).toBe(1)
})

test('names the Free limit the moment native refuses the split and puts the original back', async ({ page }) => {
  // The dashboard's own count allows the split (1 other session + 2 < 5), so
  // the refusal has to come from native — as it does when the library changed
  // on another device — and it must not take the ten-second fallback to show.
  await openDashboard(page, {
    initialSessions: [
      {
        ...sessions[0],
        sites: [...sessions[0].sites, { title: 'Hacker News', url: 'https://news.ycombinator.com' }]
      },
      sessions[1]
    ],
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    splitSaveError: 'session_limit_reached'
  })

  await page.getByTestId('session-session-research').getByTestId('ai-split-session').click()
  const modal = page.locator('.split-modal')
  await expect(modal).toBeVisible()
  await modal.locator('.split-btn-primary').click()

  await expect(page.getByTestId('split-save-error')).toContainText('limit of 5 saved sessions', { timeout: 3000 })
  await expect(page.locator('.subscription-modal')).toBeVisible()
  await expect(modal).toBeVisible()
  await expect(modal.locator('.split-btn-primary')).toBeEnabled()
  await expect(page.getByTestId('session-session-research')).toHaveCount(1)
  expect(await lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-research', tags: [{ name: 'Work' }] }] }
  })
})

test('offers the upgrade instead of a silent refusal when the split would pass the Free limit', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [
      {
        ...sessions[0],
        sites: [...sessions[0].sites, { title: 'Hacker News', url: 'https://news.ycombinator.com' }]
      },
      sessions[1]
    ],
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    freeSessionLimit: 2
  })

  await page.getByTestId('session-session-research').getByTestId('ai-split-session').click()
  const modal = page.locator('.split-modal')
  await expect(modal).toBeVisible()
  await modal.locator('.split-btn-primary').click()

  // The original would leave a Free slot behind in Trash, so the other live
  // session plus two clusters is what native counts: 1 + 2 > 2.
  await expect(page.locator('.subscription-modal')).toBeVisible()
  await expect(page.getByTestId('split-save-error')).toContainText('limit of 2 saved sessions')
  await expect(modal).toBeVisible()
  expect(await bridgeCommandCount(page, 'SaveSplitSessions')).toBe(0)
  expect(await bridgeCommandCount(page, 'UpdateSession')).toBe(0)
  await expect(page.getByTestId('session-session-research')).toHaveCount(1)
})

test('scrolls rather than squashing the tag filters in a short window', async ({ page }) => {
  const taggedSessions = Array.from({ length: 12 }, (unused, index) => ({
    uuid: `session-${index}`,
    title: `Session ${index + 1}`,
    timestamp: 1767225600000 + index,
    comment: '',
    sites: [{ title: `Example ${index}`, url: `https://example.com/${index}` }],
    tags: [{ name: `Tag ${String(index).padStart(2, '0')}` }]
  }))
  await page.setViewportSize({ width: 1280, height: 380 })
  await openDashboard(page, { initialSessions: taggedSessions })

  const sidebar = page.locator('.session-sidebar')
  const filters = sidebar.locator('.tag-filter')
  await expect(filters.first()).toBeVisible()

  // The rail is capped to the window, so its content has to overflow…
  const metrics = await sidebar.evaluate(element => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight
  }))
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight)

  // …and each filter has to keep its full height instead of being squeezed to
  // fit, which is what a column flex container does to its children by default.
  const heights = await filters.evaluateAll(elements => elements.map(element => (
    Math.round(element.getBoundingClientRect().height)
  )))
  const tallest = Math.max(...heights)
  for (const height of heights) expect(height).toBe(tallest)
  expect(tallest).toBeGreaterThanOrEqual(30)
})

test('keeps the tag filters and the toolbar pinned while the list scrolls', async ({ page }) => {
  const manySessions = Array.from({ length: 14 }, (unused, index) => ({
    uuid: `session-${index}`,
    title: `Session ${index + 1}`,
    timestamp: 1767225600000 + index,
    comment: '',
    sites: [
      { title: `Example ${index}`, url: `https://example.com/${index}` },
      { title: `Another ${index}`, url: `https://example.org/${index}` }
    ],
    tags: [{ name: index % 2 ? 'Work' : 'Reading' }]
  }))
  await openDashboard(page, { initialSessions: manySessions })

  const sidebar = page.locator('.session-sidebar')
  const hub = page.locator('.session-hub')
  const tops = async () => page.evaluate(() => ({
    sidebar: Math.round(document.querySelector('.session-sidebar').getBoundingClientRect().top),
    hub: Math.round(document.querySelector('.session-hub').getBoundingClientRect().top)
  }))

  const resting = await tops()
  expect(resting.sidebar).toBeGreaterThan(60)

  await page.evaluate(() => window.scrollTo(0, 700))
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(700)
  const pinned = await tops()
  expect(pinned.sidebar).toBe(16)
  expect(pinned.hub).toBe(16)
  await expect(sidebar.getByTestId('filter-all')).toBeInViewport()
  await expect(hub.getByTestId('add-session')).toBeInViewport()
})

test('marks the dashboard title with a Pro badge once subscribed', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions, nativeProtocolVersion: '2' })
  await expect(page.getByTestId('pro-badge')).toHaveCount(0)

  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    subscriptionStatus: 'active'
  })
  const badge = page.getByTestId('pro-badge')
  await expect(badge).toHaveText('Pro')
  await expect(badge).toHaveAttribute('aria-label', 'Pro')

  // Sits at the top right of the wordmark, not on its baseline.
  const placement = await page.locator('#title h1').evaluate(heading => {
    const wordmark = heading.firstChild.nodeType === Node.TEXT_NODE
      ? (() => {
        const range = document.createRange()
        range.selectNodeContents(heading.firstChild)
        return range.getBoundingClientRect()
      })()
      : heading.getBoundingClientRect()
    const badge = heading.querySelector('[data-testid="pro-badge"]').getBoundingClientRect()
    return {
      wordmarkTop: wordmark.top,
      wordmarkBottom: wordmark.bottom,
      wordmarkRight: wordmark.right,
      badgeTop: badge.top,
      badgeBottom: badge.bottom,
      badgeLeft: badge.left
    }
  })
  expect(placement.badgeLeft).toBeGreaterThanOrEqual(placement.wordmarkRight - 1)
  expect((placement.badgeTop + placement.badgeBottom) / 2)
    .toBeLessThan((placement.wordmarkTop + placement.wordmarkBottom) / 2)
})

test('maps protocol v2 Plus and keeps the weekly AI trial available', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    plusDisplayPrice: '$9.99'
  })

  await expect.poll(() => bridgeCommandCount(page, 'PrepareAI')).toBe(1)
  // Permanent Plus is not Pro: the weekly free-tier AI allowance still applies,
  // so the readout starts at five and one enhancement spends one of them.
  await expect(page.getByTestId('plan-status-link')).toContainText('5 AI')
  const card = page.getByTestId('session-session-research')
  await card.hover()
  await expect(card.getByTestId('ai-enhance-session')).toBeVisible()
  await card.getByTestId('ai-enhance-session').click()
  await expect.poll(() => bridgeCommandCount(page, 'EnhanceSession')).toBe(1)
  await expect(page.getByTestId('plan-status-link')).toContainText('4 AI')
  await page.getByTestId('settings-link').click()
  await expect(page.getByTestId('plan-status')).toContainText('Plus · Permanent')
  await expect(page.getByTestId('settings-plus-price')).toHaveText('$9.99')
  await expect(page.getByTestId('settings-plus-price')).toHaveCSS('text-decoration-line', 'line-through')
  await expect(page.getByTestId('settings-plus-summary')).toBeVisible()
  await page.getByTestId('settings-upgrade').click()
  // The plan story lives in one comparison table now; Settings also mentions
  // multi-browser, so scope the assertion to the table inside the dialog.
  const comparison = page.getByTestId('plan-comparison')
  await expect(comparison.getByText('Save from other browsers')).toBeVisible()
  await expect(comparison.getByRole('row', { name: /Auto-saved history/ })).toContainText(/7 days\s*30 days\s*1 year/)
  await expect(comparison.getByRole('columnheader', { name: /Plus/ })).toContainText('Your plan')
  await expect(page.getByTestId('modal-plus-price')).toHaveText('$9.99')
  await expect(page.getByTestId('modal-plus-price')).toHaveCSS('text-decoration-line', 'line-through')
  await expect(page.getByTestId('plan-yearly')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('plan-monthly')).toHaveAttribute('aria-pressed', 'false')
  await page.getByTestId('plan-monthly').click()
  await expect(page.getByTestId('plan-monthly')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('plan-yearly')).toHaveAttribute('aria-pressed', 'false')
  await page.getByTestId('subscription-submit').click()
  await expect.poll(() => lastBridgeCommand(page, 'PurchaseSubscription')).toMatchObject({
    payload: { productId: 'tabspace.pro.monthly' }
  })
})

test('never dresses a stale unlimited quota up as Pro for permanent Plus', async ({ page }) => {
  // Reproduces the production desync: the native tier cache says Plus while a
  // pre-change server quota (-1 = unlimited) is still in flight. The dashboard
  // must not claim "Pro" on the navbar or "Unlimited" in Settings for a Plus
  // user; the quota is unknown until the native side reports a consistent one.
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    quotaRemaining: -1
  })

  await expect(page.getByTestId('pro-badge')).toHaveCount(0)
  await expect(page.getByTestId('plan-status-link')).toHaveCount(0)
  await page.getByTestId('settings-link').click()
  await expect(page.getByTestId('plan-status')).toContainText('Plus · Permanent')
  await expect(page.getByText('Unlimited AI requests')).toHaveCount(0)
})

test('lets a Pro subscriber reopen the plan comparison from Settings', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'pro'
  })

  await page.getByTestId('settings-link').click()
  await expect(page.getByTestId('plan-status')).toContainText('Pro')
  // Upgrading is meaningless at this tier, but reading the plan is not.
  await expect(page.getByTestId('settings-upgrade')).toHaveCount(0)
  await page.getByTestId('settings-view-plans').click()

  await expect(page.getByTestId('pro-active-message')).toBeVisible()
  const comparison = page.getByTestId('plan-comparison')
  await expect(comparison.getByRole('columnheader', { name: /Pro/ })).toContainText('Your plan')
  // No purchase controls for someone who already subscribed.
  await expect(page.getByTestId('subscription-submit')).toHaveCount(0)
  await page.getByTestId('modal-manage-subscription').click()
  await expect.poll(() => lastBridgeCommand(page, 'PurchaseSubscription')).toBeTruthy()
})

test('offers lifetime Pro beside the subscriptions when the app can sell it', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    proLifetimeDisplayPrice: '$29.99'
  })

  await page.getByTestId('settings-link').click()
  await page.getByTestId('settings-upgrade').click()
  const lifetime = page.getByTestId('plan-lifetime')
  await expect(lifetime).toBeVisible()
  // The regular price is no sale, so nothing claims one.
  await expect(page.getByTestId('lifetime-sale-badge')).toHaveCount(0)
  // Annual stays the default; lifetime is a third way to pay for the same Pro.
  await expect(page.getByTestId('plan-yearly')).toHaveAttribute('aria-pressed', 'true')
  await expect(lifetime).toHaveAttribute('aria-pressed', 'false')
  await lifetime.click()
  await expect(lifetime).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('plan-yearly')).toHaveAttribute('aria-pressed', 'false')
  // Nothing is subscribed to here, so the action does not say so.
  await expect(page.getByTestId('subscription-submit')).toHaveText('Buy in Tab Space')
  await page.getByTestId('subscription-submit').click()
  await expect.poll(() => lastBridgeCommand(page, 'PurchaseSubscription')).toMatchObject({
    payload: { productId: 'tabspace.pro.lifetime' }
  })
})

test('labels lifetime Pro as a limited-time offer while the app reports a sale', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    proLifetimeDisplayPrice: '$29.99',
    proLifetimeOnSale: true
  })

  await page.getByTestId('settings-link').click()
  await page.getByTestId('settings-upgrade').click()
  await expect(page.getByTestId('plan-lifetime').getByTestId('lifetime-sale-badge')).toHaveText('Limited time')
})

test('mentions the yearly free trial only while the app reports one', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    proYearlyFreeTrial: { value: 7, unit: 'day' }
  })

  await page.getByTestId('settings-link').click()
  await page.getByTestId('settings-upgrade').click()
  await expect(page.getByTestId('plan-yearly-trial')).toHaveText('Free for 7 days')
})

test('promises no free trial when the app reports none', async ({ page }) => {
  // Older native builds never report one, and neither does a build whose
  // App Store offers no trial or whose customer already used it.
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free'
  })

  await page.getByTestId('settings-link').click()
  await page.getByTestId('settings-upgrade').click()
  await expect(page.getByTestId('plan-yearly')).toBeVisible()
  await expect(page.getByTestId('plan-yearly-trial')).toHaveCount(0)
})

test('never offers lifetime Pro through an app that cannot sell it', async ({ page }) => {
  // Older native builds send no lifetime price, and neither does one whose
  // App Store has taken the purchase off sale.
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free'
  })

  await page.getByTestId('settings-link').click()
  await page.getByTestId('settings-upgrade').click()
  await expect(page.getByTestId('plan-yearly')).toBeVisible()
  await expect(page.getByTestId('plan-lifetime')).toHaveCount(0)
  await expect(page.getByTestId('subscription-submit')).toHaveText('Subscribe in Tab Space')
})

test('shows a lifetime owner their plan with no subscription to manage', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'pro',
    hasLifetimePro: true,
    proLifetimeDisplayPrice: '$29.99'
  })

  await page.getByTestId('settings-link').click()
  await expect(page.getByTestId('plan-status')).toContainText('Pro · Permanent')
  await expect(page.getByTestId('manage-subscription')).toHaveCount(0)
  await page.getByTestId('settings-view-plans').click()
  await expect(page.getByTestId('pro-active-message')).toContainText('Tab Space Pro is yours permanently.')
  await expect(page.getByTestId('modal-manage-subscription')).toHaveCount(0)
  await expect(page.getByTestId('plan-lifetime')).toHaveCount(0)
})

test('keeps subscription management for a lifetime owner whose subscription still renews', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'pro',
    hasLifetimePro: true,
    hasActiveSubscription: true
  })

  await page.getByTestId('settings-link').click()
  await expect(page.getByTestId('manage-subscription')).toBeVisible()
  await expect(page.getByTestId('settings-lifetime-subscription-renews')).toBeVisible()
  await page.getByTestId('settings-view-plans').click()
  await expect(page.getByTestId('modal-lifetime-subscription-renews')).toBeVisible()
  await expect(page.getByTestId('modal-manage-subscription')).toBeVisible()
})

test('announces lifetime Pro once to Free users of an app that can sell it, before its price is known', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    hasActiveSubscription: false
  })

  const banner = page.getByTestId('lifetime-banner')
  await expect(banner).toBeVisible()
  // Nothing has judged the price yet, so no limited time is claimed.
  await expect(page.getByTestId('lifetime-banner-sale')).toHaveCount(0)
  await page.getByTestId('lifetime-banner-open').click()
  await expect(page.getByTestId('plan-lifetime')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('subscription-submit')).toHaveText('Buy in Tab Space')
  await expect(banner).toHaveCount(0)

  await page.reload()
  await expect(page.getByTestId('session-stats')).toBeVisible()
  await expect(page.getByTestId('lifetime-banner')).toHaveCount(0)
})

test('keeps the lifetime announcement from subscribers and from apps that cannot sell it', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'pro',
    hasActiveSubscription: true
  })
  await expect(page.getByTestId('session-stats')).toBeVisible()
  await expect(page.getByTestId('lifetime-banner')).toHaveCount(0)
})

test('shows no lifetime offer to an app older than 4.4', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free'
  })
  await expect(page.getByTestId('session-stats')).toBeVisible()
  await expect(page.getByTestId('lifetime-banner')).toHaveCount(0)
  await page.getByTestId('settings-link').click()
  await page.getByTestId('settings-upgrade').click()
  await expect(page.getByTestId('plan-lifetime')).toHaveCount(0)
})

test('picks up a purchase made in the host app when the tab regains focus', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    aiConsentAccepted: true
  })

  await page.getByTestId('settings-link').click()
  await page.getByTestId('settings-upgrade').click()
  await page.getByTestId('subscription-submit').click()
  await expect(page.getByTestId('subscription-submit')).toContainText('Continuing in the Tab Space app')

  // The purchase completes in the host app. Switching apps leaves the tab
  // "visible", so focus — not visibilitychange — is what brings the user back.
  await page.evaluate(() => {
    window.__tabspaceTest.setEntitlement('pro')
    window.dispatchEvent(new Event('focus'))
  })

  await expect(page.locator('.ai-toast')).toContainText('Your subscription is active')
  await expect(page.locator('.subscription-modal')).toHaveCount(0)
  await expect(page.getByTestId('plan-status')).toContainText('Pro')
  await expect(page.getByTestId('subscription-refresh-toast')).toHaveCount(0)
})

test('asks for a refresh when AI still reports the pre-purchase entitlement', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    aiConsentAccepted: true
  })

  await page.getByTestId('settings-link').click()
  await page.getByTestId('settings-upgrade').click()
  await page.getByTestId('subscription-submit').click()
  await expect(page.getByTestId('subscription-submit')).toContainText('Continuing in the Tab Space app')

  // Back from the host app, but the AI service is still answering on the old
  // token: offering the paywall again would ask for a second purchase.
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'))
    window.__tabspaceTest.emit('ReturnEnhancedSession', {
      uuid: 'session-research',
      error: 'quota_exceeded'
    })
  })

  const prompt = page.getByTestId('subscription-refresh-toast')
  await expect(prompt).toContainText('Refresh this page')
  await page.evaluate(() => { window.__tabspaceReloadMarker = true })
  await prompt.getByTestId('subscription-refresh-reload').click()
  await expect.poll(() => page.evaluate(() => window.__tabspaceReloadMarker)).toBeUndefined()
})

test('offers free library setup and explains Pro collection in Settings', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free'
  })

  await page.getByTestId('settings-link').click()
  const card = page.getByTestId('multi-browser-card')
  await expect(card).toBeVisible()
  await expect(card).toContainText('Access your library in any supported browser')
  await expect(card.getByTestId('multi-browser-downloads').locator('a')).toHaveCount(3)
  await expect(card.getByTestId('download-chrome'))
    .toHaveAttribute('href', 'https://chromewebstore.google.com/detail/tab-space/nhheanllfhaincfgjpdiacdnfgkipeep')
  await expect(card.getByTestId('download-edge'))
    .toHaveAttribute('href', 'https://microsoftedge.microsoft.com/addons/detail/tab-space/afpnlldgbkigccngpjclblbpjplbffel')
  await expect(card.getByTestId('download-firefox'))
    .toHaveAttribute('href', 'https://addons.mozilla.org/firefox/addon/tab-space/')
  await expect(card.getByTestId('multi-browser-chromium-note'))
    .toContainText('Brave, Vivaldi, Arc and other Chromium browsers work too')
  await expect(card.getByTestId('multi-browser-guide'))
    .toHaveAttribute('href', 'https://mytab.space/multi-browser.html')
  await expect(card.getByTestId('multi-browser-guide')).toHaveText('Overview')

  // Subscription, multi-browser, then AI lead the page: the paid features stay
  // above the general preferences.
  await expect(page.locator('.settings-content > .card').nth(0)).toHaveAttribute('data-testid', 'subscription-card')
  await expect(page.locator('.settings-content > .card').nth(1)).toHaveAttribute('data-testid', 'multi-browser-card')
  await expect(page.locator('.settings-content > .card').nth(2)).toContainText('AI')

  await card.getByTestId('multi-browser-upgrade').click()
  await expect(page.getByTestId('plan-comparison')).toBeVisible()
})

test('saves both sessions after dragging a tab across them', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  const research = page.getByTestId('session-session-research')
  const reading = page.getByTestId('session-session-reading')

  await dragTabOnto(page, research.getByTestId('visible-site').nth(0), reading.getByTestId('visible-site').last())

  // The dragged tab — not one of its neighbours — has to be the one that moves.
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: {
      bookmarks: [{
        uuid: 'session-reading',
        sites: [{ title: 'GitHub Actions' }, { title: 'OpenAI' }]
      }]
    }
  })
  // The emptied source is saved too, otherwise the tab reappears on refresh.
  const sourceUpdate = await page.evaluate(() => window.__tabspaceBridgeCommands
    .filter(command => command.name === 'UpdateSession')
    .map(command => command.payload.bookmarks[0])
    .find(bookmark => bookmark.uuid === 'session-research'))
  expect(sourceUpdate.sites.map(site => site.title)).toEqual(['Cloudflare Pages'])

  await expect(reading.getByTestId('visible-site')).toHaveCount(2)
  await expect(research.getByTestId('visible-site')).toHaveCount(1)
  await expect(research).not.toContainText('OpenAI')
})

test('uses the merge shortcut to select all tabs and merge session tags', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  const research = page.getByTestId('session-session-research')
  await research.hover()
  await research.getByTestId('merge-session').click()
  await expect(research.getByTestId('selected-tabs-count')).toHaveText('2 selected')
  await expect(research.getByTestId('toggle-select-all')).toHaveText('Deselect all')
  await expect(research.getByTestId('bulk-merge-hint')).toHaveText('Session tags will also be merged.')
  await expect(research.getByTestId('bulk-move-submit')).toHaveText('Merge')

  await research.getByTestId('bulk-move-target').selectOption('session-reading')
  await research.getByTestId('bulk-move-submit').click()

  await expect.poll(() => lastBridgeCommand(page, 'MergeSessions')).toMatchObject({
    payload: {
      bookmarks: [
        { uuid: 'session-reading' },
        { uuid: 'session-research' }
      ]
    }
  })
  expect(await bridgeCommandCount(page, 'DeleteSession')).toBe(0)
  await expect(research).toHaveCount(0)
  const reading = page.getByTestId('session-session-reading')
  await expect(reading.getByTestId('visible-site')).toHaveCount(3)
  await expect(reading.locator('.tag', { hasText: 'Work' })).toBeVisible()
})

test('loads, searches, filters and counts sessions', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await expect(page.getByTestId('session-session-research')).toContainText('Cloudflare Pages')
  await expect(page.getByTestId('session-stats')).toContainText('2 sessions')
  await expect(page.getByTestId('session-stats')).toContainText('3 tabs')

  await page.evaluate(() => document.fonts.ready)
  const dashboardLayout = await page.evaluate(() => {
    const title = document.querySelector('#title h1').getBoundingClientRect()
    const firstCard = document.querySelector('.session').getBoundingClientRect()
    const search = document.querySelector('#keyword').getBoundingClientRect()
    const bodyStyle = getComputedStyle(document.body)
    return {
      title: { x: title.x, y: title.y },
      firstCard: { x: firstCard.x },
      search: { y: search.y },
      backgroundAttachment: bodyStyle.backgroundAttachment,
      backgroundRepeat: bodyStyle.backgroundRepeat
    }
  })
  expect(Math.abs(dashboardLayout.title.x - dashboardLayout.firstCard.x)).toBeLessThanOrEqual(1)
  expect(dashboardLayout.title.y).toBeLessThan(dashboardLayout.search.y)
  expect(dashboardLayout.backgroundAttachment).toBe('fixed, fixed')
  expect(dashboardLayout.backgroundRepeat).toBe('no-repeat, no-repeat')

  await page.locator('#keyword').fill('cloudflare')
  await expect(page.locator('.session')).toHaveCount(1)
  const searchResult = page.getByTestId('session-session-research')
  await expect(searchResult).toContainText('Research')
  await expect(searchResult.getByTestId('visible-site')).toHaveCount(1)
  await expect(searchResult).toContainText('Cloudflare Pages')
  await expect(searchResult).not.toContainText('OpenAI')
  await expect(searchResult.getByTestId('search-match-count')).toContainText('1 / 2 tabs')
  await expect(page.getByTestId('session-stats')).toContainText('1 tab')

  const searchRowAlignment = await searchResult.getByTestId('visible-site').evaluate(element => ({
    titleX: element.querySelector('.site-title .link').getBoundingClientRect().x,
    urlX: element.querySelector('.site-url').getBoundingClientRect().x
  }))
  expect(Math.round(searchRowAlignment.urlX)).toBe(Math.round(searchRowAlignment.titleX))

  // The match count is the expander here; the card carries no separate button.
  await expect(searchResult.getByTestId('toggle-session-expansion')).toHaveCount(0)
  const searchExpansion = searchResult.getByTestId('search-match-count')
  await expect(searchExpansion).toHaveAttribute('aria-label', 'Expand session')
  await searchExpansion.click()
  await expect(searchResult.getByTestId('visible-site')).toHaveCount(2)
  await expect(searchResult).toContainText('OpenAI')
  await expect(searchExpansion).toHaveAttribute('aria-label', 'Collapse session')
  await searchExpansion.click()
  await expect(searchResult.getByTestId('visible-site')).toHaveCount(1)
  await expect(searchResult).not.toContainText('OpenAI')

  await page.locator('#keyword').fill('')
  await expect(page.locator('.session')).toHaveCount(2)
  await expect(searchResult.getByTestId('visible-site')).toHaveCount(2)
  await expect(searchResult.getByTestId('search-match-count')).toHaveCount(0)
  await expect(page.getByTestId('session-stats')).toContainText('3 tabs')

  await searchResult.hover()
  await searchResult.getByTestId('toggle-favorite').click()
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ comment: '' }] }
  })

  await page.getByTestId('filter-Work').click()
  await expect(page.getByTestId('session-session-research')).toBeVisible()
  await expect(page.getByTestId('session-session-reading')).toBeHidden()
  await page.getByTestId('filter-untagged').click()
  await expect(page.getByTestId('session-session-reading')).toBeVisible()
  await expect(page.getByTestId('session-session-research')).toBeHidden()
  await page.getByTestId('filter-all').click()
  await expect(page.locator('.session')).toHaveCount(2)
})

test('connects localhost through the Safari App Extension DOM bridge', async ({ page }) => {
  await openAppExtensionDashboard(page, sessions)

  await expect(page.locator('.session')).toHaveCount(2)
  await expect.poll(() => page.evaluate(() => window.__tabspace_bridge)).toBeUndefined()
  await expect.poll(() => bridgeCommandCount(page, 'CheckBookmarks')).toBeGreaterThan(0)
  await page.waitForTimeout(1200)
  await expect(page.locator('#bridgeStorage')).toHaveCount(0)
})

test('takes the library as one raw payload and reports the last mile back', async ({ page }) => {
  await page.addInitScript(testSessions => {
    const clone = value => JSON.parse(JSON.stringify(value))
    const bridgeEvent = name => `tabspace:app-extension:${name}`
    localStorage.setItem('tabspace-whats-new-seen-version', '4.1')
    window.__tabspaceBridgeCommands = []
    window.__tabspaceRawDelivery = false

    let acceptsRaw = false
    document.addEventListener(bridgeEvent('accepts-raw-bookmarks'), () => { acceptsRaw = true })
    document.addEventListener(bridgeEvent('probe'), () => {
      document.dispatchEvent(new CustomEvent(bridgeEvent('ready'), {
        detail: JSON.stringify({ protocolVersion: 1 })
      }))
    })
    document.addEventListener(bridgeEvent('command'), event => {
      const command = JSON.parse(event.detail)
      window.__tabspaceBridgeCommands.push(clone(command))
      if (command.name !== 'CheckBookmarks') return
      window.__tabspaceRawDelivery = acceptsRaw
      // The library exactly as the native side serialized it: one string, on
      // its own event, instead of that string nested inside another document.
      document.dispatchEvent(new CustomEvent(bridgeEvent('bookmarks'), {
        detail: JSON.stringify(testSessions)
      }))
    })
  }, sessions)

  await page.route('**/favicon.ico', route => route.fulfill({ status: 204, body: '' }))
  await page.goto('http://localhost:47317/')

  await expect(page.locator('.session')).toHaveCount(2)
  expect(await page.evaluate(() => window.__tabspaceRawDelivery)).toBe(true)
  await expect.poll(() => bridgeCommandCount(page, 'ReportDashboardTiming')).toBe(1)
})

test('waits before repeating an unanswered CheckBookmarks, but still repeats it', async ({ page }) => {
  await page.addInitScript(() => {
    const clone = value => JSON.parse(JSON.stringify(value))
    const bridgeEvent = name => `tabspace:app-extension:${name}`
    localStorage.setItem('tabspace-whats-new-seen-version', '4.1')
    window.__tabspaceBridgeCommands = []
    window.__tabspaceCheckBookmarksAt = []

    document.addEventListener(bridgeEvent('probe'), () => {
      document.dispatchEvent(new CustomEvent(bridgeEvent('ready'), {
        detail: JSON.stringify({ protocolVersion: 1 })
      }))
    })
    // Deliberately never answers: a native side still serializing a large
    // library, or one on a cold Core Data start, looks exactly like this.
    document.addEventListener(bridgeEvent('command'), event => {
      const command = clone(JSON.parse(event.detail))
      window.__tabspaceBridgeCommands.push(command)
      if (command.name === 'CheckBookmarks') window.__tabspaceCheckBookmarksAt.push(Date.now())
    })
  })

  await page.route('**/favicon.ico', route => route.fulfill({ status: 204, body: '' }))
  await page.goto('http://localhost:47317/')

  // It still recovers from a request that never landed — an unanswered first
  // attempt has to be repeated — but not at the old 250ms cadence, where every
  // repeat cost the native side another full context save, fetch and
  // serialization of the entire library.
  await expect.poll(() => bridgeCommandCount(page, 'CheckBookmarks')).toBe(2)
  const gap = await page.evaluate(() => {
    const times = window.__tabspaceCheckBookmarksAt
    return times[1] - times[0]
  })
  expect(gap).toBeGreaterThan(500)
})

test('defers card content for a library that is heavy in sessions but light in tabs', async ({ page }) => {
  await page.addInitScript(() => {
    const bridgeEvent = name => `tabspace:app-extension:${name}`
    localStorage.setItem('tabspace-whats-new-seen-version', '4.1')

    // 250 sessions holding one tab each: far past the point where rendering
    // every card's content hurts, but nowhere near the 1000-tab threshold that
    // used to be the only thing that switched deferring on.
    const library = []
    for (let s = 0; s < 250; s++) {
      library.push({
        uuid: `session-${s}`,
        title: `Space ${s}`,
        timestamp: 1767225600000 + s,
        comment: '',
        sites: [{ title: 'Example', url: `https://example.com/${s}` }],
        tags: []
      })
    }

    document.addEventListener(bridgeEvent('probe'), () => {
      document.dispatchEvent(new CustomEvent(bridgeEvent('ready'), {
        detail: JSON.stringify({ protocolVersion: 1 })
      }))
    })
    document.addEventListener(bridgeEvent('command'), event => {
      const command = JSON.parse(event.detail)
      if (command.name !== 'CheckBookmarks') return
      document.dispatchEvent(new CustomEvent(bridgeEvent('bookmarks'), {
        detail: JSON.stringify(library)
      }))
    })
  })

  await page.route('**/favicon.ico', route => route.fulfill({ status: 204, body: '' }))
  await page.goto('http://localhost:47317/')

  await expect(page.locator('.session')).toHaveCount(250)
  // Only the cards near the viewport carry their content; the rest wait.
  await expect.poll(
    () => page.locator('[data-expanded-content="deferred"]').count()
  ).toBeGreaterThan(200)
})

test('keeps housekeeping menus behind More and puts multi-browser in the bar', async ({ page }) => {
  await openAppExtensionDashboard(page, sessions)
  await expect(page.locator('.session')).toHaveCount(2)

  // The bar itself carries the multi-browser entry the menus made room for.
  const multiBrowser = page.getByTestId('multi-browser-link')
  await expect(multiBrowser).toBeVisible()
  await expect(multiBrowser).toHaveAttribute('href', 'https://mytab.space/multi-browser.html')

  // Export, import and backup are reachable, but only through More.
  await expect(page.getByTestId('export-menu')).toBeHidden()
  await page.getByTestId('more-menu').hover()
  for (const menu of ['export-menu', 'import-menu', 'backup-menu']) {
    await expect(page.getByTestId(menu)).toBeVisible()
  }
  await expect(page.getByTestId('export-menu').getByTestId('export-json')).toBeVisible()
})

test('reports render timing from a hidden tab, where no frame is ever painted', async ({ page }) => {
  await page.addInitScript(() => {
    // A background tab never gets a frame. Waiting for one used to make this
    // report say how long it took the person to look at the tab: the same
    // two-session library was reported as both 32ms and a clamped 60000ms.
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' })
    window.requestAnimationFrame = () => 0
  })
  await openAppExtensionDashboard(page, sessions)

  await expect(page.locator('.session')).toHaveCount(2)
  await expect.poll(() => lastBridgeCommand(page, 'ReportDashboardTiming')).not.toBeNull()
  const reported = await lastBridgeCommand(page, 'ReportDashboardTiming')
  expect(reported.data.dashboardRenderMs).toBeGreaterThanOrEqual(0)
  expect(reported.data.dashboardRenderMs).toBeLessThan(5_000)
})

test('enables AI and subscription UI through a capable companion WebExtension', async ({ page }) => {
  await openWebExtensionDashboard(page, [
    'sessions.read',
    'ai.v1',
    'suggestions.v1',
    'subscription.v1',
    'dashboard.ai.v1',
    'switcher.tabs.v1'
  ])

  await expect(page.locator('.session')).toHaveCount(2)
  await expect(page.getByTestId('ai-enhance-session').first()).toBeVisible()
  await expect.poll(() => bridgeCommandCount(page, 'PrepareAI')).toBe(1)
  await expect(page.getByTestId('switcher-hint-chip')).toContainText('search your open tabs')
  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(page.getByTestId('subscription-card')).toBeVisible()
  await expect.poll(() => bridgeCommandCount(page, 'CheckSubscriptionStatus')).toBeGreaterThan(0)
})

test('keeps AI hidden when an older WebExtension only forwards the native capability', async ({ page }) => {
  await openWebExtensionDashboard(page, ['sessions.read', 'ai.v1'])

  await expect(page.locator('.session')).toHaveCount(2)
  await expect(page.getByTestId('ai-enhance-session')).toHaveCount(0)
  await expect.poll(() => bridgeCommandCount(page, 'PrepareAI')).toBe(0)
  // A helper that predates the switcher cannot reach it, so nothing advertises
  // a shortcut this install does not answer.
  await expect(page.getByTestId('switcher-hint')).toHaveCount(0)
  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(page.getByTestId('subscription-card')).toHaveCount(0)
})

test('falls back to the legacy iframe bridge used by build 89', async ({ page }) => {
  const serializedSessions = JSON.stringify(sessions).replace(/</g, '\\u003c')
  await page.route('**/storage.html?method=get', route => route.fulfill({
    contentType: 'text/html',
    // The `\/` is the HTML-script escape convention: if this generated HTML is
    // ever embedded inside another script block, a raw `</script>` would close
    // that block early. ESLint cannot see that intent, so disable the rule here.
    /* eslint-disable no-useless-escape */
    body: `<!doctype html><script>
      const sessions = ${serializedSessions}
      window.addEventListener('message', event => {
        if (!event.data || event.data.cmd !== 'CheckDefault') return
        parent.postMessage({
          cmd: 'ReturnDefault',
          id: event.data.name,
          value: event.data.name === 'tabspace-native-protocol-version' ? '1' : ''
        }, '*')
      })
      setTimeout(() => parent.postMessage({
        cmd: 'ReturnBookmarks',
        bookmarks: JSON.stringify(sessions)
      }, '*'), 50)
    <\/script>`
    /* eslint-enable no-useless-escape */
  }))
  await page.route('**/favicon.ico', route => route.fulfill({ status: 204, body: '' }))
  await page.goto('http://localhost:47317/')

  await expect(page.locator('#bridgeStorage')).toHaveAttribute(
    'src',
    'https://static.mytab.space/storage.html?method=get'
  )
  await expect(page.locator('.session')).toHaveCount(2)
  await expect(page.getByTestId('session-session-research')).toBeVisible()
})

test('finds and safely deletes matches at the end of a session with thousands of tabs', async ({ page }) => {
  const sites = Array.from({ length: 5000 }, (_, index) => ({
    title: `Archived tab ${index + 1}`,
    url: `https://example.com/archive/${index + 1}`
  }))
  sites[2500] = { title: 'Middle needle reference', url: 'https://example.com/middle' }
  sites[4999] = { title: 'Needle at end', url: 'https://example.com/end' }

  const largeSession = {
    uuid: 'session-large',
    title: 'Large archive',
    timestamp: 1767225600000,
    comment: 'Keep this note',
    sites,
    tags: [{ name: 'Archive' }]
  }

  await openDashboard(page, { initialSessions: [largeSession], collapseSessions: true })
  const card = page.getByTestId('session-session-large')
  await expect(card.getByTestId('collapsed-site-icon')).toHaveCount(10)
  await expect(card.getByTestId('collapsed-site-overflow')).toHaveText('+4990')

  await page.locator('#keyword').fill('needle')
  await expect(card.getByTestId('visible-site')).toHaveCount(2)
  await expect(card.getByTestId('collapsed-site-icon')).toHaveCount(0)
  await expect(card.getByTestId('search-match-count')).toContainText('2 / 5000 tabs')
  await expect(page.getByTestId('session-stats')).toContainText('2 tabs')
  await expect(card.getByTestId('visible-site').first()).toContainText('Needle at end')

  const firstMatch = card.getByTestId('visible-site').first()
  await firstMatch.hover()
  await firstMatch.locator('.del-item').click()
  await expect.poll(() => page.evaluate(() => {
    const commands = window.__tabspaceBridgeCommands.filter(command => command.name === 'UpdateSession')
    const sitesInUpdate = commands.at(-1)?.payload?.bookmarks?.[0]?.sites || []
    return {
      count: sitesInUpdate.length,
      keptMiddleMatch: sitesInUpdate.some(site => site.title === 'Middle needle reference'),
      removedEndMatch: !sitesInUpdate.some(site => site.title === 'Needle at end'),
      comment: commands.at(-1)?.payload?.bookmarks?.[0]?.comment
    }
  })).toEqual({ count: 4999, keptMiddleMatch: true, removedEndMatch: true, comment: 'Keep this note' })

  await expect(card.getByTestId('visible-site')).toHaveCount(1)
  await expect(card.getByTestId('search-match-count')).toContainText('1 / 4999 tabs')

  await page.locator('#keyword').fill('')
  await expect(card.getByTestId('collapsed-site-icon')).toHaveCount(10)
  await expect(card.getByTestId('collapsed-site-overflow')).toHaveText('+4989')
})

test('renders highlighted titles as text instead of executable HTML', async ({ page }) => {
  const unsafeSession = {
    uuid: 'session-untrusted-title',
    title: '<strong>Needle session</strong>',
    timestamp: 1767225600000,
    comment: '',
    sites: [{
      title: '<img src=x onerror="throw new Error(\'unsafe title executed\')"> Needle page',
      url: 'https://example.com/needle'
    }],
    tags: [{ name: '<em>Needle tag</em>' }]
  }

  await openDashboard(page, { initialSessions: [unsafeSession] })
  await page.locator('#keyword').fill('needle')

  const card = page.getByTestId('session-session-untrusted-title')
  await expect(card.locator('.session-title strong')).toHaveCount(0)
  await expect(card.locator('.site-title img')).toHaveCount(0)
  await expect(card.locator('.tag em')).toHaveCount(0)
  await expect(card.locator('.highlight')).toHaveCount(4)
  await expect(card).toContainText('<img src=x')
})

test('collapses session favicons into an iOS-style stack after ten tabs', async ({ page }) => {
  const manyTabsSession = {
    ...sessions[0],
    uuid: 'session-many-tabs',
    sites: Array.from({ length: 12 }, (_, index) => ({
      title: `Tab ${index + 1}`,
      url: `https://example${index + 1}.com`
    }))
  }
  const tenTabsSession = {
    ...manyTabsSession,
    uuid: 'session-ten-tabs',
    sites: manyTabsSession.sites.slice(0, 10)
  }

  await openDashboard(page, { initialSessions: [manyTabsSession, tenTabsSession] })
  await page.getByTestId('toggle-collapse').click()
  await page.getByTestId('toggle-collapse').click()

  const card = page.getByTestId('session-session-many-tabs')
  const icons = card.getByTestId('collapsed-site-icon')
  await expect(icons).toHaveCount(10)
  await expect(card.getByTestId('collapsed-site-overflow')).toHaveText('+2')
  await expect(card.locator('.site-title')).toHaveCount(0)
  await expect(page.getByTestId('session-session-ten-tabs').getByTestId('collapsed-site-overflow')).toHaveCount(0)
  await expect.poll(() => icons.first().evaluate(element => getComputedStyle(element).borderRadius)).toBe('50%')

  // A collapsed card has no expand button: clicking its empty space expands it,
  // and the favicon row is the matching keyboard control.
  await expect(card.getByTestId('toggle-session-expansion')).toHaveCount(0)
  const sessionExpansion = card.getByTestId('site-list')
  await expect(sessionExpansion).toHaveAttribute('data-expander', 'true')
  await expect(sessionExpansion).toHaveAttribute('aria-label', 'Expand session')
  await card.locator('.session-header').click()
  await expect(card.getByTestId('visible-site')).toHaveCount(12)
  await expect(card.locator('.site-title')).toHaveCount(12)
  await expect(card.getByTestId('collapsed-site-icon')).toHaveCount(0)
  await expect(sessionExpansion).toHaveAttribute('aria-label', 'Collapse session')
  await expect(page.getByTestId('session-session-ten-tabs').getByTestId('collapsed-site-icon')).toHaveCount(10)
  await sessionExpansion.focus()
  await sessionExpansion.press('Enter')
  await expect(card.getByTestId('collapsed-site-icon')).toHaveCount(10)
  await expect(card.locator('.site-title')).toHaveCount(0)
  await sessionExpansion.press('Space')
  await expect(card.getByTestId('visible-site')).toHaveCount(12)
  await card.locator('.session-header').click()
  await expect(card.getByTestId('collapsed-site-icon')).toHaveCount(10)
  await expect.poll(() => icons.first().evaluate(element => getComputedStyle(element).borderRadius)).toBe('50%')

  const iconStyle = await icons.first().evaluate(element => {
    const style = getComputedStyle(element)
    const faviconStyle = getComputedStyle(element.querySelector('img'))
    return {
      width: style.width,
      height: style.height,
      borderRadius: style.borderRadius,
      faviconWidth: faviconStyle.width,
      faviconHeight: faviconStyle.height
    }
  })
  expect(iconStyle).toEqual({
    width: '28px',
    height: '28px',
    borderRadius: '50%',
    faviconWidth: '16px',
    faviconHeight: '16px'
  })

  const firstBox = await icons.nth(0).boundingBox()
  const secondBox = await icons.nth(1).boundingBox()
  const faviconBox = await icons.nth(0).locator('img').boundingBox()
  const overflowBox = await card.getByTestId('collapsed-site-overflow').boundingBox()
  const titleBox = await card.locator('.session-title').boundingBox()
  expect(Math.round(secondBox.x - firstBox.x)).toBe(20)
  expect(Math.round(firstBox.x)).toBe(Math.round(titleBox.x))
  expect(Math.round(faviconBox.x + faviconBox.width / 2)).toBe(Math.round(firstBox.x + firstBox.width / 2))
  expect(Math.round(faviconBox.y + faviconBox.height / 2)).toBe(Math.round(firstBox.y + firstBox.height / 2))
  expect(Math.round(overflowBox.y)).toBe(Math.round(firstBox.y))
  expect(Math.round(overflowBox.height)).toBe(Math.round(firstBox.height))
  await expect(card.locator('.collapsed-fav-img').first()).toHaveAttribute('src', /icon-webpage/)

  await expect.poll(() => page.evaluate(() => localStorage.getItem('tabspace-session-cards-collapsed'))).toBe('true')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('tabspace-session-cards-view-mode'))).toBe('compact')
  await page.reload()
  await expect(page.getByTestId('session-session-many-tabs').getByTestId('collapsed-site-icon')).toHaveCount(10)
  await expect(page.getByTestId('session-session-many-tabs').getByTestId('collapsed-site-overflow')).toHaveText('+2')
})

test('cycles through expanded, titles-only and compact session views', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  const toggle = page.getByTestId('toggle-collapse')
  await expect(toggle).toHaveAttribute('data-view-mode', 'expanded')
  await expect(toggle).toHaveAttribute('aria-label', 'Switch session view: Expanded')
  await expect(page.getByTestId('session-session-research').getByTestId('site-list'))
    .toHaveAttribute('data-site-drag-enabled', 'true')

  // Hovering the trigger names each view, so the cycle is not icon-only guesswork.
  await page.getByTestId('view-mode-menu').hover()
  await expect(page.getByTestId('view-mode-expanded')).toHaveText('Expanded')
  await expect(page.getByTestId('view-mode-expanded')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('view-mode-compact')).toHaveText('Compact')
  await expect(page.getByTestId('view-mode-titles')).toHaveText('Titles only')
  await page.getByTestId('view-mode-compact').click()
  await expect(toggle).toHaveAttribute('data-view-mode', 'compact')
  await expect(toggle).toHaveAttribute('aria-label', 'Switch session view: Compact')
  await page.getByTestId('view-mode-menu').hover()
  await page.getByTestId('view-mode-expanded').click()
  await expect(toggle).toHaveAttribute('data-view-mode', 'expanded')

  await toggle.click()
  await expect(toggle).toHaveAttribute('data-view-mode', 'titles')
  const titlesCard = page.getByTestId('titles-only-session-card')
  const researchRow = titlesCard.getByTestId('session-session-research')
  const readingRow = titlesCard.getByTestId('session-session-reading')
  await expect(page.locator('.session')).toHaveCount(1)
  await expect(researchRow.locator('.titles-only-session-title')).toHaveText('Research')
  await expect(readingRow.locator('.titles-only-session-title')).toHaveText('Reading list')
  await expect(researchRow.getByTestId('titles-only-session-count')).toHaveText('2 tabs')
  await expect(readingRow.getByTestId('titles-only-session-count')).toHaveText('1 tab')
  await expect.poll(() => researchRow.locator('.titles-only-session-title').evaluate(element => getComputedStyle(element).fontWeight)).toBe('400')
  const researchExpansionControl = researchRow.getByTestId('toggle-titles-only-session')
  await expect(researchExpansionControl.locator('svg')).toHaveCount(0)
  await expect.poll(() => researchExpansionControl.evaluate(element => getComputedStyle(element).position)).toBe('absolute')
  await expect.poll(() => researchExpansionControl.evaluate(element => getComputedStyle(element).cursor)).toBe('default')

  await researchRow.evaluate(row => {
    window.__titlesOnlyExpandStartedClipped = false
    const observer = new MutationObserver(() => {
      const details = row.querySelector('[data-testid="titles-only-session-details"]')
      if (details) {
        window.__titlesOnlyExpandStartedClipped = getComputedStyle(details).overflow === 'hidden'
          && details.getBoundingClientRect().height <= 1
        observer.disconnect()
      }
    })
    observer.observe(row, { childList: true, subtree: true })
  })
  await researchRow.locator('.titles-only-session-spacer').click()
  const researchDetails = researchRow.getByTestId('titles-only-session-details')
  await expect.poll(() => page.evaluate(() => window.__titlesOnlyExpandStartedClipped)).toBe(true)
  await expect.poll(() => researchDetails.evaluate(element => Math.max(...getComputedStyle(element).transitionDuration
    .split(',')
    .map(duration => Number.parseFloat(duration))))).toBe(0.2)
  await expect.poll(() => researchDetails.evaluate(element => getComputedStyle(element).overflow)).toBe('hidden')
  await expect(researchRow.getByTestId('visible-site')).toHaveCount(2)
  await expect(researchRow.getByTestId('site-list')).toHaveAttribute('data-site-drag-enabled', 'false')
  await expect(researchRow).toContainText('OpenAI')
  await researchExpansionControl.focus()
  await researchExpansionControl.press('Space')
  await expect(researchRow.getByTestId('visible-site')).toHaveCount(0)
  await researchExpansionControl.press('Enter')
  await expect(researchRow.getByTestId('visible-site')).toHaveCount(2)
  await expect(researchRow.getByTestId('edit-session')).toHaveCount(0)
  await expect(researchRow.getByTestId('add-tag')).toHaveCount(1)
  await expect(researchRow.getByTestId('toggle-favorite')).toHaveCount(1)
  await expect(researchRow.getByTestId('move-session-to-top')).toHaveCount(1)

  const firstTab = researchRow.getByTestId('visible-site').first()
  await firstTab.hover()
  await firstTab.locator('.del-item').click()
  await expect(researchRow.getByTestId('visible-site')).toHaveCount(1)
  await expect(researchRow.getByTestId('titles-only-session-count')).toHaveText('1 tab')

  await readingRow.locator('.titles-only-session-spacer').click()
  await expect(researchRow.getByTestId('visible-site')).toHaveCount(0)
  await expect(readingRow.getByTestId('visible-site')).toHaveCount(1)

  const readingTitle = readingRow.locator('.titles-only-session-title')
  await readingTitle.click()
  await expect.poll(() => readingTitle.evaluate(element => getComputedStyle(element).boxShadow)).toContain('rgb(250, 128, 114)')
  await readingTitle.fill('Reading later')
  await readingTitle.press('Enter')
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-reading', title: 'Reading later' }] }
  })
  await expect(readingRow.getByTestId('toggle-titles-only-session')).toHaveAttribute('aria-expanded', 'true')

  await readingRow.getByTestId('merge-session').click()
  await expect(readingRow.getByTestId('bulk-move-bar')).toBeVisible()
  await expect(readingRow.getByTestId('selected-tabs-count')).toHaveText('1 selected')
  await expect(readingRow.getByTestId('bulk-merge-hint')).toBeVisible()
  await readingRow.getByTestId('cancel-bulk-select').click()
  await expect(readingRow.getByTestId('bulk-move-bar')).toHaveCount(0)

  await titlesCard.evaluate(card => {
    window.__titlesOnlyMoveObserved = false
    window.__titlesOnlyMoveDuration = 0
    const observer = new MutationObserver(() => {
      const movingSession = card.querySelector('.titles-only-session.session-move')
      if (movingSession) {
        window.__titlesOnlyMoveObserved = true
        window.__titlesOnlyMoveDuration = Math.max(...getComputedStyle(movingSession).transitionDuration
          .split(',')
          .map(duration => Number.parseFloat(duration)))
        observer.disconnect()
      }
    })
    observer.observe(card, { attributes: true, attributeFilter: ['class'], subtree: true })
  })
  await readingRow.getByTestId('move-session-to-top').click()
  await expect.poll(() => lastBridgeCommand(page, 'UpSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-reading' }] }
  })
  await expect.poll(() => page.evaluate(() => window.__titlesOnlyMoveObserved)).toBe(true)
  await expect.poll(() => page.evaluate(() => window.__titlesOnlyMoveDuration)).toBe(0.2)
  await expect(titlesCard.locator('.titles-only-session').first()).toHaveAttribute('data-testid', 'session-session-reading')

  await researchRow.getByTestId('restore-session').click()
  await expect.poll(() => lastBridgeCommand(page, 'RestoreSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-research' }] }
  })
  await expect.poll(() => page.evaluate(() => window.__tabspaceRestoredSessions)).toEqual(['session-research'])
  await expect.poll(() => page.evaluate(() => localStorage.getItem('tabspace-session-cards-view-mode'))).toBe('titles')

  await page.reload()
  await expect(page.getByTestId('toggle-collapse')).toHaveAttribute('data-view-mode', 'titles')
  await expect(page.locator('.session')).toHaveCount(1)

  await page.getByTestId('toggle-collapse').click()
  await expect(page.getByTestId('toggle-collapse')).toHaveAttribute('data-view-mode', 'compact')
  await expect(page.getByTestId('session-session-research').getByTestId('collapsed-site-icon')).toHaveCount(2)
  await expect(page.getByTestId('session-session-research').getByTestId('site-list'))
    .toHaveAttribute('data-site-drag-enabled', 'false')

  await page.getByTestId('toggle-collapse').click()
  await expect(page.getByTestId('toggle-collapse')).toHaveAttribute('data-view-mode', 'expanded')
  await expect(page.locator('.session')).toHaveCount(2)
  await expect(page.getByTestId('session-session-research').getByTestId('visible-site')).toHaveCount(2)
  await expect(page.getByTestId('session-session-research').getByTestId('site-list'))
    .toHaveAttribute('data-site-drag-enabled', 'true')
})

test('keeps the expanded default for a large library while deferring offscreen content', async ({ page }) => {
  const largeLibrary = Array.from({ length: 11 }, (_, sessionIndex) => ({
    uuid: `large-${sessionIndex}`,
    title: `Large ${sessionIndex}`,
    timestamp: 1767225600000 + sessionIndex,
    comment: '',
    tags: [],
    sites: Array.from({ length: 100 }, (_, siteIndex) => ({
      title: `Tab ${sessionIndex}-${siteIndex}`,
      url: `https://example.com/${sessionIndex}/${siteIndex}`
    }))
  }))

  await openDashboard(page, { initialSessions: largeLibrary, serializedBookmarks: true })

  const toggle = page.getByTestId('toggle-collapse')
  await expect(toggle).toHaveAttribute('data-view-mode', 'expanded')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('tabspace-session-cards-view-mode'))).toBeNull()

  const firstSession = page.getByTestId('session-large-0')
  const lastSession = page.getByTestId('session-large-10')
  await expect(firstSession).toHaveAttribute('data-expanded-content', 'mounted')
  await expect(firstSession.getByTestId('visible-site')).toHaveCount(100)
  await expect(lastSession).toHaveAttribute('data-expanded-content', 'deferred')
  await expect(page.getByTestId('visible-site')).not.toHaveCount(1100)
  await expect.poll(() => page.evaluate(() => document.getElementsByTagName('*').length)).toBeLessThan(5000)

  // The card shells preserve the full scroll range, then mount their real tab
  // rows shortly before they enter the viewport. Once mounted they stay live,
  // so scrolling away cannot discard editing or drag state.
  await lastSession.scrollIntoViewIfNeeded()
  await expect(lastSession).toHaveAttribute('data-expanded-content', 'mounted')
  await expect(lastSession.getByTestId('visible-site')).toHaveCount(100)
  await firstSession.scrollIntoViewIfNeeded()
  await expect(lastSession).toHaveAttribute('data-expanded-content', 'mounted')
  await expect(lastSession.getByTestId('visible-site')).toHaveCount(100)
})

test('opens an 8666-session library without mounting all session cards', async ({ page }) => {
  const previewMode = process.env.TABSPACE_E2E_PREVIEW === '1'
  test.setTimeout(previewMode ? 31 * 60 * 1000 : 60000)
  const extremeLibrary = Array.from({ length: 8666 }, (_, sessionIndex) => ({
    uuid: `extreme-${sessionIndex}`,
    title: `Space ${sessionIndex}`,
    timestamp: 1767225600000 + sessionIndex,
    comment: '',
    tags: [],
    sites: [{
      title: `Tab ${sessionIndex}`,
      url: `https://example.com/${sessionIndex}`
    }]
  }))

  await openDashboard(page, {
    initialSessions: extremeLibrary,
    expectedSessionCount: 250,
    preferredViewMode: 'expanded',
    serializedBookmarks: true
  })

  const pagination = page.getByTestId('session-pagination')
  await expect(pagination).toBeVisible()
  await expect(pagination.getByTestId('pagination-range')).toHaveText('1–250 / 8666')
  await expect(page.getByTestId('paginated-session-cards').locator('.session')).toHaveCount(250)
  await expect(page.getByTestId('session-extreme-0')).toBeVisible()
  await expect(page.getByTestId('session-extreme-249')).toBeAttached()
  await expect(page.getByTestId('session-extreme-250')).toHaveCount(0)

  await pagination.getByTestId('pagination-next').click()
  await expect(pagination.getByTestId('pagination-range')).toHaveText('251–500 / 8666')
  await expect(page.getByTestId('paginated-session-cards').locator('.session')).toHaveCount(250)
  await expect(page.getByTestId('session-extreme-0')).toHaveCount(0)
  await expect(page.getByTestId('session-extreme-250')).toBeVisible()
  await expect(page.getByTestId('session-extreme-499')).toBeAttached()
  await expect(page.locator('[data-expanded-content="deferred"]')).toHaveCount(0)

  // Keep the real test page available for manual visual and performance
  // inspection without enabling Playwright's much slower debug instrumentation.
  if (previewMode) await page.waitForTimeout(30 * 60 * 1000)
})

test('paginates a large library before rendering cards in every view and search', async ({ page }) => {
  const paginatedLibrary = Array.from({ length: 1001 }, (_, sessionIndex) => ({
    uuid: `paginated-${sessionIndex}`,
    title: `Space ${sessionIndex}`,
    timestamp: 1767225600000 + sessionIndex,
    comment: '',
    tags: [],
    sites: [{
      title: `Tab ${sessionIndex}`,
      url: `https://example.com/${sessionIndex}`
    }]
  }))

  await openDashboard(page, {
    initialSessions: paginatedLibrary,
    expectedSessionCount: 250,
    preferredViewMode: 'expanded',
    serializedBookmarks: true
  })

  const pagination = page.getByTestId('session-pagination')
  await expect(pagination).toBeVisible()
  await expect(pagination.getByTestId('pagination-range')).toHaveText('1–250 / 1001')

  // The paginated branch deliberately does not expose session reordering:
  // page-local DOM indexes do not map directly onto the complete session list.
  const firstPaginatedSession = page.getByTestId('session-paginated-0')
  await firstPaginatedSession.hover()
  await expect(firstPaginatedSession.locator('.handle')).toHaveCount(0)
  const stackingLayers = await page.evaluate(() => ({
    pagination: Number.parseInt(getComputedStyle(document.querySelector('[data-testid="session-pagination"]')).zIndex, 10),
    hoveredCard: Number.parseInt(getComputedStyle(document.querySelector('[data-testid="session-paginated-0"]')).zIndex, 10)
  }))
  expect(stackingLayers.pagination).toBeGreaterThan(stackingLayers.hoveredCard)
  await firstPaginatedSession.evaluate(card => {
    const pagination = document.querySelector('[data-testid="session-pagination"]')
    window.scrollBy(0, card.getBoundingClientRect().top - pagination.getBoundingClientRect().top)
  })
  await firstPaginatedSession.hover({ position: { x: 10, y: 100 } })
  const paginationOwnsOverlap = await pagination.evaluate(element => {
    const rect = element.getBoundingClientRect()
    const topElement = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return element.contains(topElement)
  })
  expect(paginationOwnsOverlap).toBe(true)

  await pagination.getByTestId('pagination-next').click()
  await expect(pagination.getByTestId('pagination-range')).toHaveText('251–500 / 1001')
  await expect(page.getByTestId('session-paginated-0')).toHaveCount(0)
  await expect(page.getByTestId('session-paginated-250')).toBeVisible()
  await expect(page.getByTestId('paginated-session-cards').locator('.session')).toHaveCount(250)

  // Titles-only uses the same bounded result page instead of creating all
  // lightweight rows at once.
  await page.getByTestId('view-mode-menu').hover()
  await page.getByTestId('view-mode-titles').click()
  await expect(page.getByTestId('titles-only-session-card').locator('.titles-only-session')).toHaveCount(250)
  await expect(pagination.getByTestId('pagination-range')).toHaveText('251–500 / 1001')

  // Search normally leaves titles-only and returns to SessionCard. A broad
  // match must still reset to page one and stay capped at 250 components.
  await page.locator('#keyword').fill('Space')
  await expect(pagination.getByTestId('pagination-range')).toHaveText('1–250 / 1001')
  await expect(page.getByTestId('paginated-session-cards').locator('.session')).toHaveCount(250)

  await pagination.getByTestId('pagination-next').click()
  await expect(pagination.getByTestId('pagination-range')).toHaveText('251–500 / 1001')
  await page.getByTestId('add-session').click()
  await expect(pagination.getByTestId('pagination-range')).toHaveText('1–250 / 1002')
  await expect(page.locator('.session').first()).toHaveClass(/session-editing/)
  await expect(page.locator('.session').first().getByTestId('session-title-input')).toBeFocused()
  await expect(pagination.getByTestId('pagination-next')).toBeDisabled()
  await page.locator('.session').first().getByTestId('cancel-session-edit').click()
  await expect(pagination.getByTestId('pagination-range')).toHaveText('1–250 / 1001')
  await expect(pagination.getByTestId('pagination-next')).toBeEnabled()
})

test('cancelling an edit after a refresh keeps nothing the user cancelled', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  const card = page.getByTestId('session-session-research')

  await card.hover()
  await card.getByTestId('edit-session').click()
  await expect(card).toHaveClass(/session-editing/)
  // iCloud brings the same sessions again while the card is being edited.
  await page.evaluate(value => window.__tabspaceTest.emit('ReturnBookmarks', { value }), sessions)
  await expect(card).toHaveClass(/session-editing/)
  await expect(card.getByTestId('edit-site-url')).toHaveCount(2)

  await card.getByTestId('remove-edit-site').nth(1).click()
  await expect(card.getByTestId('edit-site-url')).toHaveCount(1)
  await card.getByTestId('cancel-session-edit').click()
  await expect(card).not.toHaveClass(/session-editing/)
  await expect(card.getByTestId('visible-site')).toHaveCount(2)

  await card.hover()
  await card.getByTestId('toggle-favorite').click()
  await expect.poll(async () => {
    const command = await lastBridgeCommand(page, 'UpdateSession')
    return command && command.payload.bookmarks[0].sites.length
  }).toBe(2)
})

test('creates a session and appends it through the native bridge', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await page.getByTestId('add-session').click()
  const newCard = page.locator('.session').first()
  await expect(newCard).toHaveClass(/session-editing/)
  await expect(newCard.getByTestId('session-title-input')).toBeFocused()
  await newCard.locator('.tab-edit').nth(0).fill('https://example.com/new')
  await newCard.locator('.tab-edit').nth(1).fill('New tab')
  await newCard.getByTestId('save-session').click()

  await expect.poll(() => lastBridgeCommand(page, 'AppendSessions')).toMatchObject({
    payload: {
      bookmarks: [{ sites: [{ title: 'New tab', url: 'https://example.com/new' }] }]
    }
  })
  await expect(page.locator('.session')).toHaveCount(3)
  await expect(page.locator('.session').first()).toContainText('New tab')
})

test('offers an upgrade instead of a third session on Free', async ({ page }) => {
  const fullLibrary = Array.from({ length: 2 }, (_, index) => ({
    ...sessions[0],
    uuid: `session-${index}`,
    title: `Session ${index}`,
    tags: []
  }))
  await openDashboard(page, {
    initialSessions: fullLibrary,
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    freeSessionLimit: 2
  })
  const appendCount = await bridgeCommandCount(page, 'AppendSessions')

  await page.getByTestId('add-session').click()

  // The native side would refuse the save, so no card is offered for editing
  // and nothing is sent: a refused session must never look stored.
  await expect(page.getByTestId('plan-comparison')).toBeVisible()
  await expect(page.locator('.session')).toHaveCount(2)
  await expect(page.locator('.session-editing')).toHaveCount(0)
  expect(await bridgeCommandCount(page, 'AppendSessions')).toBe(appendCount)
})

test('drops the new session card when the native side reports the Free limit', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free'
  })

  await page.getByTestId('add-session').click()
  const newCard = page.locator('.session').first()
  await newCard.locator('.tab-edit').nth(0).fill('https://example.com/new')
  await newCard.locator('.tab-edit').nth(1).fill('New tab')
  // The native side owns the verdict: reply as it does when the library filled
  // up elsewhere between opening the editor and saving.
  await page.evaluate(() => window.__tabspaceTest.emit('SessionLimitReached', { limit: 2 }))

  await expect(page.getByTestId('plan-comparison')).toBeVisible()
  await expect(page.locator('.session')).toHaveCount(2)
  await expect(page.locator('.session').first()).not.toContainText('New tab')
})

test('opens a soft upgrade after the first successful session without claiming the allowance is used', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [],
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    freeSessionLimit: 2
  })

  await page.evaluate(() => window.__tabspaceTest.emit('SessionUpgradeSuggested', { limit: 2 }))

  await expect(page.getByTestId('plan-comparison')).toBeVisible()
  await expect(page.getByTestId('session-allowance-exhausted-message')).toHaveCount(0)
  await expect(page.getByTestId('plan-comparison').locator('.row').nth(2)).toContainText('2')
})

test('saves the second Free session before reporting that the allowance is used', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [sessions[0]],
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    freeSessionLimit: 2
  })

  await page.getByTestId('add-session').click()
  const newCard = page.locator('.session').first()
  await newCard.locator('.tab-edit').nth(0).fill('https://example.com/second')
  await newCard.locator('.tab-edit').nth(1).fill('Second session')
  await newCard.getByTestId('save-session').click()

  await expect(page.locator('.session')).toHaveCount(2)
  await expect(page.locator('.session').first()).toContainText('Second session')
  await expect(page.getByTestId('session-allowance-exhausted-message')).toBeVisible()
})

// Cancel used to restore nothing once the card had been away, and the next
// favorite or pin then deleted the emptied session without the Trash.
test('leaving the view while editing puts the session back', async ({ page }) => {
  await openDashboard(page, {
    expectedSessionCount: sessions.length,
    initialSessions: [...sessions, {
      uuid: 'session-trashed', title: 'Trashed', timestamp: 1, order: 1,
      tags: [{ name: '@Trash' }], sites: [{ title: 'Old', url: 'https://example.com/old' }]
    }]
  })
  const card = page.getByTestId('session-session-research')
  await card.hover()
  await card.getByTestId('edit-session').click()
  await card.getByTestId('remove-edit-site').first().click()
  await card.getByTestId('remove-edit-site').first().click()
  await expect(card.getByTestId('remove-edit-site')).toHaveCount(0)

  await page.getByTestId('filter-@Trash').click()
  await expect(card).toHaveCount(0)
  await page.getByTestId('filter-all').click()

  await expect(card).not.toHaveClass(/session-editing/)
  await expect(card.getByTestId('visible-site')).toHaveCount(2)
  await card.hover()
  await card.getByTestId('toggle-favorite').click()
  await expect.poll(() => bridgeCommandCount(page, 'UpdateSession')).toBe(1)
  expect(await bridgeCommandCount(page, 'DeleteSession')).toBe(0)
  await expect(card.getByTestId('visible-site')).toHaveCount(2)
})

test('edits a complete session with modern controls and can cancel or save', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  const card = page.getByTestId('session-session-research')
  const updateCount = await bridgeCommandCount(page, 'UpdateSession')

  await card.hover()
  await card.getByTestId('edit-session').click()
  await expect(card).toHaveClass(/session-editing/)
  await expect(card.getByTestId('session-title-input')).toBeFocused()
  await expect(card.getByTestId('cancel-session-edit')).toBeVisible()
  await expect(card.getByTestId('save-session')).toHaveText('Save changes')
  await expect(card.getByTestId('restore-session')).toHaveCount(0)
  await expect(card.getByTestId('delete-session')).toHaveCount(0)
  await expect(card.getByTestId('export-session-menu')).toHaveCount(0)
  await expect(card.getByTestId('add-tag')).toHaveCount(0)
  await expect(card.getByTestId('toggle-favorite')).toHaveCount(0)
  await expect(card.getByTestId('edit-site-url')).toHaveCount(2)
  await expect(card.getByTestId('edit-site-title')).toHaveCount(2)
  await expect.poll(() => card.getByTestId('save-session').evaluate(element => getComputedStyle(element).minHeight))
    .toBe('34px')

  await card.getByTestId('session-title-input').fill('Discarded title')
  await card.getByTestId('edit-site-title').first().fill('Discarded tab')
  await card.getByTestId('remove-edit-site').nth(1).click()
  await card.getByTestId('add-edit-site').click()
  await expect(card.getByTestId('edit-site-url')).toHaveCount(2)
  await card.getByTestId('cancel-session-edit').click()

  await expect(card).not.toHaveClass(/session-editing/)
  await expect(card.locator('.session-title')).toHaveText('Research')
  await expect(card.getByTestId('visible-site')).toHaveCount(2)
  await expect(card).toContainText('OpenAI')
  await expect(card).toContainText('Cloudflare Pages')
  await expect.poll(() => bridgeCommandCount(page, 'UpdateSession')).toBe(updateCount)

  await card.hover()
  await card.getByTestId('edit-session').click()
  await card.getByTestId('session-title-input').fill('Modern research')
  await card.getByTestId('edit-site-title').first().fill('OpenAI home')
  await card.getByTestId('add-edit-site').click()
  await card.getByTestId('edit-site-url').last().fill('https://example.com/reference')
  await card.getByTestId('session-title-input').press('Control+Enter')

  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: {
      bookmarks: [{
        uuid: 'session-research',
        title: 'Modern research',
        sites: [
          { title: 'OpenAI home', url: 'https://openai.com' },
          { title: 'Cloudflare Pages', url: 'https://developers.cloudflare.com/pages/' },
          { title: 'https://example.com/reference', url: 'https://example.com/reference' }
        ]
      }]
    }
  })
  await expect(card).not.toHaveClass(/session-editing/)
  await expect(card.locator('.session-title')).toHaveText('Modern research')
})

test('edits a session and sends changes through the native bridge', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  const card = page.getByTestId('session-session-research')
  await card.hover()

  const title = card.locator('.session-title')
  await title.click()
  await title.fill('Renamed research')
  await title.press('Enter')
  await expect(title).toHaveText('Renamed research')
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ title: 'Renamed research' }] }
  })

  await card.hover()
  await card.locator('.del-item').first().click()
  await expect(card.locator('.session-sites li')).toHaveCount(1)
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ sites: [{ title: 'Cloudflare Pages' }] }] }
  })

  await card.hover()
  await card.getByTestId('add-tag').click()
  const tagInput = card.getByTestId('tag-input')
  await tagInput.fill('Project')
  await expect(tagInput).toHaveValue('Project')
  await tagInput.press('Tab')
  await expect(card.locator('.tag', { hasText: 'Project' })).toBeVisible()
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ tags: [{ name: 'Work' }, { name: 'Project' }] }] }
  })
})

test('suggests existing tags and supports pointer and keyboard selection', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [
      { ...sessions[0], tags: [{ name: 'Work' }, { name: 'Personal' }] },
      sessions[1]
    ]
  })
  const reading = page.getByTestId('session-session-reading')

  await reading.hover()
  await reading.getByTestId('add-tag').click()
  let tagInput = reading.getByTestId('tag-input')
  await tagInput.fill('Prs')
  await reading.getByRole('option', { name: 'Personal' }).click()
  await expect(reading.locator('.tag', { hasText: 'Personal' })).toBeVisible()

  await reading.hover()
  await reading.getByTestId('add-tag').click()
  tagInput = reading.getByTestId('tag-input')
  const workOption = reading.getByRole('option', { name: 'Work' })

  await expect(tagInput).toBeFocused()
  await expect(workOption).toBeVisible()
  await tagInput.fill('Wr')
  await expect(workOption).toBeVisible()
  await tagInput.press('ArrowDown')
  await expect(workOption).toHaveAttribute('aria-selected', 'true')
  await tagInput.press('Enter')

  await expect(reading.locator('.tag', { hasText: 'Work' })).toBeVisible()
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: {
      bookmarks: [{
        uuid: 'session-reading',
        tags: [{ name: 'Personal' }, { name: 'Work' }]
      }]
    }
  })
})

test('restores, favorites, reorders, trashes and permanently deletes sessions', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  const research = page.getByTestId('session-session-research')

  await research.getByTestId('restore-session').click()
  await expect.poll(() => lastBridgeCommand(page, 'RestoreSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-research' }] }
  })

  await research.hover()
  await research.getByTestId('toggle-favorite').click()
  // @Favorite is a system tag: no pill on the card, but the sidebar gains a Favorite filter
  await expect(research.locator('.tag', { hasText: '@Favorite' })).toHaveCount(0)
  await expect(page.getByTestId('filter-@Favorite')).toBeVisible()
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-research', tags: [{ name: 'Work' }, { name: '@Favorite' }] }] }
  })

  const reading = page.getByTestId('session-session-reading')
  await reading.hover()
  await reading.getByTestId('move-session-to-top').click()
  await expect(page.locator('.session').first()).toHaveAttribute('id', 'session-reading')
  await expect.poll(() => lastBridgeCommand(page, 'UpSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-reading' }] }
  })

  await research.getByTestId('delete-session').click()
  await expect(research).toBeHidden()
  const sidebarFilterOrder = await page.locator('.session-sidebar > .tag-filter').evaluateAll(filters => (
    filters.map(filter => filter.getAttribute('data-testid'))
  ))
  expect(sidebarFilterOrder.indexOf('filter-@Trash')).toBe(
    sidebarFilterOrder.indexOf('filter-untagged') + 1
  )
  await page.getByTestId('filter-@Trash').click()
  await expect(research).toBeVisible()
  await expect(page.getByTestId('export-menu')).toHaveCount(0)
  await expect(research.getByTestId('export-session-menu')).toHaveCount(0)
  await expect(page.getByTestId('add-session')).toHaveCount(0)
  await page.getByTestId('empty-trash').click()
  await expect(research).toHaveCount(0)
  await expect.poll(() => lastBridgeCommand(page, 'DeleteSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-research' }] }
  })
})

test('pins a session above the others and never shows @Pinned as a tag', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  const research = page.getByTestId('session-session-research')
  const reading = page.getByTestId('session-session-reading')

  await reading.hover()
  await reading.getByTestId('toggle-pin').click()
  // The tag goes first: an update carries the card's old order.
  await expect.poll(() => lastBridgeCommand(page, 'UpSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-reading' }] }
  })
  const commands = await page.evaluate(() => window.__tabspaceBridgeCommands.map(command => command.name))
  expect(commands.lastIndexOf('UpdateSession')).toBeLessThan(commands.lastIndexOf('UpSession'))
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-reading', tags: [{ name: '@Pinned' }] }] }
  })
  await expect(page.locator('.session').first()).toHaveAttribute('id', 'session-reading')
  await expect(reading.locator('.tag', { hasText: '@Pinned' })).toHaveCount(0)
  await expect(page.getByTestId('filter-@Pinned')).toHaveCount(0)
  await page.mouse.move(0, 0)
  await expect(reading.getByTestId('toggle-pin')).toHaveAttribute('aria-pressed', 'true')
  await expect(research.getByTestId('toggle-pin')).toHaveCount(0)

  // Moving an unpinned session to the top keeps it below the pinned one.
  await research.hover()
  await research.getByTestId('move-session-to-top').click()
  await expect.poll(() => lastBridgeCommand(page, 'UpSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-research' }] }
  })
  await expect(page.locator('.session').first()).toHaveAttribute('id', 'session-reading')

  await reading.hover()
  await reading.getByTestId('toggle-pin').click()
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ uuid: 'session-reading', tags: [] }] }
  })
  await expect(page.locator('.session').first()).toHaveAttribute('id', 'session-research')
})

test('lists pinned sessions first in every view but Trash', async ({ page }) => {
  const session = (uuid, tags) => ({
    uuid,
    title: uuid,
    timestamp: 1767225600000,
    comment: '',
    sites: [{ title: `${uuid} page`, url: `https://example.com/${uuid}` }],
    tags: tags.map(name => ({ name }))
  })
  await openDashboard(page, {
    initialSessions: [
      session('plain', ['Work']),
      session('binned', ['@Trash']),
      session('pinned', ['Work', '@pinned']),
      session('pinned-binned', ['@Pinned', '@Trash'])
    ],
    expectedSessionCount: 2
  })
  const ids = () => page.locator('.session').evaluateAll(cards => cards.map(card => card.id))
  await expect.poll(ids).toEqual(['pinned', 'plain'])
  await page.getByTestId('filter-Work').click()
  await expect.poll(ids).toEqual(['pinned', 'plain'])
  await page.getByTestId('filter-@Trash').click()
  await expect.poll(ids).toEqual(['binned', 'pinned-binned'])
  await expect(page.getByTestId('session-pinned-binned').getByTestId('toggle-pin')).toHaveCount(0)
})

test('a pinned session dragged to the end of the pinned ones stays under them', async ({ page }) => {
  const session = (uuid, order, tags) => ({
    uuid,
    title: uuid,
    timestamp: 1767225600000,
    order,
    comment: '',
    sites: [{ title: `${uuid} page`, url: `https://example.com/${uuid}` }],
    tags: tags.map(name => ({ name }))
  })
  // c was saved after a and b were pinned, so it is newer than both.
  await openDashboard(page, {
    initialSessions: [
      session('c', 10, []),
      session('a', 5, ['@Pinned']),
      session('b', 3, ['@Pinned']),
      session('d', 1, [])
    ],
    expectedSessionCount: 4
  })
  const ids = () => page.locator('.session').evaluateAll(cards => cards.map(card => card.id))
  await expect.poll(ids).toEqual(['a', 'b', 'c', 'd'])

  const source = page.getByTestId('session-a')
  const target = page.getByTestId('session-b')
  await source.hover()
  const handleBox = await source.locator('.handle').boundingBox()
  const targetBox = await target.boundingBox()
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 20, { steps: 4 })
  await page.mouse.move(handleBox.x + handleBox.width / 2, targetBox.y + targetBox.height * 0.8, { steps: 12 })
  await page.mouse.up()

  // The app puts a just above d, which is under b, instead of above c.
  await expect.poll(async () => {
    const command = await lastBridgeCommand(page, 'MoveSession')
    return command && command.payload.uuids
  }).toEqual(['a', 'd'])
})

test('drops unused-tag suggestions about @Pinned from older Mac builds', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    subscriptionStatus: 'active',
    entitlementTier: 'pro',
    suggestions: [{
      id: 'orphan-pinned',
      type: 'orphanTags',
      sessionUuids: ['session-reading'],
      tagNames: ['@Pinned'],
      confidence: 1,
      impact: 1
    }, {
      id: 'orphan-personal',
      type: 'orphanTags',
      sessionUuids: ['session-reading'],
      tagNames: ['Personal'],
      confidence: 1,
      impact: 1
    }]
  })

  const organize = page.getByTestId('organize-library')
  await expect(organize).toBeVisible()
  await expect(organize.getByTestId('organize-suggestion-count')).toHaveText('1')
})

test('refreshes sessions after a native remote-change notification', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  const initialChecks = await bridgeCommandCount(page, 'CheckBookmarks')

  await page.evaluate(() => {
    window.__tabspaceTest.setSessions([{
      uuid: 'session-synced',
      title: 'Synced from another device',
      timestamp: 1767398400000,
      comment: '',
      sites: [{ title: 'Synced tab', url: 'https://example.com/synced' }],
      tags: []
    }])
    window.__tabspaceTest.emit('SessionsChangedRemotely')
  })

  await expect(page.getByTestId('session-session-synced')).toBeVisible()
  await expect(page.getByTestId('session-session-research')).toHaveCount(0)
  await expect.poll(() => bridgeCommandCount(page, 'CheckBookmarks')).toBeGreaterThan(initialChecks)
})

test('shows a safe empty state when there are no sessions', async ({ page }) => {
  await openDashboard(page, { initialSessions: [] })

  const guide = page.getByTestId('first-save-guide')
  await expect(guide).toContainText('Save your first space')
  await expect(guide).toContainText('click the Tab Space button in the toolbar')
  await expect(guide).toContainText('Save & close tabs')
  await expect(guide.locator('.toolbar-button img')).toBeVisible()
  await expect(page.getByTestId('ios-banner')).toHaveCount(0)
  // The empty state is the only "nothing here" message on an empty dashboard.
  await expect(page.locator('.session-placeholder')).toHaveCount(0)
  await expect(page.getByTestId('session-stats')).toContainText('0 sessions')
  await expect(page.getByTestId('session-stats')).toContainText('0 tabs')
})

test('keeps the first-save guide when the only sessions are in trash', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [{ ...sessions[0], tags: [{ name: '@Trash' }] }],
    expectedSessionCount: 0
  })

  await expect(page.getByTestId('first-save-guide')).toBeVisible()
  // The guide is the only "nothing here" message; the filter placeholder would
  // repeat it.
  await expect(page.locator('.session-placeholder')).toHaveCount(0)
  await expect(page.getByTestId('ios-banner')).toHaveCount(0)

  // The Trash view was asked for, so the list it holds is what belongs there.
  await page.getByTestId('filter-@Trash').click()
  await expect(page.getByTestId('session-session-research')).toBeVisible()
  await expect(page.getByTestId('first-save-guide')).toHaveCount(0)
})

test('waits until the first saved session before showing the iOS banner', async ({ page }) => {
  await openDashboard(page, { initialSessions: [] })
  await expect(page.getByTestId('ios-banner')).toHaveCount(0)

  await page.evaluate(sessionFixtures => {
    window.__tabspaceTest.setSessions(sessionFixtures)
    window.__tabspaceTest.emit('SessionsChangedRemotely')
  }, [sessions[0]])

  await expect(page.getByTestId('first-save-guide')).toHaveCount(0)
  await expect(page.getByTestId('ios-banner')).toBeVisible()
})

test('still opens the iOS banner on explicit request before the first save', async ({ page }) => {
  await openDashboard(page, { initialSessions: [] })

  await page.getByTestId('ios-app-link').click()
  await expect(page.getByTestId('ios-banner')).toBeVisible()
})

test('keeps the dashboard stable when native bookmarks are malformed', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    malformedBookmarks: true,
    expectedSessionCount: null
  })

  await expect(page.getByText('Loading sessions...')).toBeVisible()
  await expect(page.locator('.session')).toHaveCount(0)
  await expect.poll(() => lastBridgeCommand(page, 'CheckBookmarks')).not.toBeNull()
})

test('distinguishes a connected library timeout and recovers when valid data arrives', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    malformedBookmarks: true,
    expectedSessionCount: null
  })

  const delayed = page.getByTestId('library-load-delayed')
  await expect(delayed).toBeVisible({ timeout: 10000 })
  await expect(delayed).toContainText('Connected, but sessions have not loaded')
  await expect(delayed).toContainText('The extension has responded')
  await expect(page.getByTestId('pairing-guide')).toHaveCount(0)
  await expect(page.getByTestId('safari-permission-guide')).toHaveCount(0)
  await expect(delayed.getByRole('button', { name: 'Open built-in library' })).toHaveCount(0)

  // Retry remains a full reload; it must not send the user to permissions.
  await Promise.all([
    page.waitForEvent('domcontentloaded'),
    delayed.getByRole('button', { name: 'Retry', exact: true }).click()
  ])
  await expect(page.getByTestId('connection-loading')).toBeVisible()
  await expect(delayed).toBeVisible({ timeout: 10000 })
  await page.evaluate(value => window.__tabspaceTest.emit('ReturnBookmarks', { value }), sessions)
  await expect(page.locator('.session')).toHaveCount(sessions.length)
  await expect(delayed).toHaveCount(0)
  await expect(page.getByTestId('connection-loading')).toHaveCount(0)
})

test('shows Safari connection checks and accepts a bridge arriving after the timeout', async ({ page }) => {
  // Exercise the Safari UI branch in Chromium; this does not emulate Safari APIs.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'
    })
  })
  await page.route('**/storage.html?method=get', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Bridge fallback</title>'
  }))
  await openDashboard(page, { initialSessions: sessions, deferBridge: true, expectedSessionCount: null })
  const guide = page.getByTestId('safari-permission-guide')
  await expect(guide).toBeVisible({ timeout: 5000 })
  await expect(guide).toContainText('Authorize Tab Space')
  await expect(guide).toContainText('Click the Tab Space button in the Safari toolbar.')
  await expect(guide).toContainText('Choose “Always Allow on Every Website” so saving works on every page.')
  // The permission popover mirrors Safari's own, blue default included.
  await expect(guide).toContainText('Website Access')
  await expect(guide).toContainText('Allow for One Day')
  await expect(guide).toContainText('Always Allow on This Website')
  await expect(guide).toContainText('Privacy note')
  // The note carries the app's own auditability links.
  await expect(guide.getByRole('link', { name: 'permission rationale' }))
    .toHaveAttribute('href', 'https://github.com/yuanzhoucq/Tab-Space/issues/15')
  await expect(guide.getByRole('link', { name: 'source repository' }))
    .toHaveAttribute('href', 'https://github.com/yuanzhoucq/Tab-Space')
  await expect(page.getByTestId('pairing-guide')).toHaveCount(0)
  await page.evaluate(() => window.__tabspaceInstallBridge())
  await expect(page.locator('.session')).toHaveCount(sessions.length)
  await expect(guide).toHaveCount(0)
  await expect(page.getByTestId('library-load-delayed')).toHaveCount(0)
})

test('treats a valid empty library as loaded rather than a connection failure', async ({ page }) => {
  await openDashboard(page)
  await expect(page.getByTestId('empty-state')).toBeVisible()
  await expect(page.getByTestId('connection-loading')).toHaveCount(0)
  await expect(page.getByTestId('library-load-delayed')).toHaveCount(0)
  await expect(page.getByTestId('pairing-guide')).toHaveCount(0)
})

test('directs visitors without the app to the Tab Space website', async ({ page }) => {
  await page.route('**/storage.html?method=get', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Bridge fallback</title>'
  }))
  await page.route('**/favicon.ico', route => route.fulfill({ status: 204, body: '' }))
  await page.goto('/')

  await expect.poll(() => page.evaluate(() => window.location.hostname)).toBe('localhost')
  await expect(page.getByText('Connecting to Tab Space...')).toBeVisible()
  // Chromium runs the tests, so the non-Safari branch is the one on screen,
  // and with no extension answering on the page it starts at installing one.
  const guide = page.getByTestId('pairing-guide')
  await expect(guide).toBeVisible({ timeout: 5000 })
  await expect(guide).toHaveAttribute('data-variant', 'install')
  await expect(page.getByRole('heading', { name: 'Add Tab Space to this browser' })).toBeVisible()
  await expect(guide).toContainText('Install the Tab Space extension for this browser.')
  await expect(guide).toContainText('Reload this page once it is installed.')
  await expect(page.getByTestId('install-extension'))
    .toHaveAttribute('href', 'https://chromewebstore.google.com/detail/tab-space/nhheanllfhaincfgjpdiacdnfgkipeep')
  await expect(page.getByTestId('install-extension')).toContainText('Chrome Web Store')
  // The page told nobody to paste a code into it: there is nowhere to paste one.
  await expect(guide).not.toContainText('paste it here')
  // The pairing branch carries no explanatory notes; the lede says it all.
  await expect(guide.locator('.guide-notes')).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Get Tab Space' })).toHaveAttribute('href', 'https://mytab.space')
  await expect(page.getByTestId('export-menu')).toHaveCount(0)
})

test('offers the bundled dashboard only when an old app exposes it', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    malformedBookmarks: true,
    expectedSessionCount: null,
    bundledDashboard: true
  })

  const bundledDashboard = page.getByRole('button', { name: 'Open built-in library' })
  await expect(bundledDashboard).toBeVisible({ timeout: 10000 })
  await bundledDashboard.click()
  await expect.poll(() => page.evaluate(() => window.__tabspaceBundledDashboardOpened)).toBe(true)
})

test('links support, FAQ and privacy to the official website', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await expect(page.getByTestId('changelog-link')).toHaveAttribute('href', 'https://mytab.space/changelog.html')
  let footer = page.locator('footer')
  await expect(footer.getByRole('link', { name: 'Contact' })).toHaveAttribute('href', 'mailto:support@mytab.space')
  await expect(footer.getByRole('link', { name: 'FAQ' })).toHaveAttribute('href', 'https://mytab.space/#faq')
  await expect(footer.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', 'https://mytab.space/privacy.html')

  await page.getByTestId('settings-link').click()
  await expect(page).toHaveURL(/#\/settings$/)
  footer = page.locator('footer')
  await expect(footer.getByRole('link', { name: 'Contact' })).toHaveAttribute('href', 'mailto:support@mytab.space')
  await expect(footer.getByRole('link', { name: 'FAQ' })).toHaveAttribute('href', 'https://mytab.space/#faq')
  await expect(footer.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', 'https://mytab.space/privacy.html')
})

// The setting is one an older app does not have, so its toggle waits for the
// app to report a value. A current app always reports "true" or "false".
test('shows the open-the-library-after-saving toggle only to an app that reports it', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  await page.getByTestId('settings-link').click()
  await expect(page).toHaveURL(/#\/settings$/)
  await expect(page.locator('.setting-item').first()).toBeVisible()
  await expect(page.locator('.setting-item').filter({ hasText: 'Open the library after saving' })).toHaveCount(0)
})

test('turns off opening the library after saving', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('tabspace-e2e-settings', JSON.stringify({ 'open-dashboard-after-save': 'true' }))
  })
  await openDashboard(page, { initialSessions: sessions })
  await page.getByTestId('settings-link').click()
  await expect(page).toHaveURL(/#\/settings$/)

  const row = page.locator('.setting-item').filter({ hasText: 'Open the library after saving' })
  await expect(row.locator('.vue-js-switch')).toHaveClass(/toggled/)
  await row.locator('.vue-js-switch').click()
  await expect.poll(() => lastBridgeCommand(page, 'SetDefault')).toMatchObject({
    payload: { name: 'open-dashboard-after-save', value: 'false' }
  })
  await expect(row.locator('.vue-js-switch')).not.toHaveClass(/toggled/)
})

test('a companion app that refuses a newer setting keeps the library and hides the toggle', async ({ page }) => {
  await openWebExtensionDashboard(page, ['sessions.read'], { 'open-dashboard-after-save': 'refuse' })
  await expect(page.locator('.session')).toHaveCount(2)
  await expect.poll(async () => (await page.evaluate(() => window.__tabspaceBridgeCommands))
    .some(command => command.name === 'CheckDefault' && command.payload.name === 'open-dashboard-after-save'))
    .toBe(true)

  await page.getByTestId('settings-link').click()
  await expect(page.locator('.setting-item').first()).toBeVisible()
  await expect(page.locator('.setting-item').filter({ hasText: 'Open the library after saving' })).toHaveCount(0)
  await page.goBack()
  await expect(page.locator('.session')).toHaveCount(2)
})

test('persists settings across a reload', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  await page.getByTestId('settings-link').click()
  await expect(page).toHaveURL(/#\/settings$/)

  const firstToggle = page.locator('.setting-item .vue-js-switch').first()
  await firstToggle.click()
  await expect.poll(() => lastBridgeCommand(page, 'SetDefault')).toMatchObject({
    payload: { name: 'ignore-pinned-tabs', value: 'true' }
  })

  await page.locator('#language-select').selectOption('zh-cn')
  await expect.poll(() => lastBridgeCommand(page, 'SetDefault')).toMatchObject({
    payload: { name: 'preferred-language', value: 'zh-cn' }
  })

  await page.locator('.inline-select').first().selectOption('Brave Browser')
  await expect.poll(() => lastBridgeCommand(page, 'SetDefault')).toMatchObject({
    payload: { name: 'externalBrowser1', value: 'Brave Browser' }
  })

  await page.reload()
  await expect(page.locator('.setting-item .vue-js-switch').first()).toHaveClass(/toggled/)
  await expect(page.locator('#language-select')).toHaveValue('zh-cn')
  await expect(page.locator('.inline-select').first()).toHaveValue('Brave Browser')
})

test('imports OneTab text and exports the resulting backup', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await page.getByTestId('more-menu').hover()

  await page.getByTestId('import-menu').hover()
  await page.getByTestId('import-onetab').click()
  // The dialog used to live inside the hover-only More menu: it sat off the
  // right edge of the window and went away as soon as the pointer left.
  await page.mouse.move(10, 400)
  const modal = page.getByTestId('import-modal')
  await expect(modal).toBeVisible()
  const box = await modal.boundingBox()
  const viewport = page.viewportSize()
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width)

  // Pasted the way it arrives from Windows: \r\n, a doubled blank line and a
  // trailing one, none of which may become an empty group that sinks the rest.
  await page.locator('#import-content').fill([
    'https://example.com | Example',
    'not-a-url | Invalid',
    'https://openai.com | OpenAI',
    '',
    '',
    'https://github.com',
    '',
    ''
  ].join('\r\n'))
  await page.getByTestId('import-submit').click()

  await expect.poll(() => lastBridgeCommand(page, 'AppendSessions')).toMatchObject({
    payload: {
      bookmarks: [{
        title: 'From OneTab',
        sites: [
          { title: 'Example', url: 'https://example.com' },
          { title: 'OpenAI', url: 'https://openai.com' }
        ]
      }, {
        title: 'From OneTab',
        sites: [{ title: 'https://github.com', url: 'https://github.com' }]
      }]
    }
  })
  await expect(modal).toBeHidden()
  await expect(page.locator('.session')).toHaveCount(4)

  await page.getByTestId('more-menu').hover()

  await page.getByTestId('export-menu').hover()
  const downloadPromise = page.waitForEvent('download')
  await page.getByTestId('export-menu').getByTestId('export-json').click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toMatch(/^Tab-Space-Backup-\d{4}-\d{2}-\d{2}-\d{6}\.tabspace$/)
  const exportedSessions = JSON.parse(await fs.readFile(await download.path(), 'utf8'))
  expect(exportedSessions).toHaveLength(4)
  expect(exportedSessions[0].title).toBe('From OneTab')
})

test('asks for another import source by email with a prefilled template', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  const href = await page.getByTestId('import-request').getAttribute('href')
  const url = new URL(href)
  expect(url.protocol).toBe('mailto:')
  expect(url.pathname).toBe('support@mytab.space')
  expect(url.searchParams.get('subject')).toBe('Import request for Tab Space')
  expect(url.searchParams.get('body')).toContain('Which app or extension would you like to import from?')
  expect(url.searchParams.get('body')).toContain('Tab Space dashboard')
})

test('imports a TabXpert JSON export', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await page.getByTestId('import-tabxpert-input')
    .setInputFiles(path.join(__dirname, 'fixtures', 'tabxpert-export.json'))

  await expect.poll(() => lastBridgeCommand(page, 'AppendSessions')).toMatchObject({
    payload: {
      bookmarks: [{
        timestamp: 1791899409,
        title: 'From TabXpert',
        sites: [{ title: 'Pricing', url: 'https://tabxpert.com/pricing/?language=en-us' }],
        tags: []
      }, {
        timestamp: 1791899181,
        title: 'TabXpert',
        sites: [
          { title: 'Pricing', url: 'https://tabxpert.com/pricing' },
          { title: 'Demo videos', url: 'https://tabxpert.com/help' },
          { title: 'FAQ', url: 'https://tabxpert.com/faq' },
          { title: 'TabXpert Reddit Community', url: 'https://www.reddit.com/r/tabXpert/' },
          { title: 'Support', url: 'https://tabxpert.com/support' },
          { title: 'Donate', url: 'https://www.patreon.com/tabxpert' }
        ]
      }, {
        title: 'Test session',
        sites: [
          { url: 'https://tabxpert.com/faq/?language=en-us#save-button' },
          { url: 'https://kpop.fandom.com/wiki/A2O_LITE' },
          { url: 'https://chromewebstore.google.com/detail/tab-manager-session-manag/maomempcdmkfcjgeabecfpkebghcigac?pli=1' }
        ]
      }]
    }
  })
  await expect(page.locator('.session')).toHaveCount(5)
})

test('imports a Toby JSON export, one session per collection', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await page.getByTestId('import-toby-input')
    .setInputFiles(path.join(__dirname, 'fixtures', 'toby-export.json'))

  await expect.poll(() => lastBridgeCommand(page, 'AppendSessions')).toMatchObject({
    payload: {
      bookmarks: [{
        title: 'Reading',
        sites: [
          { title: 'Example', url: 'https://example.com/' },
          { title: 'https://example.org/docs', url: 'https://example.org/docs' }
        ],
        tags: []
      }, {
        title: 'From Toby',
        sites: [{ title: 'Recipes', url: 'https://example.net/recipes' }],
        tags: []
      }]
    }
  })
  expect((await lastBridgeCommand(page, 'AppendSessions')).payload.bookmarks).toHaveLength(2)
})

test('imports a Session Buddy JSON export, folding its windows into one session', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await page.getByTestId('import-session-buddy-input')
    .setInputFiles(path.join(__dirname, 'fixtures', 'session-buddy-export.json'))

  await expect.poll(() => lastBridgeCommand(page, 'AppendSessions')).toMatchObject({
    payload: {
      bookmarks: [{
        title: 'Research',
        sites: [
          { title: 'Example', url: 'https://example.com/' },
          { title: 'https://example.org/docs', url: 'https://example.org/docs' },
          { title: 'Recipes', url: 'https://example.net/recipes' }
        ],
        tags: []
      }, {
        title: 'From Session Buddy',
        sites: [{ title: 'News', url: 'https://example.com/news' }]
      }]
    }
  })
  expect((await lastBridgeCommand(page, 'AppendSessions')).payload.bookmarks[0].sites).toHaveLength(3)
})

test('imports a Session Buddy v3 backup with its saved times', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  const backup = {
    format: 'nxs.json.v1',
    sessions: [{
      type: 'saved',
      name: 'Saved trip',
      created: 1791899409123,
      windows: [{ tabs: [{ title: 'Map', url: 'https://example.com/map' }] }]
    }, {
      type: 'previous',
      windows: [{ tabs: [] }]
    }]
  }
  await page.getByTestId('import-session-buddy-input').setInputFiles({
    name: 'session_buddy_backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup))
  })

  await expect.poll(() => lastBridgeCommand(page, 'AppendSessions')).toMatchObject({
    payload: {
      bookmarks: [{
        timestamp: 1791899409,
        title: 'Saved trip',
        sites: [{ title: 'Map', url: 'https://example.com/map' }]
      }]
    }
  })
  expect((await lastBridgeCommand(page, 'AppendSessions')).payload.bookmarks).toHaveLength(1)
})

test('names an import too large to send instead of dropping it silently', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  const appendCount = await bridgeCommandCount(page, 'AppendSessions')

  // Over 4 MB once parsed, which the app refuses as a single message.
  const backup = [{
    timestamp: 1791899409,
    title: 'Huge archive',
    tags: [],
    sites: Array.from({ length: 22000 }, (_, index) => ({
      title: `Saved page ${index} ${'x'.repeat(200)}`,
      url: `https://example.com/${index}`
    }))
  }]
  await page.locator('#file-input').setInputFiles({
    name: 'huge.tabspace',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup))
  })

  await expect(page.locator('.ai-toast')).toContainText('too large to send in one go')
  expect(await bridgeCommandCount(page, 'AppendSessions')).toBe(appendCount)
  await expect(page.locator('.session')).toHaveCount(2)
})

test('exports a self-contained HTML page in the current dashboard style', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await page.getByTestId('more-menu').hover()

  await page.getByTestId('export-menu').hover()
  const downloadPromise = page.waitForEvent('download')
  await page.getByTestId('export-menu').getByTestId('export-html').click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toBe('Tab-Space-Exported.html')

  const exportedHtml = await fs.readFile(await download.path(), 'utf8')
  expect(exportedHtml).toContain('<!doctype html>')
  expect(exportedHtml).not.toContain('cdn.jsdelivr.net')
  expect(exportedHtml).not.toContain('cdnjs.cloudflare.com')
  expect(exportedHtml).not.toContain('new Vue')

  await page.setContent(exportedHtml)
  await expect(page.locator('.page-header h1')).toHaveText('Tab Space')
  await expect(page.locator('.page-header .brand')).toHaveAttribute('href', 'https://mytab.space')
  await expect(page.locator('.page-header .brand-logo')).toHaveAttribute('src', /^data:image\/png;base64,/)
  await expect(page.locator('.page-header .brand-cta')).toHaveText('Get Tab Space →')
  await expect(page.locator('[data-filter=""] [data-icon="layers"]')).toBeVisible()
  await expect(page.locator('[data-filter="untagged"] [data-icon="circle"]')).toBeVisible()
  await expect(page.locator('.session')).toHaveCount(2)
  await expect(page.locator('.session:visible')).toHaveCount(2)
  await expect(page.locator('[data-session-count]')).toHaveText('2')
  await expect(page.locator('[data-tab-count]')).toHaveText('3')

  await page.locator('[data-filter="Work"]').click()
  await expect(page.locator('.session:visible')).toHaveCount(1)
  await expect(page.locator('.session:visible')).toContainText('Research')

  await page.locator('.search').fill('GitHub')
  await expect(page.locator('.session:visible')).toHaveCount(0)
  await page.locator('[data-filter=""]').click()
  await expect(page.locator('.session:visible')).toHaveCount(1)
  await expect(page.locator('.session:visible')).toContainText('Reading list')

  const visualStyle = await page.evaluate(() => ({
    backgroundAttachment: getComputedStyle(document.body).backgroundAttachment,
    cardRadius: getComputedStyle(document.querySelector('.session')).borderRadius,
    tabPaddingTop: getComputedStyle(document.querySelector('.session-sites li')).paddingTop
  }))
  expect(visualStyle).toEqual({
    backgroundAttachment: 'fixed, fixed',
    cardRadius: '12px',
    tabPaddingTop: '5px'
  })
})

test('excludes trashed sessions from every export format', async ({ page }) => {
  const sessionsWithTrash = [
    {
      ...sessions[0],
      tags: [{ name: 'Work' }, { name: '@Trash' }]
    },
    sessions[1]
  ]
  await openDashboard(page, { initialSessions: sessionsWithTrash, expectedSessionCount: 1 })

  await page.getByTestId('more-menu').hover()

  await page.getByTestId('export-menu').hover()
  let downloadPromise = page.waitForEvent('download')
  await page.getByTestId('export-menu').getByTestId('export-json').click()
  let download = await downloadPromise
  const exportedJson = JSON.parse(await fs.readFile(await download.path(), 'utf8'))
  expect(exportedJson.map(session => session.uuid)).toEqual(['session-reading'])

  await page.getByTestId('more-menu').hover()

  await page.getByTestId('export-menu').hover()
  downloadPromise = page.waitForEvent('download')
  await page.getByTestId('export-menu').getByTestId('export-html').click()
  download = await downloadPromise
  const exportedHtml = await fs.readFile(await download.path(), 'utf8')
  expect(exportedHtml).toContain('Reading list')
  expect(exportedHtml).not.toContain('Research')

  await page.evaluate(() => {
    window.__copiedExports = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async text => window.__copiedExports.push(text)
      }
    })
  })
  await page.getByTestId('more-menu').hover()
  await page.getByTestId('export-menu').hover()
  await page.getByTestId('export-menu').getByTestId('export-text').click()
  await page.getByTestId('more-menu').hover()
  await page.getByTestId('export-menu').hover()
  await page.getByTestId('export-menu').getByTestId('export-markdown').click()
  const copiedExports = await page.evaluate(() => window.__copiedExports)
  expect(copiedExports).toEqual([
    'Reading list\n- GitHub Actions: https://docs.github.com/actions\n\n',
    '## Reading list\n- [GitHub Actions](https://docs.github.com/actions)\n\n'
  ])
})

test('hides exports when every session is in trash', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [{ ...sessions[0], tags: [{ name: '@Trash' }] }],
    expectedSessionCount: 0
  })

  await expect(page.getByTestId('export-menu')).toHaveCount(0)
  await page.getByTestId('filter-@Trash').click()
  await expect(page.getByTestId('session-session-research')).toBeVisible()
  await expect(page.getByTestId('export-menu')).toHaveCount(0)
  await expect(page.getByTestId('export-session-menu')).toHaveCount(0)
  await expect(page.getByTestId('add-session')).toHaveCount(0)
})

test('uses fallback titles and escapes Markdown link text', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [{
      uuid: 'session-markdown',
      title: '',
      timestamp: 1767225600000,
      comment: '',
      sites: [
        { title: 'Docs [beta] (v2)', url: 'https://example.com/docs_(beta)' },
        { title: '', url: 'https://example.com/plain' }
      ],
      tags: []
    }]
  })

  await page.evaluate(() => {
    window.__copiedMarkdown = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async text => { window.__copiedMarkdown = text }
      }
    })
  })
  await page.getByTestId('more-menu').hover()
  await page.getByTestId('export-menu').hover()
  const markdownButton = page.getByTestId('export-menu').getByTestId('export-markdown')
  await expect(markdownButton).toHaveJSProperty('tagName', 'BUTTON')
  await markdownButton.click()

  const markdown = await page.evaluate(() => window.__copiedMarkdown)
  expect(markdown).toMatch(/^## Saved at \d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
  expect(markdown).toContain('[Docs \\[beta\\] (v2)]')
  expect(markdown).toContain('[https://example.com/plain]')
  expect(markdown).not.toContain('[](')
})

test('lists, restores and creates backups through the native bridge', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions, backups })
  await expect.poll(() => lastBridgeCommand(page, 'ListBackups')).not.toBeNull()

  await page.getByTestId('more-menu').hover()

  await page.getByTestId('backup-menu').hover()
  await page.getByTestId('view-backups').click()
  await expect(page.getByTestId('backup-modal')).toBeVisible()
  await expect(page.getByTestId('backup-modal')).toContainText('2 sessions')
  await expect(page.getByTestId('backup-modal')).toContainText('2.0 KB')

  page.once('dialog', dialog => dialog.accept())
  await page.getByTestId('restore-backup').click()
  await expect.poll(() => lastBridgeCommand(page, 'RestoreBackup')).toMatchObject({
    payload: { filename: 'backup-2026-07-15.tabspace' }
  })

  await page.getByTestId('more-menu').hover()

  await page.getByTestId('backup-menu').hover()
  await page.getByTestId('backup-now').click()
  await expect.poll(() => lastBridgeCommand(page, 'ForceBackup')).not.toBeNull()
})

test('shows and dismisses the service-worker update prompt', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })

  await page.evaluate(() => window.dispatchEvent(new CustomEvent('tabspace:sw-update-ready')))
  const toast = page.getByRole('status')
  await expect(toast).toBeVisible()
  await toast.getByRole('button', { name: 'Cancel' }).click()
  await expect(toast).toBeHidden()
})

test('recovers automatically when a hashed application script is served as HTML', async ({ page }) => {
  let poisonedResponseSent = false

  await page.route(/\/js\/app\.[^/]+\.js$/, route => {
    if (!poisonedResponseSent) {
      poisonedResponseSent = true
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        headers: {
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff'
        },
        body: '<!doctype html><title>Transient asset fallback</title>'
      })
    }
    return route.continue()
  })

  await openDashboard(page, { initialSessions: sessions })

  await expect(page.getByTestId('session-session-research')).toBeVisible()
  expect(poisonedResponseSent).toBe(true)

  const errors = runtimeErrors.get(page)
  expect(errors.some(message => /MIME type|Refused to execute/i.test(message))).toBe(true)
  errors.length = 0
})

test('asks for the AI data-flow disclosure before the first AI request, then retries it', async ({ page }) => {
  // The native side refuses every AI request with consent_required until the user
  // has been told what leaves the device. The dashboard must answer that with the
  // disclosure — not an error toast — and must not lose the click that triggered it.
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    aiConsentAccepted: false
  })

  const card = page.getByTestId('session-session-research')
  await card.hover()
  await card.getByTestId('ai-enhance-session').click()

  const modal = page.getByTestId('ai-disclosure-modal')
  await expect(modal).toBeVisible()
  // The disclosure has to name the fields, the recipients and the quota cost.
  await expect(modal).toContainText('page titles and URLs')
  await expect(modal).toContainText('Cloudflare')
  await expect(modal).toContainText('Google Gemini')
  await expect(modal).toContainText('5 AI requests each week')

  await modal.getByTestId('ai-disclosure-accept').click()
  await expect(modal).toBeHidden()

  // Acceptance is recorded through the normal defaults path...
  await expect.poll(() => lastBridgeCommand(page, 'SetDefault')).toMatchObject({
    payload: { name: 'ai-data-disclosure-accepted-version', value: '1' }
  })
  // ...and the original request is re-sent, so the enhance actually happens.
  await expect.poll(() => bridgeCommandCount(page, 'EnhanceSession')).toBe(2)
  await expect(page.getByTestId('session-session-research')).toContainText('Enhanced by AI')
})

test('sends nothing when the AI disclosure is declined', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    aiConsentAccepted: false
  })

  const card = page.getByTestId('session-session-research')
  await card.hover()
  await card.getByTestId('ai-enhance-session').click()

  const modal = page.getByTestId('ai-disclosure-modal')
  await expect(modal).toBeVisible()
  await modal.getByTestId('ai-disclosure-decline').click()
  await expect(modal).toBeHidden()

  // No acceptance recorded and no retry: the one refused attempt is all there was.
  const defaultWrites = await page.evaluate(() => window.__tabspaceBridgeCommands
    .filter(command => command.name === 'SetDefault'
      && command.payload.name === 'ai-data-disclosure-accepted-version').length)
  expect(defaultWrites).toBe(0)
  await expect.poll(() => bridgeCommandCount(page, 'EnhanceSession')).toBe(1)
})

test('requires the disclosure before auto-enhance can be switched on', async ({ page }) => {
  // Auto-enhance runs without an explicit click each time, so turning it on is
  // exactly the moment the disclosure is due.
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    aiConsentAccepted: false
  })

  await page.getByTestId('settings-link').click()
  const toggle = page.getByTestId('ai-auto-enhance-toggle')
  await expect(toggle).toBeVisible()
  await toggle.click()

  const modal = page.getByTestId('ai-disclosure-modal')
  await expect(modal).toBeVisible()

  // Nothing is enabled while the disclosure is still on screen.
  const earlyWrites = await page.evaluate(() => window.__tabspaceBridgeCommands
    .filter(command => command.name === 'SetDefault'
      && command.payload.name === 'ai-auto-enhance-enabled').length)
  expect(earlyWrites).toBe(0)

  await modal.getByTestId('ai-disclosure-accept').click()
  await expect.poll(() => lastBridgeCommand(page, 'SetDefault')).toMatchObject({
    payload: { name: 'ai-auto-enhance-enabled', value: 'true' }
  })
})

test('asks through the browser when page styles hide the disclosure', async ({ page }) => {
  // A cookie-notice blocker that hides the dialog would otherwise turn every AI
  // action into a silent no-op: the toggle never moves and nothing explains why.
  // The dialog notices it is not on screen and asks through confirm() instead,
  // which no stylesheet can suppress.
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    aiConsentAccepted: false
  })
  await page.addStyleTag({ content: '.ai-disclosure-overlay { display: none !important; }' })

  const dialogs = []
  page.on('dialog', dialog => {
    dialogs.push({ type: dialog.type(), message: dialog.message() })
    dialog.accept()
  })

  await page.getByTestId('settings-link').click()
  await page.getByTestId('ai-auto-enhance-toggle').click()

  await expect.poll(() => dialogs.length).toBe(1)
  expect(dialogs[0].type).toBe('confirm')
  // The fallback carries the same disclosure, not a bare yes/no.
  expect(dialogs[0].message).toContain('page titles and URLs')
  expect(dialogs[0].message).toContain('Google Gemini')

  // Confirming is an acceptance like any other: recorded, then the toggle's
  // own write goes through.
  await expect.poll(() => bridgeCommandCount(page, 'SetDefault')).toBeGreaterThanOrEqual(2)
  const writes = (await bridgeCommands(page))
    .filter(command => command.name === 'SetDefault')
    .map(command => [command.payload.name, command.payload.value])
  expect(writes).toEqual(expect.arrayContaining([
    ['ai-data-disclosure-accepted-version', '1'],
    ['ai-auto-enhance-enabled', 'true']
  ]))
  await expect(page.getByTestId('ai-disclosure-modal')).toHaveCount(0)
})

test('ignores clicks on the disclosure that no person made', async ({ page }) => {
  // Extensions that auto-dismiss cookie notices click buttons from script. Such
  // a click is not the user's answer, so it may neither refuse nor grant.
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    aiConsentAccepted: false
  })

  const dialogs = []
  page.on('dialog', dialog => {
    dialogs.push(dialog.type())
    dialog.dismiss()
  })

  await page.getByTestId('settings-link').click()
  await page.getByTestId('ai-auto-enhance-toggle').click()
  const modal = page.getByTestId('ai-disclosure-modal')
  await expect(modal).toBeVisible()

  await page.evaluate(() => {
    document.querySelector('[data-testid="ai-disclosure-decline"]').click()
    document.querySelector('[data-testid="ai-disclosure-accept"]').click()
  })
  await expect(modal).toBeVisible()
  // The on-screen check must stay quiet while the dialog really is on screen;
  // a second, native prompt on top of a visible one would be its own bug.
  await page.waitForTimeout(600)
  expect(dialogs).toEqual([])
  const aiWrites = await page.evaluate(() => window.__tabspaceBridgeCommands
    .filter(command => command.name === 'SetDefault' && command.payload.name.startsWith('ai-')).length)
  expect(aiWrites).toBe(0)

  // A real click still answers it.
  await modal.getByTestId('ai-disclosure-accept').click()
  await expect(modal).toBeHidden()
  await expect.poll(() => lastBridgeCommand(page, 'SetDefault')).toMatchObject({
    payload: { name: 'ai-auto-enhance-enabled', value: 'true' }
  })
})

test('ignores retired gift eligibility and never claims a trial', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '3',
    trialEligible: true
  })
  await expect(page.locator('.session')).toHaveCount(sessions.length)
  await expect(page.getByTestId('trial-banner')).toHaveCount(0)
  expect(await bridgeCommandCount(page, 'ClaimFreeTrial')).toBe(0)
  await page.evaluate(() => window.__tabspaceTest.emit('SessionUpgradeSuggested', { limit: 2 }))
  await expect(page.getByTestId('plan-yearly')).toBeVisible()
  expect(await bridgeCommandCount(page, 'ClaimFreeTrial')).toBe(0)
})

test('non-Pro companion library stays usable after a Pro-only refusal', async ({ page }) => {
  await openWebExtensionDashboard(page, ['sessions.read', 'sessions.write', 'ai.v1', 'dashboard.ai.v1', 'subscription.v1'])
  await expect(page.locator('.session')).toHaveCount(2)
  const card = page.getByTestId('session-session-research')
  await card.hover()
  await card.getByTestId('edit-session').click()
  await card.getByTestId('session-title-input').fill('Updated research')
  await card.getByTestId('session-title-input').press('Control+Enter')
  await expect.poll(() => lastBridgeCommand(page, 'UpdateSession')).toMatchObject({
    payload: { bookmarks: [{ title: 'Updated research' }] }
  })
  await page.evaluate(() => window.postMessage({
    channel: 'tabspace-webextension-v2', source: 'extension',
    type: 'request-error', error: { code: 'pro_required' }
  }, window.location.origin))
  await expect(page.getByTestId('plan-comparison')).toBeVisible()
  await page.locator('.subscription-modal .close-btn').click()
  await expect(page.locator('.session')).toHaveCount(2)
  await expect(page.getByTestId('trial-banner')).toHaveCount(0)
})

test('sends an unconnected browser to its toolbar button, then loads once it connects', async ({ page }) => {
  await openUnconnectedWebExtensionDashboard(page, 'pairing_required')
  const guide = page.getByTestId('pairing-guide')
  await expect(guide).toBeVisible({ timeout: 5000 })
  await expect(guide).toHaveAttribute('data-variant', 'connect')
  await expect(page.getByRole('heading', { name: 'Connect this browser to Tab Space' })).toBeVisible()
  await expect(guide).toContainText('Make sure Tab Space is open on your Mac.')
  await expect(guide).toContainText("Click the Tab Space button in this browser's toolbar.")
  await expect(guide).toContainText('Follow the steps it shows to connect this browser.')
  // The extension answered, so the "no extension yet?" hedge would be wrong.
  await expect(guide.locator('.guide-footnote')).toHaveCount(0)
  await expect(page.getByTestId('install-extension')).toHaveCount(0)
  expect(await bridgeCommandCount(page, 'CheckBookmarks')).toBe(0)

  // The person connects the browser from the popup; the dashboard picks it up
  // without a reload.
  await page.evaluate(() => window.__tabspaceConnectBrowser())
  await expect(page.locator('.session')).toHaveCount(sessions.length)
  await expect(guide).toHaveCount(0)
  expect(await bridgeCommandCount(page, 'CheckBookmarks')).toBe(1)
})

test('asks to open the app when the extension found no Tab Space for this account', async ({ page }) => {
  await openUnconnectedWebExtensionDashboard(page, 'helper_unavailable')
  const guide = page.getByTestId('pairing-guide')
  await expect(guide).toBeVisible({ timeout: 5000 })
  await expect(guide).toHaveAttribute('data-variant', 'openApp')
  await expect(page.getByRole('heading', { name: 'Open Tab Space on your Mac' })).toBeVisible()
  await expect(guide).toContainText('did not answer for this Mac account')
  await expect(page.getByTestId('open-tab-space')).toHaveAttribute('href', 'tabspace://connect')
  // Nothing to draw beside a single instruction.
  await expect(guide.locator('.browser-mock')).toHaveCount(0)
  await expect(guide.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
})

test.describe("when Safari's extension stops answering", () => {
  const SAFARI_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Safari/605.1.15'

  // The content script has injected the bridge, so the page counts as
  // connected, but nothing behind it ever answers: Safari's background page
  // has wedged. Exercises the Safari branch in Chromium, as the test above does.
  async function openWedgedSafariDashboard(page) {
    await page.clock.install()
    await page.addInitScript(userAgent => {
      Object.defineProperty(navigator, 'userAgent', { value: userAgent })
      localStorage.setItem('tabspace-whats-new-seen-version', '4.1')
      window.__beacons = []
      Object.defineProperty(navigator, 'sendBeacon', {
        configurable: true,
        value: (url, data) => { window.__beacons.push({ url, data }); return true }
      })
      window.__tabspace_bridge = {
        protocolVersion: 1,
        markReady: () => {},
        send: () => {},
        onMessage: null
      }
    }, SAFARI_UA)
    await page.route('**/favicon.ico', route => route.fulfill({ status: 204, body: '' }))
    await page.goto('http://localhost:47317/')
  }

  async function sentBeacons(page) {
    return page.evaluate(() => Promise.all(window.__beacons.map(async beacon => ({
      url: beacon.url,
      body: JSON.parse(await beacon.data.text())
    }))))
  }

  test('asks for a Safari restart after twelve silent seconds and reports that page once', async ({ page }) => {
    await openWedgedSafariDashboard(page)
    // The existing delayed-library state still comes first: slow is not wedged.
    await page.clock.fastForward(8000)
    await expect(page.getByTestId('library-load-delayed')).toBeVisible()
    expect(await sentBeacons(page)).toEqual([])

    await page.clock.fastForward(4000)
    const notice = page.getByTestId('safari-extension-silent')
    await expect(notice).toBeVisible()
    await expect(notice).toContainText("Tab Space in Safari isn't responding")
    await expect(notice).toContainText('Quit Safari (⌘Q), open it again')
    await expect(notice.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()

    const sent = await sentBeacons(page)
    expect(sent).toHaveLength(1)
    expect(sent[0].url).toBe('https://tabspace-worker.mytab.space/diagnostics/product')
    expect(sent[0].body).toMatchObject({
      anonymousInstallID: null,
      platform: 'macos',
      event: 'safari_bridge_silent',
      properties: { source: 'dashboard', browser: 'safari', resultType: 'no_reply', safariVersion: '27.0.1' }
    })
    expect(sent[0].body.appVersion).toMatch(/^dashboard \S+$/)
    expect(sent[0].body.properties.dashboardRenderMs).toBeGreaterThanOrEqual(12000)
  })

  test('takes the notice down and reports the recovery when an answer finally arrives', async ({ page }) => {
    await openWedgedSafariDashboard(page)
    await page.clock.fastForward(12000)
    await expect(page.getByTestId('safari-extension-silent')).toBeVisible()

    await page.evaluate(() => window.__tabspace_bridge.onMessage('ReturnDefault', { id: 'protocol', value: '' }))
    await expect(page.getByTestId('safari-extension-silent')).toHaveCount(0)
    const sent = await sentBeacons(page)
    expect(sent.map(beacon => beacon.body.properties.resultType)).toEqual(['no_reply', 'recovered'])
  })

  test('says nothing when the extension answers before the notice is due', async ({ page }) => {
    await openWedgedSafariDashboard(page)
    await page.clock.fastForward(10000)
    await page.evaluate(() => window.__tabspace_bridge.onMessage('ReturnDefault', { id: 'protocol', value: '' }))
    await page.clock.fastForward(20000)
    await expect(page.getByTestId('safari-extension-silent')).toHaveCount(0)
    expect(await sentBeacons(page)).toEqual([])
  })
})

const archiveEntries = [
  {
    id: 'archive-window',
    browser: 'safari',
    startedAt: Math.floor(Date.now() / 1000) - 1800,
    updatedAt: Math.floor(Date.now() / 1000) - 600,
    ongoing: true,
    sites: [
      { title: 'Swift Forums', url: 'https://forums.swift.org/t/1' },
      { title: 'Apple Developer', url: 'https://developer.apple.com/documentation' }
    ]
  },
  {
    id: 'archive-burst',
    browser: 'safari',
    startedAt: Math.floor(Date.now() / 1000) - 6 * 86400 - 3600,
    updatedAt: Math.floor(Date.now() / 1000) - 6 * 86400,
    ongoing: false,
    windows: [
      {
        closed: true,
        pages: [
          { title: 'Hotel A', url: 'https://hotels.example/a', carried: true },
          { title: 'Hotel B', url: 'https://hotels.example/b', carried: false }
        ]
      },
      {
        closed: false,
        pages: [
          { title: 'Map', url: 'https://maps.example/tokyo', carried: false },
          { title: 'Mail', url: 'https://mail.example/', carried: true, continued: true }
        ]
      }
    ],
    sites: [
      { title: 'Hotel A', url: 'https://hotels.example/a' },
      { title: 'Hotel B', url: 'https://hotels.example/b' },
      { title: 'Map', url: 'https://maps.example/tokyo' },
      { title: 'Mail', url: 'https://mail.example/' }
    ]
  }
]

test('keeps the archive hidden when the app has none', async ({ page }) => {
  await openDashboard(page, { initialSessions: sessions })
  await expect(page.getByTestId('filter-all')).toBeVisible()
  await expect(page.getByTestId('filter-archive')).toHaveCount(0)
})

test('introduces auto-save once, and closing it turns recording on', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    archiveEntries: [],
    archiveUndecided: true,
    archiveRetentionDays: 7
  })
  const dialog = page.getByTestId('whats-new-modal')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('last 7 days')
  await expect(page.getByTestId('whats-new-note')).toContainText('Recording starts when you close')
  expect(await bridgeCommandCount(page, 'SetDefault')).toBe(0)

  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => lastBridgeCommand(page, 'SetDefault')).toMatchObject({
    payload: { name: 'auto-archive-enabled', value: 'true' }
  })
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-off')).toHaveCount(0)

  await page.reload()
  await expect(page.getByTestId('filter-archive')).toBeVisible()
  await expect(dialog).toHaveCount(0)
})

test('keeps auto-save off when its introduction is closed switched off', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [],
    archiveEntries: [],
    archiveUndecided: true,
    archiveNeedsSiteAccess: true
  })
  await expect(page.getByTestId('whats-new-note')).toContainText('Always Allow on Every Website')
  await page.getByTestId('whats-new-toggle').click()
  await expect(page.getByTestId('whats-new-note')).toContainText('Nothing will be recorded')
  await page.getByTestId('whats-new-dismiss').click()
  await expect(page.getByTestId('whats-new-modal')).toHaveCount(0)
  await expect.poll(() => lastBridgeCommand(page, 'SetDefault')).toMatchObject({
    payload: { name: 'auto-archive-enabled', value: 'false' }
  })
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-off')).toBeVisible()
})

test('clears the whole archive after asking, but not during a search', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    archiveEntries,
    archiveRetentionDays: 7
  })
  await expect(page.getByTestId('whats-new-modal')).toHaveCount(0)
  await expect(page.getByTestId('clear-archive')).toHaveCount(0)
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-entry-archive-window')).toBeVisible()
  const search = page.locator('#keyword')
  await search.fill('nothing matches this')
  await expect(page.getByTestId('clear-archive')).toHaveCount(0)
  await search.fill('')

  const messages = []
  page.once('dialog', dialog => { messages.push(dialog.message()); dialog.dismiss() })
  await page.getByTestId('clear-archive').click()
  expect(messages[0]).toContain('can’t be undone')
  expect(messages[0]).toContain('still open in Safari')
  expect(await bridgeCommandCount(page, 'DeleteArchiveEntries')).toBe(0)

  page.once('dialog', dialog => dialog.accept())
  await page.getByTestId('clear-archive').click()
  await expect.poll(() => lastBridgeCommand(page, 'DeleteArchiveEntries')).toMatchObject({ payload: { all: true } })
  await expect(page.getByTestId('archive-empty')).toBeVisible()
  await expect(page.getByTestId('clear-archive')).toHaveCount(0)
})

test('says how to give Safari access when auto-save cannot read tabs', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    archiveEntries,
    archiveNeedsSiteAccess: true
  })
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-needs-access')).toContainText('Always Allow on Every Website')
  await expect(page.getByTestId('archive-off')).toHaveCount(0)
})

test('opens, keeps and deletes archived windows', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    archiveEntries
  })
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-view')).toBeVisible()
  await expect(page.getByTestId('archive-off')).toHaveCount(0)
  await expect(page.getByTestId('archive-needs-access')).toHaveCount(0)
  await page.getByTestId('archive-help').click()
  await expect(page.getByTestId('archive-help-popover')).toContainText('by period')
  await page.getByTestId('archive-local').click()
  await expect(page.getByTestId('archive-help-popover')).toHaveCount(0)
  await expect(page.getByTestId('archive-local-popover')).toContainText('iCloud')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('archive-local-popover')).toHaveCount(0)
  await expect(page.getByTestId('archive-retention')).toHaveCount(0)

  const windowEntry = page.getByTestId('archive-entry-archive-window')
  // Each title carries its day; there are no day headings.
  await expect(windowEntry.locator('.archive-entry-title')).toHaveText(/^Today \d\d:\d\d$/)
  await expect(page.locator('.archive-day-title')).toHaveCount(0)
  await expect(windowEntry.getByTestId('archive-chip')).toHaveText('In progress')
  await expect(windowEntry.getByTestId('archive-window')).toHaveCount(0)

  // A period with several windows lists them apart, each openable alone.
  const tripEntry = page.getByTestId('archive-entry-archive-burst')
  await expect(tripEntry.getByTestId('archive-chip')).toHaveText('2 windows')
  await expect(tripEntry.getByTestId('archive-window')).toHaveText(['Window 2', 'Window 1'])
  await expect(tripEntry.locator('.archive-entry-title')).toHaveText(/^\S.* \d\d:\d\d–\d\d:\d\d$/)
  await tripEntry.getByTestId('archive-open-window').last().click()
  await expect.poll(() => lastBridgeCommand(page, 'RestoreSession')).toMatchObject({
    payload: { bookmarks: [{ sites: archiveEntries[1].sites.slice(0, 2) }] }
  })

  // A page the next period still had open folds into one line of its window.
  await expect(tripEntry.getByText('Mail')).toHaveCount(0)
  await expect(tripEntry.getByTestId('archive-fold')).toHaveText('+1 still open afterwards')
  await tripEntry.getByTestId('archive-fold').click()
  await expect(tripEntry.getByText('Mail')).toBeVisible()

  // Restoring the whole period brings back each window as a window.
  await tripEntry.getByTestId('archive-open').click()
  await expect.poll(() => lastBridgeCommand(page, 'RestoreArchiveWindows')).toMatchObject({
    payload: {
      windows: [
        archiveEntries[1].sites.slice(0, 2),
        archiveEntries[1].sites.slice(2)
      ]
    }
  })

  await windowEntry.getByTestId('archive-open').click()
  await expect.poll(() => lastBridgeCommand(page, 'RestoreSession')).toMatchObject({
    payload: { bookmarks: [{ sites: archiveEntries[0].sites }] }
  })

  // Keeping takes the person to All, where the new session is.
  await windowEntry.getByTestId('archive-keep').click()
  await expect(page.getByTestId('archive-view')).toHaveCount(0)
  await expect(page.locator('.session')).toHaveCount(sessions.length + 1)

  await page.getByTestId('filter-archive').click()
  await page.getByTestId('archive-entry-archive-burst').getByTestId('archive-delete').click()
  await expect(page.getByTestId('archive-empty')).toBeVisible()
})

// A period this browser is recording: two windows still open and one that
// closed during it.
const liveArchiveEntry = {
  id: 'archive-live',
  browser: 'safari',
  startedAt: Math.floor(Date.now() / 1000) - 1200,
  updatedAt: Math.floor(Date.now() / 1000) - 60,
  ongoing: true,
  windows: [
    { windowId: '10', closed: false, pages: [{ title: 'Docs', url: 'https://docs.example/a', carried: true }] },
    { windowId: '11', closed: true, pages: [{ title: 'Recipe', url: 'https://food.example/r', carried: false }] },
    { windowId: '12', closed: false, pages: [{ title: 'Mail', url: 'https://mail.example/', carried: false }] }
  ],
  sites: [
    { title: 'Docs', url: 'https://docs.example/a' },
    { title: 'Recipe', url: 'https://food.example/r' },
    { title: 'Mail', url: 'https://mail.example/' }
  ]
}

test('closes open auto-saved windows instead of deleting them, and keeps or deletes one window', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    archiveEntries: [liveArchiveEntry, archiveEntries[1]],
    archiveLive: { id: 'archive-live', openWindowIds: ['10', '12'] }
  })
  await page.getByTestId('filter-archive').click()
  const live = page.getByTestId('archive-entry-archive-live')
  await expect(live.getByTestId('archive-window')).toHaveText(['Window 3 · open', 'Window 1 · open', 'Window 2'])
  // Open things are closed, not deleted; a closed window can be deleted.
  await expect(live.getByTestId('archive-delete')).toHaveCount(0)
  await expect(live.getByTestId('archive-close')).toHaveCount(1)
  await expect(live.getByTestId('archive-close-window')).toHaveCount(2)
  await expect(live.getByTestId('archive-delete-window')).toHaveCount(1)
  await expect(live.getByTestId('archive-keep-window')).toHaveCount(3)

  // A page of an open window switches to its tab instead of opening again.
  await live.getByRole('link', { name: 'Mail' }).click()
  await expect.poll(() => lastBridgeCommand(page, 'OpenArchivePage')).toMatchObject({
    payload: { url: 'https://mail.example/', windowId: '12' }
  })
  await expect.poll(() => page.context().pages().length).toBe(1)

  // Restoring the period here brings back only the window that closed.
  await live.getByTestId('archive-open').click()
  await expect.poll(() => lastBridgeCommand(page, 'RestoreSession')).toMatchObject({
    payload: { bookmarks: [{ sites: [liveArchiveEntry.sites[1]] }] }
  })

  // Keeping a window saves it as a session and leaves it here.
  await live.getByTestId('archive-keep-window').first().click()
  await expect.poll(() => lastBridgeCommand(page, 'KeepArchiveEntry')).toMatchObject({
    payload: { id: 'archive-live', windowIndex: 2, windowId: '12' }
  })
  await expect(page.getByTestId('archive-view')).toBeVisible()
  await expect(live.getByTestId('archive-window')).toHaveCount(3)

  await live.getByTestId('archive-close-window').first().click()
  await expect.poll(() => lastBridgeCommand(page, 'CloseArchiveWindows')).toMatchObject({
    payload: { id: 'archive-live', windowIds: ['12'] }
  })
  await expect(live.getByTestId('archive-window')).toHaveText(['Window 1 · open', 'Window 3', 'Window 2'])

  await live.getByTestId('archive-delete-window').first().click()
  await expect.poll(() => lastBridgeCommand(page, 'DeleteArchiveWindow')).toMatchObject({
    payload: { id: 'archive-live', windowIndex: 2, windowId: '12' }
  })
  await expect(live.getByTestId('archive-window')).toHaveText(['Window 1 · open', 'Window 2'])

  // Closing the entry closes what is still open; then it can be deleted.
  await live.getByTestId('archive-close').click()
  await expect.poll(() => lastBridgeCommand(page, 'CloseArchiveWindows')).toMatchObject({
    payload: { id: 'archive-live', windowIds: ['10'] }
  })
  await expect(live.getByTestId('archive-close')).toHaveCount(0)
  await expect(live.getByTestId('archive-delete')).toHaveCount(1)
  await expect(live.getByTestId('archive-delete-window')).toHaveCount(2)
})

test('a library in a browser that does not record the period neither closes nor deletes its open windows', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    archiveEntries: [liveArchiveEntry]
  })
  await page.getByTestId('filter-archive').click()
  const live = page.getByTestId('archive-entry-archive-live')
  await expect(live.getByTestId('archive-window')).toHaveText(['Window 3 · open', 'Window 1 · open', 'Window 2'])
  await expect(live.getByTestId('archive-close')).toHaveCount(0)
  await expect(live.getByTestId('archive-delete')).toHaveCount(0)
  await expect(live.getByTestId('archive-close-window')).toHaveCount(0)
  // Its next capture would bring a deleted window back.
  await expect(live.getByTestId('archive-delete-window')).toHaveCount(0)
  await expect(live.getByTestId('archive-keep-window')).toHaveCount(3)
})

test('leaves Empty Trash behind when moving from Trash to Auto-saved', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: [...sessions, {
      uuid: 'session-trashed',
      title: 'Trashed session',
      timestamp: 1767398400000,
      comment: '',
      sites: [{ title: 'Old tab', url: 'https://example.com/old' }],
      tags: [{ name: '@Trash' }]
    }],
    expectedSessionCount: null,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    archiveEntries
  })
  await page.getByTestId('filter-@Trash').click()
  await expect(page.getByTestId('empty-trash')).toBeVisible()
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-view')).toBeVisible()
  await expect(page.getByTestId('empty-trash')).toHaveCount(0)
})

test('#/auto-saved opens the Auto-saved view on load and on an open dashboard', async ({ page }) => {
  await openDashboard(page, {
    path: '/#/auto-saved',
    expectedSessionCount: null,
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    archiveEntries
  })
  await expect(page.getByTestId('archive-view')).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#/')

  await page.getByTestId('filter-all').click()
  await expect(page.getByTestId('archive-view')).toHaveCount(0)
  await page.evaluate(() => { window.location.hash = '#/auto-saved' })
  await expect(page.getByTestId('archive-view')).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#/')
})

test('searches auto-saved pages beyond the loaded days and says so from All', async ({ page }) => {
  const olderEntry = {
    id: 'archive-old',
    browser: 'safari',
    startedAt: Math.floor(Date.now() / 1000) - 40 * 86400,
    updatedAt: Math.floor(Date.now() / 1000) - 40 * 86400,
    sites: [
      { title: 'Kyoto ryokan list', url: 'https://travel.example/kyoto' },
      { title: 'Train times', url: 'https://rail.example/' }
    ]
  }
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'pro',
    archiveEntries,
    archiveOlderEntries: [olderEntry]
  })
  await expect(page.getByTestId('filter-archive')).toBeVisible()

  await page.locator('#keyword').fill('  RYOKAN ')
  await expect.poll(() => lastBridgeCommand(page, 'ListArchive'))
    .toMatchObject({ payload: { query: 'RYOKAN' } })
  await expect(page.getByTestId('archive-matches')).toContainText('Auto-saved (1)')
  await expect(page.getByTestId('archive-match-count')).toHaveText('1')

  await page.getByTestId('archive-matches').click()
  const entry = page.getByTestId('archive-entry-archive-old')
  await expect(entry).toBeVisible()
  await expect(page.getByTestId('archive-entry-archive-window')).toHaveCount(0)
  // Only the matching pages, with the words marked.
  await expect(entry.getByTestId('archive-sites').locator('li')).toHaveCount(1)
  await expect(entry.locator('.highlight')).toHaveText('ryokan')
  await expect(page.getByTestId('archive-load-more')).toHaveCount(0)

  // A delete during a search answers with the remaining matches.
  await entry.getByTestId('archive-delete').click()
  await expect.poll(() => lastBridgeCommand(page, 'DeleteArchiveEntries'))
    .toMatchObject({ payload: { ids: ['archive-old'], query: 'RYOKAN' } })
  await expect(page.getByTestId('archive-no-matches')).toBeVisible()

  await page.locator('#keyword').fill('')
  await expect(page.getByTestId('archive-entry-archive-window')).toBeVisible()
  await expect(page.getByTestId('archive-match-count')).toHaveCount(0)
})

test('shows a newly archived window while the archive is open', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    archiveEntries
  })
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-entry-archive-window')).toBeVisible()
  await page.evaluate(() => {
    window.__tabspaceTest.addArchiveEntry({
      id: 'archive-new',
      browser: 'safari',
      startedAt: Math.floor(Date.now() / 1000),
      updatedAt: Math.floor(Date.now() / 1000),
      sites: [{ title: 'New A', url: 'https://new.example/a' }, { title: 'New B', url: 'https://new.example/b' }]
    })
    window.__tabspaceTest.emit('ArchiveChanged')
  })
  await expect(page.getByTestId('archive-entry-archive-new')).toBeVisible()
})

test('tells Free how long the archive lasts and offers the upgrade when keeping is over the limit', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'free',
    freeSessionLimit: 2,
    archiveEntries,
    archiveRetentionDays: 7
  })
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-retention')).toContainText('last 7 days')
  await expect(page.getByTestId('archive-show-hidden')).toHaveCount(0)
  await page.getByTestId('archive-entry-archive-window').getByTestId('archive-keep').click()
  await expect(page.locator('.subscription-modal, [data-testid="subscription-modal"]').first()).toBeVisible()
})

test('offers older auto-saved items a limited plan cannot see', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'plus',
    archiveEntries,
    archiveRetentionDays: 30,
    archiveHiddenCount: 4
  })
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-retention')).toContainText('last 30 days')
  await expect(page.getByTestId('archive-show-hidden')).toHaveText('Upgrade to see more')
  await page.getByTestId('archive-show-hidden').click()
  await expect(page.locator('.subscription-modal, [data-testid="subscription-modal"]').first()).toBeVisible()
})

test('shows Pro no retention note because Pro sees everything kept', async ({ page }) => {
  await openDashboard(page, {
    initialSessions: sessions,
    nativeProtocolVersion: '2',
    entitlementTier: 'pro',
    archiveEntries,
    archiveRetentionDays: 365
  })
  await page.getByTestId('filter-archive').click()
  await expect(page.getByTestId('archive-view')).toBeVisible()
  await expect(page.getByTestId('archive-retention')).toHaveCount(0)
})
