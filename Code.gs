/**
 * Stock Alert - backend (Google Apps Script bound to the "Stock Alert" Google Sheet).
 * No holdings, keys or addresses in this file: the repo is public. Secrets live in Script properties:
 *   APP_KEY (made by setup), WALLET_URL, WALLET_KEY, LINE_TOKEN, LINE_TO (typed in the app's settings page).
 * Run setup() once, then deploy as a web app. Signals are fixed chart rules, not investment advice.
 */
var TZ = 'America/New_York';
var DEF = { buyRsi: 30, sellRsi: 70, near: 2, ext: 25 };
var T_LIST = 'Shortlist', T_LOG = 'Alerts', T_HIST = '_hist', T_LIVE = '_live', T_CACHE = '_cache', T_KEY = 'APP KEY';
var APP_URL = 'https://thampofficial.github.io/stock-alert/';
var SECRETS = ['WALLET_URL', 'WALLET_KEY', 'LINE_TOKEN', 'LINE_TO', 'FINNHUB_KEY'];

// ===== pure logic (tested in test.js) =====

function rsiSeries(c, n) {               // Wilder's smoothing, as charting sites draw it
  n = n || 14; var out = c.map(function () { return null; }); if (c.length <= n) return out;
  var g = 0, l = 0, i, d;
  for (i = 1; i <= n; i++) { d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= n; l /= n;
  var f = function () { return l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l); };
  out[n] = f();
  for (i = n + 1; i < c.length; i++) {
    d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; out[i] = f();
  }
  return out;
}

function smaSeries(c, n) {
  var out = [], s = 0;
  for (var i = 0; i < c.length; i++) { s += c[i]; if (i >= n) s -= c[i - n]; out.push(i >= n - 1 ? s / n : null); }
  return out;
}

// hist = [[yyyy-MM-dd, close]], live = {price, date}. Today's live price stands in for today's close.
function mergeLive(hist, live) {
  var h = hist.slice();
  if (live && live.price > 0 && live.date) {
    var last = h.length ? h[h.length - 1][0] : '';
    if (live.date > last) h.push([live.date, live.price]);
    else if (live.date === last) h[h.length - 1] = [last, live.price];
  }
  return h;
}

function mergeHist(a, b) {               // b wins on the same day
  var m = {}; (a || []).concat(b || []).forEach(function (x) { m[x[0]] = x[1]; });
  return Object.keys(m).sort().map(function (d) { return [d, m[d]]; });
}

/**
 * Codes: B_RSI, B_MA (dip towards the 200-day line from above), S_MA (below the line), S_HOT (overbought and far above).
 * prev = codes already on. A code that is on needs a wider move to switch off, so a price wobbling on the line does not alert every hour.
 */
