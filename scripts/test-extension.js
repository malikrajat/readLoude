// Loads the unpacked extension into a real Chromium browser and checks that the
// parts that the other tests cannot reach start up: the background worker, the
// reader page (its module imports and extension-page security policy), and the
// queue stored by the popup.
//
//     npm run test:extension
//
// Uses the same browser as test:browser (CHROME_PATH overrides it). Branded
// Chrome builds may refuse --load-extension; then the run says so and skips.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = 9334;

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

async function getJson(url) {
  const response = await fetch(url);
  return response.json();
}

async function waitFor(check, label) {
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const value = await check();
      if (value) return value;
    } catch (_e) {
      /* not ready yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for ' + label);
}

/** A minimal Chrome DevTools Protocol client over the built-in WebSocket. */
function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 1;
  const errors = [];

  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', () =>
      reject(new Error('Could not open the DevTools socket.'))
    );
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.exception?.description || 'exception');
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(message.params.args.map((arg) => arg.value || arg.description).join(' '));
    }
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });

  return {
    ready,
    errors,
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** The id of this project's extension among the loaded ones, or null. */
async function findOwnExtension(cdp) {
  const MARKER = 'github.com/malikrajat/readLoude';
  for (let attempt = 0; attempt < 50; attempt++) {
    const targets = await getJson(`http://127.0.0.1:${PORT}/json/list`);
    const ids = new Set(
      targets
        .filter((target) => target.url.startsWith('chrome-extension://'))
        .map((target) => new URL(target.url).host)
    );
    for (const id of ids) {
      const manifest = await cdp
        .evaluate(
          `fetch('chrome-extension://${id}/manifest.json').then((r) => r.text()).catch(() => '')`
        )
        .catch(() => '');
      if (manifest.includes(MARKER)) return id;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

async function run() {
  const browser = findBrowser();
  if (!browser) {
    console.log('Skipped: no Chrome or Edge found. Set CHROME_PATH to run the extension tests.');
    return;
  }

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'readaloud-extension-'));
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--remote-debugging-port=' + PORT,
      '--user-data-dir=' + profile,
      '--load-extension=' + ROOT,
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let cdp = null;
  try {
    await waitFor(() => getJson(`http://127.0.0.1:${PORT}/json/version`), 'the browser');

    // The extension's own background worker is the target whose URL ends in
    // background.js. Branded Google Chrome ignores --load-extension, so in that
    // case no such target appears and the run is skipped with the reason.
    const created = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
    const target = await created.json();
    cdp = connect(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // Several extensions can have a background.js, so the one that is ours is
    // identified by a marker only this project's manifest contains. If it is
    // not there, this browser did not load the extension from the command line.
    const extensionId = await findOwnExtension(cdp);
    if (!extensionId) {
      console.log(
        'Skipped: this browser did not load the unpacked extension from the command line.'
      );
      console.log(
        '         Branded Google Chrome ignores --load-extension. Set CHROME_PATH to Chromium or Chrome for Testing.'
      );
      return;
    }
    await cdp.send('Page.navigate', {
      url: `chrome-extension://${extensionId}/reader.html?queue=1`
    });

    // The reader page loads its scripts and the bundled PDF library.
    await waitFor(
      () => cdp.evaluate("!!document.getElementById('startBtn') && !!window.ReadAloudTabs"),
      'the reader page'
    ).catch(async (error) => {
      const state = await cdp
        .evaluate('location.href + " " + document.readyState')
        .catch((e) => e.message);
      throw new Error(`${error.message} (page: ${state}; errors: ${cdp.errors.join(' | ')})`);
    });
    const pdfReady = await cdp.evaluate(
      `import('./lib/vendor/pdf.min.mjs').then(() => true, (e) => 'failed: ' + e.message)`
    );
    assert(pdfReady === true, 'the PDF library should load in the reader page: ' + pdfReady);

    // The background worker answers the online voice request. It refuses, since
    // nothing has been set up or allowed.
    const refusal = await cdp.evaluate(
      "chrome.runtime.sendMessage({ action: 'synthesize', text: 'hello' })"
    );
    assert(refusal && refusal.ok === false, 'the background worker should refuse without consent');
    assert(
      /not set up|allow/i.test(refusal.error || ''),
      'the refusal should explain why: ' + refusal.error
    );

    // A queued page appears in the queue list.
    await cdp.evaluate(
      "chrome.storage.local.set({ readingQueue: [{ url: 'https://example.invalid/one', title: 'Queued page' }] })"
    );
    await cdp.evaluate('location.reload()');
    await waitFor(
      () => cdp.evaluate("document.querySelectorAll('#queueList li').length === 1"),
      'the queued page to be listed'
    );
    const title = await cdp.evaluate("document.querySelector('#queueList li div').textContent");
    assert(title === 'Queued page', 'the queue should show the saved title');

    // A page that cannot be fetched is reported, not silently skipped.
    await cdp.evaluate("document.getElementById('startBtn').click()");
    await waitFor(
      () => cdp.evaluate("document.getElementById('status').className.includes('error')"),
      'an error message'
    );

    const fatal = cdp.errors.filter(
      (message) => !/example\.invalid|ERR_NAME_NOT_RESOLVED|Failed to fetch/i.test(message)
    );
    assert(fatal.length === 0, 'the reader page logged errors: ' + fatal.join(' | '));
    console.log(
      '  ok    extension loads; background worker answers; reader page starts; queue shows'
    );
    console.log('All extension tests passed.');
  } finally {
    if (cdp) cdp.close();
    child.kill();
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch (_e) {
      /* the browser may still hold the profile */
    }
  }
}

run().catch((error) => {
  console.error('Extension test failed:', error.message);
  process.exitCode = 1;
});
