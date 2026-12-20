/* Read Aloud with Highlight - reader page.
   Reads whole pages that the page itself cannot read: PDF files, and the pages
   in the reading queue. The page is an extension page, so it needs no content
   script. Pages are fetched with the extension's host permission and parsed
   here; nothing is sent anywhere unless the user chose an online voice. */

const core = window.ReadAloudCore;
const tabsApi = window.ReadAloudTabs;
const i18n = window.ReadAloudI18n;
const pageText = window.ReadAloudPageText;

const KEEP_ALIVE_MS = 10000;
const params = new URLSearchParams(window.location.search);

const els = {
  sourceNote: document.getElementById('sourceNote'),
  queueList: document.getElementById('queueList'),
  queueEmpty: document.getElementById('queueEmpty'),
  startBtn: document.getElementById('startBtn'),
  pauseBtn: document.getElementById('pauseBtn'),
  stopBtn: document.getElementById('stopBtn'),
  nextBtn: document.getElementById('nextBtn'),
  rate: document.getElementById('rate'),
  rateValue: document.getElementById('rateValue'),
  status: document.getElementById('status'),
  exportFormat: document.getElementById('exportFormat'),
  exportTextBtn: document.getElementById('exportTextBtn'),
  exportAudioBtn: document.getElementById('exportAudioBtn')
};

const state = {
  queueMode: false,
  items: [],
  index: -1, // the item being read, or the one that is selected
  settings: core.sanitizeSettings({}),
  // The loaded text of the current item
  text: '',
  title: '',
  url: '',
  lang: '',
  chunks: [],
  chunkIndex: 0,
  playing: false,
  paused: false,
  session: 0, // invalidates callbacks of a stopped reading
  audio: null, // the online voice part that is playing
  keepAlive: null
};

function t(key, fallback, subs) {
  return i18n ? i18n.t(key, fallback, subs) : fallback;
}

function setStatus(message, kind) {
  els.status.className = 'status ' + (kind || '');
  els.status.textContent = message;
}

// Loading --------------------------------------------------------------------

