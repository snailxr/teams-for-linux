# Polish Input Module (custom)

Rewrites the compose-box draft with the `claude -p` CLI: polish, tone shifts
(formal / friendly / shorter), and translation into configured languages.

> Custom fork feature — not part of upstream teams-for-linux. See
> [CUSTOM_FEATURES.md](../../CUSTOM_FEATURES.md) for the full list.

## Overview

A ✨ split-button group is injected into the Teams compose toolbar, next to
Send. The primary ✨ click polishes the draft; a ▾ caret opens a dropdown with
tone actions and a Translate submenu. Every action sends the draft plus an
instruction (`requirement`) to the main process, which runs `claude -p` and
replaces the draft with the result via a CKEditor-compatible synthetic paste.

## Features

- **✨ Polish**: fix grammar/wording, keep language and meaning
- **`polish:` directive**: a draft line like `polish: make it two sentences`
  becomes an extra instruction and is stripped from the sent text
- **🍩 Formal / 😊 Friendly / ✂ Shorter**: one-click tone rewrites
- **文 Translate ▸**: submenu of target languages from config

## Architecture

```
app/polishInput/
├── index.js   # polish-text IPC handler -> _claudeRunner (execFile claude -p)
└── README.md

app/browser/tools/polishInput.js   # button group, menu, parser, requirements
app/_claudeRunner.js               # shared claude -p runner (120s default timeout)
app/browser/tools/_composeReplace.js  # shared compose-box replacement
```

Exported for unit tests: `parsePolishDirective`, `buildActionRequirement`,
`combineRequirements`, `mergeActionRequirements` (browser tool) and
`buildPrompt`, `DEFAULT_INSTRUCTION` (main process).

## Configuration

```json
{
  "polishTranslateLanguages": ["English", "中文"],
  "aiPrompts": {
    "polish": "Rewrite this Teams message in my voice: ...",
    "actions": {
      "formal": "rewrite in a formal, professional tone",
      "friendly": "rewrite in a warm, friendly tone",
      "shorter": "make it as concise as possible while keeping the meaning",
      "translate": "translate into {language}"
    }
  }
}
```

`polishTranslateLanguages` — languages shown in the Translate submenu (falls
back to the default when empty).

`aiPrompts.polish` replaces the task instruction of the ✨ Polish prompt;
`aiPrompts.actions.*` replace the extra instruction a menu action appends
(`{language}` is substituted in `translate`). Anything unset keeps the
built-in text — `DEFAULT_INSTRUCTION` in `index.js` and `ACTION_REQUIREMENTS`
in the browser tool. The HTML-output rule is appended by the code and is not
configurable: the renderer strips tags outside the `appendSafeHtml` allowlist,
so a prompt that asks for markdown would render as literal text.

Both options are `applyMode: restart` — edit `config.json`, restart, done.
Env: `TFL_CLAUDE_BIN` overrides the `claude` binary.

## IPC Channels

| Channel | Type | Description |
|---------|------|-------------|
| `polish-text` | handle | Rewrite draft text via `claude -p`; payload `{ text, requirement }` |

## How It Works

1. `MutationObserver` re-inserts the button group whenever Teams rebuilds the
   compose toolbar (guarded by the group container id).
2. A click reads the draft (`innerText`), extracts `polish:` directives, and
   merges them with the menu action's requirement (`"; "`-joined).
3. The main process builds a one-shot prompt (minimal-HTML output contract)
   and runs `claude -p` with no shell (`execFile`).
4. The result replaces the draft through a synthetic Ctrl+A + paste — the only
   path that keeps CKEditor's model in sync.

## Gotchas

- The dropdown must stay `position: fixed`, placed at the caret's viewport
  coordinates on open — the Teams toolbar clips `position: absolute` children,
  which presents as "clicking ▾ does nothing".
- Never render model output with `innerHTML`: Teams enforces a Trusted Types
  CSP that makes the assignment throw (see the conversationSummary README).
- Logs must stay shape-only (no draft text) per the PII logging rules.

## Related

- [app/conversationSummary/README.md](../conversationSummary/README.md) — sibling claude-assist feature
- Design spec: `docs/superpowers/specs/2026-07-02-tone-translate-design.md`
