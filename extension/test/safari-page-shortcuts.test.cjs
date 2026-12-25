const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const test = require("node:test")
const vm = require("node:vm")

const source = readFileSync(join(__dirname, "../src/safari/page-shortcuts.js"), "utf8")

async function page(settings = {}) {
  const target = () => {
    const listeners = {}
    return {
      addEventListener(name, listener) { (listeners[name] ||= []).push(listener) },
      fire(name, event) { for (const listener of listeners[name] || []) listener(event) }
    }
  }
  const window = target()
  const document = target()
  window.top = window
  const commands = []
  const browser = {
    runtime: {
      sendMessage(message) {
        if (message.type === "safari.command") commands.push(message.command)
        return Promise.resolve(message.type === "safari.settings" ? { ok: true, result: settings } : {})
      }
    }
  }
  vm.runInNewContext(source, {
    window, document, browser, navigator: {},
    location: { host: "example.com", pathname: "/", href: "https://example.com/" }
  })
  await new Promise(resolve => setImmediate(resolve))

  const event = (key, options) => ({
    key, code: `Key${key.toUpperCase()}`, ctrlKey: true, metaKey: false,
    altKey: false, shiftKey: false, repeat: false, ...options
  })
  return {
    commands,
    down: (key, options) => window.fire("keydown", event(key, options)),
    up: (key, options) => document.fire("keyup", event(key, options)),
    blur: () => window.fire("blur", { target: window })
  }
}

test("a shortcut pressed and released in the page runs once", async () => {
  const { commands, down, up } = await page()
  down("q")
  assert.deepEqual(commands, [])
  up("q")
  up("q")
  assert.deepEqual(commands, ["CloseOtherTabs"])
})

test("a key up whose press began in another app does nothing", async () => {
  const { commands, up } = await page()
  up("q")
  assert.deepEqual(commands, [])
})

test("a key still held when Safari comes to the front does nothing, though it repeats", async () => {
  const { commands, down, up } = await page()
  down("q", { repeat: true })
  up("q")
  assert.deepEqual(commands, [])
})

test("holding a key pressed in the page still runs its shortcut once", async () => {
  const { commands, down, up } = await page()
  down("r")
  down("r", { repeat: true })
  up("r")
  assert.deepEqual(commands, ["CloseRightTabs"])
})

test("a press left unfinished when the page loses focus is forgotten", async () => {
  const { commands, down, up, blur } = await page()
  down("q", { ctrlKey: false, metaKey: true })
  blur()
  up("q")
  assert.deepEqual(commands, [])
})

test("an input method that reports another key on press is matched by its physical key", async () => {
  const { commands, down, up } = await page()
  down("Process", { code: "Semicolon" })
  up("；", { code: "Semicolon" })
  assert.deepEqual(commands, ["SaveTabs"])
})

test("the shortcut settings still apply", async () => {
  const off = await page({ "disable-shortcuts": "true" })
  off.down("q")
  off.up("q")
  assert.deepEqual(off.commands, [])

  const shifted = await page({ "shift-shortcuts": "true" })
  shifted.down("q")
  shifted.up("q")
  assert.deepEqual(shifted.commands, [])
  shifted.down("Q", { shiftKey: true })
  shifted.up("Q", { shiftKey: true })
  assert.deepEqual(shifted.commands, ["CloseOtherTabs"])
})
