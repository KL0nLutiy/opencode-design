import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { checkPeople, gh, ignoreMissing, removePeople } from "./github.js"

const REPO = /^(?:https:\/\/github\.com\/)?([a-z\d][a-z\d-]{0,38})\/(shared-design-edit-[a-f\d]{10})\/?$/i
const IMAGES = new Set([".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".ico", ".woff", ".woff2", ".ttf", ".otf"])
const DESIGN = new Set([".html", ".css", ".js", ".json", ...IMAGES])
const MAX_FILES = 300
const MAX_BYTES = 5_000_000

// The name Git itself gives to a file's content, so local files can be compared with the repository without downloading it.
const blobId = (data) => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex")

// Files from other people are untrusted: only plain names, known types and shallow folders, and nothing hidden.
function safe(name) {
  const [area, ...parts] = name.split("/")
  const types = area === "design" ? DESIGN : area === "project" ? IMAGES : null
  return (
    !!types && parts.length > 0 && parts.length <= (area === "design" ? 3 : 10) && name.length <= 250 &&
    parts.every((part) => /^[\p{L}\p{N}_][\p{L}\p{N}_ .()@+-]*$/u.test(part) && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)) &&
    types.has(path.extname(name).toLowerCase())
  )
}

async function each(items, run) {
  const queue = [...items]
  await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await run(queue.shift()) }))
}

/**
 * Lets chosen GitHub accounts change a design together. The mockups live in a private repository; everyone works on
 * their own copy in .design and exchanges changes with "get" and "send". Files are compared with the last exchange, so
 * a file that both sides changed is kept in both versions.
 */
