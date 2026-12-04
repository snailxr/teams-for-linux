---
name: teams-bridge
description: Use when the user wants to read their open Microsoft Teams conversation from the terminal, or have Claude Code draft/post a Teams reply — via the teams-for-linux local HTTP bridge. Triggers: "read my Teams messages", "what did X say in Teams", "draft a Teams reply", "reply in Teams", "put this in the Teams box".
---

# Teams Bridge

## Overview

`teams-for-linux` runs a tiny localhost HTTP bridge (`app/teamsBridge/index.js`)
that reads the open Teams conversation and writes a draft into the compose box.
Use it to pull Teams messages into this session and to hand a composed reply
back to Teams for the user to review and post.

**Reading is free. Writing a draft is safe (the user still presses Post).
Posting is an outward action — see Safety.**

## When to use

- User asks what was said / to summarize / to catch up on the open Teams chat.
- User asks you to write a reply and put it in Teams for them.
- User explicitly asks to post to Teams (only then, and see Safety).

Not for: reading Teams while the app is closed, or any Teams window that isn't
the frontmost conversation (the bridge acts on whatever conversation is open).

## Quick reference

Run the bundled `tfl-teams` helper (same dir as this skill):

| Command | Does |
|---|---|
| `tfl-teams whoami` | Signed-in user via the app's Graph client (`GET /me`) → `{ok, user:{id,displayName,mail,userPrincipalName}}`. Needs `graphApi.enabled=true` (else 503). |
| `tfl-teams unread` | Unread chats via Graph → `{ok, unread:[{id,topic,from,preview,at}]}`. Needs `graphApi.enabled`. 1:1/group chats only (not channel posts). |
| `tfl-teams mentions` | Scrape the **open** Activity feed (bell) → `{ok, count, items[]}`. Open the Activity view first; DOM-fragile (first-pass selectors). |
| `tfl-teams messages [N]` | Print latest N rendered messages (default 20) as JSON `{ok, messages:[{id,author,at,reply,text}]}`; channel posts are followed by their replies |
| `tfl-teams messages all` | Scroll the open pane to the top to load its **whole** history, then print it (slow: minutes for a busy channel; the view is put back at the bottom). Use this for "read everything / analyse the channel" |
| `tfl-teams draft "text"` | Drop `text` into the **open** chat's compose box — user presses Post |
| `tfl-teams self "text"` | Open your **self-chat** and **send** the message to yourself |

`whoami` reuses `GraphApiClient.getUserProfile()` (`app/graphApi`), not a
localStorage scrape. `messages`/`draft`/`self` read/write the Teams DOM directly
and work without Graph.

`self` gets your user id by reusing the Graph client's `getUserProfile()` (same
source as `whoami`, so it needs `graphApi.enabled=true`), opens your self-chat
via Teams' internal `chatWithUsers`, drafts, then sends. It refuses to send if
navigation fails or the opened view is a **channel** composer (subject field) —
so it can only ever post to yourself, never a group. There is a raw `POST /send`
endpoint (clicks Post on the *open* chat, gated by `TFL_BRIDGE_ALLOW_SEND=1`) but
no helper command for it, by design — the only CLI send path is self-send.

The helper reads the auth token the app writes on startup. If you call the
endpoints directly instead, send the `x-bridge-token` header (token file path is
logged by the app at startup; default `~/.config/teams-for-linux/teams-bridge.token`).

## Setup (once)

1. **Wire the bridge into the app.** In `app/mainAppWindow/index.js`, right
   after the main window is created (`window = await browserWindowManager.createWindow();`),
   add:
   ```js
   require("../teamsBridge").start(window.webContents);
   ```
2. **Run with the bridge enabled** (it is OFF unless `TFL_BRIDGE=1`):
   ```bash
   ./start.sh                    # launches Teams + bridge together
   ```
   `start.sh` exports `TFL_BRIDGE=1` and `TFL_BRIDGE_ALLOW_SEND=1` with the
   toggleable env vars (`TFL_BRIDGE`, `TFL_BRIDGE_ALLOW_SEND`, `TFL_BRIDGE_PORT`)
   commented inline. Comment out `TFL_BRIDGE_ALLOW_SEND` for draft-only.
   (Or set them ad hoc: `TFL_BRIDGE=1 npm start`.)
3. Make the helper runnable: `chmod +x .claude/skills/teams-bridge/tfl-teams`
   (needs `curl` and `jq`).

Config knobs: `TFL_BRIDGE_PORT` (default 8790). The server binds `127.0.0.1`
only and every request needs the token — no token, no access.

## Safety

- **Sending to others = draft only.** For "reply to X" in a normal chat/channel,
  use `tfl-teams draft` and tell the user to review and press Post. Do NOT post
  to a conversation with other people without an explicit, in-turn instruction.
- **`self` is the exception**: it targets your own self-chat (only you see it)
  and is guarded to refuse if it can't confirm it navigated off a channel view,
  so `tfl-teams self "..."` sending directly is fine.
- A message posted to others is outward-facing and only deletable manually. When
  in doubt, draft and ask.

## Common mistakes

| Symptom | Cause / fix |
|---|---|
| `token file not found` | App not running with `TFL_BRIDGE=1`, or wrong `userData` path — check the path the app logged at startup and set `TFL_BRIDGE_TOKEN_FILE`. |
| `messages` returns `[]` | No conversation open, or Teams changed its DOM — update the selector cascades in `app/teamsBridge/index.js` (they mirror `conversationSummary.js`). |
| `draft` returns `compose box not found` | The frontmost view has no compose box open (e.g. a settings pane, or a collapsed channel composer). |
| `self` → `Graph API not enabled` (503) | Set `graphApi.enabled=true` and restart — `self` resolves your id via `getUserProfile()`. |
| `self` → `Teams navigation API unavailable` | `window.teamsForLinuxReactHandler` not ready — reload Teams and retry. |
| `self` → `refusing to send` (channel view) | `chatWithUsers` didn't land in the self-chat; retry, or open the self-chat and use `draft`. |
