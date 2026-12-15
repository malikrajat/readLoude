/* Read Aloud with Highlight - popup controller.
   The popup only talks to the content script in the active tab; it never reads
   or sends page content anywhere. Pure logic is in lib/core.js, Chrome calls in
   lib/tab-reader.js, and wording comes from lib/i18n.js. */

const core = window.ReadAloudCore;
const tabsApi = window.ReadAloudTabs;
const i18n = window.ReadAloudI18n;

// chrome.storage has a write quota (about 120 writes per minute), so slider
// movements are batched before anything is written.
const SAVE_DEBOUNCE_MS = 400;
const STATUS_POLL_MS = 1000;
const DEFAULTS = { rate: 0.85, pitch: 1 };

function t(key, fallback, subs) {
  return i18n ? i18n.t(key, fallback, subs) : fallback;
}

const els = {
  readBtn: document.getElementById('readBtn'),
  pauseBtn: document.getElementById('pauseBtn'),
  stopBtn: document.getElementById('stopBtn'),
  skipPrevParagraph: document.getElementById('skipPrevParagraph'),
  skipPrevSentence: document.getElementById('skipPrevSentence'),
  skipNextSentence: document.getElementById('skipNextSentence'),
  skipNextParagraph: document.getElementById('skipNextParagraph'),
  continueBtn: document.getElementById('continueBtn'),
  previewBtn: document.getElementById('previewBtn'),
  voice: document.getElementById('voice'),
  rate: document.getElementById('rate'),
  rateValue: document.getElementById('rateValue'),
  pitch: document.getElementById('pitch'),
  pitchValue: document.getElementById('pitchValue'),
  status: document.getElementById('status'),
  hint: document.getElementById('hint'),
  voiceWarning: document.getElementById('voiceWarning'),
  presetSlow: document.getElementById('presetSlow'),
  presetNormal: document.getElementById('presetNormal'),
  presetFast: document.getElementById('presetFast'),
  readerMode: document.getElementById('readerMode'),
  miniPlayer: document.getElementById('miniPlayer'),
  highlight: document.getElementById('highlight'),
  sleep: document.getElementById('sleep'),
  progress: document.getElementById('progress'),
  progressFill: document.getElementById('progressFill'),
  timeLeft: document.getElementById('timeLeft'),
  siteNote: document.getElementById('siteNote'),
  saveSiteBtn: document.getElementById('saveSiteBtn'),
  resetSiteBtn: document.getElementById('resetSiteBtn'),
  optionsLink: document.getElementById('optionsLink'),
  queueAddBtn: document.getElementById('queueAddBtn'),
  queueOpenBtn: document.getElementById('queueOpenBtn'),
  queueCount: document.getElementById('queueCount'),
  pdfBtn: document.getElementById('pdfBtn'),
  exportFormat: document.getElementById('exportFormat'),
  exportTextBtn: document.getElementById('exportTextBtn')
};

// One-click speeds, like a video player. Each id is a button in popup.html.
const SPEED_CHIPS = [
  { id: 'speed075', rate: 0.75 },
  { id: 'speed100', rate: 1 },
  { id: 'speed125', rate: 1.25 },
  { id: 'speed150', rate: 1.5 },
  { id: 'speed175', rate: 1.75 },
  { id: 'speed200', rate: 2 }
].map((chip) => ({ rate: chip.rate, button: document.getElementById(chip.id) }));

const state = {
  isReading: false,
  isPaused: false,
  voicesByLanguage: {},
  voiceProvider: 'browser',
  siteSettings: {},
  siteHost: '',
  tabUrl: '',
  offer: null,
  pollTimer: null
};

let voices = [];
let saveTimer = null;

// Settings -------------------------------------------------------------------

/** Every preference the popup controls, in the shape the storage helpers expect. */
function collectPreferences() {
  const voice = selectedVoiceName();
  return {
    rate: els.rate.value,
    pitch: els.pitch.value,
    voice: voice,
    voiceName: voice,
    voiceIndex: els.voice.value,
    voicesByLanguage: state.voicesByLanguage,
    voiceProvider: state.voiceProvider,
    readerMode: Boolean(els.readerMode.checked),
    highlight: els.highlight.value,
    miniPlayer: Boolean(els.miniPlayer.checked)
  };
}

