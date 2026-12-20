import { spawn } from "node:child_process"

export const ignoreMissing = (error) => {
  if (error.status !== 404) throw error
}

/** Turns typed usernames into real GitHub accounts, without the owner's own. */
export async function checkPeople(input, owner) {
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

/** Also withdraws invitations that haven't been accepted yet. */
export async function removePeople(repo, people) {
  if (!people.length) return
  const invitations = (await gh("GET", `${repo}/invitations?per_page=100`).catch(ignoreMissing)) ?? []
  for (const name of people) {
    const invitation = invitations.find((i) => i.invitee?.login === name)
    await gh("DELETE", invitation ? `${repo}/invitations/${invitation.id}` : `${repo}/collaborators/${name}`).catch(ignoreMissing)
  }
}

/** Calls the GitHub API as the user signed in to the `gh` command. Repeats a call GitHub dropped, if that is harmless. */
export async function gh(method, endpoint, body) {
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
