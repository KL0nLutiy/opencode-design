import fs from "node:fs"
import path from "node:path"
import { startCanvas } from "./canvas.js"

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

    // Starts with the first Design tab for this folder, so projects that don't use it pay nothing.
    const { directory } = ctx.location
    let canvas
    const rpc = await ctx.rpc.register(DesignRpc, {
      open: async (state) => {
        canvas ??= startCanvas(directory, {
          onMessage: (message) => void rpc.events.emit("message", { directory, ...message }),
          storage: ctx.storage,
          viewer: ctx.options?.viewer ?? VIEWER,
        })
        try {
          const { url, setState } = await canvas
          setState(state)
          return { url }
        } catch (error) {
          canvas = undefined
          throw error
        }
      },
    })
    return async () => (await canvas?.catch(() => undefined))?.close()
  },
}
