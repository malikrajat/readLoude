// Localised wording for the popup, the options page and the on-page player.
//
// Messages live in _locales/<language>/messages.json and are read with
// chrome.i18n. When a message is missing, the English text given in the code
// (or already present in the HTML) is used, so nothing ever shows a raw key.
// Exposes ReadAloudI18n on the global object.

((root) => {
  function browserI18n() {
    try {
      return root.chrome?.i18n || null;
    } catch (_e) {
      return null;
    }
  }

  /**
   * Returns the text for `key`. `subs` replaces {name} placeholders, for example
   * t('mini_time_left', 'about {minutes} min left', { minutes: 3 }).
   */
  function t(key, fallback, subs) {
    let message = '';
    try {
      const i18n = browserI18n();
      message = (i18n && typeof i18n.getMessage === 'function' && i18n.getMessage(key)) || '';
    } catch (_e) {
      message = '';
    }
    if (!message) message = fallback === undefined ? key : fallback;

    if (subs) {
      for (const name of Object.keys(subs)) {
        message = message.split('{' + name + '}').join(String(subs[name]));
      }
    }
    return message;
  }

  /**
   * Replaces the text of every element marked with data-i18n, and the title or
   * aria-label of elements marked with data-i18n-title / data-i18n-label.
   * The text already in the markup is the English fallback.
   */
  function applyTranslations(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    try {
      const i18n = browserI18n();
      if (i18n && typeof i18n.getUILanguage === 'function' && doc.documentElement) {
        doc.documentElement.lang = String(i18n.getUILanguage() || 'en');
      }
    } catch (_e) {
      /* keep the markup's language */
    }

    doc.querySelectorAll('[data-i18n]').forEach((element) => {
      const key = element.getAttribute('data-i18n');
      element.textContent = t(key, element.textContent);
    });
    doc.querySelectorAll('[data-i18n-title]').forEach((element) => {
      const key = element.getAttribute('data-i18n-title');
      element.setAttribute('title', t(key, element.getAttribute('title') || ''));
    });
    doc.querySelectorAll('[data-i18n-label]').forEach((element) => {
      const key = element.getAttribute('data-i18n-label');
      element.setAttribute('aria-label', t(key, element.getAttribute('aria-label') || ''));
    });
  }

  root.ReadAloudI18n = { t: t, applyTranslations: applyTranslations };
})(typeof globalThis !== 'undefined' ? globalThis : self);
