# opencode-design

Design mockups in the [OpenCode](https://opencode.ai) chat and see them live on a canvas beside it.

You describe a screen, the model you already use in OpenCode writes it as HTML and CSS, and it appears on the canvas as soon as the file is saved. There is no second chat, account or server to start.

![The OpenCode chat on the left and two phone mockups on the canvas on the right](docs/screenshot.png)

## Install

You need OpenCode Desktop 2.6.3 or newer.

```sh
opencode plugin add github:KL0nLutiy/opencode-design
```

Restart OpenCode Desktop and click **Enable** when it asks about the **Design** plugin. The plugin asks for two capabilities: showing the canvas (`embeds`) and switching the chat between Design and Build mode (`server-write`).

If you have no `opencode` v2 command, add the plugin to `~/.config/opencode/opencode.jsonc` yourself:

```jsonc
{
  "plugins": ["github:KL0nLutiy/opencode-design"]
}
```

## Use

1. Open a session in your project.
2. Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>U</kbd> (<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>U</kbd> on macOS), or type `/design`. The chat switches to **Design** mode.
3. Describe what you want, for example: *"Redesign the home screen of this app for a TV remote. Give me two different directions."*

On the canvas you can:

- **Move and zoom:** scroll or drag to move, <kbd>Ctrl</kbd>+scroll to zoom, <kbd>0</kbd> to fit everything.
- **Try a screen:** click its name to open it alone, at desktop, tablet or phone width.
- **Comment:** press <kbd>C</kbd>, click any element and say what should change. The note goes into the chat box, ready to send.
- **Implement in code:** switches the chat to Build mode and drafts the request to build the design in your app.

## How it works

- Mockups are plain files in `.design/` in your project, one HTML file per screen. Commit them or add the folder to `.gitignore`, as you like.
- In Design mode, OpenCode's file editing tools can only write to `.design/`, and shell commands and subagents are blocked.
- The canvas is served by the plugin inside OpenCode, on `127.0.0.1` only. It starts when you first open the Design tab. It can read `.design/` and the project's own images and fonts, nothing else.
- Mockups are web pages written by a model, and their scripts run inside the canvas.

## Good to know

- Quality and speed depend on your model. Local models work; a thinking limit helps them start drawing sooner.
- The Design tab works for sessions on your own computer, not on remote servers.
- OpenCode's Desktop plugin API is experimental and may change between releases. Tested on Linux with OpenCode Desktop 2.6.3; macOS and Windows are untested.

## Develop

Clone the repository and add its path to `plugins`:

```jsonc
{
  "plugins": ["/path/to/opencode-design"]
}
```

| File | What it is |
| --- | --- |
| `index.js` | Server part: the Design mode and the call that opens the canvas |
| `agent.md` | Instructions for Design mode |
| `canvas.js`, `canvas.html` | The canvas server and page |
| `gui/` | The Design tab in OpenCode Desktop |

This is a community project, not affiliated with OpenCode.

## License

[MIT](LICENSE)
