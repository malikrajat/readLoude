// Behaviour tests for content.js, the script that runs inside pages.
// The browser is replaced by the fake DOM in test/helpers, but the real
// content.js and lib/core.js are loaded, so the message protocol, the
// highlight path and the timer handling are genuinely exercised.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createContentHarness, PAGE_TEXT } = require('./helpers/harness');

const LONG_ARTICLE =
  'Sentence one is here. ' + 'Another readable sentence. '.repeat(12) + 'And the end.';

/** Starts a reading and lets the queued speech actually begin. */
function read(harness, selection) {
  if (selection !== undefined) harness.select(selection);
  const result = harness.send({ action: 'read', settings: {} });
  harness.flush();
  return result;
}

describe('content script — messaging', () => {
  it('answers a status request', () => {
    const harness = createContentHarness();
    const { response, handled } = harness.send({ action: 'getStatus' });
    assert.equal(handled, true);
    assert.equal(response.isReading, false);
    assert.equal(response.isPaused, false);
  });

  it('ignores messages that are not objects', () => {
    const harness = createContentHarness();
    const listener = (message) => harness.send(message).handled;
    assert.equal(listener(null), false);
    assert.equal(listener(undefined), false);
    assert.equal(listener('read'), false);
    assert.equal(listener(42), false);
  });

  it('ignores unknown actions', () => {
    const harness = createContentHarness();
    assert.equal(harness.send({ action: 'not-an-action' }).handled, false);
  });

  it('reports an error instead of throwing when something goes wrong', () => {
    const harness = createContentHarness();
    const { response } = harness.send({ action: 'read', settings: null });
    assert.equal(response.success, false);
    assert.equal(typeof response.error, 'string');
  });
});

describe('content script — starting a reading', () => {
  it('reports no-text when nothing is selected and there is no article', () => {
    const harness = createContentHarness();
    harness.useNoArticle();
    harness.clearSelection();
    const { response } = harness.send({ action: 'read', settings: {} });
    assert.equal(response.success, false);
    assert.equal(response.error, 'no-text');
  });

  it('treats a whitespace-only selection as empty', () => {
    const harness = createContentHarness();
    harness.useNoArticle();
    harness.select('   \n\t ');
    const { response } = harness.send({ action: 'read', settings: {} });
    assert.equal(response.error, 'no-text');
  });

  it('reads a single character', () => {
    const harness = createContentHarness();
    const { response } = read(harness, 'a');
    assert.equal(response.success, true);
    assert.deepEqual(harness.spoken, ['a']);
  });

  it('speaks the selected text and applies the settings', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    const { response } = harness.send({
      action: 'read',
      settings: { rate: 1.5, pitch: 0.75, voice: 'Test Voice' }
    });
    harness.flush();

    assert.equal(response.success, true);
    assert.deepEqual(harness.spoken, [PAGE_TEXT]);

    const utterance = harness.lastUtterance();
    assert.equal(utterance.rate, 1.5);
    assert.equal(utterance.pitch, 0.75);
    assert.equal(utterance.voice.name, 'Test Voice');
  });

  it('clamps a rate that Chrome would reject', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: { rate: 99, pitch: 'abc' } });
    harness.flush();

    const utterance = harness.lastUtterance();
    assert.equal(utterance.rate, 2);
    assert.equal(utterance.pitch, 1);
  });

  it('keeps working when the requested voice is not installed', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    const { response } = read(harness, undefined);
    harness.send({ action: 'stop' });

    const harness2 = createContentHarness();
    harness2.select(PAGE_TEXT);
    const second = harness2.send({ action: 'read', settings: { voice: 'Gone Voice' } });
    harness2.flush();

    assert.equal(response.success, true);
    assert.equal(second.response.success, true);
    assert.equal(harness2.lastUtterance().voice, null);
    assert.ok(
      harness2.logs.warn.some((line) => line.includes('not available')),
      'expected a warning about the missing voice'
    );
  });

  it('detects the main article when nothing is selected', () => {
    const harness = createContentHarness();
    harness.useArticle(LONG_ARTICLE);
    harness.clearSelection();
    const { response } = read(harness);

    assert.equal(response.success, true);
    assert.equal(harness.spoken[0], LONG_ARTICLE.trim());
  });

  it('waits for the voice list and then starts', () => {
    const harness = createContentHarness();
    harness.setVoices([]);
    harness.select(PAGE_TEXT);

    harness.send({ action: 'read', settings: {} });
    assert.deepEqual(harness.spoken, [], 'nothing should be spoken yet');

    harness.setVoices([{ name: 'Test Voice', lang: 'en-US', localService: true }]);
    harness.emitVoicesChanged();
    harness.flush();

    assert.deepEqual(harness.spoken, [PAGE_TEXT]);
    assert.equal((harness.voiceListeners.voiceschanged || []).length, 0, 'listener is removed');
  });

  it('starts anyway when the voice list never arrives', () => {
    const harness = createContentHarness();
    harness.setVoices([]);
    harness.select(PAGE_TEXT);

    harness.send({ action: 'read', settings: {} });
    assert.deepEqual(harness.spoken, []);

    harness.flush();
    assert.deepEqual(harness.spoken, [PAGE_TEXT]);
  });

  it('refuses to read without a selection when the page has no article', () => {
    const harness = createContentHarness();
    harness.useNoArticle();
    harness.clearSelection();
    const { response } = read(harness);

    assert.equal(response.success, false);
    assert.deepEqual(harness.spoken, []);
  });
});

