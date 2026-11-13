<template>
  <iframe id="bridgeStorage"
          v-if="bridgeModeResolved && !directMode && !webExtensionMode"
          ref="bridgeStorage"
          :src="legacyBridgeUrl"
          @load="onIframeLoad"
          height="0"
          style="border: none"
          aria-hidden="true"
  >
  </iframe>
</template>

<script>
import { mapGetters, mapState } from 'vuex'
import Constants from '../constants'
import config from '../config'
import { isSafari } from '../device'
import { reportBridgeSilence } from '../bridge-silence'

const appExtensionEvent = name => `tabspace:app-extension:${name}`
const legacyBridgeUrl = `${config.staticResourceEndpoint}/storage.html?method=get`
const legacyBridgeOrigin = new URL(config.staticResourceEndpoint).origin

// Origins where the browser extension injects its content script: production,
// the local development server, and Cloudflare Pages preview deployments,
// which get a new hostname per branch. Keep this in sync with
// DASHBOARD_ORIGINS / DASHBOARD_ORIGIN_SUFFIXES in extension/src.
const WEB_EXTENSION_ORIGINS = ["https://app.mytab.space", "http://127.0.0.1:8080"]
const WEB_EXTENSION_ORIGIN_SUFFIXES = ["tab-space-admin.pages.dev"]

// Safari's content script injects the bridge whether or not the extension
// behind it is alive, so a bridge on the page proves nothing. A healthy
// background page answers within milliseconds; a wedged one never answers at
// all, and reloading the page cannot revive it. Nobody waits long on a page
// that says it is still loading, so the notice follows the eight-second
// "delayed" state by four seconds, the same twelve the Safari popup waits. A
// helper busy enough to answer later than that takes the notice down when it
// does, and is reported as "recovered".
const BRIDGE_SILENCE_MS = 12000

