import { spawn } from "node:child_process"
import { createHash, webcrypto } from "node:crypto"
import { gzipSync } from "node:zlib"
import fs from "node:fs"
import path from "node:path"

const FILE = "design.txt"
const MAX_BYTES = 8_000_000
const base64url = (bytes) => Buffer.from(bytes).toString("base64url")

/**
 * Shares a workspace's mockups as a link. The design is encrypted here and stored in a secret gist on the user's own
 * GitHub account; the key is only in the link, after the #, which browsers don't send to any server.
 *
 * There are two modes. "link": anyone with that link can view. "people": the link is kept in the README of a private
 * repository that only the chosen GitHub accounts are invited to, so GitHub checks who may see it.
 */
export function createShares({ storage, directory, viewer, mockups, resolve, types }) {
  const key = `share/${createHash("sha256").update(directory).digest("hex")}`
  let queue = Promise.resolve()

  // Each page has to stand alone in the viewer, so its styles, scripts, images and fonts go into it.
  function inline(text, from, depth = 0) {
    const find = (ref) => {
      if (!ref || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(ref) || /[${}<>]/.test(ref)) return null
      const url = new URL(ref, `http://x${from}`).pathname
      const file = resolve(url)
      return file ? { url, file, ext: path.extname(file).toLowerCase() } : null
    }
    const data = (ref) => {
      const hit = find(ref)
      if (!hit || [".html", ".css", ".js"].includes(hit.ext) || !types[hit.ext]) return null
      return `data:${types[hit.ext]};base64,${fs.readFileSync(hit.file).toString("base64")}`
    }
    const read = (hit) => (depth < 5 ? inline(fs.readFileSync(hit.file, "utf8"), hit.url, depth + 1) : "")
    return text
      .replace(/<link\b[^>]*>/gi, (tag) => {
        const hit = /\brel=["']?stylesheet/i.test(tag) && find(/\bhref=["']?([^"'\s>]+)/i.exec(tag)?.[1])
        return hit ? `<style>${read(hit).replaceAll("</style", "<\\/style")}</style>` : tag
      })
      .replace(/<script\b([^>]*?)\ssrc=["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (tag, before, ref, after) => {
        const hit = find(ref)
        return hit ? `<script${before}${after}>${fs.readFileSync(hit.file, "utf8").replaceAll("</script", "<\\/script")}</script>` : tag
      })
      .replace(/@import\s+(?:url\()?["']?([^"')\s;]+)["']?\)?\s*;/gi, (rule, ref) => {
        const hit = find(ref)
        return hit ? read(hit) : rule
      })
      .replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (all, _quote, ref) => {
        const uri = data(ref)
        return uri ? `url("${uri}")` : all
      })
      .replace(/\b(src|poster)=(["'])([^"']+)\2/gi, (all, name, quote, ref) => {
        const uri = data(ref)
        return uri ? `${name}=${quote}${uri}${quote}` : all
      })
  }

  function bundle() {
    const { name, files } = mockups()
    if (!files.length) throw new Error("There is nothing to share yet.")
    const pages = files.map(({ path: file, title, w, h, grow }) => {
      const url = `/mock/${file}`
      return { path: file, title, w, h, grow, html: inline(fs.readFileSync(resolve(url), "utf8"), url) }
    })
    const json = JSON.stringify({ v: 1, name, pages })
    return { name, json, hash: createHash("sha256").update(json).digest("hex") }
  }

  async function encrypt(json, rawKey) {
    const iv = webcrypto.getRandomValues(new Uint8Array(12))
    const secret = await webcrypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"])
    const body = Buffer.from(await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, secret, gzipSync(json, { level: 9 })))
    if (body.length > MAX_BYTES) throw new Error("This design is too large to share. Use smaller images and try again.")
    return Buffer.concat([iv, body]).toString("base64")
  }

  const link = (saved) => `${viewer}#${saved.owner}/${saved.id}/${saved.key}`
  const ignoreMissing = (error) => {
    if (error.status !== 404) throw error
  }

  async function status() {
    const saved = await storage.get(key)
    if (!saved) return { shared: false }
    let changed = false
    try { changed = bundle().hash !== saved.hash } catch {}
    const url = saved.mode === "people" ? `https://github.com/${saved.owner}/${saved.repo}` : link(saved)
    return { shared: true, mode: saved.mode, people: saved.people, url, changed }
  }

  async function checkPeople(input, owner) {
    const names = [...new Map(input.split(/[\s,;]+/).map((n) => n.replace(/^@/, "")).filter(Boolean).map((n) => [n.toLowerCase(), n])).values()]
    const people = []
    for (const name of names) {
      if (name.toLowerCase() === owner.toLowerCase()) continue
      const user = /^[a-z\d][a-z\d-]{0,38}$/i.test(name) && (await gh("GET", `/users/${name}`).catch(ignoreMissing))
      if (!user || user.type !== "User") throw new Error(`There is no GitHub account called “${name.slice(0, 60)}”.`)
      people.push(user.login)
    }
    if (!people.length) throw new Error("Add at least one GitHub username other than your own.")
    return people
  }

  // Also withdraws invitations that haven't been accepted yet.
  async function removePeople(repo, people) {
    if (!people.length) return
    const invitations = (await gh("GET", `${repo}/invitations?per_page=100`).catch(ignoreMissing)) ?? []
    for (const name of people) {
      const invitation = invitations.find((i) => i.invitee?.login === name)
      await gh("DELETE", invitation ? `${repo}/invitations/${invitation.id}` : `${repo}/collaborators/${name}`).catch(ignoreMissing)
    }
  }

  // The private repository outlives "Stop sharing", because deleting one needs extra GitHub permissions. It is reused.
  async function findRepo(owner) {
    // The name is saved first, so a request that times out after GitHub has created the repository doesn't make a second one.
    let name = await storage.get(`${key}/repo`)
    if (!name) {
      name = `shared-design-${Buffer.from(webcrypto.getRandomValues(new Uint8Array(5))).toString("hex")}`
      await storage.set(`${key}/repo`, name)
    }
    const repo =
      (await gh("GET", `/repos/${owner}/${name}`).catch(ignoreMissing)) ??
      (await gh("POST", "/user/repos", { name, description: "A design shared with opencode-design", private: true, has_issues: false, has_projects: false, has_wiki: false }))
    if (!repo.private) throw new Error(`The repository ${name} on GitHub is public. Make it private or delete it, then try again.`)
    return name
  }

  async function writeReadme(repo, text) {
    const file = await gh("GET", `${repo}/contents/README.md`).catch(ignoreMissing)
    await gh("PUT", `${repo}/contents/README.md`, { message: "Update the shared design", content: Buffer.from(text).toString("base64"), sha: file?.sha })
  }

  async function publish({ mode, people: input }) {
    const { json, hash, name } = bundle()
    const saved = await storage.get(key)
    const owner = (await gh("GET", "/user")).login
    const people = mode === "people" ? await checkPeople(input, owner) : []
    const before = saved?.people ?? []
    const removed = before.filter((p) => !people.includes(p))

    // Whoever loses access may have kept the old link, so the design moves to a new one with a new key.
    const reuse = saved && saved.owner === owner && saved.mode === mode && !removed.length
    const rawKey = reuse ? Buffer.from(saved.key, "base64url") : webcrypto.getRandomValues(new Uint8Array(32))
    const files = { [FILE]: { content: await encrypt(json, rawKey) } }
    // Deleted on GitHub: share it again under a new link.
    let gist = reuse ? await gh("PATCH", `/gists/${saved.id}`, { files }).catch(ignoreMissing) : undefined
    const fresh = !gist
    gist ??= await gh("POST", "/gists", { description: "Design shared with opencode-design (encrypted)", public: false, files })

    const next = { mode, id: gist.id, owner, key: base64url(rawKey), hash, people }
    try {
      if (saved?.repo) await removePeople(`/repos/${owner}/${saved.repo}`, removed)
      if (mode === "people") {
        next.repo = await findRepo(owner)
        const repo = `/repos/${owner}/${next.repo}`
        if (fresh || saved?.repo !== next.repo) await writeReadme(repo, `# ${name}\n\n**[Open the design](${link(next)})**\n\nOnly people invited to this private repository can see this link. Please don't pass it on.\n`)
        for (const person of people) if (!before.includes(person) || saved.repo !== next.repo) await gh("PUT", `${repo}/collaborators/${person}`)
      }
    } catch (error) {
      if (fresh) await gh("DELETE", `/gists/${gist.id}`).catch(() => {})
      throw error
    }
    await storage.set(key, next)
    if (saved && fresh) await gh("DELETE", `/gists/${saved.id}`).catch(ignoreMissing)
    return status()
  }

  async function stop() {
    const saved = await storage.get(key)
    if (saved) {
      await gh("DELETE", `/gists/${saved.id}`).catch(ignoreMissing)
      if (saved.repo) {
        const repo = `/repos/${saved.owner}/${saved.repo}`
        await removePeople(repo, saved.people)
        await writeReadme(repo, "This design is no longer shared. You can delete this repository.\n").catch(ignoreMissing)
      }
      await storage.remove(key)
    }
    return { shared: false }
  }

  const actions = { status, publish, stop }
  return (action, options) => {
    const run = queue.then(() => actions[action](options))
    queue = run.catch(() => {})
    return run
  }
}

