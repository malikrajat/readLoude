# Read Aloud with Highlight: review findings and feature roadmap

Based on a read-through of `content.js`, `popup.js`, `lib/core.js`,
`background.js`, `manifest.json` and the test suite. At the time of writing,
`npm test` (145 tests), `npm run lint`, `npm run check` and
`npm run check:listing` all pass. The gaps below are **not covered by those
tests**, so passing checks do not mean these are handled.

Priority: **P0** fix before the next release, **P1** high value, **P2** worth
doing, **P3** later or exploratory.

---

## Part 1: Bugs and edge cases found in review

**Status:** items 1 to 14 are fixed. Still open: item 15 (version and CHANGELOG
housekeeping). Unit and behaviour tests: `npm test` (182 pass). Item 6 (shadow
DOM) is covered by real-browser tests, run with `npm run test:browser`, which
needs Chrome or Edge (set `CHROME_PATH` if it is elsewhere) and is skipped when
none is found. Closed shadow roots cannot be read by any content script. Item 10 needs a check in real Chrome: frame injection uses the
existing `<all_urls>` host permission, and the fake DOM cannot test it.

| # | Priority | Where | Problem | Suggested fix |
| --- | --- | --- | --- | --- |
| 1 | P0 | `content.js:191-193`, `246-248`, `buildRangeMap` | Article reading uses `range.toString()`, which includes `<script>`, `<style>`, `<noscript>` and `display:none` text. On a page where `<main>` or `<article>` holds inline JSON-LD or hidden blocks, the speech reads code and hidden text aloud. | Skip `script`, `style`, `noscript`, `template`, `[hidden]`, `[aria-hidden="true"]` and `display:none` nodes in the walker and in the text used for speech. Selection reading is not affected. |
| 2 | P0 | `content.js:285-292` | When the popup passes a captured selection, `resolveSelection` takes its text but sets `range = null`. The offset map is then empty, so highlighting falls back to the whole-page search. That search is the one that jumped to repeated copies of text (review item 20 in `docs/code-review.md`), so the fix is bypassed. This path is hit when the page was open before install, or the selection was made before the content script loaded. | Build a range from the captured selection, or re-select the text by offset. |
| 3 | P0 | `content.js:277-283` | `lastValidText` never expires. Click an empty spot to deselect, then press Read: the extension reads the old selection, not the article, with no sign that it did so. | Clear `lastValidRange`/`lastValidText` when the user clicks or types on the page, or when the URL changes. Or only use it when the popup captured nothing. |
| 4 | P0 | `content.js:456-476` | `SpeechSynthesisUtterance.lang` is never set. The default voice is always an English local voice (`lib/core.js:findDefaultVoiceIndex`), so a French or Hindi page is read with an English voice unless the user changes it by hand. | Read `document.documentElement.lang` (and detect language if absent). Pick a voice whose `lang` matches. Set `utterance.lang`. |
| 5 | P1 | `content.js:862-891` | Word highlighting falls back to walking the whole `<body>` and rebuilding the full text on **every word boundary**. On large pages this is slow and can stutter. | Build the text index once per reading (or only when the map is missing). |
| 6 | P1 | `content.js:623-666`, `862` | Text inside open shadow roots (web components, many modern sites) is invisible to `TreeWalker` and `Range.toString()`. Articles on those sites read as "Nothing to read". | Walk shadow roots recursively when collecting text. Use `Selection` only where it reports the text. |
| 7 | P1 | `content.js:809` | Highlight following uses `window.scrollTo`. Pages that scroll inside a container (`div` with `overflow:auto`, many docs and mail apps) never follow the word. | Find the nearest scrollable ancestor of the highlighted node and scroll that element. |
| 8 | P1 | `content.js:12`, `popup.js:321-327` | After an extension reload or update, pages that were already open keep a stale content script. The popup's re-injection hits the `readAloudExtensionLoaded` guard and does nothing, so the user sees "Reload the page". The message is correct, but the path is wasteful. | Version the guard, for example `readAloudExtensionLoaded = manifestVersion`, and show the reload message directly when the old script is dead. |
| 9 | P1 | Form fields | `window.getSelection().toString()` is empty inside `<input>` and `<textarea>` (as far as I know; not tested here). Selecting text in a text box and pressing Read reads a stale selection or the article instead. | Read `selectionStart`/`selectionEnd` from the focused field when it is an input or textarea. |
| 10 | P2 | `content.js:150-164` | Selections inside an `<iframe>` are invisible (`all_frames: false`). Read falls back to the parent page's article without saying so. | Tell the user the selection was in a frame. Optionally inject into the frame that holds the selection. |
| 11 | P2 | `test/` | No tests cover: script/style text in articles, stale selections, form fields, shadow DOM, iframes, page language, inner scroll containers. The test suite is strong on the paths it covers. | Add a test for each item above before fixing it. |
| 12 | P2 | `content.js:457-476` | A chunk with a missing voice (for example one removed after a sync) keeps playing in the browser default with only a console warning. | Show the toast once, then carry on. |
| 13 | P2 | Repo root | `README - Copy.md` (247 lines) is committed and is not used. | Delete it. |
| 14 | P2 | `content.css:30-42`, `content.js:1022` | `.read-aloud-highlight` styles and the cleanup query target an element the code never creates. | Remove the dead rule, or keep it as a documented extension point. |
| 15 | P2 | `manifest.json:4`, `package.json:4`, `CHANGELOG.md` | The manifest says `1.0.0`, the branch is `2.0.0`, and the CHANGELOG has no `Unreleased` section. | Bump the version when 2.0.0 is cut, and start an `Unreleased` section now. |