async function writeStoredSettings() {
  await tabsApi.saveStoredSettings(collectPreferences());
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeStoredSettings();
  }, SAVE_DEBOUNCE_MS);
}

function flushSave() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  writeStoredSettings();
}

/** The voice and sliders as the content script expects them for one reading. */
function currentSettings() {
  return {
    voice: selectedVoiceName() || null,
    rate: parseFloat(els.rate.value) || DEFAULTS.rate,
    pitch: parseFloat(els.pitch.value) || DEFAULTS.pitch
  };
}

/** The settings for reading this tab's page: controls, then any site override. */
function settingsForUrl(url) {
  const controls = Object.assign({}, collectPreferences(), currentSettings());
  return core.resolveSettings(Object.assign(controls, { siteSettings: state.siteSettings }), url);
}

// Voices ---------------------------------------------------------------------

function getVoices() {
  try {
    return speechSynthesis.getVoices() || [];
  } catch (_e) {
    return [];
  }
}

function selectedVoice() {
  const index = Number(els.voice.value);
  return voices[index] || null;
}

function selectedVoiceName() {
  const voice = selectedVoice();
  return voice ? voice.name : '';
}

function renderVoices() {
  voices = getVoices();

  els.voice.innerHTML = '';

  if (voices.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = t('voice_default', 'Browser default voice');
    els.voice.appendChild(option);
    els.voice.disabled = true;
    els.previewBtn.disabled = true;
    return;
  }

  els.voice.disabled = false;
  els.previewBtn.disabled = false;
  voices.forEach((voice, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent =
      voice.name + ' (' + voice.lang + ')' + (voice.localService ? '' : ' - online');
    els.voice.appendChild(option);
  });
}

function updateVoiceWarning() {
  const voice = selectedVoice();
  const show = Boolean(voice && voice.localService !== true);

  els.voiceWarning.classList.toggle('hidden', !show);
  els.voiceWarning.textContent = show
    ? t(
        'voice_online_warning',
        'This is an online voice: word highlighting will not work and long text may stop early. A voice without "(online)" is recommended.'
      )
    : '';
}

/**
 * Remembers the chosen voice for its language, so pages in that language use it
 * next time (see preferredVoiceName in content.js).
 */
function rememberVoiceForLanguage() {
  const voice = selectedVoice();
  const language = voice ? core.primaryLanguage(voice.lang) : '';
  if (language) state.voicesByLanguage[language] = voice.name;
}

function previewVoice() {
  try {
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(
      t('preview_text', 'This is how this voice sounds.')
    );
    const voice = selectedVoice();
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    }
    utterance.rate = parseFloat(els.rate.value) || DEFAULTS.rate;
    utterance.pitch = parseFloat(els.pitch.value) || DEFAULTS.pitch;
    speechSynthesis.speak(utterance);
  } catch (e) {
    console.warn('[Read Aloud] Could not preview the voice:', e);
    showHint(t('preview_failed', 'This voice could not be played here.'));
  }
}

// UI helpers -----------------------------------------------------------------

function showHint(message) {
  if (!message) {
    els.hint.classList.add('hidden');
    els.hint.textContent = '';
    return;
  }
  els.hint.textContent = message;
  els.hint.classList.remove('hidden');
}

function updateStatus(kind) {
  const labels = {
    reading: t('status_reading', 'Reading...'),
    paused: t('status_paused', 'Paused'),
    stopped: t('status_stopped', 'Stopped')
  };
  els.status.className = 'status ' + (kind || '');
  els.status.textContent = kind ? labels[kind] || '' : '';
}

function applyButtonState() {
  els.pauseBtn.textContent = state.isPaused ? t('resume', 'Resume') : t('pause', 'Pause');
  els.pauseBtn.disabled = !state.isReading;
  els.stopBtn.disabled = !state.isReading;
  for (const button of [
    els.skipPrevParagraph,
    els.skipPrevSentence,
    els.skipNextSentence,
    els.skipNextParagraph
  ]) {
    button.disabled = !state.isReading;
  }
  // The chip always says what the reader is doing: Ready, Reading... or Paused.
  const kind = state.isReading ? (state.isPaused ? 'paused' : 'reading') : 'ready';
  const labels = {
    ready: t('status_ready', 'Ready'),
    reading: t('status_reading', 'Reading...'),
    paused: t('status_paused', 'Paused')
  };
  els.status.className = 'status ' + kind;
  els.status.textContent = labels[kind];
  if (!state.isReading) hideProgress();
}