describe('content script — pause, resume, stop', () => {
  it('reports the reading state', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);

    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, true);
    assert.equal(harness.send({ action: 'pause' }).response.success, true);
    assert.equal(harness.send({ action: 'getStatus' }).response.isPaused, true);
    assert.equal(harness.send({ action: 'resume' }).response.success, true);
    assert.equal(harness.send({ action: 'getStatus' }).response.isPaused, false);
    assert.equal(harness.speechSynthesis.paused, false);
  });

  it('is a no-op to pause or resume when nothing is playing', () => {
    const harness = createContentHarness();
    assert.equal(harness.send({ action: 'pause' }).response.success, false);
    assert.equal(harness.send({ action: 'resume' }).response.success, false);
    assert.equal(harness.send({ action: 'stop' }).response.success, true);
  });

  it('clears timers and page changes when stopped', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    assert.equal(harness.timers.intervals.length, 1);

    harness.send({ action: 'stop' });

    assert.equal(harness.timers.intervals.length, 0, 'no interval may survive');
    assert.equal(harness.marker(), null, 'the hidden marker is removed');
    assert.equal(harness.highlight(), null, 'the highlight is removed');
    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, false);
  });

  it('adds exactly one keep-alive interval per reading', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    read(harness, 'A second selection to read aloud.');

    assert.equal(harness.timers.intervals.length, 1);
    assert.equal(harness.spoken.length, 2);
  });

  it('does not nudge the speech engine while paused', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.send({ action: 'pause' });

    harness.timers.runIntervals();

    assert.equal(harness.speechSynthesis.paused, true, 'the interval must not resume by itself');
  });

  it('stops and cleans up when the page is unloaded', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    assert.equal(typeof harness.windowListeners.pagehide, 'function');

    harness.unloadPage();

    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, false);
  });
});

describe('content script — highlighting', () => {
  it('draws a highlight for the word being spoken', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: {} });
    harness.flush(200); // speech has started, the 2 s boundary check has not run
    assert.equal(harness.highlight(), null, 'nothing is highlighted before the first word');

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.notEqual(harness.highlight(), null);
  });

  it('ignores whitespace-only boundary events', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    const first = harness.highlight();

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 5, charLength: 1 });

    assert.equal(harness.highlight(), first, 'the box must not be redrawn for a space');
  });

  it('ignores boundary events past the end of the text', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    const first = harness.highlight();

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 99999, charLength: 5 });

    assert.equal(harness.highlight(), first);
  });

  it('treats a missing charLength as one character', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 0 });

    assert.notEqual(harness.highlight(), null);
  });

  it('does not redraw for text that is not on the page', () => {
    const harness = createContentHarness();
    read(harness, 'This sentence is not present in the document.');
    const fallback = harness.highlight();
    assert.notEqual(fallback, null, 'the fallback box is painted when no boundaries arrive');

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 0, charLength: 4 });

    assert.equal(harness.highlight(), fallback);
    assert.equal(
      harness.send({ action: 'getStatus' }).response.isReading,
      true,
      'playback continues'
    );
  });

  it('paints a fallback box for voices without boundary events', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);

    // flush() already ran the 2 second boundary check, which found no events.
    assert.notEqual(harness.highlight(), null);
  });

  it('removes the highlight and the marker when the reading ends', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 0, charLength: 5 });
    assert.notEqual(harness.highlight(), null);
    assert.notEqual(harness.marker(), null);

    harness.lastUtterance().onend();

    assert.equal(harness.highlight(), null);
    assert.equal(harness.marker(), null);
    assert.equal(harness.logs.warn.length, 0, 'no warnings on a normal finish');
  });
});

