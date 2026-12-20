/**
 * Runs inside the mockup and returns likely mistakes as short sentences. It must not use anything from outside itself.
 * It only reports what can be measured; taste is left to whoever looks at the picture.
 */
export function audit() {
  const found = []
  const MAX = 6
  const list = (title, items) => {
    if (items.length) found.push(`${title}: ${items.slice(0, MAX).join("; ")}${items.length > MAX ? `; and ${items.length - MAX} more` : ""}`)
  }
  const name = (el) => {
    if (el.id) return `#${el.id}`
    const own = el.localName + [...el.classList].slice(0, 2).map((c) => `.${c}`).join("")
    const parent = el.parentElement
    return !el.classList.length && parent && parent !== document.body ? `${parent.id ? `#${parent.id}` : parent.localName + (parent.classList[0] ? `.${parent.classList[0]}` : "")} > ${own}` : own
  }
  const quote = (text) => `"${text.length > 32 ? `${text.slice(0, 31)}…` : text}"`
  const visible = (el) => {
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
    for (let e = el; e; e = e.parentElement) if (+getComputedStyle(e).opacity < 0.15) return false
    return !el.closest("[aria-hidden=true]") || el.closest("svg")
  }
  const W = document.documentElement.clientWidth

  list("Images that don't load", [...document.images].filter((i) => i.complete && !i.naturalWidth && i.getAttribute("src")).map((i) => `${name(i)} ${i.getAttribute("src").slice(0, 80)}`))
  if (document.documentElement.scrollWidth > W + 1) {
    const wide = [...document.body.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right + scrollX > W + 1 && visible(e))
    found.push(`The page is ${document.documentElement.scrollWidth - W}px wider than the screen because of ${[...new Set(wide.slice(0, 3).map(name))].join(", ") || "its content"}`)
  }

  // Every piece of visible text with the box it really takes up.
  const texts = []
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (walker.nextNode() && texts.length < 1500) {
    const node = walker.currentNode
    const text = node.data.replace(/\s+/g, " ").trim()
    const el = node.parentElement
    if (!text || !el || /^(script|style|noscript|title|desc|option|textarea)$/.test(el.localName) || !visible(el)) continue
    const range = document.createRange()
    range.selectNodeContents(node)
    const boxes = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1)
    if (boxes.length) texts.push({ el, text, boxes, style: getComputedStyle(el) })
  }

  // Cut off by a parent that hides what sticks out. Deliberate one-line "…" and scrolling areas are fine.
  const cut = []
  for (const t of texts) {
    if (t.style.textOverflow === "ellipsis") continue
    for (let p = t.el; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p)
      if (s.position === "fixed") break
      const hides = (v) => v === "hidden" || v === "clip"
      if (/auto|scroll/.test(s.overflowX + s.overflowY)) break
      if (!hides(s.overflowX) && !hides(s.overflowY)) continue
      const r = p.getBoundingClientRect()
      const out = t.boxes.map((b) => Math.max(hides(s.overflowX) ? Math.max(r.left - b.left, b.right - r.right) : 0, hides(s.overflowY) ? Math.max(r.top - b.top, b.bottom - r.bottom) - b.height * 0.2 : 0))
      const worst = Math.max(...out)
      if (worst > 3) { cut.push(`${quote(t.text)} in ${name(p)} by ${Math.round(worst)}px`); break }
    }
    if (t.boxes.some((b) => (b.right > W + 3 || b.left < -3) && b.right > 0 && b.left < W)) cut.push(`${quote(t.text)} at the edge of the screen`)
  }
  list("Text that is cut off", [...new Set(cut)])

  const overlaps = []
  for (let i = 0; i < texts.length && overlaps.length < 20; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i], b = texts[j]
      if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue
      // Line boxes are taller than letters, so only the middle of each line counts.
      const hit = a.boxes.some((p) => b.boxes.some((q) => {
        const x = Math.min(p.right, q.right) - Math.max(p.left, q.left)
        const y = Math.min(p.bottom - p.height * 0.22, q.bottom - q.height * 0.22) - Math.max(p.top + p.height * 0.22, q.top + q.height * 0.22)
        return x > 4 && y > 2
      }))
      if (hit) overlaps.push(`${quote(a.text)} and ${quote(b.text)}`)
    }
  }
  list("Text on top of other text", overlaps)

  // Contrast, only where the background is a plain color that can be known.
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = 1
  const ink = canvas.getContext("2d", { willReadFrequently: true })
  const rgba = (color) => {
    ink.clearRect(0, 0, 1, 1)
    ink.fillStyle = color
    ink.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ink.getImageData(0, 0, 1, 1).data
    return [r, g, b, a / 255]
  }
  const light = ([r, g, b]) => [r, g, b].map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
  const pale = new Map()
  for (const t of texts) {
    if (t.el.closest("svg")) continue
    const px = parseFloat(t.style.fontSize)
    let back
    for (let p = t.el; p; p = p.parentElement) {
      const s = getComputedStyle(p)
      // A picture, or something laid over or under the text, could be behind it.
      if (s.backgroundImage !== "none" || s.mixBlendMode !== "normal" || (p !== document.documentElement && /absolute|fixed/.test(s.position))) break
      const c = rgba(s.backgroundColor)
      if (c[3] > 0.98) { back = c; break }
      if (c[3] > 0.02) break
      if (p === document.documentElement) back = [255, 255, 255, 1]
    }
    const front = rgba(t.style.color)
    if (!back || front[3] < 0.1) continue
    const mixed = front.slice(0, 3).map((v, i) => v * front[3] + back[i] * (1 - front[3]))
    const [hi, lo] = [light(mixed), light(back)].sort((a, b) => b - a)
    const ratio = (hi + 0.05) / (lo + 0.05)
    const need = px >= 24 || (px >= 18.66 && +t.style.fontWeight >= 700) ? 3 : 4.5
    if (ratio < need - 0.05) pale.set(name(t.el), `${quote(t.text)} (${name(t.el)}) ${ratio.toFixed(1)}:1, needs ${need}:1`)
  }
  list("Text that is hard to read", [...pale.values()])

  const tiny = new Map()
  for (const t of texts) {
    // Text in a drawing is scaled with it, so its drawn height counts, not its font size.
    const px = t.el.closest("svg") ? Math.max(...t.boxes.map((b) => b.height)) / 1.2 : parseFloat(t.style.fontSize)
    if (px < 10.5) tiny.set(name(t.el), `${quote(t.text)} (${name(t.el)}) ${px.toFixed(0)}px`)
  }
  list("Very small text", [...tiny.values()])

  const failed = [...document.fonts].filter((f) => f.status === "error").map((f) => f.family)
  list("Fonts that don't load", [...new Set(failed)])
  return found
}
