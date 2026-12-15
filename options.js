/* Read Aloud with Highlight - options page.
   Everything here is stored on this computer (sync for defaults, local for
   per-site settings). Export and import only move settings, never page text. */

const core = window.ReadAloudCore;
const tabsApi = window.ReadAloudTabs;
const i18n = window.ReadAloudI18n;

const SAVE_CONFIRM_MS = 2500;

const els = {
  voice: document.getElementById('voice'),
  rate: document.getElementById('rate'),
  rateValue: document.getElementById('rateValue'),
  pitch: document.getElementById('pitch'),
  pitchValue: document.getElementById('pitchValue'),
  readerMode: document.getElementById('readerMode'),
  miniPlayer: document.getElementById('miniPlayer'),
  highlight: document.getElementById('highlight'),
  languageList: document.getElementById('languageList'),
  languageCode: document.getElementById('languageCode'),
  languageVoice: document.getElementById('languageVoice'),
  addLanguage: document.getElementById('addLanguage'),
  siteList: document.getElementById('siteList'),
  noSites: document.getElementById('noSites'),
  clearSites: document.getElementById('clearSites'),
  exportBtn: document.getElementById('exportBtn'),
  importBtn: document.getElementById('importBtn'),
  importFile: document.getElementById('importFile'),
  status: document.getElementById('status'),
  voiceProvider: document.getElementById('voiceProvider'),
  onlineEndpoint: document.getElementById('onlineEndpoint'),
  onlineVoiceName: document.getElementById('onlineVoiceName'),
  onlineKey: document.getElementById('onlineKey'),
  onlineConsent: document.getElementById('onlineConsent'),
  onlineSave: document.getElementById('onlineSave'),
  onlineOff: document.getElementById('onlineOff')
};

const state = {
  settings: core.sanitizeSettings({}),
  siteSettings: {},
  voices: [],
  online: null // { endpoint, voice, apiKey, consent } once the user has allowed a server
};

function t(key, fallback) {
  return i18n ? i18n.t(key, fallback) : fallback;
}

function showStatus(message, kind) {
  els.status.className = kind || '';
  els.status.textContent = message;
  if (els.status._timer) clearTimeout(els.status._timer);
  els.status._timer = setTimeout(() => {
    els.status.textContent = '';
    els.status.className = '';
  }, SAVE_CONFIRM_MS);
}

function showError(message) {
  showStatus(message, 'error');
}

async function persist(values) {
  try {
    await tabsApi.saveStoredSettings(values);
    showStatus(t('options_saved', 'Saved.'), 'ok');
    return true;
  } catch (e) {
    showError(String(e?.message ? e.message : e));
    return false;
  }
}

// Voices ---------------------------------------------------------------------

function loadVoices() {
  try {
    return speechSynthesis.getVoices() || [];
  } catch (_e) {
    return [];
  }
}

function fillVoiceSelect(select, includeDefault) {
  const current = select.value;
  select.innerHTML = '';
  if (includeDefault) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = t('voice_default', 'Browser default voice');
    select.appendChild(option);
  }
  state.voices.forEach((voice) => {
    const option = document.createElement('option');
    option.value = voice.name;
    option.textContent =
      voice.name + ' (' + voice.lang + ')' + (voice.localService ? '' : ' - online');
    select.appendChild(option);
  });
  if (current && Array.from(select.options).some((option) => option.value === current)) {
    select.value = current;
  }
}

// Rendering ------------------------------------------------------------------

function renderDefaults() {
  fillVoiceSelect(els.voice, true);
  fillVoiceSelect(els.languageVoice, false);
  els.voice.value = state.settings.voice || '';
  els.rate.value = String(state.settings.rate);
  els.rateValue.textContent = String(state.settings.rate);
  els.pitch.value = String(state.settings.pitch);
  els.pitchValue.textContent = String(state.settings.pitch);
  els.readerMode.checked = state.settings.readerMode;
  els.miniPlayer.checked = state.settings.miniPlayer;
  els.highlight.value = state.settings.highlight;
}

