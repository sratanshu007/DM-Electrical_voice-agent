// Google Sheet > Extensions > Apps Script. Paste this, set SECRET, then
// Deploy > New deployment > Web app > Execute as: Me, Who has access: Anyone. Copy the URL into .env.
const SECRET = 'PUT_THE_SAME_VALUE_AS_SHEET_WEBHOOK_SECRET';
const HEAD = ['Order', 'Date', 'Time', 'Name', 'Phone', 'Items', 'Status'];

function doPost(e) {
  const out = (o) => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  const lock = LockService.getScriptLock();
  try {
    const d = JSON.parse(e.postData.contents);
    if (d.secret !== SECRET) return out({ ok: false, error: 'wrong secret' });
    lock.waitLock(20000);
    const book = SpreadsheetApp.getActiveSpreadsheet();
    const s = book.getSheetByName('Orders') || book.insertSheet('Orders');
    if (s.getLastRow() === 0) { s.appendRow(HEAD); s.setFrozenRows(1); }
    // A repeat of the same order updates nothing, so retries never create double rows.
    const ids = s.getLastRow() > 1 ? s.getRange(2, 1, s.getLastRow() - 1, 1).getValues().flat().map(String) : [];
    if (ids.includes(String(d.order_id))) return out({ ok: true, repeated: true });
    const safe = (v) => (/^[=+\-@]/.test(String(v)) ? "'" + v : v); // spoken text must never run as a formula
    s.appendRow([d.order_id, d.date, d.time, d.name, d.phone ? "'+" + d.phone : '', d.items, d.note].map(safe));
    return out({ ok: true });
  } catch (err) { return out({ ok: false, error: String(err) }); }
  finally { lock.releaseLock(); }
}
