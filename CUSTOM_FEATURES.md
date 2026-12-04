# Custom Features

Local customizations layered on top of upstream teams-for-linux. Add an entry
here whenever a new custom feature is added, so the full list stays in one place.

Each feature also has a module README with full details:

- [app/polishInput/README.md](app/polishInput/README.md)
- [app/conversationSummary/README.md](app/conversationSummary/README.md)

## Polish Input — Tone & Translate (`claude -p`)

Adds a ✨ split-button group to the Teams compose toolbar:

- ✨ **Polish** — rewrites the current draft via the `claude -p` CLI (run in
  the main process) and replaces the box with the result. A line beginning with
  `polish:` in the draft is pulled out as an extra instruction for the rewrite
  and stripped before sending.
- ▾ **Menu** — 🍩 Formal / 😊 Friendly / ✂ Shorter tone rewrites, plus a
  文 **Translate** submenu listing the languages from the
  `polishTranslateLanguages` config option (default `["English", "中文"]`).
  All actions reuse the same `polish-text` IPC handler, passing the action as
  the `requirement` instruction.

- `app/polishInput/index.js` — `polish-text` IPC handler (runs `claude -p` via `execFile`)
- `app/browser/tools/polishInput.js` — button group, dropdown menu, `polish:` parser, action requirements
- `tests/unit/polishInput.test.js` — parser, action-requirement, and requirement-combining tests
- Config: `polishTranslateLanguages` (array, `applyMode: restart`) in `app/config/options.js`
- Wiring: `app/browser/preload.js` (module list + IPC set), `app/security/ipcValidator.js` (allowlist), `app/index.js` (handler registration)
- Env: `TFL_CLAUDE_BIN` overrides the `claude` binary path (default `claude`, with `~/.local/bin` on PATH)

> [!NOTE]
> The dropdown menu must be `position: fixed` (placed at the caret's viewport
> coordinates) — the Teams compose toolbar clips absolutely-positioned
> children, so a `position: absolute` dropdown silently never shows.

## Conversation Summary & Draft Reply (`claude -p`)

Adds two buttons to the Teams compose toolbar:

- 📋 **Summarize** — reads the latest 20 messages from the open chat/thread
  (scraped from the rendered DOM) and shows a `claude -p` summary in a popup
  with a Copy button. Never touches the draft.
- 💬 **Draft reply** — reads the latest 20 messages and drops a generated reply
  into the compose box.

For both, any text already in the compose box is sent as a steering prompt
(focus the summary / instruct the reply).

- `app/conversationSummary/index.js` — `conversation-assist` IPC handler (prompt builder + `claude -p`, 120s timeout)
- `app/browser/tools/conversationSummary.js` — buttons, DOM message scrape, popup, compose fill
- `app/_claudeRunner.js` — shared `claude -p` runner (also used by Polish Input); logs PII-safe failure mechanics (duration, exit code/signal). Tries an MCP-skip fast path (`--strict-mcp-config --mcp-config '{"mcpServers":{}}' --`, avoids booting global MCP servers; keeps settings/auth) and falls back to a plain `-p` call if it errors, so the feature never breaks. Note: `--setting-sources ''` gave a bigger speedup but disabled the settings source the packaged app authenticates from — do not use it. Generation latency (model) dominates total time.
- `app/browser/tools/_composeReplace.js` — shared compose-box replace + `appendSafeHtml` popup renderer (also used by Polish Input)
- `tests/unit/conversationSummary.test.js`, `tests/unit/conversationSummaryTimeout.test.js`, `tests/unit/composeReplace.test.js`
- Wiring: `app/browser/preload.js`, `app/index.js`, `app/security/ipcValidator.js`
- Message DOM selectors live in `conversationSummary.js` (`MESSAGE_ITEM_SELECTORS` etc.) and may need updating when Teams changes its markup.

> [!IMPORTANT]
> Teams enforces a **Trusted Types** CSP (`require-trusted-types-for 'script'`):
> any `innerHTML` assignment (and `DOMParser.parseFromString`) throws a
> `TypeError` in the Teams page. Never render with `innerHTML` in browser
> tools — build nodes programmatically. `appendSafeHtml()` in
> `_composeReplace.js` does this against a strict tag allowlist and is the
> shared way to render model output.

## Teams Bridge (localhost HTTP, for Claude Code)

Optional localhost HTTP bridge so an external process (Claude Code in a
terminal) can read the open Teams conversation and drop a draft into the
compose box. **OFF by default** — set `TFL_BRIDGE=1`. Posting (`POST /send`) is
refused unless `TFL_BRIDGE_ALLOW_SEND=1`; the default is draft-for-review.

