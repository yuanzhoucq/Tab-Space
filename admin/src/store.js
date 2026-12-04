import Vue from 'vue'
import Vuex from 'vuex'
import LangData from './locales'
import Constants from './constants'
import { isHandheld } from './device'
import { archiveEntryMatchesQuery, sessionMatchesQuery } from './search'
import { isPinnedTagName, pinnedFirst } from './pinned'

Vue.use(Vuex);

const defaultTabSpaceSettings = {
    [Constants.preferredLanguageKey]: navigator.language.toLowerCase()
}
const sessionViewModeStorageKey = "tabspace-session-cards-view-mode"
const legacySessionCollapseStorageKey = "tabspace-session-cards-collapsed"
const sessionViewModes = ["expanded", "titles", "compact"]
const largeLibraryTabThreshold = 1000
// Cards cost far more than the tabs inside them. Deferring a card's tab rows
// makes tab count nearly free, but every session still costs a component
// instance whatever it holds, so a library can be heavy in cards and light in
// tabs — and the tab count alone was the only thing that switched deferring on.
const largeLibrarySessionThreshold = 200

function getInitialSessionViewMode() {
    try {
        const storedMode = localStorage.getItem(sessionViewModeStorageKey)
        if (sessionViewModes.includes(storedMode)) return storedMode
        const legacyMode = localStorage.getItem(legacySessionCollapseStorageKey)
        if (legacyMode !== null) {
            return legacyMode === "true" ? "compact" : "expanded"
        }
    } catch {
        // Browser storage is optional; the in-memory default still works.
    }
    return "expanded"
}

// The dashboard only nudges people who have never chosen a view; an existing
// preference (or a legacy collapse flag) is proof enough that they have.
export function hasStoredSessionViewMode() {
    try {
        return localStorage.getItem(sessionViewModeStorageKey) !== null
            || localStorage.getItem(legacySessionCollapseStorageKey) !== null
    } catch {
        return false
    }
}

function isLargeLibrary(sessions) {
    const list = sessions || []
    if (list.length >= largeLibrarySessionThreshold) return true
    let tabCount = 0
    for (const session of list) {
        tabCount += Array.isArray(session.sites) ? session.sites.length : 0
        if (tabCount >= largeLibraryTabThreshold) return true
    }
    return false
}

function persistSessionViewMode(mode) {
    try {
        localStorage.setItem(sessionViewModeStorageKey, mode)
        // Keep older dashboard builds on a safe equivalent of the first two modes.
        localStorage.setItem(legacySessionCollapseStorageKey, String(mode === "compact"))
    } catch {
        // Keep the in-memory state usable when browser storage is unavailable.
    }
}

// A card that only exists in the dashboard: it keeps its placeholder uuid
// until the native side accepts it and echoes back a stored session.
export function isUnsavedSession(session) {
    return typeof session.uuid === "string" && session.uuid.startsWith(Constants.newSessionUuidPrefix)
}

function setLang(languageCode) {
    const requestedLanguage = (languageCode || defaultTabSpaceSettings[Constants.preferredLanguageKey]).toLowerCase()
    const baseLanguage = requestedLanguage.split("-")[0]
    const translation = LangData[requestedLanguage] || LangData[baseLanguage] || {}
    return { ...LangData["en-us"], ...translation }
}