function evalSignals(closes, params, prev) {
  var p = Object.assign({}, DEF, params || {}), on = function (c) { return (prev || []).indexOf(c) >= 0; };
  var n = closes.length, price = n ? closes[n - 1] : null;
  if (n < 200) return { status: 'short', price: price, days: n, active: [], reasons: {} };
  for (var i = n - 214 > 1 ? n - 214 : 1; i < n; i++) {
    var r = closes[i] / closes[i - 1]; if (r > 1.8 || r < 0.55) return { status: 'jump', price: price, days: n, active: [], reasons: {} };
  }
  var ma = smaSeries(closes, 200), rs = rsiSeries(closes), m = ma[n - 1], rsi = rs[n - 1], dist = (price / m - 1) * 100;
  var below = 0; for (i = n - 1; i >= 0 && ma[i] !== null && closes[i] < ma[i]; i--) below++;
  var wasHigh = false; for (i = Math.max(0, n - 61); i < n; i++) if (ma[i] !== null && (closes[i] / ma[i] - 1) * 100 > p.near + 3) wasHigh = true;
  var a = [], why = {};
  if (rsi < p.buyRsi + (on('B_RSI') ? 5 : 0)) { a.push('B_RSI'); why.B_RSI = 'RSI ' + rsi.toFixed(0) + ' ต่ำ (เกณฑ์ ' + p.buyRsi + ')'; }
  if (dist >= 0 && dist <= p.near + (on('B_MA') ? 2 : 0) && (wasHigh || on('B_MA'))) { a.push('B_MA'); why.B_MA = 'ย่อลงมาใกล้เส้น 200 วัน (เหนือเส้น ' + dist.toFixed(1) + '%)'; }
  if (dist < (on('S_MA') ? 1 : 0)) { a.push('S_MA'); why.S_MA = dist < 0 ? 'ต่ำกว่าเส้น 200 วัน ' + Math.abs(dist).toFixed(1) + '% (' + below + ' วันทำการ)' : 'เพิ่งกลับมาแตะเส้น 200 วัน'; }
  if (rsi > p.sellRsi - (on('S_HOT') ? 5 : 0) && dist > p.ext - (on('S_HOT') ? 3 : 0)) { a.push('S_HOT'); why.S_HOT = 'RSI ' + rsi.toFixed(0) + ' สูง และเหนือเส้น 200 วัน ' + dist.toFixed(0) + '%'; }
  return { status: 'ok', price: price, days: n, rsi: rsi, ma: m, dist: dist, below: below, active: a, reasons: why };
}

function sideOf(codes) {
  var b = codes.some(function (c) { return c[0] === 'B'; }), s = codes.some(function (c) { return c[0] === 'S'; });
  return b && s ? 'mix' : b ? 'buy' : s ? 'sell' : 'none';
}
function newCodes(active, prev) { return active.filter(function (c) { return (prev || []).indexOf(c) < 0; }); }

// live.time = 'yyyy-MM-dd HH:mm' New York, now = same format. Only a price from today, at most 90 minutes old, may alert.
function isFresh(time, now) {
  if (!time || time.slice(0, 10) !== now.slice(0, 10)) return false;
  var m = function (s) { return +s.slice(11, 13) * 60 + +s.slice(14, 16); }; return m(now) - m(time) <= 90;
}
function marketWindow(dow, hm) { return dow >= 1 && dow <= 5 && hm >= '09:45' && hm <= '17:15'; }   // dow 1..7, Monday = 1

function buildMessage(items) {
  var icon = { buy: '🟢 น่าช้อน', sell: '🔴 น่าพิจารณาขาย', mix: '🟡 สัญญาณขัดกัน' };
  return items.map(function (x) {
    return icon[x.side] + '\n' + x.symbol + ' ' + x.name + '\n' + x.price.toFixed(2) + ' ' + x.ccy + (x.pl === null || x.pl === undefined ? '' : ' (เทียบทุน ' + (x.pl >= 0 ? '+' : '') + x.pl.toFixed(1) + '%)') +
      '\n' + x.reasons.map(function (r) { return '• ' + r; }).join('\n');
  }).join('\n\n') + '\n\nราคาอาจช้า 20 นาที และสัญญาณอาจหายไปก่อนตลาดปิด\n' + APP_URL;
}

// Holdings from Wallet settings. priv = wallet_private, d = wallet_interest_data. Same override rules as Wallet itself.
function walletHoldings(priv, d) {
  priv = priv || {}; d = d || {}; var ov = d.ov || {}, add = d.add || [], del = d.del || [], hold = d.hold || {}, hc = d.holdCcy || {}, own = {}, seen = {}, out = [];
  add.forEach(function (x) { if (x) own[x.a] = x; });
  (priv.interest || []).map(function (s) { return Object.assign({}, s, ov[s.a], own[s.a]); }).concat(add).forEach(function (it) {
    if (!it || !it.a || seen[it.a] || del.indexOf(it.a) >= 0) return; seen[it.a] = true;
    if (it.k !== 'fund') return;
    var h = hold[it.a] !== undefined ? hold[it.a] : (priv.hold || {})[it.a], ccy = hc[it.a] || (priv.holdCcy || {})[it.a] || 'THB';
    (h || []).forEach(function (x) { if (x && x[0]) out.push({ account: it.a, name: String(x[0]), qty: +x[1] || 0, ccy: ccy }); });
  });
  return out;
}

