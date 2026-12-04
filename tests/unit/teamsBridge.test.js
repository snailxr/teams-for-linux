'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

// require('electron') outside Electron returns a path string, so `{ app }` is
// undefined — fine, the script builders never touch it (only start() does).
const {
  scrapeScript,
  draftScript,
  sendScript,
  selfScript,
  activityScript,
  unreadFromChats,
} = require('../../app/teamsBridge');

// Every builder emits JS that runs INSIDE the Teams page. A quoting/template
// bug would silently break the feature (or worse, inject), so the check is:
// (1) the emitted code parses as JS, (2) untrusted text can't break out.
const compiles = (code) => {
  new Function(code); // throws SyntaxError if the emitted script is malformed
};

describe('teamsBridge page scripts', () => {
  it('scrapeScript compiles and interpolates the limit', () => {
    compiles(scrapeScript(5));
    assert.match(scrapeScript(5), /LIMIT = 5;/);
  });

  it('scrapeScript defaults a bad limit to 20', () => {
    assert.match(scrapeScript('nope'), /LIMIT = 20;/);
    assert.match(scrapeScript(), /LIMIT = 20;/);
  });

  it('scrapeScript scrolls for history only when all is set', () => {
    compiles(scrapeScript(2000, true));
    assert.match(scrapeScript(2000, true), /sc = scroller\(collect\(\)\)/);
    assert.match(scrapeScript(20), /sc = \(collect\(\), null\)/);
  });

  it('sendScript compiles and targets Send/Post', () => {
    compiles(sendScript());
    assert.match(sendScript(), /send\|post/);
  });

  it('selfScript compiles, uses the passed id, and has nav + channel guards', () => {
    const uid = '00000000-0000-0000-0000-000000000000';
    const code = selfScript(uid, 'hi self');
    compiles(code);
    assert.match(code, /chatWithUsers/);
    assert.match(code, /subject/i); // channel-composer guard present
    assert.match(code, /did not change/); // navigation no-op guard present
    assert.ok(code.includes('8:orgid:' + uid)); // id passed in, not re-derived
    assert.ok(!code.includes('localStorage')); // no longer scrapes the id here
    assert.ok(code.includes(JSON.stringify('hi self'))); // text safely encoded
  });

  it('draftScript compiles and JSON-encodes the text (no break-out)', () => {
    // Text laden with quotes, newlines, backslashes, and a fake script close.
    const nasty = 'he said "hi"\n\'x\' \\ end </script>';
    const code = draftScript(nasty);
    compiles(code); // if the text weren't safely encoded, this throws
    // The literal must appear exactly as JSON.stringify produced it.
    assert.ok(code.includes(JSON.stringify(nasty)));
    // And the raw newline must NOT sit unescaped inside the source string.
    assert.ok(!code.includes('"hi"\n\'x\''));
  });

  it('activityScript compiles and returns a diagnostic shape', () => {
    const code = activityScript();
    compiles(code);
    assert.match(code, /activ/i);
    assert.match(code, /debug/);
  });
});

describe('unreadFromChats', () => {
  const chat = (over) => ({
    id: 'c1',
    topic: 'T',
    lastMessagePreview: { createdDateTime: '2026-07-10T10:00:00Z', from: { user: { displayName: 'A' } }, body: { content: 'hi' } },
    viewpoint: { lastMessageReadDateTime: '2026-07-10T09:00:00Z' },
    ...over,
  });

  it('flags a chat whose last message is newer than the read time', () => {
    const out = unreadFromChats([chat()]);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].from, 'A');
    assert.strictEqual(out[0].preview, 'hi');
  });

  it('skips a chat already read up to its last message', () => {
    const out = unreadFromChats([chat({ viewpoint: { lastMessageReadDateTime: '2026-07-10T11:00:00Z' } })]);
    assert.strictEqual(out.length, 0);
  });

  it('treats a chat with no viewpoint as unread, and strips HTML from preview', () => {
    const out = unreadFromChats([chat({ viewpoint: undefined, lastMessagePreview: { createdDateTime: '2026-07-10T10:00:00Z', body: { content: '<p>hey <b>you</b></p>' } } })]);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].preview, 'hey you');
  });

  it('skips chats with no last message, and tolerates empty input', () => {
    assert.strictEqual(unreadFromChats([chat({ lastMessagePreview: undefined })]).length, 0);
    assert.strictEqual(unreadFromChats([]).length, 0);
    assert.strictEqual(unreadFromChats(undefined).length, 0);
  });
});