function listItem(text, detail, onRemove) {
  const item = document.createElement('li');
  const label = document.createElement('div');
  label.textContent = text;
  if (detail) {
    const small = document.createElement('div');
    small.className = 'detail';
    small.textContent = detail;
    label.appendChild(small);
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = t('options_remove', 'Remove');
  remove.addEventListener('click', onRemove);
  item.appendChild(label);
  item.appendChild(remove);
  return item;
}

function renderLanguages() {
  els.languageList.innerHTML = '';
  const entries = Object.entries(state.settings.voicesByLanguage);
  if (entries.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = t('options_none', 'None yet.');
    els.languageList.appendChild(empty);
    return;
  }
  for (const [language, voiceName] of entries) {
    els.languageList.appendChild(
      listItem(language + ' - ' + voiceName, '', () => removeLanguage(language))
    );
  }
}

function describeSite(overrides) {
  const parts = [];
  if (overrides.voice) parts.push(overrides.voice);
  if (overrides.rate !== undefined) parts.push('speed ' + overrides.rate);
  if (overrides.pitch !== undefined) parts.push('pitch ' + overrides.pitch);
  if (overrides.highlight !== undefined) parts.push('highlight ' + overrides.highlight);
  if (overrides.readerMode !== undefined) {
    parts.push('reader mode ' + (overrides.readerMode ? 'on' : 'off'));
  }
  if (overrides.miniPlayer !== undefined) {
    parts.push('mini player ' + (overrides.miniPlayer ? 'on' : 'off'));
  }
  return parts.join(', ') || '-';
}

function renderSites() {
  els.siteList.innerHTML = '';
  const hosts = Object.keys(state.siteSettings).sort();
  els.noSites.classList.toggle('hidden', hosts.length > 0);
  els.clearSites.disabled = hosts.length === 0;
  for (const host of hosts) {
    els.siteList.appendChild(
      listItem(host, describeSite(state.siteSettings[host]), () => removeSite(host))
    );
  }
}

// Actions --------------------------------------------------------------------

function defaultsFromControls() {
  const voice = els.voice.value || '';
  return {
    voice: voice,
    voiceName: voice,
    rate: parseFloat(els.rate.value) || core.DEFAULT_SETTINGS.rate,
    pitch: parseFloat(els.pitch.value) || core.DEFAULT_SETTINGS.pitch,
    readerMode: els.readerMode.checked,
    highlight: els.highlight.value,
    miniPlayer: els.miniPlayer.checked
  };
}

async function saveDefaults() {
  const values = defaultsFromControls();
  // The language map is edited in its own section, so it must survive this save.
  const languages = state.settings.voicesByLanguage;
  const provider = state.settings.voiceProvider;
  Object.assign(state.settings, core.sanitizeSettings(values));
  state.settings.voicesByLanguage = languages;
  state.settings.voiceProvider = provider;
  await persist(values);
}

async function addLanguage() {
  const language = core.primaryLanguage(els.languageCode.value);
  const voiceName = els.languageVoice.value;
  if (!language) {
    showError(t('options_language_code', 'Language code, for example fr'));
    return;
  }
  if (!voiceName) {
    showError(t('voice_label', 'Voice'));
    return;
  }
  state.settings.voicesByLanguage = Object.assign({}, state.settings.voicesByLanguage, {
    [language]: voiceName
  });
  els.languageCode.value = '';
  renderLanguages();
  await persist({ voicesByLanguage: state.settings.voicesByLanguage });
}

async function removeLanguage(language) {
  const next = Object.assign({}, state.settings.voicesByLanguage);
  delete next[language];
  state.settings.voicesByLanguage = next;
  renderLanguages();
  await persist({ voicesByLanguage: next });
}

async function removeSite(host) {
  const next = Object.assign({}, state.siteSettings);
  delete next[host];
  state.siteSettings = next;
  renderSites();
  await persist({ siteSettings: next });
}

async function clearSites() {
  if (!window.confirm(t('options_confirm_clear', 'Remove the settings saved for every site?'))) {
    return;
  }
  state.siteSettings = {};
  renderSites();
  await persist({ siteSettings: {} });
}

function renderOnline() {
  els.voiceProvider.value = state.settings.voiceProvider;
  els.onlineEndpoint.value = state.online ? state.online.endpoint : '';
  els.onlineVoiceName.value = state.online ? state.online.voice : '';
  els.onlineKey.value = state.online?.apiKey ? state.online.apiKey : '';
  els.onlineConsent.checked = Boolean(state.online?.consent);
}

/** Allows one voice server: checks the address, asks the browser for its permission, then saves. */
async function saveOnline() {
  const endpoint = els.onlineEndpoint.value.trim();
  if (!core.isSecureEndpoint(endpoint)) {
    showError(t('online_needs_https', 'The server address must start with https://'));
    return;
  }
  if (!els.onlineConsent.checked) {
    showError(
      t('online_needs_consent', 'Tick the box to confirm that text will be sent to the server.')
    );
    return;
  }

  // The permission prompt must come straight from this click.
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: [new URL(endpoint).origin + '/*'] });
  } catch (e) {
    console.warn('[Read Aloud] Permission request failed:', e);
  }
  if (!granted) {
    showError(t('online_permission_denied', 'The server was not allowed. Online voices stay off.'));
    return;
  }

  state.online = {
    endpoint: endpoint,
    voice: els.onlineVoiceName.value.trim(),
    apiKey: els.onlineKey.value,
    consent: true
  };
  state.settings.voiceProvider = 'online';
  try {
    await chrome.storage.local.set({ onlineVoice: state.online });
  } catch (e) {
    showError(String(e?.message ? e.message : e));
    return;
  }
  renderOnline();
  await persist({ voiceProvider: 'online' });
  showStatus(t('online_saved', 'Saved. Online voice is on.'), 'ok');
}

