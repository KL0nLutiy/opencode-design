import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const AGENT = "design"
const CODE_AGENT = "build"

type Canvas = { embed?: string; port?: number; error?: string }

export default plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout")
  const Embeds = ctx.GetService("Embeds")
  const Composer = ctx.GetService("Composer")
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Tabs = ctx.GetService("Tabs")
  const Toast = ctx.GetService("Toast")
  const System = ctx.GetService("System")
  const changed = ctx.CreateSignal()

  // One canvas per workspace folder, so switching sessions keeps each one's place.
  const canvases = new Map<string, Canvas>()
  let dark = true
  let windowVisible = true
  let visibleDir = ""
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

  // The plugin's server part serves the canvas: it starts on the first call, and later calls keep its state up to date.
  // A different port means OpenCode's server has restarted, so the page has to move.
  let calling = false
  let sent = ""
  async function call(dir: string) {
    if (calling) return
    calling = true
    const { embed, port } = canvases.get(dir) ?? {}
    try {
      if (!Embeds.Available()) throw new Error("This build of OpenCode Desktop can't show web pages.")
      const state = { busy: Sessions.List({ directory: dir }).some((s) => s.busy && s.agent === AGENT), dark }
      const res = await Server.RpcAsync("design", "open", state, { directory: dir })
      if (!res.ok) throw new Error(res.error ?? "The plugin's server part isn't running. Restart OpenCode and try again.")
      sent = JSON.stringify([dir, state])
      const next = res.json.output.port
      if (next === port) return
      const url = `http://127.0.0.1:${next}/`
      if (embed) {
        canvases.set(dir, { embed, port: next })
        Embeds.Navigate(embed, url)
        return
      }
      // Show an empty view first and load the canvas a moment later. When a page starts drawing before Desktop shows its
      // view, as in a tab restored at startup, Desktop can stay on the first picture for good (seen with 2.6.3).
      const view = await Embeds.CreateAsync({ url: "about:blank", title: "Design", backgroundColor: "bg-base" })
      canvases.set(dir, { embed: view, port: next })
      changed.Fire()
      await task.wait(0.7)
      Embeds.Navigate(view, url)
    } catch (e) {
      // Keep an open canvas through a short outage: the next call finds the server again.
      if (!embed) canvases.set(dir, { error: message(e) })
    } finally {
      calling = false
      changed.Fire()
    }
  }
  function open(dir: string) {
    canvases.set(dir, {})
    void call(dir)
  }

  function receive(msg: any) {
    if (msg.type === "copy") {
      System.CopyText(msg.text)
      Toast.Success("Link copied")
    }
    if (msg.type === "browse" && /^https?:\/\//.test(msg.text)) System.OpenExternal(msg.text)
    const session = Sessions.Routed()?.id
    if (msg.type === "comment") {
      void setAgent(session, AGENT)
      insert(`In .design/${msg.file}, ${msg.label ? `"${msg.label}" ` : ""}(${msg.selector}): ${msg.text}\n`)
    }
    if (msg.type === "implement") {
      void setAgent(session, CODE_AGENT)
      insert(
        `Implement ${msg.file ? `the mockup .design/${msg.file}` : "the mockups in .design/"} in this app. ` +
          "Match the layout, spacing, colors and states, using the app's own components, framework and conventions. Leave the .design folder as it is.",
      )
    }
  }

  // Opening the tab and a command can both ask for the same switch: they share one call.
  const switching = new Map<string, Promise<boolean>>()
  function setAgent(sessionId: string | undefined, agent: string) {
    if (!sessionId) return Promise.resolve(false)
    const key = `${sessionId} ${agent}`
    const running = switching.get(key)
    if (running) return running
    if (Sessions.Get(sessionId)?.agent === agent) return Promise.resolve(true)
    const run = (async () => {
      const res = await Server.RequestAsync("POST", `/api/session/${sessionId}/agent`, { agent })
      if (!res.ok) Toast.Error(`Couldn't switch the chat to ${agent} mode`, res.error ?? "Restart OpenCode and try again.")
      return res.ok
    })()
    switching.set(key, run)
    // The app learns about the switch a moment after the server has made it.
    void run.finally(() => setTimeout(() => switching.delete(key), 1000))
    return run
  }

  const chosenModel = () => {
    const model = Composer.Model()
    return model ? { providerID: model.providerId, id: model.modelId, ...(model.variant ? { variant: model.variant } : {}) } : undefined
  }

  // "/design <request>": opens the canvas in Design mode and sends the request with the model shown in the chat box.
  async function design(request: string) {
    const giveBack = (reason?: string) => {
      if (request) Composer.SetText(request)
      Toast.Error("Couldn't start the design", reason ?? "Restart OpenCode and try again.")
    }
    const model = chosenModel()
    let id = Sessions.Routed()?.id
    if (id) {
      if (!(await setAgent(id, AGENT))) return giveBack()
      if (model && request) {
        const res = await Server.RequestAsync("POST", `/api/session/${id}/model`, { model })
        if (!res.ok) return giveBack(res.error)
      }
    } else {
      // A new chat has no session until its first message, and the canvas belongs to a session.
      const draft = Tabs.List().find((tab) => tab.active)
      const res = await Server.RequestAsync("POST", "/api/session", {
        agent: AGENT,
        location: { directory: Composer.Directory() },
        ...(model ? { model } : {}),
      })
      id = res.json?.data?.id
      if (!res.ok || !id) return giveBack(res.error)
      Tabs.Open({ sessionId: id })
      for (let i = 0; i < 50 && Sessions.Routed()?.id !== id; i++) await task.wait(0.1)
      if (draft && draft.kind === "draft") Tabs.Close(draft.id)
    }
    Layout.OpenPanel("main", { sessionId: id })
    if (!request) return
    const res = await Server.RequestAsync("POST", `/api/session/${id}/prompt`, { text: request })
    if (!res.ok) giveBack(res.error)
  }

  function insert(text: string) {
    const current = Composer.Text()
    Composer.InsertText(current && !/\s$/.test(current) ? "\n" + text : text)
    Composer.Focus()
  }

  Server.OnEvent("rpc.design.message").Connect((event) => {
    if (windowVisible && event.data.directory === visibleDir && Layout.PanelState("main") === "visible") receive(event.data)
  })

  // Desktop can miss that an embedded page has repainted until its own window draws again (seen with 2.6.3 on Wayland),
  // so the canvas is redrawn while it is visible.
  let tick = 0
  setInterval(() => {
    if (!windowVisible || Layout.PanelState("main") !== "visible") return
    changed.Fire()
    const canvas = canvases.get(visibleDir)
    if (!canvas || canvas.error) return
    const busy = Sessions.List({ directory: visibleDir }).some((s) => s.busy && s.agent === AGENT)
    if (++tick % 20 === 0 || !canvas.embed || sent !== JSON.stringify([visibleDir, { busy, dark }])) void call(visibleDir)
  }, 100)
  ctx.GetService("App").VisibilityChanged.Connect((visible) => {
    windowVisible = visible
  })
  Embeds.Changed.Connect(() => changed.Fire())

  ctx.AddPanel({
    id: "main",
    title: "Design",
    description: "Design screens in the chat and see them here",
    icon: "design",
    wide: true,
    // Sessions on other machines have folders this one can't read.
    enabled: (sessionId) => (Sessions.Get(sessionId)?.serverId ?? "local") === "local",
    onFocus: (props) => {
      if (!props.restored) void setAgent(props.sessionId, AGENT)
    },
    onClose: (props) => {
      if (Sessions.Get(props.sessionId)?.agent === AGENT) void setAgent(props.sessionId, CODE_AGENT)
    },
    render: (view, props) => {
      const dir = props.directory
      const canvas = canvases.get(dir)
      if (!canvas && dir) setTimeout(() => canvases.has(dir) || open(dir), 0)
      dark = view.dark
      visibleDir = dir
      return view.Memo("canvas", `${dir}:${changed.Version()}`, () => {
        if (canvas?.embed) return ui.embed({ key: canvas.embed, embed: canvas.embed, label: "Design canvas", w: "full", h: "full" })
        return ui.col({ w: "full", h: "full", pad: 24, gap: 12, align: "center", justify: "center", fill: "bg-base" }, [
          ui.text(canvas?.error ? "The canvas couldn't open" : "Opening the canvas…", { size: 16, weight: "semibold" }),
          ...(canvas?.error
            ? [
                ui.text(canvas.error, { color: "text-weak", wrap: true, maxW: 420, textAlign: "center", selectable: true }),
                ui.button({ text: "Try again", variant: "primary", onPress: () => open(dir) }),
              ]
            : []),
        ])
      })
    },
  })

  ctx.AddCommand({
    id: "toggle",
    title: "Design: Toggle canvas",
    keywords: "design ui ux mockup prototype",
    bind: "mod+shift+u",
    requiresSession: true,
    run: () => Layout.TogglePanel("main"),
  })
  ctx.AddCommand({
    id: "design",
    title: "Design: Start a design",
    description: "Opens the canvas. Type what to design after the command.",
    slash: { name: "design", arguments: true },
    enabled: () => Composer.Active() && Server.IsLocal(),
    run: (input) => {
      const request = input?.trim() ?? ""
      if (!request && Sessions.Routed()) return Layout.TogglePanel("main")
      void design(request)
    },
  })
})
