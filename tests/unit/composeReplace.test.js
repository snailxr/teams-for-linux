'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  appendSafeHtml,
  htmlToPlain,
  isSendOrPostButton,
  findVisibleCompose,
  findVisibleComposes,
  findAnchorForCompose,
} = require('../../app/browser/tools/_composeReplace');

// Minimal stand-in for a button: only the accessors isSendOrPostButton reads.
function fakeButton({ aria, title, text } = {}) {
  return {
    getAttribute: (n) => (n === 'aria-label' ? aria ?? null : null),
    title: title || '',
    textContent: text || '',
  };
}

// Minimal stand-in for the DOM: appendSafeHtml builds nodes via
// parent.ownerDocument, so a fake document with createElement/createTextNode
// is enough to observe the exact tree it constructs.
function fakeRoot() {
  const doc = {
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      children: [],
      appendChild(child) {
        this.children.push(child);
      },
    }),
    createTextNode: (text) => ({ text }),
  };
  return {
    tagName: '#ROOT',
    ownerDocument: doc,
    children: [],
    appendChild(child) {
      this.children.push(child);
    },
  };
}

// Serialize the fake tree back to an HTML-ish string for terse assertions.
// Text nodes serialize verbatim — if markup shows up inside one, it stayed
// inert text (never became an element).
function serialize(node) {
  if (node.text !== undefined) return node.text;
  const inner = node.children.map(serialize).join('');
  const tag = node.tagName.toLowerCase();
  if (tag === '#root') return inner;
  if (tag === 'br') return '<br>';
  return `<${tag}>${inner}</${tag}>`;
}

function render(html) {
  const root = fakeRoot();
  appendSafeHtml(root, html);
  return { root, out: serialize(root) };
}

describe('appendSafeHtml', () => {
  it('renders allowed formatting tags as elements so section headers render bold', () => {
    const { out } = render('<b>Summary</b><br>a point<br><b>Decisions</b><br>None');
    assert.strictEqual(out, '<b>Summary</b><br>a point<br><b>Decisions</b><br>None');
  });

  it('renders allowed list tags as nested elements', () => {
    const { root, out } = render('<ul><li>one</li><li>two</li></ul>');
    assert.strictEqual(out, '<ul><li>one</li><li>two</li></ul>');
    const ul = root.children[0];
    assert.strictEqual(ul.tagName, 'UL');
    assert.strictEqual(ul.children.length, 2);
    assert.strictEqual(ul.children[0].tagName, 'LI');
  });

  it('normalizes self-closing and mixed-case allowed tags', () => {
    assert.strictEqual(render('a<BR/>b').out, 'a<br>b');
    assert.strictEqual(render('<B>hi</B>').out, '<b>hi</b>');
  });

  it('keeps a <script> tag as inert text, never an element', () => {
    const { root, out } = render('<script>alert(1)</script>');
    assert.strictEqual(root.children.length, 1);
    assert.strictEqual(root.children[0].text, '<script>alert(1)</script>');
    assert.strictEqual(out, '<script>alert(1)</script>'); // one text node, no elements
  });

  it('keeps an <img onerror> injection as inert text', () => {
    const { root } = render('<img src=x onerror="alert(1)">');
    assert.strictEqual(root.children.length, 1);
    assert.ok(root.children[0].text.startsWith('<img'));
  });

  it('does not treat a safe tag name that carries attributes as an element', () => {
    // <b onclick=...> must stay text — only the bare <b> becomes an element.
    const { root } = render('<b onclick="steal()">x</b>');
    assert.strictEqual(root.children[0].text, '<b onclick="steal()">x');
    assert.ok(!root.children.some((c) => c.tagName === 'B'));
  });

  it('decodes basic entities in text so &amp; displays as &', () => {
    const { root } = render('Tom &amp; Jerry');
    assert.strictEqual(root.children[0].text, 'Tom & Jerry');
  });

  it('decodes &lt;/&gt; into literal angle brackets as text, not elements', () => {
    const { root } = render('a &lt;b&gt; c');
    assert.strictEqual(root.children.length, 1);
    assert.strictEqual(root.children[0].text, 'a <b> c');
  });

  it('leaves plain text unchanged', () => {
    const { root } = render('just text');
    assert.strictEqual(root.children[0].text, 'just text');
  });

  it('survives an unmatched closing tag without crashing or mis-nesting', () => {
    const { out } = render('</li>hello<b>x</b>');
    assert.strictEqual(out, 'hello<b>x</b>');
  });
});

describe('isSendOrPostButton', () => {
  it('matches the chat Send button (aria-label)', () => {
    assert.ok(isSendOrPostButton(fakeButton({ aria: 'Send' })));
  });

  it('matches the channel Post button by visible text', () => {
    assert.ok(isSendOrPostButton(fakeButton({ text: 'Post' })));
  });

  it('does NOT match a "Posts" nav tab (\\b guards the suffix)', () => {
    assert.ok(!isSendOrPostButton(fakeButton({ aria: 'Posts' })));
    assert.ok(!isSendOrPostButton(fakeButton({ text: 'Posts' })));
  });

  it('does NOT match other toolbar buttons', () => {
    assert.ok(!isSendOrPostButton(fakeButton({ aria: 'Bold' })));
    assert.ok(!isSendOrPostButton(fakeButton({ aria: 'Attach file' })));
    assert.ok(!isSendOrPostButton(fakeButton({ text: 'Repost' })));
  });

  it('prefers aria-label over text and handles missing element', () => {
    assert.ok(isSendOrPostButton(fakeButton({ aria: 'Post message', text: 'x' })));
    assert.ok(!isSendOrPostButton(null));
  });
});