export function createEditing({ storage, directory, designs, trusted, resolveProject }) {
  const key = `edit/${createHash("sha256").update(directory).digest("hex")}`
  let queue = Promise.resolve()

  function target(name) {
    const [area, ...parts] = name.split("/")
    return path.join(designs, ...(area === "project" ? [".project"] : []), ...parts)
  }
  // Never writes or deletes through a link that leads out of the design folder.
  function checkTarget(file) {
    if (fs.existsSync(designs) && !trusted()) throw new Error("The .design folder is a link to another folder, so nothing was changed.")
    for (let at = file; at !== designs; at = path.dirname(at)) {
      const stat = fs.lstatSync(at, { throwIfNoEntry: false })
      if (stat?.isSymbolicLink() || (at === file && stat && !stat.isFile())) throw new Error(`${path.relative(directory, at)} is a link or a folder, so nothing was changed.`)
    }
  }
  function write(name, data) {
    const file = target(name)
    checkTarget(file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temporary = path.join(path.dirname(file), `.${randomBytes(6).toString("hex")}.tmp`)
    fs.writeFileSync(temporary, data, { flag: "wx" })
    fs.renameSync(temporary, file)
  }
  function remove(name) {
    const file = target(name)
    checkTarget(file)
    fs.rmSync(file, { force: true })
  }

  // name -> { id, data } of everything this side shares.
  function local(saved) {
    const files = new Map()
    const add = (name, file) => {
      const data = fs.readFileSync(file)
      if (data.length > MAX_BYTES) throw new Error(`${name.slice(name.indexOf("/") + 1)} is larger than 5 MB, which is too large to share.`)
      files.set(name, { id: blobId(data), data })
      if (files.size > MAX_FILES) throw new Error(`This design has more than ${MAX_FILES} files, which is too many to share.`)
    }
    const walk = (folder, prefix) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const name = `${prefix}/${entry.name}`
        if (entry.name.startsWith(".")) continue
        if (entry.isDirectory()) { if (name.split("/").length < 4) walk(path.join(folder, entry.name), name) }
        else if (entry.isFile() && safe(name)) add(name, path.join(folder, entry.name))
      }
    }
    if (trusted()) walk(designs, "design")
    if (saved.role === "editor") {
      for (const [name, id] of Object.entries(saved.files)) if (name.startsWith("project/")) files.set(name, { id })
    } else {
      // The owner's mockups may show images of the project, which the others don't have.
      for (const [name, { data }] of [...files]) {
        if (!/\.(?:html|css|js)$/.test(name)) continue
        for (const [, ref] of data.toString("utf8").matchAll(/\/project\/([^"'`)\s?#<>]+)/g)) {
          let plain
          try { plain = decodeURIComponent(ref) } catch { continue }
          const file = safe(`project/${plain}`) && !files.has(`project/${plain}`) && resolveProject(plain)
          if (file) add(`project/${plain}`, file)
        }
      }
    }
    return files
  }

  async function remote(saved) {
    const repo = `/repos/${saved.repo}`
    const info = await gh("GET", repo).catch(ignoreMissing)
    if (!info) throw new Error(saved.role === "editor" ? "You can't open this design any more. Ask its owner." : "The private repository for this design is gone. Stop editing together and start again.")
    if (!info.private) throw new Error("The repository for this design has become public, so nothing was exchanged. Make it private on GitHub first.")
    const head = (await gh("GET", `${repo}/git/ref/heads/${info.default_branch}`)).object.sha
    const commit = await gh("GET", `${repo}/git/commits/${head}`)
    const tree = await gh("GET", `${repo}/git/trees/${commit.tree.sha}?recursive=1`)
    const files = new Map()
    for (const item of tree.tree) {
      // 100644 is a plain file. Links, programs and nested repositories are never taken over.
      if (item.type === "blob" && item.mode === "100644" && item.size <= MAX_BYTES && safe(item.path) && files.size < MAX_FILES) files.set(item.path, item.sha)
    }
    return { repo, head, tree: commit.tree.sha, branch: info.default_branch, files }
  }

  const differences = (files, base) =>
    [...new Set([...files.keys(), ...Object.keys(base)])].filter((name) => files.get(name)?.id !== base[name])

  async function status() {
    const saved = await storage.get(key)
    if (!saved) return { role: "none" }
    const there = await remote(saved)
    const mine = differences(local(saved), saved.files).length
    return { role: saved.role, people: saved.people, url: `https://github.com/${saved.repo}`, waiting: there.head !== saved.head, mine }
  }

  async function get(saved) {
    saved ??= await storage.get(key)
    if (!saved) throw new Error("This design isn't shared for editing.")
    const there = await remote(saved)
    if (there.head === saved.head) return { ...(await status()), note: "You already have the latest version." }
    const here = local(saved)
    const changed = [...new Set([...there.files.keys(), ...Object.keys(saved.files)])].filter((name) => {
      if (saved.role === "owner" && name.startsWith("project/")) return false // The owner has the originals.
      return there.files.get(name) !== saved.files[name] && there.files.get(name) !== here.get(name)?.id
    })
    const incoming = new Map()
    await each(changed.filter((name) => there.files.has(name)), async (name) => {
      const blob = await gh("GET", `${there.repo}/git/blobs/${there.files.get(name)}`)
      const data = Buffer.from(blob.content, "base64")
      if (blobId(data) !== there.files.get(name)) throw new Error("A file arrived damaged. Try again.")
      incoming.set(name, data)
    })
    const author = (await gh("GET", `${there.repo}/commits/${there.head}`)).author?.login ?? "other"
    const both = []
    for (const name of changed) {
      const untouched = here.get(name)?.id === saved.files[name]
      const data = incoming.get(name)
      if (untouched || !here.has(name)) data ? write(name, data) : remove(name)
      else if (data) {
        const ext = path.extname(name), stem = `${name.slice(0, -ext.length)}-from-${author.toLowerCase().replace(/[^a-z\d-]/g, "")}`
        let copy = stem + ext
        for (let n = 2; here.has(copy) || there.files.has(copy); n++) copy = `${stem}-${n}${ext}`
        write(copy, data)
        both.push(path.basename(copy))
      }
    }
    await storage.set(key, { ...saved, head: there.head, files: Object.fromEntries(there.files) })
    const note = both.length
      ? `You both changed the same file. Yours is unchanged; theirs is next to it as ${both.join(", ")}. Keep what you want, delete the rest, then send.`
      : "You have the latest version."
    return { ...(await status()), note }
  }

  async function send(saved) {
    saved ??= await storage.get(key)
    if (!saved) throw new Error("This design isn't shared for editing.")
    const there = await remote(saved)
    if (there.head !== saved.head) throw new Error("Someone else has sent changes. Get the latest version first, then send yours.")
    const here = local(saved)
    const changed = differences(here, saved.files)
    if (!changed.length) return { ...(await status()), note: "There is nothing new to send." }
    const entries = []
    await each(changed, async (name) => {
      const file = here.get(name)
      if (!file && !there.files.has(name)) return
      if (file) await gh("POST", `${there.repo}/git/blobs`, { content: file.data.toString("base64"), encoding: "base64" })
      entries.push({ path: name, mode: "100644", type: "blob", sha: file?.id ?? null })
    })
    const tree = await gh("POST", `${there.repo}/git/trees`, { base_tree: there.tree, tree: entries })
    const commit = await gh("POST", `${there.repo}/git/commits`, { message: "Change the design", tree: tree.sha, parents: [there.head] })
    await gh("PATCH", `${there.repo}/git/refs/heads/${there.branch}`, { sha: commit.sha, force: false }).catch((error) => {
      if (error.status === 422) throw new Error("Someone else sent changes at the same moment. Get the latest version first, then send yours.")
      throw error
    })
    await storage.set(key, { ...saved, head: commit.sha, files: Object.fromEntries([...here].map(([name, { id }]) => [name, id])) })
    return { ...(await status()), note: "Your changes are sent. The others see them when they get the latest version." }
  }

  async function invite({ people: input }) {
    const owner = (await gh("GET", "/user")).login
    let saved = await storage.get(key)
    if (saved?.role === "editor") throw new Error("Only the owner of this design can invite people.")
    if (!saved && !local({ role: "owner" }).size) throw new Error("There is nothing to share yet.")
    const people = await checkPeople(input, owner)
    if (!saved) {
      // Saved first, so a request that times out after GitHub has created the repository doesn't make a second one.
      let name = await storage.get(`${key}/repo`)
      if (!name) await storage.set(`${key}/repo`, (name = `shared-design-edit-${randomBytes(5).toString("hex")}`))
      const repo =
        (await gh("GET", `/repos/${owner}/${name}`).catch(ignoreMissing)) ??
        (await gh("POST", "/user/repos", { name, description: "A design edited together with opencode-design", private: true, auto_init: true, has_issues: false, has_projects: false, has_wiki: false }))
      if (!repo.private) throw new Error(`The repository ${name} on GitHub is public. Make it private or delete it, then try again.`)
      const full = { role: "owner", repo: `${owner}/${name}`, people: [] }
      const there = await remote(full)
      saved = { ...full, head: there.head, files: Object.fromEntries(there.files) }
      await storage.set(key, saved)
      await send(saved)
      saved = await storage.get(key)
    }
    await removePeople(`/repos/${saved.repo}`, saved.people.filter((p) => !people.includes(p)))
    for (const person of people) if (!saved.people.includes(person)) await gh("PUT", `/repos/${saved.repo}/collaborators/${person}`)
    await storage.set(key, { ...saved, people })
    return { ...(await status()), note: "GitHub has emailed the invitations. Send them the link too: they paste it here, in their own OpenCode." }
  }

  async function open({ url }) {
    const [, owner, name] = REPO.exec(String(url).trim()) ?? []
    if (!name) throw new Error("That isn't a link to a design for editing. It looks like github.com/someone/shared-design-edit-…")
    if (await storage.get(key)) throw new Error("This project already has a shared design.")
    if (fs.existsSync(designs) && (!trusted() || local({ role: "owner" }).size)) throw new Error("This project already has mockups. Open the shared design in another folder.")
    const repo = `${owner}/${name}`
    let info = await gh("GET", `/repos/${repo}`).catch(ignoreMissing)
    if (!info) {
      const invitations = await gh("GET", "/user/repository_invitations?per_page=100")
      const invitation = invitations.find((i) => i.repository?.full_name?.toLowerCase() === repo.toLowerCase())
      if (!invitation) throw new Error("You haven't been invited to this design with the GitHub account you use here. Ask its owner.")
      await gh("PATCH", `/user/repository_invitations/${invitation.id}`)
      info = await gh("GET", `/repos/${repo}`)
    }
    const saved = { role: "editor", repo: info.full_name, people: [], head: "", files: {} }
    const result = await get(saved)
    return { ...result, note: `You can now edit ${info.owner.login}'s design. Change it in the chat, then send your changes.` }
  }

  async function stop() {
    const saved = await storage.get(key)
    if (saved?.role === "owner") await removePeople(`/repos/${saved.repo}`, saved.people)
    await storage.remove(key)
    return { role: "none", note: saved?.role === "owner" ? "Nobody else can edit now. People keep the copies they already have." : "You are disconnected. The mockups stay in this project." }
  }

  const actions = { status, get: () => get(), send: () => send(), invite, open, stop }
  return (action, options) => {
    const run = queue.then(() => actions[action](options))
    queue = run.catch(() => {})
    return run
  }
}
