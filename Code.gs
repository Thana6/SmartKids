/**
 * Smart Kids - Monthly Payments backend (Google Apps Script Web App)
 * ------------------------------------------------------------------
 * This script lives INSIDE your Google Sheet. The website page (payments.html)
 * talks to it. It does three things:
 *   1. Checks the admin username + password (stored in Script Properties,
 *      NOT in this file and NOT in GitHub).
 *   2. Sends the student list / fees / paid months to the page.
 *   3. Writes each payment into the month column and logs it on a "Payments" tab.
 *
 * ONE-TIME SETUP
 *   1. Open the Google Sheet > Extensions > Apps Script. Delete the sample code,
 *      paste this whole file, click Save.
 *   2. Project Settings (gear icon) > Script Properties > Add:
 *        ADMIN_USER = (the username you want)
 *        ADMIN_PASS = (a strong password)
 *      Optional:  SHEET_NAME = (exact tab name, if the students are not on the first tab)
 *   3. Deploy > New deployment > type "Web app":
 *        Execute as: Me
 *        Who has access: Anyone
 *      Click Deploy, approve the permissions, copy the "Web app URL".
 *   4. Paste that URL into payments.html (API_URL near the top of the script).
 *   5. In the sheet, File > Settings: make sure the time zone is Colombo (GMT+5:30),
 *      so receipts show Sri Lanka time.
 *
 * After you EDIT this code later: Deploy > Manage deployments > pencil icon >
 * Version: New version > Deploy (the URL stays the same).
 *
 * EXPECTED SHEET LAYOUT (matches your current sheet)
 *   a header row containing "Student Name" and "Package"; the column right after
 *   "Package" is the monthly fee; then one column per month headed like
 *   "January 2027".
 */

var CFG = {
  LOG_SHEET: 'Payments',
  SESSION_SECONDS: 6 * 60 * 60,   // login lasts 6 hours (max allowed by CacheService)
  MAX_FAILS: 10,                  // wrong passwords allowed ...
  FAIL_WINDOW_SECONDS: 15 * 60,   // ... within this window, then login is paused
  MAX_AMOUNT: 10000000,
  METHODS: ['Cash', 'Bank Transfer', 'Online'],

  // ---- Late payment fine ----
  // A month is "late" when today (sheet time zone) is AFTER the due day of that month.
  // The due day is DUE_DAY, or the month's last day if the month is shorter (e.g. 28/29 Feb).
  // Fine = FINE_HIGH if the monthly fee is MORE than FINE_LIMIT, otherwise FINE_LOW.
  // (If a student has no monthly fee in the sheet, the amount being paid is used instead.)
  DUE_DAY: 30,
  FINE_LIMIT: 5000,
  FINE_HIGH: 1000,    // fee above FINE_LIMIT
  FINE_LOW: 500       // fee of FINE_LIMIT or below
};

var MONTH_KEYS_ = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Today's date as yyyy-MM-dd in the spreadsheet's time zone (Sri Lanka if you set it). */
function today_() {
  var tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  return Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
}

/** Due date (yyyy-MM-dd) for a month label like "March 2027", or '' if it can't be read. */
function dueDate_(monthLabel) {
  var m = /^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{4})$/.exec(String(monthLabel).trim());
  if (!m) return '';
  var idx = MONTH_KEYS_.indexOf(m[1].toLowerCase());
  if (idx < 0) return '';
  var lastDay = new Date(Number(m[2]), idx + 1, 0).getDate();   // days in that month (28/29/30/31)
  var day = Math.min(CFG.DUE_DAY, lastDay);
  return m[2] + '-' + ('0' + (idx + 1)).slice(-2) + '-' + ('0' + day).slice(-2);
}

/** Fine for paying `monthLabel` today. Returns { fine, late, due }. */
function lateFine_(monthLabel, feeBasis, today) {
  var due = dueDate_(monthLabel);
  var late = !!due && today > due;                 // yyyy-MM-dd strings compare correctly
  return { fine: late ? (feeBasis > CFG.FINE_LIMIT ? CFG.FINE_HIGH : CFG.FINE_LOW) : 0, late: late, due: due };
}

function doGet() {
  return json_({ ok: true, service: 'SmartKids payments' });
}

function doPost(e) {
  try {
    var req = JSON.parse(e.postData.contents);
    switch (req.action) {
      case 'login':    return json_(login_(req));
      case 'logout':   return json_(logout_(req));
      case 'students': return json_(withAuth_(req, listStudents_));
      case 'pay':      return json_(withAuth_(req, recordPayment_));
      default:         return json_({ ok: false, error: 'BAD_ACTION' });
    }
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: 'SERVER_ERROR' });
  }
}

/* ---------------------------- auth ---------------------------- */

