// content/collect-education.js — v3: robust, class-independent education reader.
//
// Two hard lessons baked in here:
//  1. LinkedIn obfuscates CSS classes AND duplicates text for screen readers
//     (a visible node + an aria-hidden twin), so innerText comes back with each
//     line doubled. We ignore classes and de-duplicate lines.
//  2. "couldn't read the page" is NOT the same as "not a Capella student".
//     The old code marked both as rejected, permanently discarding good leads
//     whose education tab merely loaded slowly. We now return `undetermined`
//     for read failures so the orchestrator leaves the row pending to retry.

(function () {
  const C = window.Cartograph;
  const { sleep, log, warn, err, isLoggedOut } = C;

  const thisYear = () => new Date().getFullYear();

  // ---------- locate the education content ----------
  function findEducationRoot() {
    const path = window.location.pathname || '';
    if (path.includes('/details/education')) {
      return document.querySelector('main') || document.body;
    }
    // Main profile: find the "Education" section header, walk up to its container.
    const heads = document.querySelectorAll('main h2, main [role="heading"], main span');
    for (const h of heads) {
      if (/^education\b/i.test((h.textContent || '').trim())) {
        const sec = h.closest('section') || h.parentElement;
        if (sec && (sec.innerText || '').length > 40) return sec;
      }
    }
    return document.querySelector('main');
  }

  // Collapse aria-hidden duplicate lines and whitespace into clean, unique lines.
  function cleanLines(text) {
    const raw = (text || '').split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const out = [];
    for (const ln of raw) {
      if (out.length === 0 || out[out.length - 1].toLowerCase() !== ln.toLowerCase()) out.push(ln);
    }
    return out;
  }

  function dateFromLine(ln) {
    const d = C.parseEducationDates(ln);
    return (d.startYear || d.endYear || d.isPresent || d.isExpected) ? d : null;
  }

  // Every plausible 4-digit year in the text — used to anchor the age estimate.
  function allYears(text) {
    return (String(text).match(/\b(?:19|20)\d{2}\b/g) || [])
      .map(Number)
      .filter((y) => y >= 1950 && y <= thisYear());
  }

  const SCHOOL_RE = /\b(University|College|School|Institute|Academy|Seminary|Universidad)\b/i;
  const NOISE_RE = /^(Activities and societies|Grade|Skills?|Show credential|Show all|Show \d+|Endorse|Endorsements?|See all|Education|Experience|Volunteering|Media|Logo|Issued|Credential ID)\b/i;

  // Degree from a single-line entry: "Capella University · Master's degree · 2022 - 2026"
  function inlineDegree(line) {
    const parts = String(line).split(/[·•|]/).map((s) => s.trim()).filter(Boolean);
    for (const p of parts) {
      if (/capella/i.test(p)) continue;   // the school chunk
      if (dateFromLine(p)) continue;      // the date chunk
      if (p.length < 2) continue;
      return p;
    }
    return null;
  }

  // ---------- extract every Capella entry (class-independent, text-based) ----------
  function extractCapellaEntries(root) {
    const lines = cleanLines(root.innerText || '');
    const entries = [];

    for (let i = 0; i < lines.length; i++) {
      if (!/capella/i.test(lines[i])) continue;

      let dateRaw = null;
      let degree = null;

      if (dateFromLine(lines[i])) {
        // Single-line layout: school, degree and date are all on this one line.
        dateRaw = lines[i];
        degree = inlineDegree(lines[i]);
      } else {
        // Multi-line layout: school, then degree, then date — in that order.
        // Stop at the date; nothing after it (Grade, Activities, next school) is
        // part of this entry's header, so we never pull a stray line as degree.
        for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) {
          const ln = lines[j];
          if (SCHOOL_RE.test(ln) && !/capella/i.test(ln) && ln.length < 80) break;
          if (NOISE_RE.test(ln)) continue;
          if (/capella/i.test(ln)) continue; // duplicate school line
          if (dateFromLine(ln)) { dateRaw = ln; break; }
          if (!degree && ln.length >= 2 && ln.length < 200 && !/^https?:/i.test(ln)) degree = ln;
        }
      }

      const d = C.parseEducationDates(dateRaw || '');
      entries.push({
        school: 'Capella University',
        degree,
        dateRaw,
        startYear: d.startYear || null,
        endYear: d.endYear || null,
        isPresent: !!d.isPresent,
        isExpected: !!d.isExpected,
      });
    }

    // De-dup identical entries produced by aria-hidden twins / nested nodes.
    const seen = new Set();
    return entries.filter((e) => {
      const key = `${(e.degree || '').toLowerCase()}|${(e.dateRaw || '').toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // ---------- age estimate ----------
  // Anchor: the earliest education year on the profile, assuming ~18 at the start
  // of the earliest schooling. Honest error band is several years, not one.
  function estimateAge(root) {
    const ys = allYears((root && root.innerText) || '');
    if (!ys.length) return '';
    const earliest = Math.min(...ys);
    let age = thisYear() - earliest + 18;
    if (age < 18) age = 18;
    if (age > 90) return ''; // implausible → don't guess
    return String(age);
  }

  // ---------- wait for the education content to actually render ----------
  async function waitForEducationRendered(timeoutMs = 12000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const root = findEducationRoot();
      const t = (root && root.innerText) || '';
      // Rendered == has a school word AND a year somewhere (skeletons have neither).
      if (t.length > 80 && SCHOOL_RE.test(t) && /\b(?:19|20)\d{2}\b/.test(t)) {
        await sleep(600); // settle lazy loads
        return true;
      }
      await sleep(300);
    }
    return false;
  }

  // ---------- expand "Show all N educations" on the main profile ----------
  async function tryExpandOnMainProfile() {
    if (window.location.pathname.includes('/details/education')) return;
    const link = Array.from(document.querySelectorAll('a, button')).find((el) =>
      /^Show all \d+\s+educations?$/i.test((el.textContent || '').trim()));
    if (!link) return;
    try { link.click(); await sleep(2000); } catch {}
  }

  // ---------- main entry point ----------
  C.runCollectEducation = async function () {
    if (isLoggedOut()) return { ok: false, error: 'Not logged in' };

    try {
      const rendered = await waitForEducationRendered();
      await tryExpandOnMainProfile();
      const root = findEducationRoot();
      const text = (root && root.innerText) || '';
      const age = estimateAge(root);

      // READ FAILURE → undetermined. Never reject; the orchestrator will retry.
      if (!rendered || text.replace(/\s+/g, '').length < 30) {
        log('Education did not render — undetermined (will retry).');
        return {
          ok: true, undetermined: true, education: '', age,
          isCapella: null, isTarget: null,
          statusReason: 'Education did not render (retry next run)',
        };
      }

      const entries = extractCapellaEntries(root);
      log(`Capella entries found: ${entries.length}`);

      if (entries.length === 0) {
        // Page rendered fine, Capella appears nowhere → genuinely not a target.
        return {
          ok: true, education: '', age, isCapella: false, isTarget: false,
          statusReason: 'Rendered, no Capella entry present',
        };
      }

      const latest = C.pickLatestEntry(entries);
      const within = C.withinThreeYears(latest, thisYear());
      const formatted = C.formatCapellaEducation(latest);
      log(`Latest Capella: "${formatted}" within3yr=${within} age~${age}`);

      return {
        ok: true, education: formatted, age,
        isCapella: true, isTarget: within,
        statusReason: within ? 'Capella + within 3yr' : `Capella but latest ended ${latest.endYear} (>3yr)`,
      };
    } catch (e) {
      err('runCollectEducation failed:', e);
      // On an unexpected error, do NOT reject — retry.
      return {
        ok: true, undetermined: true, education: '', age: '',
        isCapella: null, isTarget: null,
        statusReason: 'Error reading education: ' + e.message,
      };
    }
  };

  C.log('collect-education.js (v3 robust + age + retry-safe) loaded.');
})();
