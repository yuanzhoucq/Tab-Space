import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { extensionVersion } from "./version.mjs"

const extensionRoot = dirname(fileURLToPath(import.meta.url))
const argumentsList = process.argv.slice(2)
const development = argumentsList.includes("dev")
const dashboardFlag = "--dashboard="
const dashboardArgument = argumentsList.find(argument => argument.startsWith(dashboardFlag))
const targets = argumentsList.filter(argument =>
  argument !== "dev" && !argument.startsWith(dashboardFlag))
const requestedTargets = targets.length === 0 || targets.includes("all")
  ? ["chrome", "edge", "firefox"]
  : targets

const supportedTargets = new Set(["chrome", "edge", "firefox", "safari"])
for (const target of requestedTargets) {
  if (!supportedTargets.has(target)) {
    throw new Error(`Unsupported extension target: ${target}`)
  }
}

const productionDashboardOrigin = "https://app.mytab.space"
const localDashboardOrigin = "http://127.0.0.1:8080"
// Cloudflare Pages gives every Admin preview branch its own hostname, so
// development builds trust the whole preview domain instead of one branch.
const developmentDashboardSuffixes = ["tab-space-admin.pages.dev"]
const previewDashboardOrigin = "https://dev-4-0.tab-space-admin.pages.dev"

if (dashboardArgument && !development) {
  throw new Error(`${dashboardFlag}<origin> only applies to development builds.`)
}

const requestedDashboardOrigin = dashboardArgument
  ? new URL(dashboardArgument.slice(dashboardFlag.length)).origin
  : ""
// The first origin is the one the toolbar and keyboard shortcut open. Development
// builds default to the branch preview; pass --dashboard=http://127.0.0.1:8080 to
// open the local server instead. Both stay trusted either way.
const dashboardOrigins = development
  ? [...new Set([requestedDashboardOrigin || previewDashboardOrigin, localDashboardOrigin])]
  : [productionDashboardOrigin]
const dashboardOriginSuffixes = development ? developmentDashboardSuffixes : []
const outputName = target => development ? `${target}-dev` : target
// Deliberately version-less: a stable filename means a rebuilt development
// package lands on top of the previous one, so reloading is re-selecting the
// same file instead of hunting for the newest version. The version still
// travels in the manifest, which is what the stores read.
const packageName = target => `tab-space-${target}${development ? "-dev" : ""}.zip`

// Firefox rejects explicit ports in match patterns, so its loopback pattern is
// widened to the host. content-script.js still enforces the exact development
// origin at runtime. A leading `*.` matches the domain itself on both engines.
function dashboardMatchPatterns(target) {
  const exact = dashboardOrigins.map(origin =>
    target === "firefox" && /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)
      ? "http://127.0.0.1/*"
      : `${origin}/*`)
  const wildcard = dashboardOriginSuffixes.map(suffix => `https://*.${suffix}/*`)
  return [...new Set([...exact, ...wildcard])]
}

const baseManifest = {
  manifest_version: 3,
  name: development ? "Tab Space (Dev)" : "Tab Space",
  version: extensionVersion,
  description: "Save, organize, and restore tabs with the Tab Space app.",
  // "alarms" is what makes the bridge self-heal: it is the only wake-up that
  // survives a suspended background context with no window open. It adds no
  // user-visible permission warning on either store.
  permissions: ["tabs", "storage", "alarms"],
  host_permissions: [],
  action: {
    default_title: "Tab Space",
    default_popup: "popup.html",
    // Chrome and Edge only. Chromium has no equivalent of Firefox's
    // theme_icons, and the media query a service worker can reach describes web
    // content rather than the toolbar: browser themes, Edge's separate
    // appearance setting, and permanently dark private windows all decouple the
    // two, and a global setIcon cannot follow a single window anyway. Their
    // icon is therefore one fixed drawing in #007AFF — macOS's accent colour,
    // the same blue Safari tints the Safari extension's icon with — which reads
    // on light and dark chrome alike. See extension/assets/toolbar.svg.
    //
    // Firefox keeps its own pair and its theme_icons below; the blue is
    // deliberately not carried over there. Safari gets the same blue drawing
    // with a lighter stroke, matched to its SF Symbols toolbar items; see
    // extension/assets/toolbar-safari.svg.
    default_icon: {
      "16": "toolbar-16.png",
      "32": "toolbar-32.png",
      "48": "toolbar-48.png",
      "128": "toolbar-128.png"
    }
  },
  // The app icon, exported per size from the Mac app's Icon Composer document
  // (see README). The marketing site's icon.png is left to the site: it shows
  // what is released, and this package can ship ahead of the app.
  icons: {
    "16": "icon-16.png",
    "32": "icon-32.png",
    "48": "icon-48.png",
    "128": "icon-128.png"
  },
  content_scripts: [{
    matches: [],
    js: ["content-script.js"],
    run_at: "document_start"
  }],
  commands: {
    "save-current-tab": {
      suggested_key: { default: "Ctrl+Shift+S", mac: "MacCtrl+Shift+S" },
      description: "Save the current tab"
    },
    "open-tab-space": {
      suggested_key: { default: "Ctrl+Shift+T", mac: "MacCtrl+Shift+T" },
      description: "Open Tab Space"
    }
  },
  content_security_policy: {
    extension_pages: "script-src 'self'; object-src 'self'; connect-src ws://127.0.0.1:*"
  }
}