function login_(req) {
  var props = PropertiesService.getScriptProperties();
  var user = props.getProperty('ADMIN_USER');
  var pass = props.getProperty('ADMIN_PASS');
  if (!user || !pass) return { ok: false, error: 'NOT_CONFIGURED' };

  var cache = CacheService.getScriptCache();
  var fails = Number(cache.get('fails') || 0);
  if (fails >= CFG.MAX_FAILS) return { ok: false, error: 'LOCKED' };

  var okUser = safeEq_(String(req.username || ''), user);
  var okPass = safeEq_(String(req.password || ''), pass);
  if (!(okUser && okPass)) {
    cache.put('fails', String(fails + 1), CFG.FAIL_WINDOW_SECONDS);
    Utilities.sleep(1500); // slows down password guessing
    return { ok: false, error: 'BAD_CREDENTIALS' };
  }
  cache.remove('fails');
  var token = Utilities.getUuid() + Utilities.getUuid();
  cache.put('s:' + token, user, CFG.SESSION_SECONDS);
  return { ok: true, token: token, user: user };
}

function logout_(req) {
  if (req.token) CacheService.getScriptCache().remove('s:' + req.token);
  return { ok: true };
}

function withAuth_(req, fn) {
  var user = req.token ? CacheService.getScriptCache().get('s:' + req.token) : null;
  if (!user) return { ok: false, error: 'UNAUTHORIZED' };
  return fn(req, user);
}

function safeEq_(a, b) {
  var da = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, a);
  var db = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, b);
  var diff = 0;
  for (var i = 0; i < da.length; i++) diff |= (da[i] ^ db[i]);
  return diff === 0;
}

/* ------------------------- sheet layout ------------------------ */

function norm_(v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toLowerCase(); }

function toNum_(v) {
  if (typeof v === 'number') return v;
  var n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, ''));
  return isNaN(n) ? 0 : n;
}

function getSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var name = PropertiesService.getScriptProperties().getProperty('SHEET_NAME');
  var sh = name ? ss.getSheetByName(name) : ss.getSheets()[0];
  if (!sh) throw new Error('Sheet tab not found: ' + name);
  return sh;
}

/** Finds the header row and the columns we need. Indexes are 0-based. */
function readLayout_(sh) {
  var disp = sh.getDataRange().getDisplayValues();
  var hdr = -1, nameCol = -1, pkgCol = -1;
  for (var r = 0; r < Math.min(disp.length, 15) && hdr < 0; r++) {
    for (var c = 0; c < disp[r].length; c++) {
      if (norm_(disp[r][c]) === 'student name') { hdr = r; nameCol = c; break; }
    }
  }
  if (hdr < 0) throw new Error('Header "Student Name" not found in the first 15 rows');
  for (var c2 = 0; c2 < disp[hdr].length; c2++) {
    if (norm_(disp[hdr][c2]) === 'package') pkgCol = c2;
  }
  var months = [];
  for (var c3 = 0; c3 < disp[hdr].length; c3++) {
    var h = String(disp[hdr][c3]).trim();
    if (/^[A-Za-z]{3,9}\.?\s+\d{4}$/.test(h)) months.push({ label: h, col: c3 });
  }
  if (!months.length) throw new Error('No month columns (like "January 2027") found in the header row');
  return {
    disp: disp, hdr: hdr, nameCol: nameCol, pkgCol: pkgCol,
    feeCol: pkgCol >= 0 ? pkgCol + 1 : -1, months: months
  };
}

/* ----------------------------- read ---------------------------- */

function listStudents_() {
  var sh = getSheet_();
  var L = readLayout_(sh);
  var vals = sh.getDataRange().getValues();
  var students = [];
  for (var r = L.hdr + 1; r < vals.length; r++) {
    var name = String(L.disp[r][L.nameCol]).trim();
    if (!name || /^total/i.test(name)) continue;
    students.push({
      row: r + 1,                                        // 1-based sheet row
      name: name,
      pkg: L.pkgCol >= 0 ? String(L.disp[r][L.pkgCol]).trim() : '',
      fee: L.feeCol >= 0 ? toNum_(vals[r][L.feeCol]) : 0,
      paid: L.months.map(function (m) {
        var v = vals[r][m.col];
        return (v === '' || v == null) ? null : toNum_(v);
      })
    });
  }
  return {
    ok: true,
    months: L.months.map(function (m) { return m.label; }),
    students: students,
    today: today_(),
    rules: { dueDay: CFG.DUE_DAY, limit: CFG.FINE_LIMIT, high: CFG.FINE_HIGH, low: CFG.FINE_LOW }
  };
}

/* ----------------------------- write --------------------------- */