function setReading(reading, paused) {
  state.isReading = Boolean(reading);
  state.isPaused = Boolean(paused);
  applyButtonState();
  if (state.isReading) {
    els.continueBtn.classList.add('hidden');
  }
}

function showStoppedBriefly() {
  setReading(false, false);
  updateStatus('stopped');
  stopPolling();
  setTimeout(() => {
    if (!state.isReading) applyButtonState();
  }, 2000);
}

/** Shows the reading progress and the time left, from the content script's answer. */
function showProgress(status) {
  const progress = Math.max(0, Math.min(1, Number(status.progress) || 0));
  const remaining = Math.max(0, Number(status.remainingSeconds) || 0);
  els.progress.classList.remove('hidden');
  els.timeLeft.classList.remove('hidden');
  try {
    els.progressFill.style.width = (progress * 100).toFixed(1) + '%';
  } catch (_e) {
    /* the fill is cosmetic */
  }
  els.timeLeft.textContent = t('time_left', 'About {minutes} min left', {
    minutes: Math.max(1, Math.round(remaining / 60))
  });
}

function hideProgress() {
  els.progress.classList.add('hidden');
  els.timeLeft.classList.add('hidden');
}

function stopPolling() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

/** While reading, asks the page for progress once a second. */
function startPolling() {
  stopPolling();
  state.pollTimer = setTimeout(async () => {
    state.pollTimer = null;
    await refreshStatus({ keepHint: true });
    if (state.isReading) startPolling();
  }, STATUS_POLL_MS);
}

function showResumeOffer(offer) {
  state.offer = offer && typeof offer.offset === 'number' ? offer : null;
  if (state.offer && !state.isReading) {
    els.continueBtn.textContent = t('continue_from', 'Continue from {percent}%', {
      percent: state.offer.percent
    });
    els.continueBtn.classList.remove('hidden');
  } else {
    els.continueBtn.classList.add('hidden');
  }
}

// Tabs and messaging ---------------------------------------------------------

async function activeTab() {
  const tab = await tabsApi.getActiveTab();
  if (tab) {
    state.tabUrl = tab.url || '';
    state.siteHost = core.hostOf(state.tabUrl);
  }
  return tab;
}

function sleepMinutes() {
  return Number(els.sleep.value) || 0;
}

// Actions --------------------------------------------------------------------

async function startReading(options) {
  const tab = await activeTab();
  if (!tab || typeof tab.id !== 'number') {
    showHint(t('no_active_tab', 'No active tab found.'));
    return;
  }

  const blocked = core.blockedPageReason(tab.url);
  if (blocked) {
    showHint(blocked);
    return;
  }

  showHint('');
  const picked = await tabsApi.captureSelection(tab.id);
  const message = {
    action: 'read',
    settings: settingsForUrl(tab.url),
    selectionData: picked.capture,
    sleepMinutes: sleepMinutes()
  };
  if (options && Number.isInteger(options.resumeFrom)) {
    message.resumeFrom = options.resumeFrom;
  }

  const response = await tabsApi.readInFrame(tab.id, picked.frameId, message);

  if (response?.success) {
    setReading(true, false);
    startPolling();
    return;
  }

  if (response && response.error === 'injection') {
    showHint(
      'This page could not be opened for reading (' +
        (response.detail || 'unknown error') +
        '). ' +
        'For local files, enable "Allow access to file URLs" on the extension card in chrome://extensions.'
    );
    return;
  }

  showHint(core.messageForErrorCode(response ? response.error : undefined));
}

async function togglePause() {
  const tab = await tabsApi.getActiveTab();
  if (!tab || typeof tab.id !== 'number') return;

  const action = state.isPaused ? 'resume' : 'pause';
  const frameId = await tabsApi.readingFrameFor(tab.id);
  const response = await tabsApi.sendToTab(tab.id, { action: action }, frameId);

  if (response?.success) {
    setReading(true, action === 'pause');
  } else if (response === null) {
    setReading(false, false);
    stopPolling();
    showHint('The page changed. Select the text again and press Read.');
  }
}