const store = new Vuex.Store({
    // strict: true,
    state: {
        lang: setLang(),
        bridge: null,
        nativeDetected: false,
        connectionTimedOut: false,
        // Safari's extension injected its bridge but has not answered a single
        // request for a long while: its background page is wedged, and only
        // quitting and reopening Safari brings it back. See TabSpaceBridge.
        bridgeSilent: false,
        // Whether the browser extension's content script answered on this page,
        // and why its connection to the app failed. Outside Safari they decide
        // which setup step the connection guide shows: install the extension,
        // open the app, or connect the browser from the extension.
        webExtensionDetected: false,
        bridgeErrorCode: "",
        initialRefresh: false,
        sessions: [],
        keyword: "",
        sessionViewMode: getInitialSessionViewMode(),
        activeTag: "",
        // The archive: batches of tabs that closed together, kept on this Mac
        // by the native app. `available` turns true with the first answer, so
        // an app or extension without the archive never shows its entry.
        archiveOpen: false,
        // Asked for by a link (the Safari menu's "Show All in Library…")
        // before the app has answered for its archive; opened on the answer.
        archiveOpenPending: false,
        archive: {
            available: false,
            loaded: false,
            entries: [],
            enabled: true,
            lastCapturedAt: null,
            retentionDays: null,
            storageDays: null,
            hiddenCount: 0,
            nextBeforeDay: null,
            // The search these entries answer; "" for the plain list.
            query: "",
            // The period this browser is recording and its windows open now,
            // when this browser auto-saves: what the library can close here.
            live: null,
            // Safari has no access to every website, so the extension records
            // nothing rather than prompt on each tab it reads.
            needsSiteAccess: false
        },
        // The window last kept as a session, as `${entry id}:${window index}`,
        // for a moment of feedback on its button.
        archiveKeptWindow: "",
        editingSessionUuid: "",
        // Bumped to re-open the iOS banner after it was dismissed. The banner
        // carries the install QR code, and on a Mac that code is the only
        // working way to reach the iOS app — the App Store listing reports the
        // iPhone app as incompatible and cannot sell it. So the navbar entry
        // brings the banner back instead of opening that dead end.
        iosBannerRequestCount: 0,
        // Set by the banner that asks to start the background helper. The other
        // banners wait while it shows, so the column never stacks two of them.
        helperBannerShown: false,
        // --- AI (protocol v2) ---
        // Native bridge protocol version (0 until reported). AI UI is gated on
        // this being >= Constants.aiMinProtocolVersion so the dashboard stays
        // clean against older extensions.
        nativeProtocolVersion: 0,
        // `null` means the bridge does not negotiate named capabilities
        // (Safari direct/legacy bridges). WebExtensions provide an explicit
        // list so older local helpers can keep unsupported AI hidden.
        nativeCapabilities: null,
        // Safari's direct bridge reports whether the current app build's menu
        // bar helper is alive. `unknown` keeps older native builds quiet.
        switcherHelperStatus: "unknown", // "unknown" | "ready" | "needsAppLaunch"
        // What CloudKit mirroring last managed to do on this Mac, as reported
        // by CheckSyncStatus. Stays `null` on every bridge that does not answer
        // that message — older Safari extensions, and every WebExtension, since
        // only the Mac app mirrors — and the Settings card renders nothing then.
        syncStatus: null,
        enhancingSessionId: "",
        splittingSessionId: "",
        splitPreview: null,          // { clusters, totalTabs, originalUuid }
        // Native's answer to SaveSplitSessions: { originalUuid, ok, error?, limit? }.
        // Builds before 4.2 never send one; the preview then falls back to
        // reading the outcome off the next bookmarks refresh.
        splitSaveResult: null,
        // Golden "just enhanced" flash + typewriter, keyed by session uuid.
        enhancedFlash: null,         // { uuid, title }
        // Local, ranked suggestion queue from GetSuggestions (top item first).
        suggestions: [],
        showSuggestionReport: false,
        // Native entitlement tier. Protocol v2 reports Free / Plus / Pro;
        // older native builds are mapped from their legacy active/free status.
        entitlementTier: "free",    // "free" | "plus" | "pro"
        subscriptionStatus: "free",  // "free" | "active"
        // False until the native side reports a tier. Native builds that never
        // report one predate the Free limit, so the dashboard must not apply it.
        entitlementResolved: false,
        // The permanent Plus grant itself, which Pro hides: a subscriber who
        // bought the Mac app before 4.0 still owns Plus underneath, and the
        // native side reports the two facts separately.
        permanentPlusOwned: false,
        plusDisplayPrice: null,      // localized StoreKit price, optional in protocol v2
        // Pro bought once rather than subscribed. Owners have nothing to manage.
        lifetimeProOwned: false,
        // Buying lifetime does not cancel a subscription. Sent by native builds
        // from 4.4; absent counts as none.
        subscriptionActive: false,
        // Native 4.4 and later can sell lifetime Pro; they are the builds that
        // report hasActiveSubscription.
        nativeSellsLifetime: false,
        // Sent only by native builds that sell the lifetime purchase, and only
        // while the App Store offers it, so it doubles as "may offer it here".
        proLifetimeDisplayPrice: null,
        // A sale price set in App Store Connect, as judged by the native app.
        proLifetimeOnSale: false,
        // The yearly plan's free trial as { value, unit }, sent only while the
        // App Store offers one this customer can still take.
        proYearlyFreeTrial: null,
        freeSessionLimit: Constants.freeSessionLimit,
        enforcesSessionLimit: false,
        aiQuotaRemaining: null,      // Int, -1 = unlimited, null = unknown
        aiQuotaResetAt: null,        // epoch seconds
        showSubscriptionModal: false,
        subscriptionModalReason: null,
        purchaseRedirecting: false,  // set once the native side confirms a redirect
        // Stays true from the redirect until the native side reports a higher
        // tier. Closing the dialog clears purchaseRedirecting, but the purchase
        // itself is still in flight in the host app, so the status refresh on
        // return must not depend on the dialog being open.
        purchaseAwaitingActivation: false,
        // Last resort after the status refresh kept reporting the old tier:
        // asks the user to reload instead of leaving AI silently unusable.
        showSubscriptionRefreshPrompt: false,
        // Transient, non-blocking AI error toast: { message, retry } | null.
        aiToast: null,
        // AI data-flow disclosure. The native side refuses every AI request with
        // "consent_required" until the user accepts, so this modal is the only
        // way any title or URL ever reaches the AI service.
        showAIConsentModal: false,
        // Request to re-send once consent is granted: a bridge payload | null.
        aiConsentPendingRetry: null,
        // Set when the release introduction is reopened from Settings, which
        // ignores the once-per-release rule the automatic showing follows.
        whatsNewRequested: false,
        tabSpaceSettings: {
            ...defaultTabSpaceSettings
        }
    },
    getters: {
        // Single source of truth for whether the AI UI may appear at all.
        // Safari protocol v2 has AI built in. Companion WebExtensions also
        // require the local helper's explicit AI capability.
        aiEnabled: state => state.nativeProtocolVersion >= Constants.aiMinProtocolVersion
            && !!state.bridge
            && (state.bridge.mode === "direct"
                || (state.bridge.mode === "webextension"
                    && Array.isArray(state.nativeCapabilities)
                    && state.nativeCapabilities.includes("ai.v1")
                    && state.nativeCapabilities.includes("dashboard.ai.v1"))),
        // Whether the tab switcher is worth mentioning to this reader. It is a
        // macOS-only surface of the desktop app, so a phone or iPad never
        // qualifies. A companion browser reaches it through the local helper
        // and says so with a capability; Safari's direct bridge advertises
        // none, so its dedicated helper-status reply is the proof instead.
        switcherAvailable: state => !!state.bridge
            && !isHandheld()
            && ((state.bridge.mode === "direct" && state.switcherHelperStatus === "ready")
                || (Array.isArray(state.nativeCapabilities)
                    && state.nativeCapabilities.includes(Constants.switcherCapability))),
        switcherNeedsAppLaunch: state => !!state.bridge
            && !isHandheld()
            && state.bridge.mode === "direct"
            && state.switcherHelperStatus === "needsAppLaunch",
        switcherHintAvailable: (state, getters) => Constants.switcherHintEnabled
            && (getters.switcherAvailable || getters.switcherNeedsAppLaunch),
        isPremium: state => state.entitlementTier === "pro",
        hasPermanentPlus: state => state.entitlementTier === "plus",
        // Whether the permanent Plus grant was ever made, regardless of whether
        // a Pro subscription now sits on top of it.
        ownsPermanentPlus: state => state.permanentPlusOwned,
        ownsLifetimePro: state => state.entitlementTier === "pro" && state.lifetimeProOwned,
        lifetimeProOffered: state => !!state.proLifetimeDisplayPrice
            || (state.nativeSellsLifetime && Constants.lifetimeProOffered),
        // A lifetime owner whose subscription would still renew and charge.
        lifetimeSubscriptionRenews: (state, getters) => getters.ownsLifetimePro && state.subscriptionActive,
        // Sessions the user still keeps. A library holding nothing but Trash
        // is, to the user, an empty one: it still deserves the first-save
        // guide instead of a bare dashboard.
        liveSessionCount: state => state.sessions.filter(session =>
            !session.tags.map(tag => tag.name).includes("@Trash")).length,
        // The native side counts every stored session, including the ones in
        // Trash, so this count must not filter by tag.
        savedSessionCount: state => state.sessions.filter(session => !isUnsavedSession(session)).length,
        // Free stops at the limit reported by the current native build. The
        // native side remains authoritative; this only avoids an editor that
        // cannot be stored.
        canCreateSession: (state, getters) => !state.entitlementResolved
            || !state.enforcesSessionLimit
            || state.entitlementTier !== "free"
            || getters.savedSessionCount < state.freeSessionLimit,
        largeLibrary: state => isLargeLibrary(state.sessions),
        topSuggestion: state => state.suggestions[0] || null,
        tags: state => {
            let tags = new Set()
            state.sessions.forEach(session => {
                if (session.tags.map(t => t.name).includes("@Trash")) {
                    // Tags of session in @Trash should not display
                    tags.add("@Trash")
                } else {
                    // @Pinned is shown by the card's pin, never as a tag.
                    session.tags.forEach(tag => { if (!isPinnedTagName(tag.name)) tags.add(tag.name) })
                }
                
            })
            return Array.from(tags).sort()
        },
        displaySessions: state => {
            let displaySessions = state.sessions;
            if (state.activeTag)
                if (state.activeTag === 'untagged') {
                    displaySessions = state.sessions.filter(session => session.tags.length === 0)
                } else {
                    displaySessions = displaySessions.filter(session => session.tags.length > 0 
                        && session.tags.map(tag => tag.name).includes(state.activeTag))
                }
            if (state.activeTag !== '@Trash')
                displaySessions = displaySessions.filter(session =>  
                    !session.tags.map(tag => tag.name).includes('@Trash'))
            if (state.keyword && state.keyword.trim()) {
                displaySessions = displaySessions.filter(session => sessionMatchesQuery(session, state.keyword))
            }
            return displaySessions
        },
        // The words the archive is searched for: the app answers with every
        // match the tier can see, beyond the days the plain list has loaded.
        archiveQuery: state => (state.keyword || "").trim(),
        // Filtered here as well, so a list the app answered without the
        // current words, or an app that cannot search, shows only matches.
        displayArchiveEntries: (state, getters) => {
            const query = getters.archiveQuery
            if (!query) return state.archive.entries
            return state.archive.entries.filter(entry => archiveEntryMatchesQuery(entry, query))
        }
    },
    mutations: {
        updateLang(state, {key, value}) {
            state.lang[key] = value
        },
        setBridge(state, bridge) {
            state.bridge = bridge
        },
        requestIosBanner(state) {
            state.iosBannerRequestCount += 1
        },
        setHelperBannerShown(state, shown) {
            state.helperBannerShown = !!shown
        },
        setNativeDetected(state, detected) {
            state.nativeDetected = detected
        },
        setConnectionTimedOut(state, timedOut) {
            state.connectionTimedOut = timedOut
        },
        setBridgeSilent(state, silent) {
            state.bridgeSilent = !!silent
        },
        setWebExtensionDetected(state, detected) {
            state.webExtensionDetected = detected
        },
        setBridgeErrorCode(state, code) {
            state.bridgeErrorCode = typeof code === "string" ? code : ""
        },
        setSessions(state, newSessions) {
            // Every view (and the drag list, which edits this array) shows
            // pinned sessions first, so the order is set once here.
            state.sessions = pinnedFirst(newSessions)
            state.initialRefresh = true
        },
        spliceSessions(state, payload) {
            const {start, deleteCount, items} = payload
            state.sessions.splice(start, deleteCount, ...items)
        },
        // The native side refused to store new sessions, so the cards that only
        // ever existed in the dashboard have to go: leaving them behind makes a
        // rejected save look successful until the next refresh.
        discardUnsavedSessions(state) {
            state.sessions = state.sessions.filter(session => !isUnsavedSession(session))
            state.editingSessionUuid = ""
        },
        setKeyword(state, newKeyword) {
            state.keyword = newKeyword
        },
        toggleCollapse(state) {
            const currentIndex = sessionViewModes.indexOf(state.sessionViewMode)
            state.sessionViewMode = sessionViewModes[(currentIndex + 1) % sessionViewModes.length]
            persistSessionViewMode(state.sessionViewMode)
        },
        setSessionViewMode(state, mode) {
            if (!sessionViewModes.includes(mode)) return
            state.sessionViewMode = mode
            persistSessionViewMode(mode)
        },
        setActiveTag(state, newTag) {
            state.activeTag = newTag
            state.archiveOpen = false
            state.archiveOpenPending = false
        },
        // Opens the archive now if the app has one, or once it says so.
        requestArchiveOpen(state) {
            state.archiveOpen = state.archive.available
            state.archiveOpenPending = !state.archive.available
        },
        setArchiveOpen(state, open) {
            state.archiveOpen = open === true && state.archive.available
        },
        setArchiveKeptWindow(state, key) {
            state.archiveKeptWindow = typeof key === "string" ? key : ""
        },
        setArchiveEnabled(state, enabled) {
            state.archive = { ...state.archive, enabled: enabled === true }
        },
        // `firstPage` replaces the list; a later page is appended to it.
        setArchive(state, archive) {
            const data = archive && typeof archive === "object" ? archive : {}
            const entries = Array.isArray(data.entries) ? data.entries : []
            const firstPage = data.firstPage !== false
            const known = new Set(firstPage ? [] : state.archive.entries.map(entry => entry.id))
            state.archive = {
                available: true,
                loaded: true,
                entries: firstPage
                    ? entries
                    : [...state.archive.entries, ...entries.filter(entry => !known.has(entry.id))],
                enabled: data.enabled !== false,
                lastCapturedAt: Number(data.lastCapturedAt) || null,
                retentionDays: Number(data.retentionDays) || null,
                storageDays: Number(data.storageDays) || null,
                // Counted on the first page only; later pages keep it.
                hiddenCount: firstPage ? Number(data.hiddenCount) || 0 : state.archive.hiddenCount,
                nextBeforeDay: typeof data.nextBeforeDay === "string" ? data.nextBeforeDay : null,
                query: typeof data.query === "string" ? data.query : "",
                live: data.live && typeof data.live.id === "string"
                    ? {
                        id: data.live.id,
                        openWindowIds: Array.isArray(data.live.openWindowIds)
                            ? data.live.openWindowIds.filter(id => typeof id === "string")
                            : []
                    }
                    : null,
                needsSiteAccess: data.needsSiteAccess === true
            }
            if (state.archiveOpenPending) {
                state.archiveOpenPending = false
                state.archiveOpen = true
            }
        },
        setEditingSessionUuid(state, newId) {
            state.editingSessionUuid = newId
        },
        // --- AI mutations ---
        setNativeProtocolVersion(state, version) {
            state.nativeProtocolVersion = Number(version) || 0
        },
        setNativeCapabilities(state, capabilities) {
            state.nativeCapabilities = Array.isArray(capabilities) ? capabilities : null
        },
        setSyncStatus(state, status) {
            state.syncStatus = status && typeof status === "object" ? status : null
        },
        setSwitcherHelperStatus(state, status) {
            state.switcherHelperStatus = ["ready", "needsAppLaunch"].includes(status)
                ? status
                : "unknown"
        },
        setEnhancingSessionId(state, newId) {
            state.enhancingSessionId = newId
        },
        setSplittingSessionId(state, newId) {
            state.splittingSessionId = newId
        },
        setSplitPreview(state, preview) {
            state.splitPreview = preview
        },
        setSplitSaveResult(state, result) {
            state.splitSaveResult = result
        },
        setEnhancedFlash(state, flash) {
            state.enhancedFlash = flash
        },
        setSuggestions(state, suggestions) {
            // Mac builds from before pins treat @Pinned as an ordinary tag, and
            // one pinned session reads to them as an unused tag to remove.
            state.suggestions = (Array.isArray(suggestions) ? suggestions : []).filter(suggestion =>
                !(suggestion && suggestion.type === "orphanTags"
                    && (suggestion.tagNames || []).some(isPinnedTagName)))
        },
        setShowSuggestionReport(state, show) {
            state.showSuggestionReport = show
        },
        setEntitlementStatus(state, {
            status,
            tier,
            hasPermanentPlus,
            plusDisplayPrice,
            hasLifetimePro,
            hasActiveSubscription,
            proLifetimeDisplayPrice,
            proLifetimeOnSale,
            proYearlyFreeTrial,
            freeSessionLimit,
            enforcesSessionLimit
        }) {
            const normalizedStatus = status === "active" ? "active" : "free"
            const normalizedTier = ["free", "plus", "pro"].includes(tier)
                ? tier
                // Compatibility with native replies that predate the explicit
                // Free / Plus / Pro tier field.
                : (normalizedStatus === "active" ? "pro" : "free")
            state.subscriptionStatus = normalizedStatus
            state.entitlementTier = normalizedTier
            state.entitlementResolved = true
            // Native builds that predate the separate flag only express the
            // grant through the Plus tier.
            state.permanentPlusOwned = hasPermanentPlus === undefined
                ? normalizedTier === "plus"
                : Boolean(hasPermanentPlus)
            if (typeof plusDisplayPrice === "string" && plusDisplayPrice.trim()) {
                state.plusDisplayPrice = plusDisplayPrice.trim()
            }
            state.lifetimeProOwned = hasLifetimePro === true
            state.subscriptionActive = hasActiveSubscription === true
            state.nativeSellsLifetime = typeof hasActiveSubscription === "boolean"
            // Unlike the Plus price this is not kept when a reply omits it: an
            // older native build, or one whose store took the purchase off
            // sale, cannot sell it, so the dashboard must stop offering it.
            state.proLifetimeDisplayPrice = typeof proLifetimeDisplayPrice === "string"
                && proLifetimeDisplayPrice.trim()
                ? proLifetimeDisplayPrice.trim()
                : null
            state.proLifetimeOnSale = proLifetimeOnSale === true && state.proLifetimeDisplayPrice !== null
            // Not kept when a reply omits it either: no report means no trial
            // to promise, whether the app predates the field or the App Store
            // has no trial for this customer.
            const trial = proYearlyFreeTrial || {}
            state.proYearlyFreeTrial = Number.isInteger(trial.value) && trial.value > 0
                && ["day", "month", "year"].includes(trial.unit)
                ? { value: trial.value, unit: trial.unit }
                : null
            const reportedLimit = Number(freeSessionLimit)
            if (Number.isInteger(reportedLimit) && reportedLimit > 0) {
                state.freeSessionLimit = reportedLimit
            }
            if (typeof enforcesSessionLimit === "boolean") {
                state.enforcesSessionLimit = enforcesSessionLimit
            }
        },
        setAIQuota(state, { remaining, resetAt }) {
            if (remaining !== undefined && remaining !== null) state.aiQuotaRemaining = Number(remaining)
            if (resetAt !== undefined && resetAt !== null) state.aiQuotaResetAt = Number(resetAt)
        },
        clearAIQuota(state) {
            state.aiQuotaRemaining = null
            state.aiQuotaResetAt = null
        },
        setFreeSessionLimit(state, limit) {
            const normalized = Number(limit)
            if (Number.isInteger(normalized) && normalized > 0) {
                state.freeSessionLimit = normalized
            }
        },
        setShowSubscriptionModal(state, payload) {
            const structured = payload && typeof payload === "object"
            const show = structured ? Boolean(payload.show) : Boolean(payload)
            state.showSubscriptionModal = show
            state.subscriptionModalReason = show && structured ? (payload.reason || null) : null
            if (!show) state.purchaseRedirecting = false
        },
        setPurchaseRedirecting(state, redirecting) {
            state.purchaseRedirecting = redirecting
        },
        setPurchaseAwaitingActivation(state, awaiting) {
            state.purchaseAwaitingActivation = awaiting
            if (!awaiting) state.showSubscriptionRefreshPrompt = false
        },
        setShowSubscriptionRefreshPrompt(state, show) {
            state.showSubscriptionRefreshPrompt = show
        },
        setAIToast(state, toast) {
            state.aiToast = toast
        },
        setWhatsNewRequested(state, requested) {
            state.whatsNewRequested = requested
        },
        setAIConsentPrompt(state, { show, retry = null }) {
            state.showAIConsentModal = show
            state.aiConsentPendingRetry = show ? retry : null
        },
        setTabSpaceSetting(state, {key, value}) {
            let settings = { ...state.tabSpaceSettings }
            settings[key] = value
            if (key === Constants.preferredLanguageKey && Constants.languages.map(i=>i.code).includes(value)) {
                state.lang = setLang(value)
            }
            state.tabSpaceSettings = settings
        }
    }
})

export default store;
