# Typing Indicator Blocker

Custom feature. Stops Teams from telling other people that you are typing.
Off by default; enable it in `config.json` and restart:

```json
{ "disableTypingIndicator": true }
```

You still see when other people type.

## How it works

Teams sends the "is typing" signal as an HTTP request whenever the compose box
content changes — real key presses and the synthetic paste used by Polish,
Draft reply and the Teams Bridge alike. The request goes to the same endpoint
as a normal chat message:

```text
POST …/v1/users/ME/conversations/{conversation id}/messages
{"messagetype":"Control/Typing","contenttype":"Application/Message","content":""}
```

`isTypingIndicatorRequest()` matches on the URL shape **and** the `messagetype`
in the JSON body, and `onBeforeRequestHandler` in `app/mainAppWindow/index.js`
cancels the request when it matches. The URL alone is never enough: cancelling
by URL would also stop every message from being sent.

The check lives in the main process because Teams sends the request from a Web
Worker, which a script injected into the page cannot reach.

## Limits

- It depends on the Teams chat service protocol. If Microsoft changes the
  signal, other people see the typing indicator again; sending and receiving
  messages is not affected.
- When a message post arrives without a readable body, the request is let
  through and one `[TYPING_BLOCK]` warning is logged.

## Files

```text
app/typingIndicatorBlocker/index.js        # request matcher
tests/unit/typingIndicatorBlocker.test.js  # matcher unit tests
```