async function stopReading() {
  const tab = await tabsApi.getActiveTab();
  if (tab && typeof tab.id === 'number') {
    const frameId = await tabsApi.readingFrameFor(tab.id);
    await tabsApi.sendToTab(tab.id, { action: 'stop' }, frameId);
  }
  showStoppedBriefly();
  showHint('');
}

/** Adds this tab's page to the reading queue. */
async function addCurrentPageToQueue() {
  const tab = await activeTab();
  if (!tab?.url) {
    showHint(t('no_active_tab', 'No active tab found.'));
    return;
  }
  const queue = await tabsApi.loadQueue();
  if (queue.some((entry) => entry.url === tab.url)) {
    showHint(t('queue_exists', 'This page is already in the queue.'));
  } else {
    await tabsApi.saveQueue(core.queueAdd(queue, { url: tab.url, title: tab.title || tab.url }));
    showHint(t('queue_added', 'Added to the queue.'));
  }
  await refreshQueueCount();
}

async function refreshQueueCount() {
  const queue = await tabsApi.loadQueue();
  els.queueCount.textContent = queue.length
    ? t('queue_count', '{count} in queue', { count: queue.length })
    : '';
}

/** Saves the selection, or the article, of this tab as a transcript file. */
async function exportTranscript() {
  const tab = await activeTab();
  if (!tab || typeof tab.id !== 'number') return;
  const blocked = core.blockedPageReason(tab.url);
  if (blocked) {
    showHint(blocked);
    return;
  }

  const picked = await tabsApi.captureSelection(tab.id);
  const response = await tabsApi.sendToTab(
    tab.id,
    { action: 'getText', selectionData: picked.capture },
    picked.frameId
  );
  if (!response || !core.isReadableText(response.text)) {
    showHint(t('popup_no_text', 'Select some text, or open an article, first.'));
    return;
  }

  const markdown = els.exportFormat.value === 'markdown';
  const body = core.formatTranscript(core.transcriptLines(response.text, currentSettings().rate), {
    format: markdown ? 'markdown' : 'text',
    title: response.title,
    url: response.url
  });
  const base = (response.title || 'read-aloud')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  tabsApi.downloadBlob(
    (base || 'read-aloud') + (markdown ? '.md' : '.txt'),
    new Blob([body], { type: (markdown ? 'text/markdown' : 'text/plain') + ';charset=utf-8' })
  );
  showHint(t('popup_transcript_saved', 'Transcript saved.'));
}

/** Moves to the previous or next sentence or paragraph while reading. */
async function skip(unit, direction) {
  const tab = await tabsApi.getActiveTab();
  if (!tab || typeof tab.id !== 'number') return;
  const frameId = await tabsApi.readingFrameFor(tab.id);
  const response = await tabsApi.sendToTab(
    tab.id,
    { action: 'skip', unit: unit, direction: direction },
    frameId
  );
  if (response?.success) {
    setReading(true, state.isPaused);
    await refreshStatus({ keepHint: true });
  }
}

async function continueFromOffer() {
  if (!state.offer) return;
  await startReading({ resumeFrom: state.offer.offset });
}

/** Reads the page state: whether something is reading, and any position to continue from. */
async function refreshStatus(options) {
  const tab = await activeTab();
  if (!tab || typeof tab.id !== 'number') {
    showHint(t('no_active_tab', 'No active tab found.'));
    return;
  }

  const blocked = core.blockedPageReason(tab.url);
  if (blocked) {
    els.readBtn.disabled = true;
    showHint(blocked);
    return;
  }

  els.readBtn.disabled = false;
  els.pdfBtn.classList.toggle('hidden', !core.isPdfUrl(tab.url));
  updateSiteNote();
  await refreshQueueCount();
  const frameId = await tabsApi.readingFrameFor(tab.id);
  const response = await tabsApi.sendToTab(tab.id, { action: 'getStatus' }, frameId);
  if (response?.isReading) {
    setReading(true, Boolean(response.isPaused));
    showProgress(response);
    return;
  }

  setReading(false, false);
  if (!options?.keepHint) showHint('');
  if (!state.isReading) {
    const offer = await tabsApi.sendToTab(tab.id, { action: 'resumeOffer' }, 0);
    showResumeOffer(offer);
  }
}

