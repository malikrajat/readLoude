// Harnesses that load the real extension scripts into the fake DOM.
//
// Each factory returns a fresh, isolated environment, so tests do not depend on
// each other's order and one failure cannot leak into the next test.

const vm = require('node:vm');

const {
  createDocument,
  createElement,
  createSandbox,
  createTimers,
  loadScript
} = require('./fake-dom');

const PAGE_TEXT = 'Hello world from the test page.';

/** Loads lib/core.js + content.js with one paragraph of text on the page. */
function createContentHarness(options) {
  const settings = options || {};
  const timers = createTimers();
  const document = createDocument();
  const messages = [];
  const spoken = [];
  const utterances = [];
  const windowListeners = {};
  const voiceListeners = {};
  const voices = settings.voices || [{ name: 'Test Voice', lang: 'en-US', localService: true }];

  let listener = null;
  const _extensionContextValid = true;
  let selectionText = null;
  let selectionNode = null;
  let walkNodes = null;
  let hasArticleParagraphs = settings.withParagraphs !== false;
  const scrollCalls = [];

  // The page: one paragraph with one text node, which is what the highlighter
  // walks when it looks for the word being spoken.
  const paragraph = document.createElement('p');
  const pageTextNode = document.createTextNode(PAGE_TEXT);
  pageTextNode.parentNode = paragraph;
  pageTextNode.parentElement = paragraph;
  pageTextNode.isConnected = true;
  document.body.appendChild(paragraph);
  walkNodes = [pageTextNode];
  document._textOrder = () => walkNodes;

  document.getElementsByTagName = (tag) => (hasArticleParagraphs && tag === 'p' ? [paragraph] : []);

  document.createTreeWalker = (_root, _whatToShow, filter) => {
    const nodes = walkNodes;
    let index = 0;
    return {
      nextNode() {
        while (index < nodes.length) {
          const node = nodes[index++];
          if (!filter || filter.acceptNode(node) === 1) return node;
        }
        return null;
      }
    };
  };

  const speechSynthesis = {
    speaking: false,
    paused: false,
    getVoices: () => (voiceListeners.voices === undefined ? voices : voiceListeners.voices),
    speak(utterance) {
      speechSynthesis.speaking = true;
      utterances.push(utterance);
      spoken.push(utterance.text);
      if (utterance.onstart) utterance.onstart();
    },
    cancel() {
      speechSynthesis.speaking = false;
      speechSynthesis.paused = false;
    },
    pause() {
      speechSynthesis.paused = true;
    },
    resume() {
      speechSynthesis.paused = false;
    },
    addEventListener(type, handler) {
      if (!voiceListeners[type]) voiceListeners[type] = [];
      voiceListeners[type].push(handler);
    },
    removeEventListener(type, handler) {
      voiceListeners[type] = (voiceListeners[type] || []).filter((item) => item !== handler);
    }
  };

  function SpeechSynthesisUtterance(text) {
    this.text = text;
    this.rate = 1;
    this.pitch = 1;
    this.voice = null;
    this.onstart = null;
    this.onend = null;
    this.onerror = null;
    this.onboundary = null;
  }

  const localStore = {};
  const chromeStub = {
    storage: {
      local: {
        get: async (key) => ({ [key]: localStore[key] }),
        set: async (values) => Object.assign(localStore, values),
        remove: async (key) => {
          delete localStore[key];
        }
      }
    },
    runtime: {
      id: 'test-extension-id',
      onMessage: {
        addListener(fn) {
          listener = fn;
        }
      },
      sendMessage(message) {
        messages.push(message);
        return Promise.resolve();
      }
    }
  };

  // Minimal CSS Custom Highlight API, the way Chrome exposes it to content
  // scripts. Tests can inspect the registered "read-aloud-read" highlight.
  const highlightRegistry = new Map();
  function FakeHighlight(...ranges) {
    this.ranges = new Set(ranges);
  }
  FakeHighlight.prototype.add = function (range) {
    this.ranges.add(range);
    return this;
  };
  FakeHighlight.prototype.delete = function (range) {
    return this.ranges.delete(range);
  };
  FakeHighlight.prototype.clear = function () {
    this.ranges.clear();
  };
  FakeHighlight.prototype.has = function (range) {
    return this.ranges.has(range);
  };
  FakeHighlight.prototype[Symbol.iterator] = function () {
    return this.ranges[Symbol.iterator]();
  };
  Object.defineProperty(FakeHighlight.prototype, 'size', {
    get() {
      return this.ranges.size;
    }
  });
  const CSS = {
    highlights: {
      set(name, highlight) {
        highlightRegistry.set(name, highlight);
      },
      get(name) {
        return highlightRegistry.get(name);
      },
      delete(name) {
        return highlightRegistry.delete(name);
      },
      has(name) {
        return highlightRegistry.has(name);
      },
      clear() {
        highlightRegistry.clear();
      }
    }
  };

  const { sandbox, logs } = createSandbox({
    setTimeout: timers.api.setTimeout,
    clearTimeout: timers.api.clearTimeout,
    setInterval: timers.api.setInterval,
    clearInterval: timers.api.clearInterval,
    document,
    speechSynthesis,
    SpeechSynthesisUtterance,
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    location: { href: 'https://example.com/article' },
    URL,
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    CSS,
    Highlight: FakeHighlight,
    chrome: chromeStub
  });

  const computedStyles = new WeakMap();
  const baseComputedStyle = {
    display: 'block',
    visibility: 'visible',
    color: 'rgb(15, 23, 42)',
    backgroundColor: 'rgba(0, 0, 0, 0)',
    backgroundImage: 'none'
  };
  sandbox.window.getComputedStyle = (element) => {
    const override = computedStyles.get(element) || {};
    return Object.assign({}, baseComputedStyle, override);
  };

  sandbox.window.getSelection = () => {
    const text = selectionText || '';
    const node = selectionNode || pageTextNode;
    return {
      rangeCount: selectionText === null ? 0 : 1,
      toString: () => text,
      getRangeAt: () => document.createSelectionRange(node, text)
    };
  };
  sandbox.window.scrollX = 0;
  sandbox.window.scrollY = 0;
  sandbox.window.innerHeight = 800;
  sandbox.window.scrollTo = (options) => {
    scrollCalls.push(options);
  };
  sandbox.window.addEventListener = (type, handler) => {
    windowListeners[type] = handler;
  };

  loadScript(sandbox, 'lib/core.js');
  loadScript(sandbox, 'content.js');

  return {
    sandbox,
    logs,
    document,
    timers,
    messages,
    spoken,
    utterances,
    speechSynthesis,
    windowListeners,
    voiceListeners,
    pageTextNode,
    paragraph,

    /**
     * Sends a message to the content script.
     * Returns the response and whether the listener kept the channel open.
     */
    send(message) {
      const holder = { value: null };
      const handled = listener(message, {}, (value) => {
        holder.value = value;
      });
      return { response: holder.value, handled };
    },

    /** Pass a delay to run only the timers that would have fired by then. */
    flush(maxDelay) {
      timers.flush(maxDelay);
    },

    /** The most recent utterance handed to speak(). */
    lastUtterance() {
      return utterances.length ? utterances[utterances.length - 1] : null;
    },

    select(text) {
      selectionText = text;
      selectionNode = pageTextNode;
    },

    clearSelection() {
      selectionText = null;
      selectionNode = null;
    },

    /**
     * Builds a page where the same text appears three times (top, middle,
     * bottom) and selects the middle copy - the situation that used to make the
     * highlight jump to the wrong paragraph and drag the viewport with it.
     */
    useRepeatedPage(text) {
      const nodes = [];
      for (let index = 0; index < 3; index++) {
        const element = document.createElement('p');
        const node = document.createTextNode(text);
        node.parentNode = element;
        node.parentElement = element;
        node.isConnected = true;
        document.body.appendChild(element);
        nodes.push(node);
      }

      walkNodes = nodes;
      selectionText = text;
      selectionNode = nodes[1]; // the middle copy
      return { first: nodes[0], middle: nodes[1], last: nodes[2] };
    },

    /** Forces the rect that the next highlight range reports. */
    setHighlightRect(rect) {
      document._rect = rect;
    },

    /**
     * Builds a paragraph made of several adjacent text nodes, so a word can be
     * split across an inline element such as <strong>.
     */
    useInlinePage(parts) {
      const element = document.createElement('p');
      const nodes = parts.map((part) => {
        const node = document.createTextNode(part);
        node.parentNode = element;
        node.parentElement = element;
        node.isConnected = true;
        element.appendChild(node);
        return node;
      });
      document.body.appendChild(element);

      walkNodes = nodes;
      selectionText = parts.join('');
      selectionNode = nodes;
      return nodes;
    },

    /** Replaces the text of the page's paragraph and selects all of it. */
    useText(text) {
      pageTextNode.textContent = text;
      selectionText = text;
      selectionNode = pageTextNode;
    },

    /**
     * A page with a paragraph, a code block, an image with a caption and a
     * video. Only the text nodes are readable; the media elements must stay
     * untouched when text is highlighted.
     */
    useMixedMediaPage() {
      const root = document.createElement('div');
      document.body.appendChild(root);

      const paragraph = document.createElement('p');
      root.appendChild(paragraph);
      const intro = document.createTextNode('Intro sentence. ');
      intro.parentElement = paragraph;
      paragraph.appendChild(intro);

      const pre = document.createElement('pre');
      root.appendChild(pre);
      const code = document.createElement('code');
      pre.appendChild(code);
      const codeText = document.createTextNode('const answer = 42;');
      codeText.parentElement = code;
      code.appendChild(codeText);

      const figure = document.createElement('figure');
      root.appendChild(figure);
      const image = document.createElement('img');
      image.alt = 'A diagram';
      figure.appendChild(image);
      const caption = document.createElement('figcaption');
      figure.appendChild(caption);
      const captionText = document.createTextNode('Caption text.');
      captionText.parentElement = caption;
      caption.appendChild(captionText);

      const video = document.createElement('video');
      root.appendChild(video);

      const nodes = [intro, codeText, captionText];
      walkNodes = nodes;
      selectionText = nodes.map((node) => node.textContent).join('');
      selectionNode = nodes;
      return {
        root,
        paragraph,
        intro,
        pre,
        code,
        codeText,
        figure,
        image,
        caption,
        captionText,
        video,
        text: selectionText
      };
    },

    /** Sets the computed style values returned for one element. */
    setComputedStyle(element, styles) {
      computedStyles.set(element, Object.assign({}, computedStyles.get(element), styles));
    },

    /** Makes the page report that the user prefers reduced motion. */
    setReducedMotion(reduced) {
      sandbox.window.matchMedia = () => ({ matches: Boolean(reduced) });
    },

    /** The range the highlighter last drew a box for. */
    lastHighlightRange() {
      return document._lastRange;
    },

    scrollCalls,

    setScrollY(value) {
      sandbox.window.scrollY = value;
    },

    /** Makes the article detector find readable text. */
    useArticle(text) {
      hasArticleParagraphs = false;
      const article = document.createElement('article');
      article.textContent = text;
      // A real article has text nodes, and the highlighter walks those.
      const node = document.createTextNode(text);
      node.parentNode = article;
      node.parentElement = article;
      node.isConnected = true;
      walkNodes = [node];
      document.getElementsByTagName = (tag) => (tag === 'article' ? [article] : []);
    },

    /** Makes the page look unreadable to the article detector. */
    useNoArticle() {
      hasArticleParagraphs = false;
      document.getElementsByTagName = () => [];
    },

    /**
     * An article whose markup also holds an inline <script> and a hidden
     * <div>, as many real pages do. Their text is inside the article's range.
     */
    useArticleWithNoise(text, noise) {
      hasArticleParagraphs = false;
      const article = document.createElement('article');
      article.textContent = text + noise.script + noise.hidden;
      const body = document.createTextNode(text);
      body.parentNode = article;
      body.parentElement = article;
      body.isConnected = true;

      const script = document.createElement('script');
      script.parentElement = article;
      const code = document.createTextNode(noise.script);
      code.parentNode = script;
      code.parentElement = script;
      code.isConnected = true;

      const hidden = document.createElement('div');
      hidden.hidden = true;
      hidden.parentElement = article;
      const hiddenText = document.createTextNode(noise.hidden);
      hiddenText.parentNode = hidden;
      hiddenText.parentElement = hidden;
      hiddenText.isConnected = true;

      walkNodes = [body, code, hiddenText];
      document.getElementsByTagName = (tag) => (tag === 'article' ? [article] : []);
      return article;
    },

    /**
     * Puts the page's paragraph inside a panel that scrolls by itself. The
     * panel reports the scroll sizes given, and records its own scroll calls.
     */
    useScrollPanel(sizes) {
      const panel = document.createElement('div');
      panel.scrollHeight = sizes.scrollHeight;
      panel.clientHeight = sizes.clientHeight;
      panel.top = sizes.top;
      panel.scrollTop = 0;
      panel.scrollCalls = [];
      panel.scrollTo = (options) => {
        panel.scrollCalls.push(options);
      };
      panel.getBoundingClientRect = () => ({
        top: panel.top,
        bottom: panel.top + sizes.clientHeight
      });

      paragraph.parentElement = panel;
      sandbox.window.getComputedStyle = (element) => ({
        display: 'block',
        overflowY: element === panel ? 'auto' : 'visible'
      });
      return panel;
    },

    /** Sets the form field that has the keyboard focus. */
    setActiveElement(element) {
      document.activeElement = element;
    },

    /** Sets the language the page declares on <html>. */
    setPageLanguage(lang) {
      document.documentElement.lang = lang;
    },

    /** Runs the content script again in the same page, as a re-injection does. */
    injectAgain() {
      loadScript(sandbox, 'content.js');
    },

    /** Brings the extension context back after a simulated reload. */
    restoreExtensionContext() {
      chromeStub.runtime.id = 'test-extension-id';
    },

    setVoices(list) {
      voiceListeners.voices = list;
    },

    emitVoicesChanged() {
      (voiceListeners.voiceschanged || []).slice().forEach((handler) => {
        handler();
      });
    },

    setHidden(hidden) {
      document.hidden = hidden;
      document.dispatch('visibilitychange');
    },

    unloadPage() {
      if (windowListeners.pagehide) windowListeners.pagehide();
    },

    invalidateExtensionContext() {
      chromeStub.runtime.id = undefined;
    },

    highlight: () => document.getElementById('read-aloud-floating-highlight'),
    readHighlight: (name) => highlightRegistry.get(name || 'read-aloud-read') || null,
    readHighlightNames: () => Array.from(highlightRegistry.keys()),
    readHighlightRanges: (name) => {
      const highlight = highlightRegistry.get(name || 'read-aloud-read');
      return highlight ? Array.from(highlight.ranges) : [];
    },
    marker: () => document.getElementById('read-aloud-selection-marker'),
    toast: () => document.getElementById('read-aloud-toast'),
    miniPlayer: () => document.getElementById('read-aloud-mini-player'),
    stored: localStore
  };
}