export default {
  name: "TabSpaceBridge",
  data() {
    const hasDirectBridge = Boolean(window.__tabspace_bridge)
    const directBridgeExpected = window.location.host === "app.mytab.space"
      || window.location.hostname === "localhost"
    return {
      iframeLoaded: false,
      directMode: hasDirectBridge,
      webExtensionMode: false,
      bridgeModeResolved: !directBridgeExpected || hasDirectBridge,
      directBridgeExpected,
      legacyBridgeUrl,
      minimumProtocolVersion: 1,
      protocolVersionKey: "tabspace-native-protocol-version",
      bridgeReady: false,
      appDetectionTimer: null,
      initialDataTimer: null,
      bookmarkRefreshTimer: null,
      bookmarkRefreshAttempt: 0,
      bridgeSilenceTimer: null,
      bridgeWatchStartedAt: 0,
      bridgeAnswered: false,
      // When the payload arrived, so the time spent turning it into UI can be
      // reported back. The native side stops measuring at the point it hands
      // the payload to Safari, which is before any of this happens.
      bookmarkPayloadReceivedAt: 0,
      dashboardTimingReported: false,
      defaultsRequested: false,
      webExtensionRequestId: 0,
      aiInitialized: false,
      // Post-purchase activation polling. The host app writes the new
      // entitlement to the shared App Group, and the extension picks it up
      // asynchronously, so a single check on return is often too early.
      subscriptionPollTimer: null,
      subscriptionPollAttempt: 0,
      subscriptionPollInterval: 3000,
      subscriptionPollMaxAttempts: 10,
      // Tier at the moment of the redirect; activation means "higher than this".
      purchaseBaselineTier: null
    }
  },
  computed: {
    ...mapState(["bridge", "initialRefresh"]),
    ...mapGetters(["archiveQuery"]),
    sessions: {
      get() {
        return this.$store.state.sessions;
      },
      set(value) {
        this.$store.commit("setSessions", value)
      }
    },
  },
  watch: {
    // The search box searches the archive too, whichever view is open, so
    // the library can say how many auto-saved entries match.
    archiveQuery() {
      if (this.$store.state.archive.available) this.listArchive()
    }
  },
  mounted() {
    if (this.redirectLegacyBridgeLoopbackHost()) return
    window.addEventListener("message", this.handleWindowMessage)
    window.addEventListener("tabspace:bridge-ready", this.handleBridgeReady)
    window.addEventListener("tabspace:prepare-ai", this.prepareAI)
    document.addEventListener(appExtensionEvent("ready"), this.handleAppExtensionBridgeReady)
    document.addEventListener(appExtensionEvent("message"), this.handleAppExtensionMessage)
    document.addEventListener(appExtensionEvent("bookmarks"), this.handleAppExtensionBookmarks)
    document.addEventListener("visibilitychange", this.handleVisibilityChange)
    // Switching to the host app leaves the dashboard tab "visible", so
    // visibilitychange alone never fires for the desktop purchase round trip.
    window.addEventListener("focus", this.handleWindowFocus)
    window.addEventListener("pageshow", this.handleWindowFocus)
    this.startAppDetectionTimeout()
    this.probeWebExtension()
    if (window.__tabspace_bridge) {
      this.setupDirectBridge()
    } else if (this.directBridgeExpected) {
      this.probeAppExtensionBridge()
      this.detectBridge(0)
    }
  },
  beforeDestroy() {
    window.removeEventListener("message", this.handleWindowMessage)
    window.removeEventListener("tabspace:bridge-ready", this.handleBridgeReady)
    window.removeEventListener("tabspace:prepare-ai", this.prepareAI)
    document.removeEventListener(appExtensionEvent("ready"), this.handleAppExtensionBridgeReady)
    document.removeEventListener(appExtensionEvent("message"), this.handleAppExtensionMessage)
    document.removeEventListener(appExtensionEvent("bookmarks"), this.handleAppExtensionBookmarks)
    document.removeEventListener("visibilitychange", this.handleVisibilityChange)
    window.removeEventListener("focus", this.handleWindowFocus)
    window.removeEventListener("pageshow", this.handleWindowFocus)
    this.clearAppDetectionTimer()
    this.clearInitialDataTimer()
    this.clearBookmarkRefreshTimer()
    this.clearSubscriptionPollTimer()
    this.clearBridgeSilenceTimer()
  },
  methods: {
    redirectLegacyBridgeLoopbackHost() {
      // The extension injects into the exact loopback development origin, so
      // redirecting it to localhost would drop the extension bridge.
      if (window.__tabspace_bridge || window.location.hostname !== "127.0.0.1") return false
      if (this.isWebExtensionDashboardOrigin(window.location.origin)) return false
      const localhostUrl = new URL(window.location.href)
      localhostUrl.hostname = "localhost"
      window.location.replace(localhostUrl.toString())
      return true
    },
    detectBridge(attempt) {
      if (this.bridgeReady) return
      if (window.__tabspace_bridge) {
        this.setupDirectBridge()
        return
      }
      if (attempt < 10) {
        this.probeAppExtensionBridge()
        setTimeout(() => this.detectBridge(attempt + 1), 100)
        return
      }
      this.bridgeModeResolved = true
    },
    handleBridgeReady() {
      if (window.__tabspace_bridge) {
        this.setupDirectBridge()
      }
    },
    probeAppExtensionBridge() {
      document.dispatchEvent(new CustomEvent(appExtensionEvent("probe")))
    },
    handleAppExtensionBridgeReady(event) {
      try {
        const detail = JSON.parse(event.detail || "{}")
        if (Number(detail.protocolVersion || 0) < 1) return
      } catch (_) {
        return
      }
      this.setupAppExtensionBridge()
    },
    // The whole library, exactly as the native side serialized it: one string,
    // parsed once, instead of a nested document parsed twice.
    handleAppExtensionBookmarks(event) {
      this.handleNativeMessage("ReturnBookmarks", {
        cmd: "ReturnBookmarks",
        bookmarks: event.detail
      })
    },
    handleAppExtensionMessage(event) {
      let payload
      try {
        payload = JSON.parse(event.detail || "{}")
      } catch (_) {
        return
      }
      if (!payload || typeof payload.name !== "string") return
      const message = payload.message || {}
      this.handleNativeMessage(payload.name, {
        ...message,
        cmd: payload.name,
        bookmarks: message.value,
        source: message.source,
        id: message.id,
        value: message.value,
        backups: message.backups
      })
    },
    setupAppExtensionBridge() {
      if (this.bridgeReady && this.directMode) return
      this.clearBookmarkRefreshTimer()
      // Ask for the library as the raw JSON the native side already produced,
      // instead of that string nested inside another JSON document. An older
      // extension ignores this and keeps sending the nested form.
      document.dispatchEvent(new CustomEvent(appExtensionEvent("accepts-raw-bookmarks")))
      this.directMode = true
      this.bridgeModeResolved = true
      this.$store.commit("setNativeCapabilities", null)
      const directBridge = {
        send: msg => document.dispatchEvent(new CustomEvent(appExtensionEvent("command"), {
          detail: JSON.stringify({ name: msg.cmd, data: msg })
        })),
        mode: "direct",
        fallbackToBundled: null
      }
      this.$store.commit("setBridge", directBridge)
      this.bridgeReady = true
      this.markNativeDetected()
      this.watchBridgeSilence()
      this.markDashboardReady()
      this.requestInitialData(directBridge)
    },
    setupDirectBridge() {
      if (this.bridgeReady && this.directMode) return
      this.clearBookmarkRefreshTimer()
      this.directMode = true
      this.webExtensionMode = false
      this.bridgeModeResolved = true
      this.$store.commit("setNativeCapabilities", null)
      window.__tabspace_bridge.onMessage = (name, message) => {
        // Spread the raw payload first so reply-specific fields (status,
        // quotaRemaining, quotaResetAt, redirected, error, title, tags,
        // clusters, suggestions, …) survive; the explicit keys below keep the
        // long-standing bookmark mapping unchanged.
        this.handleNativeMessage(name, {
          ...(message || {}),
          cmd: name,
          bookmarks: message && message.value,
          source: message && message.source,
          id: message && message.id,
          value: message && message.value,
          backups: message && message.backups
        })
      }
      const directBridge = {
        send: msg => window.__tabspace_bridge.send(msg.cmd, msg),
        mode: "direct",
        fallbackToBundled: typeof window.__tabspace_bridge.fallbackToBundled === "function"
          ? () => window.__tabspace_bridge.fallbackToBundled()
          : null
      }
      this.$store.commit("setBridge", directBridge)
      this.bridgeReady = true
      this.markNativeDetected()
      this.watchBridgeSilence()
      this.markDashboardReady()
      this.requestInitialData(directBridge)
    },
    handleWindowMessage(evt) {
      if (this.handleWebExtensionMessage(evt)) return
      const iframe = this.$refs.bridgeStorage
      if (!iframe || evt.source !== iframe.contentWindow) return
      if (evt.origin !== legacyBridgeOrigin) return
      if (!evt.data || typeof evt.data.cmd !== "string") return

      this.handleNativeMessage(evt.data.cmd, evt.data)
    },
    probeWebExtension() {
      if (!this.isWebExtensionDashboardOrigin(window.location.origin)) return
      window.postMessage({
        channel: "tabspace-webextension-v2",
        source: "dashboard",
        type: "probe"
      }, window.location.origin)
    },
    handleWebExtensionMessage(evt) {
      if (evt.source !== window || evt.origin !== window.location.origin
        || !this.isWebExtensionDashboardOrigin(evt.origin)) return false
      const data = evt.data
      if (!data || data.channel !== "tabspace-webextension-v2" || data.source !== "extension") return false
      switch (data.type) {
        case "ready":
          this.setupWebExtensionBridge()
          this.$store.commit("setWebExtensionDetected", true)
          break
        case "connected":
          this.setupWebExtensionBridge()
          this.$store.commit("setWebExtensionDetected", true)
          this.$store.commit("setBridgeErrorCode", "")
          this.$store.commit(
            "setNativeCapabilities",
            data.bridgeInfo && Array.isArray(data.bridgeInfo.capabilities)
              ? data.bridgeInfo.capabilities
              : []
          )
          this.initAI()
          this.markNativeDetected()
          this.requestInitialData(this.bridge)
          break
        case "native-message":
          if (data.message && data.message.cmd) {
            this.handleNativeMessage(data.message.cmd, data.message)
          }
          break
        case "connection-error":
        case "request-error":
          // An app older than a setting refuses its name. That says nothing
          // about the connection, and the setting's toggle stays hidden.
          if (data.error && data.error.code === "invalid_setting") break
          // Likewise a command an older app or extension does not have, such
          // as the archive probe.
          if (data.error && ["unsupported_method", "unsupported_command"].includes(data.error.code)) break
          // The local helper refuses a save over the Free session limit; treat
          // it exactly like the Safari bridge's SessionLimitReached message.
          if (data.error && data.error.code === "session_limit_reached") {
            this.handleNativeMessage("SessionLimitReached", data)
            break
          }
          // Collection requires Pro, but the paired library stays available.
          if (data.error && data.error.code === "pro_required") {
            this.$store.commit("discardUnsavedSessions")
            this.$store.commit("setShowSubscriptionModal", true)
            break
          }
          // A transport failure resolves nothing: the reply that would have
          // cleared the spinner is never coming.
          this.failInFlightAIRequest()
          if (!this.$store.state.nativeDetected) {
            // Keeps why the browser is not connected — the app not running is
            // a different instruction from connecting the browser.
            this.$store.commit("setBridgeErrorCode", data.error && data.error.code)
            this.$store.commit("setConnectionTimedOut", true)
          }
          break
      }
      return true
    },
    isWebExtensionDashboardOrigin(origin) {
      if (typeof origin !== "string" || origin.length === 0) return false
      if (WEB_EXTENSION_ORIGINS.indexOf(origin) !== -1) return true
      if (origin.indexOf("https://") !== 0) return false
      return WEB_EXTENSION_ORIGIN_SUFFIXES.some(suffix =>
        origin === `https://${suffix}` || origin.endsWith(`.${suffix}`))
    },
    setupWebExtensionBridge() {
      if (this.directMode || this.webExtensionMode) return
      this.webExtensionMode = true
      this.bridgeModeResolved = true
      const webExtensionBridge = {
        send: msg => {
          this.webExtensionRequestId += 1
          window.postMessage({
            channel: "tabspace-webextension-v2",
            source: "dashboard",
            type: "request",
            requestId: `dashboard-${this.webExtensionRequestId}`,
            message: msg
          }, window.location.origin)
        },
        mode: "webextension"
      }
      this.$store.commit("setBridge", webExtensionBridge)
      this.bridgeReady = true
    },
    onIframeLoad() {
      if (this.iframeLoaded || this.directMode) return
      console.log("Legacy bridge iframe loaded.")
      this.iframeLoaded = true
      const iframe = this.$refs.bridgeStorage
      if (!iframe) return
      const iframeBridge = {
        send: msg => iframe.contentWindow.postMessage(msg, legacyBridgeOrigin),
        mode: "iframe"
      }
      this.$store.commit("setBridge", iframeBridge)
      this.bridgeReady = true
      this.requestDefaultsOnce(iframeBridge)
    },
    handleNativeMessage(cmd, data) {
      this.noteBridgeAnswered()
      this.markNativeDetected()
      window.dispatchEvent(new CustomEvent("tabspace:native-message", {
        detail: data
      }))

      switch (cmd) {
        case "ReturnBookmarks":
          console.log("Received checked bookmarks from Tab Space.app.")
          this.syncBookmarks(data)
          break
        case "ReturnDefault":
          this.handleDefault(data)
          break
        case "SessionsChangedRemotely":
          // Native side merged an iCloud / app-group change (Tab Space 3.16+)
          // and asks us to pick up the fresh data.
          console.log("Sessions changed remotely; refreshing bookmarks.")
          if (this.bridge) this.bridge.send({cmd: "CheckBookmarks"})
          break
        case "ReturnSwitcherHelperStatus":
          this.$store.commit("setSwitcherHelperStatus", data.status)
          break
        case "ReturnSyncStatus":
          // Only Settings asks for this, and only the Safari extension answers
          // it. Arriving at all is what tells the card it may render.
          this.$store.commit("setSyncStatus", data)
          break
        // --- AI (protocol v2) replies ---
        case "ReturnEnhancedSession":
          this.handleEnhancedSession(data)
          break
        case "ReturnSplitPreview":
          this.handleSplitPreview(data)
          break
        case "ReturnSplitSaved":
          this.$store.commit("setSplitSaveResult", {
            originalUuid: data.originalUuid || "",
            ok: data.ok === true,
            error: data.error || null,
            limit: data.limit
          })
          break
        case "ReturnArchive":
          // An answer for words no longer in the search box; the answer for
          // the current ones is on its way.
          if (data.archive && typeof data.archive.query === "string"
            && data.archive.query !== this.archiveQuery) break
          this.$store.commit("setArchive", data.archive)
          break
        case "ArchiveChanged":
          // A window closed while the archive is on screen or searched.
          if (this.$store.state.archiveOpen || this.archiveQuery) this.listArchive()
          break
        case "ArchiveKept":
          // Keeping counts toward the Free session limit like any other save.
          if (!data.ok && data.error === "session_limit_reached") {
            this.$store.commit("setFreeSessionLimit", data.limit)
            this.$store.commit("setShowSubscriptionModal", {show: true, reason: "limitReached"})
          }
          // A kept window stays in its entry, so the person stays too and
          // its button says it worked.
          if (data.ok && Number.isInteger(data.windowIndex)) {
            this.$store.commit("setArchiveKeptWindow", `${data.id}:${data.windowIndex}`)
            break
          }
          // The entry has left the archive for the library, so the library is
          // where the person is taken: the new session is at the top of All.
          if (data.ok && this.$store.state.archiveOpen) {
            this.$store.commit("setActiveTag", "")
            window.scrollTo({top: 0, behavior: "smooth"})
          }
          break
        case "ReturnSuggestions":
          this.handleSuggestions(data)
          break
        case "ReturnSubscriptionStatus":
          this.handleSubscriptionStatus(data)
          break
        case "PurchaseResult":
          // The native side redirected the user to the host app to complete the
          // purchase; there is no in-extension StoreKit sheet anymore.
          if (data.redirected) this.beginPurchaseRedirect()
          break
        case "SessionLimitReached":
          // Nothing was stored, so drop the local cards before offering the
          // upgrade — otherwise the refused session stays on screen.
          this.$store.commit("discardUnsavedSessions")
          this.$store.commit("setFreeSessionLimit", data.limit)
          this.$store.commit("setShowSubscriptionModal", {show: true, reason: "limitReached"})
          break
        case "SessionUpgradeSuggested":
          this.$store.commit("setFreeSessionLimit", data.limit)
          this.$store.commit("setShowSubscriptionModal", {show: true, reason: "suggested"})
          break
        case "SessionQuotaExhausted":
          this.$store.commit("setFreeSessionLimit", data.limit)
          this.$store.commit("setShowSubscriptionModal", {show: true, reason: "allowanceExhausted"})
          break
      }
    },
    handleDefault(data) {
      if (data.id === this.protocolVersionKey) {
        const version = Number(data.value || 0)
        if (version > 0 && version < this.minimumProtocolVersion) {
          window.alert("This Tab Space app version is too old for the online dashboard. Please update Tab Space.")
        }
        // Record the negotiated protocol version; all AI UI is gated on it
        // (>= Constants.aiMinProtocolVersion) so older extensions simply hide it.
        this.$store.commit("setNativeProtocolVersion", version)
        this.initAI()
        return
      }
      this.$store.commit("setTabSpaceSetting", {key: data.id, value: data.value})
    },
    // Kick off AI-only requests once we know the extension speaks protocol v2.
    // Idempotent: guarded so it runs a single time per bridge session.
    initAI() {
      if (this.aiInitialized) return
      if (!this.$store.getters.aiEnabled) return
      if (!this.bridge) return
      this.aiInitialized = true
      this.prepareAI()
      this.bridge.send({cmd: "CheckDefault", name: Constants.suggestedTagsKey})
      // Settings renders the auto-enhance toggle from these two, and both are
      // "off" until the native side says otherwise.
      this.bridge.send({cmd: "CheckDefault", name: Constants.aiConsentVersionKey})
      this.bridge.send({cmd: "CheckDefault", name: Constants.autoEnhanceKey})
      this.bridge.send({cmd: "CheckSubscriptionStatus"})
      this.refreshSuggestions()
    },
    prepareAI() {
      if (!this.$store.getters.aiEnabled) return
      this.bridge.send({cmd: "PrepareAI"})
    },
    refreshSuggestions() {
      if (!this.bridge) return
      if (this.$store.state.nativeProtocolVersion < Constants.aiMinProtocolVersion) return
      this.bridge.send({cmd: "GetSuggestions"})
    },
    // --- AI reply handlers ---
    applyQuota(data) {
      if (data.quotaRemaining === undefined && data.quotaResetAt === undefined) return
      // The AI service only reports -1 (unlimited) for Pro. If a non-Pro tier is
      // paired with -1, the native side is reporting a stale quota from before
      // an entitlement change; do not surface it, or Settings/Plan would claim
      // "Unlimited" for a Free/Plus user.
      if (data.quotaRemaining === -1 && this.$store.state.entitlementTier !== "pro") {
        this.$store.commit("clearAIQuota")
        return
      }
      this.$store.commit("setAIQuota", {
        remaining: data.quotaRemaining,
        resetAt: data.quotaResetAt
      })
    },
    // Typed errors replace the demo's "empty result = failure" convention.
    handleAIError(data) {
      this.applyQuota(data)
      if (data.error === "consent_required") {
        // Nothing was sent. This is not a failure to report — the user has simply
        // never been told what AI sends, so show the disclosure and re-run their
        // original request if they accept.
        this.$store.commit("setAIConsentPrompt", {
          show: true,
          retry: this.retryPayloadFor(data)
        })
        return
      }
      if (data.error === "quota_exceeded") {
        // Subscribed in the host app moments ago, yet the AI service still
        // answers on the old entitlement. Offering the paywall again would ask
        // the user to buy what they just bought; ask for a reload instead.
        if (this.$store.state.purchaseAwaitingActivation) {
          this.$store.commit("setShowSubscriptionRefreshPrompt", true)
          return
        }
        // A local StoreKit test purchase can make the native client premium
        // while the remote AI service still sees a free entitlement because
        // Xcode's locally signed transaction is not an Apple sandbox receipt.
        // Never show an upgrade prompt to someone the native side already
        // reports as premium; surface a retryable request error instead.
        if (this.$store.getters.isPremium) {
          this.$store.commit("setAIToast", {
            messageKey: "aiErrorGeneric",
            retry: this.retryPayloadFor(data)
          })
          return
        }
        // Genuine free-tier exhaustion: pin remaining to 0 and show upgrade.
        if (data.quotaRemaining === undefined) this.$store.commit("setAIQuota", {remaining: 0})
        this.$store.commit("setShowSubscriptionModal", {show: true, reason: "aiQuota"})
        return
      }
      if (data.error === "unauthorized") {
        this.$store.commit("setAIToast", {messageKey: "aiErrorUnauthorized", retry: null})
        return
      }
      if (data.error === "too_many") {
        // The session outgrew a size limit (or the payload exceeded the body
        // cap). Retrying sends the same oversized session and fails again, so
        // surface the cap and leave the retry button off.
        this.$store.commit("setAIToast", {
          messageKey: "aiErrorTooMany",
          limit: typeof data.limit === "number" ? data.limit : null,
          retry: null
        })
        return
      }
      // network / server / invalid_response / anything else: non-blocking,
      // retryable toast.
      const messageKey = data.error === "network" ? "aiErrorNetwork" : "aiErrorGeneric"
      const retry = this.retryPayloadFor(data)
      this.$store.commit("setAIToast", {messageKey, retry})
    },
    // An AI request died in transport rather than in the worker — the browser
    // bridge's own per-request timeout, or a socket that dropped mid-flight. No
    // ReturnEnhancedSession / ReturnSplitPreview will ever arrive, so nothing
    // else clears the card's spinner and it turns until the page is reloaded.
    // A user reported exactly that ("it doesn't ever complete") for a session
    // too large to answer inside the bridge timeout; the request had in fact
    // been refused, and they never saw the refusal.
    //
    // The in-flight id is the only thing identifying which card was waiting:
    // the failure carries a transport error code, not the request that caused
    // it. Both are cleared because at most one AI request runs at a time.
    failInFlightAIRequest() {
      const splitting = this.$store.state.splittingSessionId
      const enhancing = this.$store.state.enhancingSessionId
      if (!splitting && !enhancing) return
      const uuid = splitting || enhancing
      const session = this.sessions.find(s => s.uuid === uuid)
      this.$store.commit("setSplittingSessionId", "")
      this.$store.commit("setEnhancingSessionId", "")
      this.$store.commit("setAIToast", {
        messageKey: "aiErrorGeneric",
        retry: session
          ? {
              cmd: splitting ? "ClusterTabs" : "EnhanceSession",
              uuid: session.uuid,
              bookmarks: [session]
            }
          : null
      })
    },
    // Rebuild the request that failed so the toast's Retry button can re-send it.
    retryPayloadFor(data) {
      const session = data.uuid ? this.sessions.find(s => s.uuid === data.uuid) : null
      const originalSession = data.originalUuid ? this.sessions.find(s => s.uuid === data.originalUuid) : null
      if (session) return {cmd: "EnhanceSession", uuid: session.uuid, bookmarks: [session]}
      if (originalSession) return {cmd: "ClusterTabs", uuid: originalSession.uuid, bookmarks: [originalSession]}
      return null
    },
    handleEnhancedSession(data) {
      this.$store.commit("setEnhancingSessionId", "")
      if (data.error) {
        this.handleAIError(data)
        return
      }
      this.applyQuota(data)
      const session = this.sessions.find(s => s.uuid === data.uuid)
      if (!session) return
      if (data.title) session.title = data.title
      if (data.tags) {
        try {
          const newTags = JSON.parse(data.tags)
          const existingNames = session.tags.map(t => t.name)
          newTags.forEach(tag => {
            if (tag && tag.name && !existingNames.includes(tag.name)) session.tags.push(tag)
          })
        } catch (e) {
          console.error("Failed to parse AI tags:", e)
        }
      }
      // Persist and trigger the golden flash / typewriter on the card.
      this.bridge.send({cmd: "UpdateSession", bookmarks: [session], aiApplied: "enhance"})
      this.$store.commit("setEnhancedFlash", {uuid: session.uuid, title: data.title || session.title})
      this.refreshSuggestions()
    },
    handleSplitPreview(data) {
      // At most one split is in flight, so any reply ends it. Older native
      // builds (and replies for an empty bookmarks payload) omit originalUuid;
      // gating on it left the card spinning and blocked every later Split.
      this.$store.commit("setSplittingSessionId", "")
      if (data.error) {
        this.handleAIError(data)
        return
      }
      this.applyQuota(data)
      try {
        const clusters = JSON.parse(data.clusters || "[]")
        if (clusters.length > 1) {
          this.$store.commit("setSplitPreview", {
            clusters,
            totalTabs: data.totalTabs || 0,
            originalUuid: data.originalUuid || null
          })
        } else {
          // Nothing to split into — tell the user rather than opening an empty modal.
          this.$store.commit("setAIToast", {messageKey: "splitNoTopics", retry: null})
          this.$store.commit("setSplitPreview", null)
        }
      } catch (e) {
        console.error("Failed to parse split preview:", e)
        this.$store.commit("setAIToast", {messageKey: "aiErrorGeneric", retry: null})
      }
    },
    handleSuggestions(data) {
      try {
        this.$store.commit("setSuggestions", JSON.parse(data.suggestions || "[]"))
      } catch (e) {
        console.error("Failed to parse suggestions:", e)
        this.$store.commit("setSuggestions", [])
      }
    },
    handleSubscriptionStatus(data) {
      this.$store.commit("setEntitlementStatus", {
        status: data.status,
        tier: data.tier,
        hasPermanentPlus: data.hasPermanentPlus,
        plusDisplayPrice: data.plusDisplayPrice,
        hasLifetimePro: data.hasLifetimePro,
        hasActiveSubscription: data.hasActiveSubscription,
        proLifetimeDisplayPrice: data.proLifetimeDisplayPrice,
        proLifetimeOnSale: data.proLifetimeOnSale,
        proYearlyFreeTrial: data.proYearlyFreeTrial,
        freeSessionLimit: data.freeSessionLimit,
        enforcesSessionLimit: data.enforcesSessionLimit
      })
      this.applyQuota(data)
      // RestorePurchases / PurchaseSubscription both hand off to the host app.
      // Reflect that in the UI, and stop showing "continuing…" once the status
      // actually came back as subscribed.
      if (data.redirected) this.beginPurchaseRedirect()
      if (this.$store.getters.isPremium) this.$store.commit("setPurchaseRedirecting", false)
      this.checkPurchaseActivated()
    },
    // A purchase or restore is now running in the host app. Remember the tier we
    // are leaving so the reply that carries the new one can be recognised.
    beginPurchaseRedirect() {
      if (!this.$store.state.purchaseAwaitingActivation) {
        this.purchaseBaselineTier = this.$store.state.entitlementTier
      }
      this.$store.commit("setPurchaseRedirecting", true)
      this.$store.commit("setPurchaseAwaitingActivation", true)
    },
    // The status reply landed: if the tier finally moved, the purchase is live.
    checkPurchaseActivated() {
      if (!this.$store.state.purchaseAwaitingActivation) return
      if (this.$store.state.entitlementTier === this.purchaseBaselineTier) return
      this.clearSubscriptionPollTimer()
      this.$store.commit("setPurchaseAwaitingActivation", false)
      this.purchaseBaselineTier = null
      // Re-authenticate against the AI service under the new entitlement, so the
      // first request after the purchase is not answered on a free-tier token.
      this.prepareAI()
      this.$store.commit("setAIToast", {messageKey: "subscriptionActivated", retry: null})
    },
    // Re-ask until the new entitlement reaches the extension. The host app
    // writes it to the shared App Group, so it can arrive after the user is
    // already back in the browser; a single check on return often misses it.
    startSubscriptionPolling() {
      if (!this.$store.state.purchaseAwaitingActivation) return
      if (this.subscriptionPollTimer) return
      this.subscriptionPollAttempt = 0
      this.pollSubscriptionStatus()
    },
    pollSubscriptionStatus() {
      this.subscriptionPollTimer = null
      if (!this.$store.state.purchaseAwaitingActivation) return
      this.refreshSubscriptionStatus()
      this.subscriptionPollAttempt += 1
      if (this.subscriptionPollAttempt >= this.subscriptionPollMaxAttempts) {
        // Everything the dashboard can do from here has been tried; a reload is
        // the one action left, so say so instead of failing the next AI request.
        this.$store.commit("setShowSubscriptionRefreshPrompt", true)
        return
      }
      this.subscriptionPollTimer = setTimeout(
        () => this.pollSubscriptionStatus(),
        this.subscriptionPollInterval
      )
    },
    clearSubscriptionPollTimer() {
      if (this.subscriptionPollTimer) {
        clearTimeout(this.subscriptionPollTimer)
        this.subscriptionPollTimer = null
      }
    },
    // Re-ask the native side for subscription + quota. Used by Settings on
    // mount and whenever the tab regains focus after a host-app redirect, so
    // status cannot go stale after the user subscribes outside the dashboard.
    refreshSubscriptionStatus() {
      if (!this.bridge) return
      if (this.$store.state.nativeProtocolVersion < Constants.aiMinProtocolVersion) return
      this.bridge.send({cmd: "CheckSubscriptionStatus"})
    },
    handleVisibilityChange() {
      if (document.visibilityState !== "visible") return
      this.handleWindowFocus()
    },
    handleWindowFocus() {
      this.refreshSwitcherHelperStatus()
      // Only worth a round trip while a purchase/restore is still unconfirmed.
      // Not gated on purchaseRedirecting: closing the dialog clears that flag
      // even though the purchase is still running in the host app.
      if (!this.$store.state.purchaseAwaitingActivation) return
      this.startSubscriptionPolling()
    },
    refreshSwitcherHelperStatus(bridge = this.bridge) {
      if (!bridge || bridge.mode !== "direct") return
      bridge.send({cmd: "CheckSwitcherHelperStatus"})
    },
    markDashboardReady() {
      if (window.__tabspace_bridge && typeof window.__tabspace_bridge.markReady === "function") {
        window.__tabspace_bridge.markReady()
      }
      window.dispatchEvent(new CustomEvent("tabspace:dashboard-ready"))
    },
    requestInitialData(bridge = this.bridge) {
      if (bridge && this.directMode) {
        this.refreshSwitcherHelperStatus(bridge)
        this.startBookmarkRefresh(bridge)
        return
      }
      if (bridge && bridge.mode === "webextension") {
        bridge.send({cmd: "CheckBookmarks"})
      }
      this.requestDefaultsOnce(bridge)
    },
    markNativeDetected() {
      if (this.$store.state.nativeDetected) return
      this.$store.commit("setNativeDetected", true)
      this.$store.commit("setConnectionTimedOut", false)
      this.clearAppDetectionTimer()
      this.startInitialDataTimeout()
    },
    watchBridgeSilence() {
      if (!isSafari() || this.bridgeAnswered || this.bridgeSilenceTimer) return
      this.bridgeWatchStartedAt = Date.now()
      this.bridgeSilenceTimer = setTimeout(() => {
        this.bridgeSilenceTimer = null
        if (this.bridgeAnswered) return
        this.$store.commit("setBridgeSilent", true)
        reportBridgeSilence("no_reply", Date.now() - this.bridgeWatchStartedAt)
      }, BRIDGE_SILENCE_MS)
    },
    // Any answer at all means the extension is alive, however slow.
    noteBridgeAnswered() {
      if (this.bridgeAnswered) return
      this.bridgeAnswered = true
      this.clearBridgeSilenceTimer()
      if (!this.$store.state.bridgeSilent) return
      this.$store.commit("setBridgeSilent", false)
      reportBridgeSilence("recovered", Date.now() - this.bridgeWatchStartedAt)
    },
    clearBridgeSilenceTimer() {
      if (this.bridgeSilenceTimer) {
        clearTimeout(this.bridgeSilenceTimer)
        this.bridgeSilenceTimer = null
      }
    },
    startAppDetectionTimeout() {
      this.clearAppDetectionTimer()
      this.appDetectionTimer = setTimeout(() => {
        if (!this.$store.state.nativeDetected) {
          this.$store.commit("setConnectionTimedOut", true)
        }
      }, 3000)
    },
    startInitialDataTimeout() {
      this.clearInitialDataTimer()
      this.initialDataTimer = setTimeout(() => {
        if (!this.initialRefresh) {
          this.$store.commit("setConnectionTimedOut", true)
        }
      }, 8000)
    },
    clearAppDetectionTimer() {
      if (this.appDetectionTimer) {
        clearTimeout(this.appDetectionTimer)
        this.appDetectionTimer = null
      }
    },
    clearInitialDataTimer() {
      if (this.initialDataTimer) {
        clearTimeout(this.initialDataTimer)
        this.initialDataTimer = null
      }
    },
    listArchive() {
      if (!this.bridge) return
      const query = this.archiveQuery
      this.bridge.send(query ? {cmd: "ListArchive", query} : {cmd: "ListArchive"})
    },
    checkDefaults(bridge = this.bridge) {
      if (bridge) {
        bridge.send({cmd: "CheckDefault", name: this.protocolVersionKey})
        bridge.send({cmd: "CheckDefault", name: Constants.preferredLanguageKey})
        bridge.send({cmd: "CheckDefault", name: Constants.externalBrowser1Key})
        bridge.send({cmd: "CheckDefault", name: Constants.externalBrowser2Key})
        Constants.settings.forEach(setting => {
          bridge.send({cmd: "CheckDefault", name: setting})
        });
        // Its answer is what reveals the archive; apps without one stay quiet.
        bridge.send({cmd: "ListArchive"})
      }
      else setTimeout(() => this.checkDefaults(), 200)
    },
    requestDefaultsOnce(bridge = this.bridge) {
      if (this.defaultsRequested) return
      if (!bridge) {
        setTimeout(() => this.requestDefaultsOnce(), 200)
        return
      }
      this.defaultsRequested = true
      this.checkDefaults(bridge)
    },
    startBookmarkRefresh(bridge = this.bridge) {
      if (!bridge || !this.directMode || this.initialRefresh) return
      this.bookmarkRefreshAttempt = 0
      this.sendBookmarkRefresh(bridge)
    },
    sendBookmarkRefresh(bridge = this.bridge) {
      if (!bridge || !this.directMode || this.initialRefresh) {
        this.clearBookmarkRefreshTimer()
        return
      }
      bridge.send({cmd: "CheckBookmarks"})
      // Only an unanswered request is worth repeating, and not quickly. Each
      // one costs the native side a full context save, a full fetch and a full
      // serialization of the entire library, so asking again every 250ms while
      // a large payload is still on its way multiplies exactly the work that
      // was already too slow — and a cold Core Data or CloudKit start answers
      // late rather than not at all, which the old cadence made worse by
      // queueing more full fetches behind the first. The reply cancels this
      // timer. 750ms still recovers a genuinely lost first request four times
      // over before startInitialDataTimeout gives up at 8s.
      const delay = Math.min(750 * Math.pow(1.5, this.bookmarkRefreshAttempt), 8000)
      this.bookmarkRefreshAttempt += 1
      this.clearBookmarkRefreshTimer()
      this.bookmarkRefreshTimer = setTimeout(() => this.sendBookmarkRefresh(bridge), delay)
    },
    clearBookmarkRefreshTimer() {
      if (this.bookmarkRefreshTimer) {
        clearTimeout(this.bookmarkRefreshTimer)
        this.bookmarkRefreshTimer = null
      }
    },
    syncBookmarks(data) {
      if (this.bridgeReady) {
        const receivedAt = Date.now()
        try {
          const bookmarks = typeof data.bookmarks === "string" ? JSON.parse(data.bookmarks) : data.bookmarks
          this.sessions = bookmarks
          this.clearInitialDataTimer()
          this.$store.commit("setConnectionTimedOut", false)
          this.clearBookmarkRefreshTimer()
          this.reportDashboardTiming(receivedAt)
          this.requestDefaultsOnce()
          // Keep the local suggestion queue in step with the library once AI is on.
          this.refreshSuggestions()
        } catch (e) {
          console.log("Synced bookmarks are not valid.")
        }
      } else {
        setTimeout(() => this.syncBookmarks(data), 200)
      }
    },
    // Report the last mile once per dashboard load: parsing the payload,
    // committing it to the store, and Vue's DOM update for it. The extension
    // pairs this with its own delivery measurement.
    //
    // Deliberately measured at the DOM update rather than after the next paint,
    // which is where this used to stop. `requestAnimationFrame` does not run in
    // a hidden tab, so waiting for a frame reported how long it took the person
    // to look at the tab: one account sent 32ms and a clamped 60000ms for the
    // same two-session library, and every figure the metric produced was
    // suspect because a background open was indistinguishable from a slow one.
    // The paint is left out on purpose — a number that excludes a known part of
    // the cost is worth more than one that silently includes the user's
    // attention.
    reportDashboardTiming(receivedAt) {
      if (this.dashboardTimingReported) return
      if (!this.bridge || !this.directMode) return
      this.dashboardTimingReported = true
      this.bookmarkPayloadReceivedAt = receivedAt
      this.$nextTick(() => {
        this.bridge.send({
          cmd: "ReportDashboardTiming",
          dashboardRenderMs: Math.max(0, Date.now() - this.bookmarkPayloadReceivedAt)
        })
      })
    }
  }
}
</script>

<style>

</style>
