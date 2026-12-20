// Read Aloud with Highlight - background service worker (Manifest V3).
//
// The popup talks to the content script of the active tab directly. This
// worker handles what works without the popup: the right-click menu, the
// keyboard shortcuts, and the online voice requests. It goes idle between uses
// and keeps no state of its own; the reading position lives in the page.

importScripts('lib/core.js', 'lib/tab-reader.js', 'lib/i18n.js');

const core = self.ReadAloudCore;
const tabs = self.ReadAloudTabs;

const MENU = {
  root: 'read-aloud-root',
  selection: 'read-aloud-selection',
  page: 'read-aloud-page',
  toggle: 'read-aloud-toggle',
  stop: 'read-aloud-stop',
  queue: 'read-aloud-queue'
};

chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    await seedDefaults();
    createMenus();
    console.info(
      '[Read Aloud] ' +
        (details.reason === 'install' ? 'Installed' : 'Updated') +
        ' version ' +
        chrome.runtime.getManifest().version
    );
  } catch (e) {
    // Storage can be unavailable in managed profiles; the extension still works.
    console.warn('[Read Aloud] Could not prepare the extension:', e);
  }
});

/** Stores the documented defaults for settings that are not saved yet. */
async function seedDefaults() {
  const keys = Object.keys(core.DEFAULT_SETTINGS);
  const stored = (await chrome.storage.sync.get(keys)) || {};
  const missing = {};
  for (const key of keys) {
    if (stored[key] === undefined) missing[key] = core.DEFAULT_SETTINGS[key];
  }
  if (Object.keys(missing).length > 0) {
    await chrome.storage.sync.set(missing);
  }
}

function tabTitle(key, fallback) {
  return self.ReadAloudI18n ? self.ReadAloudI18n.t(key, fallback) : fallback;
}

/** One "Read Aloud" submenu: reading, pause, stop and the queue. */
function createMenus() {
  chrome.contextMenus.removeAll(() => {
    if (chrome.runtime.lastError) return;
    const add = (properties) => {
      chrome.contextMenus.create(properties, () => {
        void chrome.runtime.lastError; // a duplicate id is harmless here
      });
    };
    add({ id: MENU.root, title: tabTitle('extension_name', 'Read Aloud'), contexts: ['all'] });
    add({
      id: MENU.selection,
      parentId: MENU.root,
      title: tabTitle('menu_read_selection', 'Read selection aloud'),
      contexts: ['selection']
    });
    add({
      id: MENU.page,
      parentId: MENU.root,
      title: tabTitle('menu_read_page', 'Read this page aloud'),
      contexts: ['page']
    });
    add({
      id: MENU.toggle,
      parentId: MENU.root,
      title: tabTitle('menu_toggle', 'Pause or resume reading'),
      contexts: ['all']
    });
    add({
      id: MENU.stop,
      parentId: MENU.root,
      title: tabTitle('menu_stop', 'Stop reading'),
      contexts: ['all']
    });
    add({
      id: MENU.queue,
      parentId: MENU.root,
      title: tabTitle('menu_queue', 'Add this page to the reading queue'),
      contexts: ['page']
    });
  });
}

/** Reads one frame of a tab: the selection, or the page's article when `article` is set. */
async function readInTab(tab, frameId, article, selectionData) {
  if (!tab || typeof tab.id !== 'number') return;
  if (core.blockedPageReason(tab.url)) return;

  const settings = core.resolveSettings(await tabs.loadStoredSettings(), tab.url);
  const response = await tabs.readInFrame(tab.id, frameId, {
    action: 'read',
    settings: settings,
    article: article === true,
    selectionData: selectionData || null,
    notify: true // the page shows the reason when nothing can be read
  });
  if (response && response.success === false) {
    console.info('[Read Aloud] Not read:', response.error);
  }
}

/** Shows a short message on the page of a tab. */
async function say(tab, text) {
  if (!tab || typeof tab.id !== 'number') return;
  await tabs.sendToTab(tab.id, { action: 'toast', text: text }, 0);
}

async function pauseOrResume(tab) {
  if (!tab || typeof tab.id !== 'number') return;
  const frameId = await tabs.readingFrameFor(tab.id);
  const status = await tabs.sendToTab(tab.id, { action: 'getStatus' }, frameId);
  if (!status?.isReading) {
    await say(tab, tabTitle('nothing_reading', 'Nothing is being read right now.'));
    return;
  }
  await tabs.sendToTab(tab.id, { action: status.isPaused ? 'resume' : 'pause' }, frameId);
}

async function stopReading(tab) {
  if (!tab || typeof tab.id !== 'number') return;
  const frameId = await tabs.readingFrameFor(tab.id);
  await tabs.sendToTab(tab.id, { action: 'stop' }, frameId);
}