function manifestFor(target) {
  const manifest = structuredClone(baseManifest)
  const matches = dashboardMatchPatterns(target)
  manifest.content_scripts[0].matches = matches
  manifest.host_permissions = [...new Set([...matches, "http://127.0.0.1/*"])]
  if (target === "safari") {
    manifest.background = { scripts: ["background.js"] }
    manifest.permissions.push("nativeMessaging", "contextMenus", "webNavigation")
    manifest.default_locale = "en"
    manifest.host_permissions = ["<all_urls>"]
    // No connect-src for Safari. Safari 17 refuses every loopback connection
    // from an extension page while the manifest CSP has any connect-src at
    // all — ws://127.0.0.1:*, an http source beside it, even * — throwing a
    // SecurityError from the WebSocket constructor, although the same policy
    // on an ordinary page lets the socket through. Safari 18 and 26 are not
    // affected, but one manifest serves every Safari, so the bridge would be
    // unreachable on macOS 14. script-src 'self' still keeps every script
    // but the extension's own out of its pages; the only fetch/WebSocket an
    // extension page makes is the loopback bridge.
    manifest.content_security_policy = {
      extension_pages: "script-src 'self'; object-src 'self'"
    }
    // Safari keeps the App Extension's shortcuts, handled by page-shortcuts.js
    // so they follow the user's Shift/disable settings. Declaring `commands`
    // too would fire Ctrl+Shift+S/T twice when Shift shortcuts are on, and
    // Safari offers no way for the user to rebind them.
    delete manifest.commands
    manifest.content_scripts.push({
      matches: ["https://app.mytab.space/*"],
      js: ["safari/content-script.js"],
      run_at: "document_start",
      world: "MAIN"
    })
    manifest.content_scripts.push({
      matches: ["<all_urls>"],
      js: ["safari/page-shortcuts.js"],
      run_at: "document_start"
    })
  } else if (target === "firefox") {
    // Firefox names these properties after the toolbar text color: a dark icon
    // is used with dark text (light toolbar), and vice versa. This is the one
    // browser that resolves the theme correctly on its own, so it keeps the
    // two-icon treatment it always had rather than the Chromium blue.
    manifest.action.theme_icons = [
      { size: 16, dark: "toolbar-16.png", light: "toolbar-light-16.png" },
      { size: 32, dark: "toolbar-32.png", light: "toolbar-light-32.png" }
    ]
    manifest.background = { scripts: ["background.js"] }
    manifest.browser_specific_settings = {
      gecko: {
        id: "extension@mytab.space",
        strict_min_version: "121.0",
        // Required by addons.mozilla.org. Tab data is only relayed to the
        // Tab Space helper on the user's own device, so nothing is collected.
        data_collection_permissions: {
          required: ["none"]
        }
      }
    }
  } else {
    manifest.background = { service_worker: "background.js" }
  }
  return manifest
}

function developmentScript(script, filename) {
  const rewritten = script
    .replace(
      /const DASHBOARD_ORIGINS = \[[^\]]*\]/,
      `const DASHBOARD_ORIGINS = ${JSON.stringify(dashboardOrigins)}`
    )
    .replace(
      /const DASHBOARD_ORIGIN_SUFFIXES = \[[^\]]*\]/,
      `const DASHBOARD_ORIGIN_SUFFIXES = ${JSON.stringify(dashboardOriginSuffixes)}`
    )
  if (rewritten.includes(productionDashboardOrigin)) {
    throw new Error(`Development ${filename} still trusts the production dashboard origin.`)
  }
  return rewritten
}

const distributionRoot = join(extensionRoot, "dist")
await mkdir(distributionRoot, { recursive: true })

