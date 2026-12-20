// Reads the text of a parsed HTML document, for the reader page (queued pages
// and their transcripts). The reader fetches a page and parses it with
// DOMParser, so there is no content script and no layout: the text comes from
// the markup. Pages that build their text with JavaScript only give less here
// than the content script gives on the live page.
//
// Exposes ReadAloudPageText.extract(doc) on the global object.

((root) => {
  const core = root.ReadAloudCore;

  const DROP_SELECTOR =
    'script, style, noscript, template, svg, canvas, iframe, object, form, button, select, textarea, input, [hidden], [aria-hidden="true"]';
  const BLOCK_SELECTOR =
    'h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, figcaption, dd, dt, td, th';

  /**
   * The readable text of a document, one line per block. Navigation, footers,
   * sidebars, ads and comments are left out. Returns '' when there is no text.
   */
  function extract(doc) {
    if (!doc?.body) return '';

    const root =
      doc.querySelector('article') || doc.querySelector('main, [role="main"]') || doc.body;

    for (const element of root.querySelectorAll(DROP_SELECTOR)) element.remove();
    for (const element of Array.from(root.querySelectorAll('*'))) {
      if (!element.isConnected) continue; // already removed with an ancestor
      const boilerplate = core.isBoilerplateElement({
        tagName: element.tagName,
        role: element.getAttribute('role'),
        className: element.getAttribute('class') || '',
        id: element.id || ''
      });
      if (boilerplate) element.remove();
    }

    const lines = [];
    for (const block of root.querySelectorAll(BLOCK_SELECTOR)) {
      // A block that holds other blocks is read through them instead.
      if (block.querySelector(BLOCK_SELECTOR)) continue;
      const text = (block.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) lines.push(text);
    }

    if (lines.length > 0) return lines.join('\n');
    return (root.textContent || '').replace(/\s+/g, ' ').trim();
  }

  /** The declared language of a document ("en", "fr-CA"), or ''. */
  function languageOf(doc) {
    return doc?.documentElement ? String(doc.documentElement.lang || '').trim() : '';
  }

  root.ReadAloudPageText = { extract: extract, languageOf: languageOf };
})(typeof globalThis !== 'undefined' ? globalThis : self);