describe('content script — already-read highlighting', () => {
  it('tints only the text before the word being spoken', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    assert.equal(harness.readHighlight(), null, 'nothing is read before the first word');

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    const ranges = harness.readHighlightRanges();
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].startNode, harness.pageTextNode);
    assert.equal(ranges[0].startOffset, 0);
    assert.equal(ranges[0].endNode, harness.pageTextNode);
    assert.equal(ranges[0].endOffset, 6);
    assert.notEqual(harness.highlight(), null, 'the current word keeps its own highlight');
  });

  it('extends the tint word by word with one range per text node', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    const utterance = harness.lastUtterance();
    utterance.onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    utterance.onboundary({ name: 'word', charIndex: 12, charLength: 4 });

    const ranges = harness.readHighlightRanges();
    assert.equal(ranges.length, 1, 'a growing text node reuses its range');
    assert.equal(ranges[0].endOffset, 12);
  });

  it('clears the tint on stop, finish and speech errors', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    assert.notEqual(harness.readHighlight(), null);

    harness.send({ action: 'stop' });
    assert.equal(harness.readHighlight(), null);
    assert.equal(harness.readHighlightRanges().length, 0);

    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    harness.lastUtterance().onend();
    assert.equal(harness.readHighlight(), null);

    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    harness.lastUtterance().onerror({ error: 'network' });
    assert.equal(harness.readHighlight(), null);
  });

  it('grows the tint on a forward skip and shrinks it on a backward skip', () => {
    const text = 'First sentence here. Second one! Third?';
    const harness = createContentHarness();
    harness.useText(text);
    const { response } = read(harness);
    assert.equal(response.success, true);

    const second = text.indexOf('Second');
    const third = text.indexOf('Third');
    harness.lastUtterance().onboundary({ name: 'word', charIndex: second, charLength: 6 });
    assert.equal(harness.readHighlightRanges()[0].endOffset, second);

    harness.send({ action: 'skip', unit: 'sentence', direction: 1 });
    harness.flush(200);
    assert.equal(harness.readHighlightRanges()[0].endOffset, third);

    harness.send({ action: 'skip', unit: 'sentence', direction: -1 });
    harness.flush(200);
    assert.equal(harness.readHighlightRanges()[0].endOffset, second);
  });

  it('tints code and caption text while leaving media and the DOM untouched', () => {
    const harness = createContentHarness();
    const page = harness.useMixedMediaPage();
    read(harness);

    const wordStart = page.text.indexOf('text.');
    harness.lastUtterance().onboundary({
      name: 'word',
      charIndex: wordStart,
      charLength: 5
    });

    const ranges = harness.readHighlightRanges();
    assert.equal(ranges.length, 3, 'one range per readable text node');
    assert.equal(ranges[0].startNode, page.intro);
    assert.equal(ranges[0].startOffset, 0);
    assert.equal(ranges[0].endOffset, page.intro.textContent.length);
    assert.equal(ranges[1].startNode, page.codeText);
    assert.equal(ranges[1].startOffset, 0);
    assert.equal(ranges[1].endOffset, page.codeText.textContent.length);
    assert.equal(ranges[2].startNode, page.captionText);
    assert.equal(ranges[2].startOffset, 0);
    assert.equal(ranges[2].endOffset, page.captionText.textContent.indexOf('text.'));

    // Images, video and code blocks are not wrapped or restructured.
    assert.equal(page.image.parentNode, page.figure);
    assert.equal(page.video.parentNode, page.root);
    assert.equal(page.paragraph.children.length, 1);
    assert.equal(page.code.children.length, 1);
    assert.equal(page.figure.children.length, 2);
  });

  it('draws no already-read tint when highlighting is off', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: { highlight: 'off' } });
    harness.flush(200);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.equal(harness.readHighlight(), null);
  });

  it('does not tint form-field text or text with no map on the page', () => {
    const fieldHarness = createContentHarness();
    fieldHarness.setActiveElement({
      tagName: 'TEXTAREA',
      value: 'Typed words here',
      selectionStart: 0,
      selectionEnd: 5
    });
    read(fieldHarness);
    fieldHarness.lastUtterance().onboundary({ name: 'word', charIndex: 0, charLength: 5 });
    assert.equal(fieldHarness.readHighlight(), null);

    const missingHarness = createContentHarness();
    read(missingHarness, 'This sentence is not present in the document.');
    missingHarness.lastUtterance().onboundary({ name: 'word', charIndex: 0, charLength: 4 });
    assert.equal(missingHarness.readHighlight(), null);
  });

  it('shows the saved part as already read when resuming an article', () => {
    const harness = createContentHarness();
    harness.useArticle(LONG_ARTICLE);
    harness.clearSelection();
    harness.send({ action: 'read', settings: {}, resumeFrom: 20 });

    const ranges = harness.readHighlightRanges();
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].startOffset, 0);
    assert.equal(ranges[0].endOffset, 20);
  });

  it('uses a light tint on a dark page instead of the invisible default', () => {
    const harness = createContentHarness();
    harness.setComputedStyle(harness.paragraph, {
      color: 'rgb(248, 250, 252)',
      backgroundColor: 'rgb(0, 0, 0)'
    });
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.deepEqual(harness.readHighlightNames(), ['read-aloud-read-light']);
    assert.equal(harness.readHighlightRanges('read-aloud-read-light').length, 1);
    assert.equal(harness.readHighlight('read-aloud-read'), null);
  });

  it('reads gradient stops and picks a tint that stays visible across them', () => {
    const harness = createContentHarness();
    harness.setComputedStyle(harness.paragraph, {
      color: 'rgb(255, 255, 255)',
      backgroundImage: 'linear-gradient(rgb(0, 0, 0), rgb(30, 58, 138))'
    });
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.ok(harness.readHighlightNames().includes('read-aloud-read-light'));
    const ranges = harness.readHighlightRanges('read-aloud-read-light');
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].endOffset, 6);
  });

  it('uses a deeper tint when the page is close to the default highlight colour', () => {
    const harness = createContentHarness();
    harness.setComputedStyle(harness.paragraph, {
      color: 'rgb(255, 255, 255)',
      backgroundColor: 'rgb(100, 116, 139)'
    });
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.deepEqual(harness.readHighlightNames(), ['read-aloud-read-deep']);
    assert.equal(harness.readHighlightRanges('read-aloud-read-deep').length, 1);
  });

  it('falls back to an underlined tint when no colour tint is safe', () => {
    const harness = createContentHarness();
    harness.setComputedStyle(harness.paragraph, {
      color: 'rgb(156, 163, 175)',
      backgroundColor: 'rgb(75, 85, 99)'
    });
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.deepEqual(harness.readHighlightNames(), ['read-aloud-read-underline']);
    assert.equal(harness.readHighlightRanges('read-aloud-read-underline').length, 1);

    const imageHarness = createContentHarness();
    imageHarness.setComputedStyle(imageHarness.paragraph, {
      color: 'rgb(15, 23, 42)',
      backgroundImage: 'url("hero.png")'
    });
    read(imageHarness, PAGE_TEXT);
    imageHarness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    assert.ok(imageHarness.readHighlightNames().includes('read-aloud-read-underline'));
  });

  it('uses different tints for text blocks on different backgrounds', () => {
    const harness = createContentHarness();
    const page = harness.useMixedMediaPage();
    harness.setComputedStyle(page.paragraph, {
      color: 'rgb(15, 23, 42)',
      backgroundColor: 'rgb(255, 255, 255)'
    });
    harness.setComputedStyle(page.code, {
      color: 'rgb(248, 250, 252)',
      backgroundColor: 'rgb(15, 23, 42)'
    });
    read(harness);

    const wordStart = page.text.indexOf('text.');
    harness.lastUtterance().onboundary({
      name: 'word',
      charIndex: wordStart,
      charLength: 5
    });

    assert.deepEqual(harness.readHighlightNames().sort(), [
      'read-aloud-read',
      'read-aloud-read-light'
    ]);
    assert.equal(harness.readHighlightRanges('read-aloud-read').length, 2);
    assert.equal(harness.readHighlightRanges('read-aloud-read-light').length, 1);
  });
});

