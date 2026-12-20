# Privacy Policy — Read Aloud with Highlight

Last updated: 14 December 2026
Applies to: Read Aloud with Highlight (Chrome extension, version 1.0.0 and later)
Developer: Rajat Malik

## The short version

The extension does not collect, sell or share any personal data, and it has no
server, no account, no analytics and no advertising. By default it reads the text
you ask it to read with the speech engine built into Chrome, on your own device,
and it stores your settings and a few reading positions on this computer.

One feature sends text off your device, and only if you turn it on: an **online
voice server** that you enter yourself. It is off by default, and it is described
in its own section below.

Chrome's policy counts *processing data on your device* as "handling" user data,
so this policy describes that processing too — see [Website content](#1-website-content-the-text-of-a-page) below.

## What the extension handles, and why

### 1. Website content (the text of a page)

When you press *Read*, the extension takes the text you selected — or, if you
selected nothing, the main article it detects — and passes it to the browser's
`speechSynthesis` API to produce audio.

- **Purpose:** to read the text aloud and to mark the word being spoken.
- **Where it goes:** nowhere. The conversion happens on your device with the
  voices already installed in Chrome or your operating system.
- **Storage and retention:** the text is held in memory only while it is being
  read. It is discarded when reading stops, when the page is closed, or when the
  browser is closed. It is never written to disk and never sent to any server, including the
  developer's. The one exception is the optional online voice server (section 5),
  which is off by default.
- **Note:** if you choose a voice that Chrome has marked *online*, Chrome itself
  may fetch voice data from Google. That request is made by Chrome, not by this
  extension, and is covered by [Google's privacy policy](https://policies.google.com/privacy).
  Voices without the "(online)" label work entirely offline.

### 2. Your settings (voice, speed, pitch)

Your chosen voice name, speed and pitch are stored with Chrome's `storage.sync`
API.

- **Purpose:** to remember your preferences between sessions.
- **Where it goes:** into your own browser profile. If you are signed in to
  Chrome with sync enabled, Chromium may sync these three values to your other
  signed-in devices as part of your browser profile. The developer never sees
  them.
- **Storage and retention:** until you change them or uninstall the extension.
- **Deleting them:** remove the extension, or clear site/extension data for it in
  Chrome's settings.

### 3. A hidden marker inside the page

While reading, the extension inserts one hidden `<span>` element at the position
where your selection started. It is what lets the highlight follow the correct
word when the same words appear several times on a page.

- **Purpose:** to map the spoken position back to the page.
- **Where it goes:** it stays inside the page you are reading, is invisible, and
  is removed as soon as reading finishes — stop the reading and it is gone, along
  with the highlight.
- **Storage and retention:** only for the duration of a reading.

### 4. Reading positions, the reading queue and your reader choices (on this computer)

Some features keep small records in Chrome's `storage.local`, which stays on this
computer and is not synced:

- **Reading positions:** for an article you are reading, the place you reached,
  keyed by the page address, with a short fingerprint of the text so that the
  position is only offered for the same text. Used to offer "Continue from N%".
- **Reading queue:** the addresses and titles of pages you added to the queue.
- **Online voice settings** (only if you set one up, see section 5): the server
  address, the voice name, an API key if you typed one, and your consent.

- **Purpose:** to continue reading and to read queued pages later.
- **Where it goes:** nowhere except your own browser profile on this computer.
- **Storage and retention:** a reading position is removed when the reading
  finishes. The queue and online voice settings stay until you remove them.
- **Deleting them:** remove items from the queue, use *Turn off and forget the
  server* in the settings page, or remove the extension.

### 5. Online voice server (off by default, opt-in)

The extension can use a voice server that **you** choose instead of the voices in
Chrome. This is the only feature that sends text off your device.

- **Off by default.** It is switched on only when you enter an `https://` server
  address in the settings page, tick the box confirming that the text will be
  sent to it, and allow that one address when Chrome asks for the permission.
- **What is sent:** the text of the part being read (at most about 2,000
  characters at a time), the voice name and the speed. If you entered an API key,
  it is sent as a bearer token. Nothing else about you or your browser is sent.
- **Where it goes:** only to the address you entered. The extension does not run
  any server of its own and does not choose a provider for you. The server's
  operator controls what happens to the text, under their own privacy policy.
  Read that policy before you enable the feature.
- **Audio:** the audio returned by the server is played on your computer, and
  "Export audio" in the reader saves it as an MP3 file on your computer.
- **Turning it off:** choose *This computer* in the settings page, or use
  *Turn off and forget the server*. Both stop all requests immediately.

## What the extension does not do

- No personal information, browsing history, form data, keystrokes or location
  data is collected, and nothing is sent to the developer.
- Page text leaves your device only if you turn on the online voice server
  (section 5). Otherwise nothing leaves your device.
- No analytics, telemetry, tracking, crash reporting or advertising.
- No data is sold or shared with third parties.
- No account, no sign-in, no payment.

## Permissions, and why each is needed

| Permission | Why it is needed |
| --- | --- |
| Read data on all websites (`<all_urls>`) | To read the text of the page you ask it to read. The page is only examined when you press *Read* or *Pause*/*Stop* while a reading is active. |
| `activeTab` | To act on the tab you are looking at, including pages that are not yet covered by host permissions. It is never used in the background. |
| `scripting` | To inject the reading and highlighting code into the page and to read your current text selection. |
| `storage` | To remember your settings, reading positions and reading queue (section 4). |
| `contextMenus` | To add the *Read Aloud* submenu to the right-click menu: read the selection or the page, pause or resume, stop, and add the page to the reading queue. |

The content script runs in the *isolated world*, which means it cannot read or
modify the page's own JavaScript. The extension makes no network requests unless
you have turned on the online voice server.

## Third-party services

None by default. The extension bundles all of its code and loads nothing remotely.
If you turn on the online voice server, it contacts the one address you entered,
and no other third party.

The PDF reader uses the open-source pdf.js library, bundled in the extension. It
runs locally and does not contact any server.

## Children

The extension is not directed at children and collects no data from anyone.

## Your rights

Because no personal data is collected or transmitted, there is no stored personal
data to access, correct, export or delete. Removing the extension removes the
only data it created (your three settings).

## Changes to this policy

Any change will be published at this URL with an updated date. If a future
version were ever to handle data differently, the change would be described here
before that version is published.

## Contact

Questions, concerns or requests: open an issue at
<https://github.com/malikrajat/readLoude/issues> — or use the developer contact
address shown on the Chrome Web Store listing.
