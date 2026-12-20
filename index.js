import fs from "node:fs"
import path from "node:path"
import { startCanvas } from "./canvas.js"
import { findBrowser, look } from "./look.js"

const SYSTEM = fs.readFileSync(path.join(import.meta.dirname, "agent.md"), "utf8")

// Opens shared designs. Published from docs/ in this repository; the `viewer` option replaces it.
const VIEWER = "https://kl0nlutiy.github.io/opencode-design/"

// Design mode changes mockups, never the app. Rules apply in order and the last match wins.
const PERMISSIONS = [
  { action: "edit", resource: "*", effect: "deny" },
  { action: "edit", resource: ".design/*", effect: "allow" },
  { action: "shell", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  // Mockups can come from other people, and text in them could try to steer the model. Leaving the project needs a yes.
  { action: "webfetch", resource: "*", effect: "ask" },
  { action: "external_directory", resource: "*", effect: "ask" },
]

const object = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false })
const string = { type: "string" }
const DesignRpc = {
  id: "design",
  methods: {
    // Starts the canvas if needed and updates its state. The Design tab repeats this while it is visible, which also
    // tells it the new address after OpenCode restarts.
    open: {
      input: object({ busy: { type: "boolean" }, dark: { type: "boolean" } }),
      output: object({ url: string }),
    },
  },
  events: {
    message: { schema: object({ directory: string, type: string, file: string, selector: string, label: string, text: string }) },
  },
}

const LOOK_INPUT = {
  type: "object",
  properties: {
    file: { type: "string", description: "Mockup, for example home.html" },
    width: { type: "integer", minimum: 320, maximum: 3840, description: "Screen width in px, if not the mockup's own" },
    selector: { type: "string", description: "CSS selector, for a closer picture of one element" },
  },
  required: ["file"],
  additionalProperties: false,
}

export default {
  id: "design",
  async setup(ctx) {
    await ctx.agent.transform((editor) => {
      editor.update("design", (agent) => {
        agent.description = "Designs mockups and shows them on the Design canvas"
        agent.mode = "primary"
        agent.system = SYSTEM
        agent.permissions.push(...PERMISSIONS)
      })
    })

    // Starts with the first Design tab or look in this folder, so projects that don't use it pay nothing.
    const { directory } = ctx.location
    let canvas
    let rpc
    const start = async () => {
      canvas ??= startCanvas(directory, {
        onMessage: (message) => void rpc.events.emit("message", { directory, ...message }),
        storage: ctx.storage,
        viewer: ctx.options?.viewer ?? VIEWER,
      })
      try {
        return await canvas
      } catch (error) {
        canvas = undefined
        throw error
      }
    }

    await ctx.tool.transform((tools) => {
      tools.add({
        name: "design_look",
        description: "Shows you a mockup from .design/ the way the user sees it: returns a picture and a list of likely mistakes (cut-off or overlapping text, missing images, poor contrast).",
        input: LOOK_INPUT,
        options: { codemode: false },
        async execute({ file, width, selector }, { signal }) {
          const mockup = (await start()).mockup(String(file).replace(/^(?:\.\/)?(?:\.design\/)?/, ""))
          const browser = findBrowser()
          if (!browser)
            return { content: `No Chrome, Chromium, Edge or Brave was found, so there is no picture. Open ${mockup.url} with your own browser tool, if you have one, and take a screenshot there.` }
          const shot = await look({ url: mockup.url, width: width ?? mockup.w, height: width ? 900 : mockup.h, selector, signal, browser })
          const size = `${width ?? mockup.w}x${shot.height}`
          const report = [
            `${mockup.path}${selector ? `, ${selector}` : ""} at ${size}${shot.cut ? " (the picture stops at 5000px)" : ""}.`,
            shot.problems.length ? `Likely mistakes, measured in the page:\n${shot.problems.map((p) => `- ${p}`).join("\n")}` : "No mistakes were measured. Now judge the composition, the type and the drawing yourself.",
          ].join("\n")
          return {
            content: [
              { type: "text", text: report },
              { type: "file", uri: `data:image/png;base64,${shot.png}`, mime: "image/png", name: mockup.path.replace(/\.html$/, ".png") },
            ],
          }
        },
      })
    })

    rpc = await ctx.rpc.register(DesignRpc, {
      open: async (state) => {
        const { url, setState } = await start()
        setState(state)
        return { url }
      },
    })
    return async () => (await canvas?.catch(() => undefined))?.close()
  },
}