/** Loads lib/core.js + popup.js with the popup markup stubbed out. */
function createPopupHarness(options) {
  const settings = options || {};
  const timers = createTimers();
  const document = createDocument();
  const elements = new Map();
  const stored = Object.assign({}, settings.stored);
  const sentMessages = [];
  const sentFrames = [];
  const session = {};
  const runtimeListeners = [];
  const windowListeners = {};

  const state = {
    failReadOnce: false,
    failInjection: false,
    injections: 0,
    injectionTargets: [],
    captureResults: null, // per-frame results of the selection capture
    readResponse: settings.readResponse || null,
    tab: { id: 7, url: 'https://example.com/article' },
    voices: settings.voices || [
      { name: 'Google US English', lang: 'en-US', localService: false },
      { name: 'Microsoft David', lang: 'en-US', localService: true }
    ]
  };

  // Mirrors the initial markup in popup.html, which a fake DOM cannot parse.
  const initial = {
    readBtn: { disabled: false, textContent: 'Read' },
    pauseBtn: { disabled: true, textContent: 'Pause' },
    stopBtn: { disabled: true, textContent: 'Stop' },
    rate: { value: '1' },
    rateValue: { textContent: '1' },
    pitch: { value: '1' },
    pitchValue: { textContent: '1' },
    hint: { classes: ['hidden'] },
    voiceWarning: { classes: ['hidden'] }
  };

  document.readyState = 'complete';
  document.getElementById = (id) => {
    if (!elements.has(id)) {
      const element = createElement('div');
      element.id = id;
      const preset = initial[id] || {};
      if (preset.disabled !== undefined) element.disabled = preset.disabled;
      if (preset.textContent !== undefined) element.textContent = preset.textContent;
      if (preset.value !== undefined) element.value = preset.value;
      (preset.classes || []).forEach((name) => {
        element.classList.add(name);
      });
      elements.set(id, element);
    }
    return elements.get(id);
  };

  const { sandbox, logs } = createSandbox({
    setTimeout: timers.api.setTimeout,
    clearTimeout: timers.api.clearTimeout,
    setInterval: timers.api.setInterval,
    clearInterval: timers.api.clearInterval,
    URL,
    document,
    speechSynthesis: {
      getVoices: () => state.voices,
      addEventListener() {}
    },
    chrome: {
      runtime: {
        id: 'test-extension-id',
        lastError: undefined,
        onMessage: {
          addListener(fn) {
            runtimeListeners.push(fn);
          }
        },
        getManifest: () => ({ version: '1.0.0' })
      },
      storage: {
        session: {
          get: async (key) => ({ [key]: session[key] }),
          set: async (values) => Object.assign(session, values)
        },
        sync: {
          get: async () => Object.assign({}, stored),
          set: async (values) => Object.assign(stored, values)
        },
        local: {
          get: async () => Object.assign({}, stored),
          set: async (values) => Object.assign(stored, values)
        }
      },
      tabs: {
        query: async () => [state.tab],
        sendMessage: async (_tabId, message, options) => {
          sentMessages.push(message);
          sentFrames.push(options?.frameId ?? 0);
          if (message.action === 'read' && state.failReadOnce) {
            state.failReadOnce = false;
            throw new Error('Could not establish connection. Receiving end does not exist.');
          }
          return state.readResponse || { success: true, isReading: false, isPaused: false };
        }
      },
      scripting: {
        executeScript: async (execOptions) => {
          if (execOptions?.files) {
            state.injections++;
            state.injectionTargets.push(execOptions.target);
            if (state.failInjection) {
              throw new Error(
                'Cannot access contents of the page. Extension manifest must request permission.'
              );
            }
          }
          if (state.captureResults) return state.captureResults;
          return [{ result: { text: 'selected text' } }];
        },
        insertCSS: async () => {}
      }
    }
  });

  sandbox.window.addEventListener = (type, handler) => {
    windowListeners[type] = handler;
  };

  loadScript(sandbox, 'lib/core.js');
  loadScript(sandbox, 'lib/tab-reader.js');
  loadScript(sandbox, 'lib/i18n.js');
  loadScript(sandbox, 'popup.js');

  const settle = async () => {
    for (let round = 0; round < 60; round++) await Promise.resolve();
  };

  return {
    sandbox,
    logs,
    document,
    elements,
    stored,
    session,
    sentMessages,
    sentFrames,
    runtimeListeners,
    windowListeners,
    state,
    timers,
    settle,

    el: (id) => elements.get(id),

    async ready() {
      await settle();
    },

    async click(id) {
      elements.get(id).dispatch('click');
      await settle();
    },

    async clickAndFlush(id) {
      elements.get(id).dispatch('click');
      await settle();
      timers.flush();
      await settle();
    },

    input(id) {
      elements.get(id).dispatch('input');
    },

    /** Replaces a storage method with one that rejects, like a real quota error. */
    breakStorage(method) {
      sandbox.chrome.storage.sync[method] = async () => {
        throw new Error(
          method === 'get' ? 'QUOTA_BYTES exceeded' : 'MAX_WRITE_OPERATIONS exceeded'
        );
      };
    },

    run(expression) {
      return vm.runInContext(expression, sandbox);
    }
  };
}

module.exports = { createContentHarness, createPopupHarness, PAGE_TEXT };
