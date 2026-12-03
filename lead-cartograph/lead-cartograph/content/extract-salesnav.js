// content/extract-salesnav.js — Sales Navigator people-search list extractor.
//
// Loads on every LinkedIn page (shared isolated world) but only ACTS on /sales/.
// Produces one row per result: name, location, and a profile link, paginating
// the saved search with the Next button.
//
// NOTE ON SELECTORS (verify live): Sales Nav class names are hashed, so this is
// deliberately text/attribute-based. The stable anchors it relies on:
//   - result rows link to  a[href*="/sales/lead/"]   (the lead's name link)
//   - a public profile link, when present, is  a[href*="/in/"]  in the card
//   - pagination is a button whose aria-label/text is "Next"
// If LinkedIn changes these, this is the file to adjust.

(function () {
  const C = window.Cartograph;
  const { sleep, jitter, log, warn, isLoggedOut, humanScroll, humanClick,
          normalizeProfileUrl, stripUsaSuffix, STATE, MSG } = C;

  function isOnSalesPage() {
    return (window.location.pathname || '').includes('/sales/');
  }

  // Pick the most location-like line out of a result card's text.
  function guessLocation(text) {
    const lines = (text || '').split('\n').map((s) => s.trim()).filter(Boolean);
    for (const ln of lines) {
      if (ln.length < 2 || ln.length > 80) continue;
      if (/@|\d{3,}|connection|mutual|follower|View|Message|Save|Connect|shared|profile/i.test(ln)) continue;
      if (/,\s*(United States|USA|US)\b/i.test(ln) ||
          /,\s*[A-Z]{2}\b/.test(ln) ||
          /\b(Area|Greater|Metropolitan|United States|Canada|Kingdom|Australia|Pakistan|India|Philippines|Nigeria|Kenya)\b/i.test(ln)) {
        return stripUsaSuffix(ln);
      }
    }
    return '';
  }

  // One row per Sales Nav result on the current page.
  function extractSalesResults() {
    const leadAnchors = Array.from(document.querySelectorAll('a[href*="/sales/lead/"]'));
    const out = new Map();
    for (const a of leadAnchors) {
      const href = a.href || '';
      const m = href.match(/\/sales\/lead\/([^,?/]+)/);
      if (!m) continue;
      const id = m[1];
      if (out.has(id)) continue;
      const name = (a.textContent || '').trim().replace(/\s+/g, ' ');
      if (!name || name.length < 2 || name.length > 100) continue; // skip non-name lead links
      const card = a.closest('li') || a.closest('[class*="result" i]') || a.parentElement;
      const cardText = (card && card.innerText) || '';
      const inA = card && card.querySelector('a[href*="/in/"]');
      const publicUrl = inA ? normalizeProfileUrl(inA.getAttribute('href') || inA.href) : null;
      out.set(id, {
        salesId: id,
        salesUrl: href.split('?')[0],
        profileUrl: publicUrl || href.split('?')[0], // key: public /in/ if visible, else lead url
        name,
        location: guessLocation(cardText),
        resolved: !!publicUrl,
      });
    }
    return Array.from(out.values());
  }

  function findNextButton() {
    const cands = Array.from(document.querySelectorAll('button, a'));
    return cands.find((b) => {
      if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
      const al = (b.getAttribute('aria-label') || '').toLowerCase();
      const tx = (b.textContent || '').trim().toLowerCase();
      return al.includes('next') || tx === 'next';
    }) || null;
  }

  async function waitForResults(timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (STATE.cancelled) return false;
      if (document.querySelector('a[href*="/sales/lead/"]')) return true;
      await sleep(500);
    }
    return false;
  }

  async function loop({ count, delayMs }) {
    const target = count === 'all' ? Infinity : count;
    const seen = new Set();
    let page = 0;
    let noNew = 0;
    const MAX_PAGES = 400;

    if (!(await waitForResults())) throw new Error('No Sales Navigator results loaded on the page.');

    while (!STATE.cancelled && seen.size < target && page < MAX_PAGES) {
      page++;
      for (let s = 0; s < 4 && !STATE.cancelled; s++) { await humanScroll(); await sleep(jitter(600, 200)); }

      const results = extractSalesResults();
      const fresh = results.filter((r) => !seen.has(r.salesId));

      if (fresh.length) {
        noNew = 0;
        const allowed = target === Infinity ? fresh : fresh.slice(0, target - seen.size);
        allowed.forEach((r) => seen.add(r.salesId));
        try { await chrome.runtime.sendMessage({ type: MSG.SALESNAV_BATCH, rows: allowed }); }
        catch (e) { warn('SALESNAV_BATCH send failed:', e?.message); }
        log(`Page ${page}: +${allowed.length} leads (total ${seen.size}).`);
      } else {
        noNew++;
        log(`Page ${page}: no new (${noNew}).`);
      }

      try {
        await chrome.runtime.sendMessage({
          type: MSG.TASK_PROGRESS,
          progress: { current: seen.size, target: target === Infinity ? null : target, pass: page },
        });
      } catch {}

      if (seen.size >= target || STATE.cancelled) break;

      const next = findNextButton();
      if (next) {
        await humanClick(next);
        await sleep(jitter(delayMs, delayMs * 0.3));
      } else if (noNew >= 2) {
        log('No Next button and no new results — done.');
        break;
      } else {
        await sleep(jitter(delayMs, delayMs * 0.3));
      }
    }
    return Array.from(seen);
  }

  C.runExtractSalesNav = async function (params) {
    if (STATE.running) return { ok: false, error: 'Already running' };
    if (isLoggedOut()) return { ok: false, error: 'Not logged in to Sales Navigator' };
    if (!isOnSalesPage()) {
      return { ok: false, error: 'Not on a Sales Navigator page. Got: ' + window.location.pathname };
    }
    STATE.running = true;
    STATE.cancelled = false;
    try {
      const { count = 500, delayMs = 4000 } = params || {};
      const collected = await loop({ count, delayMs });
      STATE.running = false;
      return { ok: true, collected: collected.length, cancelled: STATE.cancelled };
    } catch (e) {
      STATE.running = false;
      return { ok: false, error: e.message };
    }
  };

  C.log('extract-salesnav.js loaded.');
})();