describe('content script — lifecycle', () => {
  it('ignores events from an utterance that was replaced', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    const first = harness.lastUtterance();

    read(harness, 'A second reading replaces the first.');
    const completions = harness.messages.filter(
      (message) => message.action === 'readingComplete'
    ).length;

    first.onend();
    first.onerror({ error: 'interrupted' });

    assert.equal(
      harness.messages.filter((message) => message.action === 'readingComplete').length,
      completions,
      'the replaced utterance must not report completion'
    );
    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, true);
  });

  it('tells the popup when a reading finishes', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);

    harness.lastUtterance().onend();

    assert.ok(harness.messages.some((message) => message.action === 'readingComplete'));
    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, false);
  });

  it('stays quiet when the extension context is gone', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.invalidateExtensionContext();
    const before = harness.messages.length;

    harness.lastUtterance().onend();

    assert.equal(harness.messages.length, before);
  });

  it('shows an on-page message when speech fails and stops reading', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);

    harness.lastUtterance().onerror({ error: 'network' });

    assert.notEqual(harness.toast(), null);
    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, false);
    assert.equal(harness.timers.intervals.length, 0);
  });

  it('removes the on-page message after its timeout', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onerror({ error: 'audio-busy' });
    assert.notEqual(harness.toast(), null);

    harness.flush();

    assert.equal(harness.toast(), null);
  });

  it('treats a user cancellation as normal', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);

    harness.lastUtterance().onerror({ error: 'interrupted' });

    assert.equal(harness.toast(), null, 'no message for an expected stop');
  });

  it('survives a speech error without an error code', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onerror({});
    assert.notEqual(harness.toast(), null);
  });
});

