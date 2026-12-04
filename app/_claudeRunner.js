const { execFile } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

// Real `claude -p` runs (CLI startup + generation) regularly take 30-60s+,
// so a short timeout SIGTERMs calls that were about to succeed.
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_BUFFER = 1024 * 1024;

// Skip booting MCP servers on this one-shot call — the user has ~17 global MCP
// servers that otherwise start on every invocation. `--strict-mcp-config` uses
// only the servers from `--mcp-config` (here: none), while leaving settings and
// auth loading untouched (do NOT add `--setting-sources ''` — it disables the
// settings source the packaged app authenticates from, which broke every call).
// `--mcp-config` is variadic, so the argv puts a `--` terminator before the
// prompt or the CLI treats the prompt as a config-file path. Still wrapped in a
// fallback below, so a failure can never break the feature.
const FAST_FLAGS = [
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
];

// Spawn `claude` once with the given argv and resolve trimmed stdout. Runs the
// binary directly (execFile, no shell) so prompt text can never be parsed as
// shell syntax.
function spawnClaude(bin, args, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      { env, timeout: timeoutMs, maxBuffer: MAX_BUFFER },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        const out = String(stdout).trim();
        if (!out) {
          reject(new Error("claude returned empty output"));
          return;
        }
        resolve(out);
      },
    );
    // Close stdin right away: with a non-TTY pipe left open the claude CLI
    // waits ~3s for piped input before it starts working.
    child.stdin?.end();
  });
}

// Run `claude -p <prompt>`. Electron's launch env often lacks ~/.local/bin (the
// common claude CLI install location), so prepend it. TFL_CLAUDE_BIN overrides
// the binary. Tries the fast (startup-skipping) flags first, falls back to a
// plain call if they fail so the feature is never broken by them.
async function runClaude(prompt, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const bin = process.env.TFL_CLAUDE_BIN || "claude";
  const localBin = path.join(os.homedir(), ".local", "bin");
  const env = {
    ...process.env,
    PATH: `${localBin}${path.delimiter}${process.env.PATH || ""}`,
  };
  const startedAt = Date.now();

  try {
    const out = await spawnClaude(
      bin,
      ["-p", ...FAST_FLAGS, "--", prompt],
      env,
      timeoutMs,
    );
    console.info("[CLAUDE_RUNNER] claude -p ok (fast path)", {
      durationMs: Date.now() - startedAt,
      outputChars: out.length,
    });
    return out;
  } catch (fastErr) {
    // Fast path failed. Log the failure mechanics, then retry with a plain
    // call so the feature keeps working.
    console.warn("[CLAUDE_RUNNER] fast path failed; retrying plain", {
      durationMs: Date.now() - startedAt,
      code: fastErr.code,
      signal: fastErr.signal,
      killed: fastErr.killed,
    });

    const plainStartedAt = Date.now();
    try {
      const out = await spawnClaude(bin, ["-p", prompt], env, timeoutMs);
      console.info("[CLAUDE_RUNNER] claude -p ok (plain fallback)", {
        durationMs: Date.now() - plainStartedAt,
        outputChars: out.length,
      });
      return out;
    } catch (plainErr) {
      // Failure mechanics only — never the prompt text or stderr (PII).
      console.error("[CLAUDE_RUNNER] claude -p failed (both paths)", {
        durationMs: Date.now() - startedAt,
        timeoutMs,
        promptChars: prompt.length,
        code: plainErr.code,
        signal: plainErr.signal,
        killed: plainErr.killed,
      });
      throw plainErr;
    }
  }
}

module.exports = { runClaude, DEFAULT_TIMEOUT_MS };