// Per-site settings ----------------------------------------------------------

function updateSiteNote() {
  const saved = Boolean(state.siteHost && state.siteSettings[state.siteHost]);
  els.siteNote.classList.toggle('hidden', !saved);
  els.resetSiteBtn.disabled = !saved;
}

async function saveForSite() {
  if (!state.siteHost) {
    showHint(t('no_active_tab', 'No active tab found.'));
    return;
  }
  const overrides = core.pickOverrides(collectPreferences());
  state.siteSettings[state.siteHost] = overrides;
  await tabsApi.saveStoredSettings({ siteSettings: state.siteSettings });
  updateSiteNote();
  showHint(t('options_saved', 'Saved.'));
}

async function resetForSite() {
  if (!state.siteHost) return;
  delete state.siteSettings[state.siteHost];
  await tabsApi.saveStoredSettings({ siteSettings: state.siteSettings });
  updateSiteNote();
  showHint('');
}

// Settings applied to the controls -------------------------------------------

function applyRate(value) {
  els.rate.value = String(value);
  els.rateValue.textContent = String(value);
  markSpeed();
}

/** Highlights the speed button that matches the current speed, if one does. */
function markSpeed() {
  const current = parseFloat(els.rate.value);
  for (const chip of SPEED_CHIPS) {
    if (!chip.button) continue;
    const selected = Math.abs(chip.rate - current) < 0.005;
    chip.button.setAttribute('aria-pressed', selected ? 'true' : 'false');
  }
}

/** Speed changes during a reading take effect at once; otherwise they wait for the next read. */
async function speedWhileReading(rate) {
  if (!state.isReading) return;
  const tab = await tabsApi.getActiveTab();
  if (!tab || typeof tab.id !== 'number') return;
  const frameId = await tabsApi.readingFrameFor(tab.id);
  await tabsApi.sendToTab(tab.id, { action: 'setRate', rate: rate }, frameId);
}

function chooseSpeed(rate) {
  applyRate(rate);
  scheduleSave();
  runQuietly(speedWhileReading(rate));
}

function applyPitch(value) {
  els.pitch.value = String(value);
  els.pitchValue.textContent = String(value);
}

async function restoreSettings() {
  const stored = (await tabsApi.loadStoredSettings()) || {};
  const settings = core.sanitizeSettings(stored);

  state.voicesByLanguage = settings.voicesByLanguage;
  state.voiceProvider = settings.voiceProvider;
  state.siteSettings = stored.siteSettings || {};

  // Voices are matched by name: their order can change between sessions.
  let voiceIndex = -1;
  if (settings.voice) {
    voiceIndex = core.findVoiceIndexByName(voices, settings.voice);
  } else if (stored.voiceIndex !== undefined && stored.voiceIndex !== '') {
    const legacyIndex = Number(stored.voiceIndex);
    if (Number.isInteger(legacyIndex) && legacyIndex >= 0 && legacyIndex < voices.length) {
      voiceIndex = legacyIndex; // Settings saved by an older version
    }
  }
  if (voiceIndex === -1) voiceIndex = core.findDefaultVoiceIndex(voices);
  if (voices.length) els.voice.value = String(voiceIndex);

  applyRate(settings.rate);
  applyPitch(settings.pitch);
  els.readerMode.checked = settings.readerMode;
  els.miniPlayer.checked = settings.miniPlayer;
  els.highlight.value = settings.highlight;

  updateVoiceWarning();
}

function applyPreset(preset) {
  applyRate(preset.rate);
  applyPitch(preset.pitch);
  scheduleSave();
  runQuietly(speedWhileReading(preset.rate));
}

// Wiring ---------------------------------------------------------------------

function runQuietly(promise) {
  promise.catch((error) => {
    console.error('[Read Aloud]', error);
    showHint('Unexpected error: ' + error.message);
  });
}