/** Adds the page of a tab to the reading queue, unless it is already there. */
async function addToQueue(tab) {
  if (!tab || !tab.url || !/^(https?|file):/i.test(tab.url)) return;
  const queue = await tabs.loadQueue();
  if (queue.some((entry) => entry.url === tab.url)) {
    await say(tab, tabTitle('queue_exists', 'This page is already in the queue.'));
    return;
  }
  await tabs.saveQueue(core.queueAdd(queue, { url: tab.url, title: tab.title || tab.url }));
  await say(tab, tabTitle('queue_added', 'Added to the queue.'));
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const frameId = info.frameId || 0;
  let work = null;
  switch (info.menuItemId) {
    case MENU.selection:
      work = readInTab(tab, frameId, false);
      break;
    case MENU.page:
      work = readInTab(tab, frameId, true);
      break;
    case MENU.toggle:
      work = pauseOrResume(tab);
      break;
    case MENU.stop:
      work = stopReading(tab);
      break;
    case MENU.queue:
      work = addToQueue(tab);
      break;
    default:
      return;
  }
  work.catch((e) => console.warn('[Read Aloud] Menu action failed:', e));
});

chrome.commands.onCommand.addListener((command) => {
  handleCommand(command).catch((e) => console.warn('[Read Aloud] Shortcut failed:', e));
});

async function handleCommand(command) {
  const tab = await tabs.getActiveTab();
  if (!tab || typeof tab.id !== 'number') return;

  if (command === 'read-selection') {
    const picked = await tabs.captureSelection(tab.id);
    await readInTab(tab, picked.frameId, false, picked.capture);
    return;
  }
  if (command === 'toggle-pause') {
    await pauseOrResume(tab);
    return;
  }
  if (command === 'stop-reading') {
    await stopReading(tab);
    return;
  }
  if (command === 'speed-up' || command === 'speed-down') {
    await changeSpeed(tab, command === 'speed-up' ? 1 : -1);
  }
}

/**
 * Moves the reading speed one step up or down, like a video player. The new
 * speed is saved, applied to the reading in progress, and shown on the page.
 */
async function changeSpeed(tab, direction) {
  const stored = (await tabs.loadStoredSettings()) || {};
  const rate = core.nextSpeed(stored.rate, direction);
  await tabs.saveStoredSettings({ rate: rate });

  const frameId = await tabs.readingFrameFor(tab.id);
  const response = await tabs.sendToTab(tab.id, { action: 'setRate', rate: rate }, frameId);
  if (!response) return; // no reader in this page yet: the saved speed is used next time
  await say(tab, rate + '×');
}

// Online voices -----------------------------------------------------------------
// Only this worker talks to a voice server. Page scripts ask it for audio, and
// the request is refused unless the user turned online voices on, gave consent
// and allowed that server's address in the settings page. Nothing is sent
// otherwise. The text of one part of the page goes to the server; the audio
// comes back as a data address and is played on this computer.

const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action !== 'synthesize') return false;
  // Only this extension's own pages and scripts may ask for audio.
  if (!sender || sender.id !== chrome.runtime.id) return false;
  synthesize(message)
    .then(sendResponse)
    .catch((error) =>
      sendResponse({ ok: false, error: String(error?.message ? error.message : error) })
    );
  return true; // the answer comes after the network request
});

async function loadOnlineVoice() {
  const stored = await chrome.storage.local.get('onlineVoice');
  return stored.onlineVoice || null;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Sends one part of the text to the configured voice server and returns its audio. */
async function synthesize(message) {
  const config = await loadOnlineVoice();
  const problem = core.remoteConfigProblem(config);
  if (problem) return { ok: false, error: problem };

  const origin = new URL(config.endpoint).origin;
  const allowed = await chrome.permissions.contains({ origins: [origin + '/*'] });
  if (!allowed) {
    return {
      ok: false,
      error: 'Permission for the voice server was removed. Allow it again in the settings page.'
    };
  }

  const headers = { 'Content-Type': 'application/json', Accept: 'audio/*' };
  if (config.apiKey) headers.Authorization = 'Bearer ' + config.apiKey;

  const response = await fetch(config.endpoint, {
    method: 'POST',
    headers: headers,
    body: JSON.stringify(core.buildSynthRequest(message.text, config.voice, message.rate)),
    credentials: 'omit',
    redirect: 'error'
  });
  if (!response.ok) {
    return { ok: false, error: 'The voice server answered with status ' + response.status + '.' };
  }

  const type = response.headers.get('content-type') || '';
  if (!/^audio\//i.test(type)) {
    return { ok: false, error: 'The voice server did not send audio.' };
  }

  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_AUDIO_BYTES) {
    return { ok: false, error: 'The voice server sent audio that cannot be played.' };
  }
  return { ok: true, dataUrl: 'data:' + type.split(';')[0] + ';base64,' + bytesToBase64(buffer) };
}
