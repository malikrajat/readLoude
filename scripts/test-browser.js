// Runs the content script in a real Chromium browser (headless Chrome or Edge)
// and checks what it reads and highlights on pages that the fake DOM in test/
// cannot model, such as shadow DOM.
//
//     npm run test:browser
//
// Set CHROME_PATH to choose the browser. Without one the run is skipped with a
// message, so `npm test` and CI stay unaffected.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = 9333;

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean);

function findBrowser() {
  return CANDIDATES.find((candidate) => fs.existsSync(candidate)) || null;
}

async function waitForDevTools() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (response.ok) return;
    } catch (_e) {
      /* not started yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The browser did not open its debugging port.');
}

/** A minimal Chrome DevTools Protocol client over the built-in WebSocket. */
function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 1;

  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', () =>
      reject(new Error('Could not open the DevTools socket.'))
    );
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });

  return {
    ready,
    send(method, params = {}) {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (result.exceptionDetails) {
        const details = result.exceptionDetails;
        throw new Error(details.exception?.description || details.text);
      }
      return result.result.value;
    },
    close() {
      socket.close();
    }
  };
}

/** Loads a page, then the real lib/core.js, lib/i18n.js and content.js into it. */
async function openPage(cdp, html) {
  await cdp.send('Page.navigate', {
    url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
  });
  await new Promise((resolve) => setTimeout(resolve, 300));

  // The extension APIs are replaced by a stub that keeps the message listener.
  await cdp.evaluate(`
    window.__spoken = [];
    window.__listener = null;
    window.chrome = {
      runtime: {
        id: 'browser-test',
        onMessage: { addListener(fn) { window.__listener = fn; } },
        sendMessage() { return Promise.resolve(); }
      }
    };
    speechSynthesis.speak = (utterance) => { window.__spoken.push(utterance.text); window.__last = utterance; };
    speechSynthesis.cancel = () => {};
    speechSynthesis.pause = () => {};
    speechSynthesis.resume = () => {};
    speechSynthesis.getVoices = () => [];
  `);
  await cdp.evaluate(fs.readFileSync(path.join(ROOT, 'lib/core.js'), 'utf8'));
  await cdp.evaluate(fs.readFileSync(path.join(ROOT, 'lib/i18n.js'), 'utf8'));
  await cdp.evaluate(fs.readFileSync(path.join(ROOT, 'lib/page-text.js'), 'utf8'));
  await cdp.evaluate(fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8'));
}

/**
 * Starts a reading through the same message the popup sends. The test browser
 * has no voices, so the content script waits for its voice timeout before it
 * speaks; this waits for that to pass.
 */
async function startReading(cdp) {
  const response = await cdp.evaluate(`new Promise((resolve) => {
    window.__listener({ action: 'read', settings: { rate: 1, pitch: 1 } }, {}, resolve);
  })`);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  return response;
}

/** Fires a word boundary for the given word in the spoken text. */
async function boundaryFor(cdp, word) {
  return cdp.evaluate(`(() => {
    const index = window.__last.text.indexOf(${JSON.stringify(word)});
    if (index < 0) return false;
    window.__last.onboundary({ name: 'word', charIndex: index, charLength: ${JSON.stringify(word.length)} });
    return true;
  })()`);
}

const LONG = (marker) =>
  marker +
  ' is a sentence that lives inside a shadow root. ' +
  'It keeps going so that the article is long enough to be picked as the main content. '.repeat(4);

const SCENARIOS = [
  {
    name: 'reads an article that lives inside a shadow root',
    html: `<body><x-reader></x-reader><script>
      const host = document.querySelector('x-reader');
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<article><p>${LONG('SHADOW-ARTICLE')}</p></article>';
    </script></body>`,
    async check(cdp) {
      const response = await startReading(cdp);
      assert(response?.success === true, 'reading should start: ' + JSON.stringify(response));
      const spoken = await cdp.evaluate('window.__spoken[0] || ""');
      assert(spoken.includes('SHADOW-ARTICLE'), 'the shadow article should be spoken');
    }
  },
  {
    name: 'reads content slotted into a shadow article',
    html: `<body><x-card><span slot="body">${LONG('SLOTTED-TEXT')}</span></x-card><script>
      const root = document.querySelector('x-card').attachShadow({ mode: 'open' });
      root.innerHTML = '<article><slot name="body"></slot></article>';
    </script></body>`,
    async check(cdp) {
      const response = await startReading(cdp);
      assert(response?.success === true, 'reading should start: ' + JSON.stringify(response));
      const spoken = await cdp.evaluate('window.__spoken[0] || ""');
      assert(spoken.includes('SLOTTED-TEXT'), 'slotted text should be spoken');
    }
  },
  {
    name: 'reads an article in a shadow root nested inside another',
    html: `<body><x-outer></x-outer><script>
      const outer = document.querySelector('x-outer').attachShadow({ mode: 'open' });
      outer.innerHTML = '<x-inner></x-inner>';
      const inner = outer.querySelector('x-inner').attachShadow({ mode: 'open' });
      inner.innerHTML = '<article><p>${LONG('NESTED-TEXT')}</p></article>';
    </script></body>`,
    async check(cdp) {
      const response = await startReading(cdp);
      assert(response?.success === true, 'reading should start: ' + JSON.stringify(response));
      const spoken = await cdp.evaluate('window.__spoken[0] || ""');
      assert(spoken.includes('NESTED-TEXT'), 'text in the nested shadow root should be spoken');
    }
  },
  {
    name: 'does not speak script code that sits inside a shadow article',
    html: `<body><x-reader></x-reader><script>
      const root = document.querySelector('x-reader').attachShadow({ mode: 'open' });
      root.innerHTML = '<article><p>${LONG('CLEAN-TEXT')}</p><script>var secretCode = 1;<\\/script></article>';
    </script></body>`,
    async check(cdp) {
      await startReading(cdp);
      const spoken = await cdp.evaluate('window.__spoken[0] || ""');
      assert(spoken.includes('CLEAN-TEXT'), 'the article text should be spoken');
      assert(!spoken.includes('secretCode'), 'script code must not be spoken');
    }
  },
  {
    name: 'leaves navigation and comments out of an article in reader mode',
    html: `<body><article><nav><a href="#">NAV-LINK</a></nav><p>${LONG('MAIN-TEXT')}</p><div class="comments"><p>COMMENT-TEXT is here for everyone to see.</p></div></article></body>`,
    async check(cdp) {
      await startReading(cdp);
      const spoken = await cdp.evaluate('window.__spoken.join(" ")');
      assert(spoken.includes('MAIN-TEXT'), 'the article text should be spoken');
      assert(!spoken.includes('NAV-LINK'), 'navigation must not be spoken');
      assert(!spoken.includes('COMMENT-TEXT'), 'comments must not be spoken');
    }
  },
  {
    name: 'shows the mini player while reading',
    html: `<body><article><p>${LONG('PLAYER-TEXT')}</p></article></body>`,
    async check(cdp) {
      await startReading(cdp);
      const shown = await cdp.evaluate("!!document.getElementById('read-aloud-mini-player')");
      assert(shown, 'the mini player should be on the page');
    }
  },
  {
    name: 'reads a fetched page without its navigation, footer or comments',
    html: '<body></body>',
    async check(cdp) {
      const result = await cdp.evaluate(`(() => {
        const html = '<html lang="fr"><head><title>T</title></head><body><nav><a href="#">NAV-LINK</a></nav><article><h1>Heading here</h1><p>MAIN-PARAGRAPH text.</p><ul><li>Item one</li></ul><div class="comments"><p>COMMENT-BODY</p></div><script>var x = 1;</script></article><footer>FOOTER-TEXT</footer></body></html>';
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return window.ReadAloudPageText.extract(doc) + '|' + window.ReadAloudPageText.languageOf(doc);
      })()`);
      assert(result.includes('MAIN-PARAGRAPH'), 'the article paragraph should be read');
      assert(result.includes('Item one'), 'list items should be read');
      assert(
        !result.includes('NAV-LINK') && !result.includes('FOOTER-TEXT'),
        'navigation and footers must be left out'
      );
      assert(!result.includes('COMMENT-BODY'), 'comments must be left out');
      assert(!result.includes('var x'), 'script code must be left out');
      assert(result.endsWith('|fr'), 'the document language should be reported');
    }
  },
  {
    name: 'highlights a word that lives inside a shadow root',
    html: `<body style="margin:0"><x-reader></x-reader><script>
      const root = document.querySelector('x-reader').attachShadow({ mode: 'open' });
      root.innerHTML = '<article><p>${LONG('HIGHLIGHT-ME')}</p></article>';
    </script></body>`,
    async check(cdp) {
      await startReading(cdp);
      const moved = await boundaryFor(cdp, 'HIGHLIGHT-ME');
      assert(moved, 'the word should be in the spoken text');
      const highlighted = await cdp.evaluate(
        "!!document.getElementById('read-aloud-floating-highlight')"
      );
      assert(highlighted, 'a highlight box should be drawn for the shadow word');
    }
  }
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function run() {
  const browser = findBrowser();
  if (!browser) {
    console.log('Skipped: no Chrome or Edge found. Set CHROME_PATH to run the browser tests.');
    return;
  }

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'readaloud-browser-'));
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--remote-debugging-port=' + PORT,
      '--user-data-dir=' + profile,
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let failures = 0;
  try {
    await waitForDevTools();
    const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    const created = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
    const target = await created.json();

    const cdp = connect(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    console.log('Browser: ' + version.Browser);
    for (const scenario of SCENARIOS) {
      try {
        await openPage(cdp, scenario.html);
        await scenario.check(cdp);
        console.log('  ok    ' + scenario.name);
      } catch (error) {
        failures++;
        console.log('  FAIL  ' + scenario.name + '\n        ' + error.message);
      }
    }
    cdp.close();
  } finally {
    child.kill();
    // Chrome releases the profile a moment after it exits.
    await new Promise((resolve) => child.once('exit', resolve));
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch (_e) {
      console.log('Note: could not delete the temporary profile ' + profile);
    }
  }

  if (failures > 0) {
    console.log(failures + ' browser test(s) failed.');
    process.exitCode = 1;
  } else {
    console.log('All browser tests passed.');
  }
}

run().catch((error) => {
  console.error('Browser tests could not run: ' + error.message);
  process.exitCode = 1;
});
