# opencode-design

Design mockups in the [OpenCode](https://opencode.ai) chat and see them live on a canvas beside it.

You describe a screen, the model you already use in OpenCode writes it as HTML and CSS, and it appears on the canvas as soon as the file is saved. There is no second chat, account or server to start.

![The OpenCode chat on the left and two phone mockups on the canvas on the right](docs/screenshot.png)

## Install

You need OpenCode Desktop 2.6.3 or newer.

```sh
opencode plugin add "github:KL0nLutiy/opencode-design#semver:>=0.5.1"
```

Restart OpenCode Desktop and click **Enable** when it asks about the **Design** plugin. The plugin asks for two capabilities: showing the canvas (`embeds`) and switching the chat between Design and Build mode (`server-write`).

If you have no `opencode` v2 command, add the plugin to `~/.config/opencode/opencode.jsonc` yourself:

```jsonc
{
  "plugins": ["github:KL0nLutiy/opencode-design#semver:>=0.5.1"]
}
```

### Updates

Installed this way, the plugin updates itself: OpenCode looks for a new version when it starts and every 24 hours. Desktop then asks you to click **Enable** again, because the plugin's files have changed. To update right away, run `opencode plugin update`. To stay on one version, install `github:KL0nLutiy/opencode-design#v0.5.1` instead.

If you installed an earlier version without `#semver:`, remove it first with `opencode plugin remove github:KL0nLutiy/opencode-design`.

## Use

Type `/design` and what you want in the chat:

```
/design Redesign the home screen of this app for a TV remote. Give me two different directions.
```

The canvas opens, the chat switches to **Design** mode and the model shown in the chat box starts working. After that, keep chatting as usual.

`/design` on its own, or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>U</kbd> (<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>U</kbd> on macOS), opens and closes the canvas.

On the canvas you can:

- **Move and zoom:** scroll or drag to move, <kbd>Ctrl</kbd>+scroll to zoom, <kbd>0</kbd> to fit everything.
- **Try a screen:** click its name to open it alone, at desktop, tablet or phone width.
- **Comment:** press <kbd>C</kbd>, click any element and say what should change. The note goes into the chat box, ready to send.
- **Implement in code:** switches the chat to Build mode and drafts the request to build the design in your app.

## Share

Click **Share** on the canvas and choose who can view:

- **Anyone with the link** opens the mockups in a normal browser, without an account.
- **Only these GitHub accounts**: GitHub emails each person an invitation to a private repository that holds the link. They accept it, sign in to GitHub and open the design from there.

People can look at the mockups and click through them, but not change them or comment. The link works when your computer is off. **Update** publishes your latest changes under the same link, and **Stop sharing** takes the design down. Both can take about 5 minutes to reach everyone.

Sharing is free and needs [GitHub's command-line tool](https://cli.github.com), signed in with `gh auth login`.

What to know about privacy:

- The mockups are encrypted on your computer and stored as a secret gist in your GitHub account. The key is only in the link, so GitHub can't read the design, but **anyone who gets the link can**.
- With chosen accounts, GitHub protects the page that holds the link. Someone you invited could still pass the link on. When you remove a person, the design moves to a new link and the old one stops working.
- People you invite can also edit that private repository, because GitHub has no read-only access for personal repositories. It contains nothing but the link.
- **Stop sharing** leaves the private repository empty and private. You can delete it on GitHub.
- Shared mockups run in a sandbox in the viewer and can't send data anywhere. Images from other websites don't load there.

The viewer is the static page in [`docs/`](docs/index.html), published with GitHub Pages. To host your own, set the plugin's `viewer` option to its address.

## How it works

- Mockups are plain files in `.design/` in your project, one HTML file per screen. Commit them or add the folder to `.gitignore`, as you like.
- In Design mode, OpenCode's file editing tools can only write to `.design/`, and shell commands and subagents are blocked.
- The canvas is served by the plugin inside OpenCode, on `127.0.0.1` only. It starts when you first open the Design tab. It can read `.design/` and the project's own images and fonts, nothing else.

## Security

Mockups are web pages with scripts, and they can come from a model or from someone else's project. So the canvas treats them as untrusted:

- Each mockup runs in a sandbox without an origin. It can't reach the canvas, the chat, your files or sharing, and it can't connect to the internet, except to load fonts from Google Fonts.
- The canvas only shows files that are really inside the project. If `.design` is a link to another folder, it is ignored.
- The canvas address contains a secret, so other programs and users on the computer can't use it, and other sites can't show it in a frame.

**Versions before 0.5.1 don't have these protections.** Update if you open projects from other people.

To report a problem, open an issue without the details and ask for a private contact.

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
| `mockup.js` | Runs in each isolated mockup, so you can comment on its elements |
| `share.js` | Encrypts and shares the mockups |
| `docs/index.html` | The page that opens shared designs |
| `gui/` | The Design tab in OpenCode Desktop |

This is a community project, not affiliated with OpenCode.

## License

[MIT](LICENSE)
