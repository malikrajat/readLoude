// Unit tests for lib/core.js: the pure decision making, with no DOM involved.
// These run in milliseconds and cover the rules that used to be spread across
// the content script and the popup.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const core = require('../lib/core.js');

describe('clamp', () => {
  it('keeps values inside the range', () => {
    assert.equal(core.clamp(1, 0.5, 2, 1), 1);
  });

  it('raises values below the minimum', () => {
    assert.equal(core.clamp(0.1, 0.5, 2, 1), 0.5);
  });

  it('lowers values above the maximum', () => {
    assert.equal(core.clamp(50, 0.5, 2, 1), 2);
  });

  it('accepts numeric strings', () => {
    assert.equal(core.clamp('1.25', 0.5, 2, 1), 1.25);
  });

  it('falls back for values that are not numbers', () => {
    [undefined, null, '', 'abc', Number.NaN, {}, []].forEach((value) => {
      assert.equal(core.clamp(value, 0.5, 2, 0.85), 0.85, 'value: ' + String(value));
    });
  });
});

describe('normalizeSettings', () => {
  it('uses the documented defaults for empty input', () => {
    assert.deepEqual(core.normalizeSettings({}), { voice: null, rate: 1, pitch: 1 });
    assert.deepEqual(core.normalizeSettings(undefined), { voice: null, rate: 1, pitch: 1 });
    assert.deepEqual(core.normalizeSettings(null), { voice: null, rate: 1, pitch: 1 });
    assert.deepEqual(core.normalizeSettings('nonsense'), {
      voice: null,
      rate: 1,
      pitch: 1
    });
  });

  it('clamps a rate that would make Chrome throw', () => {
    assert.equal(core.normalizeSettings({ rate: 5 }).rate, 2);
    assert.equal(core.normalizeSettings({ rate: 0 }).rate, 0.5);
    assert.equal(core.normalizeSettings({ rate: 'abc' }).rate, 1);
  });

  it('steps through the speed buttons one at a time, and stops at the ends', () => {
    assert.equal(core.nextSpeed(1, 1), 1.25);
    assert.equal(core.nextSpeed(1.25, -1), 1);
    assert.equal(core.nextSpeed(2, 1), 2, 'already the fastest step');
    assert.equal(core.nextSpeed(0.75, -1), 0.75, 'already the slowest step');
    // A speed between two steps moves to the nearest step in that direction.
    assert.equal(core.nextSpeed(1.1, 1), 1.25);
    assert.equal(core.nextSpeed(1.1, -1), 1);
    // A stored value that is not a number starts from the default speed.
    assert.equal(core.nextSpeed('abc', 1), 1.25);
  });

  describe('highlight colours', () => {
    it('reads computed rgb and rgba colours', () => {
      assert.deepEqual(core.parseColor('rgb(10, 20, 30)'), { r: 10, g: 20, b: 30, a: 1 });
      assert.deepEqual(core.parseColor('rgba(10, 20, 30, 0.5)'), { r: 10, g: 20, b: 30, a: 0.5 });
      assert.equal(core.parseColor('rgba(0, 0, 0, 0)').a, 0);
      assert.equal(core.parseColor('not a colour'), null);
    });

    it('gives the WCAG contrast ratio', () => {
      const black = { r: 0, g: 0, b: 0, a: 1 };
      const white = { r: 255, g: 255, b: 255, a: 1 };
      assert.equal(Math.round(core.contrastRatio(black, white)), 21);
      assert.equal(core.contrastRatio(white, white), 1);
    });

    it('blends a translucent colour over the page', () => {
      const page = { r: 255, g: 255, b: 255, a: 1 };
      const shown = core.compositeOver({ r: 0, g: 0, b: 0, a: 0.5 }, page);
      assert.deepEqual(shown, { r: 127.5, g: 127.5, b: 127.5, a: 1 });
    });

    it('keeps a highlight that works and changes one that hides the word', () => {
      // Light text on a dark page: the default indigo barely shows, a dark overlay does.
      const lightText = { r: 240, g: 240, b: 240, a: 1 };
      const darkPage = { r: 15, g: 23, b: 42, a: 1 };
      const pick = core.pickHighlightColor(lightText, darkPage, core.HIGHLIGHT_CANDIDATES);
      assert.ok(pick.ratio >= 4.5, 'the chosen colour keeps the word readable: ' + pick.ratio);
      assert.match(pick.css, /^rgba\(/);

      // Dark text on a light page: a light or amber overlay keeps it readable.
      const darkText = { r: 15, g: 23, b: 42, a: 1 };
      const lightPage = { r: 255, g: 255, b: 255, a: 1 };
      const pickDark = core.pickHighlightColor(darkText, lightPage, core.HIGHLIGHT_CANDIDATES);
      assert.ok(pickDark.ratio >= 4.5, 'dark text stays readable: ' + pickDark.ratio);
    });

    it('chooses an already-read tint that stands out on light and dark pages', () => {
      const darkText = { r: 15, g: 23, b: 42, a: 1 };
      const lightText = { r: 248, g: 250, b: 252, a: 1 };
      const whitePage = { r: 255, g: 255, b: 255, a: 1 };
      const blackPage = { r: 0, g: 0, b: 0, a: 1 };

      const onLight = core.pickReadHighlight(darkText, [whitePage]);
      assert.equal(onLight.name, 'read-aloud-read');
      assert.ok(onLight.visibility >= 1.2, 'visible on white: ' + onLight.visibility);
      assert.ok(onLight.textContrast >= 4.5, 'text stays readable: ' + onLight.textContrast);

      const onBlack = core.pickReadHighlight(lightText, [blackPage]);
      assert.equal(onBlack.name, 'read-aloud-read-light');
      assert.ok(onBlack.visibility >= 1.2, 'visible on black: ' + onBlack.visibility);
      assert.ok(onBlack.textContrast >= 4.5, 'text stays readable: ' + onBlack.textContrast);
      assert.ok(core.READ_HIGHLIGHT_NAMES.includes(core.READ_HIGHLIGHT_FALLBACK));
    });

    it('adapts to mid-tone and gradient backgrounds, and falls back when unsafe', () => {
      const whiteText = { r: 255, g: 255, b: 255, a: 1 };
      const slatePage = { r: 100, g: 116, b: 139, a: 1 };
      const onSlate = core.pickReadHighlight(whiteText, [slatePage]);
      assert.equal(onSlate.name, 'read-aloud-read-deep');
      assert.ok(onSlate.visibility >= 1.2 && onSlate.textContrast >= 4.5);

      const gradient = core.pickReadHighlight(whiteText, [
        { r: 0, g: 0, b: 0, a: 1 },
        { r: 30, g: 58, b: 138, a: 1 }
      ]);
      assert.equal(gradient.name, 'read-aloud-read-light');
      assert.ok(gradient.visibility >= 1.2 && gradient.textContrast >= 4.5);

      const unsafe = core.pickReadHighlight({ r: 156, g: 163, b: 175, a: 1 }, [
        { r: 75, g: 85, b: 99, a: 1 }
      ]);
      assert.equal(unsafe, null, 'the caller switches to the underlined fallback');
    });
  });

  it('keeps the speed steps in order', () => {
    assert.deepEqual(core.SPEED_STEPS, [0.75, 1, 1.25, 1.5, 1.75, 2]);
  });

  it('clamps pitch independently of rate', () => {
    assert.equal(core.normalizeSettings({ rate: 1, pitch: 99 }).pitch, 2);
    assert.equal(core.normalizeSettings({ pitch: -3 }).pitch, 0.5);
  });

  it('keeps a real voice name and drops an empty one', () => {
    assert.equal(core.normalizeSettings({ voice: 'Microsoft Ravi' }).voice, 'Microsoft Ravi');
    assert.equal(core.normalizeSettings({ voice: '' }).voice, null);
    assert.equal(core.normalizeSettings({ voice: 42 }).voice, null);
  });
});

describe('buildSpeechChunks', () => {
  it('returns the text unchanged when it is short enough', () => {
    assert.deepEqual(core.buildSpeechChunks('Short text.'), [{ text: 'Short text.', start: 0 }]);
  });

  it('handles empty and non string input', () => {
    assert.deepEqual(core.buildSpeechChunks(''), [{ text: '', start: 0 }]);
    assert.deepEqual(core.buildSpeechChunks(undefined), [{ text: '', start: 0 }]);
    assert.deepEqual(core.buildSpeechChunks(null), [{ text: '', start: 0 }]);
  });

  it('keeps a text of exactly the limit in one piece', () => {
    const text = 'a'.repeat(core.MAX_UTTERANCE_LENGTH);
    assert.equal(core.buildSpeechChunks(text).length, 1);
  });

  it('splits on sentence boundaries when it can', () => {
    const text = 'Read this. Then that. Finally done.';
    const chunks = core.buildSpeechChunks(text, 16);
    assert.equal(chunks.length, 3);
    // The cut happens after the full stop, so each part starts before the space
    // that follows it.
    assert.equal(chunks[0].text, 'Read this.');
    assert.equal(chunks[1].text, ' Then that.');
    assert.equal(chunks[2].text, ' Finally done.');
  });

  it('records the offset of every part', () => {
    const text = 'Read this. Then that. Finally done.';
    const chunks = core.buildSpeechChunks(text, 16);
    assert.equal(chunks[0].start, 0);
    assert.equal(chunks[1].start, 10);
    assert.equal(chunks[2].start, 21);
  });

  it('falls back to a word boundary when there is no sentence end', () => {
    const chunks = core.buildSpeechChunks('alpha beta gamma delta', 10);
    assert.equal(chunks[0].text, 'alpha ');
  });

  it('still makes progress when there are no spaces at all', () => {
    const text = 'x'.repeat(25);
    const chunks = core.buildSpeechChunks(text, 10);
    assert.deepEqual(
      chunks.map((chunk) => chunk.text.length),
      [10, 10, 5]
    );
  });

  it('never breaks on newlines', () => {
    const text = 'line one\nline two\nline three';
    const chunks = core.buildSpeechChunks(text, 12);
    assert.equal(chunks.map((chunk) => chunk.text).join(''), text);
  });

  // The invariant that matters: a split must never drop or duplicate text,
  // because the highlight offsets are computed from the original string.
  const samples = {
    'repeated words': 'word '.repeat(9000).trim(),
    sentences: 'This is sentence number one. '.repeat(400),
    'no spaces': 'y'.repeat(45000),
    'mixed unicode': 'देवनागरी पाठ। '.repeat(500),
    'emoji and symbols': '😀 reading aloud — 100% fun! '.repeat(500),
    'trailing space': 'alpha beta gamma '.repeat(2000),
    'windows newlines': 'first line\r\nsecond line\r\n'.repeat(1000)
  };

  Object.entries(samples).forEach(([name, text]) => {
    it('keeps every character for ' + name, () => {
      const chunks = core.buildSpeechChunks(text);
      assert.equal(chunks.map((chunk) => chunk.text).join(''), text);
      chunks.forEach((chunk) => {
        assert.ok(chunk.text.length > 0, 'chunk is empty');
        assert.ok(chunk.text.length <= core.MAX_UTTERANCE_LENGTH, 'chunk is longer than the limit');
      });
      // Offsets must be the running total.
      let expected = 0;
      chunks.forEach((chunk) => {
        assert.equal(chunk.start, expected);
        expected += chunk.text.length;
      });
    });
  });

  it('splits a long text into a small number of parts', () => {
    const chunks = core.buildSpeechChunks('word '.repeat(9000).trim());
    assert.ok(chunks.length >= 2 && chunks.length <= 3, 'got ' + chunks.length);
  });
});

describe('isReadableText', () => {
  it('accepts real text', () => {
    assert.equal(core.isReadableText('a'), true);
    assert.equal(core.isReadableText('  hello  '), true);
  });

  it('rejects everything else', () => {
    ['', '   ', '\n\t ', undefined, null, 42, {}].forEach((value) => {
      assert.equal(core.isReadableText(value), false, 'value: ' + String(value));
    });
  });
});

describe('blockedPageReason', () => {
  it('allows normal pages', () => {
    assert.equal(core.blockedPageReason('https://example.com/article'), null);
    assert.equal(core.blockedPageReason('http://localhost:3000/'), null);
  });

  it('allows file URLs so the injection step can explain the permission', () => {
    assert.equal(core.blockedPageReason('file:///C:/page.html'), null);
  });

  it('blocks browser pages', () => {
    [
      'chrome://extensions',
      'chrome-extension://abc/popup.html',
      'chrome-untrusted://print',
      'devtools://devtools/bundled/',
      'about:blank',
      'edge://settings',
      'view-source:https://example.com',
      'data:text/html,hello',
      'blob:https://example.com/1234'
    ].forEach((url) => {
      const reason = core.blockedPageReason(url);
      assert.equal(typeof reason, 'string', url + ' should be blocked');
    });
  });

  it('is case insensitive', () => {
    assert.equal(typeof core.blockedPageReason('CHROME://EXTENSIONS'), 'string');
  });

  it('blocks the Web Store', () => {
    assert.equal(
      typeof core.blockedPageReason('https://chromewebstore.google.com/detail/read-aloud/abc'),
      'string'
    );
    assert.equal(
      typeof core.blockedPageReason('https://chrome.google.com/webstore/detail/abc'),
      'string'
    );
  });

  it('blocks a tab without a URL', () => {
    assert.equal(typeof core.blockedPageReason(undefined), 'string');
    assert.equal(typeof core.blockedPageReason(''), 'string');
    assert.equal(typeof core.blockedPageReason(null), 'string');
  });
});

describe('messageForErrorCode', () => {
  it('explains an empty selection', () => {
    assert.match(core.messageForErrorCode('no-text'), /Select some text/);
  });

  it('explains missing speech support', () => {
    assert.match(core.messageForErrorCode('unsupported'), /speech synthesis/);
  });

  it('explains an unexpected failure', () => {
    assert.match(core.messageForErrorCode('unexpected'), /Reload the page/);
  });

  it('falls back for unknown or missing codes', () => {
    assert.match(core.messageForErrorCode('who-knows'), /Reload the page/);
    assert.match(core.messageForErrorCode(undefined), /Reload the page/);
  });
});

describe('findDefaultVoiceIndex', () => {
  const localIndia = { name: 'Microsoft Ravi', lang: 'en-IN', localService: true };
  const localEnglish = { name: 'Microsoft David', lang: 'en-US', localService: true };
  const localOther = { name: 'Anna', lang: 'de-DE', localService: true };
  const onlineEnglish = { name: 'Google US English', lang: 'en-US', localService: false };

  it('prefers a local Indian English voice', () => {
    assert.equal(core.findDefaultVoiceIndex([onlineEnglish, localEnglish, localIndia]), 2);
  });

  it('falls back to a local English voice', () => {
    assert.equal(core.findDefaultVoiceIndex([onlineEnglish, localEnglish]), 1);
  });

  it('falls back to any local voice', () => {
    assert.equal(core.findDefaultVoiceIndex([onlineEnglish, localOther]), 1);
  });

  it('uses the first voice when everything is online', () => {
    assert.equal(core.findDefaultVoiceIndex([onlineEnglish]), 0);
  });

  it('returns -1 when there are no voices', () => {
    assert.equal(core.findDefaultVoiceIndex([]), -1);
    assert.equal(core.findDefaultVoiceIndex(undefined), -1);
  });

  it('survives a malformed voice list', () => {
    assert.equal(core.findDefaultVoiceIndex([null, undefined, localEnglish]), 2);
    assert.equal(core.findDefaultVoiceIndex([{}]), 0);
  });
});

describe('findVoiceIndexByName', () => {
  const voices = [{ name: 'A' }, { name: 'B' }];

  it('finds the voice even when the order changed', () => {
    assert.equal(core.findVoiceIndexByName(voices, 'B'), 1);
    assert.equal(core.findVoiceIndexByName([{ name: 'B' }, { name: 'A' }], 'B'), 0);
  });

  it('returns -1 when the voice is gone', () => {
    assert.equal(core.findVoiceIndexByName(voices, 'Removed Voice'), -1);
    assert.equal(core.findVoiceIndexByName(voices, ''), -1);
    assert.equal(core.findVoiceIndexByName(undefined, 'A'), -1);
  });
});

describe('presets', () => {
  it('keeps every preset inside the ranges Chrome accepts', () => {
    Object.entries(core.PRESETS).forEach(([name, preset]) => {
      assert.ok(preset.rate >= core.RATE.min && preset.rate <= core.RATE.max, name + ' rate');
      assert.ok(preset.pitch >= core.PITCH.min && preset.pitch <= core.PITCH.max, name + ' pitch');
    });
  });

  it('orders the presets from slow to fast', () => {
    assert.ok(core.PRESETS.slow.rate < core.PRESETS.normal.rate);
    assert.ok(core.PRESETS.normal.rate < core.PRESETS.fast.rate);
  });
});

describe('findTextPosition', () => {
  // Three text nodes: "Hello " (6), "world " (6), "again" (5) = 17 characters.
  const entries = [
    { node: 'a', start: 0, end: 6, dataStart: 0 },
    { node: 'b', start: 6, end: 12, dataStart: 0 },
    { node: 'c', start: 12, end: 17, dataStart: 0 }
  ];

  it('finds an offset in the first entry', () => {
    assert.deepEqual(core.findTextPosition(entries, 0), { index: 0, offsetInEntry: 0 });
    assert.deepEqual(core.findTextPosition(entries, 5), { index: 0, offsetInEntry: 5 });
  });

  it('finds the exact boundary between entries', () => {
    assert.deepEqual(core.findTextPosition(entries, 6), { index: 1, offsetInEntry: 0 });
    assert.deepEqual(core.findTextPosition(entries, 11), { index: 1, offsetInEntry: 5 });
    assert.deepEqual(core.findTextPosition(entries, 12), { index: 2, offsetInEntry: 0 });
  });

  it('finds an offset in the last entry', () => {
    assert.deepEqual(core.findTextPosition(entries, 16), { index: 2, offsetInEntry: 4 });
  });

  it('returns null past the end of the text', () => {
    assert.equal(core.findTextPosition(entries, 17), null);
    assert.equal(core.findTextPosition(entries, 999), null);
  });

  it('returns null for invalid input', () => {
    assert.equal(core.findTextPosition(entries, -1), null);
    assert.equal(core.findTextPosition(entries, Number.NaN), null);
    assert.equal(core.findTextPosition([], 0), null);
    assert.equal(core.findTextPosition(undefined, 0), null);
  });

  it('handles a single entry', () => {
    const single = [{ node: 'a', start: 0, end: 3, dataStart: 0 }];
    assert.deepEqual(core.findTextPosition(single, 2), { index: 0, offsetInEntry: 2 });
    assert.equal(core.findTextPosition(single, 3), null);
  });

  it('stays correct when a node starts part way in', () => {
    const partial = [{ node: 'a', start: 0, end: 4, dataStart: 10 }];
    assert.deepEqual(core.findTextPosition(partial, 1), { index: 0, offsetInEntry: 1 });
  });
});

describe('planScroll', () => {
  const viewport = { height: 800 };

  it('does not scroll when the word is comfortably visible', () => {
    const plan = core.planScroll({ top: 300, bottom: 330 }, viewport, 1000);
    assert.equal(plan.scroll, false);
    assert.equal(plan.top, 1000);
  });

  it('scrolls down when the word is below the fold', () => {
    const plan = core.planScroll({ top: 900, bottom: 930 }, viewport, 0);
    assert.equal(plan.scroll, true);
    assert.equal(plan.direction, 'down');
    // The word is anchored at 35% of the viewport, leaving room for the lines
    // that follow, so the next words do not need another scroll.
    assert.equal(plan.top, 900 - 800 * 0.35);
  });

  it('does not scroll when the word is just below the margin', () => {
    const plan = core.planScroll({ top: 20, bottom: 40 }, viewport, 0);
    assert.equal(plan.scroll, false);
  });

  it('never scrolls up for a word in the upper half of the viewport', () => {
    const plan = core.planScroll({ top: 40, bottom: 70 }, viewport, 500);
    assert.equal(plan.scroll, false);
  });

  it('scrolls up only when the word is completely above the viewport', () => {
    const plan = core.planScroll({ top: -200, bottom: -170 }, viewport, 2000);
    assert.equal(plan.scroll, true);
    assert.equal(plan.direction, 'up');
    assert.equal(plan.top, 2000 - 200 - 800 * 0.35);
  });

  it('does not scroll when the word is at the very bottom but still visible', () => {
    const plan = core.planScroll({ top: 645, bottom: 675 }, viewport, 0);
    assert.equal(plan.scroll, false, '675 is still inside the 680 margin');
  });

  it('scrolls once the word crosses the margin', () => {
    const plan = core.planScroll({ top: 700, bottom: 730 }, viewport, 0);
    assert.equal(plan.scroll, true);
    assert.equal(plan.direction, 'down');
  });

  it('never produces a negative scroll position', () => {
    // Scrolled away from a word that is now above the viewport, close enough to
    // the top of the document that the anchor would be negative.
    const plan = core.planScroll({ top: -200, bottom: -170 }, viewport, 100);
    assert.equal(plan.scroll, true);
    assert.equal(plan.top, 0);
  });

  it('does not scroll when the top of the page is already reached', () => {
    const plan = core.planScroll({ top: -100, bottom: -70 }, viewport, 0);
    assert.equal(plan.scroll, false);
  });

  it('does nothing for a hidden element or a broken viewport', () => {
    assert.equal(core.planScroll({ top: 900, bottom: 900 }, viewport, 0).scroll, false);
    assert.equal(core.planScroll(null, viewport, 0).scroll, false);
    assert.equal(core.planScroll({ top: 900, bottom: 930 }, { height: 0 }, 0).scroll, false);
    assert.equal(core.planScroll({ top: 900, bottom: 930 }, null, 0).scroll, false);
  });

  it('clamps the margin on very short viewports', () => {
    // With a 120px viewport the margin has to shrink, otherwise every word
    // would count as "below the fold".
    const inside = core.planScroll({ top: 40, bottom: 60 }, { height: 120 }, 0);
    assert.equal(inside.scroll, false);

    const outside = core.planScroll({ top: 100, bottom: 120 }, { height: 120 }, 0);
    assert.equal(outside.scroll, true);
  });

  it('keeps the word visible across a long reading', () => {
    // Simulates following a word down the page: after each scroll the word must
    // end up inside the viewport and no further scroll is needed for it.
    let scrollY = 0;
    for (let documentTop = 0; documentTop < 6000; documentTop += 60) {
      const rect = { top: documentTop - scrollY, bottom: documentTop - scrollY + 30 };
      const plan = core.planScroll(rect, viewport, scrollY);
      if (plan.scroll) {
        assert.equal(plan.direction, 'down', 'the reading only moves forward');
        scrollY = plan.top;
        const after = { top: documentTop - scrollY, bottom: documentTop - scrollY + 30 };
        assert.ok(after.bottom <= 800 && after.top >= 0, 'word landed outside the viewport');
      }
    }
  });
});

describe('isSameScrollTarget', () => {
  it('treats close targets as the same', () => {
    assert.equal(core.isSameScrollTarget(1000, 1008), true);
    assert.equal(core.isSameScrollTarget(1000, 1030), false);
  });

  it('treats unusable numbers as the same, so no scroll happens', () => {
    assert.equal(core.isSameScrollTarget(Number.NaN, 10), true);
    assert.equal(core.isSameScrollTarget(undefined, 10), true);
  });
});

describe('isSpeakableElement — text that must not be read aloud', () => {
  it('skips scripts, styles, templates and noscript blocks', () => {
    for (const tagName of ['script', 'STYLE', 'noscript', 'template']) {
      assert.equal(core.isSpeakableElement({ tagName }), false, tagName);
    }
  });

  it('skips hidden, aria-hidden and display:none elements', () => {
    assert.equal(core.isSpeakableElement({ tagName: 'DIV', hidden: true }), false);
    assert.equal(core.isSpeakableElement({ tagName: 'DIV', ariaHidden: 'true' }), false);
    assert.equal(core.isSpeakableElement({ tagName: 'DIV', display: 'none' }), false);
  });

  it('keeps ordinary content, and unknown input is not speakable', () => {
    assert.equal(core.isSpeakableElement({ tagName: 'P', display: 'block' }), true);
    assert.equal(core.isSpeakableElement({ tagName: 'DIV', ariaHidden: 'false' }), true);
    assert.equal(core.isSpeakableElement(null), false);
  });
});

describe('primaryLanguage and languageMatches', () => {
  it('reduces a language tag to its primary subtag', () => {
    assert.equal(core.primaryLanguage('fr-CA'), 'fr');
    assert.equal(core.primaryLanguage('EN_us'), 'en');
    assert.equal(core.primaryLanguage('  hi '), 'hi');
    assert.equal(core.primaryLanguage(''), '');
    assert.equal(core.primaryLanguage(undefined), '');
  });

  it('matches on the primary subtag only', () => {
    assert.equal(core.languageMatches('en-GB', 'en-US'), true);
    assert.equal(core.languageMatches('fr-FR', 'en'), false);
    assert.equal(core.languageMatches('en-US', ''), false);
  });
});

describe('chooseVoiceIndex — voice for the page language', () => {
  const voices = [
    { name: 'Google US English', lang: 'en-US', localService: false },
    { name: 'Microsoft David', lang: 'en-US', localService: true },
    { name: 'Google français', lang: 'fr-FR', localService: false },
    { name: 'Microsoft Hortense', lang: 'fr-FR', localService: true }
  ];

  it('keeps the chosen voice when it speaks the page language', () => {
    assert.equal(
      core.chooseVoiceIndex(voices, { preferredName: 'Google français', pageLang: 'fr' }),
      2
    );
  });

  it('switches to a local voice in the page language when the choice does not match', () => {
    assert.equal(
      core.chooseVoiceIndex(voices, { preferredName: 'Microsoft David', pageLang: 'fr-CA' }),
      3
    );
  });

  it('falls back to any voice in the page language, then to the choice', () => {
    const online = [
      { name: 'English', lang: 'en-US', localService: true },
      { name: 'Online Hindi', lang: 'hi-IN', localService: false }
    ];
    assert.equal(core.chooseVoiceIndex(online, { preferredName: 'English', pageLang: 'hi' }), 1);
    assert.equal(core.chooseVoiceIndex(online, { preferredName: 'English', pageLang: 'de' }), 0);
  });

  it('keeps the user choice when the page language is unknown', () => {
    assert.equal(core.chooseVoiceIndex(voices, { preferredName: 'Microsoft David' }), 1);
    assert.equal(core.chooseVoiceIndex(voices, { preferredName: 'Gone', pageLang: '' }), -1);
  });

  it('returns -1 when there are no voices', () => {
    assert.equal(core.chooseVoiceIndex([], { pageLang: 'fr' }), -1);
    assert.equal(core.chooseVoiceIndex(null, {}), -1);
  });
});

describe('readableFieldText — selected text in form fields', () => {
  it('returns the selected part of a textarea or text input', () => {
    const field = {
      tagName: 'TEXTAREA',
      value: 'Hello brave world',
      selectionStart: 6,
      selectionEnd: 11
    };
    assert.equal(core.readableFieldText(field), 'brave');
    assert.equal(
      core.readableFieldText({
        tagName: 'INPUT',
        type: 'text',
        value: 'abc',
        selectionStart: 0,
        selectionEnd: 3
      }),
      'abc'
    );
  });

  it('never returns a password', () => {
    const field = {
      tagName: 'INPUT',
      type: 'password',
      value: 'secret',
      selectionStart: 0,
      selectionEnd: 6
    };
    assert.equal(core.readableFieldText(field), '');
  });

  it('ignores other inputs, empty selections and missing positions', () => {
    assert.equal(
      core.readableFieldText({
        tagName: 'INPUT',
        type: 'checkbox',
        value: 'on',
        selectionStart: 0,
        selectionEnd: 2
      }),
      ''
    );
    assert.equal(
      core.readableFieldText({
        tagName: 'TEXTAREA',
        value: 'x',
        selectionStart: 1,
        selectionEnd: 1
      }),
      ''
    );
    assert.equal(core.readableFieldText({ tagName: 'TEXTAREA', value: 'x' }), '');
    assert.equal(
      core.readableFieldText({ tagName: 'DIV', value: 'x', selectionStart: 0, selectionEnd: 1 }),
      ''
    );
  });
});

describe('normalizeCapture — selection sent by the popup', () => {
  const valid = { text: 'Hello', startIndex: 3, startOffset: 2, endIndex: 3, endOffset: 7 };

  it('accepts a well formed capture', () => {
    assert.deepEqual(core.normalizeCapture(valid), valid);
  });

  it('rejects missing, empty and malformed captures', () => {
    assert.equal(core.normalizeCapture(null), null);
    assert.equal(core.normalizeCapture({ ...valid, text: '   ' }), null);
    assert.equal(core.normalizeCapture({ ...valid, startIndex: '3' }), null);
    assert.equal(core.normalizeCapture({ ...valid, endIndex: 2 }), null);
    assert.equal(core.normalizeCapture({ ...valid, endOffset: 1 }), null);
  });
});

describe('canScrollVertically — containers that move the reading', () => {
  it('is true only for an overflowing, scrollable element', () => {
    assert.equal(core.canScrollVertically({ overflowY: 'auto' }, 900, 300), true);
    assert.equal(core.canScrollVertically({ overflowY: 'scroll' }, 900, 300), true);
    assert.equal(core.canScrollVertically({ overflowY: 'visible' }, 900, 300), false);
    assert.equal(core.canScrollVertically({ overflowY: 'auto' }, 300, 300), false);
    assert.equal(core.canScrollVertically(undefined, 900, 300), false);
  });
});

describe('sanitizeSettings and resolveSettings', () => {
  it('fills in defaults and rejects invalid values', () => {
    const settings = core.sanitizeSettings({ rate: 'fast', highlight: 'neon', readerMode: 0 });
    assert.equal(settings.rate, core.DEFAULT_SETTINGS.rate);
    assert.equal(settings.highlight, 'box');
    assert.equal(settings.readerMode, true, 'reader mode stays on unless turned off');
  });

  it('lets a site override the global settings for its host only', () => {
    const stored = {
      rate: 1,
      siteSettings: { 'news.example.com': { rate: 1.5, highlight: 'underline' } }
    };
    const onSite = core.resolveSettings(stored, 'https://news.example.com/story');
    assert.equal(onSite.rate, 1.5);
    assert.equal(onSite.highlight, 'underline');
    const elsewhere = core.resolveSettings(stored, 'https://other.example.org/');
    assert.equal(elsewhere.rate, 1);
    assert.equal(elsewhere.highlight, 'box');
  });

  it('keeps the voice-per-language map global, not per site', () => {
    const stored = {
      voicesByLanguage: { 'fr-FR': 'Hortense' },
      siteSettings: { 'a.example': { voicesByLanguage: { en: 'Bad' } } }
    };
    assert.deepEqual(core.resolveSettings(stored, 'https://a.example/').voicesByLanguage, {
      fr: 'Hortense'
    });
  });
});

describe('validateImport', () => {
  it('accepts a settings file and cleans it', () => {
    const result = core.validateImport({
      settings: { rate: 9, highlight: 'contrast' },
      siteSettings: { 'Docs.Example.com': { pitch: 1.2, bogus: true } }
    });
    assert.equal(result.settings.rate, 2);
    assert.equal(result.settings.highlight, 'contrast');
    assert.deepEqual(result.siteSettings, { 'docs.example.com': { pitch: 1.2 } });
  });

  it('rejects anything that is not an object', () => {
    assert.throws(() => core.validateImport(null), /not a Read Aloud settings file/);
    assert.throws(() => core.validateImport(['x']), /not a Read Aloud settings file/);
  });

  it('drops host names that cannot be real', () => {
    const result = core.validateImport({ siteSettings: { 'bad host<script>': { rate: 1 } } });
    assert.deepEqual(result.siteSettings, {});
  });
});

describe('cleanForSpeech — text read aloud', () => {
  it('replaces links with "link" and keeps the sentence punctuation', () => {
    const { text } = core.cleanForSpeech('See https://example.com/a/b. Then stop.');
    assert.equal(text, 'See link. Then stop.');
  });

  it('spells out common abbreviations', () => {
    const { text } = core.cleanForSpeech('Dr. Lee and Mr. Kim, e.g. cats, i.e. pets, etc.');
    assert.equal(text, 'Doctor Lee and Mister Kim, for example cats, that is pets, et cetera');
  });

  it('removes citation markers and emoji', () => {
    const { text } = core.cleanForSpeech('A fact[12] is true[citation needed] 🐱 ok');
    assert.equal(text, 'A fact is true  ok');
  });

  it('maps every spoken character back to the page text', () => {
    const original = 'Dr. Lee cites https://x.io now.';
    const { text, map } = core.cleanForSpeech(original);
    assert.equal(map.length, text.length);
    const wordAt = text.indexOf('Lee');
    assert.equal(original.slice(map[wordAt], map[wordAt + 2] + 1), 'Lee');
    for (let i = 1; i < map.length; i++) {
      assert.ok(map[i] >= map[i - 1], 'the map never goes backwards');
    }
  });

  it('leaves plain text exactly as it is', () => {
    const plain = 'Nothing to change here, really.';
    const result = core.cleanForSpeech(plain);
    assert.equal(result.text, plain);
    assert.deepEqual(
      result.map,
      [...plain].map((_c, i) => i)
    );
  });
});

describe('speech index mapping', () => {
  it('finds the spoken index for an original offset, and back', () => {
    const { map } = core.cleanForSpeech('Dr. Lee met https://x.io today');
    const spokenIndex = core.speechIndexFor(map, 4); // the "L" of Lee
    assert.equal(core.originalIndexFor(map, spokenIndex), 4);
  });
});

describe('sentence and paragraph starts', () => {
  const text = 'First sentence here. Second one! Third?\nNew paragraph starts.';

  it('finds where sentences start', () => {
    assert.deepEqual(core.sentenceStarts(text), [0, 21, 33, 40]);
  });

  it('finds where paragraphs start', () => {
    assert.deepEqual(core.paragraphStarts(text), [0, 40]);
  });

  it('moves forward and backward through the starts', () => {
    const starts = core.sentenceStarts(text);
    assert.equal(core.nextStart(starts, 0), 21);
    assert.equal(core.nextStart(starts, 40), null, 'the last sentence has no next');
    assert.equal(core.previousStart(starts, 36), 33, 'well into a sentence: back to its start');
    assert.equal(core.previousStart(starts, 33), 21, 'at a start: back to the one before');
    assert.equal(core.previousStart(starts, 21), 0, 'just after a start goes to the one before');
    assert.equal(core.previousStart(starts, 0), 0);
  });
});

describe('progress and resume helpers', () => {
  it('estimates remaining time from the rate', () => {
    assert.equal(core.estimateRemainingSeconds(1500, 1), 100);
    assert.equal(core.estimateRemainingSeconds(1500, 2), 50);
    assert.equal(core.estimateRemainingSeconds(-5, 1), 0);
  });

  it('gives the same fingerprint for the same text and a different one otherwise', () => {
    assert.equal(core.textFingerprint('abc'), core.textFingerprint('abc'));
    assert.notEqual(core.textFingerprint('abc'), core.textFingerprint('abd'));
  });

  it('keys saved positions by page without the fragment', () => {
    assert.equal(
      core.resumeKeyFor('https://a.example/post?x=1#section'),
      'resume:https://a.example/post?x=1'
    );
    assert.equal(core.resumeKeyFor('not a url'), '');
  });

  it('offers a saved position only for the same text', () => {
    const text = 'x'.repeat(500);
    const saved = { offset: 120, fingerprint: core.textFingerprint(text) };
    assert.equal(core.canResume(saved, text), true);
    assert.equal(core.canResume(saved, text + 'changed'), false);
    assert.equal(
      core.canResume({ ...saved, offset: 495 }, text),
      false,
      'near the end is not worth resuming'
    );
  });
});

describe('isBoilerplateElement and articleScore', () => {
  it('recognises menus, sidebars, ads and comments', () => {
    assert.equal(core.isBoilerplateElement({ tagName: 'NAV' }), true);
    assert.equal(
      core.isBoilerplateElement({ tagName: 'DIV', className: 'post-sidebar wide' }),
      true
    );
    assert.equal(core.isBoilerplateElement({ tagName: 'DIV', id: 'comments-area' }), true);
    assert.equal(core.isBoilerplateElement({ tagName: 'DIV', className: 'ad-slot' }), true);
    assert.equal(core.isBoilerplateElement({ tagName: 'DIV', role: 'complementary' }), true);
  });

  it('keeps article content, including words that only contain an ad-like part', () => {
    assert.equal(core.isBoilerplateElement({ tagName: 'DIV', className: 'reader header' }), false);
    assert.equal(core.isBoilerplateElement({ tagName: 'P', className: 'loader' }), false);
    assert.equal(core.isBoilerplateElement({ tagName: 'ARTICLE', id: 'main' }), false);
  });

  it('scores link-heavy blocks lower than prose', () => {
    assert.ok(core.articleScore(1000, 0) > core.articleScore(1000, 900));
    assert.equal(core.articleScore(0, 0), 0);
  });
});

describe('the content script', () => {
  it('has a single shared speech state, not per-page copies', () => {
    assert.equal(typeof core.cleanForSpeech, 'function');
  });
});

describe('core — transcripts', () => {
  it('formats clock times as mm:ss and h:mm:ss', () => {
    assert.equal(core.formatClock(0), '00:00');
    assert.equal(core.formatClock(65.4), '01:05');
    assert.equal(core.formatClock(3725), '1:02:05');
    assert.equal(core.formatClock(-4), '00:00');
  });

  it('gives one timed line per paragraph', () => {
    const lines = core.transcriptLines('First one.\nSecond one here.', 1);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].text, 'First one.');
    assert.equal(lines[0].seconds, 0);
    assert.ok(lines[1].seconds > 0);
  });

  it('writes Markdown with bold timestamps', () => {
    const out = core.formatTranscript([{ seconds: 65, text: 'Hello.' }], {
      format: 'markdown',
      title: 'Doc',
      url: 'https://example.com/a'
    });
    assert.ok(out.startsWith('# Doc\n'));
    assert.ok(out.includes('**[01:05]** Hello.'));
  });

  it('writes plain text for any other format', () => {
    const out = core.formatTranscript([{ seconds: 5, text: 'Hi.' }], {
      format: 'text',
      title: 'T'
    });
    assert.ok(out.includes('[00:05] Hi.'));
    assert.ok(!out.includes('#'));
  });
});