/** Calls the GitHub API as the user signed in to the `gh` command. Repeats a call GitHub dropped, if that is harmless. */
async function gh(method, endpoint, body) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request(method, endpoint, body)
    } catch (error) {
      if (!(error.status >= 500) || method === "POST" || attempt === 3) throw error
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
    }
  }
}

function request(method, endpoint, body) {
  return new Promise((resolve, reject) => {
    const child = spawn("gh", ["api", "--hostname", "github.com", "--method", method, endpoint, ...(body ? ["--input", "-"] : [])], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: 45_000,
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    child.stderr.on("data", (chunk) => (err += chunk))
    child.stdin.on("error", () => {})
    child.on("error", (error) =>
      reject(
        error.code === "ENOENT"
          ? new Error("Sharing uses GitHub's free command-line tool. Install it from cli.github.com, run “gh auth login”, then restart OpenCode.")
          : error,
      ),
    )
    child.on("close", (code, signal) => {
      if (signal) return reject(new Error("GitHub's gh command didn't answer. Your keyring may be locked: run “gh auth status” in a terminal, then try again."))
      if (code === 0) return resolve(out ? JSON.parse(out) : undefined)
      const status = Number(/HTTP (\d{3})/.exec(err)?.[1])
      const text =
        code === 4 || status === 401
          ? "Sign in to GitHub first: run “gh auth login” in a terminal, then try again."
          : status === 403 || (status === 404 && method === "POST")
            ? "GitHub didn't allow this. Run “gh auth refresh -s gist” in a terminal, then try again."
            : status >= 500
              ? "GitHub isn't answering properly right now. Try again in a minute."
              : err.trim().slice(0, 300) || "GitHub couldn't be reached."
      reject(Object.assign(new Error(text), { status }))
    })
    child.stdin.end(body ? JSON.stringify(body) : undefined)
  })
}
