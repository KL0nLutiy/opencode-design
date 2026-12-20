// Runs first inside every mockup on the canvas. A mockup has no origin of its own, so it can't reach the canvas, other
// files or the internet. This gives back what harmless mockups need, and answers the canvas about its elements.
;((saved) => {
  document.currentScript.remove()
  const canvas = window.parent
  const tell = (message) => canvas.postMessage({ mockup: message }, "*")

  for (const name of ["localStorage", "sessionStorage"]) {
    const data = saved[name] ?? {}
    const changed = () => tell({ store: name, data })
    const api = {
      getItem: (k) => (Object.hasOwn(data, k) ? data[k] : null),
      setItem: (k, v) => { data[k] = String(v); changed() },
      removeItem: (k) => { delete data[k]; changed() },
      clear: () => { for (const k in data) delete data[k]; changed() },
      key: (i) => Object.keys(data)[i] ?? null,
    }
    const storage = new Proxy(api, {
      get: (t, k) => (k === "length" ? Object.keys(data).length : Object.hasOwn(t, k) ? t[k] : data[k]),
      set: (_t, k, v) => (api.setItem(k, v), true),
      deleteProperty: (_t, k) => (api.removeItem(k), true),
    })
    Object.defineProperty(window, name, { value: storage })
  }

  function selector(el) {
    const parts = []
    for (let e = el; e && e.localName !== "html" && parts.length < 5; e = e.parentElement) {
      if (e.id) { parts.unshift("#" + CSS.escape(e.id)); break }
      const same = e.parentElement ? [...e.parentElement.children].filter((s) => s.localName === e.localName) : []
      const cls = [...e.classList].slice(0, 2).map((c) => "." + CSS.escape(c)).join("")
      parts.unshift(e.localName + cls + (same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ""))
    }
    return parts.join(" > ")
  }

  addEventListener("message", (e) => {
    const ask = e.source === canvas && e.data?.canvas
    if (!ask) return
    if (ask.scrollTo !== undefined) scrollTo(0, ask.scrollTo)
    if (ask.scrollBy) scrollBy(ask.scrollBy.x, ask.scrollBy.y)
    if (!ask.pick) return
    const el = document.elementFromPoint(ask.pick.x, ask.pick.y)
    const r = el?.getBoundingClientRect()
    tell({
      picked: ask.pick.id,
      ...(el && {
        rect: { x: r.left, y: r.top, w: r.width, h: r.height },
        selector: selector(el),
        label: (el.innerText || el.alt || el.ariaLabel || "").trim().slice(0, 200),
        tag: el.localName,
      }),
    })
  })
  addEventListener("load", () => tell({ height: document.documentElement.scrollHeight }))
  addEventListener("scroll", () => tell({ scroll: scrollY }), { passive: true })
  addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return
    if (["Escape", "c", "0"].includes(e.key)) tell({ key: e.key })
  })
})(SAVED)