describe('content script — tab visibility', () => {
  it('pauses when the tab is hidden and resumes when it returns', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);

    harness.setHidden(true);
    assert.equal(harness.speechSynthesis.paused, true);
    assert.equal(harness.send({ action: 'getStatus' }).response.isPaused, true);

    harness.setHidden(false);
    assert.equal(harness.speechSynthesis.paused, false);
  });

  it('keeps a pause the user asked for across a tab switch', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.send({ action: 'pause' });

    harness.setHidden(true);
    harness.setHidden(false);

    assert.equal(harness.speechSynthesis.paused, true);
  });

  it('does nothing when the tab becomes visible without an automatic pause', () => {
    const harness = createContentHarness();
    harness.setHidden(false);
    assert.equal(harness.speechSynthesis.paused, false);
  });
});

describe('content script — repeated text on the page', () => {
  const REPEATED = 'The same sentence appears three times on this page.';

  it('highlights the copy that was selected, not an earlier one', () => {
    const harness = createContentHarness();
    const nodes = harness.useRepeatedPage(REPEATED);

    harness.send({ action: 'read', settings: {} });
    harness.flush(200);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 4, charLength: 4 });

    const range = harness.lastHighlightRange();
    assert.ok(range, 'a highlight range should have been created');
    assert.equal(range.startNode, nodes.middle, 'the middle copy is the one that was selected');
    assert.notEqual(range.startNode, nodes.first);
    assert.notEqual(range.startNode, nodes.last);
  });

  it('stays on the selected copy for later words too', () => {
    const harness = createContentHarness();
    const nodes = harness.useRepeatedPage(REPEATED);

    harness.send({ action: 'read', settings: {} });
    harness.flush(200);

    // Walk through several words, as the boundary events would.
    [0, 4, 9, 18, 25, 32].forEach((charIndex) => {
      harness.lastUtterance().onboundary({ name: 'word', charIndex: charIndex, charLength: 4 });
      const range = harness.lastHighlightRange();
      assert.equal(
        range.startNode,
        nodes.middle,
        'word at ' + charIndex + ' moved to another copy of the text'
      );
    });
  });

  it('maps a word that is split across inline markup', () => {
    const harness = createContentHarness();
    // "Hello world again" with the word "world" split between two nodes.
    const nodes = harness.useInlinePage(['Hello wor', 'ld again']);

    harness.send({ action: 'read', settings: {} });
    harness.flush(200);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    const range = harness.lastHighlightRange();
    assert.ok(range, 'a highlight range should have been created');
    assert.equal(range.startNode, nodes[0]);
    assert.equal(range.startOffset, 6);
    assert.equal(range.endNode, nodes[1]);
    assert.equal(range.endOffset, 2);
  });
});

describe('content script — following the spoken word', () => {
  const belowTheFold = { left: 10, top: 900, bottom: 930, width: 60, height: 30 };

  function startReading(harness) {
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: {} });
    harness.flush(200);
  }

  it('scrolls down once when the word is below the viewport', () => {
    const harness = createContentHarness();
    startReading(harness);
    harness.setHighlightRect(belowTheFold);

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.equal(harness.scrollCalls.length, 1);
    assert.equal(harness.scrollCalls[0].top, 900 - 800 * 0.35);
    assert.equal(harness.scrollCalls[0].behavior, 'smooth');
  });

  it('does not scroll again while the words stay visible', () => {
    const harness = createContentHarness();
    startReading(harness);
    harness.setHighlightRect(belowTheFold);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    assert.equal(harness.scrollCalls.length, 1);

    // The next words are inside the viewport after that scroll.
    harness.setHighlightRect({ left: 10, top: 300, bottom: 330, width: 60, height: 30 });
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 0, charLength: 5 });
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.equal(harness.scrollCalls.length, 1, 'visible words must not move the page');
  });

  it('does not scroll twice towards the same place', () => {
    const harness = createContentHarness();
    startReading(harness);
    harness.setHighlightRect(belowTheFold);

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 0, charLength: 5 });

    assert.equal(harness.scrollCalls.length, 1, 'the animation is still running');
  });

  it('never scrolls up for a word that is merely near the top', () => {
    const harness = createContentHarness();
    startReading(harness);
    harness.setScrollY(2000);
    harness.setHighlightRect({ left: 10, top: 40, bottom: 70, width: 60, height: 30 });

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.equal(harness.scrollCalls.length, 0);
  });

  it('catches up when the word is completely above the viewport', () => {
    const harness = createContentHarness();
    startReading(harness);
    harness.setScrollY(2000);
    harness.setHighlightRect({ left: 10, top: -200, bottom: -170, width: 60, height: 30 });

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.equal(harness.scrollCalls.length, 1);
    assert.equal(harness.scrollCalls[0].top, 2000 - 200 - 800 * 0.35);
  });

  it('scrolls instantly when the user prefers reduced motion', () => {
    const harness = createContentHarness();
    startReading(harness);
    harness.setReducedMotion(true);
    harness.setHighlightRect(belowTheFold);

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.equal(harness.scrollCalls.length, 1);
    assert.equal(harness.scrollCalls[0].behavior, 'auto');
  });

  it('forgets the last target when a new reading starts', () => {
    const harness = createContentHarness();
    startReading(harness);
    harness.setHighlightRect(belowTheFold);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });
    assert.equal(harness.scrollCalls.length, 1);

    harness.send({ action: 'stop' });
    startReading(harness);
    harness.setHighlightRect(belowTheFold);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.equal(harness.scrollCalls.length, 2, 'a fresh reading may scroll again');
  });
});

