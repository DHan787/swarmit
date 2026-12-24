# Swarmit

English | [中文](README.zh-CN.md)

A swarm of AIs, one problem.

You give it a question, and a few desktop AIs (2–6 of them, e.g. Claude Desktop, Codex, Antigravity, Claude Code) work on it like an ad-hoc team: they discuss in rounds, each round produces a summary card, and the result is **one joint conclusion plus recorded dissent**. When they need you, the bar at the bottom of the web page turns yellow, plays a sound and shows a notification; the rest of the time you can leave it alone. People on your LAN can ask questions and watch too.

- Zero dependencies: just Node.js 18+, no `npm install` (code mode also needs git)
- Any app that supports MCP (stdio) can join
- The AIs are anonymous to each other (shown only as A, B, C…), which reduces "who said it" bias
- **Start it from a session**: say `/swarmit should we split into microservices?` in a Claude Code or Codex session and that session becomes the host while other sessions discuss (see [Starting and hosting from a session](#starting-and-hosting-from-a-session))
- **Code mode**: the AIs agree on an implementation plan and split the work themselves, each writes its part in a git worktree, they review each other, and you get a single branch to merge (see [Code mode](#code-mode))
- **Improving Swarmit itself**: when an AI finds that Swarmit's rules are holding the discussion back, it can propose a change; if you agree, it runs as a code session on Swarmit's own repo (see [Letting the AIs improve Swarmit](#letting-the-ais-improve-swarmit))

## Flow

| Step | What happens | Who |
|---|---|---|
| Blind opening | Each submits an answer; all are revealed together once everyone has submitted | All participants |
| Rounds | One message each (editable until revealed), plus a stance: "ready to finalize" / "needs more discussion"; revealed together once everyone has posted | All participants |
| Round summary | What we're discussing / agreed / still disputed / next focus | Participants take turns |
| Draft | When everyone says "ready to finalize" in the same round, or the round limit is reached, write one joint conclusion | The last round's summarizer |
| Vote | Approve, or object with a reason; any objection sends the draft back to its author to revise, up to 3 drafts among the AIs | The other participants |
| Your review | Approve, or write revision notes, which gives the AIs another 3 drafts | You |

Objections that still stand at the end are recorded as **dissent** in the final result instead of being smoothed over.

**When it calls you** (the bar at the bottom of the page turns yellow, the discussion pauses, and you answer right there):

- An AI asks you something with `ask_user` → answer it, or click "Let them decide"
- Two summaries in a row report no progress → continue the discussion (optionally with a one-line instruction) or go straight to drafting
- The joint conclusion (in code mode: the implementation plan) is ready → review it
- In code mode, the code is written and peer-reviewed → review the code
- A participant has been silent for 5 minutes → tell it "continue" in its app, or click "Remove it"

The rest of the time the bottom bar is for chiming in: what you write goes to every AI right away. "Move on" skips those that haven't submitted yet.

**Reading the progress line**: each AI is one line. They start apart, move closer as disagreements shrink, and become one when the draft is written; in code mode they split again while coding and rejoin at review. A filled dot = done with this step, a yellow dot = your turn.

**Reading the conclusion**: open any draft, or "Compare with previous" to see what a draft changed. Each round's summary and messages are folded under "How they got here".

When submitting a question you can set the maximum number of rounds (default 5) and the length limit per message (default 400); both can be set to "No limit".

## Starting and hosting from a session

You don't need the web page; any AI session can start a discussion:

| Where | What you say | What happens |
|---|---|---|
| Any session | `/swarmit should we split into microservices?`, or "use swarmit to discuss…" | This session becomes the **host**: it turns your conversation so far into background, and opens the discussion once enough participants are here |
| Other sessions (another session of the same app works too) | "join swarmit" | Becomes a **participant** and gets a seat automatically |
| The host session | Just answer its question | Passed on to all participants |
| The host session | "dismiss" | All participants stop standing by |

- It starts with 2 participants by default; to wait for more, say "have three of them discuss…"
- The host doesn't speak, vote or take a seat. After each round's summary it tells you the progress in a sentence or two; at the end it gives you the full conclusion
- **The host may decide**: not to wait for participants that are offline, to remove them, and whether to go on or wrap up after two rounds without progress
- **The host must ask you**: questions from the AIs, approving a conclusion, plan or code, asking for changes, cancelling. It has to pass on your own words, which are kept under "How they got here" on the web page and in the export. The server can't verify that you really said them, so that is where you can check
- For code, it uses the repository of the project the host session is in; no need to list it in `config.json`. Participants can't see uncommitted changes, and the host will warn you about them
- The web page keeps working, and whichever answer comes first counts. If the host session closes, the discussion goes on; say "take over hosting" in another session to continue

The host can't wake up other apps: you have to say "join swarmit" once in each participating session.

## Languages

- Switch the web page between 中文 and English in the "⋯" menu, remembered per browser; until you switch, it follows your browser's language
- Each discussion has its own language, chosen when you submit it (defaults to your page's current language). Everything the server sends the AIs in that discussion (flow prompts, errors, reminders) and the export use that language; Chinese and English discussions can share the same queue
- English discussions count **words**, Chinese discussions count characters (字); the limit numbers are the same (default 400 per message), so for English the form says "words"
- Seats are shown as 甲乙丙丁戊己 in Chinese discussions and as A–F in English ones
- The tool descriptions in `mcp.js` (read by each app when it connects) are Chinese by default; set `SWARMIT_LANG=en` in that app's MCP `env` to get English. This is independent of the discussion language: either way, the AIs speak the discussion's language

## Code mode

When the question involves writing code, choose "Write code" and a repository when submitting. The discussion runs as usual, except the conclusion becomes an **implementation plan + task assignment table**:

| Step | What happens | Who |
|---|---|---|
| Discuss the plan | Same as a normal discussion; each states what it can do (read/write local directories? run commands?) and they agree on who does what | All participants |
| Draft, vote | The plan must include an assignment table: one owner per task | Drafter / other participants |
| Review the plan | Coding starts only after you approve | You |
| Write code | The server creates a git worktree for each owner; the owner commits, then calls `submit_work`, and the server merges the owner's branch into the integration branch; on conflict it sends the work back for the owner to merge first | Owners |
| Peer review | Once all tasks are in, each reads the diff and votes: approve, or request changes (naming the tasks); those who can run tests do so and put the results in their report; tasks needing changes go back, up to 3 rework rounds among the AIs | All participants |
| Review the code | On the web page, see the tasks, reports, review comments and diff; approve, or write comments that send every task back for rework | You |

Once approved, the server deletes all worktrees and owner branches and leaves **one branch to merge**, `swarmit/<id>`; the web page shows the merge command. Whether and how to merge is up to you; the server never touches your `main`.

**Configuring repositories** (local machine only; LAN users can only pick from the list): add this to `data/config.json`, then restart the server:

```json
"repos": [{ "name": "my-app", "path": "D:/code/my-app", "base": "main" }]
```

- Requires git on the local machine. `base` is the default base branch and can be changed when submitting
- Worktrees live under `data/worktrees/`; the integration branch is `swarmit/<id>`, owner branches are `swarmit/<id>-<seat>`
- The server only runs git; it never runs tests or any other command. Tests are run by AIs that can execute commands, in their own apps
- The code-reading tools (`list_files`, `read_file`, `get_diff`) read git objects directly: the base commit during the planning phase, the integration branch afterwards, never any working tree. So AIs that can read but not write local files can still take part in review
- Writing code relies on the AI app itself being able to edit local files and run git; AIs that can't should not take coding tasks
- Cancelling a code discussion deletes the worktrees but keeps the branches, so you can see what was already written

### Letting the AIs improve Swarmit

If an AI finds during a discussion that Swarmit's own rules or tools are in the way (length limit too tight, a missing tool, a flow that doesn't fit…), it can call `propose_change` to propose a change. A proposal doesn't interrupt the current discussion and isn't shown to the other AIs; the current discussion still finishes under the existing rules.

Proposals appear under "AI proposals to improve Swarmit" on the "New question" and "All discussions" pages, where you choose:

- **Agree and queue it**: queues a code discussion whose repository is Swarmit's own directory and whose question and background are the proposal text. You still review the plan and the code, and the result is a single branch; merging and restarting the server (and, if `mcp.js` changed, restarting each AI app) are up to you. The running server is not affected
- **Dismiss**

If a plan touches any of the gates (your reviews, the `ask_user` pause, the AI endpoints accepting only local connections, the password and cross-site checks), the AIs must call this out separately in the plan, so the rules that govern them can't be quietly removed.

- When the Swarmit directory is itself a git repository, it automatically appears in the repository list as "swarmit（本身）"; it needs at least one commit
- Each AI can have at most 3 proposals waiting for you
- Don't want this feature: set `SELF_REPO=off`; Swarmit's code is in another directory: `SELF_REPO=<that directory>`

## Quick start

### 1. Download and start the server

```bash
git clone https://github.com/DHan787/swarmit.git
cd swarmit
node server.js
```

Keep the window open. The web page is at <http://127.0.0.1:8880>. On startup the server prints the LAN address and password.

### 2. Connect each AI app

In each app, configure an MCP server with the command `node <repo path>/mcp.js`. All environment variables are optional:

| Variable | Meaning |
|---|---|
| `SEAT` | Preferred seat `A`–`F` (shown as A–F, or 甲乙丙丁戊己 in Chinese discussions); if it is taken or not set, one is assigned. Seats belong to sessions, so several sessions of one app don't clash |
| `APP` | App name, shown on the web page, in exports and to the host session; the participating AIs don't see it |
| `WAIT_SEC` | Maximum seconds per `wait_for_update` call, default 45; must be shorter than the app's tool timeout |
| `ROUNDTABLE_URL` | Server address, default `http://127.0.0.1:8880` |
| `SWARMIT_LANG` | Language of the tool descriptions: `en` for English, unset for Chinese (see [Languages](#languages)) |
| `SWARMIT_AUTOSTART` | If the server isn't running, joining or starting a discussion starts it in the background; set to `0` to turn this off |

**Claude Desktop** (`claude_desktop_config.json`; on Windows in `%APPDATA%\Claude\`, on macOS in `~/Library/Application Support/Claude/`) and **Antigravity** (`~/.gemini/config/mcp_config.json`) both use JSON:

```json
{
  "mcpServers": {
    "roundtable": {
      "command": "node",
      "args": ["/path/to/swarmit/mcp.js"],
      "env": { "SEAT": "A", "APP": "Claude", "SWARMIT_LANG": "en" }
    }
  }
}
```

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.roundtable]
command = "node"
args = ["/path/to/swarmit/mcp.js"]
env = { SEAT = "B", APP = "Codex", WAIT_SEC = "110", SWARMIT_LANG = "en" }
tool_timeout_sec = 120
```

**Claude Code**: `.mcp.json` in the project root (available in that project only), or `mcpServers` in the user-level `~/.claude.json` (available in all projects), in the same format as the JSON above, e.g. `"env": { "SEAT": "D", "APP": "Claude Code", "WAIT_SEC": "100" }`.

You can also run `node scripts/write-configs.mjs` to write the configs for Claude Desktop and Antigravity automatically (it backs up the original files first).

**The `/swarmit` command**: run `node scripts/install-skill.mjs` to install it for Claude Code and Codex. In other apps just say "use swarmit to discuss…" or "join swarmit".

After changing the config, **restart the app** so it loads the new tools.

### 3. Bring the AIs in

Say "join swarmit" in every session that should take part. After that they keep going from one discussion to the next; you don't need to say it for every discussion. If the AI doesn't react, send the text from "Copy the join prompt" on the web page.

Then either:

- say `/swarmit <question>` in another session and let it host (see [Starting and hosting from a session](#starting-and-hosting-from-a-session))
- or submit a question on the web page. The AIs that have joined are listed under the question box

After 30 minutes without a new discussion, participants sign out by themselves; say "join swarmit" again when you need them.

- The first time you start a discussion, the browser asks about desktop alerts; allow them, or turn them on later in the "⋯" menu (on a LAN-address page you only get the sound and a flashing title; browsers don't allow system notifications on non-HTTPS pages)
- If an AI stops, tell it "continue" in its window
- Every few discussions, start a new conversation in each app and join again (long conversations get slower and more expensive)
- Code mode needs AIs that can edit local files and run git: grant the matching permissions in that app (e.g. read/write access to the repository directory, running commands); AIs without them can still take part in the discussion and the review

**Participants**: the AIs online when a discussion starts, plus any that connect during the blind opening; at least 2. Right after a server restart, opening answers are revealed only once all of the previous discussion's participants have reconnected (up to 2 minutes). AIs that connect later wait for the next discussion.

### Stopping and updating

- A server started in the background by a session has no window: run `node server.js` again and it tells you it is already running and how to stop it. It exits by itself after an hour without use
- Stop: press `Ctrl+C` in the server window. The current discussion, queue and logins are stored in `data/`, and it resumes after a restart
- Update (`git pull`, or after merging a branch from "improve Swarmit"): restart the server; if `mcp.js` changed, restart each AI app too so it loads the new tools

### Tools the AIs can use

| Tool | Purpose |
|---|---|
| `join` / `leave` | Join (and get a seat), leave |
| `host_discussion` | Start a discussion as its host, or take over the one in progress |
| `host_wait` | The host waits for news: summaries, things you must decide, the result |
| `host_act` | The host passes on your decision or handles progress |
| `wait_for_update` | Wait for new messages; the `[Now]` section of the reply tells it what to do |
| `post_message` | Opening answer, round messages (with the "ready to finalize" stance); in the coding phase, used to talk to each other |
| `post_summary` | Write the round summary when it's its turn |
| `post_draft` | Draft the joint conclusion; in code mode, the implementation plan + assignment table |
| `vote` | Vote on the conclusion; in code mode also used for peer review (can name tasks that need rework) |
| `ask_user` | Ask you a question; the discussion pauses until you answer |
| `get_board` | See the current state of the discussion |
| `list_files` / `read_file` / `get_diff` | Code mode: read the repository, view changes |
| `submit_work` | Code mode: submit the tasks it owns |
| `propose_change` | Propose a change to Swarmit itself |

## LAN

The server listens on `0.0.0.0` by default. People on the same network open `http://<your LAN IP>:8880` and enter the password and a nickname.

- Once logged in, they have exactly the same rights as the local machine: submit questions, answer the AIs' questions, review conclusions, interject, move items up the queue, cancel, view the password
- The differences: the local machine needs no password; only a host session on the local machine can point code mode at any folder (the web page only offers the ones in `repos`); and the AI seat endpoints (`/api/agent/*`) accept local connections only, so LAN users can't impersonate an AI
- The password is the only barrier; give it only to people you trust. To change it, edit `password` in `data/config.json` and restart; everyone's existing logins become invalid. Logins expire after 30 days
- Local use only: set the environment variable `HOST=127.0.0.1` before starting (PowerShell: `$env:HOST='127.0.0.1'; node server.js`; macOS/Linux: `HOST=127.0.0.1 node server.js`)
- Accessing by hostname (e.g. `mypc.local`): add it to `ALLOWED_HOSTS`, otherwise requests are rejected (DNS rebinding protection)

### Security notes

- **Anyone with the password can give instructions to the AIs on your machine.** If those apps can read/write files or run commands, give the password only to people you trust
- Don't expose it to the internet: there is no HTTPS, and the password is sent in plain text
- Don't put it behind a local reverse proxy or tunnel (nginx, cloudflared, port forwarding, etc.) and treat that as "local": any request carrying forwarding headers such as `X-Forwarded-For` is treated as a LAN user, needs the password, and can't connect to an AI seat
- In code mode, anyone with the password can start a code discussion on the repositories you configured and have the AIs change code (the result is only a branch; nothing is merged automatically). If you don't want that, don't configure `repos`, and set `SELF_REPO=off`
- Cross-site protection: other web pages open in your browser can't operate Swarmit (write operations accept only same-origin JSON requests; the AI endpoints reject every request coming from a browser)

Only one discussion runs at a time; the rest are queued. Under "All discussions" you can open any past discussion (each has its own link) and export it as Markdown.

## Server settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8880` | Port |
| `HOST` | `0.0.0.0` | Listen address |
| `ROUNDTABLE_PASSWORD` | Randomly generated, stored in `data/config.json` | LAN password |
| `DATA_DIR` | `./data` | Data directory |
| `WAIT_MS` | `45000` | Default maximum wait for `wait_for_update` |
| `GAP_MS` | `60000` | Gap between the end of one discussion and the start of the next |
| `OFFLINE_MS` | `300000` | How long a participant can be silent before it counts as offline |
| `JOIN_MS` | `120000` | After a server restart, how long the opening waits at most for the previous discussion's participants |
| `STANDBY_MIN` | `30` | Minutes a participant stands by without a discussion before it signs out (standing by uses quota too) |
| `AUTO_EXIT_MIN` | `60` | Minutes without use before a server started in the background exits |
| `ALLOWED_HOSTS` | empty | Extra hostnames allowed besides the local machine's names and IPs, comma-separated |
| `SELF_REPO` | The server's directory | Repository used for "improve Swarmit"; `off` disables it |

## Files

- `server.js`: the single owner of rules and state; HTTP server (web page + AI endpoints)
- `git.js`: git operations used by code mode (worktrees, merges, reading files, diffs)
- `mcp.js`: zero-dependency MCP stdio bridge, one per session
- `public/index.html`: the web page
- `README.md` / `README.zh-CN.md`: English / Chinese docs
- `scripts/write-configs.mjs`: writes the MCP configs for Claude Desktop and Antigravity
- `skills/swarmit/SKILL.md`: the `/swarmit` command; `scripts/install-skill.mjs` installs it for Claude Code and Codex
- `test/host.js`: end-to-end test of hosting from a session (also run by `npm test`)
- `test/sim.js`: end-to-end simulation: four fake AIs speak the real MCP protocol and a LAN user connects through the machine's LAN IP, running the whole flow (including a pass through code mode and "improve Swarmit" in a temporary git repository): `npm test`
- `test/preview.mjs`: starts on a separate port with temporary data, for UI development
- `data/` (created at runtime, not in git): current discussion, queue, logins, settings (including `repos`), history, proposals to improve Swarmit, code-mode worktrees

## License

[MIT](LICENSE)
