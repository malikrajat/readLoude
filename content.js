// Read Aloud with Highlight - content script.
//
// Injected into every page (see manifest.json). It reads the current selection
// aloud, or the main article when nothing is selected, using the browser's
// built-in Web Speech API.
//
// Privacy note: this script never sends page content anywhere. All speech is
// produced locally by speechSynthesis. Reading positions are kept in
// chrome.storage.local on this computer only.

// Prevent multiple injections. The popup injects this file manually when a page
// was already open before the extension was installed. After the extension is
// reloaded, an older copy on the page is orphaned (its chrome.runtime is gone)
// and cannot hear messages any more, so it is replaced rather than skipped.
// Nothing is declared at the top level here, because the same script can run
// again in the same world and a repeated `const` would throw.
if (window.readAloudExtensionLoaded?.isAlive?.() !== true) {
  if (window.readAloudExtensionLoaded) {
    // Stop anything the orphaned copy is still speaking.
    try {
      speechSynthesis.cancel();
    } catch (_e) {
      /* speech is not available on this page */
    }
  }
  window.readAloudExtensionLoaded = {
    isAlive: () => {
      try {
        return Boolean(chrome?.runtime?.id);
      } catch (_e) {
        return false;
      }
    }
  };

  // Pure logic lives in lib/core.js, which this file expects to be loaded first
  // (see manifest.json and lib/core.js for the unit tests that cover it).
  const core = window.ReadAloudCore;
  // Wording comes from lib/i18n.js when it is loaded, English otherwise.
  const t = (key, fallback) =>
    window.ReadAloudI18n ? window.ReadAloudI18n.t(key, fallback) : fallback;

  // Tunables -----------------------------------------------------------------
  const DEBUG = false; // set to true to get verbose logging in the page console
  const VOICES_TIMEOUT_MS = 1500; // stop waiting for the 'voiceschanged' event
  const SPEAK_DELAY_MS = 150; // Chrome can drop an utterance queued right after cancel()
  const KEEP_ALIVE_MS = 10000; // Chrome bug workaround: long speech dies after ~15s
  const BOUNDARY_CHECK_MS = 2000; // detect voices that never fire boundary events
  const TOAST_TIMEOUT_MS = 6000;
  const PROGRESS_SAVE_MS = 3000; // how often the reading position is saved
  const PROGRESS_UI_MS = 250; // how often the mini player is redrawn
  const ARTICLE_MIN_SCORE = 200;
  const READ_HIGHLIGHT_NAME = 'read-aloud-read'; // default CSS Custom Highlight name
  const READ_HIGHLIGHT_FALLBACK = core?.READ_HIGHLIGHT_FALLBACK || 'read-aloud-read-underline';
  const READ_HIGHLIGHT_NAMES = core?.READ_HIGHLIGHT_NAMES || [
    READ_HIGHLIGHT_NAME,
    'read-aloud-read-light',
    'read-aloud-read-deep',
    'read-aloud-read-bright',
    READ_HIGHLIGHT_FALLBACK
  ];

  // Elements that start a new line when the text is spoken.
  const BLOCK_TAGS = new Set([
    'ADDRESS',
    'ARTICLE',
    'ASIDE',
    'BLOCKQUOTE',
    'DD',
    'DIV',
    'DL',
    'DT',
    'FIELDSET',
    'FIGCAPTION',
    'FIGURE',
    'FOOTER',
    'FORM',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HEADER',
    'LI',
    'MAIN',
    'NAV',
    'OL',
    'P',
    'PRE',
    'SECTION',
    'TABLE',
    'TD',
    'TH',
    'TR',
    'UL'
  ]);

  // Speech state -------------------------------------------------------------
  let isReading = false;
  let isPaused = false;
  let pausedByVisibility = false;
  let currentSettings = core.sanitizeSettings({});
  let originalSelection = null;
  let originalText = ''; // The text being read, as the page shows it
  let readingSource = 'live'; // 'live', 'field', 'popup', 'tracked' or 'article'
  let lastMatchOffset = -1; // Position of the last matched word in the page text
  let speechSession = 0; // Invalidates callbacks from an older utterance
  let finished = false;

  // The text as it is spoken (abbreviations spelt out, links shortened) and the
  // map from each spoken character back to originalText.
  let speechText = '';
  let speechMap = [];
  let textStarts = { sentences: [0], paragraphs: [0] };
  let currentOffset = 0; // offset in originalText of the word being spoken

  // Exact map from offsets in originalText to text nodes on the page. Building
  // it once per reading is what stops repeated text on the page from dragging
  // the highlight (and the viewport) to the wrong copy.
  let rangeEntries = [];
  let rangeAdjust = 0;
  let lastScrollTarget = null;
  let lastScrollContainer = null; // the element that lastScrollTarget refers to
  let highlightEnabled = true; // false for form fields, whose text is not in the DOM
  // Text index used by the whole-page search fallback. Built once per reading,
  // because rebuilding it for every word boundary is slow on large pages.
  let fallbackIndex = null;

  // Last selection seen by the page (opening the popup clears the live one)
  let lastValidRange = null;
  let lastValidText = '';

  // Chunked speech state (only used for very long texts) ----------------------
  let speechChunks = []; // [{ text, start }] - start is an offset inside speechText
  let keepAliveInterval = null;
  let boundaryCheckTimeout = null;
  let boundaryEventFired = false;
  let voiceLoadTimeout = null;
  let toastTimeout = null;

  let floatingHighlight = null;
  let readHighlights = new Map(); // highlight name -> CSS Highlight for already-read text
  let readHighlightRanges = new Map(); // entry index -> { node, range, endOffset, name }
  let readHighlightEntries = null; // the rangeEntries the read highlight was built from
  let readHighlightEnd = 0; // mapped offset in the reading that is tinted so far
  let readHighlightActive = false; // true while already-read text is tinted
  // <audio> element playing one part of an online voice (null for browser voices)
  let remoteAudio = null;

  // Sleep timer, progress saving and the mini player ----------------------------
  let sleepTimeout = null;
  let sleepEndsAt = 0;
  let progressSaveAt = 0;
  let miniUpdateAt = 0;
  let miniPlayer = null; // { box, play, fill, time }
  let miniDismissed = false; // the user closed the player on this page

  const log = DEBUG ? console.log.bind(console, '[Read Aloud]') : () => {};
  const warn = console.warn.bind(console, '[Read Aloud]');

  // Helpers ------------------------------------------------------------------

  function clearSpeechTimers() {
    if (keepAliveInterval) {
      clearInterval(keepAliveInterval);
      keepAliveInterval = null;
    }
    if (boundaryCheckTimeout) {
      clearTimeout(boundaryCheckTimeout);
      boundaryCheckTimeout = null;
    }
    if (voiceLoadTimeout) {
      clearTimeout(voiceLoadTimeout);
      voiceLoadTimeout = null;
    }
  }

  /** Cancels speech and every pending timer, without touching highlights. */
  function cancelSpeech() {
    speechSession++; // All callbacks of the previous utterance become no-ops
    stopRemoteAudio();
    try {
      speechSynthesis.cancel();
    } catch (e) {
      warn('Could not cancel speech:', e);
    }
    clearSpeechTimers();
    isReading = false;
    isPaused = false;
  }

  /** Small non-blocking message shown inside the page (it never blocks the UI). */
  function showToast(message) {
    try {
      const host = document.body || document.documentElement;
      if (!host) return;

      let toast = document.getElementById('read-aloud-toast');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = 'read-aloud-toast';
        toast.setAttribute('role', 'status');
        host.appendChild(toast);
      }
      toast.textContent = message;

      if (toastTimeout) clearTimeout(toastTimeout);
      toastTimeout = setTimeout(() => {
        toastTimeout = null;
        try {
          if (toast.parentNode) toast.parentNode.removeChild(toast);
        } catch (_e) {
          /* the page navigated away */
        }
      }, TOAST_TIMEOUT_MS);
    } catch (e) {
      warn('Could not show the on-page message:', e);
    }
  }

  function isExtensionContextValid() {
    try {
      return Boolean(chrome?.runtime?.id);
    } catch (_e) {
      return false;
    }
  }

  function notifyPopup(message) {
    if (!isExtensionContextValid()) return;
    try {
      const result = chrome.runtime.sendMessage(message);
      if (result && typeof result.catch === 'function') {
        result.catch(() => {}); // The popup is usually closed while reading
      }
    } catch (e) {
      log('Could not notify the popup:', e);
    }
  }

  function getVoices() {
    try {
      return speechSynthesis.getVoices() || [];
    } catch (_e) {
      return [];
    }
  }

  /** The language the page declares, for example "fr" or "en-GB", or "" if none. */
  function pageLanguage() {
    try {
      return String(document.documentElement?.lang || '').trim();
    } catch (_e) {
      return '';
    }
  }

  /** The voice to use: the one saved for this language, else the one chosen. */
  function preferredVoiceName(pageLang) {
    const language = core.primaryLanguage(pageLang);
    const byLanguage = currentSettings.voicesByLanguage || {};
    return (language && byLanguage[language]) || currentSettings.voice || '';
  }

  function safeComputedStyle(element) {
    try {
      return typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(element)
        : null;
    } catch (_e) {
      return null;
    }
  }

  /**
   * Returns a predicate that says whether a text node may be spoken. A text
   * node is skipped when it, or any ancestor up to the body, is a script, a
   * style or hidden. The answer per element is cached for one pass.
   */
  function createSpeakableCheck() {
    const cache = new Map();

    const elementIsSpeakable = (element) => {
      if (cache.has(element)) return cache.get(element);
      const value = core.isSpeakableElement(describeElement(element));
      cache.set(element, value);
      return value;
    };

    return (node) => {
      let element = composedParent(node);
      while (element && element !== document.body && element !== document.documentElement) {
        if (!elementIsSpeakable(element)) return false;
        element = composedParent(element);
      }
      return true;
    };
  }

  /** The element as lib/core.js describes it: tag, hidden state and computed display. */
  function describeElement(element) {
    const style = safeComputedStyle(element);
    return {
      tagName: element.tagName,
      hidden: element.hidden === true,
      ariaHidden: element.getAttribute ? element.getAttribute('aria-hidden') : null,
      display: style ? style.display : ''
    };
  }

  /** True for menus, sidebars, ads and comments (reader mode leaves them out). */
  function isBoilerplateNode(element) {
    const className =
      typeof element.className === 'string' ? element.className : element.className?.baseVal || '';
    return core.isBoilerplateElement({
      tagName: element.tagName,
      role: element.getAttribute ? element.getAttribute('role') : null,
      className: className,
      id: element.id || ''
    });
  }

  /** The block element a text node sits in, or null. */
  function blockOf(node) {
    let element = composedParent(node);
    while (element) {
      if (BLOCK_TAGS.has(element.tagName)) return element;
      element = composedParent(element);
    }
    return null;
  }

  // Shadow DOM ---------------------------------------------------------------
  // Web components keep their text inside shadow roots, which document queries
  // and TreeWalker do not enter. Only open shadow roots can be read: a closed
  // one cannot be reached from a content script at all.

  /** The parent in the composed tree: a shadow root's child reports its host. */
  function composedParent(node) {
    return node.parentElement || node.parentNode?.host || null;
  }

  /** Every open shadow root under `root`, including roots nested inside them. */
  function shadowRootsIn(root) {
    const roots = [];
    if (!root || typeof document.createTreeWalker !== 'function') return roots;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode: (element) => {
        if (element.shadowRoot) {
          roots.push(element.shadowRoot, ...shadowRootsIn(element.shadowRoot));
        }
        return NodeFilter.FILTER_SKIP;
      }
    });
    while (walker.nextNode());
    return roots;
  }

  /** Elements with this tag in the page, including those inside shadow roots. */
  function elementsByTag(tag) {
    const found = Array.from(document.getElementsByTagName(tag));
    for (const shadow of shadowRootsIn(document.body)) {
      if (typeof shadow.querySelectorAll === 'function') {
        found.push(...shadow.querySelectorAll(tag));
      }
    }
    return found;
  }

  /**
   * Text nodes under `root` in reading order. The walk enters open shadow roots
   * and the content slotted into them, and skips scripts, styles, hidden
   * elements and the reader's own elements whole. `accept(node)` decides which
   * text nodes are kept; `skip(element)` (optional) drops whole elements.
   */
  function collectTextNodes(root, accept, skip) {
    const found = [];
    if (!root) return found;

    if (root.nodeType === Node.TEXT_NODE) {
      if (accept(root)) found.push(root);
      return found;
    }
    // The root itself can be a host; its shadow content is what is rendered.
    if (root.shadowRoot) return collectTextNodes(root.shadowRoot, accept, skip);

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
          if (accept(node)) found.push(node);
          return NodeFilter.FILTER_REJECT;
        }
        if (isOwnElement(node)) return NodeFilter.FILTER_REJECT;
        if (!core.isSpeakableElement(describeElement(node))) return NodeFilter.FILTER_REJECT;
        if (skip?.(node)) return NodeFilter.FILTER_REJECT;
        // A <slot> shows the light DOM nodes assigned to it.
        if (node.localName === 'slot' && typeof node.assignedNodes === 'function') {
          for (const assigned of node.assignedNodes({ flatten: true })) {
            found.push(...collectTextNodes(assigned, accept, skip));
          }
          return NodeFilter.FILTER_REJECT;
        }
        // A host shows its shadow content; its own light children are only
        // shown where a slot places them, which the branch above handles.
        if (node.shadowRoot) {
          found.push(...collectTextNodes(node.shadowRoot, accept, skip));
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      }
    });
    while (walker.nextNode());
    return found;
  }

  /** Length of the text that is rendered inside an element, shadow content included. */
  function composedTextLength(element, readerMode) {
    let length = 0;
    const skip = readerMode ? isBoilerplateNode : null;
    for (const node of collectTextNodes(element, () => true, skip)) {
      length += (node.textContent || '').trim().length;
    }
    return length;
  }

  /** Length of the text inside links, which navigation is mostly made of. */
  function linkTextLength(element) {
    if (typeof element.querySelectorAll !== 'function') return 0;
    let length = 0;
    for (const link of element.querySelectorAll('a')) {
      length += (link.textContent || '').trim().length;
    }
    return length;
  }

  /** True when the same tree (the document or one shadow root) holds both nodes. */
  function sameTree(a, b) {
    if (typeof a.getRootNode !== 'function' || typeof b.getRootNode !== 'function') return true;
    return a.getRootNode() === b.getRootNode();
  }

  /**
   * True when a node lies inside a range. A node inside a shadow root is
   * covered when the host that holds that root is covered, because a range
   * cannot intersect nodes of another tree directly.
   */
  function nodeInRange(range, node) {
    const rangeRoot = range.commonAncestorContainer;
    if (typeof node.getRootNode !== 'function' || typeof rangeRoot?.getRootNode !== 'function') {
      return range.intersectsNode(node);
    }

    const tree = rangeRoot.getRootNode();
    let probe = node;
    while (probe && probe.getRootNode() !== tree) {
      // A slotted node is drawn where its slot is; a shadow root is held by its host.
      probe = probe.assignedSlot || probe.parentNode?.host || probe.parentNode;
    }
    return probe ? range.intersectsNode(probe) : false;
  }

  // Selection handling -------------------------------------------------------

  document.addEventListener('selectionchange', () => {
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        // Stored untrimmed: these offsets have to match the range exactly.
        const text = sel.toString();
        if (core.isReadableText(text)) {
          lastValidRange = sel.getRangeAt(0).cloneRange();
          lastValidText = text;
        }
      }
    } catch (e) {
      log('Could not track the selection:', e);
    }
  });

  // A click or a typed key on the page is a deliberate choice, so the remembered
  // selection is dropped there. Opening the popup fires neither event, so the
  // selection still survives the popup being opened. A new selection made by
  // the click is tracked again by the listener above.
  function forgetLastSelection() {
    lastValidRange = null;
    lastValidText = '';
  }

  document.addEventListener('mousedown', forgetLastSelection);
  document.addEventListener('keydown', (event) => {
    if (!event.altKey && !event.ctrlKey && !event.metaKey) forgetLastSelection();
  });

  /**
   * Picks the best container to read when the user selected nothing.
   * With reader mode on, navigation, ads and comments are left out of the choice
   * and the text, and link-heavy blocks score low. Returns a Range, or null.
   */
  function extractMainContent(readerMode) {
    try {
      if (!document.body) return null;

      // 1. Semantic tags
      const semanticTags = ['article', 'main'];
      for (const tag of semanticTags) {
        const elements = elementsByTag(tag);
        if (elements.length === 0) continue;

        let bestElement = null;
        let bestScore = 0;
        for (const element of elements) {
          const length = composedTextLength(element, readerMode);
          const score = readerMode ? core.articleScore(length, linkTextLength(element)) : length;
          if (score > bestScore) {
            bestScore = score;
            bestElement = element;
          }
        }

        if (bestElement && bestScore > ARTICLE_MIN_SCORE) {
          const range = document.createRange();
          range.selectNodeContents(bestElement);
          return range;
        }
      }

      // 2. Score containers based on paragraph content
      const paragraphs = elementsByTag('p');
      if (paragraphs.length === 0) return null;

      const containers = new Map();

      for (const p of paragraphs) {
        const textLen = (p.textContent || '').trim().length;
        if (textLen < 20) continue; // Skip very short paragraphs

        let parent = p.parentElement;
        let depth = 0;
        while (parent && parent.tagName !== 'BODY' && depth < 4) {
          const tag = parent.tagName.toLowerCase();

          // Skip common non-article containers
          if (tag === 'header') break;
          if (readerMode && isBoilerplateNode(parent)) break;

          containers.set(parent, (containers.get(parent) || 0) + textLen);

          parent = parent.parentElement;
          depth++;
        }
      }

      let bestContainer = null;
      let maxScore = 0;

      for (const [node, score] of containers.entries()) {
        if (score > maxScore) {
          maxScore = score;
          bestContainer = node;
        }
      }

      if (bestContainer && maxScore > ARTICLE_MIN_SCORE) {
        const range = document.createRange();
        range.selectNodeContents(bestContainer);
        return range;
      }

      return null;
    } catch (e) {
      warn('Could not detect the main article:', e);
      return null;
    }
  }

  /** Text typed into or selected inside a form field, or '' when there is none. */
  function focusedFieldText() {
    try {
      return core.readableFieldText(document.activeElement);
    } catch (_e) {
      return '';
    }
  }

  /**
   * Rebuilds the range the popup captured, from its position among the page's
   * text nodes. Returns null when the page no longer has that text there.
   */
  function rangeFromCapture(capture) {
    const address = core.normalizeCapture(capture);
    if (!address) return null;
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const nodes = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);

      const start = nodes[address.startIndex];
      const end = nodes[address.endIndex];
      if (!start || !end || !start.isConnected || !end.isConnected) return null;

      const range = document.createRange();
      range.setStart(start, Math.min(address.startOffset, (start.textContent || '').length));
      range.setEnd(end, Math.min(address.endOffset, (end.textContent || '').length));
      return range;
    } catch (_e) {
      return null;
    }
  }

  /**
   * Resolves the text to read plus the range it came from.
   * Order: text in the focused form field > live selection > selection captured
   * by the popup > last selection tracked by the content script > main article.
   * `source` says where the text came from; highlighting is skipped for form
   * fields because their text is not part of the page's DOM.
   */
  /** The page's main article as a reading source. Empty text when there is none. */
  function articleSelection() {
    const articleRange = extractMainContent(currentSettings.readerMode);
    if (articleRange) {
      // Built from the same speakable text nodes the highlighter maps, so the
      // spoken text and the page text stay in step.
      const entries = buildRangeMap(articleRange, { article: true });
      const articleText = entries ? concatEntries(entries) : '';
      if (core.isReadableText(articleText)) {
        log('Using the main article of the page');
        return { text: articleText, range: articleRange, source: 'article' };
      }
    }
    return { text: '', range: null, source: 'article' };
  }

  function resolveSelection(selectionData, articleOnly) {
    // "Read this page" ignores any selection and reads the article.
    if (articleOnly) return articleSelection();

    const fieldText = focusedFieldText();
    if (core.isReadableText(fieldText)) {
      return { text: fieldText, range: null, source: 'field' };
    }

    const selection = window.getSelection();
    // The text is kept exactly as the range reports it. Trimming it would shift
    // every offset by the number of removed characters and the highlight would
    // land one word early on long selections.
    let text = selection ? selection.toString() : '';
    let range = null;
    let source = 'live';

    if (core.isReadableText(text) && selection && selection.rangeCount > 0) {
      try {
        range = selection.getRangeAt(0).cloneRange();
      } catch (_e) {
        range = null;
      }
    } else if (
      selectionData &&
      typeof selectionData.text === 'string' &&
      core.isReadableText(selectionData.text)
    ) {
      // The popup captured this a moment ago, so it beats anything older.
      text = selectionData.text;
      range = rangeFromCapture(selectionData);
      source = 'popup';
      log('Using the selection captured by the popup');
    } else if (core.isReadableText(lastValidText) && lastValidRange) {
      text = lastValidText;
      try {
        range = lastValidRange.cloneRange();
      } catch (_e) {
        range = null; // The page changed since that selection was made
      }
      source = 'tracked';
      log('Using the last selection tracked by the content script');
    }

    if (!core.isReadableText(text)) {
      return articleSelection();
    }

    return { text: text, range: range, source: source };
  }

  /**
   * Inserts a hidden marker at the start of the selection so highlighting can
   * find the right place on the page. Safe to fail: everything still works
   * without it (highlighting then falls back to a plain text search).
   */
  function insertSelectionMarker(range) {
    try {
      if (!document.body) return;

      const marker = document.createElement('span');
      marker.id = 'read-aloud-selection-marker';
      marker.style.cssText = 'display: none !important;';
      marker.setAttribute('data-read-aloud-text', originalText.substring(0, 200));

      if (range) {
        const startRange = range.cloneRange();
        startRange.collapse(true); // Collapse to the start of the selection
        startRange.insertNode(marker);
      } else {
        document.body.insertBefore(marker, document.body.firstChild);
      }
    } catch (e) {
      // A page that rejects DOM changes must not break reading.
      log('Could not insert the selection marker:', e);
    }
  }

  // Storage: saved reading positions -----------------------------------------

  /** The address of this page, or "" when the page offers none. */
  function pageUrl() {
    try {
      return String(window.location?.href || document.URL || '');
    } catch (_e) {
      return '';
    }
  }

  function localArea() {
    try {
      return chrome?.storage?.local || null;
    } catch (_e) {
      return null;
    }
  }

  /** Saves where the article reading is, so it can be continued later. */
  function saveProgress() {
    if (readingSource !== 'article' || !originalText || finished) return;
    const key = core.resumeKeyFor(pageUrl());
    const area = localArea();
    if (!key || !area) return;

    const record = {
      offset: currentOffset,
      fingerprint: core.textFingerprint(originalText),
      updated: Date.now()
    };
    area.set({ [key]: record }).catch(() => {});
  }

  function clearProgress() {
    const key = core.resumeKeyFor(pageUrl());
    const area = localArea();
    if (!key || !area) return;
    area.remove(key).catch(() => {});
  }

  /** The saved position for this page, or null. */
  async function loadProgress() {
    const key = core.resumeKeyFor(pageUrl());
    const area = localArea();
    if (!key || !area) return null;
    try {
      const stored = await area.get(key);
      return stored ? stored[key] || null : null;
    } catch (_e) {
      return null;
    }
  }

  /**
   * The saved position to offer for the article on this page, as
   * { offset, percent }, or null when there is nothing to continue.
   */
  async function offerResumePosition() {
    const resolved = resolveSelection(null);
    if (resolved.source !== 'article' || !core.isReadableText(resolved.text)) return null;
    const saved = await loadProgress();
    if (!core.canResume(saved, resolved.text)) return null;
    return {
      offset: saved.offset,
      percent: Math.round((saved.offset / resolved.text.length) * 100)
    };
  }

  // Speech -------------------------------------------------------------------

  function startKeepAlive(session) {
    if (keepAliveInterval) clearInterval(keepAliveInterval);
    keepAliveInterval = setInterval(() => {
      if (session !== speechSession) {
        clearInterval(keepAliveInterval);
        keepAliveInterval = null;
        return;
      }
      try {
        // Chrome stops long utterances after ~15 seconds unless it is nudged.
        if (isReading && !isPaused && speechSynthesis.speaking) {
          speechSynthesis.pause();
          speechSynthesis.resume();
        }
      } catch (e) {
        log('Keep-alive nudge failed:', e);
      }
    }, KEEP_ALIVE_MS);
  }

  function resetSpeechState() {
    clearSpeechTimers();
    isReading = false;
    isPaused = false;
    pausedByVisibility = false;
    speechChunks = [];
    rangeEntries = [];
    rangeAdjust = 0;
    lastScrollTarget = null;
    lastScrollContainer = null;
    fallbackIndex = null;
  }

  function finishReading(session) {
    if (session !== speechSession) return;
    finished = true;
    resetSpeechState();
    removeHighlight();
    clearSleepTimer();
    removeMiniPlayer();
    clearProgress();
    log('Speech finished');
    notifyPopup({ action: 'readingComplete' });
  }

  function handleSpeechError(event, session) {
    if (session !== speechSession) return;

    resetSpeechState();
    removeHighlight();
    removeMiniPlayer();

    const error = event?.error ? event.error : 'unknown';

    // Expected: the user pressed stop, or a new reading replaced this one.
    if (error === 'interrupted' || error === 'canceled') {
      log('Speech stopped');
      return;
    }

    if (error === 'online-voice') {
      showToast(event?.message || 'The online voice could not be used.');
    } else if (error === 'not-allowed') {
      showToast('Read Aloud needs a click on the page before it can speak.');
    } else if (error === 'network') {
      showToast(
        'Network error while loading the voice. Try another voice or check your connection.'
      );
    } else if (error === 'audio-busy' || error === 'audio-hardware') {
      showToast('Your audio device is busy. Close other audio apps and try again.');
    } else {
      warn('Speech error:', error);
      showToast('Reading stopped: ' + error);
    }

    notifyPopup({ action: 'readingComplete' });
  }

  /** Speaks one part of the text. Each part starts the next one when it ends. */
  function speakChunk(index, session, pageLang) {
    if (session !== speechSession) return;
    if (index < 0 || index >= speechChunks.length) return;

    const chunk = speechChunks[index];
    if (currentSettings.voiceProvider === 'online') {
      speakRemoteChunk(index, session, chunk);
      return;
    }

    let utterance;
    try {
      utterance = new SpeechSynthesisUtterance(chunk.text);
    } catch (e) {
      warn('Could not create the utterance:', e);
      handleSpeechError({ error: 'synthesis-failed' }, session);
      return;
    }

    utterance.rate = currentSettings.rate;
    utterance.pitch = currentSettings.pitch;
    if (pageLang) utterance.lang = pageLang;

    const preferred = preferredVoiceName(pageLang);
    const voices = getVoices();
    const voiceIndex = core.chooseVoiceIndex(voices, {
      preferredName: preferred,
      pageLang: pageLang
    });
    if (voiceIndex !== -1) {
      const voice = voices[voiceIndex];
      utterance.voice = voice;
      if (index === 0 && pageLang && preferred && voice.name !== preferred) {
        // Told once per reading: the voice was switched to match the page language.
        showToast(
          t('voice_switched', 'Reading this page in {language} with {voice}.')
            .replace('{language}', pageLang)
            .replace('{voice}', voice.name)
        );
      }
    } else if (index === 0 && preferred) {
      // Shown once per reading, at the first part, so a long text does not
      // repeat the message for every part.
      warn('This voice is not available here, using the browser default:', preferred);
      showToast(
        'The voice "' +
          preferred +
          '" is not available on this computer. Using the browser default voice.'
      );
    }

    utterance.onboundary = (event) => {
      if (session !== speechSession) return;
      boundaryEventFired = true;
      if (event.name === 'word' || event.name === 'sentence') {
        // Boundary offsets are in the spoken text: map them back to the page.
        const spokenStart = chunk.start + event.charIndex;
        if (!(spokenStart >= 0 && spokenStart < speechText.length)) return;
        const first = core.originalIndexFor(speechMap, spokenStart);
        const last = core.originalIndexFor(
          speechMap,
          spokenStart + Math.max(1, event.charLength || 1) - 1
        );
        currentOffset = first;
        highlightWordAtIndex(first, Math.max(1, last + 1 - first));
        updateReadHighlight(first);
        reportProgress();
      }
    };

    utterance.onstart = () => {
      if (session !== speechSession) return;
      isReading = true;
      startKeepAlive(session);
      showMiniPlayer();

      // Several online voices never fire boundary events. Detect that once
      // and highlight the selection instead of showing nothing at all.
      if (index === 0 && !boundaryEventFired) {
        if (boundaryCheckTimeout) clearTimeout(boundaryCheckTimeout);
        boundaryCheckTimeout = setTimeout(() => {
          boundaryCheckTimeout = null;
          if (session !== speechSession || boundaryEventFired) return;
          if (isReading) {
            log('This voice does not report word boundaries');
            highlightEntireSelection();
          }
        }, BOUNDARY_CHECK_MS);
      }
    };

    utterance.onend = () => {
      if (session !== speechSession) return;
      if (index + 1 < speechChunks.length) {
        speakChunk(index + 1, session, pageLang);
      } else {
        finishReading(session);
      }
    };

    utterance.onerror = (event) => handleSpeechError(event, session);

    try {
      isReading = true;
      speechSynthesis.speak(utterance);
      // A pause asked for before this part started still applies to it.
      if (isPaused) speechSynthesis.pause();
    } catch (e) {
      warn('Could not start speech:', e);
      handleSpeechError({ error: 'synthesis-failed' }, session);
    }
  }

  /**
   * Speaks the text from an offset in originalText. Used to start a reading,
   * to resume one, and to skip sentences or paragraphs. Pause survives a skip.
   */
  function speakFrom(fromOffset) {
    const wasPaused = isPaused;
    cancelSpeech();
    isPaused = wasPaused;
    const session = speechSession;

    const spokenStart = core.speechIndexFor(speechMap, fromOffset);
    const remote = currentSettings.voiceProvider === 'online';
    speechChunks = core
      .buildSpeechChunks(
        speechText.slice(spokenStart),
        remote ? core.REMOTE_CHUNK_CHARS : undefined
      )
      .map((chunk) => ({
        text: chunk.text,
        start: chunk.start + spokenStart
      }));
    if (speechChunks.length > 1) {
      log('Split the text into', speechChunks.length, 'parts for reliable playback');
    }
    currentOffset = fromOffset;
    boundaryEventFired = false;
    lastMatchOffset = -1;
    lastScrollTarget = null;
    lastScrollContainer = null;
    // Skipping or resuming moves the boundary between read and unread text.
    updateReadHighlight(fromOffset);

    // The page language decides the voice and the language of the utterance.
    const pageLang = pageLanguage();

    const applyVoiceAndSpeak = () => {
      if (session !== speechSession) return;
      // Chrome can ignore an utterance queued in the same tick as cancel().
      setTimeout(() => {
        if (session === speechSession) speakChunk(0, session, pageLang);
      }, SPEAK_DELAY_MS);
    };

    if (!remote && getVoices().length === 0) {
      // Chrome loads the voice list asynchronously.
      let voicesSettled = false;

      const onVoicesChanged = () => {
        if (voicesSettled) return;
        voicesSettled = true;
        try {
          speechSynthesis.removeEventListener('voiceschanged', onVoicesChanged);
        } catch (_e) {
          /* ignore */
        }
        if (voiceLoadTimeout) {
          clearTimeout(voiceLoadTimeout);
          voiceLoadTimeout = null;
        }
        applyVoiceAndSpeak();
      };

      try {
        speechSynthesis.addEventListener('voiceschanged', onVoicesChanged);
      } catch (e) {
        warn('Could not listen for voice changes:', e);
      }

      voiceLoadTimeout = setTimeout(() => {
        voiceLoadTimeout = null;
        if (voicesSettled) return;
        log('The voice list did not load in time, using the browser default');
        onVoicesChanged();
      }, VOICES_TIMEOUT_MS);
    } else {
      applyVoiceAndSpeak();
    }
  }

  /**
   * Starts reading. Returns true when speech was queued, otherwise an error
   * code that the popup turns into a readable message.
   * `options` may carry resumeFrom (an offset in the article text) and
   * sleepMinutes (stop after this many minutes).
   */
  function startReading(rawSettings, selectionData, options) {
    if (!core) {
      warn('lib/core.js is missing, so reading cannot start');
      return 'unsupported';
    }

    if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') {
      return 'unsupported';
    }

    currentSettings = core.sanitizeSettings(rawSettings);

    const resolved = resolveSelection(selectionData, Boolean(options && options.article));
    const text = resolved.text;

    if (!core.isReadableText(text)) {
      return 'no-text';
    }

    cancelSpeech();
    removeHighlight();

    originalText = text;
    readingSource = resolved.source;
    finished = false;
    lastMatchOffset = -1;
    lastScrollTarget = null;
    lastScrollContainer = null;
    fallbackIndex = null;
    // Text from a form field is not in the page's DOM, so nothing can be
    // highlighted for it. Highlighting it by a page search could mark the wrong
    // words elsewhere on the page.
    highlightEnabled = resolved.source !== 'field';

    const cleaned = core.cleanForSpeech(text);
    speechText = cleaned.text;
    speechMap = cleaned.map;
    textStarts = {
      sentences: core.sentenceStarts(text),
      paragraphs: core.paragraphStarts(text)
    };

    originalSelection = resolved.range ? resolved.range.cloneRange() : null;
    // Build the offset map before the marker is inserted, so the map describes
    // exactly the text the user selected.
    prepareHighlightMap(originalSelection, readingSource === 'article');
    if (highlightEnabled) insertSelectionMarker(resolved.range);

    const opts = options || {};
    const resumeAt =
      readingSource === 'article' && Number.isInteger(opts.resumeFrom) && opts.resumeFrom > 0
        ? Math.min(opts.resumeFrom, text.length - 1)
        : 0;
    setSleepTimer(opts.sleepMinutes);
    if (!miniDismissed) showMiniPlayer();
    speakFrom(resumeAt);
    return true;
  }

  /**
   * Moves to the previous or next sentence or paragraph. Returns false when
   * there is no such unit (the start or end of the text).
   */
  function skipUnit(unit, direction) {
    if (!originalText) return false;
    const starts = unit === 'paragraph' ? textStarts.paragraphs : textStarts.sentences;
    const target =
      direction > 0
        ? core.nextStart(starts, currentOffset)
        : core.previousStart(starts, currentOffset);
    if (target === null || target === undefined) return false;
    speakFrom(target);
    return true;
  }

  /** Stops and forgets the online voice part that is playing, if any. */
  function stopRemoteAudio() {
    if (!remoteAudio) return;
    try {
      remoteAudio.onended = null;
      remoteAudio.onerror = null;
      remoteAudio.pause();
      remoteAudio.removeAttribute('src');
    } catch (_e) {
      /* the element is already gone */
    }
    remoteAudio = null;
  }

  /**
   * Speaks one part with the online voice. The text goes to the background
   * worker, which asks the voice server the user configured; the audio comes
   * back as a data address and is played here. Boundary events are not
   * available, so the whole selection is outlined while it plays.
   */
  function speakRemoteChunk(index, session, chunk) {
    isReading = true;
    const request = { action: 'synthesize', text: chunk.text, rate: currentSettings.rate };

    Promise.resolve(chrome.runtime.sendMessage(request))
      .then((response) => {
        if (session !== speechSession) return;
        if (!response?.ok) {
          handleSpeechError(
            { error: 'online-voice', message: response ? response.error : '' },
            session
          );
          return;
        }

        const audio = new Audio(response.dataUrl);
        remoteAudio = audio;
        audio.onplaying = () => {
          if (session !== speechSession) return;
          startKeepAlive(session);
          showMiniPlayer();
          highlightEntireSelection();
        };
        audio.onended = () => {
          if (session !== speechSession) return;
          remoteAudio = null;
          if (index + 1 < speechChunks.length) {
            speakChunk(index + 1, session, pageLanguage());
          } else {
            finishReading(session);
          }
        };
        audio.onerror = () => {
          if (session === speechSession) handleSpeechError({ error: 'audio-busy' }, session);
        };
        if (!isPaused) {
          audio.play().catch(() => {
            if (session === speechSession) handleSpeechError({ error: 'audio-busy' }, session);
          });
        }
      })
      .catch(() => {
        handleSpeechError(
          { error: 'online-voice', message: 'The online voice could not be reached.' },
          session
        );
      });
  }

  function pauseReading() {
    if (!isReading) return false;
    try {
      if (remoteAudio) remoteAudio.pause();
      else if (!speechSynthesis.paused) speechSynthesis.pause();
      isPaused = true;
      updateMiniPlayer();
      return true;
    } catch (e) {
      warn('Could not pause:', e);
      return false;
    }
  }

  function resumeReading() {
    if (!isReading) return false;
    try {
      if (remoteAudio) {
        if (remoteAudio.paused) remoteAudio.play().catch(() => {});
      } else if (speechSynthesis.paused) {
        speechSynthesis.resume();
      }
      isPaused = false;
      updateMiniPlayer();
      return true;
    } catch (e) {
      warn('Could not resume:', e);
      return false;
    }
  }

  function stopReading() {
    saveProgress();
    cancelSpeech();
    removeHighlight();
    removeMiniPlayer();
    clearSleepTimer();
    lastMatchOffset = -1;
    originalSelection = null;
    log('Stopped');
  }

  // Sleep timer ----------------------------------------------------------------

  function setSleepTimer(minutes) {
    clearSleepTimer();
    const amount = Number(minutes);
    if (!(amount > 0)) return;
    sleepEndsAt = Date.now() + amount * 60000;
    sleepTimeout = setTimeout(() => {
      sleepTimeout = null;
      sleepEndsAt = 0;
      stopReading();
      notifyPopup({ action: 'readingComplete' });
    }, amount * 60000);
  }

  function clearSleepTimer() {
    if (sleepTimeout) clearTimeout(sleepTimeout);
    sleepTimeout = null;
    sleepEndsAt = 0;
  }

  function sleepRemainingSeconds() {
    return sleepEndsAt ? Math.max(0, Math.round((sleepEndsAt - Date.now()) / 1000)) : 0;
  }

  // Progress ---------------------------------------------------------------------

  function progressInfo() {
    const total = originalText.length;
    const progress = total > 0 ? Math.min(1, currentOffset / total) : 0;
    return {
      progress: progress,
      remainingSeconds: core.estimateRemainingSeconds(
        Math.max(0, total - currentOffset),
        currentSettings.rate
      )
    };
  }

  /** Called on every word: redraws the mini player and saves the position now and then. */
  function reportProgress() {
    const now = Date.now();
    if (now - miniUpdateAt >= PROGRESS_UI_MS) {
      miniUpdateAt = now;
      updateMiniPlayer();
    }
    if (now - progressSaveAt >= PROGRESS_SAVE_MS) {
      progressSaveAt = now;
      saveProgress();
    }
  }

  // Mini player ------------------------------------------------------------------

  function miniButton(label, title, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      onClick();
    });
    return button;
  }

  /** A small floating player with previous, play/pause, next, stop and close. */
  function showMiniPlayer() {
    if (!currentSettings.miniPlayer || miniDismissed || !document.body) return;
    if (miniPlayer) return;

    const box = document.createElement('div');
    box.id = 'read-aloud-mini-player';
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', t('mini_player_label', 'Read Aloud player'));

    const play = miniButton('❚❚', t('mini_pause', 'Pause'), () => {
      if (isPaused) resumeReading();
      else pauseReading();
    });
    play.className = 'read-aloud-mini-primary';

    const bar = document.createElement('div');
    bar.className = 'read-aloud-mini-bar';
    const fill = document.createElement('div');
    fill.className = 'read-aloud-mini-fill';
    bar.appendChild(fill);

    const time = document.createElement('span');
    time.className = 'read-aloud-mini-time';

    box.appendChild(
      miniButton('‹', t('mini_previous', 'Previous sentence'), () => skipUnit('sentence', -1))
    );
    box.appendChild(play);
    box.appendChild(
      miniButton('›', t('mini_next', 'Next sentence'), () => skipUnit('sentence', 1))
    );
    box.appendChild(miniButton('■', t('mini_stop', 'Stop'), () => stopReading()));
    box.appendChild(bar);
    box.appendChild(time);
    box.appendChild(
      miniButton('×', t('mini_close', 'Close player'), () => {
        miniDismissed = true;
        removeMiniPlayer();
      })
    );

    document.body.appendChild(box);
    miniPlayer = { box: box, play: play, fill: fill, time: time };
    updateMiniPlayer();
  }

  function updateMiniPlayer() {
    if (!miniPlayer) return;
    const info = progressInfo();
    miniPlayer.fill.style.width = (info.progress * 100).toFixed(1) + '%';
    miniPlayer.play.textContent = isPaused ? '▶' : '❚❚';
    miniPlayer.time.textContent = t('mini_time_left', 'about {minutes} min left').replace(
      '{minutes}',
      String(Math.max(1, Math.round(info.remainingSeconds / 60)))
    );
  }

  function removeMiniPlayer() {
    if (miniPlayer?.box?.parentNode) miniPlayer.box.parentNode.removeChild(miniPlayer.box);
    miniPlayer = null;
  }

  // Highlighting -------------------------------------------------------------

  /** True for elements the extension itself created (they are never read or highlighted). */
  function isOwnElement(element) {
    return (
      element?.id === 'read-aloud-selection-marker' ||
      element?.id === 'read-aloud-floating-highlight' ||
      element?.id === 'read-aloud-toast' ||
      element?.id === 'read-aloud-mini-player'
    );
  }

  /**
   * Describes the text nodes of a range as contiguous offsets:
   *   [{ node, start, end, dataStart }]
   * Concatenating every entry reproduces the text that is read, so an offset in
   * the read text maps to one place on the page - no searching, and no ambiguity
   * when the same sentence appears several times.
   *
   * For an article (options.article), reader mode leaves out navigation, ads and
   * comments, and a line break is placed wherever a new block starts, so that
   * paragraphs can be skipped and speech pauses between them. A line break has
   * no DOM node: it is kept as a separator entry.
   */
  function buildRangeMap(range, options) {
    try {
      const article = Boolean(options?.article);
      const root = range.commonAncestorContainer;
      const walkRoot = root?.nodeType === Node.TEXT_NODE ? root.parentNode : root;
      if (!walkRoot) return null;

      const isSpeakable = createSpeakableCheck();
      const skip = article && currentSettings.readerMode ? isBoilerplateNode : null;
      // Scripts, styles and hidden text are in the range but must not be spoken.
      const nodes = collectTextNodes(
        walkRoot,
        (node) =>
          !isOwnElement(node.parentElement) && nodeInRange(range, node) && isSpeakable(node),
        skip
      );

      const entries = [];
      let position = 0;
      let lastBlock;

      for (const node of nodes) {
        const data = node.textContent || '';
        let from = 0;
        let to = data.length;

        // The range may start or end inside a text node.
        if (node === range.startContainer) from = Math.min(range.startOffset, data.length);
        if (node === range.endContainer) to = Math.min(range.endOffset, data.length);

        if (to <= from) continue;

        if (article && data.trim()) {
          const block = blockOf(node);
          if (lastBlock !== undefined && block !== lastBlock) {
            entries.push({
              node: null,
              separator: true,
              start: position,
              end: position + 1,
              dataStart: 0
            });
            position += 1;
          }
          lastBlock = block;
        }

        entries.push({
          node: node,
          start: position,
          end: position + (to - from),
          dataStart: from
        });
        position += to - from;
      }

      return entries.length > 0 ? entries : null;
    } catch (e) {
      log('Could not map the selection onto the page:', e);
      return null;
    }
  }

  function concatEntries(entries) {
    let text = '';
    for (const entry of entries) {
      if (entry.separator) {
        text += '\n';
        continue;
      }
      const data = entry.node.textContent || '';
      text += data.slice(entry.dataStart, entry.dataStart + (entry.end - entry.start));
    }
    return text;
  }

  /**
   * Prepares the offset map for a reading. The mapped text and the spoken text
   * normally match character for character; when they do not (for example when
   * the browser includes a few extra characters at the edges) the difference is
   * measured once as `rangeAdjust` instead of being guessed per word.
   */
  function prepareHighlightMap(range, article) {
    rangeEntries = [];
    rangeAdjust = 0;
    if (!range || !originalText) return;

    const entries = buildRangeMap(range, { article: Boolean(article) });
    if (!entries) return;

    const mapped = concatEntries(entries);
    if (mapped === originalText) {
      rangeEntries = entries;
      return;
    }

    // The spoken text is a slice of the mapped text, or the other way round.
    const insideSpoken = originalText.indexOf(mapped);
    if (insideSpoken !== -1) {
      rangeEntries = entries;
      rangeAdjust = -insideSpoken;
      return;
    }

    const insideMapped = mapped.indexOf(originalText);
    if (insideMapped !== -1) {
      rangeEntries = entries;
      rangeAdjust = insideMapped;
      return;
    }

    log('The page changed since the text was selected, falling back to a search');
  }

  /**
   * Maps an offset (and length) in the spoken text onto concrete DOM positions.
   * Extends across text nodes so a word split by inline markup stays together.
   */
  function mapRangePosition(position, length) {
    const start = core.findTextPosition(rangeEntries, position);
    if (!start) return null;

    const startEntry = rangeEntries[start.index];
    if (startEntry.separator || !startEntry.node.isConnected) return null;

    const endPosition = position + Math.max(1, length) - 1;
    let end = core.findTextPosition(rangeEntries, endPosition);
    if (!end) {
      const last = rangeEntries[rangeEntries.length - 1];
      end = { index: rangeEntries.length - 1, offsetInEntry: last.end - last.start - 1 };
    }

    let endIndex = end.index;
    let endInEntry = end.offsetInEntry;
    const endNode = rangeEntries[endIndex].node;
    if (!endNode || !sameTree(startEntry.node, endNode)) {
      // The word continues in another tree (a shadow root or the page), or on a
      // line break. A range cannot cross that boundary, so the box stops at the
      // end of this part.
      endIndex = start.index;
      endInEntry = startEntry.end - startEntry.start - 1;
    }

    const endEntry = rangeEntries[endIndex];
    if (endEntry.separator || !endEntry.node.isConnected) return null;

    const startOffset = startEntry.dataStart + start.offsetInEntry;
    let endOffset = endEntry.dataStart + endInEntry + 1;

    if (endEntry.node === startEntry.node && endOffset <= startOffset) {
      endOffset = Math.min(startOffset + 1, (startEntry.node.textContent || '').length);
    }

    return {
      startNode: startEntry.node,
      startOffset: startOffset,
      endNode: endEntry.node,
      endOffset: endOffset
    };
  }

  // Already-read highlighting -------------------------------------------------

  let readHighlightNameCache = new WeakMap();

  /** Removes every tint variant from text that has already been read. */
  function clearReadHighlight() {
    try {
      if (typeof CSS !== 'undefined' && CSS.highlights) {
        for (const name of READ_HIGHLIGHT_NAMES) CSS.highlights.delete(name);
      }
    } catch (_e) {
      /* the highlight registry is not available on this page */
    }
    readHighlightNameCache = new WeakMap();
    readHighlights = new Map();
    readHighlightRanges = new Map();
    readHighlightEntries = null;
    readHighlightEnd = 0;
    readHighlightActive = false;
  }

  /** The parent element for style lookup, including inside open shadow roots. */
  function styleParentElement(element) {
    if (!element) return null;
    if (element.parentElement) return element.parentElement;
    const parent = element.parentNode;
    if (parent?.tagName) return parent;
    return parent?.host || null;
  }

  /** Every rgb/rgba colour in a computed background-image gradient. */
  function gradientColors(backgroundImage) {
    const colors = [];
    if (!backgroundImage || backgroundImage === 'none') return colors;
    for (const match of String(backgroundImage).matchAll(/rgba?\([^)]*\)/gi)) {
      const color = core.parseColor(match[0]);
      if (color) colors.push(color);
    }
    return colors;
  }

  /**
   * The possible backgrounds behind a text node as opaque colours. Each
   * ancestor's background-color and gradient colour stops are stacked, so a
   * gradient produces one sample per stop. When an image URL is present the
   * pixels cannot be known, and `uncertain` asks for the underlined fallback.
   */
  function backgroundSamples(element, textColor) {
    const layers = [];
    let steps = 0;
    for (let probe = element; probe && steps++ < 200; probe = styleParentElement(probe)) {
      const style = safeComputedStyle(probe);
      if (!style) continue;
      const bg = core.parseColor(style.backgroundColor);
      const image = String(style.backgroundImage || '');
      const hasImage = image !== '' && image !== 'none';
      const stops = gradientColors(image);
      const hasUrl = /url\s*\(/i.test(image);
      const unknown = hasImage && (hasUrl || stops.length === 0);
      if ((bg && bg.a > 0) || stops.length > 0 || unknown) {
        layers.push({ bg: bg, stops: stops, unknown: unknown });
      }
      // An opaque layer closer to the text hides everything behind it.
      const opaqueBackground = bg && bg.a >= 1;
      const opaqueGradient = stops.length > 0 && stops.every((stop) => stop.a >= 1);
      if (!unknown && (opaqueBackground || opaqueGradient)) break;
    }

    const black = { r: 0, g: 0, b: 0, a: 1 };
    const white = { r: 255, g: 255, b: 255, a: 1 };
    const textIsLight = core.contrastRatio(textColor, black) > core.contrastRatio(textColor, white);
    const hasUnknownImage = layers.some((layer) => layer.unknown);
    let samples = [hasUnknownImage && textIsLight ? { r: 17, g: 24, b: 39, a: 1 } : white];

    for (let index = layers.length - 1; index >= 0; index--) {
      const layer = layers[index];
      if (layer.bg && layer.bg.a > 0) {
        samples = samples.map((sample) => core.compositeOver(layer.bg, sample));
        if (layer.bg.a >= 1) samples = [samples[0]];
      }
      if (layer.stops.length > 0) {
        const next = [];
        const seen = new Set();
        for (const sample of samples) {
          for (const stop of layer.stops) {
            const color = core.compositeOver(stop, sample);
            const key =
              Math.round(color.r) +
              ',' +
              Math.round(color.g) +
              ',' +
              Math.round(color.b) +
              ',' +
              Math.round(color.a * 100);
            if (seen.has(key)) continue;
            seen.add(key);
            next.push(color);
            if (next.length >= 12) break;
          }
          if (next.length >= 12) break;
        }
        samples = next;
      }
    }
    return { samples: samples, uncertain: hasUnknownImage };
  }

  /**
   * Picks the highlight variant that stays visible against this text node's
   * background (including gradients) without making the text harder to read.
   * Results are cached per element so a long reading does this once per block.
   */
  function readHighlightNameForNode(node) {
    if (!node || typeof getComputedStyle !== 'function') return READ_HIGHLIGHT_NAME;
    const element =
      node.nodeType === 1
        ? node
        : node.parentElement || (node.parentNode?.tagName ? node.parentNode : null);
    if (!element) return READ_HIGHLIGHT_NAME;
    const cached = readHighlightNameCache.get(element);
    if (cached) return cached;

    let name = READ_HIGHLIGHT_FALLBACK;
    try {
      const style = safeComputedStyle(element);
      const text = core.parseColor(style?.color) || { r: 15, g: 23, b: 42, a: 1 };
      const background = backgroundSamples(element, text);
      if (!background.uncertain && typeof core.pickReadHighlight === 'function') {
        const picked = core.pickReadHighlight(text, background.samples);
        if (picked) name = picked.name;
      }
    } catch (e) {
      log('Could not choose the already-read highlight colour:', e);
    }
    readHighlightNameCache.set(element, name);
    return name;
  }

  /**
   * Adds or extends one range of text that has already been read. Ranges are
   * kept per text node in `ranges`, so a long article does not create a new
   * range for every word, and only the end of a growing range moves. Each node
   * goes into the variant chosen for its own background.
   */
  function addReadHighlightRange(highlights, ranges, index, entry, mappedFrom, mappedTo) {
    const node = entry.node;
    if (!node?.isConnected) return;

    const from = Math.max(mappedFrom, entry.start);
    const to = Math.min(mappedTo, entry.end);
    if (to <= from) return;

    const startOffset = entry.dataStart + (from - entry.start);
    const endOffset = entry.dataStart + (to - entry.start);
    if (endOffset <= startOffset) return;

    const existing = ranges.get(index);
    if (existing && existing.node === node) {
      if (endOffset > existing.endOffset) {
        existing.range.setEnd(node, endOffset);
        existing.endOffset = endOffset;
      }
      return;
    }

    const name = readHighlightNameForNode(node);
    let highlight = highlights.get(name);
    if (!highlight) {
      highlight = new Highlight();
      highlights.set(name, highlight);
    }
    CSS.highlights.set(name, highlight);

    const range = document.createRange();
    range.setStart(node, startOffset);
    range.setEnd(node, endOffset);
    highlight.add(range);
    ranges.set(index, { node: node, range: range, endOffset: endOffset, name: name });
  }

  /**
   * Tints the text between the start of the reading and `offset` (an offset in
   * originalText), so what has been read looks different from the word being
   * spoken. Uses the CSS Custom Highlight API, which paints only text nodes:
   * paragraphs, inline markup and code blocks are covered, while images, video
   * and other non-text media are left untouched and the page DOM never changes.
   * The tint variant is chosen from the background behind each text node
   * (including gradient stops) so it stays visible on light, dark and coloured
   * pages; if no tint is safe, an underlined variant is used. When the reading
   * skips backwards, or the page's offset map is rebuilt, the tint is rebuilt
   * from the start.
   */
  function updateReadHighlight(offset) {
    if (!highlightEnabled || currentSettings.highlight === 'off') {
      if (readHighlightActive) clearReadHighlight();
      return;
    }

    try {
      if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight !== 'function') {
        return;
      }
      if (rangeEntries.length === 0) {
        if (readHighlightActive) clearReadHighlight();
        return;
      }

      const lastEntry = rangeEntries[rangeEntries.length - 1];
      const total = lastEntry.end;
      const mappedStart = core.clamp(rangeAdjust, 0, total, 0);
      const mappedEnd = core.clamp(Number(offset) + rangeAdjust, 0, total, mappedStart);
      if (mappedEnd <= mappedStart) {
        if (readHighlightActive) clearReadHighlight();
        return;
      }

      const registry = CSS.highlights;
      const rebuild =
        !readHighlightActive ||
        readHighlights.size === 0 ||
        readHighlightEntries !== rangeEntries ||
        mappedEnd < readHighlightEnd;

      if (rebuild) {
        try {
          for (const name of READ_HIGHLIGHT_NAMES) registry.delete(name);
        } catch (_e) {
          /* ignore a registry that cannot be changed */
        }
        const highlights = new Map();
        const ranges = new Map();
        for (let index = 0; index < rangeEntries.length; index++) {
          const entry = rangeEntries[index];
          if (entry.separator) continue;
          if (entry.end <= mappedStart) continue;
          if (entry.start >= mappedEnd) break;
          addReadHighlightRange(highlights, ranges, index, entry, mappedStart, mappedEnd);
        }
        if (ranges.size === 0) {
          clearReadHighlight();
          return;
        }
        readHighlights = highlights;
        readHighlightRanges = ranges;
        readHighlightEntries = rangeEntries;
        readHighlightEnd = mappedEnd;
        readHighlightActive = true;
        return;
      }

      if (mappedEnd === readHighlightEnd) return;

      // Extend only over the newly read part, reusing the range of the text
      // node that is already tinted.
      const start = core.findTextPosition(rangeEntries, readHighlightEnd);
      if (!start) {
        readHighlightEnd = mappedEnd;
        return;
      }
      for (let index = start.index; index < rangeEntries.length; index++) {
        const entry = rangeEntries[index];
        if (entry.start >= mappedEnd) break;
        if (entry.separator) continue;
        addReadHighlightRange(
          readHighlights,
          readHighlightRanges,
          index,
          entry,
          readHighlightEnd,
          mappedEnd
        );
      }
      readHighlightEnd = mappedEnd;
      // Re-register in case the page cleared the registry while reading.
      for (const [name, highlight] of readHighlights) registry.set(name, highlight);
    } catch (e) {
      // Highlighting is cosmetic: it must never break playback.
      log('Could not highlight the text already read:', e);
    }
  }

  function prefersReducedMotion() {
    try {
      return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
    } catch {
      return false;
    }
  }

  /** Draws the highlight element for a rect, in the style the user chose. */
  /** Removes the highlight element from the page. */
  function removeFloatingHighlight() {
    if (floatingHighlight && floatingHighlight.parentNode) {
      floatingHighlight.parentNode.removeChild(floatingHighlight);
    }
    floatingHighlight = null;
  }

  /**
   * Moves the highlight to a rect. The element is created once per reading and
   * then only moved and resized, so the CSS transition can glide between words
   * instead of the box being removed and drawn again.
   */
  // The text colour and the page background behind a word, cached per element
  // so the colours are read once rather than for every word.
  const readableColorCache = new WeakMap();

  function readableColors(element) {
    if (!element || element.nodeType !== 1) return null;
    const cached = readableColorCache.get(element);
    if (cached) return cached;

    const text = core.parseColor(getComputedStyle(element).color);
    // Walk up from the word, stacking the background of each element that has one.
    const layers = [];
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const color = core.parseColor(getComputedStyle(node).backgroundColor);
      if (color && color.a > 0) layers.push(color);
      if (color && color.a >= 1) break;
    }
    let page = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) {
      page = core.compositeOver(layers[i], page);
    }

    const colors = { text: text, page: page };
    readableColorCache.set(element, colors);
    return colors;
  }

  /**
   * Keeps the highlighted word readable. The highlight is drawn over the text, so
   * a highlight colour close to the text colour (or to the page behind it) hides
   * the word. When the word would fall below WCAG AA contrast (4.5:1), another
   * highlight colour is used for that word. Underline styles do not cover the
   * letters, so they are left alone.
   */
  function applyReadableHighlight(textElement) {
    const element = floatingHighlight;
    if (!element) return;
    if (typeof getComputedStyle !== 'function') return; // no style information here
    try {
      element.style.removeProperty('background-color');
      if (currentSettings.highlight === 'underline' || !textElement) return;

      const colors = readableColors(textElement);
      if (!colors || !colors.text) return;

      const shown = core.parseColor(getComputedStyle(element).backgroundColor);
      if (shown) {
        const ratio = core.contrastRatio(core.compositeOver(shown, colors.page), colors.text);
        if (ratio >= 4.5) return;
      }

      const best = core.pickHighlightColor(colors.text, colors.page, core.HIGHLIGHT_CANDIDATES);
      if (best) element.style.setProperty('background-color', best.css, 'important');
    } catch (e) {
      // The colour check is cosmetic: a failure must never stop the reading.
      warn('Could not check the highlight colour:', e);
    }
  }

  function paintHighlight(rect, extraClass, textElement) {
    // "off" keeps the page still but draws nothing.
    if (currentSettings.highlight === 'off') {
      removeFloatingHighlight();
      return;
    }

    const x = Math.round(rect.left + window.scrollX);
    const y = Math.round(rect.top + window.scrollY);

    const isNew = !floatingHighlight || !floatingHighlight.parentNode;
    if (isNew) {
      floatingHighlight = document.createElement('div');
      floatingHighlight.id = 'read-aloud-floating-highlight';
      floatingHighlight.setAttribute('aria-hidden', 'true');
      floatingHighlight.style.cssText =
        [
          'position: absolute',
          'left: 0',
          'top: 0',
          'pointer-events: none',
          'z-index: 2147483646'
        ].join(' !important; ') + ' !important;';
      document.body.appendChild(floatingHighlight);
    }

    const style = currentSettings.highlight || 'box';
    floatingHighlight.className =
      'read-aloud-style-' +
      style +
      (extraClass ? ' ' + extraClass : '') +
      (isNew ? ' read-aloud-highlight-enter' : '');
    floatingHighlight.style.transform = 'translate3d(' + x + 'px, ' + y + 'px, 0)';
    floatingHighlight.style.width = Math.max(1, Math.round(rect.width)) + 'px';
    floatingHighlight.style.height = Math.max(1, Math.round(rect.height)) + 'px';
    applyReadableHighlight(textElement);
  }

  /**
   * Paints the highlight box over a DOM range and returns its viewport rect,
   * or null when the target is not visible.
   */
  function drawHighlightRange(startNode, startOffset, endNode, endOffset) {
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    if (endNode === startNode) {
      range.setEnd(startNode, Math.max(startOffset, endOffset));
    } else {
      range.setEnd(endNode, endOffset);
    }

    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;

    const element = startNode.nodeType === 1 ? startNode : startNode.parentElement;
    paintHighlight(rect, null, element);
    return rect;
  }

  /**
   * The nearest ancestor of a node that scrolls by itself (for example a panel
   * with overflow: auto), or null when the page scrolls as a whole.
   */
  function findScrollContainer(node) {
    let element = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    while (element && element !== document.body && element !== document.documentElement) {
      const style = safeComputedStyle(element);
      if (style && core.canScrollVertically(style, element.scrollHeight, element.clientHeight)) {
        return element;
      }
      element = element.parentElement;
    }
    return null;
  }

  /**
   * Keeps the spoken word on screen. lib/core.js decides *whether* to move and
   * where; this only performs the scroll. A word that is already visible never
   * moves the page, which is what removes the bouncing. When the word sits in a
   * scrolling panel, that panel is the one that scrolls.
   */
  function followWord(rect, node) {
    const container = findScrollContainer(node);
    if (container) {
      followInContainer(rect, container);
      return;
    }

    const height = window.innerHeight || document.documentElement?.clientHeight || 0;
    const plan = core.planScroll(rect, { height: height }, window.scrollY || 0);
    if (!plan.scroll) return;

    // A smooth scroll may still be running towards the same place.
    if (
      lastScrollTarget !== null &&
      lastScrollContainer === null &&
      core.isSameScrollTarget(plan.top, lastScrollTarget)
    ) {
      return;
    }

    lastScrollTarget = plan.top;
    lastScrollContainer = null;
    try {
      window.scrollTo({ top: plan.top, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    } catch (e) {
      log('Could not scroll to the word:', e);
    }
  }

  /** Scrolls one container so the word stays inside its visible part. */
  function followInContainer(rect, container) {
    const box = container.getBoundingClientRect();
    // The plan works in the container's own coordinates.
    const local = { top: rect.top - box.top, bottom: rect.bottom - box.top };
    const plan = core.planScroll(
      local,
      { height: container.clientHeight },
      container.scrollTop || 0
    );
    if (!plan.scroll) return;

    if (
      lastScrollTarget !== null &&
      lastScrollContainer === container &&
      core.isSameScrollTarget(plan.top, lastScrollTarget)
    ) {
      return;
    }

    lastScrollTarget = plan.top;
    lastScrollContainer = container;
    try {
      container.scrollTo({ top: plan.top, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    } catch (e) {
      log('Could not scroll the panel:', e);
    }
  }

  /**
   * Builds the whole-page text index used by the search fallback. It is built
   * once per reading and reused for every word boundary.
   */
  function buildFallbackIndex() {
    const nodes = collectTextNodes(document.body, (node) => {
      const parent = composedParent(node);
      if (!parent) return false;
      if (isOwnElement(parent)) return false;
      return Boolean(node.textContent.trim());
    });

    let allText = '';
    const textNodeMap = [];

    for (const node of nodes) {
      const startPos = allText.length;
      allText += node.textContent;
      textNodeMap.push({ node: node, startPos: startPos, endPos: allText.length });
    }

    // Find where the selection marker sits inside the collected text.
    let selectionMarkerOffset = 0;
    const marker = document.getElementById('read-aloud-selection-marker');
    if (marker?.parentNode) {
      const nextNode = marker.nextSibling;
      if (nextNode && nextNode.nodeType === Node.TEXT_NODE) {
        for (const item of textNodeMap) {
          if (item.node === nextNode) {
            selectionMarkerOffset = item.startPos;
            break;
          }
        }
      } else {
        // Fallback: search for the beginning of the original text.
        const firstChunk = originalText.substring(0, Math.min(40, originalText.length));
        const idx = allText.indexOf(firstChunk);
        if (idx !== -1) selectionMarkerOffset = idx;
      }
    }
    return {
      allText: allText,
      textNodeMap: textNodeMap,
      selectionMarkerOffset: selectionMarkerOffset
    };
  }

  /**
   * Draws a highlight box over the word that is being spoken.
   * charIndex is an offset into originalText.
   */
  function highlightWordAtIndex(charIndex, charLength) {
    if (!originalText || !document.body || !highlightEnabled) return;

    const word = originalText.substring(charIndex, charIndex + charLength);
    if (!word.trim()) return; // Skip whitespace and empty boundary events

    // Exact path: the selection is mapped, so the offset points at one place.
    if (rangeEntries.length > 0) {
      const target = mapRangePosition(charIndex + rangeAdjust, charLength);
      if (target) {
        const rect = drawHighlightRange(
          target.startNode,
          target.startOffset,
          target.endNode,
          target.endOffset
        );
        if (rect) {
          followWord(rect, target.startNode);
          return;
        }
      }
      // The page changed under the reading: rebuild the map once and retry.
      prepareHighlightMap(originalSelection, readingSource === 'article');
      const retry = mapRangePosition(charIndex + rangeAdjust, charLength);
      if (retry) {
        const rect = drawHighlightRange(
          retry.startNode,
          retry.startOffset,
          retry.endNode,
          retry.endOffset
        );
        if (rect) {
          followWord(rect, retry.startNode);
          return;
        }
      }
    }

    try {
      const searchText = word.trim();

      // Collect every visible text node together with its offset, skipping
      // scripts, styles and our own helper elements.
      if (!fallbackIndex) fallbackIndex = buildFallbackIndex();
      const { allText, textNodeMap, selectionMarkerOffset } = fallbackIndex;
      if (!allText) return;

      // Locate the surrounding sentence so repeated words stay in order.
      const contextStart = Math.max(0, charIndex - 20);
      const contextEnd = Math.min(originalText.length, charIndex + 50);
      const context = originalText.substring(contextStart, contextEnd);

      const searchStartIndex =
        lastMatchOffset !== -1
          ? Math.max(0, lastMatchOffset - 20)
          : Math.max(0, selectionMarkerOffset - 50);

      let wordPosInPage = -1;
      let contextIndex = allText.indexOf(context, searchStartIndex);

      if (contextIndex === -1 && searchStartIndex > 0) {
        // Fallback: search from the selection marker, then from the beginning.
        contextIndex = allText.indexOf(context, Math.max(0, selectionMarkerOffset - 50));
        if (contextIndex === -1) contextIndex = allText.indexOf(context);
      }

      if (contextIndex !== -1) {
        wordPosInPage = contextIndex + (charIndex - contextStart);
        lastMatchOffset = contextIndex;
      } else {
        // Last resort: match the bare word.
        let wordIndex = allText.indexOf(searchText, searchStartIndex);
        if (wordIndex === -1 && searchStartIndex > 0) {
          wordIndex = allText.indexOf(searchText, Math.max(0, selectionMarkerOffset - 50));
          if (wordIndex === -1) wordIndex = allText.indexOf(searchText);
        }

        if (wordIndex === -1) return; // Not on the page (image, canvas, PDF text layer, ...)

        wordPosInPage = wordIndex;
        lastMatchOffset = Math.max(0, wordIndex - (charIndex - contextStart));
      }

      let targetNode = null;
      let nodeOffset = 0;

      for (const item of textNodeMap) {
        if (item.startPos <= wordPosInPage && item.endPos > wordPosInPage) {
          targetNode = item.node;
          nodeOffset = wordPosInPage - item.startPos;
          break;
        }
      }

      if (!targetNode?.parentNode) {
        fallbackIndex = null; // the page changed: rebuild the index next time
        return;
      }

      const rect = drawHighlightRange(
        targetNode,
        nodeOffset,
        targetNode,
        Math.min(nodeOffset + charLength, (targetNode.textContent || '').length)
      );
      if (rect) followWord(rect, targetNode);
    } catch (e) {
      // Highlighting is cosmetic: it must never break playback.
      log('Could not highlight the current word:', e);
    }
  }

  /**
   * Fallback for voices without boundary events: outline the reading position.
   * This only paints a box; it never modifies the structure of the page.
   */
  function highlightEntireSelection() {
    try {
      const range = originalSelection;
      if (!range || typeof range.getClientRects !== 'function') return;

      const rects = range.getClientRects();
      const rect = rects?.length ? rects[0] : range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return;

      const container = range.startContainer;
      const wordElement =
        container && container.nodeType === 1 ? container : container?.parentElement;
      paintHighlight(rect, 'read-aloud-highlight-box', wordElement);
    } catch (e) {
      log('Could not highlight the selection:', e);
    }
  }

  /** Removes every trace of this extension's highlight from the page. */
  function removeHighlight() {
    try {
      if (floatingHighlight?.parentNode) floatingHighlight.remove();
    } catch (_e) {
      /* already removed */
    }
    floatingHighlight = null;
    clearReadHighlight();

    try {
      // Markers can outlive a reading if the page changed under it.
      document.querySelectorAll('#read-aloud-selection-marker').forEach((marker) => {
        const parent = marker.parentNode;
        if (!parent) return;
        while (marker.firstChild) parent.insertBefore(marker.firstChild, marker);
        parent.removeChild(marker);
        parent.normalize();
      });
    } catch (e) {
      log('Could not clean up the selection marker:', e);
    }
  }

  // Messages -----------------------------------------------------------------

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object' || typeof message.action !== 'string') {
      return false;
    }

    try {
      switch (message.action) {
        case 'read': {
          const result = startReading(message.settings, message.selectionData, {
            resumeFrom: message.resumeFrom,
            sleepMinutes: message.sleepMinutes,
            article: message.article === true
          });
          if (result !== true && message.notify) showToast(core.messageForErrorCode(result));
          sendResponse(result === true ? { success: true } : { success: false, error: result });
          return true;
        }
        case 'pause':
          sendResponse({ success: pauseReading() });
          return true;
        case 'resume':
          sendResponse({ success: resumeReading() });
          return true;
        case 'stop':
          stopReading();
          sendResponse({ success: true });
          return true;
        case 'getText': {
          // Text for transcript and audio export: the same selection or article
          // that a reading would use, without starting speech.
          const resolved = resolveSelection(message.selectionData || null);
          sendResponse({
            text: core.isReadableText(resolved.text) ? resolved.text : '',
            title: String(document.title || ''),
            url: pageUrl(),
            source: resolved.source
          });
          return true;
        }
        case 'toast':
          if (typeof message.text === 'string' && message.text) showToast(message.text);
          sendResponse({ success: true });
          return true;
        case 'setRate': {
          // Live speed change: the local voice restarts the current sentence at the
          // new speed. An online voice applies it to its next part.
          currentSettings.rate = core.clamp(message.rate, 0.5, 2, currentSettings.rate);
          const playing = isReading && originalText && currentSettings.voiceProvider !== 'online';
          if (playing) {
            // Restart the sentence being read, not the one before it.
            let sentenceStart = 0;
            for (const start of textStarts.sentences) {
              if (start <= currentOffset) sentenceStart = start;
            }
            speakFrom(sentenceStart);
          }
          sendResponse({ success: true, rate: currentSettings.rate });
          return true;
        }
        case 'skip':
          sendResponse({
            success: skipUnit(
              message.unit === 'paragraph' ? 'paragraph' : 'sentence',
              message.direction > 0 ? 1 : -1
            )
          });
          return true;
        case 'sleep':
          setSleepTimer(message.minutes);
          sendResponse({ success: true, sleepRemainingSeconds: sleepRemainingSeconds() });
          return true;
        case 'resumeOffer':
          offerResumePosition()
            .then((offer) => sendResponse(offer))
            .catch(() => sendResponse(null));
          return true; // the answer comes after the storage read
        case 'getStatus': {
          const info =
            isReading || originalText ? progressInfo() : { progress: 0, remainingSeconds: 0 };
          sendResponse({
            isReading: isReading,
            isPaused: isPaused,
            progress: info.progress,
            remainingSeconds: info.remainingSeconds,
            sleepRemainingSeconds: sleepRemainingSeconds()
          });
          return true;
        }
        default:
          return false; // Unknown action: do not keep the message channel open
      }
    } catch (error) {
      warn('Message handler failed:', error);
      try {
        sendResponse({ success: false, error: 'unexpected' });
      } catch (_e) {
        /* the channel is already closed */
      }
      return true;
    }
  });

  // Pause while the tab is in the background, resume when it comes back.
  // A pause the user asked for is never overridden.
  document.addEventListener('visibilitychange', () => {
    try {
      if (document.hidden) {
        if (isReading && !isPaused && pauseReading()) {
          pausedByVisibility = true;
        }
      } else if (pausedByVisibility) {
        pausedByVisibility = false;
        resumeReading();
      }
    } catch (e) {
      log('Visibility handling failed:', e);
    }
  });

  // The page is going away: keep the place, stop speaking, drop the timers.
  window.addEventListener('pagehide', () => {
    try {
      saveProgress();
      clearSleepTimer();
      cancelSpeech();
    } catch (_e) {
      /* ignore */
    }
  });
}