describe('content script — very long text', () => {
  it('splits long text, keeps every character and finishes', () => {
    const harness = createContentHarness();
    const longText = 'word '.repeat(9000).trim();
    read(harness, longText);

    let parts = 1;
    while (parts < 40) {
      const before = harness.spoken.length;
      harness.lastUtterance().onend();
      if (harness.spoken.length === before) break;
      parts++;
    }

    assert.ok(parts > 1, 'the text should be split');
    assert.equal(harness.spoken.join(''), longText);
    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, false);
    assert.equal(harness.timers.intervals.length, 0);
  });

  it('keeps the offsets correct across the split', () => {
    const harness = createContentHarness();
    const longText = 'word '.repeat(9000).trim();
    read(harness, longText);

    // The second part starts where the first one ended, so a boundary event in
    // the second part still points at the right characters.
    const firstLength = harness.spoken[0].length;
    harness.lastUtterance().onend();
    const second = harness.lastUtterance();
    assert.equal(second.text.length + firstLength, longText.length);
    assert.equal(second.text[0], longText[firstLength]);
  });
});

describe('content script — article text (speech matches what is visible)', () => {
  it('does not speak scripts or hidden text inside the article', () => {
    const harness = createContentHarness();
    harness.useArticleWithNoise(LONG_ARTICLE, {
      script: 'window.dataLayer = [{"event":"pageview"}];',
      hidden: 'Subscribe to our newsletter popup text'
    });
    harness.clearSelection();
    const { response } = read(harness);

    assert.equal(response.success, true);
    assert.equal(harness.spoken[0], LONG_ARTICLE);
    assert.ok(!harness.spoken[0].includes('dataLayer'), 'script code was spoken');
    assert.ok(!harness.spoken[0].includes('newsletter'), 'hidden text was spoken');
  });
});

describe('content script — the last selection', () => {
  it('reads the remembered selection when nothing is selected any more', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.document.dispatch('selectionchange');
    harness.clearSelection();

    const { response } = read(harness);
    assert.equal(response.success, true);
    assert.equal(harness.spoken[0], PAGE_TEXT);
  });

  it('forgets it once the user clicks on the page', () => {
    const harness = createContentHarness();
    harness.useNoArticle();
    harness.select(PAGE_TEXT);
    harness.document.dispatch('selectionchange');
    harness.clearSelection();
    harness.document.dispatch('mousedown');

    const { response } = harness.send({ action: 'read', settings: {} });
    assert.equal(response.success, false);
    assert.equal(response.error, 'no-text');
  });

  it('forgets it once the user types a key on the page', () => {
    const harness = createContentHarness();
    harness.useNoArticle();
    harness.select(PAGE_TEXT);
    harness.document.dispatch('selectionchange');
    harness.clearSelection();
    harness.document.dispatch('keydown', { altKey: false, ctrlKey: false, metaKey: false });

    const { response } = harness.send({ action: 'read', settings: {} });
    assert.equal(response.error, 'no-text');
  });

  it('keeps it for the extension shortcut, which is a key press with Alt', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.document.dispatch('selectionchange');
    harness.clearSelection();
    harness.document.dispatch('keydown', { altKey: true, ctrlKey: false, metaKey: false });

    const { response } = read(harness);
    assert.equal(response.success, true);
  });
});