// Company name as a phrase; for funds the ticker, which is what headlines use.
function newsQuery(sym, name) {
  var t = sym.split(':').pop(), n = name.replace(/["()]/g, ' ').replace(/[\s,]+(Inc|Corp|Corporation|Ltd|Limited|Co|Company|Plc|Trust Units|Class [A-Z])\.?(?=\s|$)/gi, '').replace(/\s+/g, ' ').trim();
  return /ETF|Fund|Portfolio|Index|iShares|Vanguard/i.test(name) ? t + ' ETF when:30d' : '"' + n + '" (stock OR shares) when:14d';
}

function validSymbol(s) { return /^((TSE|CVE|NASDAQ|NYSE|NYSEARCA|BATS):)?[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(s); }
function cleanText(s, max) { return String(s === null || s === undefined ? '' : s).replace(/[\u0000-\u001f]/g, ' ').replace(/^[=+\-@\s]+/, '').slice(0, max); }
function cleanParams(p) {
  var lim = { buyRsi: [5, 50], sellRsi: [50, 95], near: [0.5, 15], ext: [5, 150] }, o = {};
  Object.keys(lim).forEach(function (k) { var v = parseFloat((p || {})[k]); if (isFinite(v)) o[k] = Math.min(lim[k][1], Math.max(lim[k][0], v)); });
  return o;
}
function safeEq(a, b) { a = String(a || ''); b = String(b || ''); var r = a.length ^ b.length; for (var i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return r === 0; }

// ===== Sheet =====

function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }
function props_() { return PropertiesService.getScriptProperties(); }
function now_(f) { return Utilities.formatDate(new Date(), TZ, f || 'yyyy-MM-dd HH:mm'); }
function tab_(n) { return ss_().getSheetByName(n) || ss_().insertSheet(n); }

function setup() {
  ss_().setSpreadsheetTimeZone(TZ);
  var l = tab_(T_LIST); if (!l.getLastRow()) l.appendRow(['symbol', 'name', 'ccy', 'walletName', 'cost', 'params', 'active', 'added']);
  var g = tab_(T_LOG); if (!g.getLastRow()) g.appendRow(['time NY', 'symbol', 'side', 'reasons', 'price', 'ccy']);
  g.getRange('A:A').setNumberFormat('@');
  [T_HIST, T_LIVE, T_CACHE].forEach(function (n) { tab_(n).hideSheet(); });
  if (!props_().getProperty('APP_KEY')) props_().setProperty('APP_KEY', Utilities.getUuid().replace(/-/g, ''));
  var k = tab_(T_KEY); k.getRange('A1:A2').setValues([['คัดลอกรหัสในช่อง B1 ไปใส่ในแอพครั้งแรก ห้ามส่งให้ใคร'], ['']]); k.getRange('B1').setValue(props_().getProperty('APP_KEY'));
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'hourly') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('hourly').timeBased().everyHours(1).create();
  rebuild_();
}

function list_() {
  var s = ss_().getSheetByName(T_LIST), n = s ? s.getLastRow() - 1 : 0; if (n < 1) return [];
  return s.getRange(2, 1, n, 8).getValues().map(function (r, i) {
    return { row: i + 2, symbol: String(r[0]), name: String(r[1]), ccy: String(r[2]), walletName: String(r[3]), cost: r[4] === '' ? null : +r[4], params: parse_(r[5], {}), active: parse_(r[6], []) };
  }).filter(function (x) { return x.symbol; });
}
function parse_(s, d) { try { return JSON.parse(s) || d; } catch (e) { return d; } }

// One pair of columns per stock in _hist, one row per stock in _live, in shortlist order.
function rebuild_() {
  var st = list_(), h = tab_(T_HIST), v = tab_(T_LIVE);
  h.clear(); v.clear();
  if (!st.length) return;
  if (h.getMaxColumns() < st.length * 2) h.insertColumnsAfter(h.getMaxColumns(), st.length * 2 - h.getMaxColumns());
  h.getRange(1, 1, h.getMaxRows(), h.getMaxColumns()).setNumberFormat('General');
  st.forEach(function (x, i) {
    h.getRange(1, i * 2 + 1, h.getMaxRows(), 1).setNumberFormat('yyyy-mm-dd hh:mm');
    h.getRange(1, i * 2 + 1).setFormula('=IFERROR(GOOGLEFINANCE("' + x.symbol + '","close",TODAY()-640,TODAY()+1),"")');
  });
  v.getRange(1, 3, st.length, 1).setNumberFormat('yyyy-mm-dd hh:mm');
  v.getRange(1, 1, st.length, 4).setFormulas(st.map(function (x) {
    var f = function (a) { return '=IFERROR(GOOGLEFINANCE("' + x.symbol + '","' + a + '"),"")'; }; return ['="' + x.symbol + '"', f('price'), f('tradetime'), f('changepct')];
  }));
  SpreadsheetApp.flush();
}

function load_(st) {
  if (!st.length) return {};
  var h = tab_(T_HIST), v = tab_(T_LIVE), c = tab_(T_CACHE), out = {}, rows = h.getLastRow();
  var vals = rows > 1 ? h.getRange(1, 1, rows, st.length * 2).getValues() : [], disp = rows > 1 ? h.getRange(1, 1, rows, st.length * 2).getDisplayValues() : [];
  var lv = v.getRange(1, 1, st.length, 4).getValues(), ld = v.getRange(1, 1, st.length, 4).getDisplayValues();
  var cache = {}; if (c.getLastRow()) c.getRange(1, 1, c.getLastRow(), 2).getValues().forEach(function (r) { cache[r[0]] = parse_(r[1], []); });
  var dirty = false;
  st.forEach(function (x, i) {
    var hist = [], live = null;
    for (var r = 1; r < vals.length; r++) { var d = disp[r][i * 2].slice(0, 10), p = vals[r][i * 2 + 1]; if (/^\d{4}-\d\d-\d\d$/.test(d) && typeof p === 'number' && p > 0) hist.push([d, p]); }
    if (String(lv[i][0]) === x.symbol && typeof lv[i][1] === 'number' && lv[i][1] > 0) live = { price: lv[i][1], time: ld[i][2], date: ld[i][2].slice(0, 10), change: typeof lv[i][3] === 'number' ? lv[i][3] : null };
    if (live && !/^\d{4}-\d\d-\d\d \d\d:\d\d/.test(live.time)) live = null;
    // Google's own history is the source; the cache only fills in when Google returns nothing.
    var old = cache[x.symbol] || [], full = mergeLive(hist.length ? hist : old, live);
    if (full.length && (!old.length || full[full.length - 1][0] !== old[old.length - 1][0] || full.length !== old.length)) { cache[x.symbol] = full.slice(-450); dirty = true; }
    out[x.symbol] = { hist: full, live: live };
  });
  if (dirty) {
    var keep = st.filter(function (x) { return cache[x.symbol]; }).map(function (x) { return [x.symbol, JSON.stringify(cache[x.symbol])]; });
    c.clear(); if (keep.length) c.getRange(1, 1, keep.length, 2).setNumberFormat('@').setValues(keep);
  }
  return out;
}

// ===== hourly check =====

function hourly() {
  if (!marketWindow(+Utilities.formatDate(new Date(), TZ, 'u'), now_('HH:mm'))) return;
  check_();
}

function check_() {
  var lock = LockService.getScriptLock(); if (!lock.tryLock(30000)) return { sent: 0, why: 'busy' };
  try {
    var st = list_(), data = load_(st), now = now_(), items = [], save = [];
    if (!lineReady_()) return { sent: 0, why: 'line' };   // nothing is marked as alerted until it can really be sent
    st.forEach(function (x) {
      var d = data[x.symbol]; if (!d || !d.live || !isFresh(d.live.time, now)) return;
      var e = evalSignals(d.hist.map(function (r) { return r[1]; }), x.params, x.active); if (e.status !== 'ok') return;
      var fresh = newCodes(e.active, x.active);
      if (JSON.stringify(e.active) !== JSON.stringify(x.active)) save.push({ row: x.row, symbol: x.symbol, active: e.active, isNew: fresh.length > 0 });
      if (fresh.length) items.push({ symbol: x.symbol, name: x.name, ccy: x.ccy, price: e.price, side: sideOf(e.active), pl: x.cost ? (e.price / x.cost - 1) * 100 : null, reasons: e.active.map(function (k) { return e.reasons[k]; }) });
    });
    var s = tab_(T_LIST), put = function (z) { s.getRange(z.row, 7).setValue(JSON.stringify(z.active)); };
    save.filter(function (z) { return !z.isNew; }).forEach(put);
    if (items.length) {
      line_(buildMessage(items));                          // throws if LINE refuses: not marked, so the next hour tries again
      save.filter(function (z) { return z.isNew; }).forEach(put);
      var g = tab_(T_LOG); items.forEach(function (i) { g.appendRow([now, i.symbol, i.side, i.reasons.join(' / '), i.price, i.ccy]); });
    }
    return { sent: items.length };
  } finally { lock.releaseLock(); }
}

function lineReady_() { return !!(props_().getProperty('LINE_TOKEN') && props_().getProperty('LINE_TO')); }
function line_(text) {
  var r = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + props_().getProperty('LINE_TOKEN') }, payload: JSON.stringify({ to: props_().getProperty('LINE_TO'), messages: [{ type: 'text', text: text.slice(0, 4900) }] }) });
  if (r.getResponseCode() === 401) throw new Error('LINE ไม่รับ Channel access token ใส่ใหม่ในหน้าตั้งค่า');
  if (r.getResponseCode() === 400) throw new Error('LINE ส่งไม่ได้ ตรวจ Your user ID และเช็กว่าเพิ่มบัญชีนั้นเป็นเพื่อนแล้ว (' + (parse_(r.getContentText(), {}).message || '') + ')');
  if (r.getResponseCode() !== 200) throw new Error('LINE ' + r.getResponseCode() + ': ' + (parse_(r.getContentText(), {}).message || ''));
}

