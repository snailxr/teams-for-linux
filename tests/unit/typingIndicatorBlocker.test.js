'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  isTypingIndicatorRequest,
  shouldBlock,
} = require('../../app/typingIndicatorBlocker');

const MESSAGES_URL =
  'https://chat.example.invalid/api/chatsvc/emea/v1/users/ME/conversations/19%3Aabc%40thread.v2/messages';

const TYPING_BODY = {
  messagetype: 'Control/Typing',
  contenttype: 'Application/Message',
  content: '',
};

const request = (body, overrides = {}) => ({
  method: 'POST',
  url: MESSAGES_URL,
  uploadData: [{ bytes: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) }],
  ...overrides,
});

describe('typingIndicatorBlocker', () => {
  it('matches the typing signal posted to the messages endpoint', () => {
    assert.strictEqual(isTypingIndicatorRequest(request(TYPING_BODY)), true);
    assert.strictEqual(shouldBlock(request(TYPING_BODY)), true);
  });

  it('reads a body that Electron delivers in several parts', () => {
    const json = JSON.stringify(TYPING_BODY);
    const uploadData = [
      { bytes: Buffer.from(json.slice(0, 10)) },
      { bytes: Buffer.from(json.slice(10)) },
    ];
    assert.strictEqual(isTypingIndicatorRequest(request(TYPING_BODY, { uploadData })), true);
  });

  it('lets a normal message through, even one that mentions the signal name', () => {
    const message = {
      messagetype: 'RichText/Html',
      contenttype: 'Text',
      content: '<p>what is Control/Typing?</p>',
    };
    assert.strictEqual(isTypingIndicatorRequest(request(message)), false);
    assert.strictEqual(shouldBlock(request(message)), false);
  });

  it('lets other control messages through', () => {
    const clear = { ...TYPING_BODY, messagetype: 'Control/ClearTyping' };
    assert.strictEqual(isTypingIndicatorRequest(request(clear)), false);
  });

  it('ignores a typing-shaped body on any other URL or method', () => {
    const otherUrl = MESSAGES_URL.replace('/messages', '/properties');
    assert.strictEqual(isTypingIndicatorRequest(request(TYPING_BODY, { url: otherUrl })), false);
    assert.strictEqual(
      isTypingIndicatorRequest(request(TYPING_BODY, { url: 'https://example.invalid/messages' })),
      false,
    );
    assert.strictEqual(isTypingIndicatorRequest(request(TYPING_BODY, { method: 'PUT' })), false);
  });

  it('matches when the URL carries a query string', () => {
    assert.strictEqual(
      isTypingIndicatorRequest(request(TYPING_BODY, { url: `${MESSAGES_URL}?x=1` })),
      true,
    );
  });

  it('never blocks when the body cannot be inspected', () => {
    const unreadable = [
      undefined,
      [],
      [{ blobUUID: 'some-blob' }],
      [{ file: '/tmp/upload' }],
    ];
    for (const uploadData of unreadable) {
      assert.strictEqual(isTypingIndicatorRequest(request(TYPING_BODY, { uploadData })), false);
    }
    assert.strictEqual(isTypingIndicatorRequest(request('not json')), false);
    assert.strictEqual(isTypingIndicatorRequest(request('null')), false);
  });

  it('does not parse a body too large to be a typing signal', () => {
    const large = { ...TYPING_BODY, padding: 'x'.repeat(64 * 1024) };
    assert.strictEqual(isTypingIndicatorRequest(request(large)), false);
  });

  it('tolerates malformed request details', () => {
    assert.strictEqual(isTypingIndicatorRequest(undefined), false);
    assert.strictEqual(isTypingIndicatorRequest({}), false);
    assert.strictEqual(isTypingIndicatorRequest({ method: 'POST', url: 'not a url' }), false);
  });
});
