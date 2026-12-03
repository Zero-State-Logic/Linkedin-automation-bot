/*******************************************************************************
 * Lead Cartograph — Google Apps Script backend (Code.gs)
 *
 * Deploy as a Web App:
 *   1. sheets.google.com → create/open the sheet you want to use.
 *   2. Extensions → Apps Script. Delete any boilerplate, paste THIS file.
 *   3. Save. Deploy → New deployment → type "Web app".
 *        - Execute as:  Me
 *        - Who has access:  Anyone   (required — the extension calls it
 *          unauthenticated with Content-Type text/plain to dodge CORS preflight)
 *   4. Copy the /exec URL and paste it into the extension's Settings → Save.
 *   5. Re-deploy (Deploy → Manage deployments → edit → Version: New) every time
 *      you change this file, or the old code keeps serving.
 *
 * Contract expected by the extension (lib/api.js):
 *   GET  ?action=ping                      -> { success:true }
 *   GET  ?action=getAllProfileUrls         -> { success:true, urls:[...] }
 *   GET  ?action=getPendingRows&field=...  -> { success:true, rows:[{profileUrl,...}] }
 *   POST {action:'bulkAdd',  rows:[{profileUrl,status}]} -> { success, added, skipped }
 *   POST {action:'addRow',   profileUrl, status}         -> { success, added, skipped }
 *   POST {action:'updateRow',profileUrl, fields, force}  -> { success, updated }
 *   POST {action:'markStatus',profileUrl, status}        -> { success }
 *
 * Duplicate-safety: every write holds a script lock, and bulkAdd de-dupes against
 * existing rows using the SAME url normalization the extension uses. updateRow
 * only fills EMPTY cells unless force=true, so collected data is never clobbered.
 ******************************************************************************/

var SHEET_NAME = 'Leads';

// Column order. 'Age' is the estimated-age column. Add new columns at the END
// so existing sheets keep their data; this script will append missing headers.
var HEADERS = [
  'Profile URL', 'Status', 'Name', 'Headline', 'Location',
  'Email', 'Phone', 'Education', 'Age', 'Added At', 'Updated At'
];

// Extension field key -> sheet header.
var FIELD_TO_HEADER = {
  profileUrl: 'Profile URL',
  status: 'Status',
  name: 'Name',
  headline: 'Headline',
  location: 'Location',
  email: 'Email',
  phone: 'Phone',
  education: 'Education',
  age: 'Age'
};

/* ----------------------------- HTTP entry points ------------------------- */

function doGet(e) {
  var p = (e && e.parameter) || {};
  return route_(p.action || '', p);
}

function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) {}
  return route_(body.action || '', body);
}

function route_(action, params) {
  try {
    var sheetName = params.sheet || SHEET_NAME; // optional second tab (e.g. 'SalesNav')
    switch (action) {
      case 'ping':             return json_({ success: true, time: new Date().toISOString() });
      case 'getAllProfileUrls':return json_(getAllProfileUrls_(sheetName));
      case 'getPendingRows':   return json_(getPendingRows_(params.field || 'all', sheetName));
      case 'bulkAdd':          return json_(bulkAdd_(params.rows || [], sheetName));
      case 'addRow':           return json_(bulkAdd_([{ profileUrl: params.profileUrl, status: params.status }], sheetName));
      case 'updateRow':        return json_(updateRow_(params.profileUrl, params.fields || {}, !!params.force, sheetName));
      case 'markStatus':       return json_(markStatus_(params.profileUrl, params.status, sheetName));
      default:                 return json_({ success: false, error: 'Unknown action: ' + action });
    }
  } catch (err) {
    return json_({ success: false, error: String((err && err.message) || err) });
  }
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ------------------------------- sheet helpers --------------------------- */

function sheet_(name) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  name = name || SHEET_NAME;
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  var width = HEADERS.length;
  var firstRow = sh.getRange(1, 1, 1, width).getValues()[0];
  var needsHeader = false;
  for (var i = 0; i < width; i++) {
    if (firstRow[i] !== HEADERS[i]) { needsHeader = true; break; }
  }
  if (needsHeader) {
    sh.getRange(1, 1, 1, width).setValues([HEADERS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function col_(header) { return HEADERS.indexOf(header); } // 0-based

// Mirror of the extension's URL normalization so both sides de-dupe identically.
function normUrl_(u) {
  if (!u) return '';
  u = String(u).trim().toLowerCase();
  u = u.split('?')[0].split('#')[0];
  if (u.charAt(u.length - 1) === '/') u = u.slice(0, -1);
  u = u.replace('://linkedin.com', '://www.linkedin.com');
  u = u.replace(/^http:/, 'https:');
  return u;
}

function readBody_(sh) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, HEADERS.length).getValues();
}

// normalized url -> actual sheet row number (1-based).
function urlRowMap_(values) {
  var map = {};
  var urlCol = col_('Profile URL');
  for (var i = 0; i < values.length; i++) {
    var n = normUrl_(values[i][urlCol]);
    if (n) map[n] = i + 2;
  }
  return map;
}

/* --------------------------------- actions ------------------------------- */

function getAllProfileUrls_(sheetName) {
  var values = readBody_(sheet_(sheetName));
  var urlCol = col_('Profile URL');
  var urls = [];
  for (var i = 0; i < values.length; i++) {
    if (values[i][urlCol]) urls.push(values[i][urlCol]);
  }
  return { success: true, urls: urls };
}

function bulkAdd_(rows, sheetName) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sh = sheet_(sheetName);
    var existing = urlRowMap_(readBody_(sh));
    var urlCol = col_('Profile URL');
    var statusCol = col_('Status');
    var addedCol = col_('Added At');
    var now = new Date();

    var toAppend = [];
    var inBatch = {};
    var skipped = 0;

    for (var i = 0; i < rows.length; i++) {
      var n = normUrl_(rows[i] && rows[i].profileUrl);
      if (!n) { skipped++; continue; }
      if (existing[n] || inBatch[n]) { skipped++; continue; } // de-dupe
      inBatch[n] = true;
      var row = [];
      for (var c = 0; c < HEADERS.length; c++) row.push('');
      row[urlCol] = n;
      row[statusCol] = (rows[i].status || 'pending');
      row[addedCol] = now;
      // Any extra fields provided on insert (e.g. name/location from Sales Nav).
      Object.keys(rows[i]).forEach(function (k) {
        var h = FIELD_TO_HEADER[k];
        if (!h || h === 'Profile URL' || h === 'Status') return;
        var cc = col_(h);
        if (cc >= 0 && rows[i][k]) row[cc] = rows[i][k];
      });
      toAppend.push(row);
    }

    if (toAppend.length) {
      sh.getRange(sh.getLastRow() + 1, 1, toAppend.length, HEADERS.length).setValues(toAppend);
    }
    return { success: true, added: toAppend.length, skipped: skipped };
  } finally {
    lock.releaseLock();
  }
}

