// Chrome-facing helpers shared by the popup, the options page and the background
// worker: finding the selection in a tab's frames, talking to a frame's content
// script, injecting it when it is missing, and saving settings.
//
// The pure decisions live in lib/core.js (ReadAloudCore). This file only does
// the browser calls, so it can be loaded as a script (popup) or with
// importScripts (background worker). It exposes ReadAloudTabs on the global.

((root) => {
  const core = root.ReadAloudCore;

  const READING_FRAME_KEY = 'readingFrame';
  const PREFERENCE_KEYS = [
    'rate',
    'pitch',
    'voice',
    'voiceName',
    'voiceIndex',
    'voicesByLanguage',
    'readerMode',
    'highlight',
    'miniPlayer',
    'voiceProvider'
  ];
  // Injected into a frame in this order, exactly like the manifest lists them.
  const INJECTED_FILES = ['lib/core.js', 'lib/i18n.js', 'content.js'];
  const INJECTION_SETTLE_MS = 200;

  /** Preferences live in sync storage (falls back to local); per-site settings stay local. */
  function preferenceArea() {
    return root.chrome?.storage?.sync || root.chrome.storage.local;
  }

  /** Every saved setting, in the shape core.resolveSettings expects. */
  async function loadStoredSettings() {
    try {
      const prefs = (await preferenceArea().get(PREFERENCE_KEYS)) || {};
      const local = (await root.chrome.storage.local.get(['siteSettings'])) || {};
      // Settings saved by older versions stored the voice name under voiceName.
      return Object.assign({}, prefs, {
        voice: prefs.voice || prefs.voiceName || '',
        siteSettings: local.siteSettings || {}
      });
    } catch (e) {
      console.warn('[Read Aloud] Could not read the saved settings:', e);
      return {};
    }
  }

  /** Saves preference keys (sync) or per-site settings (local). */
  async function saveStoredSettings(values) {
    try {
      const prefs = {};
      for (const key of PREFERENCE_KEYS) {
        if (values[key] !== undefined) prefs[key] = values[key];
      }
      if (Object.keys(prefs).length > 0) await preferenceArea().set(prefs);
      if (values.siteSettings !== undefined) {
        await root.chrome.storage.local.set({ siteSettings: values.siteSettings });
      }
    } catch (e) {
      // Quota, sync-disabled or extension reload: never break the controls for this.
      console.warn('[Read Aloud] Could not save the settings:', e);
    }
  }

  async function getActiveTab() {
    try {
      const tabs = await root.chrome.tabs.query({ active: true, currentWindow: true });
      return tabs?.[0] ? tabs[0] : null;
    } catch (e) {
      console.warn('[Read Aloud] Could not query the active tab:', e);
      return null;
    }
  }

  /**
   * Sends a message to the content script of one frame of the tab (frame 0 is
   * the page itself). Returns null when no content script answers there.
   */
  async function sendToTab(tabId, message, frameId = 0) {
    try {
      return (await root.chrome.tabs.sendMessage(tabId, message, { frameId: frameId })) || null;
    } catch (_e) {
      return null; // No receiver: the content script is not injected yet
    }
  }

  /** The frame that is reading, remembered for the browser session. */
  async function rememberReadingFrame(tabId, frameId) {
    try {
      await root.chrome.storage?.session?.set({
        [READING_FRAME_KEY]: { tabId: tabId, frameId: frameId }
      });
    } catch (e) {
      console.warn('[Read Aloud] Could not remember the reading frame:', e);
    }
  }

  async function readingFrameFor(tabId) {
    try {
      const stored = await root.chrome.storage?.session?.get(READING_FRAME_KEY);
      const entry = stored ? stored[READING_FRAME_KEY] : null;
      return entry && entry.tabId === tabId ? entry.frameId : 0;
    } catch (_e) {
      return 0;
    }
  }

  /**
   * Finds the selection in every frame of the tab. The top page wins when it has
   * one; otherwise the first frame that has text is used, so a selection made
   * inside an embedded frame is read rather than the page around it.
   * Returns { frameId, capture }, where capture is null when nothing is selected.
   */
  async function captureSelection(tabId) {
    const nothing = { frameId: 0, capture: null };
    try {
      const results = await root.chrome.scripting.executeScript({
        target: { tabId: tabId, allFrames: true },
        // Must stay in step with rangeFromCapture() in content.js: both walk the
        // text nodes of document.body in the same order.
        func: () => {
          const selection = window.getSelection();
          if (!selection || selection.rangeCount === 0) return null;
          const range = selection.getRangeAt(0);
          const capture = { text: selection.toString() };

          // Where the selection starts and ends, as indexes into the page's text
          // nodes. Exact even when the same words appear several times.
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          let index = -1;
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            index++;
            if (!range.intersectsNode(node)) continue;
            if (capture.startIndex === undefined) {
              capture.startIndex = index;
              capture.startOffset = node === range.startContainer ? range.startOffset : 0;
            }
            capture.endIndex = index;
            capture.endOffset =
              node === range.endContainer ? range.endOffset : node.textContent.length;
          }
          return capture;
        }
      });

      const found = (results || [])
        .map((item) => ({ frameId: item.frameId || 0, capture: item.result || null }))
        .filter((item) => core.isReadableText(item.capture?.text));

      return found.find((item) => item.frameId === 0) || found[0] || nothing;
    } catch (e) {
      console.warn('[Read Aloud] Could not capture the selection:', e);
      return nothing;
    }
  }

  /**
   * Injects the reader into one frame. Returns { ok: true } or { ok: false, error }.
   */
  async function injectContentScripts(tabId, frameId = 0) {
    try {
      // lib/core.js must be injected before content.js, exactly like in the manifest.
      await root.chrome.scripting.executeScript({
        target: { tabId: tabId, frameIds: [frameId] },
        files: INJECTED_FILES
      });
      await root.chrome.scripting.insertCSS({
        target: { tabId: tabId, frameIds: [frameId] },
        files: ['content.css']
      });
      await new Promise((resolve) => setTimeout(resolve, INJECTION_SETTLE_MS));
      return { ok: true };
    } catch (e) {
      console.warn('[Read Aloud] Could not inject the content script:', e);
      return { ok: false, error: e?.message ? e.message : String(e) };
    }
  }

  /**
   * Starts reading in one frame. Injects the reader and retries when the frame
   * has no content script yet. Returns the content script's response, or null.
   */
  async function readInFrame(tabId, frameId, message) {
    let response = await sendToTab(tabId, message, frameId);
    if (!response) {
      const injected = await injectContentScripts(tabId, frameId);
      if (!injected.ok) return { success: false, error: 'injection', detail: injected.error };
      response = await sendToTab(tabId, message, frameId);
    }
    if (response?.success) await rememberReadingFrame(tabId, frameId);
    return response;
  }

  const QUEUE_KEY = 'readingQueue';

  /** The reading queue (pages to read one after another), kept on this computer. */
  async function loadQueue() {
    try {
      const stored = (await root.chrome.storage.local.get(QUEUE_KEY)) || {};
      return core.queueSanitize(stored[QUEUE_KEY]);
    } catch (e) {
      console.warn('[Read Aloud] Could not read the queue:', e);
      return [];
    }
  }

  async function saveQueue(items) {
    try {
      await root.chrome.storage.local.set({ [QUEUE_KEY]: core.queueSanitize(items) });
    } catch (e) {
      console.warn('[Read Aloud] Could not save the queue:', e);
    }
  }

  /** Starts a download of a Blob with a file name, from an extension page. */
  function downloadBlob(fileName, blob) {
    const url = URL.createObjectURL(blob);
    const link = root.document.createElement('a');
    link.href = url;
    link.download = fileName;
    root.document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** Opens one of the extension's own reader pages in a new tab. */
  function openReaderPage(query) {
    return root.chrome.tabs.create({ url: root.chrome.runtime.getURL('reader.html' + query) });
  }

  root.ReadAloudTabs = {
    loadQueue: loadQueue,
    saveQueue: saveQueue,
    downloadBlob: downloadBlob,
    openReaderPage: openReaderPage,
    PREFERENCE_KEYS: PREFERENCE_KEYS,
    loadStoredSettings: loadStoredSettings,
    saveStoredSettings: saveStoredSettings,
    getActiveTab: getActiveTab,
    sendToTab: sendToTab,
    rememberReadingFrame: rememberReadingFrame,
    readingFrameFor: readingFrameFor,
    captureSelection: captureSelection,
    injectContentScripts: injectContentScripts,
    readInFrame: readInFrame
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
