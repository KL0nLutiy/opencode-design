import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { createEditing } from "./edit.js"
import { createShares } from "./share.js"

// Read once: a plugin update can remove this version's files while it is still running.
const PAGE = fs.readFileSync(path.join(import.meta.dirname, "canvas.html"))
const MOCKUP = fs.readFileSync(path.join(import.meta.dirname, "mockup.js"), "utf8")

const FONTS = path.join(import.meta.dirname, "fonts")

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
  // The address contains a secret, so other programs and users on this computer can't use the canvas.
  const base = `/${randomBytes(24).toString("hex")}`
  // A second address that can only show mockups. It's the one a browser outside the canvas gets.
  const viewOnly = `/${randomBytes(24).toString("hex")}`
  // What mockups keep in localStorage and sessionStorage, until the canvas closes.
  const stores = {}

  // A project can come from anyone: if .design is a link to some other folder, nothing in there is shown.
  const trusted = () => {
    try { return fs.realpathSync(designs) === designs } catch { return false }
  }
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
    if (trusted()) walk(designs, 0)
    files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))
    return JSON.stringify({ name: path.basename(root), shared, files })
  }

  const project = (file) => (PROJECT_TYPES.has(path.extname(file).toLowerCase()) ? resolveInside(root, file) : null)
  // .design/.project holds images that came with a design shared by someone else, whose project isn't here.
  function locate(url) {
    if (url.startsWith("/fonts/")) return resolveInside(FONTS, url.slice(7))
    if (url.startsWith("/mock/")) return trusted() ? resolveInside(designs, url.slice(6)) : null
    if (url.startsWith("/project/")) return project(url.slice(9)) ?? (trusted() && PROJECT_TYPES.has(path.extname(url).toLowerCase()) ? resolveInside(designs, `.project/${url.slice(9)}`) : null)
    return null
  }

  const share = createShares({
    storage, directory: root, viewer, types: TYPES,
    mockups: () => JSON.parse(scan()),
    resolve: (url) => { try { return locate(decodeURIComponent(url)) } catch { return null } },
  })

  const edit = createEditing({ storage, directory: root, designs, trusted, resolveProject: project })
  const ACTIONS = {
    "/share": { run: share, names: ["status", "publish", "stop"] },
    "/edit": { run: edit, names: ["status", "invite", "open", "get", "send", "stop"] },
  }

  let last = ""
  let state
  const timer = setInterval(() => {
    if (!clients.size) return
    const next = scan()
    if (next === last) return
    last = next
    for (const res of clients) res.write(`data: ${last}\n\n`)
  }, 500)

  function send(res, type, body, policy = "sandbox; default-src 'none'", headers = {}) {
    res.writeHead(200, {
      "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      "content-security-policy": policy, ...headers,
    })
    res.end(body)
  }

  // Mockups are web pages that may come from a model or another person. The sandbox takes away their origin, so they
  // can't reach the canvas or read files, and the rest of the policy keeps them off the internet.
  const mockupPolicy = (origin) =>
    `sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${origin}; ` +
    `style-src 'unsafe-inline' ${origin} https://fonts.googleapis.com; font-src data: ${origin} https://fonts.gstatic.com; ` +
    `img-src data: blob: ${origin}; media-src data: blob: ${origin}; form-action 'none'; base-uri 'none'; frame-ancestors ${origin}`
  // The page itself may only frame its own mockups, which also stops a mockup from leading its frame to another site.
  const pagePolicy =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self'; " +
    "form-action 'none'; base-uri 'none'; frame-ancestors 'none'"

  // Mockups write /project/… and /fonts/…, but everything here sits behind a secret in the address.
  const addPrefix = (text, prefix) => text.replace(/(["'`(=,\s])\/(project|fonts)\//g, `$1${prefix}/$2/`)

  function sendFile(res, file, origin, prefix) {
    fs.readFile(file, (error, body) => {
      if (error) return void res.writeHead(404).end()
      const ext = path.extname(file).toLowerCase()
      const type = TYPES[ext] ?? "application/octet-stream"
      if (ext !== ".html") {
        // A page without an origin may only use a font if the server allows it.
        const font = /^font\//.test(type) ? { "access-control-allow-origin": "*" } : {}
        return send(res, type, ext === ".css" || ext === ".js" ? addPrefix(body.toString("utf8"), prefix) : body, undefined, font)
      }
      const html = addPrefix(body.toString("utf8"), prefix)
      const head = /<head\b[^>]*>/i.exec(html) ?? /<html\b[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html)
      const at = head ? head.index + head[0].length : 0
      const saved = JSON.stringify(stores).replaceAll("<", "\\u003c")
      const script = `<script>${MOCKUP.replace("(SAVED)", () => `(${saved})`)}</script>`
      send(res, type, html.slice(0, at) + script + html.slice(at), mockupPolicy(origin))
    })
  }

  // Only the canvas itself may write to the chat box or share: not its mockups, nor other sites open in a browser.
  function receive(req, res, url, origin) {
    if (!["/message", "/share", "/edit", "/store"].includes(url) || req.headers.origin !== origin) return void res.writeHead(403).end()
    let body = ""
    req.on("data", (chunk) => {
      body += chunk
      if (body.length > 200_000) req.destroy()
    })
    req.on("end", async () => {
      if (ACTIONS[url]) {
        let result
        try {
          const { action, mode, people, link } = JSON.parse(body)
          const { run, names } = ACTIONS[url]
          if (!names.includes(action)) return void res.writeHead(400).end()
          result = await run(action, { mode: mode === "people" ? "people" : "link", people: String(people ?? ""), url: String(link ?? "") })
        } catch (error) {
          result = { error: error.message }
        }
        return send(res, TYPES[".json"], JSON.stringify(result))
      }
      try {
        if (url === "/store") {
          const { name, data } = JSON.parse(body)
          if (name === "localStorage" || name === "sessionStorage") stores[name] = data
          return void res.writeHead(204).end()
        }
        const { type, file, selector, label, text } = JSON.parse(body)
        // Selector and label come from the mockup. One short line each, so they can't pass for part of the request.
        const line = (value, max) => String(value ?? "").replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, max)
        const isLink = (value) => [viewer, "https://github.com/"].some((start) => String(value).startsWith(start))
        if ((type === "copy" || type === "browse") && !isLink(text)) return void res.writeHead(400).end()
        onMessage({ type: String(type), file: line(file, 200), selector: line(selector, 300), label: line(label, 60), text: String(text ?? "").slice(0, 5000) })
        res.writeHead(204).end()
      } catch {
        res.writeHead(400).end()
      }
    })
  }

  const server = http.createServer((req, res) => {
    const { port } = server.address()
    const origin = `http://127.0.0.1:${port}`
    // Refuse other host names, so a web page can't reach this server by DNS rebinding.
    if (req.headers.host !== `127.0.0.1:${port}`) return void res.writeHead(403).end()
    let url
    try { url = decodeURIComponent(new URL(req.url, origin).pathname) } catch { return void res.writeHead(400).end() }
    if (url.startsWith(`${viewOnly}/`) && req.method === "GET") {
      const file = locate(url.slice(viewOnly.length))
      return file ? sendFile(res, file, origin, viewOnly) : void res.writeHead(404).end()
    }
    if (!url.startsWith(`${base}/`)) return void res.writeHead(404).end()
    url = url.slice(base.length)
    if (req.method === "POST") return receive(req, res, url, origin)
    if (req.method !== "GET") return void res.writeHead(405).end()
    if (url === "/") return send(res, TYPES[".html"], PAGE, pagePolicy)
    if (url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" })
      res.write(`data: ${scan()}\n\n`)
      if (state) res.write(`event: state\ndata: ${state}\n\n`)
      clients.add(res)
      return void req.on("close", () => clients.delete(res))
    }
    const file = locate(url)
    if (file) return sendFile(res, file, origin, base)
    res.writeHead(404).end()
  })
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}${base}/`,
    /** One mockup's address and frame, for looking at it outside the canvas. */
    mockup(file) {
      const found = JSON.parse(scan()).files
      const hit = found.find((f) => f.path === file)
      if (!hit) throw new Error(`There is no .design/${file}. ${found.length ? `Mockups: ${found.map((f) => f.path).join(", ")}` : "There are no mockups yet."}`)
      return { ...hit, url: `http://127.0.0.1:${server.address().port}${viewOnly}/mock/${file.split("/").map(encodeURIComponent).join("/")}` }
    },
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