function updateRow_(profileUrl, fields, force, sheetName) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sh = sheet_(sheetName);
    var n = normUrl_(profileUrl);
    if (!n) return { success: false, error: 'Missing profileUrl' };

    var map = urlRowMap_(readBody_(sh));
    var rowNum = map[n];
    if (!rowNum) {
      // Create the row if a collector reached a profile that wasn't added yet.
      sh.appendRow([n, 'pending']);
      map = urlRowMap_(readBody_(sh));
      rowNum = map[n];
    }
    if (!rowNum) return { success: false, error: 'Row not found' };

    var range = sh.getRange(rowNum, 1, 1, HEADERS.length);
    var vals = range.getValues()[0];
    var changed = false;

    Object.keys(fields).forEach(function (key) {
      var header = FIELD_TO_HEADER[key];
      if (!header || header === 'Profile URL') return; // never touch the URL
      var val = fields[key];
      if (val === undefined || val === null || val === '') return;
      var c = col_(header);
      var cur = vals[c];
      // Only fill empty cells unless force — never clobber collected data.
      if (force || cur === '' || cur === null) { vals[c] = val; changed = true; }
    });

    if (changed) {
      vals[col_('Updated At')] = new Date();
      range.setValues([vals]);
    }
    return { success: true, updated: changed };
  } finally {
    lock.releaseLock();
  }
}

function markStatus_(profileUrl, status, sheetName) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sh = sheet_(sheetName);
    var n = normUrl_(profileUrl);
    var rowNum = urlRowMap_(readBody_(sh))[n];
    if (!rowNum) return { success: false, error: 'Row not found' };
    sh.getRange(rowNum, col_('Status') + 1).setValue(status || '');
    return { success: true };
  } finally {
    lock.releaseLock();
  }
}

// Rows that still need work for `field`. Rejected rows are never re-served, so a
// non-Capella profile is visited once, not every run.
function getPendingRows_(field, sheetName) {
  var values = readBody_(sheet_(sheetName));
  var urlCol = col_('Profile URL');
  var statusCol = col_('Status');

  var targets;
  switch (field) {
    case 'name':      targets = ['Name']; break;
    case 'location':  targets = ['Location']; break;
    case 'education': targets = ['Education']; break;
    case 'email':     targets = ['Email']; break;
    case 'age':       targets = ['Age']; break;
    case 'all':
    default:          targets = ['Name', 'Location', 'Email', 'Education', 'Age']; break;
  }
  var cols = targets.map(col_);

  var rows = [];
  for (var i = 0; i < values.length; i++) {
    var v = values[i];
    if (!v[urlCol]) continue;
    if (String(v[statusCol] || '').toLowerCase() === 'rejected') continue;
    var anyEmpty = false;
    for (var c = 0; c < cols.length; c++) {
      if (v[cols[c]] === '' || v[cols[c]] === null) { anyEmpty = true; break; }
    }
    if (anyEmpty) rows.push({ profileUrl: v[urlCol], row: i + 2, status: String(v[statusCol] || '') });
  }
  return { success: true, rows: rows };
}