function recordPayment_(req, user) {
  var amount = Number(req.amount);
  if (!isFinite(amount) || amount <= 0 || amount > CFG.MAX_AMOUNT) return { ok: false, error: 'BAD_AMOUNT' };
  var method = String(req.method || '');
  if (CFG.METHODS.indexOf(method) < 0) return { ok: false, error: 'BAD_METHOD' };
  var note = String(req.note || '').slice(0, 200);
  // Optional: the page sends the fine the cashier confirmed (they can edit or waive it).
  var fineReq = (req.fine === undefined || req.fine === null || req.fine === '') ? null : Number(req.fine);
  if (fineReq !== null && (!isFinite(fineReq) || fineReq < 0 || fineReq > CFG.MAX_AMOUNT)) return { ok: false, error: 'BAD_FINE' };
  var row = Number(req.row);
  if (!(row >= 2) || row !== Math.floor(row)) return { ok: false, error: 'BAD_ROW' };

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = getSheet_();
    var L = readLayout_(sh);
    if (row <= L.hdr + 1 || row > sh.getLastRow()) return { ok: false, error: 'BAD_ROW' };

    var month = null;
    for (var i = 0; i < L.months.length; i++) if (L.months[i].label === req.month) month = L.months[i];
    if (!month) return { ok: false, error: 'BAD_MONTH' };

    // Guard against a stale list (rows inserted/removed since the page loaded)
    var studentName = String(L.disp[row - 1][L.nameCol]).trim();
    if (studentName !== String(req.studentName || '').trim()) return { ok: false, error: 'STALE_DATA' };

    var cell = sh.getRange(row, month.col + 1);
    var existing = cell.getValue();
    var hadValue = !(existing === '' || existing == null);
    if (hadValue && !req.overwrite) return { ok: false, error: 'ALREADY_PAID', existing: toNum_(existing) };

    var pkg = L.pkgCol >= 0 ? String(L.disp[row - 1][L.pkgCol]).trim() : '';
    var fee = L.feeCol >= 0 ? toNum_(sh.getRange(row, L.feeCol + 1).getValue()) : 0;

    // Late fine: decided with the SERVER's date, so a wrong phone/PC clock can't change it.
    var now = new Date();
    var tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
    var today = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
    var auto = lateFine_(month.label, fee > 0 ? fee : amount, today);
    var autoFine = hadValue ? 0 : auto.fine;           // correcting an already-paid month adds no new fine
    var fine = fineReq === null ? autoFine : fineReq;
    var fineNote = (fineReq !== null && fineReq !== autoFine) ? '[Fine set to ' + fine + ', automatic was ' + autoFine + '] ' : '';

    cell.setValue(amount);                             // the month cell keeps the fee amount only

    var dateTime = Utilities.formatDate(now, tz, 'yyyy-MM-dd HH:mm');
    var log = getLogSheet_();
    var receiptNo = nextReceiptNo_(log);
    var logNote = (hadValue ? '[Replaced previous amount ' + toNum_(existing) + '] ' : '') + fineNote + note;
    log.appendRow([receiptNo, dateTime, studentName, month.label, amount, method, safeText_(logNote), user, fine, amount + fine]);

    return {
      ok: true,
      receipt: {
        receiptNo: receiptNo, dateTime: dateTime, student: studentName, pkg: pkg, fee: fee,
        month: month.label, amount: amount, fine: fine, total: amount + fine, dueDate: auto.due,
        method: method, note: note, receivedBy: user
      }
    };
  } finally {
    lock.releaseLock();
  }
}

function getLogSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var log = ss.getSheetByName(CFG.LOG_SHEET);
  var headers = ['Receipt No', 'Date & Time', 'Student', 'Month', 'Amount', 'Method', 'Note', 'Received By', 'Late Fine', 'Total Received'];
  if (!log) {
    log = ss.insertSheet(CFG.LOG_SHEET);
    log.appendRow(headers);
    log.setFrozenRows(1);
    log.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  } else if (log.getLastRow() >= 1 && String(log.getRange(1, 9).getValue()) === '') {
    // Log created by an older version: add the two new columns at the end (existing rows stay as they are)
    log.getRange(1, 9).setValue(headers[8]);
    log.getRange(1, 10).setValue(headers[9]);
    log.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  }
  return log;
}

function nextReceiptNo_(log) {
  var props = PropertiesService.getScriptProperties();
  var fromLog = Math.max(0, log.getLastRow() - 1);            // rows already logged
  var seq = Math.max(Number(props.getProperty('RECEIPT_SEQ') || 0), fromLog) + 1;
  props.setProperty('RECEIPT_SEQ', String(seq));
  return 'SK-' + ('00000' + seq).slice(-5);
}

/** Stops a typed note from being treated as a spreadsheet formula. */
function safeText_(s) { return /^[=+\-@]/.test(s) ? "'" + s : s; }

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