function bindEvents() {
  els.readBtn.addEventListener('click', () => {
    runQuietly(state.isPaused ? togglePause() : startReading());
  });

  els.pauseBtn.addEventListener('click', () => {
    runQuietly(togglePause());
  });

  els.stopBtn.addEventListener('click', () => {
    stopReading().catch((error) => {
      console.error('[Read Aloud]', error);
    });
  });

  els.skipPrevSentence.addEventListener('click', () => runQuietly(skip('sentence', -1)));
  els.skipNextSentence.addEventListener('click', () => runQuietly(skip('sentence', 1)));
  els.skipPrevParagraph.addEventListener('click', () => runQuietly(skip('paragraph', -1)));
  els.skipNextParagraph.addEventListener('click', () => runQuietly(skip('paragraph', 1)));
  els.continueBtn.addEventListener('click', () => runQuietly(continueFromOffer()));
  els.previewBtn.addEventListener('click', previewVoice);

  els.rate.addEventListener('input', () => {
    els.rateValue.textContent = els.rate.value;
    markSpeed();
    scheduleSave();
  });

  // The slider applies its speed when released, so dragging does not restart the voice.
  els.rate.addEventListener('change', () => {
    runQuietly(speedWhileReading(parseFloat(els.rate.value) || DEFAULTS.rate));
  });

  for (const chip of SPEED_CHIPS) {
    if (chip.button) chip.button.addEventListener('click', () => chooseSpeed(chip.rate));
  }

  els.pitch.addEventListener('input', () => {
    els.pitchValue.textContent = els.pitch.value;
    scheduleSave();
  });

  els.voice.addEventListener('change', () => {
    updateVoiceWarning();
    rememberVoiceForLanguage();
    scheduleSave();
  });

  for (const control of [els.readerMode, els.miniPlayer, els.highlight]) {
    control.addEventListener('change', scheduleSave);
  }

  els.sleep.addEventListener('change', () => {
    if (!state.isReading) return;
    // Changing the timer during a reading applies to that reading.
    runQuietly(
      (async () => {
        const tab = await tabsApi.getActiveTab();
        if (!tab) return;
        const frameId = await tabsApi.readingFrameFor(tab.id);
        await tabsApi.sendToTab(tab.id, { action: 'sleep', minutes: sleepMinutes() }, frameId);
      })()
    );
  });

  els.saveSiteBtn.addEventListener('click', () => runQuietly(saveForSite()));
  els.resetSiteBtn.addEventListener('click', () => runQuietly(resetForSite()));

  els.presetSlow.addEventListener('click', () => applyPreset(core.PRESETS.slow));
  els.presetNormal.addEventListener('click', () => applyPreset(core.PRESETS.normal));
  els.presetFast.addEventListener('click', () => applyPreset(core.PRESETS.fast));

  els.queueAddBtn.addEventListener('click', () => runQuietly(addCurrentPageToQueue()));
  els.queueOpenBtn.addEventListener('click', () => runQuietly(tabsApi.openReaderPage('?queue=1')));
  els.pdfBtn.addEventListener('click', () => {
    if (!state.tabUrl) return;
    runQuietly(tabsApi.openReaderPage('?src=' + encodeURIComponent(state.tabUrl)));
  });
  els.exportTextBtn.addEventListener('click', () => runQuietly(exportTranscript()));

  els.optionsLink.addEventListener('click', (event) => {
    event.preventDefault();
    try {
      chrome.runtime.openOptionsPage();
    } catch (e) {
      console.warn('[Read Aloud] Could not open the options page:', e);
    }
  });

  // Saving must not be lost when the popup closes right after a change.
  window.addEventListener('pagehide', flushSave);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushSave();
  });

  // The content script tells us when playback ends on its own.
  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.action === 'readingComplete') {
      showStoppedBriefly();
    }
    return false;
  });
}

async function init() {
  if (i18n) i18n.applyTranslations(document);
  bindEvents();

  renderVoices();
  await restoreSettings();

  // Voices load asynchronously in Chrome, so refresh once they are ready.
  try {
    speechSynthesis.addEventListener('voiceschanged', async () => {
      const previous = selectedVoiceName();
      renderVoices();
      const stillThere = voices.findIndex((voice) => voice.name === previous);
      if (stillThere !== -1) {
        els.voice.value = String(stillThere);
      } else {
        await restoreSettings();
      }
      updateVoiceWarning();
    });
  } catch (e) {
    console.warn('[Read Aloud] Could not listen for voice changes:', e);
  }

  await refreshStatus();
}

init().catch((error) => {
  console.error('[Read Aloud] Popup failed to initialise:', error);
  showHint('The extension could not start: ' + error.message);
});