describe('content script — selection captured by the popup', () => {
  const REPEATED = 'The same sentence appears three times on this page.';

  it('highlights the exact copy the popup captured, not an earlier one', () => {
    const harness = createContentHarness();
    const nodes = harness.useRepeatedPage(REPEATED);
    harness.clearSelection(); // the popup has taken the live selection away

    const { response } = harness.send({
      action: 'read',
      settings: {},
      selectionData: {
        text: REPEATED,
        startIndex: 1,
        startOffset: 0,
        endIndex: 1,
        endOffset: REPEATED.length
      }
    });
    harness.flush(200);
    assert.equal(response.success, true);

    harness.lastUtterance().onboundary({ name: 'word', charIndex: 4, charLength: 4 });
    assert.equal(harness.lastHighlightRange().startNode, nodes.middle);
  });

  it('still reads the captured text when its position cannot be found', () => {
    const harness = createContentHarness();
    harness.clearSelection();
    const { response } = harness.send({
      action: 'read',
      settings: {},
      selectionData: { text: PAGE_TEXT, startIndex: 99, startOffset: 0, endIndex: 99, endOffset: 3 }
    });
    harness.flush(200);

    assert.equal(response.success, true);
    assert.equal(harness.spoken[0], PAGE_TEXT);
  });
});

describe('content script — form fields', () => {
  it('reads the text selected in a textarea, without highlighting it', () => {
    const harness = createContentHarness();
    harness.setActiveElement({
      tagName: 'TEXTAREA',
      value: 'Typed words here',
      selectionStart: 0,
      selectionEnd: 5
    });
    const { response } = read(harness);

    assert.equal(response.success, true);
    assert.equal(harness.spoken[0], 'Typed');
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 0, charLength: 5 });
    assert.equal(harness.highlight(), null, 'no highlight for form field text');
    assert.equal(harness.marker(), null, 'no marker is written into the page');
  });

  it('never reads a password field', () => {
    const harness = createContentHarness();
    harness.useNoArticle();
    harness.setActiveElement({
      tagName: 'INPUT',
      type: 'password',
      value: 'hunter2',
      selectionStart: 0,
      selectionEnd: 7
    });
    const { response } = harness.send({ action: 'read', settings: {} });

    assert.equal(response.error, 'no-text');
    assert.deepEqual(harness.spoken, []);
  });
});

describe('content script — language of the page', () => {
  it('picks a voice in the page language and tells the user why', () => {
    const harness = createContentHarness();
    harness.setVoices([
      { name: 'English', lang: 'en-US', localService: true },
      { name: 'Hortense', lang: 'fr-FR', localService: true }
    ]);
    harness.setPageLanguage('fr');
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: { voice: 'English', rate: 1, pitch: 1 } });
    harness.flush(200);

    const utterance = harness.lastUtterance();
    assert.equal(utterance.voice.name, 'Hortense');
    assert.equal(utterance.lang, 'fr');
    assert.ok(harness.toast(), 'the user is told the voice was switched');
  });

  it('keeps the chosen voice when it already speaks the page language', () => {
    const harness = createContentHarness();
    harness.setVoices([
      { name: 'English', lang: 'en-US', localService: true },
      { name: 'Hortense', lang: 'fr-FR', localService: true }
    ]);
    harness.setPageLanguage('en-GB');
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: { voice: 'English', rate: 1, pitch: 1 } });
    harness.flush(200);

    assert.equal(harness.lastUtterance().voice.name, 'English');
  });
});

describe('content script — re-injection after the extension is reloaded', () => {
  it('takes over a page whose old copy is orphaned', () => {
    const harness = createContentHarness();
    harness.invalidateExtensionContext();
    harness.injectAgain();
    harness.restoreExtensionContext();

    const { response } = read(harness, PAGE_TEXT);
    assert.equal(response.success, true);
    assert.equal(harness.spoken[0], PAGE_TEXT);
  });

  it('leaves a live copy alone', () => {
    const harness = createContentHarness();
    harness.injectAgain();
    harness.select(PAGE_TEXT);
    const { response } = read(harness);
    assert.equal(response.success, true);
    assert.equal(harness.spoken.length, 1, 'the second copy must not speak again');
  });
});

describe('content script — panels that scroll by themselves', () => {
  it('scrolls the panel instead of the page', () => {
    const harness = createContentHarness();
    const panel = harness.useScrollPanel({ scrollHeight: 4000, clientHeight: 300, top: 100 });
    harness.setHighlightRect({ left: 12, top: 600, right: 92, bottom: 620, width: 80, height: 20 });
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: {} });
    harness.flush(200);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 0, charLength: 4 });

    assert.equal(harness.scrollCalls.length, 0, 'the page itself must not scroll');
    assert.equal(panel.scrollCalls.length, 1, 'the panel should scroll once');
    assert.ok(panel.scrollCalls[0].top > 0);
  });
});