for (const target of requestedTargets) {
  const output = join(distributionRoot, outputName(target))
  // Production and development extensions intentionally live side by side.
  // Only replace the targets requested by this invocation so rebuilding a
  // release never silently removes an unpacked localhost debugging build.
  await rm(output, { recursive: true, force: true })
  await mkdir(output, { recursive: true })
  await cp(join(extensionRoot, "src"), output, { recursive: true })
  for (const size of [16, 32, 48, 128]) {
    await cp(join(extensionRoot, "assets", `icon-${size}.png`), join(output, `icon-${size}.png`))
  }
  // Firefox and Safari ship their own artwork under the same filenames the
  // manifest uses, so each package carries one toolbar icon set and nothing has
  // to branch at runtime. Chrome and Edge get the blue drawing; Safari gets it
  // with a lighter stroke; Firefox gets the dark/light pair its theme_icons
  // switches between.
  const toolbarPrefix = target === "firefox" || target === "safari" ? `toolbar-${target}` : "toolbar"
  for (const size of [16, 32, 48, 128]) {
    const source = `${toolbarPrefix}-${size}.png`
    await cp(join(extensionRoot, "assets", source), join(output, `toolbar-${size}.png`))
    if (target === "firefox") {
      await cp(join(extensionRoot, "assets", `toolbar-firefox-light-${size}.png`),
               join(output, `toolbar-light-${size}.png`))
    }
  }
  if (target === "safari") {
    // Only Safari has the page context menu, so only its package carries the
    // translations of its titles. A _locales folder in the other packages
    // would oblige them to declare default_locale too.
    await cp(join(extensionRoot, "safari-locales"), join(output, "_locales"), { recursive: true })
    // Only this package carries safari/content-script.js, the page-side end of
    // the direct dashboard bridge, so only here may the shared content script
    // reply through it.
    const contentScriptPath = join(output, "content-script.js")
    const contentScript = await readFile(contentScriptPath, "utf8")
    const directOff = "const SAFARI_DIRECT_BRIDGE = false"
    if (!contentScript.includes(directOff)) {
      throw new Error("content-script.js no longer declares SAFARI_DIRECT_BRIDGE; the Safari build cannot enable its bridge.")
    }
    await writeFile(contentScriptPath, contentScript.replace(directOff, "const SAFARI_DIRECT_BRIDGE = true"))
    // Safari pairs itself, saves for free and works without the helper; the
    // popup's companion rules for pairing codes and Pro are switched off here.
    const popupPath = join(output, "popup.js")
    const popup = await readFile(popupPath, "utf8")
    const companionPopup = 'const POPUP_TARGET = "companion"'
    if (!popup.includes(companionPopup)) {
      throw new Error("popup.js no longer declares POPUP_TARGET; the Safari build cannot switch its popup to Safari.")
    }
    await writeFile(popupPath, popup.replace(companionPopup, 'const POPUP_TARGET = "safari"'))
    const backgroundPath = join(output, "background.js")
    const background = await readFile(backgroundPath, "utf8")
    const nativeMessaging = await readFile(join(output, "safari/native.js"), "utf8")
    const nativeMenu = await readFile(join(output, "safari/menu.js"), "utf8")
    await writeFile(backgroundPath, `${nativeMessaging}\n;\n${nativeMenu}\n;\n${background.replace(
      'const BUILD_TARGET = "companion"',
      'const BUILD_TARGET = "safari"'
    )}`)
  }
  if (development) {
    for (const filename of ["background.js", "content-script.js"]) {
      const scriptPath = join(output, filename)
      const script = await readFile(scriptPath, "utf8")
      await writeFile(scriptPath, developmentScript(script, filename))
    }
  }
  await writeFile(
    join(output, "manifest.json"),
    `${JSON.stringify(manifestFor(target), null, 2)}\n`
  )
}

const packagesDirectory = join(distributionRoot, "packages")
await mkdir(packagesDirectory, { recursive: true })
for (const target of requestedTargets) {
  if (target === "safari") continue
  const filename = packageName(target)
  await rm(join(packagesDirectory, filename), { force: true })
  // Excluding dotfiles keeps a stray .DS_Store copied out of src/ from being
  // published as part of the extension.
  execFileSync("zip", ["-qr", join(packagesDirectory, filename), ".", "-x", ".*", "*/.*"], {
    cwd: join(extensionRoot, "dist", outputName(target))
  })
}

const summary = requestedTargets.map(target => target === "safari"
  ? "extension/dist/safari/"
  : `extension/dist/packages/${packageName(target)}`).join(", ")
process.stdout.write(`Built Tab Space 4.0 ${development ? "development " : ""}extension: ${summary}\n`)
