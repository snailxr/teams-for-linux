/**
 * Typing Indicator Blocker (custom feature)
 *
 * Decides whether an outgoing request is the Teams "is typing" signal, so the
 * main-process webRequest handler can cancel it. Opt-in via the
 * `disableTypingIndicator` config option.
 *
 * Teams posts the signal to the same endpoint as a normal chat message; only
 * the JSON body tells them apart, so the URL alone must never decide.
 */

const LOG_PREFIX = "[TYPING_BLOCK]";

const CONVERSATIONS_PATH = "/users/ME/conversations/";
const MESSAGES_SUFFIX = "/messages";
const TYPING_MESSAGE_TYPE = "Control/Typing";

// A typing signal carries no content. Anything larger is a real message and is
// let through without being parsed.
const MAX_TYPING_BODY_BYTES = 4096;

let loggedBlocked = false;
let loggedUnreadable = false;

function isMessagePostUrl(url) {
  // Cheap substring guard first: this runs for every HTTPS request.
  if (!url?.includes(CONVERSATIONS_PATH)) return false;
  try {
    return new URL(url).pathname.endsWith(MESSAGES_SUFFIX);
  } catch {
    return false;
  }
}

// Electron exposes the body bytes only for in-memory uploads, not for file or
// blob parts.
function isReadable(uploadData) {
  return (
    Array.isArray(uploadData) &&
    uploadData.length > 0 &&
    uploadData.every((part) => part?.bytes)
  );
}

// Returns the body as text, or null when it is too large to be a typing signal.
function readBody(uploadData) {
  const size = uploadData.reduce((total, part) => total + part.bytes.length, 0);
  if (size > MAX_TYPING_BODY_BYTES) return null;
  return Buffer.concat(uploadData.map((part) => Buffer.from(part.bytes))).toString("utf8");
}

function isTypingIndicatorRequest(details) {
  if (details?.method !== "POST" || !isMessagePostUrl(details.url)) return false;

  if (!isReadable(details.uploadData)) {
    // Without this the feature would fail silently if Teams changed how it
    // uploads the body: every message post would pass through unexamined.
    if (!loggedUnreadable) {
      loggedUnreadable = true;
      console.warn(`${LOG_PREFIX} message post without a readable body; typing signals may not be blocked`);
    }
    return false;
  }

  const body = readBody(details.uploadData);
  if (body === null) return false;

  try {
    return JSON.parse(body)?.messagetype === TYPING_MESSAGE_TYPE;
  } catch {
    return false;
  }
}

function shouldBlock(details) {
  if (!isTypingIndicatorRequest(details)) return false;
  // Logged once: Teams repeats the signal for as long as the user types.
  if (!loggedBlocked) {
    loggedBlocked = true;
    console.info(`${LOG_PREFIX} blocking typing indicator requests`);
  }
  return true;
}

module.exports = { isTypingIndicatorRequest, shouldBlock };
