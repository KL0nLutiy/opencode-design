import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { audit } from "./audit.js"

const MAX_HEIGHT = 5000

// Any installed browser of the Chromium family will do. Nothing is downloaded.
export function findBrowser(env = process.env) {
  if (env.OPENCODE_DESIGN_BROWSER) return fs.existsSync(env.OPENCODE_DESIGN_BROWSER) ? env.OPENCODE_DESIGN_BROWSER : null
  if (process.platform === "darwin") {
    const apps = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"].map((name) => `${name}.app/Contents/MacOS/${name}`)
    return ["/Applications", path.join(os.homedir(), "Applications")].flatMap((dir) => apps.map((app) => path.join(dir, app))).find((file) => fs.existsSync(file)) ?? null
  }
  if (process.platform === "win32") {
    const apps = ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe", "BraveSoftware/Brave-Browser/Application/brave.exe", "Chromium/Application/chrome.exe"]
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean)
    return apps.flatMap((app) => roots.map((dir) => path.join(dir, app))).find((file) => fs.existsSync(file)) ?? null
  }
  const names = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge-stable", "microsoft-edge", "brave-browser"]
  const dirs = [...(env.PATH ?? "").split(path.delimiter), "/usr/bin", "/usr/local/bin", "/opt/google/chrome"].filter(Boolean)
  return names.flatMap((name) => dirs.map((dir) => path.join(dir, name))).find((file) => fs.existsSync(file)) ?? null
}

// Talks to the browser over a pipe, so no debugging port is open to other programs.
function connect(child) {
  const waiting = new Map()
  const listeners = new Set()
  let id = 0
  let buffer = ""
  let closed
  const fail = (error) => {
    closed ??= error
    for (const { reject } of waiting.values()) reject(closed)
    waiting.clear()
  }
  child.once("error", fail)
  child.once("exit", () => fail(new Error("The browser closed unexpectedly.")))
  child.stdio[3].on("error", fail)
  child.stdio[4].setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk
    for (let end; (end = buffer.indexOf("\0")) >= 0; buffer = buffer.slice(end + 1)) {
      const message = JSON.parse(buffer.slice(0, end))
      if (!message.id) {
        for (const listen of listeners) listen(message)
        continue
      }
      const call = waiting.get(message.id)
      waiting.delete(message.id)
      if (message.error) call?.reject(new Error(message.error.message))
      else call?.resolve(message.result)
    }
  })
  return {
    on: (listen) => listeners.add(listen),
    send: (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        if (closed) return reject(closed)
        waiting.set(++id, { resolve, reject })
        child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0")
      }),
  }
}

/**
 * Opens one page in a separate, empty, invisible browser and returns a PNG of it with a list of likely mistakes.
 * `selector` takes a closer picture of one element.
 */
export async function look({ url, width, height, selector, signal, browser = findBrowser(), timeout = 30_000 }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-design-"))
  const child = spawn(
    browser,
    [
      "--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", "--disable-sync", "--disable-background-networking", "--disable-component-update", "--mute-audio", "--hide-scrollbars",
      // The mockup's own policy already keeps it off the internet, apart from Google Fonts. This holds for the whole browser.
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE fonts.googleapis.com, EXCLUDE fonts.gstatic.com",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true },
  )
  const exited = new Promise((resolve) => { child.once("exit", resolve); child.once("error", resolve) })
  let timer
  const stopped = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("The mockup took too long to draw.")), timeout)
    signal?.addEventListener("abort", () => reject(new Error("Stopped.")), { once: true })
  })
  try {
    return await Promise.race([stopped, capture(connect(child), { url, width, height, selector })])
  } finally {
    clearTimeout(timer)
    child.kill()
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))])
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, () => {})
  }
}

async function capture(browser, { url, width, height, selector }) {
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true })
  const page = (method, params) => browser.send(method, params, sessionId)
  const problems = []
  let loaded
  const ready = new Promise((resolve) => (loaded = resolve))
  browser.on((event) => {
    if (event.sessionId !== sessionId) return
    const { method, params } = event
    if (method === "Page.loadEventFired") loaded()
    if (method === "Network.responseReceived" && params.response.status >= 400 && !params.response.url.endsWith("/favicon.ico")) problems.push(`File not found: ${short(params.response.url)}`)
    if (method === "Runtime.exceptionThrown") {
      const { exception, text } = params.exceptionDetails
      problems.push(`Script error: ${(exception?.description ?? text).split("\n")[0].slice(0, 200)}`)
    }
    if (method === "Log.entryAdded" && /Content Security Policy/i.test(params.entry.text)) problems.push(`Blocked: ${params.entry.text.slice(0, 200)}`)
  })
  const short = (address) => new URL(address).pathname

  const phone = width <= 480
  const size = (h) => page("Emulation.setDeviceMetricsOverride", { width, height: h, deviceScaleFactor: 1, mobile: phone })
  await Promise.all([page("Page.enable"), page("Network.enable"), page("Runtime.enable"), page("Log.enable"), size(height)])
  await page("Page.navigate", { url })
  await ready

  // Checks run in a world of their own, so scripts in the mockup can't change what they find.
  const { frameTree } = await page("Page.getFrameTree")
  const { executionContextId } = await page("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "design" })
  const run = async (fn, ...args) => {
    const { result, exceptionDetails } = await page("Runtime.evaluate", {
      expression: `(${fn})(...${JSON.stringify(args)})`, contextId: executionContextId, awaitPromise: true, returnByValue: true,
    })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  await run(async () => {
    await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 4000))])
    await new Promise((r) => setTimeout(r, 900)) // entrance animations
  })
  const full = await run(() => document.documentElement.scrollHeight)
  const report = await run(audit)

  let clip
  if (selector) {
    clip = await run((css) => {
      let el
      try { el = document.querySelector(css) } catch {}
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: Math.max(0, r.left + scrollX - 24), y: Math.max(0, r.top + scrollY - 24), width: r.width + 48, height: r.height + 48 }
    }, selector)
    if (!clip) throw new Error(`Nothing in this mockup matches ${selector}`)
    clip.width = Math.min(clip.width, width - clip.x)
    clip.height = Math.min(clip.height, MAX_HEIGHT)
    clip.scale = Math.min(2, Math.max(1, 1400 / clip.width))
  } else {
    clip = { x: 0, y: 0, width, height: Math.min(Math.max(full, height), MAX_HEIGHT), scale: 1 }
  }
  const { data } = await page("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true })
  return {
    png: data, width, height: Math.max(full, height), cut: !selector && full > MAX_HEIGHT,
    // Addresses hold the canvas's secret, which has no business in the chat.
    problems: [...new Set([...problems, ...report].map((p) => p.replace(/(?:http:\/\/127\.0\.0\.1:\d+)?\/[\da-f]{48}/g, "")))],
  }
}