describe('htmlToPlain', () => {
  it('flattens list items to bullet lines', () => {
    assert.strictEqual(htmlToPlain('<ul><li>a</li><li>b</li></ul>'), '• a\n• b');
  });

  it('strips tags and collapses excess blank lines', () => {
    assert.strictEqual(htmlToPlain('<b>Summary</b><br><br><br>done'), 'Summary\n\ndone');
  });
});


// --- anchor selection ---------------------------------------------------
// A channel Posts view holds several composers at once: the open "new post"
// box plus any inline thread replies, all laid out. The fakes below model that.
// `rects: 0` stands for display:none / detached (getClientRects() empty).
function fakeEl({ rects = 1, aria, title, text, children = [], parent } = {}) {
  const el = {
    getClientRects: () => new Array(rects).fill({}),
    getAttribute: (n) => (n === 'aria-label' ? aria ?? null : null),
    title: title || '',
    textContent: text || '',
    children,
    parentElement: parent ?? null,
    querySelectorAll: () => children,
  };
  for (const c of children) c.parentElement = el;
  return el;
}

// Minimal document: maps each selector to the nodes it matches, in DOM order.
function fakeDoc(matches) {
  return { querySelectorAll: (sel) => matches[sel] || [] };
}

const COMPOSE_SELS = ['div[id^="new-message-"]', '.ck-editor__editable'];

describe('findVisibleComposes', () => {
  it('returns EVERY open composer, not just the first', () => {
    const reply = fakeEl();
    const newPost = fakeEl();
    const doc = fakeDoc({ 'div[id^="new-message-"]': [reply, newPost] });
    assert.deepStrictEqual(findVisibleComposes(COMPOSE_SELS, doc), [reply, newPost]);
  });

  it('skips a composer Teams left mounted but not laid out', () => {
    const shown = fakeEl();
    const doc = fakeDoc({ 'div[id^="new-message-"]': [fakeEl({ rects: 0 }), shown] });
    assert.deepStrictEqual(findVisibleComposes(COMPOSE_SELS, doc), [shown]);
  });

  it('falls through to the next selector when the first matches nothing visible', () => {
    const shown = fakeEl();
    const doc = fakeDoc({
      'div[id^="new-message-"]': [fakeEl({ rects: 0 })],
      '.ck-editor__editable': [shown],
    });
    assert.deepStrictEqual(findVisibleComposes(COMPOSE_SELS, doc), [shown]);
  });

  it('returns [] when nothing matches', () => {
    assert.deepStrictEqual(findVisibleComposes(COMPOSE_SELS, fakeDoc({})), []);
    assert.strictEqual(findVisibleCompose(COMPOSE_SELS, fakeDoc({})), null);
  });
});

describe('findAnchorForCompose', () => {
  it('anchors a channel composer to its own Post button', () => {
    const post = fakeEl({ text: 'Post' });
    const bar = fakeEl({ children: [fakeEl({ text: 'Bold' }), post] });
    assert.strictEqual(findAnchorForCompose(fakeEl({ parent: bar })), post);
  });

  it('anchors a chat composer to its own Send button', () => {
    const send = fakeEl({ aria: 'Send (Ctrl+Enter)' });
    const bar = fakeEl({ children: [send] });
    assert.strictEqual(findAnchorForCompose(fakeEl({ parent: bar })), send);
  });

  // The bug this replaced: a reply composer's Send button, matched
  // document-wide, stole the anchor from the new-post composer next to it.
  it('never reaches a sibling composer\'s send button', () => {
    const replySend = fakeEl({ aria: 'Send (Ctrl+Enter)' });
    fakeEl({ children: [fakeEl({ parent: null }), replySend] }); // separate subtree
    const postBtn = fakeEl({ text: 'Post' });
    const newPostBar = fakeEl({ children: [postBtn] });
    assert.strictEqual(findAnchorForCompose(fakeEl({ parent: newPostBar })), postBtn);
  });

  it('ignores a Send/Post button that is not laid out', () => {
    const bar = fakeEl({ children: [fakeEl({ rects: 0, text: 'Post' })] });
    assert.strictEqual(findAnchorForCompose(fakeEl({ parent: bar })), null);
  });

  it('gives up rather than walking out to unrelated chrome', () => {
    let node = fakeEl({ children: [fakeEl({ text: 'Post' })] });
    for (let i = 0; i < 12; i++) node = fakeEl({ children: [node] });
    const compose = fakeEl({ parent: fakeEl() });
    assert.strictEqual(findAnchorForCompose(compose), null);
  });

  it('handles a composer with no parent', () => {
    assert.strictEqual(findAnchorForCompose(null), null);
  });
});