async function turnOffOnline() {
  state.online = null;
  state.settings.voiceProvider = 'browser';
  try {
    await chrome.storage.local.remove('onlineVoice');
  } catch (e) {
    console.warn('[Read Aloud] Could not remove the server settings:', e);
  }
  renderOnline();
  await persist({ voiceProvider: 'browser' });
  showStatus(t('online_off_done', 'Online voice is off and the server is forgotten.'), 'ok');
}

/** The provider select: switching to the online voice needs a saved, consented server. */
async function chooseProvider() {
  if (els.voiceProvider.value === 'online') {
    if (!state.online?.consent) {
      els.voiceProvider.value = 'browser';
      showError(
        t('online_needs_consent', 'Tick the box to confirm that text will be sent to the server.')
      );
      return;
    }
    state.settings.voiceProvider = 'online';
    await persist({ voiceProvider: 'online' });
    return;
  }
  state.settings.voiceProvider = 'browser';
  await persist({ voiceProvider: 'browser' });
}

function exportSettings() {
  const data = {
    format: 'read-aloud-settings',
    version: 1,
    settings: defaultsFromControls(),
    siteSettings: state.siteSettings
  };
  data.settings.voicesByLanguage = state.settings.voicesByLanguage;
  delete data.settings.voiceName;

  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'read-aloud-settings.json';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importSettings(file) {
  try {
    const data = JSON.parse(await file.text());
    const clean = core.validateImport(data);
    // An imported file never turns the online voice on: that needs consent here.
    clean.settings.voiceProvider = state.settings.voiceProvider;
    state.settings = clean.settings;
    state.siteSettings = clean.siteSettings;
    renderDefaults();
    renderLanguages();
    renderSites();
    await persist(Object.assign({}, clean.settings, { siteSettings: clean.siteSettings }));
    showStatus(t('options_imported', 'Settings imported.'), 'ok');
  } catch (e) {
    console.warn('[Read Aloud] Import failed:', e);
    showError(t('options_import_failed', 'That file could not be imported.'));
  }
}

// Wiring ---------------------------------------------------------------------

function bind() {
  els.voice.addEventListener('change', saveDefaults);
  els.rate.addEventListener('input', () => {
    els.rateValue.textContent = els.rate.value;
  });
  els.rate.addEventListener('change', saveDefaults);
  els.pitch.addEventListener('input', () => {
    els.pitchValue.textContent = els.pitch.value;
  });
  els.pitch.addEventListener('change', saveDefaults);
  els.readerMode.addEventListener('change', saveDefaults);
  els.miniPlayer.addEventListener('change', saveDefaults);
  els.highlight.addEventListener('change', saveDefaults);

  els.addLanguage.addEventListener('click', () => {
    addLanguage();
  });
  els.clearSites.addEventListener('click', () => {
    clearSites();
  });
  els.exportBtn.addEventListener('click', exportSettings);
  els.voiceProvider.addEventListener('change', () => {
    chooseProvider();
  });
  els.onlineSave.addEventListener('click', () => {
    saveOnline();
  });
  els.onlineOff.addEventListener('click', () => {
    turnOffOnline();
  });
  els.importBtn.addEventListener('click', () => els.importFile.click());
  els.importFile.addEventListener('change', () => {
    const file = els.importFile.files?.[0];
    els.importFile.value = '';
    if (file) importSettings(file);
  });
}

async function init() {
  if (i18n) i18n.applyTranslations(document);
  bind();

  const stored = (await tabsApi.loadStoredSettings()) || {};
  state.settings = core.sanitizeSettings(stored);
  state.siteSettings = stored.siteSettings || {};
  if (!state.settings.voice && stored.voiceName) state.settings.voice = stored.voiceName;

  try {
    const stored = await chrome.storage.local.get('onlineVoice');
    state.online = stored.onlineVoice || null;
  } catch (e) {
    console.warn('[Read Aloud] Could not read the online voice settings:', e);
  }
  renderOnline();

  state.voices = loadVoices();
  renderDefaults();
  renderLanguages();
  renderSites();

  try {
    speechSynthesis.addEventListener('voiceschanged', () => {
      state.voices = loadVoices();
      renderDefaults();
    });
  } catch (e) {
    console.warn('[Read Aloud] Could not listen for voice changes:', e);
  }
}

init().catch((error) => {
  console.error('[Read Aloud] Options page failed to start:', error);
  showError('The settings could not be loaded: ' + error.message);
});
