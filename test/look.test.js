// node --test test/
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { startCanvas } from "../canvas.js"
import { findBrowser, look } from "../look.js"

const storage = { get: async () => undefined, set: async () => {}, delete: async () => {} }
async function open(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-test-"))
  fs.mkdirSync(path.join(dir, ".design"))
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body)
  const canvas = await startCanvas(dir, { onMessage() {}, storage, viewer: "https://example.com/" })
  t.after(() => { canvas.close(); fs.rmSync(dir, { recursive: true }) })
  return canvas
}
const page = (body, head = "") => `<!doctype html><html><head><title>T</title><meta name="artboard" content="800x600">${head}</head><body style="margin:0;font:16px sans-serif">${body}</body></html>`
const see = (canvas, file, more) => { const m = canvas.mockup(file); return look({ url: m.url, width: m.w, height: m.h, ...more }) }
const skip = !findBrowser() && "no browser installed"

test("the view-only address shows mockups and fonts and nothing else", async (t) => {
  const canvas = await open(t, { ".design/a.html": page("hi"), "secret.txt": "s", "pic.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>" })
  const { url } = canvas.mockup("a.html")
  const root = url.replace("mock/a.html", "")
  const get = async (p, o) => (await fetch(root + p, o)).status
  assert.equal(await get("mock/a.html"), 200)
  assert.equal(await get("fonts/inter.css"), 200)
  assert.equal(await get("fonts/inter-latin-wght-normal.woff2"), 200)
  assert.equal(await get("project/pic.svg"), 200)
  for (const p of ["", "events", "project/secret.txt", "project/.design/a.html", "fonts/..%2Findex.js", "mock/..%2F..%2Fsecret.txt", "share"]) assert.equal(await get(p), 404, p)
  assert.notEqual(await get("message", { method: "POST", body: "{}" }), 204)
  assert.ok(!canvas.url.startsWith(root))
  assert.throws(() => canvas.mockup("nope.html"), /Mockups: a\.html/)
})

test("project images and fonts load on the canvas and outside it", async (t) => {
  const canvas = await open(t, {
    "pic.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
    ".design/style.css": "@import '/fonts/inter.css'; body{background:url(/project/pic.svg)}",
    ".design/a.html": page(`<img src="/project/pic.svg"><script>const p = ["/project/pic.svg"]</script>`, '<link rel="stylesheet" href="style.css">'),
  })
  for (const root of [canvas.url, canvas.mockup("a.html").url.replace("mock/a.html", "")]) {
    for (const file of ["a.html", "style.css"]) {
      const text = await (await fetch(`${root}mock/${file}`)).text()
      const links = [...text.matchAll(/["'(](\/[^"')\s]*\/(?:project|fonts)\/[^"')\s]+)/g)].map((m) => m[1])
      assert.equal(links.length, 2, file)
      for (const link of links) assert.equal((await fetch(new URL(link, root))).status, 200, link)
    }
  }
})

test("a clean mockup has no findings, and its built-in font loads", { skip }, async (t) => {
  const canvas = await open(t, { ".design/ok.html": page(`<h1 style="font-family:'Fraunces'">Fine</h1><p>All good here</p>`, '<link rel="stylesheet" href="/fonts/fraunces.css">') })
  // The real address has the secret in front, so a root-relative link must still find the font.
  const shot = await see(canvas, "ok.html")
  assert.deepEqual(shot.problems, [])
  assert.equal(Buffer.from(shot.png, "base64").subarray(1, 4).toString(), "PNG")
})

test("typical mistakes are found", { skip }, async (t) => {
  const canvas = await open(t, {
    ".design/bad.html": page(`
      <img src="/project/missing.png">
      <div style="position:relative;height:60px"><span style="position:absolute;top:0;left:0">First caption</span><span style="position:absolute;top:2px;left:20px">Second caption</span></div>
      <div style="overflow:hidden;width:60px;white-space:nowrap">This line is cut off</div>
      <div style="overflow:hidden;width:60px;white-space:nowrap;text-overflow:ellipsis">Deliberate ellipsis</div>
      <p class="pale" style="color:#bbb">Hard to read</p><small style="font-size:8px">Tiny words</small>
      <div style="width:1200px;height:10px" class="wide"></div>
      <script>throw new Error("boom")</script>`),
  })
  const text = (await see(canvas, "bad.html")).problems.join("\n")
  for (const want of [/missing\.png/, /First caption.*Second caption/, /"This line is cut off"/, /Hard to read/, /Tiny words/, /400px wider.*wide/, /boom/]) assert.match(text, want)
  assert.doesNotMatch(text, /Deliberate/)
  assert.doesNotMatch(text, /[\da-f]{48}/)
})

test("mockups stay off the network and can't fool the checks", { skip }, async (t) => {
  const canvas = await open(t, {
    ".design/x.html": page(`<p style="color:#ccc">Pale text</p><script>
      Document.prototype.createTreeWalker = () => ({ nextNode: () => null }); window.getComputedStyle = () => ({})
      fetch("https://example.com/").then(() => document.title = "leaked")</script>`),
  })
  const text = (await see(canvas, "x.html")).problems.join("\n")
  assert.match(text, /Pale text/)
  assert.match(text, /Blocked/)
})

test("close-ups, unknown selectors and endless scripts", { skip }, async (t) => {
  const canvas = await open(t, { ".design/a.html": page(`<div id="box" style="width:200px;height:100px;background:teal"></div>`), ".design/loop.html": page("<script>for(;;);</script>") })
  const size = (png) => { const b = Buffer.from(png, "base64"); return [b.readUInt32BE(16), b.readUInt32BE(20)] }
  const [w] = size((await see(canvas, "a.html", { selector: "#box" })).png)
  assert.ok(w > 400, `${w}`)
  await assert.rejects(see(canvas, "a.html", { selector: "#no" }), /matches #no/)
  await assert.rejects(see(canvas, "loop.html", { timeout: 3000 }), /too long/)
})