- `GET /whoami` — signed-in user via the app's Graph client (`getUserProfile`,
  needs `graphApi.enabled`); `GET /unread` — unread chats via Graph
  (`getChatsWithPreview` + pure `unreadFromChats`, 1:1/group only);
  `GET /mentions` — scrape the open Activity feed (bell), DOM-fragile;
  `GET /messages?limit=N[&all=1]` — scrape latest N messages (`all=1` scrolls
  the pane to load the whole history, grouped by channel thread);
  `POST /draft {text}` — fill the open chat's compose box; `POST /send` — click
  Post on the open chat (gated by `TFL_BRIDGE_ALLOW_SEND`); `POST /self {text}` —
  open the user's self-chat via Teams' internal `chatWithUsers` and send (user id
  reused from `getUserProfile()`; guarded: refuses on nav failure or a
  channel-composer view, so it can only post to self).
- Binds `127.0.0.1` only; every request needs the token written to
  `<userData>/teams-bridge.token` (0600).
- `app/teamsBridge/index.js` — HTTP server; reads/writes the Teams page via
  `webContents.executeJavaScript` (no preload/IPC changes). Selector cascades
  are inlined copies of `conversationSummary.js` / `_composeReplace.js` — keep
  in sync if Teams markup changes.
- `tests/unit/teamsBridge.test.js` — page-script builders compile + safely
  encode untrusted text.
- Skill: `.claude/skills/teams-bridge/` (`SKILL.md` + `tfl-teams` curl helper).
- Wiring (setup, one line): `require("../teamsBridge").start(window.webContents)`
  in `app/mainAppWindow/index.js` after the window is created. Not wired by
  default.

## Typing Indicator Blocker

Stops Teams from telling other people that you are typing — for real key
presses and for the synthetic paste used by Polish, Draft reply and the Teams
Bridge. **OFF by default** — set `disableTypingIndicator: true` in
`config.json` (`applyMode: restart`).

- Teams posts the signal to the same endpoint as a chat message, with
  `messagetype: "Control/Typing"` in the JSON body, so the request is matched on
  URL shape **and** body, never on the URL alone.
- `app/typingIndicatorBlocker/index.js` — pure request matcher;
  `onBeforeRequestHandler` in `app/mainAppWindow/index.js` cancels a match. It
  runs in the main process because Teams sends the signal from a Web Worker.
- `tests/unit/typingIndicatorBlocker.test.js` — matcher unit tests.
- Details: [app/typingIndicatorBlocker/README.md](app/typingIndicatorBlocker/README.md).

## Shared conventions

- Both features shell out to `claude -p` one-shot (no session, no tools) via
  `app/_claudeRunner.js`; the model must return minimal HTML using only
  `<b> <i> <code> <ul> <ol> <li> <br>`.
- **Prompts are user-configurable** via the `aiPrompts` config option
  (`applyMode: restart`, so a `config.json` edit applies from the next launch):
  `polish`, `summary`, `reply` and `actions.{formal,friendly,shorter,translate}`.
  A value replaces only that prompt's task instruction — the HTML-output rule,
  the steering prompt and the message/transcript are always appended by the
  code. Unset keys keep the built-in `DEFAULT_*` constants, which are the only
  place the default wording lives. The HTML rule is deliberately not
  configurable: output is rendered through `appendSafeHtml`, which drops
  anything outside the tag allowlist.
- Diagnostics are shape-only (counts, durations, exit codes) — never message
  content, per the project's PII logging rules.
- Toolbar buttons are re-inserted by body-wide `MutationObserver`s because
  Teams rebuilds the compose toolbar on navigation.
- Both anchor their buttons before the compose action button via
  `findSendAnchor()` in `_composeReplace.js`: it tries the document-wide
  `SEND_SELECTORS` first (chat "Send"), then falls back to a Send/**Post**
  button scoped to the compose box's own ancestors — channel composers label
  the button "Post", which matches none of the chat selectors. Scoping the
  fallback to the composer subtree keeps it from grabbing the "Posts" nav tab.
- Every document-wide lookup (the anchor, and the compose box the draft is read
  from) skips elements that are not laid out, via `isVisible()`/
  `findVisibleCompose()`. Teams keeps visited chats and collapsed composers
  mounted, so an unfiltered `querySelector` returns a hidden one and the buttons
  disappear. For the same reason the buttons **follow** the anchor: the
  re-insert check compares the button's parent with the current anchor's parent,
  not `isConnected` — a button sitting in a stale-but-mounted composer is still
  connected, which used to pin it there for the rest of the session.