// ===== Wallet (read only) =====

function wallet_() {
  var u = props_().getProperty('WALLET_URL'), k = props_().getProperty('WALLET_KEY'); if (!u || !k) return { ready: false, items: [] };
  var r = UrlFetchApp.fetch(u + (u.indexOf('?') < 0 ? '?' : '&') + 'settings=1&key=' + encodeURIComponent(k), { muteHttpExceptions: true }), j = parse_(r.getContentText(), null);
  if (!j || j.role !== 'me' || !j.settings) throw new Error('อ่าน Wallet ไม่ได้ ตรวจลิงก์และรหัส Wallet ในหน้าตั้งค่า');
  var all = parse_(j.settings.json, {}), get = function (n) { var x = all[n]; x = x && x.v !== undefined ? x.v : x; return x ? (typeof x === 'string' ? parse_(x, {}) : x) : {}; };
  return { ready: true, items: walletHoldings(get('wallet_private'), get('wallet_interest_data')) };
}

// ===== extras from the internet =====

function news_(sym, name) {
  var q = newsQuery(sym, name), out = [];
  try {
    var x = UrlFetchApp.fetch('https://news.google.com/rss/search?hl=en-CA&gl=CA&ceid=CA:en&q=' + encodeURIComponent(q), { muteHttpExceptions: true });
    if (x.getResponseCode() === 200) XmlService.parse(x.getContentText()).getRootElement().getChild('channel').getChildren('item').slice(0, 8)   // the 8 most relevant, then newest first
      .forEach(function (i) {
      out.push({ t: i.getChildText('title'), u: i.getChildText('link'), d: new Date(i.getChildText('pubDate')).getTime() });
    });
  } catch (e) { return null; }
  return out.sort(function (a, b) { return b.d - a.d; });
}