/** Reads every page of a PDF and returns its text. The PDF library loads only when needed. */
async function loadPdf(url) {
  const pdfjs = await import('./lib/vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = './lib/vendor/pdf.worker.min.mjs';
  const document = await pdfjs.getDocument({
    url: url,
    isEvalSupported: false,
    disableFontFace: true
  }).promise;

  const pages = [];
  for (let number = 1; number <= document.numPages; number++) {
    const page = await document.getPage(number);
    const content = await page.getTextContent();
    const text = core.pdfPageText(content.items);
    if (text) pages.push(text);
  }
  return pages.join('\n\n');
}

/** Loads the readable text of one queue or PDF item. Throws with a message when that fails. */
async function loadItem(item) {
  if (core.isPdfUrl(item.url)) {
    return {
      text: await loadPdf(item.url),
      title: item.title || item.url,
      url: item.url,
      lang: ''
    };
  }

  const response = await fetch(item.url, { credentials: 'omit' });
  if (!response.ok) throw new Error('the server answered with status ' + response.status);

  if (/application\/pdf/i.test(response.headers.get('content-type') || '')) {
    return {
      text: await loadPdf(item.url),
      title: item.title || item.url,
      url: item.url,
      lang: ''
    };
  }

  const html = await response.text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return {
    text: pageText.extract(doc),
    title: doc.title || item.title || item.url,
    url: item.url,
    lang: pageText.languageOf(doc)
  };
}

// Speech ---------------------------------------------------------------------

function localVoiceFor(lang) {
  let voices = [];
  try {
    voices = speechSynthesis.getVoices() || [];
  } catch (_e) {
    voices = [];
  }
  const language = core.primaryLanguage(lang);
  const preferred = (language && state.settings.voicesByLanguage[language]) || state.settings.voice;
  const index = core.chooseVoiceIndex(voices, { preferredName: preferred, pageLang: lang });
  return index === -1 ? null : voices[index];
}

function clearKeepAlive() {
  if (state.keepAlive) clearInterval(state.keepAlive);
  state.keepAlive = null;
}

function stopAudio() {
  if (!state.audio) return;
  state.audio.onended = null;
  state.audio.onerror = null;
  state.audio.pause();
  state.audio = null;
}

/** Stops speech and invalidates everything that was scheduled for it. */
function stopSpeech() {
  state.session++;
  stopAudio();
  try {
    speechSynthesis.cancel();
  } catch (_e) {
    /* speech is not available */
  }
  clearKeepAlive();
  state.playing = false;
  state.paused = false;
}

function speakPart(index, session) {
  if (session !== state.session) return;
  if (index >= state.chunks.length) {
    finishItem(session);
    return;
  }

  state.chunkIndex = index;
  showProgress();
  if (state.settings.voiceProvider === 'online') {
    speakOnlinePart(index, session);
    return;
  }

  const utterance = new SpeechSynthesisUtterance(state.chunks[index].text);
  utterance.rate = state.settings.rate;
  utterance.pitch = state.settings.pitch;
  if (state.lang) utterance.lang = state.lang;
  const voice = localVoiceFor(state.lang);
  if (voice) utterance.voice = voice;

  utterance.onend = () => speakPart(index + 1, session);
  utterance.onerror = (event) => {
    if (session !== state.session) return;
    if (event.error === 'interrupted' || event.error === 'canceled') return;
    setStatus(
      t('reader_speech_error', 'Reading stopped: {error}', { error: event.error }),
      'error'
    );
    stopSpeech();
    updateButtons();
  };

  state.playing = true;
  clearKeepAlive();
  // Chrome stops long speech after about 15 seconds unless it is nudged.
  state.keepAlive = setInterval(() => {
    if (session !== state.session || state.paused) return;
    speechSynthesis.pause();
    speechSynthesis.resume();
  }, KEEP_ALIVE_MS);
  speechSynthesis.speak(utterance);
}

/** One part with the online voice: the background worker asks the configured server. */
function speakOnlinePart(index, session) {
  state.playing = true;
  const request = {
    action: 'synthesize',
    text: state.chunks[index].text,
    rate: state.settings.rate
  };

  Promise.resolve(chrome.runtime.sendMessage(request))
    .then((response) => {
      if (session !== state.session) return;
      if (!response?.ok) {
        setStatus(
          response?.error ||
            t('reader_online_unreachable', 'The online voice could not be reached.'),
          'error'
        );
        stopSpeech();
        updateButtons();
        return;
      }

      const audio = new Audio(response.dataUrl);
      state.audio = audio;
      audio.onended = () => {
        if (session !== state.session) return;
        state.audio = null;
        speakPart(index + 1, session);
      };
      audio.onerror = () => {
        if (session !== state.session) return;
        setStatus(t('reader_audio_error', 'The online voice audio could not be played.'), 'error');
        stopSpeech();
        updateButtons();
      };
      if (!state.paused) {
        audio.play().catch(() => {
          // Playback needs the user's click, which Start provided.
        });
      }
    })
    .catch(() => {
      if (session !== state.session) return;
      setStatus(t('reader_online_unreachable', 'The online voice could not be reached.'), 'error');
      stopSpeech();
      updateButtons();
    });
}

/** The current item has been read to the end. */
async function finishItem(session) {
  if (session !== state.session) return;
  state.playing = false;
  clearKeepAlive();

  if (state.queueMode && state.index >= 0 && state.items[state.index]) {
    // A finished item leaves the queue; the next one moves into its place.
    state.items.splice(state.index, 1);
    await tabsApi.saveQueue(state.items);
    renderQueue();
    if (state.index < state.items.length) {
      await playItem(state.index);
      return;
    }
  } else if (state.index + 1 < state.items.length) {
    await playItem(state.index + 1);
    return;
  }

  setStatus(t('reader_done', 'Finished.'), 'ok');
  updateButtons();
}

/** Loads one item and starts reading it. Skips items that fail. */
async function playItem(index) {
  const session = ++state.session;
  stopAudio();
  state.index = index;
  renderQueue();
  const item = state.items[index];
  if (!item) return;

  setStatus(t('reader_loading', 'Loading...'));
  updateButtons();

  let loaded;
  try {
    loaded = await loadItem(item);
  } catch (error) {
    console.warn('[Read Aloud] Could not load', item.url, error);
    setStatus(
      t('reader_open_error', 'Could not open this page: {error}', { error: error.message }),
      'error'
    );
    state.playing = false;
    updateButtons();
    return;
  }
  if (session !== state.session) return;

  state.text = loaded.text;
  state.title = loaded.title;
  state.url = loaded.url;
  state.lang = loaded.lang;

  if (!core.isReadableText(state.text)) {
    setStatus(t('reader_no_text', 'No text was found on this page.'), 'error');
    state.playing = false;
    updateButtons();
    return;
  }

  const spoken = core.cleanForSpeech(state.text).text;
  const remote = state.settings.voiceProvider === 'online';
  state.chunks = core.buildSpeechChunks(spoken, remote ? core.REMOTE_CHUNK_CHARS : undefined);
  state.chunkIndex = 0;
  state.paused = false;
  els.sourceNote.textContent = state.title;
  updateButtons();
  speakPart(0, session);
}

function showProgress() {
  const total = state.chunks.length || 1;
  const percent = Math.round(((state.chunkIndex + 1) / total) * 100);
  setStatus(
    t('reader_progress', 'Reading {title}: {percent}%', { title: state.title, percent: percent })
  );
}

// Controls -------------------------------------------------------------------

function updateButtons() {
  const hasItems = state.items.length > 0;
  const active = state.playing;
  els.startBtn.disabled = active || !hasItems;
  els.pauseBtn.disabled = !active;
  els.pauseBtn.textContent = state.paused ? t('resume', 'Resume') : t('pause', 'Pause');
  els.stopBtn.disabled = !active;
  els.nextBtn.disabled = !active || state.index + 1 >= state.items.length;
  els.exportTextBtn.disabled = !state.text;
  els.exportAudioBtn.disabled = !state.text || state.settings.voiceProvider !== 'online';
}

function pause() {
  if (!state.playing) return;
  state.paused = true;
  if (state.audio) state.audio.pause();
  else speechSynthesis.pause();
  updateButtons();
}

function resume() {
  if (!state.playing) return;
  state.paused = false;
  if (state.audio) {
    state.audio.play().catch(() => {});
  } else {
    speechSynthesis.resume();
  }
  updateButtons();
}

function renderQueue() {
  els.queueList.innerHTML = '';
  els.queueEmpty.classList.toggle('hidden', state.items.length > 0);
  state.items.forEach((item, index) => {
    const row = document.createElement('li');
    if (index === state.index) row.className = 'current';
    const title = document.createElement('div');
    title.textContent = item.title || item.url;
    const url = document.createElement('div');
    url.className = 'url';
    url.textContent = item.url;
    row.appendChild(title);
    row.appendChild(url);
    els.queueList.appendChild(row);
  });
  updateButtons();
}

/** Text for the transcript or audio file name: letters and digits only. */
function fileBaseName() {
  const base = (state.title || 'read-aloud')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return (base || 'read-aloud').slice(0, 80);
}

function exportTranscript() {
  if (!state.text) return;
  const format = els.exportFormat.value === 'markdown' ? 'markdown' : 'text';
  const body = core.formatTranscript(core.transcriptLines(state.text, state.settings.rate), {
    format: format,
    title: state.title,
    url: state.url
  });
  const type = format === 'markdown' ? 'text/markdown' : 'text/plain';
  const extension = format === 'markdown' ? '.md' : '.txt';
  tabsApi.downloadBlob(
    fileBaseName() + extension,
    new Blob([body], { type: type + ';charset=utf-8' })
  );
  setStatus(t('reader_transcript_saved', 'Transcript saved.'), 'ok');
}

async function exportAudio() {
  if (!state.text || state.settings.voiceProvider !== 'online') return;
  const spoken = core.cleanForSpeech(state.text).text;
  const chunks = core.buildSpeechChunks(spoken, core.REMOTE_CHUNK_CHARS);
  const parts = [];

  for (let i = 0; i < chunks.length; i++) {
    setStatus(
      t('reader_audio_progress', 'Preparing audio, part {part} of {total}...', {
        part: i + 1,
        total: chunks.length
      })
    );
    const response = await chrome.runtime.sendMessage({
      action: 'synthesize',
      text: chunks[i].text,
      rate: state.settings.rate
    });
    if (!response?.ok) {
      setStatus(
        response?.error || t('reader_online_unreachable', 'The online voice could not be reached.'),
        'error'
      );
      return;
    }
    const blob = await (await fetch(response.dataUrl)).blob();
    if (!/mpeg|mp3/i.test(blob.type)) {
      setStatus(
        t('reader_audio_mp3_only', 'Audio export works with voice servers that send MP3.'),
        'error'
      );
      return;
    }
    parts.push(blob);
  }

  tabsApi.downloadBlob(fileBaseName() + '.mp3', new Blob(parts, { type: 'audio/mpeg' }));
  setStatus(t('reader_audio_saved', 'Audio saved.'), 'ok');
}

function bind() {
  els.startBtn.addEventListener('click', async () => {
    if (state.items.length === 0) return;
    await playItem(state.index >= 0 && state.index < state.items.length ? state.index : 0);
  });
  els.pauseBtn.addEventListener('click', () => (state.paused ? resume() : pause()));
  els.stopBtn.addEventListener('click', () => {
    stopSpeech();
    setStatus(t('reader_stopped', 'Stopped.'));
    updateButtons();
  });
  els.nextBtn.addEventListener('click', () => {
    if (state.index + 1 >= state.items.length) return;
    // Next leaves the current item in the queue and moves on to the following one.
    playItem(state.index + 1);
  });
  els.rate.addEventListener('input', () => {
    els.rateValue.textContent = els.rate.value;
    state.settings.rate = parseFloat(els.rate.value) || state.settings.rate;
  });
  els.exportTextBtn.addEventListener('click', exportTranscript);
  els.exportAudioBtn.addEventListener('click', () => {
    exportAudio().catch((error) => setStatus(error.message, 'error'));
  });
}

async function init() {
  if (i18n) i18n.applyTranslations(document);
  bind();

  state.settings = core.sanitizeSettings(await tabsApi.loadStoredSettings());
  els.rate.value = String(state.settings.rate);
  els.rateValue.textContent = String(state.settings.rate);

  const single = params.get('src');
  if (params.get('queue') === '1') {
    state.queueMode = true;
    state.items = await tabsApi.loadQueue();
    els.sourceNote.textContent = t(
      'reader_queue_note',
      'Reading the queue, one page after another.'
    );
  } else if (single && /^(https?|file):\/\//i.test(single)) {
    state.items = [{ url: single, title: single }];
    els.sourceNote.textContent = single;
  } else {
    els.sourceNote.textContent = t(
      'reader_no_source',
      'Nothing to read. Open this page from the popup.'
    );
  }

  state.index = state.items.length > 0 ? 0 : -1;
  renderQueue();
  setStatus(state.items.length > 0 ? t('reader_ready', 'Press Start to begin.') : '');
}

init().catch((error) => {
  console.error('[Read Aloud] Reader failed to start:', error);
  setStatus('The reader could not start: ' + error.message, 'error');
});