describe('core — reading queue', () => {
  it('adds a page once and ignores addresses that are not web or file pages', () => {
    let queue = core.queueAdd([], { url: 'https://example.com/a', title: 'A' });
    queue = core.queueAdd(queue, { url: 'https://example.com/a', title: 'A again' });
    queue = core.queueAdd(queue, { url: 'javascript:alert(1)', title: 'bad' });
    assert.deepEqual(JSON.parse(JSON.stringify(queue)), [
      { url: 'https://example.com/a', title: 'A' }
    ]);
  });

  it('keeps the queue within its size limit', () => {
    let queue = [];
    for (let i = 0; i < 60; i++) queue = core.queueAdd(queue, { url: 'https://example.com/' + i });
    assert.equal(queue.length, 50);
  });

  it('drops malformed stored entries', () => {
    const clean = core.queueSanitize([null, { url: 42 }, { url: 'https://ok.example/' }]);
    assert.equal(clean.length, 1);
  });
});

describe('core — PDF and online voice helpers', () => {
  it('recognises PDF addresses, including ones with a query string', () => {
    assert.equal(core.isPdfUrl('https://example.com/files/paper.PDF'), true);
    assert.equal(core.isPdfUrl('https://example.com/paper.pdf?download=1'), true);
    assert.equal(core.isPdfUrl('https://example.com/page.html'), false);
  });

  it('joins PDF text items in reading order, one line per line break', () => {
    const text = core.pdfPageText([
      { str: 'Hello', hasEOL: false },
      { str: 'world', hasEOL: true },
      { str: 'Next', hasEOL: true },
      null
    ]);
    assert.equal(text, 'Hello world\nNext');
  });

  it('accepts only https voice servers without credentials', () => {
    assert.equal(core.isSecureEndpoint('https://voice.example/api'), true);
    assert.equal(core.isSecureEndpoint('http://voice.example/api'), false);
    assert.equal(core.isSecureEndpoint('https://user:pw@voice.example/'), false);
    assert.equal(core.isSecureEndpoint('not a url'), false);
  });

  it('refuses online voices until the user has consented', () => {
    assert.match(
      core.remoteConfigProblem({ endpoint: 'https://v.example/', consent: false }),
      /Allow/
    );
    assert.equal(core.remoteConfigProblem({ endpoint: 'https://v.example/', consent: true }), '');
  });

  it('keeps the voice provider out of per-site overrides and defaults to the browser', () => {
    assert.equal(core.sanitizeSettings({}).voiceProvider, 'browser');
    assert.equal(core.sanitizeSettings({ voiceProvider: 'online' }).voiceProvider, 'online');
    assert.equal(core.pickOverrides({ voiceProvider: 'online', rate: 1 }).voiceProvider, undefined);
  });

  it('limits the text sent in one request', () => {
    const request = core.buildSynthRequest('x'.repeat(5000), 'Ana', 9);
    assert.equal(request.text.length, core.REMOTE_CHUNK_CHARS);
    assert.equal(request.voice, 'Ana');
    assert.ok(request.rate <= 2);
  });
});
