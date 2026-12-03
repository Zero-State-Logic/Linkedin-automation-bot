// Apps Script API wrapper
// All backend calls go through this module for consistency
import { getSetting } from './storage.js';
import { STORAGE_KEYS } from './constants.js';

async function getEndpoint() {
  const url = await getSetting(STORAGE_KEYS.APPS_SCRIPT_URL);
  if (!url) throw new Error('Apps Script URL not configured. Open Settings.');
  return url;
}

async function post(action, payload = {}, sheet) {
  const endpoint = await getEndpoint();
  const bodyObj = { action, ...payload };
  if (sheet) bodyObj.sheet = sheet; // optional: target a specific sheet tab
  const body = JSON.stringify(bodyObj);
  // Apps Script web apps require special handling: text/plain avoids CORS preflight
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
  return resp.json();
}

async function get(action, params = {}, sheet) {
  const endpoint = await getEndpoint();
  const all = { action, ...params };
  if (sheet) all.sheet = sheet;
  const qs = new URLSearchParams(all).toString();
  const resp = await fetch(`${endpoint}?${qs}`, { method: 'GET' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
  return resp.json();
}

// ---------- Public API ----------
export async function ping() {
  return get('ping');
}

export async function addRow(rowData, sheet) {
  return post('addRow', rowData, sheet);
}

export async function bulkAdd(rows, sheet) {
  return post('bulkAdd', { rows }, sheet);
}

export async function updateRow(profileUrl, fields, force = false, sheet) {
  return post('updateRow', { profileUrl, fields, force }, sheet);
}

export async function markStatus(profileUrl, status, sheet) {
  return post('markStatus', { profileUrl, status }, sheet);
}

export async function getAllProfileUrls(sheet) {
  return get('getAllProfileUrls', {}, sheet);
}

export async function getPendingRows(field = 'all', sheet) {
  return get('getPendingRows', { field }, sheet);
}

// Connectivity check that doesn't throw - returns { ok, message }
export async function testConnection() {
  try {
    const result = await ping();
    if (result?.success) return { ok: true, message: 'Connected to Apps Script' };
    return { ok: false, message: result?.error || 'Unexpected response' };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}