function finnhub_(sym) {                 // free tier covers US listings only; TSX gets links in the app instead
  var k = props_().getProperty('FINNHUB_KEY'); if (!k || /^(TSE|CVE):/.test(sym)) return null;
  var t = encodeURIComponent(sym.split(':').pop()), to = Utilities.formatDate(new Date(Date.now() + 120 * 864e5), TZ, 'yyyy-MM-dd');
  var get = function (p) { var r = UrlFetchApp.fetch('https://finnhub.io/api/v1/' + p, { muteHttpExceptions: true, headers: { 'X-Finnhub-Token': k } }); return r.getResponseCode() === 200 ? parse_(r.getContentText(), null) : null; };
  var rec = get('stock/recommendation?symbol=' + t), cal = get('calendar/earnings?from=' + now_('yyyy-MM-dd') + '&to=' + to + '&symbol=' + t);
  var e = cal && cal.earningsCalendar ? cal.earningsCalendar.map(function (x) { return x.date; }).sort()[0] : null;
  return { rec: rec && rec[0] ? { buy: rec[0].buy + rec[0].strongBuy, hold: rec[0].hold, sell: rec[0].sell + rec[0].strongSell, period: rec[0].period } : null, earnings: e || null };
}

// ===== web API =====

function doGet() { return ContentService.createTextOutput('Stock Alert API'); }
function doPost(e) {
  var q = parse_(e && e.postData ? e.postData.contents : '', {}), key = props_().getProperty('APP_KEY'), o;
  if (!key || !safeEq(q.key, key)) o = { error: 'key' };
  else try { o = api_(q); } catch (x) { o = { error: String(x && x.message || x) }; }
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function lookup_(sym) {
  var c = tab_(T_LIVE).getRange('H1:J1'); c.setFormulas([['name', 'price', 'currency'].map(function (a) { return '=IFERROR(GOOGLEFINANCE("' + sym + '","' + a + '"),"")'; })]); SpreadsheetApp.flush();
  var v; for (var i = 0; i < 6; i++) { v = c.getValues()[0]; if (typeof v[1] === 'number' && v[0]) break; Utilities.sleep(700); }
  c.clearContent();
  if (typeof v[1] !== 'number' || !v[0] || /^(#|Loading)/.test(v[0])) throw new Error('หา ' + sym + ' ไม่เจอ ตรวจสัญลักษณ์และตลาดอีกครั้ง');
  return { symbol: sym, name: String(v[0]), price: v[1], ccy: String(v[2] || '') };
}

function locked_(f) { var l = LockService.getScriptLock(); if (!l.tryLock(20000)) throw new Error('ระบบกำลังทำงานอยู่ ลองใหม่อีกครั้ง'); try { return f(); } finally { l.releaseLock(); } }
function find_(sym) { var x = list_().filter(function (s) { return s.symbol === sym; })[0]; if (!x) throw new Error('ไม่มี ' + sym + ' ใน shortlist แล้ว'); return x; }
function cost_(c) { c = parseFloat(c); return isFinite(c) && c > 0 ? c : ''; }

function state_() {
  return locked_(function () {
    var st = list_(), data = load_(st), now = now_();
    var stocks = st.map(function (x) {
      var d = data[x.symbol], e = evalSignals(d.hist.map(function (r) { return r[1]; }), x.params, x.active);
      return { symbol: x.symbol, name: x.name, ccy: x.ccy, walletName: x.walletName, cost: x.cost, params: Object.assign({}, DEF, x.params), status: d.hist.length ? e.status : 'none', days: e.days, price: e.price, rsi: e.rsi, ma: e.ma, dist: e.dist,
        side: sideOf(e.active), reasons: e.active.map(function (k) { return e.reasons[k]; }), change: d.live ? d.live.change : null, time: d.live ? d.live.time : (d.hist.length ? d.hist[d.hist.length - 1][0] : null), fresh: !!(d.live && isFresh(d.live.time, now)) };
    });
    var g = ss_().getSheetByName(T_LOG), n = g ? g.getLastRow() - 1 : 0, from = Math.max(2, n - 98), log = n > 0 ? g.getRange(from, 1, n + 2 - from, 6).getValues().reverse() : [], set = {};
    SECRETS.forEach(function (k) { set[k] = !!props_().getProperty(k); });
    return { now: now, stocks: stocks, alerts: log.map(function (r) { return { time: String(r[0]), symbol: r[1], side: r[2], reasons: r[3], price: +r[4], ccy: r[5] }; }), set: set };
  });
}

// Nothing is saved unless every field typed looks right. Returns what was wrong per field, or what the live check found.
function configProblems(v) {
  var p = {}, t = String(v.LINE_TOKEN || '').trim();
  if (v.WALLET_URL && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(v.WALLET_URL.trim())) p.WALLET_URL = 'ต้องเป็นลิงก์ script.google.com ที่ลงท้ายด้วย /exec';
  if (t && /^[0-9a-f]{32}$/i.test(t)) p.LINE_TOKEN = 'นี่คือ Channel secret ต้องใช้ Channel access token ซึ่งยาวกว่านี้มาก';
  else if (t && (t.length < 100 || /\s/.test(t))) p.LINE_TOKEN = 'สั้นไปหรือมีช่องว่าง Channel access token ยาวเกิน 100 ตัวอักษร';
  if (v.LINE_TO && !/^U[0-9a-f]{32}$/.test(v.LINE_TO.trim())) p.LINE_TO = 'ต้องขึ้นต้นด้วย U ตามด้วยตัวเลขและ a-f อีก 32 ตัว ไม่ใช่ LINE ID ที่ใช้เพิ่มเพื่อน';
  return p;
}
function lineBot_(token) {
  var r = UrlFetchApp.fetch('https://api.line.me/v2/bot/info', { muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + token } });
  return r.getResponseCode() === 200 ? parse_(r.getContentText(), {}).displayName || 'LINE' : null;
}
function saveConfig_(v) {
  var bad = configProblems(v), notes = {}, bot = null;
  if (!bad.LINE_TOKEN && v.LINE_TOKEN && v.LINE_TOKEN.trim() && !(bot = lineBot_(v.LINE_TOKEN.trim()))) bad.LINE_TOKEN = 'LINE ไม่รับ token นี้ กด Issue ใหม่แล้วคัดลอกทั้งเส้นอีกครั้ง';
  SECRETS.forEach(function (n) { if (!bad[n] && typeof v[n] === 'string' && v[n].trim()) props_().setProperty(n, v[n].trim()); });
  if (bot) notes.LINE_TOKEN = 'ต่อกับ ' + bot + ' ได้แล้ว';
  if (v.WALLET_URL || v.WALLET_KEY) try { var w = wallet_(); if (w.ready) notes.WALLET_KEY = 'อ่าน Wallet ได้ ' + w.items.length + ' รายการ'; } catch (e) { bad.WALLET_KEY = e.message; }
  return Object.assign(state_(), { bad: bad, notes: notes });
}

function api_(q) {
  var sym = String(q.symbol || '').trim().toUpperCase();
  if (q.symbol !== undefined && !validSymbol(sym)) throw new Error('สัญลักษณ์ไม่ถูกต้อง');
  switch (q.action) {
    case 'state': return state_();
    case 'wallet': return wallet_();
    case 'lookup': return locked_(function () { return lookup_(sym); });
    case 'add': locked_(function () {
      if (list_().some(function (x) { return x.symbol === sym; })) throw new Error(sym + ' อยู่ใน shortlist แล้ว');
      if (list_().length >= 40) throw new Error('ใส่ได้สูงสุด 40 ตัว');
      var i = lookup_(sym); tab_(T_LIST).appendRow([sym, cleanText(i.name, 80), cleanText(i.ccy, 5), cleanText(q.walletName, 80), cost_(q.cost), JSON.stringify(cleanParams(q.params)), '[]', now_()]); rebuild_(); Utilities.sleep(1500);
    }); return state_();
    case 'update': locked_(function () { var x = find_(sym); tab_(T_LIST).getRange(x.row, 5, 1, 2).setValues([[cost_(q.cost), JSON.stringify(cleanParams(q.params))]]); }); return state_();
    case 'remove': locked_(function () { tab_(T_LIST).deleteRow(find_(sym).row); rebuild_(); }); return state_();
    case 'detail':
      var s = find_(sym), d = load_(list_())[sym].hist, c = d.map(function (r) { return r[1]; }), ma = smaSeries(c, 200), rs = rsiSeries(c), k = Math.max(0, d.length - 252);
      return { dates: d.slice(k).map(function (r) { return r[0]; }), close: c.slice(k), ma: ma.slice(k), rsi: rs.slice(k), news: news_(sym, s.name), fin: finnhub_(sym) };
    case 'config': return saveConfig_(q.values || {});
    case 'testLine': if (!lineReady_()) throw new Error('ยังไม่ได้ใส่รหัส LINE'); line_('✅ Stock Alert ต่อ LINE สำเร็จ\n' + APP_URL); return { ok: true };
    case 'check': return check_();
  }
  throw new Error('unknown action');
}

// Run in the editor to check the live data. Adds three stocks, prints what the app would show, then removes the ones it added.
function selfTest() {
  var t = ['TSE:RY', 'NASDAQ:AAPL', 'TSE:XEQT'], had = list_().map(function (x) { return x.symbol; }), mine = t.filter(function (s) { return had.indexOf(s) < 0; });
  try {
    mine.forEach(function (s) { api_({ action: 'add', symbol: s }); });
    Utilities.sleep(4000);
    var s = state_(); console.log('now ' + s.now);
    s.stocks.filter(function (x) { return t.indexOf(x.symbol) >= 0; }).forEach(function (x) { console.log([x.symbol, x.name, x.ccy, x.status, 'price ' + x.price, 'RSI ' + (x.rsi || 0).toFixed(2), 'MA200 ' + (x.ma || 0).toFixed(2), x.side, x.reasons.join('/'), x.time, 'fresh ' + x.fresh].join(' | ')); });
    t.forEach(function (y) { var d = api_({ action: 'detail', symbol: y }); console.log(y + ' chart days ' + d.close.length + ', 200-day points ' + d.ma.filter(function (v) { return v !== null; }).length + ', news ' + (d.news ? d.news.map(function (n) { return n.t; }).join(' ## ') : 'failed')); });
    try { api_({ action: 'add', symbol: 'TSE:RY' }); console.log('duplicate NOT refused'); } catch (e) { console.log('duplicate refused: ' + e.message); }
    try { api_({ action: 'lookup', symbol: 'TSE:ZZZZQ' }); console.log('bad symbol NOT refused'); } catch (e) { console.log('bad symbol refused: ' + e.message); }
    console.log('check: ' + JSON.stringify(check_()));
  } finally { mine.forEach(function (s) { api_({ action: 'remove', symbol: s }); }); console.log('left in shortlist: ' + list_().length); }
}