describe('content script — a voice that is no longer installed', () => {
  it('tells the user once, and still reads with the browser default voice', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    const { response } = harness.send({
      action: 'read',
      settings: { voice: 'Voice That Was Removed', rate: 1, pitch: 1 }
    });
    harness.flush(200);

    assert.equal(response.success, true);
    assert.equal(harness.lastUtterance().voice, null, 'the browser default is used');
    assert.ok(harness.toast(), 'the user is told why the voice changed');
    assert.match(harness.toast().textContent, /Voice That Was Removed/);
  });
});

describe('content script — speech clean-up and skipping', () => {
  it('speaks abbreviations in full and leaves out citation markers and raw URLs', () => {
    const harness = createContentHarness();
    read(harness, 'Dr. Smith wrote this [1] at https://example.com/a/b today.');

    const spoken = harness.lastUtterance().text;
    assert.match(spoken, /Doctor/);
    assert.doesNotMatch(spoken, /\[1\]/);
    assert.doesNotMatch(spoken, /https?:\/\//);
  });

  it('skips to the next sentence and speaks from there', () => {
    const harness = createContentHarness();
    read(harness, 'First sentence here. Second one! Third?');

    const { response } = harness.send({ action: 'skip', unit: 'sentence', direction: 1 });
    harness.flush(200);

    assert.equal(response.success, true);
    assert.ok(harness.lastUtterance().text.startsWith('Second one'));
  });

  it('goes back to the start of the current sentence when skipping back from the first one', () => {
    const harness = createContentHarness();
    read(harness, 'First sentence here. Second one!');

    const { response } = harness.send({ action: 'skip', unit: 'sentence', direction: -1 });
    harness.flush(200);

    assert.equal(response.success, true);
    assert.ok(harness.lastUtterance().text.startsWith('First'));
  });
});

describe('content script — progress, sleep timer and mini player', () => {
  it('reports progress and time left while reading', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    const { response } = harness.send({ action: 'getStatus' });

    assert.equal(response.isReading, true);
    assert.ok(response.progress > 0 && response.progress < 1);
    assert.equal(typeof response.remainingSeconds, 'number');
  });

  it('stops reading when the sleep timer runs out', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: {}, sleepMinutes: 1 });
    harness.flush(200);
    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, true);

    harness.flush(61000);

    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, false);
  });

  it('shows the mini player while reading and removes it when the reading ends', () => {
    const harness = createContentHarness();
    read(harness, PAGE_TEXT);
    assert.ok(harness.miniPlayer(), 'the player is shown');

    harness.lastUtterance().onend();

    assert.equal(harness.miniPlayer(), null);
  });

  it('does not show the mini player when the setting is off', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: { miniPlayer: false } });
    harness.flush(200);

    assert.equal(harness.miniPlayer(), null);
  });

  it('keeps the reading position for an article so it can be continued', () => {
    const harness = createContentHarness();
    harness.useArticle(LONG_ARTICLE);
    harness.send({ action: 'read', settings: {} });
    harness.flush(200);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 120, charLength: 5 });

    harness.send({ action: 'stop' });

    const saved = Object.values(harness.stored).find(
      (value) => value && value.offset !== undefined
    );
    assert.ok(saved, 'a position was saved');
    assert.equal(saved.offset, 120);
  });
});

describe('content script — highlight styles', () => {
  it('uses the highlight style the user chose', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: { highlight: 'underline' } });
    harness.flush(200);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.ok(harness.highlight().className.includes('read-aloud-style-underline'));
  });

  it('draws no highlight for the "off" style, but still reads', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: { highlight: 'off' } });
    harness.flush(200);
    harness.lastUtterance().onboundary({ name: 'word', charIndex: 6, charLength: 5 });

    assert.equal(harness.highlight(), null);
    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, true);
  });
});

describe('content script — online voices and text export', () => {
  it('asks the background for audio when the online voice is chosen', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: { voiceProvider: 'online' } });
    harness.flush(200);

    assert.equal(harness.lastUtterance(), null, 'the browser voice is not used');
  });

  it('tells the user when the online voice is not set up, and stops', async () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    harness.send({ action: 'read', settings: { voiceProvider: 'online' } });
    harness.flush(200);
    await new Promise((resolve) => setImmediate(resolve)); // the background answers asynchronously

    assert.ok(harness.toast(), 'a message is shown');
    assert.equal(harness.send({ action: 'getStatus' }).response.isReading, false);
  });

  it('returns the selected text for export without starting speech', () => {
    const harness = createContentHarness();
    harness.select(PAGE_TEXT);
    const { response } = harness.send({ action: 'getText' });

    assert.equal(response.text, PAGE_TEXT);
    assert.equal(harness.lastUtterance(), null);
  });
});
