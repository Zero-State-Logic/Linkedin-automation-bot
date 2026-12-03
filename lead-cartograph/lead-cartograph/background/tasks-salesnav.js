// background/tasks-salesnav.js — Sales Navigator source.
// Paginates the user's saved people-search and writes leads (name, location,
// profile link) into the SalesNav sheet tab. Enrichment (education/age) reuses
// the standard collectors in a later slice.

import { MESSAGES, STORAGE_KEYS, LINKEDIN, SALESNAV_SHEET } from '../lib/constants.js';
import { bulkAdd } from '../lib/api.js';
import { getCurrentTask, getSetting } from '../lib/storage.js';
import {
  log, err, openOrFocusTab, safeTabSend, waitForContentScript,
  mergeTask, broadcast, failTask
} from './orchestrator.js';

export async function runExtractSalesNav(task, params) {
  try {
    const searchUrl = (await getSetting(STORAGE_KEYS.SALESNAV_SEARCH_URL)) || LINKEDIN.SALES_HOME_URL;

    await mergeTask({ message: 'Opening Sales Navigator…' });
    const tab = await openOrFocusTab(searchUrl, { pathMatch: '/sales/search' });
    await mergeTask({ activeTabId: tab.id, message: 'Waiting for page…' });
    await waitForContentScript(tab.id);

    const loginCheck = await safeTabSend(tab.id, { type: MESSAGES.CHECK_LOGIN });
    if (!loginCheck?.loggedIn) throw new Error('Not logged in. Open Sales Navigator, sign in, and retry.');

    const delayMult = parseFloat(await getSetting(STORAGE_KEYS.DELAY_MULTIPLIER)) || 1.0;
    const baseDelay = Math.round(4000 * delayMult);
    const maxLinks = parseInt(await getSetting(STORAGE_KEYS.MAX_LINKS_PER_SESSION), 10) || 500;

    let count = params.count;
    if (count !== 'all') count = Math.min(parseInt(count, 10) || 500, maxLinks);

    await mergeTask({ message: 'Extracting Sales Nav results…' });
    const trigger = await safeTabSend(tab.id, {
      type: MESSAGES.EXTRACT_SALESNAV_PAGE_LINKS,
      params: { count, delayMs: baseDelay },
    });
    if (!trigger?.ok) throw new Error(trigger?.error || 'Content script refused to start.');
    return { ok: true, task: await getCurrentTask() };
  } catch (e) {
    await failTask(e.message);
    return { ok: false, error: e.message };
  }
}

// Server-side bulkAdd de-dupes against the SalesNav sheet, so we rely on it and
// just report what it did. Rows carry name/location, filled on insert.
export async function handleSalesNavBatch(rows) {
  const batch = Array.isArray(rows) ? rows : [];
  if (!batch.length) return;

  let added = 0;
  let skipped = 0;
  let syncError = null;
  try {
    const payload = batch.map((r) => ({
      profileUrl: r.profileUrl,
      status: 'pending',
      name: r.name || '',
      location: r.location || '',
    }));
    const result = await bulkAdd(payload, SALESNAV_SHEET);
    added = result?.added || 0;
    skipped = result?.skipped || 0;
  } catch (e) {
    err('SalesNav bulkAdd failed:', e);
    syncError = (e.message || 'unknown').slice(0, 80);
  }

  await mergeTask((t) => {
    const addedToSheet = (t.addedToSheet || 0) + added;
    const sk = (t.skipped || 0) + skipped;
    const scanned = (t.scanned || 0) + batch.length;
    return {
      addedToSheet, skipped: sk, scanned,
      message: syncError
        ? `⚠ Sheet sync failed: ${syncError}`
        : `scanned ${scanned} · +${addedToSheet} new · ${sk} dup`,
    };
  });
  broadcast({ type: MESSAGES.TASK_PROGRESS, progress: (await getCurrentTask())?.progress });
}
