// Shared, side-effect free logic for Read Aloud with Highlight.
//
// This file is loaded before content.js in the page and before popup.js in the
// popup, and it is also required directly by the unit tests in test/. Keeping
// the decision making here (and only the DOM/speech work in the two entry
// points) is what makes the behaviour testable without a browser.

((root, factory) => {
  const api = factory();

  // Node (unit tests). In a content script or an extension page `module` does
  // not exist, so only the global is set there.
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ReadAloudCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  // Chrome silently fails on utterances that are too long.
  const MAX_UTTERANCE_LENGTH = 30000;
  const MIN_SELECTION_LENGTH = 1;

  // Chrome throws a TypeError for out-of-range rate and pitch values.
  // 1 is the natural pace of most voices; slower rates make local voices
  // sound more synthetic, so the default is not slowed down.
  const RATE = { min: 0.5, max: 2, fallback: 1 };
  const PITCH = { min: 0.5, max: 2, fallback: 1 };

  // The speed steps offered as one-click buttons, like a video player.
  const SPEED_STEPS = Object.freeze([0.75, 1, 1.25, 1.5, 1.75, 2]);

  const PRESETS = {
    slow: { rate: 0.8, pitch: 1 },
    normal: { rate: 1, pitch: 1 },
    fast: { rate: 1.25, pitch: 1 }
  };

  // Pages Chrome never lets an extension read.
  const BLOCKED_URL_PREFIXES = [
    'chrome:',
    'chrome-extension:',
    'chrome-untrusted:',
    'chrome-search:',
    'devtools:',
    'edge:',
    'about:',
    'brave:',
    'opera:',
    'vivaldi:',
    'view-source:',
    'data:',
    'blob:'
  ];

  const BLOCKED_HOSTS = ['chrome.google.com/webstore', 'chromewebstore.google.com'];

  const ERROR_MESSAGES = {
    'no-text': 'Nothing to read. Select some text on the page, or open an article and try again.',
    unsupported: 'This browser does not support speech synthesis.',
    unexpected: 'Something went wrong while starting playback. Reload the page and try again.',
    default: 'Could not start reading. Reload the page (F5) and try again.'
  };

  // How the page follows the spoken word.
  const SCROLL = {
    margin: 120, // never let the word sit closer than this to an edge
    anchorRatio: 0.35, // when scrolling down, put the word at 35% of the height
    settle: 16 // two targets closer than this are "already there"
  };

  /**
   * Parses a number and keeps it inside a range, falling back when it is not a
   * usable number at all.
   */
  function clamp(value, min, max, fallback) {
    const number = Number.parseFloat(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
  }

  /**
   * Settings arrive from the popup and from storage, so they are validated
   * before they reach SpeechSynthesisUtterance.
   */
  function normalizeSettings(settings) {
    const input = settings && typeof settings === 'object' ? settings : {};
    return {
      voice: typeof input.voice === 'string' && input.voice ? input.voice : null,
      rate: clamp(input.rate, RATE.min, RATE.max, RATE.fallback),
      pitch: clamp(input.pitch, PITCH.min, PITCH.max, PITCH.fallback)
    };
  }

  /**
   * Splits long text into parts Chrome can speak reliably, preferring sentence
   * boundaries, then word boundaries. Every character is kept, and each part
   * records its offset in the original text so highlighting still lines up.
   */
  function buildSpeechChunks(text, maxLength) {
    const limit = maxLength || MAX_UTTERANCE_LENGTH;
    const value = typeof text === 'string' ? text : '';

    if (value.length <= limit) return [{ text: value, start: 0 }];

    const chunks = [];
    let start = 0;

    while (start < value.length) {
      let end = Math.min(value.length, start + limit);

      if (end < value.length) {
        const windowText = value.slice(start, end);
        let cut = Math.max(
          windowText.lastIndexOf('. '),
          windowText.lastIndexOf('! '),
          windowText.lastIndexOf('? '),
          windowText.lastIndexOf('\n')
        );
        if (cut < limit * 0.5) cut = windowText.lastIndexOf(' ');
        if (cut > 0) end = start + cut + 1;
      }

      chunks.push({ text: value.slice(start, end), start: start });
      start = end;
    }

    return chunks;
  }

  /** True when the selection has nothing speakable in it. */
  function isReadableText(text) {
    return typeof text === 'string' && text.trim().length >= MIN_SELECTION_LENGTH;
  }

  /**
   * Returns a user readable reason when a page can never be read, or null when
   * the page is allowed. `file:` URLs are allowed through on purpose: whether
   * they work depends on the user enabling file access, which is reported later
   * by the injection step.
   */
  function blockedPageReason(url) {
    if (typeof url !== 'string' || url === '') {
      return 'This page cannot be read. Open a normal web page and try again.';
    }

    const lower = url.toLowerCase();
    if (BLOCKED_URL_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      return 'Chrome does not allow extensions to read browser pages (chrome://, the New Tab page, the Web Store, or the built-in PDF viewer). Open a regular website instead.';
    }
    if (BLOCKED_HOSTS.some((host) => lower.includes(host))) {
      return 'Chrome does not allow extensions to read the Chrome Web Store. Open a regular website instead.';
    }

    return null;
  }

  /** Maps an error code from the content script to a message for the popup. */
  function messageForErrorCode(code) {
    return ERROR_MESSAGES[code] || ERROR_MESSAGES.default;
  }

  /**
   * Picks a sensible default voice. Local voices are preferred: they start
   * instantly and report word boundaries, which is what highlighting needs.
   */
  function findDefaultVoiceIndex(voices) {
    const list = Array.isArray(voices) ? voices : [];
    if (list.length === 0) return -1;

    const isLocal = (voice) => voice && voice.localService === true;
    const name = (voice) => String(voice?.name || '').toLowerCase();
    const lang = (voice) => String(voice?.lang || '').toLowerCase();

    // 1. A local Indian English voice
    let index = list.findIndex(
      (voice) => isLocal(voice) && (lang(voice).includes('en-in') || name(voice).includes('india'))
    );
    if (index !== -1) return index;

    // 2. A local English voice
    index = list.findIndex((voice) => isLocal(voice) && lang(voice).startsWith('en'));
    if (index !== -1) return index;

    // 3. Any local voice
    index = list.findIndex(isLocal);
    if (index !== -1) return index;

    return 0;
  }

  /**
   * Finds a stored voice by name, because the order of the voice list changes
   * between sessions and machines. Returns -1 when it is gone.
   */
  function findVoiceIndexByName(voices, name) {
    if (!name || !Array.isArray(voices)) return -1;
    return voices.findIndex((voice) => voice && voice.name === name);
  }

  /**
   * Maps a character offset in the text being read onto the page.
   *
   * `entries` describes the text nodes that make up the reading, in order:
   *   [{ node, start, end, dataStart }]
   * where start/end are offsets in the reading and dataStart is the offset
   * inside the node. Entries are contiguous and sorted, so this is a binary
   * search - and, crucially, it is exact. Repeated text on the page can no
   * longer pull the highlight to the wrong copy, which is what used to make the
   * view jump around.
   *
   * Returns {index, offsetInEntry} or null when the offset is outside the text.
   */
  function findTextPosition(entries, offset) {
    if (!Array.isArray(entries) || entries.length === 0) return null;
    if (!Number.isFinite(offset) || offset < 0) return null;

    let low = 0;
    let high = entries.length - 1;

    while (low <= high) {
      const middle = (low + high) >> 1;
      const entry = entries[middle];

      if (offset < entry.start) {
        high = middle - 1;
      } else if (offset >= entry.end) {
        low = middle + 1;
      } else {
        return { index: middle, offsetInEntry: offset - entry.start };
      }
    }

    return null;
  }

  /**
   * Decides whether the page should scroll, and where to, so the spoken word
   * stays visible.
   *
   * Rules that keep the view still:
   *   - a word that is already comfortably visible never scrolls;
   *   - scrolling down anchors the word at anchorRatio of the viewport, so the
   *     next several lines need no movement at all;
   *   - scrolling up only happens when the word is completely above the
   *     viewport (the user scrolled away), never for a word that is merely
   *     close to the top, which is what used to make the page bounce.
   */
  function planScroll(rect, viewport, scrollY, options) {
    const settings = Object.assign({}, SCROLL, options || {});
    const idle = { scroll: false, top: scrollY, direction: null };

    if (!rect || !viewport) return idle;

    const height = Number(viewport.height) || 0;
    if (height <= 0) return idle;
    if (!Number.isFinite(scrollY) || scrollY < 0) scrollY = 0;

    const top = Number(rect.top) || 0;
    const bottom = Number(rect.bottom) || 0;
    if (bottom === top) return idle; // hidden element

    const margin = Math.min(settings.margin, height * 0.25);
    const anchor = Math.max(0, scrollY + top - height * settings.anchorRatio);

    // Already where we would scroll to: doing it again would only interrupt an
    // animation that is still running.
    if (isSameScrollTarget(anchor, scrollY, settings.settle)) return idle;

    // Below the visible area: follow the reading downwards.
    if (bottom > height - margin) {
      return { scroll: true, top: anchor, direction: 'down' };
    }

    // Completely above the viewport: the user scrolled away, so catch up.
    if (bottom < 0) {
      return { scroll: true, top: anchor, direction: 'up' };
    }

    return idle;
  }

  /**
   * True when two scroll targets are so close that scrolling again would only
   * interrupt the animation that is still running.
   */
  function isSameScrollTarget(a, b, tolerance) {
    const limit = tolerance === undefined ? SCROLL.settle : tolerance;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
    return Math.abs(a - b) < limit;
  }

  // Elements whose text is never spoken. Their text is still part of a DOM
  // range, so it has to be filtered out explicitly.
  const SKIPPED_TAGS = ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'];

  /**
   * True when the text of this element may be spoken. `element` is a plain
   * description: { tagName, hidden, ariaHidden, display }. The caller checks
   * every ancestor of a text node, because a node inside a hidden container is
   * hidden too.
   */
  function isSpeakableElement(element) {
    if (!element) return false;
    if (SKIPPED_TAGS.includes(String(element.tagName || '').toUpperCase())) return false;
    if (element.hidden === true) return false;
    if (String(element.ariaHidden || '').toLowerCase() === 'true') return false;
    if (String(element.display || '').toLowerCase() === 'none') return false;
    return true;
  }

  /** Primary language subtag in lower case: 'fr-CA' gives 'fr', unknown gives ''. */
  function primaryLanguage(tag) {
    if (typeof tag !== 'string') return '';
    const match = /^[a-zA-Z]{2,3}(?![a-zA-Z])/.exec(tag.trim());
    return match ? match[0].toLowerCase() : '';
  }

  /** True when a voice's language is the same as the page's language. */
  function languageMatches(voiceLang, pageLang) {
    const page = primaryLanguage(pageLang);
    return page !== '' && primaryLanguage(voiceLang) === page;
  }

  /**
   * Chooses the voice for a reading. The voice the user picked wins whenever it
   * speaks the page's language. Otherwise a local voice in that language is
   * used, then any voice in that language. With no usable voice for the page,
   * the user's choice is kept, so the page is still read. Returns -1 when the
   * browser has no voices or the choice is unknown and the page language is
   * unknown.
   */
  function chooseVoiceIndex(voices, options) {
    const list = Array.isArray(voices) ? voices : [];
    if (list.length === 0) return -1;

    const settings = options || {};
    const page = primaryLanguage(settings.pageLang);
    const preferred = settings.preferredName
      ? findVoiceIndexByName(list, settings.preferredName)
      : -1;

    if (page === '') return preferred;
    if (preferred !== -1 && languageMatches(list[preferred].lang, page)) return preferred;

    const local = list.findIndex(
      (voice) => voice && voice.localService === true && languageMatches(voice.lang, page)
    );
    if (local !== -1) return local;

    const any = list.findIndex((voice) => voice && languageMatches(voice.lang, page));
    if (any !== -1) return any;

    return preferred;
  }

  /**
   * Form fields whose selected text may be read. Passwords are never read,
   * whatever the user selected. Returns '' when nothing is readable.
   */
  const READABLE_INPUT_TYPES = ['', 'text', 'search', 'url', 'tel', 'email'];

  function readableFieldText(field) {
    if (!field || typeof field !== 'object') return '';
    const tag = String(field.tagName || '').toUpperCase();
    if (tag === 'INPUT') {
      if (!READABLE_INPUT_TYPES.includes(String(field.type || '').toLowerCase())) return '';
    } else if (tag !== 'TEXTAREA') {
      return '';
    }

    const value = typeof field.value === 'string' ? field.value : '';
    const start = Number(field.selectionStart);
    const end = Number(field.selectionEnd);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      return '';
    }
    return value.slice(start, end);
  }

  /**
   * Validates a selection captured by the popup. The popup sends the position
   * of the selection as indexes into the page's text nodes, which is exact even
   * when the same text appears several times. Returns null when it is unusable.
   */
  function normalizeCapture(capture) {
    if (!capture || typeof capture !== 'object') return null;
    if (typeof capture.text !== 'string' || !isReadableText(capture.text)) return null;

    const fields = ['startIndex', 'startOffset', 'endIndex', 'endOffset'];
    for (const name of fields) {
      if (!Number.isInteger(capture[name]) || capture[name] < 0) return null;
    }
    if (capture.endIndex < capture.startIndex) return null;
    if (capture.endIndex === capture.startIndex && capture.endOffset <= capture.startOffset) {
      return null;
    }
    return {
      text: capture.text,
      startIndex: capture.startIndex,
      startOffset: capture.startOffset,
      endIndex: capture.endIndex,
      endOffset: capture.endOffset
    };
  }

  /**
   * True when an element can be scrolled vertically by the user: its overflow
   * allows scrolling and its content is taller than its box.
   */
  function canScrollVertically(style, scrollHeight, clientHeight) {
    const overflow = String(style?.overflowY || '').toLowerCase();
    if (!['auto', 'scroll', 'overlay'].includes(overflow)) return false;
    return Number(scrollHeight) - Number(clientHeight) > 1;
  }

  // Settings -----------------------------------------------------------------

  // Highlight colours that can be used when the default one would hide the
  // word: a light and a dark overlay are included, so light text on a dark page
  // and dark text on a light page both have a usable choice.
  const HIGHLIGHT_CANDIDATES = Object.freeze([
    Object.freeze({ r: 79, g: 70, b: 229, a: 0.35 }),
    Object.freeze({ r: 250, g: 204, b: 21, a: 0.6 }),
    Object.freeze({ r: 0, g: 0, b: 0, a: 0.55 }),
    Object.freeze({ r: 255, g: 255, b: 255, a: 0.7 }),
    Object.freeze({ r: 52, g: 211, b: 153, a: 0.6 }),
    Object.freeze({ r: 56, g: 189, b: 248, a: 0.6 })
  ]);

  // Tints for text that has already been read. Unlike the current-word box,
  // these are painted behind the text, so each candidate must stay visible
  // against the page background without pushing the text below WCAG AA.
  // The names match the ::highlight() rules in content.css.
  const READ_HIGHLIGHT_CANDIDATES = Object.freeze([
    Object.freeze({ name: 'read-aloud-read', r: 100, g: 116, b: 139, a: 0.18 }),
    Object.freeze({ name: 'read-aloud-read-light', r: 148, g: 163, b: 184, a: 0.32 }),
    Object.freeze({ name: 'read-aloud-read-deep', r: 30, g: 41, b: 59, a: 0.26 }),
    Object.freeze({ name: 'read-aloud-read-bright', r: 226, g: 232, b: 240, a: 0.26 })
  ]);
  const READ_HIGHLIGHT_FALLBACK = 'read-aloud-read-underline';
  const READ_HIGHLIGHT_NAMES = Object.freeze([
    ...READ_HIGHLIGHT_CANDIDATES.map((candidate) => candidate.name),
    READ_HIGHLIGHT_FALLBACK
  ]);

  /** Parses a computed `rgb(...)` or `rgba(...)` colour. Returns null when it cannot. */
  function parseColor(value) {
    const match =
      /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+)(%?))?\s*\)/i.exec(
        String(value || '')
      );
    if (!match) return null;
    let alpha = match[4] === undefined ? 1 : Number.parseFloat(match[4]);
    if (match[5] === '%') alpha /= 100;
    return {
      r: Number.parseFloat(match[1]),
      g: Number.parseFloat(match[2]),
      b: Number.parseFloat(match[3]),
      a: Math.min(1, Math.max(0, alpha))
    };
  }

  /** Lays `top` over `bottom` (normal blending). The result is opaque when `bottom` is. */
  function compositeOver(top, bottom) {
    const a = top.a + bottom.a * (1 - top.a);
    if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    const mix = (t, b) => (t * top.a + b * bottom.a * (1 - top.a)) / a;
    return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: a };
  }

  /** Relative luminance of an opaque colour, per WCAG 2.1. */
  function relativeLuminance(color) {
    const channel = (value) => {
      const s = value / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
  }

  /** WCAG contrast ratio between two opaque colours, from 1 to 21. */
  function contrastRatio(first, second) {
    const a = relativeLuminance(first);
    const b = relativeLuminance(second);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  /**
   * Chooses the highlight colour that keeps the word readable: the candidate whose
   * overlay, laid on the page background, has the most contrast with the text.
   * Returns { css, ratio }.
   */
  function pickHighlightColor(textColor, pageColor, candidates) {
    const list = Array.isArray(candidates) && candidates.length ? candidates : HIGHLIGHT_CANDIDATES;
    let best = null;
    for (const candidate of list) {
      const shown = compositeOver(candidate, pageColor);
      const ratio = contrastRatio(shown, textColor);
      if (!best || ratio > best.ratio) {
        best = {
          css:
            'rgba(' +
            candidate.r +
            ', ' +
            candidate.g +
            ', ' +
            candidate.b +
            ', ' +
            candidate.a +
            ')',
          ratio: ratio
        };
      }
    }
    return best;
  }

  /**
   * Chooses the already-read highlight variant for a text colour over one or
   * more possible page backgrounds (several when the CSS background is a
   * gradient). A candidate is usable only when, on every background sample, it
   * is visibly different from the background AND keeps the text at WCAG AA
   * contrast (4.5:1). The soft slate default gets a preference on light pages;
   * dark and mid-tone pages fall back to a light or deep tint. Returns
   * { name, css, visibility, textContrast, score } or null when no tint is safe,
   * in which case the caller uses the underlined fallback highlight.
   */
  function pickReadHighlight(textColor, pageColors, candidates, options) {
    if (!textColor) return null;
    const pages = (Array.isArray(pageColors) ? pageColors : [pageColors]).filter(
      (color) =>
        color && Number.isFinite(color.r) && Number.isFinite(color.g) && Number.isFinite(color.b)
    );
    if (pages.length === 0) return null;

    const list =
      Array.isArray(candidates) && candidates.length ? candidates : READ_HIGHLIGHT_CANDIDATES;
    const settings = options || {};
    const minVisibility = Number.isFinite(settings.minVisibility) ? settings.minVisibility : 1.2;
    const minTextContrast = Number.isFinite(settings.minTextContrast)
      ? settings.minTextContrast
      : 4.5;
    const allLight = pages.every((page) => relativeLuminance(page) >= 0.45);

    let best = null;
    for (const candidate of list) {
      let visibility = Infinity;
      let textContrast = Infinity;
      for (const page of pages) {
        const shown = compositeOver(candidate, page);
        visibility = Math.min(visibility, contrastRatio(shown, page));
        textContrast = Math.min(textContrast, contrastRatio(shown, textColor));
      }
      if (visibility < minVisibility || textContrast < minTextContrast) continue;

      // Cap visibility so a heavier tint does not always win; the default gets
      // a small bonus on light pages where it is the calmest choice.
      const bonus = candidate.name === 'read-aloud-read' && allLight ? 0.35 : 0;
      const score = Math.min(visibility, 1.5) + bonus;
      if (!best || score > best.score) {
        best = {
          name: candidate.name,
          css:
            'rgba(' +
            candidate.r +
            ', ' +
            candidate.g +
            ', ' +
            candidate.b +
            ', ' +
            candidate.a +
            ')',
          visibility: visibility,
          textContrast: textContrast,
          score: score
        };
      }
    }
    return best;
  }

  /**
   * The next (direction > 0) or previous speed step after `rate`. A rate between
   * two steps moves to the nearest step in that direction, and the result never
   * leaves the step list.
   */
  function nextSpeed(rate, direction) {
    const current = clamp(rate, RATE.min, RATE.max, RATE.fallback);
    if (direction > 0) {
      const above = SPEED_STEPS.find((step) => step > current + 1e-9);
      return above === undefined ? SPEED_STEPS[SPEED_STEPS.length - 1] : above;
    }
    const below = [...SPEED_STEPS].reverse().find((step) => step < current - 1e-9);
    return below === undefined ? SPEED_STEPS[0] : below;
  }

  const DEFAULT_SETTINGS = Object.freeze({
    rate: 1,
    pitch: 1,
    voice: '',
    voicesByLanguage: {},
    readerMode: true,
    highlight: 'box',
    miniPlayer: true,
    voiceProvider: 'browser'
  });

  const HIGHLIGHT_STYLES = ['box', 'underline', 'contrast', 'off'];
  const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS);

  /** Normalises one settings object. Unknown or invalid values fall back to the defaults. */
  function sanitizeSettings(input) {
    const src = input && typeof input === 'object' ? input : {};
    return {
      rate: clamp(src.rate, RATE.min, RATE.max, DEFAULT_SETTINGS.rate),
      pitch: clamp(src.pitch, PITCH.min, PITCH.max, DEFAULT_SETTINGS.pitch),
      voice: typeof src.voice === 'string' ? src.voice : '',
      voicesByLanguage: sanitizeVoiceMap(src.voicesByLanguage),
      readerMode: src.readerMode !== false,
      highlight: HIGHLIGHT_STYLES.includes(src.highlight)
        ? src.highlight
        : DEFAULT_SETTINGS.highlight,
      miniPlayer: src.miniPlayer !== false,
      voiceProvider: src.voiceProvider === 'online' ? 'online' : 'browser'
    };
  }

  /** Keeps only the voice-per-language entries that are usable. */
  function sanitizeVoiceMap(map) {
    const result = {};
    if (!map || typeof map !== 'object') return result;
    for (const [language, name] of Object.entries(map).slice(0, 50)) {
      const key = primaryLanguage(language);
      if (key && typeof name === 'string' && name) result[key] = name;
    }
    return result;
  }

  /** The settings a page-specific override may change. */
  function pickOverrides(input) {
    const result = {};
    if (!input || typeof input !== 'object') return result;
    for (const key of SETTING_KEYS) {
      if (key === 'voicesByLanguage' || key === 'voiceProvider') continue; // global, not per site
      if (input[key] !== undefined) result[key] = input[key];
    }
    return result;
  }

  /** The host name used as the key for per-site settings, or '' when there is none. */
  function hostOf(url) {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch (_e) {
      return '';
    }
  }

  /**
   * The settings used for one reading: the saved global settings, with any
   * override saved for this page's host applied on top.
   * \`stored\` is { ...global settings, siteSettings: { host: overrides } }.
   */
  function resolveSettings(stored, url) {
    const global = sanitizeSettings(stored);
    const host = hostOf(url);
    const site = host && stored?.siteSettings ? stored.siteSettings[host] : null;
    if (!site || typeof site !== 'object') return global;
    return sanitizeSettings(Object.assign({}, global, pickOverrides(site)));
  }

  /** Checks an imported settings file and returns clean values, or throws. */
  function validateImport(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('This is not a Read Aloud settings file.');
    }
    const settings = sanitizeSettings(data.settings);
    const siteSettings = {};
    const sites =
      data.siteSettings && typeof data.siteSettings === 'object' ? data.siteSettings : {};
    for (const [host, overrides] of Object.entries(sites).slice(0, 200)) {
      if (host.length <= 253 && /^[a-z0-9.-]+$/i.test(host)) {
        siteSettings[host.toLowerCase()] = pickOverrides(overrides);
      }
    }
    return { settings: settings, siteSettings: siteSettings };
  }

  // Speech text clean-up --------------------------------------------------------

  // Each rule rewrites one kind of text before it is spoken. The spoken text is
  // not the page text, so every character keeps a map back to the page: that is
  // what keeps the highlight on the right word.
  const CLEAN_RULES = [
    { re: /(?:https?:\/\/|www\.)[^\s<>"']*[^\s<>"'.,;:!?)\]]/, replace: 'link' },
    { re: /\[(?:\d+(?:\s*[,–-]\s*\d+)*|citation needed|note \d+)\]/, replace: '' },
    { re: /\be\.\s?g\./, replace: 'for example' },
    { re: /\bi\.\s?e\./, replace: 'that is' },
    { re: /\betc\./, replace: 'et cetera' },
    { re: /\bvs\./, replace: 'versus' },
    { re: /\bapprox\./, replace: 'approximately' },
    { re: /\bDr\./, replace: 'Doctor' },
    { re: /\bMrs\./, replace: 'Missus' },
    { re: /\bMr\./, replace: 'Mister' },
    { re: /\bMs\./, replace: 'Miss' },
    { re: /\p{Extended_Pictographic}️?/u, replace: '' }
  ];
  const CLEAN_PATTERN = new RegExp(
    CLEAN_RULES.map((rule) => '(' + rule.re.source + ')').join('|'),
    'giu'
  );

  /**
   * Rewrites text for speech: links become "link", abbreviations are spelt out,
   * citation markers and emoji are dropped. Returns { text, map }, where map[i]
   * is the offset in the original text that spoken character i came from.
   */
  function cleanForSpeech(input) {
    const text = typeof input === 'string' ? input : '';
    const out = [];
    const map = [];
    let last = 0;

    const copy = (from, to) => {
      for (let i = from; i < to; i++) {
        out.push(text[i]);
        map.push(i);
      }
    };

    for (const match of text.matchAll(CLEAN_PATTERN)) {
      copy(last, match.index);
      const ruleIndex = match.slice(1).findIndex((group) => group !== undefined);
      const replacement = CLEAN_RULES[ruleIndex].replace;
      // Spread the replacement over the original words it stands for, so the
      // highlight of "link" or "for example" covers the words on the page.
      for (let i = 0; i < replacement.length; i++) {
        out.push(replacement[i]);
        map.push(match.index + Math.floor((i * match[0].length) / replacement.length));
      }
      last = match.index + match[0].length;
    }
    copy(last, text.length);

    return { text: out.join(''), map: map };
  }

  /** The first spoken index that comes from original offset \`offset\` or later. */
  function speechIndexFor(map, offset) {
    if (!Array.isArray(map)) return offset;
    let low = 0;
    let high = map.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (map[middle] < offset) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  /** The original offset of a spoken index. */
  function originalIndexFor(map, index) {
    if (!Array.isArray(map) || map.length === 0) return index;
    return map[Math.min(Math.max(0, index), map.length - 1)];
  }

  // Sentences and paragraphs ----------------------------------------------------

  /** Offsets where sentences start, always including 0. */
  function sentenceStarts(input) {
    const text = typeof input === 'string' ? input : '';
    const starts = [0];
    const pattern = /[.!?…]+["')\]]*\s+(?=\S)|\n+(?=\S)/g;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      starts.push(match.index + match[0].length);
    }
    return Array.from(new Set(starts)).sort((a, b) => a - b);
  }

  /** Offsets where paragraphs start (a line break ends a paragraph), always including 0. */
  function paragraphStarts(input) {
    const text = typeof input === 'string' ? input : '';
    const starts = [0];
    const pattern = /\n+(?=\S)/g;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      starts.push(match.index + match[0].length);
    }
    return Array.from(new Set(starts)).sort((a, b) => a - b);
  }

  /** The first start after \`offset\`, or null when reading is already in the last one. */
  function nextStart(starts, offset) {
    const later = starts.find((start) => start > offset);
    return later === undefined ? null : later;
  }

  /**
   * The start to go back to. Well into a unit that means the start of that unit,
   * so the listener hears it again; in its first two characters it means the
   * unit before, so a second press always moves backwards.
   */
  function previousStart(starts, offset) {
    let current = 0;
    let before = 0;
    for (const start of starts) {
      if (start <= offset) {
        before = current;
        current = start;
      }
    }
    return offset - current > 2 ? current : before;
  }

  // Progress --------------------------------------------------------------------

  const SPEECH_CHARS_PER_SECOND = 15; // an average voice at rate 1

  /** Rough time left to speak \`remainingChars\` at a rate. */
  function estimateRemainingSeconds(remainingChars, rate) {
    const speed = clamp(rate, RATE.min, RATE.max, DEFAULT_SETTINGS.rate);
    return Math.max(0, Math.round(Math.max(0, remainingChars) / (SPEECH_CHARS_PER_SECOND * speed)));
  }

  /** A short, stable fingerprint of a text, used to check a saved position is for the same text. */
  function textFingerprint(input) {
    const text = typeof input === 'string' ? input : '';
    let hash = 5381;
    for (let i = 0; i < text.length; i++) {
      hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
    }
    return text.length + ':' + (hash >>> 0).toString(16);
  }

  /** Storage key for the saved reading position of a page (the fragment is ignored). */
  function resumeKeyFor(url) {
    try {
      const parsed = new URL(url);
      return 'resume:' + parsed.origin + parsed.pathname + parsed.search;
    } catch (_e) {
      return '';
    }
  }

  /** True when a saved position can be offered for this text. */
  function canResume(saved, text) {
    if (!saved || typeof saved !== 'object' || typeof text !== 'string') return false;
    if (saved.fingerprint !== textFingerprint(text)) return false;
    return Number.isInteger(saved.offset) && saved.offset > 0 && saved.offset < text.length - 20;
  }

  // Boilerplate and reader mode -------------------------------------------------

  const BOILERPLATE_TAGS = [
    'NAV',
    'ASIDE',
    'FOOTER',
    'FORM',
    'IFRAME',
    'BUTTON',
    'SELECT',
    'DIALOG'
  ];
  const BOILERPLATE_ROLES = [
    'navigation',
    'complementary',
    'contentinfo',
    'search',
    'banner',
    'dialog',
    'alertdialog'
  ];
  const BOILERPLATE_WORDS = [
    'nav',
    'navbar',
    'menu',
    'sidebar',
    'footer',
    'comment',
    'comments',
    'advert',
    'ad',
    'ads',
    'advertisement',
    'sponsor',
    'sponsored',
    'promo',
    'cookie',
    'consent',
    'newsletter',
    'subscribe',
    'share',
    'sharing',
    'social',
    'related',
    'recommended',
    'outbrain',
    'taboola',
    'breadcrumb',
    'breadcrumbs',
    'pagination',
    'popup',
    'modal',
    'disqus',
    'paywall'
  ];

  /**
   * True for menus, sidebars, ads, comments, share bars and similar page
   * furniture that reader mode leaves out. Matches whole words of the class
   * and id, so "header" or "reader" are not caught by "ad".
   * \`element\` is { tagName, role, className, id }.
   */
  function isBoilerplateElement(element) {
    if (!element) return false;
    if (BOILERPLATE_TAGS.includes(String(element.tagName || '').toUpperCase())) return true;
    if (BOILERPLATE_ROLES.includes(String(element.role || '').toLowerCase())) return true;
    const words = (String(element.className || '') + ' ' + String(element.id || ''))
      .toLowerCase()
      .split(/[^a-z0-9]+/);
    return words.some((word) => BOILERPLATE_WORDS.includes(word));
  }

  /**
   * How much an element looks like article text: its text, less the part that
   * is links (navigation is mostly links).
   */
  function articleScore(textLength, linkLength) {
    const text = Math.max(0, Number(textLength) || 0);
    const links = Math.max(0, Number(linkLength) || 0);
    if (text === 0) return 0;
    return text * (1 - Math.min(1, links / text));
  }

  // Voice provider ---------------------------------------------------------------
  // 'browser' (default) speaks with the voices in the browser and sends nothing
  // anywhere. 'online' sends the text to a voice server the user configured
  // and allowed; it is never switched on by default.

  const REMOTE_CHUNK_CHARS = 2000; // longest text sent to a voice server in one request
  const MAX_QUEUE_ITEMS = 50;

  /** True for an https address without credentials in it. */
  function isSecureEndpoint(url) {
    try {
      const parsed = new URL(String(url || ''));
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch (_e) {
      return false;
    }
  }

  /** Why the online voice cannot be used with this configuration, or '' when it can. */
  function remoteConfigProblem(config) {
    if (!config || typeof config !== 'object') return 'The online voice is not set up yet.';
    if (!config.consent) return 'Allow online voices in the settings page first.';
    if (!isSecureEndpoint(config.endpoint)) return 'The voice server must use an https address.';
    return '';
  }

  /** The body sent to a voice server for one part of the text. */
  function buildSynthRequest(text, voice, rate) {
    const speed = clamp(rate, RATE.min, RATE.max, DEFAULT_SETTINGS.rate);
    return {
      text: String(text || '').slice(0, REMOTE_CHUNK_CHARS),
      voice: String(voice || ''),
      rate: speed
    };
  }

  // Transcripts -----------------------------------------------------------------

  /** mm:ss, or h:mm:ss from one hour on. */
  function formatClock(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (value) => String(value).padStart(2, '0');
    return hours > 0
      ? hours + ':' + pad(minutes) + ':' + pad(secs)
      : pad(minutes) + ':' + pad(secs);
  }

  /**
   * One line per paragraph, with the time it is reached at the given speed
   * (estimated from the character count, as estimateRemainingSeconds does).
   */
  function transcriptLines(text, rate) {
    const source = typeof text === 'string' ? text : '';
    const speed = clamp(rate, RATE.min, RATE.max, DEFAULT_SETTINGS.rate);
    const starts = paragraphStarts(source);
    const lines = [];
    for (let i = 0; i < starts.length; i++) {
      const from = starts[i];
      const to = i + 1 < starts.length ? starts[i + 1] : source.length;
      const body = source.slice(from, to).replace(/\s+/g, ' ').trim();
      if (body) lines.push({ seconds: from / (SPEECH_CHARS_PER_SECOND * speed), text: body });
    }
    return lines;
  }

  /** Markdown or plain text transcript. Anything other than 'markdown' gives plain text. */
  function formatTranscript(lines, meta) {
    const info = meta || {};
    const title = String(info.title || 'Read Aloud transcript').trim();
    const source = info.url ? String(info.url) : '';
    const markdown = info.format === 'markdown';
    let out = markdown ? '# ' + title + '\n\n' : title + '\n';
    if (source) out += (markdown ? 'Source: ' : 'Source: ') + source + '\n';
    out += '\n';
    for (const line of lines || []) {
      const stamp = '[' + formatClock(line.seconds) + ']';
      out += (markdown ? '**' + stamp + '** ' : stamp + ' ') + line.text + '\n\n';
    }
    return out;
  }

  // Reading queue ---------------------------------------------------------------

  /** Keeps only well-formed queue entries. */
  function queueSanitize(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const items = [];
    for (const entry of raw) {
      const url = entry && typeof entry.url === 'string' ? entry.url : '';
      if (!/^(https?|file):\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      items.push({ url: url, title: String(entry.title || url).slice(0, 200) });
      if (items.length >= MAX_QUEUE_ITEMS) break;
    }
    return items;
  }

  /** Adds an item unless it is already queued or the queue is full. */
  function queueAdd(queue, item) {
    const list = queueSanitize(queue);
    const url = item && typeof item.url === 'string' ? item.url : '';
    if (!/^(https?|file):\/\//i.test(url)) return list;
    if (list.some((entry) => entry.url === url) || list.length >= MAX_QUEUE_ITEMS) return list;
    return list.concat([{ url: url, title: String(item?.title || url).slice(0, 200) }]);
  }

  // PDF and page addresses -------------------------------------------------------

  /** True when the address points at a PDF file (the path ends in .pdf). */
  function isPdfUrl(url) {
    try {
      return /\.pdf$/i.test(new URL(String(url || '')).pathname);
    } catch (_e) {
      return false;
    }
  }

  /** The text of one PDF page from its text items ({ str, hasEOL }), in reading order. */
  function pdfPageText(items) {
    let text = '';
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item.str !== 'string') continue;
      text += item.str + (item.hasEOL ? '\n' : ' ');
    }
    return text
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  return {
    MAX_UTTERANCE_LENGTH: MAX_UTTERANCE_LENGTH,
    REMOTE_CHUNK_CHARS: REMOTE_CHUNK_CHARS,
    formatClock: formatClock,
    transcriptLines: transcriptLines,
    formatTranscript: formatTranscript,
    queueSanitize: queueSanitize,
    queueAdd: queueAdd,
    isPdfUrl: isPdfUrl,
    pdfPageText: pdfPageText,
    isSecureEndpoint: isSecureEndpoint,
    remoteConfigProblem: remoteConfigProblem,
    buildSynthRequest: buildSynthRequest,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    pickOverrides: pickOverrides,
    HIGHLIGHT_STYLES: HIGHLIGHT_STYLES,
    sanitizeSettings: sanitizeSettings,
    resolveSettings: resolveSettings,
    validateImport: validateImport,
    hostOf: hostOf,
    cleanForSpeech: cleanForSpeech,
    speechIndexFor: speechIndexFor,
    originalIndexFor: originalIndexFor,
    sentenceStarts: sentenceStarts,
    paragraphStarts: paragraphStarts,
    nextStart: nextStart,
    previousStart: previousStart,
    estimateRemainingSeconds: estimateRemainingSeconds,
    textFingerprint: textFingerprint,
    resumeKeyFor: resumeKeyFor,
    canResume: canResume,
    isBoilerplateElement: isBoilerplateElement,
    articleScore: articleScore,
    isSpeakableElement: isSpeakableElement,
    primaryLanguage: primaryLanguage,
    languageMatches: languageMatches,
    chooseVoiceIndex: chooseVoiceIndex,
    readableFieldText: readableFieldText,
    normalizeCapture: normalizeCapture,
    canScrollVertically: canScrollVertically,
    MIN_SELECTION_LENGTH: MIN_SELECTION_LENGTH,
    RATE: RATE,
    PITCH: PITCH,
    PRESETS: PRESETS,
    SPEED_STEPS: SPEED_STEPS,
    nextSpeed: nextSpeed,
    HIGHLIGHT_CANDIDATES: HIGHLIGHT_CANDIDATES,
    READ_HIGHLIGHT_CANDIDATES: READ_HIGHLIGHT_CANDIDATES,
    READ_HIGHLIGHT_FALLBACK: READ_HIGHLIGHT_FALLBACK,
    READ_HIGHLIGHT_NAMES: READ_HIGHLIGHT_NAMES,
    parseColor: parseColor,
    compositeOver: compositeOver,
    contrastRatio: contrastRatio,
    pickHighlightColor: pickHighlightColor,
    pickReadHighlight: pickReadHighlight,
    SCROLL: SCROLL,
    BLOCKED_URL_PREFIXES: BLOCKED_URL_PREFIXES,
    clamp: clamp,
    normalizeSettings: normalizeSettings,
    buildSpeechChunks: buildSpeechChunks,
    isReadableText: isReadableText,
    blockedPageReason: blockedPageReason,
    messageForErrorCode: messageForErrorCode,
    findDefaultVoiceIndex: findDefaultVoiceIndex,
    findVoiceIndexByName: findVoiceIndexByName,
    findTextPosition: findTextPosition,
    planScroll: planScroll,
    isSameScrollTarget: isSameScrollTarget
  };
});