---

## Part 2: New features, in priority order

**Status:** items 1 to 15 are implemented.

- Reader mode, clean-up, skipping, resume, sleep timer and mini player: `content.js`, with pure helpers in `lib/core.js` (unit tested).
- Shortcuts and right-click: `background.js`, plus the `commands` and `contextMenus` entries in `manifest.json`.
- Popup, options page, per-site settings and settings import and export: `popup.*`, `options.*` and `lib/tab-reader.js`.
- Localisation: `lib/i18n.js` and `_locales/en|fr|hi`. The popup, options page, mini player and manifest text are translated. Error messages in `lib/core.js` stay in English.

Not done from the list, on purpose: item 10 has only the off, box, underline and high-contrast styles (no sentence or line focus, no dyslexia font). Item 11 has no "never auto-pause on this site" setting. Item 8 offers 15, 30 and 60 minutes but not "end of current article".

### P1: high value, moderate effort

1. **Reader mode for articles.** Replace "largest `<article>` or `<main>`" with
   a scoring pass (text density, link density, class and id hints). Drop nav,
   ads, comments and related-links blocks. Add a "Read article" versus "Read
   whole page" choice. This makes the main use case more reliable.
2. **Page language and matching voices.** Set `utterance.lang` from the page.
   Group the voice list by language. Remember the voice per language, not only
   one global voice. Fixes item 4 above.
3. **Keyboard commands that work without the popup.** Add `chrome.commands`
   entries for read or stop, and play or pause, for example `Alt+Shift+P` and
   `Alt+Shift+S`. Users can then control reading without opening the popup.
4. **Right-click "Read selection aloud"** through `contextMenus`. This is the
   most common expectation for a read-aloud extension.
5. **Sentence and paragraph skipping.** Next and previous buttons, plus keys.
   The chunking in `buildSpeechChunks` already splits text, so this is mostly
   UI and index bookkeeping.
6. **Text clean-up before speaking.** Expand common abbreviations and numbers,
   skip URLs, drop citation markers such as `[1]`, and skip emoji and
   decorative symbols. This improves speech quality more than any setting.
7. **Resume where you left off.** Save the position per URL in
   `chrome.storage.local` (no network). Offer "Continue from 42%" next time the
   page opens. Useful for long articles.

### P2: useful, do after P1

8. **Sleep timer.** Stop after 15, 30 or 60 minutes, or at the end of the
   current article.
9. **Floating mini player on the page.** Play, pause, speed and a progress bar,
   collapsible, and dismissible per site. Gives controls without the popup.
10. **Highlight styles.** Off, word, sentence or line focus. Colour and contrast
    presets. Optional dyslexia-friendly font (bundled, not fetched). Fits the
    accessibility positioning.
11. **Per-site settings.** Voice, speed and pitch per domain. An "never auto
    pause on this site" setting for pages that behave oddly.
12. **Full options page.** Move advanced settings out of the popup: default
    voice, pause behaviour, highlight style, shortcuts, and an export and import
    of settings as JSON.
13. **Localised interface.** Add `_locales/` with at least English, and
    translate the popup and the listing. Read-aloud demand is strongest outside
    English-speaking markets.
14. **Dropdown voice preview.** Speak a short sample when a voice is picked.
15. **Reading progress and time remaining** in the popup, based on characters
    spoken and the current rate.

### P3: later or exploratory

**Status:** items 16 to 20 are implemented, with these limits:

- **16 PDF reading:** `reader.html` reads PDF text with the bundled pdf.js (`lib/vendor/`). Highlighting does not work in PDFs. Scanned PDFs without a text layer have no text to read.
- **17 Reading queue:** the queue lives in `reader.html?queue=1`, which reads each page after the last. Pages are fetched and parsed, not read on the live page, so pages that build their text with JavaScript read less.
- **18 Transcript export:** Markdown or plain text, with a timestamp per paragraph (estimated from the speed, so times are approximate). Available from the popup and the reader.
- **19 Online voices (opt-in, off by default):** the text of the part being read goes to a voice server the user enters, over https, after a consent tick and the browser's permission prompt for that one address. The extension does not choose a provider. The privacy policy and store listing say so.
- **20 Audio export:** only with an online voice that returns MP3. Local browser voices give no audio output, so they cannot be exported.

16. **PDF and text-layer reading.** Render PDFs with an embedded pdf.js in an
    extension page, then read the text layer. Significant effort. Chrome's
    built-in viewer cannot be scripted (see README).
17. **Reading queue.** Queue several tabs or links and read them in order.
18. **Copy or export the spoken text**, with timestamps, as Markdown or text.
19. **Online neural voices, opt-in.** Conflicts with the current "nothing
    leaves the browser" promise. Only as an explicit, clearly labelled option
    with its own privacy note, and never the default.
20. **Audio export to a file.** Needs `chrome.tabCapture` or a re-synthesis
    step. Hard to do reliably, so this is last.

---

## Part 3: Housekeeping (not features)

- Decide the release version (1.0.0 on `main`, 2.0.0 on this branch) before
  the next store upload, and keep `manifest.json`, `package.json`, the README
  badge and the CHANGELOG in step.
- Add an `Unreleased` section to `CHANGELOG.md`.
- Remove `README - Copy.md` (item 13).
- Add a test for each Part 1 item before fixing it.
- Keep `docs/code-review.md` in step with this file. Items 1 to 4 and 9 are new.
