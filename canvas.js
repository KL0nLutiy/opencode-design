import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { createShares } from "./share.js"

// Read once: a plugin update can remove this version's files while it is still running.
const PAGE = fs.readFileSync(path.join(import.meta.dirname, "canvas.html"))

const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif", ".ico": "image/x-icon", ".woff": "font/woff",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
}
// Mockups may show the project's own images and fonts, but nothing else from it.
const PROJECT_TYPES = new Set([".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".ico", ".woff", ".woff2", ".ttf", ".otf"])

function resolveInside(base, rel) {
  try {
    const file = fs.realpathSync(path.join(base, rel))
    const real = fs.realpathSync(base)
    return file.startsWith(real + path.sep) && fs.statSync(file).isFile() ? file : null
  } catch {
    return null
  }
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", middot: "·" }
const decode = (text) =>
  text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, dec, hex, name) => {
    const code = dec ? +dec : hex ? parseInt(hex, 16) : 0
    return code ? (code <= 0x10ffff ? String.fromCodePoint(code) : all) : (ENTITIES[name] ?? all)
  })

const parsed = new Map()
function describe(file, stat) {
  const key = stat.mtimeMs + ":" + stat.size
  const hit = parsed.get(file)
  if (hit?.key === key) return hit.info
  const html = fs.readFileSync(file, "utf8")
  const size = /<meta[^>]+name=["']artboard["'][^>]+content=["'](\d+)\s*x\s*(\d+)/i.exec(html)
  const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1].trim()
  const info = {
    title: (title && decode(title)) || path.basename(file, ".html"),
    w: Math.min(Math.max(size ? +size[1] : 1440, 200), 3840),
    h: Math.min(Math.max(size ? +size[2] : 900, 200), 8000),
    grow: !/\d(?:[sld]?vh|vmin|vmax)\b/.test(html), // full-height layouts would stretch with the frame
  }
  parsed.set(file, { key, info })
  return info
}

/**
 * Serves one workspace's mockups (<directory>/.design/*.html) and the canvas page, on loopback only.
 * `onMessage` gets what the canvas sends to the chat. `storage` remembers the share link, and `viewer` is the page that
 * opens shared designs.
 */
export async function startCanvas(directory, { onMessage, storage, viewer }) {
  const root = fs.realpathSync(directory)
  const designs = path.join(root, ".design")
  const clients = new Set()

  // style.css and friends have no frame of their own: a change to one reloads every mockup.
  function scan() {
    const files = []
    let shared = 0
    const walk = (dir, depth) => {
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) { if (depth < 2) walk(full, depth + 1); continue }
        if (!entry.isFile()) continue
        try {
          const stat = fs.statSync(full)
          if (entry.name.endsWith(".html"))
            files.push({ path: path.relative(designs, full).split(path.sep).join("/"), v: Math.round(stat.mtimeMs), ...describe(full, stat) })
          else shared = Math.max(shared, Math.round(stat.mtimeMs))
        } catch {}
      }
    }
    walk(designs, 0)
    files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))
    return JSON.stringify({ name: path.basename(root), shared, files })
  }

  function locate(url) {
    if (url.startsWith("/mock/")) return resolveInside(designs, url.slice(6))
    if (url.startsWith("/project/") && PROJECT_TYPES.has(path.extname(url).toLowerCase())) return resolveInside(root, url.slice(9))
    return null
  }

  const share = createShares({
    storage, directory: root, viewer, types: TYPES,
    mockups: () => JSON.parse(scan()),
    resolve: (url) => { try { return locate(decodeURIComponent(url)) } catch { return null } },
  })

  let last = ""
  let state
  const timer = setInterval(() => {
    if (!clients.size) return
    const next = scan()
    if (next === last) return
    last = next
    for (const res of clients) res.write(`data: ${last}\n\n`)
  }, 500)

  function send(res, type, body) {
    res.writeHead(200, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" })
    res.end(body)
  }
  function sendFile(res, file) {
    fs.readFile(file, (error, body) => {
      if (error) return void res.writeHead(404).end()
      send(res, TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream", body)
    })
  }

  // Only the canvas itself may write to the chat box or share, not other sites open in a browser.
  function receive(req, res, origin) {
    if (!["/message", "/share"].includes(req.url) || req.headers.origin !== origin) return void res.writeHead(403).end()
    let body = ""
    req.on("data", (chunk) => {
      body += chunk
      if (body.length > 20_000) req.destroy()
    })
    req.on("end", async () => {
      if (req.url === "/share") {
        let result
        try {
          const { action, mode, people } = JSON.parse(body)
          if (!["status", "publish", "stop"].includes(action)) return void res.writeHead(400).end()
          result = await share(action, { mode: mode === "people" ? "people" : "link", people: String(people ?? "") })
        } catch (error) {
          result = { error: error.message }
        }
        return send(res, TYPES[".json"], JSON.stringify(result))
      }
      try {
        const { type, file, selector, label, text } = JSON.parse(body)
        onMessage({ type: String(type), file: String(file ?? ""), selector: String(selector ?? ""), label: String(label ?? ""), text: String(text ?? "") })
        res.writeHead(204).end()
      } catch {
        res.writeHead(400).end()
      }
    })
  }

  const server = http.createServer((req, res) => {
    const { port } = server.address()
    // Refuse other host names, so a web page can't reach this server by DNS rebinding.
    if (req.headers.host !== `127.0.0.1:${port}`) return void res.writeHead(403).end()
    if (req.method === "POST") return receive(req, res, `http://127.0.0.1:${port}`)
    if (req.method !== "GET") return void res.writeHead(405).end()
    let url
    try { url = decodeURIComponent(new URL(req.url, "http://x").pathname) } catch { return void res.writeHead(400).end() }
    if (url === "/") return send(res, TYPES[".html"], PAGE)
    if (url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" })
      res.write(`data: ${scan()}\n\n`)
      if (state) res.write(`event: state\ndata: ${state}\n\n`)
      clients.add(res)
      return void req.on("close", () => clients.delete(res))
    }
    const file = locate(url)
    if (file) return sendFile(res, file)
    res.writeHead(404).end()
  })
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  return {
    port: server.address().port,
    /** Tells the open canvases whether the chat is working and which theme the app uses. */
    setState(next) {
      if (state === (state = JSON.stringify(next))) return
      for (const res of clients) res.write(`event: state\ndata: ${state}\n\n`)
    },
    close() {
      clearInterval(timer)
      for (const res of clients) res.end()
      server.close()
      server.closeAllConnections?.()
    },
  }
}
