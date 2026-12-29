/**
 * Stock Alert - backend (Google Apps Script bound to the "Stock Alert" Google Sheet).
 * No holdings, keys or addresses in this file: the repo is public. Secrets live in Script properties:
 *   APP_KEY (made by setup), WALLET_URL, WALLET_KEY, LINE_TOKEN, LINE_TO (typed in the app's settings page).
 * Run setup() once, then deploy as a web app. Signals are fixed chart rules, not investment advice.
 */
var TZ = 'America/New_York';
var DEF = { need: 3, buyRsi: 35, sellRsi: 70, near: 2, ext: 25, dip: 15 };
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

function emaSeries(c, n) {               // starts from a simple average of the first n values
  var out = [], k = 2 / (n + 1), e = 0;
  for (var i = 0; i < c.length; i++) { if (i < n) { e += c[i] / n; out.push(i === n - 1 ? e : null); } else { e = c[i] * k + e * (1 - k); out.push(e); } }
  return out;
}
function macdSeries(c) {                 // 12/26/9 -> {macd, signal}
  var a = emaSeries(c, 12), b = emaSeries(c, 26), m = c.map(function (x, i) { return b[i] === null ? null : a[i] - b[i]; });
  var sg = emaSeries(m.slice(25), 9); return { macd: m, signal: m.map(function (x, i) { return i < 25 ? null : sg[i - 25]; }) };
}

/**
 * At 2 the big-trend vote alone keeps a side on for months, so 3 is the lowest p.need allowed.
 * Six indicators, each votes 1 (dip), -1 (sell) or 0. A side switches on when p.need of them agree, and off again
 * only when it falls to need - 2, so one indicator wobbling does not alert every hour. prev = sides already on ('BUY', 'SELL').
 */
function evalSignals(closes, params, prev) {
  var p = Object.assign({}, DEF, params || {}), n = closes.length, price = n ? closes[n - 1] : null;
  var none = function (st) { return { status: st, price: price, days: n, active: [], checks: [], buy: 0, sell: 0, need: p.need }; };
  if (n < 200) return none('short');
  for (var i = Math.max(1, n - 251); i < n; i++) { var r = closes[i] / closes[i - 1]; if (r > 1.8 || r < 0.55) return none('jump'); }
  var L = n - 1, ma = smaSeries(closes, 200), m = ma[L], m50 = smaSeries(closes, 50)[L], rsi = rsiSeries(closes)[L], dist = (price / m - 1) * 100, ck = [];
  var add = function (id, name, vote, text) { ck.push({ id: id, name: name, vote: vote, text: text }); };

  add('rsi', 'RSI', rsi < p.buyRsi ? 1 : rsi > p.sellRsi ? -1 : 0, rsi.toFixed(0) + (rsi < p.buyRsi ? ' ขายมากเกินไป' : rsi > p.sellRsi ? ' ซื้อมากเกินไป' : ' ปกติ'));

  var w = closes.slice(-20), mid = w.reduce(function (a, b) { return a + b; }, 0) / 20, sd = Math.sqrt(w.reduce(function (a, b) { return a + (b - mid) * (b - mid); }, 0) / 20), lo = mid - 2 * sd, hi = mid + 2 * sd;
  add('boll', 'Bollinger Bands', sd > 0 && price <= lo ? 1 : sd > 0 && price >= hi ? -1 : 0, sd > 0 && price <= lo ? 'หลุดกรอบล่าง' : sd > 0 && price >= hi ? 'ทะลุกรอบบน' : 'อยู่ในกรอบ ' + lo.toFixed(2) + '–' + hi.toFixed(2));

  var mc = macdSeries(closes), up = 0, dn = 0, above = mc.macd[L] > mc.signal[L];
  for (i = L; i > L - 5; i--) { var x = mc.macd[i] - mc.signal[i], y = mc.macd[i - 1] - mc.signal[i - 1]; if (x > 0 && y <= 0 && mc.macd[i] < 0) up = 1; if (x < 0 && y >= 0 && mc.macd[i] > 0) dn = 1; }
  add('macd', 'MACD', up && above ? 1 : dn && !above ? -1 : 0, up && above ? 'เพิ่งตัดขึ้นจากแดนลบ' : dn && !above ? 'เพิ่งตัดลงจากแดนบวก' : above ? 'แรงซื้อนำอยู่' : 'แรงขายนำอยู่');

  add('trend', 'เส้น 50 กับ 200 วัน', m50 > m ? 1 : -1, m50 > m ? 'แนวโน้มใหญ่ขาขึ้น' : 'แนวโน้มใหญ่ขาลง');

  var wasHigh = false; for (i = Math.max(0, n - 61); i < n; i++) if (ma[i] !== null && (closes[i] / ma[i] - 1) * 100 > p.near + 3) wasHigh = true;
  var dv = dist < 0 ? -1 : dist <= p.near && wasHigh ? 1 : dist > p.ext ? -1 : 0;
  add('ma200', 'ราคากับเส้น 200 วัน', dv, dv === 1 ? 'ย่อลงมาใกล้เส้น (เหนือเส้น ' + dist.toFixed(1) + '%)' : dist < 0 ? 'ต่ำกว่าเส้น ' + Math.abs(dist).toFixed(1) + '%' : 'เหนือเส้น ' + dist.toFixed(1) + '%' + (dv ? ' ไกลมาก' : ''));

  var top = Math.max.apply(null, closes.slice(-252)), dd = (1 - price / top) * 100;
  add('high', 'จุดสูงสุด 52 สัปดาห์', dd >= p.dip ? 1 : 0, dd < 0.05 ? 'อยู่ที่จุดสูงสุด' : 'ต่ำกว่าจุดสูงสุด ' + dd.toFixed(1) + '%');

  var buy = ck.filter(function (c) { return c.vote > 0; }).length, sell = ck.filter(function (c) { return c.vote < 0; }).length, a = [];
  var on = function (side, k) { return k >= ((prev || []).indexOf(side) >= 0 ? p.need - 1 : p.need); };
  if (on('BUY', buy)) a.push('BUY'); if (on('SELL', sell)) a.push('SELL');
  return { status: 'ok', price: price, days: n, rsi: rsi, ma: m, dist: dist, active: a, checks: ck, buy: buy, sell: sell, need: p.need };
}

function sideOf(a) { return a.length > 1 ? 'mix' : a[0] === 'BUY' ? 'buy' : a[0] === 'SELL' ? 'sell' : 'none'; }
function scoreOf(e) { return e.active.map(function (a) { return (a === 'BUY' ? 'ช้อน ' + e.buy : 'ขาย ' + e.sell) + ' จาก 6 ตัว'; }).join(', '); }
function newCodes(active, prev) { return active.filter(function (c) { return (prev || []).indexOf(c) < 0; }); }
// The indicators behind the sides that are on, as lines for LINE and the alert history
function reasonsOf(e) {
  var f = function (v) { return e.checks.filter(function (c) { return c.vote === v; }).map(function (c) { return (e.active.length > 1 ? (v > 0 ? 'ช้อน: ' : 'ขาย: ') : '') + c.name + ' ' + c.text; }); };
  return (e.active.indexOf('BUY') >= 0 ? f(1) : []).concat(e.active.indexOf('SELL') >= 0 ? f(-1) : []);
}

// live.time = 'yyyy-MM-dd HH:mm' New York, now = same format. Only a price from today, at most 90 minutes old, may alert.
function isFresh(time, now) {
  if (!time || time.slice(0, 10) !== now.slice(0, 10)) return false;
  var m = function (s) { return +s.slice(11, 13) * 60 + +s.slice(14, 16); }; return m(now) - m(time) <= 90;
}
function marketWindow(dow, hm) { return dow >= 1 && dow <= 5 && hm >= '09:45' && hm <= '17:15'; }   // dow 1..7, Monday = 1

function buildMessage(items) {
  var icon = { buy: '🟢 น่าช้อน', sell: '🔴 น่าพิจารณาขาย', mix: '🟡 สัญญาณขัดกัน' };
  return items.map(function (x) {
    return icon[x.side] + ' (' + x.score + ')\n' + x.symbol + ' ' + x.name + '\n' + x.price.toFixed(2) + ' ' + x.ccy + (x.pl === null || x.pl === undefined ? '' : ' (เทียบทุน ' + (x.pl >= 0 ? '+' : '') + x.pl.toFixed(1) + '%)') +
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

function isFund(name) { return /ETF|Fund|Portfolio|Index|iShares|Vanguard/i.test(name); }
function shortName(name) { return name.replace(/["()]/g, ' ').replace(/[\s,]+(Inc|Corp|Corporation|Ltd|Limited|Co|Company|Plc|Trust Units|Class [A-Z])\.?(?=\s|$)/gi, '').replace(/\.com\b/i, '').replace(/\s+/g, ' ').trim(); }
// The name headlines use: "Costco", not "Costco Wholesale". First word, unless it is short or too common to stand alone.
var BRAND = { META: 'Meta', DIS: 'Disney', AMD: 'AMD', LLY: 'Eli Lilly', SO: 'Southern Company', MRU: 'Metro Inc', LMT: 'Lockheed Martin', UNH: 'UnitedHealth', JPM: 'JPMorgan', NA: 'National Bank of Canada', TMO: 'Thermo Fisher', SPGI: 'S&P Global', NKE: 'Nike', V: 'Visa' };
var COMMON = /^(royal|canadian|bank|national|united|american|general|advanced|applied|first|international|toronto|texas|realty|constellation|rogers|thomson|restaurant|waste|intact|imperial|morgan|wells|southern|metro|booking|automatic|philip|dollar|power|global|great|union|boston|charles|analog|energy|capital|digital|public|western|northern|pacific|atlantic|target|block|square|match)$/i;
function brand(sym, name) {
  var t = sym.split(':').pop(), full = shortName(name), w = full.split(' ')[0];
  return BRAND[t] && !(t === 'NA' && !/national/i.test(name)) ? BRAND[t] : w.length >= 5 && !COMMON.test(w) ? w : full;
}
// Company name as a phrase; for funds the ticker, which is what headlines use.
function newsQuery(sym, name, days) {
  var t = sym.split(':').pop(); days = days || 14;
  return isFund(name) ? t + ' ETF when:' + Math.max(days, 30) + 'd' : '"' + brand(sym, name) + '" (stock OR shares OR company) when:' + days + 'd';
}
// A second search that asks for trouble directly, because the general one is ranked by popularity and can miss it.
function badQuery(sym, name, days) {
  if (isFund(name)) return newsQuery(sym, name, days);
  return '"' + brand(sym, name) + '" (lawsuit OR investigation OR probe OR fraud OR scandal OR "credit rating" OR downgrade OR "cuts guidance" OR "cuts dividend" OR recall OR breach OR hack OR resigns OR "steps down") when:' + (days || 14) + 'd';
}
var ALSO = { GOOGL: 'google', GOOG: 'google', META: 'facebook', RY: 'rbc', TD: 'td bank', BMO: 'bmo', BNS: 'scotiabank', CM: 'cibc', CNR: 'cn rail', CP: 'cpkc', JPM: 'jpmorgan', BRK: 'berkshire', PG: 'p&g', JNJ: 'j&j', XOM: 'exxon', LLY: 'lilly', GS: 'goldman', ATD: 'couche-tard', BN: 'brookfield' };   // other names used in headlines
function mentions(title, sym, name) {
  var t = sym.split(':').pop(), l = title.toLowerCase(), first = shortName(name).toLowerCase(), b = brand(sym, name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return l.indexOf(first) >= 0 || new RegExp('(^|[^A-Za-z])' + b + '(?![A-Za-z])').test(title) || (ALSO[t] && l.indexOf(ALSO[t]) >= 0) || (t.length >= 3 && new RegExp('\\b' + t.replace(/\W/g, '\\$&') + '\\b').test(title)) || new RegExp('[(:]\\s*' + t.replace(/\W/g, '\\$&') + '\\)').test(title);
}
// Law-firm adverts and fund-holding filler flood the feeds and say nothing about the company.
var JUNK = /law firm|\bLLP\b|class action|opportunity to lead|shareholder alert|investor alert|investigation alert|portnoy|\bcrore\b|\bCr\b$|deadline (alert|reminder)|lost money|losses in excess|rosen|pomerantz|levi & korsinsky|bragar|faruqi|glancy|robbins geller|kessler topaz|shares (sold|bought|acquired|purchased) by|(sells|buys|acquires|trims|raises|boosts|lowers|cuts|reduces|increases) (its )?(stock |share )?(position|holdings?|stake) in|has \$[\d.,]+ (million|billion) (stock )?(position|holdings|stake)|amazon (rain ?forest|wood|river|jungle|basin|soy|timber|deforest\w*)|form (4|fwp|424b|6-k|8-k)\b/i;
var BAD = [
  ['เครดิตหรือการกำกับดูแลบริษัท', /\b((cuts?|lowers?|lowered|downgrade[sd]?|slash(es|ed)?) .{0,40}(credit|debt|bond) rating|(credit|debt|bond) rating (is |was )?(cut|lowered|downgraded)|S&P (cuts?|downgrades?)|scandal|accounting (irregularities|error)|restate(s|ment)|internal controls?|bankruptcy|defaults? on|defaulted|delist\w*)\b/i],
  ['คดีหรือการสอบสวน', /\b(lawsuits?|sued|antitrust|investigat\w+|probe[sd]?|fraud|charged with|indict\w*|fined|penalty|subpoena\w*|testif(y|ies|ied)|smuggling)\b/i],
  ['ผลประกอบการหรือแนวโน้มแย่ลง', /\b(miss(es|ed) (estimates|expectations|forecasts?|on)|profit warning|warns (on|of|about) .{0,30}(profit|sales|revenue|earnings|demand|margins?|costs?)|(cuts?|slash(es|ed)|lowers?|lowered|trims|withdraws) (its |full-year |annual |q\d )*(guidance|forecasts?|outlook)|(weak|soft|disappointing) (guidance|outlook|forecast|earnings|results|sales)|(revenue|profit|sales|earnings) (falls?|fell|drops?|dropped|declines?|slumps?|plunges?))\b/i],
  ['ลดหรืองดปันผล', /\b((cuts?|slash(es|ed)?|suspends?|suspended|reduces?|halts?) .{0,20}(dividend|distribution)|(dividend|distribution) (cut|suspension))\b/i],
  ['ผู้บริหารออก', /\b(CEO|CFO|chief executive|chief financial|chairman)\b.{0,40}\b(resign\w*|steps? down|stepping down|quits?|ousted|fired|departs?|departure)\b/i],
  ['สินค้า ระบบ หรือข้อห้ามจากรัฐ', /\b(recalls?|recalled|breach(ed)?|hack(ed|ers?)?|cyber ?attack\w*|attacker|stole|stolen|outages?|banned|export (curbs?|ban|controls?|restrictions?)|safety concerns?)\b/i],
  ['นักวิเคราะห์ลดคำแนะนำ', /\bdowngrade[sd]?\b/i],
  ['หุ้นร่วง', /\b(plunges?|plunged|tumbles?|tumbled|sinks?|slumps?|slumped|crash(es|ed)?|nosedives?|sell-?off)\b/i]
];
var GOOD = [
  ['งบดีกว่าคาดหรือทำสถิติ', /\b((beats?|tops?|topped|exceeds?|crush(es|ed)?) .{0,25}(estimates?|expectations|forecasts?|consensus)|earnings beat|record (revenue|profit|earnings|quarter|sales|results)|(revenue|profit|earnings|sales) (rises?|rose|jump(s|ed)?|surge[sd]?|climb(s|ed)?|soar(s|ed)?|grew))\b/i],
  ['เพิ่มเป้าหมายทั้งปี', /\b(raises?|raised|boosts?|lifts?|lifted|hikes?) .{0,25}(guidance|forecasts?|outlook)\b/i],
  ['เพิ่มปันผลหรือซื้อหุ้นคืน', /\b((raises?|raised|hikes?|hiked|increases?|increased|boosts?|boosted) .{0,25}(dividend|distribution|payout)|dividend (increase|hike|boost)|special dividend|(share|stock) (buyback|repurchase))\b/i],
  ['นักวิเคราะห์เพิ่มคำแนะนำ', /\b(upgraded? (to|by|at)|upgrades .{0,40}to (buy|outperform|overweight|strong buy)|price target (raised|hiked|increased|boosted|lifted)|(raises?|boosts?|lifts?|hikes?) .{0,30}price target)\b/i],
  ['ได้งานหรือได้รับอนุมัติ', /\b((wins?|won|awarded|secures?|lands?) .{0,35}(contract|order|deal)|(FDA|Health Canada) (approves?|approval|clears?|clearance))\b/i]
];
function goodKind(title) { for (var i = 0; i < GOOD.length; i++) if (GOOD[i][1].test(title)) return GOOD[i][0]; return null; }
function badKind(title) { for (var i = 0; i < BAD.length; i++) if (BAD[i][1].test(title)) return BAD[i][0]; return null; }

// Is the company what the headline is about? Hacks must open with its name: "Hackers breach Microsoft partner" is not Microsoft's trouble.
function isSubject(title, kind, sym, name) {
  var t = sym.split(':').pop(), l = title.toLowerCase(), p = [brand(sym, name).toLowerCase(), shortName(name).toLowerCase().split(' ')[0], ALSO[t], t.length >= 3 ? t.toLowerCase() : null].filter(Boolean).map(function (x) { return l.indexOf(x); }).filter(function (i) { return i >= 0; });
  return p.length > 0 && Math.min.apply(null, p) <= (kind.indexOf('สินค้า') === 0 ? 3 : 45);
}
function tidyNews(all, sym, name, since) {
  var seen = {}, fund = isFund(name);
  return all.map(function (n) {
    var k = n.t.lastIndexOf(' - '), t = n.t, s = n.s; if (k > 20) { s = s || t.slice(k + 3); t = t.slice(0, k); } return { t: t.trim(), s: s || 'Yahoo Finance', u: n.u, d: n.d };
  }).filter(function (n) {
    var key = n.t.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60);
    if (!key || seen[key] || n.d < since || JUNK.test(n.t) || (!fund && !mentions(n.t, sym, name))) return false; return seen[key] = true;
  }).map(function (n) { var b = fund ? null : badKind(n.t); if (b) { n.bad = b; n.lead = isSubject(n.t, b, sym, name); } else if (!fund) { b = goodKind(n.t); if (b && isSubject(n.t, b, sym, name)) n.good = b; } return n; }).sort(function (a, b) { return b.d - a.d; });
}

// Worth a LINE message within 36 hours: four publishers on the same serious subject (any subject: five).
// If the share price is down 2% or more, two (three) are enough, so smaller companies with little coverage still get through.
function newsAlert(list, now, quiet, change) {
  var min = typeof change === 'number' && change <= -2 ? 2 : 4;
  var soft = ['นักวิเคราะห์ลดคำแนะนำ', 'หุ้นร่วง'], by = {}, pubs = {}, rec = list.filter(function (n) { return n.bad && n.lead && now - n.d < 36 * 36e5; });
  rec.forEach(function (n) { (by[n.bad] = by[n.bad] || {})[n.s] = 1; pubs[n.s] = 1; });
  var kinds = Object.keys(by).sort(function (a, b) { return (soft.indexOf(a) >= 0) - (soft.indexOf(b) >= 0) || Object.keys(by[b]).length - Object.keys(by[a]).length; });
  var hit = kinds.filter(function (k) { return soft.indexOf(k) < 0 && Object.keys(by[k]).length >= min; })[0] || (Object.keys(pubs).length >= min + 1 ? kinds[0] : null);
  if (!hit || (quiet || {})[hit] > now) return null;
  var it = rec.filter(function (n) { return n.bad === hit; }).concat(rec.filter(function (n) { return n.bad !== hit; })), used = {};
  return { kind: hit, pubs: Object.keys(pubs).length, items: it.filter(function (n) { if (used[n.s]) return false; return used[n.s] = true; }).slice(0, 4) };
}
function buildNewsMessage(list) {
  return list.map(function (x) {
    return '📰 ข่าวเสียที่ควรอ่าน\n' + x.symbol + ' ' + x.name + (x.change === null ? '' : '\nราคาล่าสุด ' + (x.change >= 0 ? '+' : '') + x.change.toFixed(1) + '%') + '\n' + x.kind + '\n' + x.items.map(function (n) { return '• ' + n.t + ' (' + n.s + ')'; }).join('\n');
  }).join('\n\n') + '\n\nคัดจากคำในพาดหัว อาจผิดได้ อ่านข่าวเต็มก่อนตัดสินใจ\n' + APP_URL;
}

function validSymbol(s) { return /^((TSE|CVE|NASDAQ|NYSE|NYSEARCA|BATS):)?[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(s); }
function cleanText(s, max) { return String(s === null || s === undefined ? '' : s).replace(/[\u0000-\u001f]/g, ' ').replace(/^[=+\-@\s]+/, '').slice(0, max); }
function cleanParams(p) {
  var lim = { need: [3, 5], buyRsi: [5, 50], sellRsi: [50, 95], near: [0.5, 15], ext: [5, 150], dip: [5, 70] }, o = {};
  Object.keys(lim).forEach(function (k) { var v = parseFloat((p || {})[k]); if (isFinite(v)) o[k] = Math.min(lim[k][1], Math.max(lim[k][0], v)); }); if (o.need) o.need = Math.round(o.need);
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
  var h = +now_('H'), err = null;
  if (marketWindow(+Utilities.formatDate(new Date(), TZ, 'u'), now_('HH:mm'))) try { check_(); } catch (e) { err = e; }
  if (+Utilities.formatDate(new Date(), TZ, 'u') <= 5 && now_('HH:mm') >= '17:15') try { scan_(false); } catch (e) { err = err || e; }   // once a day after the close
  if (h >= 7 && h <= 21) checkNews_();      // every hour in the daytime, weekends too; each bad subject stays quiet for 5 days after it is sent
  if (err) throw err;
}

function checkNews_() {
  if (!lineReady_()) return { sent: 0, why: 'line' };
  var st = list_().filter(function (x) { return !isFund(x.name); }); if (!st.length) return { sent: 0 };
  var quiet = parse_(props_().getProperty('NEWS_QUIET'), {}), now = Date.now(), out = [], v = tab_(T_LIVE).getDataRange().getValues(), ch = {};
  v.forEach(function (r) { ch[r[0]] = typeof r[3] === 'number' ? r[3] : null; });
  st.forEach(function (x) {
    var a; try { a = newsAlert(news_(x.symbol, x.name, 3) || [], now, quiet[x.symbol], ch[x.symbol]); } catch (e) { console.warn(x.symbol + ' news: ' + e.message); return; }
    if (a) out.push({ symbol: x.symbol, name: x.name, ccy: x.ccy, change: ch[x.symbol] === undefined ? null : ch[x.symbol], kind: a.kind, items: a.items });
  });
  if (!out.length) return { sent: 0 };
  line_(buildNewsMessage(out));                            // throws if LINE refuses, so nothing is marked as sent
  var g = tab_(T_LOG), next = {};
  Object.keys(quiet).forEach(function (s) { Object.keys(quiet[s]).forEach(function (k) { if (quiet[s][k] > now) (next[s] = next[s] || {})[k] = quiet[s][k]; }); });
  out.forEach(function (x) { (next[x.symbol] = next[x.symbol] || {})[x.kind] = now + 5 * 864e5; var p = v.filter(function (r) { return r[0] === x.symbol; })[0]; g.appendRow([now_(), x.symbol, 'news', cleanText(x.kind + ': ' + x.items[0].t, 300), p && typeof p[1] === 'number' ? p[1] : '', x.ccy]); });
  props_().setProperty('NEWS_QUIET', JSON.stringify(next));
  return { sent: out.length };
}
// Run in the editor: prints what the news filter keeps and flags for the shortlist. Sends nothing.
function newsTest() {
  list_().forEach(function (x) { var n = news_(x.symbol, x.name, 14) || [], a = newsAlert(n, Date.now(), {}, null);
    console.log(x.symbol + ' kept ' + n.length + ', publishers ' + Object.keys(n.reduce(function (o, i) { o[i.s] = 1; return o; }, {})).length + ', alert now: ' + (a ? a.kind : 'no') + '\nBAD ' + n.filter(function (i) { return i.bad; }).map(function (i) { return '[' + i.bad + '] ' + i.t + ' (' + i.s + ')'; }).join('\nBAD ') + '\nOK ' + n.filter(function (i) { return !i.bad; }).slice(0, 8).map(function (i) { return i.t; }).join('\nOK ')); });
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
      if (fresh.length) items.push({ symbol: x.symbol, name: x.name, ccy: x.ccy, price: e.price, side: sideOf(e.active), pl: x.cost ? (e.price / x.cost - 1) * 100 : null, score: scoreOf(e), reasons: reasonsOf(e) });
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

// Google News (many publishers) and Yahoo Finance's own feed for the ticker, merged. null = neither could be read.
function news_(sym, name, days) {
  var t = sym.split(':').pop(), y = t.replace(/\./g, '-') + (/^TSE:/.test(sym) ? '.TO' : /^CVE:/.test(sym) ? '.V' : ''), all = [], ok = 0;
  var rs = UrlFetchApp.fetchAll([
    { url: 'https://news.google.com/rss/search?hl=en-CA&gl=CA&ceid=CA:en&q=' + encodeURIComponent(newsQuery(sym, name, days)), muteHttpExceptions: true },
    { url: 'https://news.google.com/rss/search?hl=en-CA&gl=CA&ceid=CA:en&q=' + encodeURIComponent(badQuery(sym, name, days)), muteHttpExceptions: true },
    { url: 'https://feeds.finance.yahoo.com/rss/2.0/headline?region=CA&lang=en-CA&s=' + encodeURIComponent(y), muteHttpExceptions: true }]);
  rs.forEach(function (r) {
    if (r.getResponseCode() !== 200) return;
    try {
      XmlService.parse(r.getContentText()).getRootElement().getChild('channel').getChildren('item').slice(0, 60).forEach(function (i) {
        all.push({ t: i.getChildText('title') || '', s: i.getChildText('source') || '', u: i.getChildText('link') || '', d: new Date(i.getChildText('pubDate')).getTime() || 0 });
      }); ok++;
    } catch (e) { console.warn(sym + ' news: ' + e.message); }
  });
  return ok ? tidyNews(all, sym, name, Date.now() - (days || 14) * 864e5) : null;
}

function finnhub_(sym) {                 // free tier covers US listings only; TSX gets links in the app instead
  var k = props_().getProperty('FINNHUB_KEY'); if (!k || /^(TSE|CVE):/.test(sym)) return null;
  var t = encodeURIComponent(sym.split(':').pop()), to = Utilities.formatDate(new Date(Date.now() + 120 * 864e5), TZ, 'yyyy-MM-dd');
  var get = function (p) { var r = UrlFetchApp.fetch('https://finnhub.io/api/v1/' + p, { muteHttpExceptions: true, headers: { 'X-Finnhub-Token': k } }); return r.getResponseCode() === 200 ? parse_(r.getContentText(), null) : null; };
  var rec = get('stock/recommendation?symbol=' + t), cal = get('calendar/earnings?from=' + now_('yyyy-MM-dd') + '&to=' + to + '&symbol=' + t);
  var e = cal && cal.earningsCalendar ? cal.earningsCalendar.map(function (x) { return x.date; }).sort()[0] : null;
  return { rec: rec && rec[0] ? { buy: rec[0].buy + rec[0].strongBuy, hold: rec[0].hold, sell: rec[0].sell + rec[0].strongSell, period: rec[0].period } : null, earnings: e || null };
}

// ===== daily scan of large companies and popular ETFs, for the "น่าเข้า" page =====

var SCAN_MIN = 3, T_SCAN = 'Scan', T_SCANW = '_scanwork';
var UNIVERSE = ('NASDAQ:AAPL NASDAQ:MSFT NASDAQ:GOOGL NASDAQ:AMZN NASDAQ:NVDA NASDAQ:META NASDAQ:AVGO NASDAQ:TSLA NASDAQ:COST NASDAQ:NFLX NASDAQ:AMD NASDAQ:ADBE NASDAQ:PEP NASDAQ:CSCO NASDAQ:INTC NASDAQ:QCOM NASDAQ:TXN NASDAQ:INTU NASDAQ:AMGN NASDAQ:ISRG NASDAQ:BKNG NASDAQ:AMAT NASDAQ:SBUX NASDAQ:GILD NASDAQ:ADP NASDAQ:MU NASDAQ:LRCX NASDAQ:VRTX NASDAQ:PANW NASDAQ:MDLZ NASDAQ:PYPL NASDAQ:SNPS NASDAQ:CDNS NASDAQ:CRWD NASDAQ:MRVL NASDAQ:REGN NASDAQ:CMCSA NASDAQ:TMUS NASDAQ:HON ' +
  'NYSE:JPM NYSE:V NYSE:MA NYSE:LLY NYSE:UNH NYSE:XOM NYSE:JNJ NYSE:PG NYSE:HD NYSE:KO NYSE:ABBV NYSE:MRK NYSE:BAC NYSE:CVX NYSE:CRM NYSE:ORCL NYSE:MCD NYSE:ABT NYSE:TMO NYSE:DIS NYSE:WFC NYSE:GS NYSE:MS NYSE:AXP NYSE:BLK NYSE:CAT NYSE:DE NYSE:GE NYSE:BA NYSE:RTX NYSE:LMT NYSE:UPS NYSE:NKE NYSE:LOW NYSE:T NYSE:VZ NYSE:PFE NYSE:BMY NYSE:DHR NYSE:SPGI NYSE:NOW NYSE:UBER NYSE:IBM NYSE:PLD NYSE:O NYSE:AMT NYSE:NEE NYSE:DUK NYSE:SO NYSE:COP NYSE:PM NYSE:CB NYSE:SHW NASDAQ:LIN NYSE:TJX ' +
  'TSE:RY TSE:TD TSE:BMO TSE:BNS TSE:CM TSE:NA TSE:MFC TSE:SLF TSE:GWO TSE:IFC TSE:BN TSE:BAM TSE:ENB TSE:TRP TSE:CNQ TSE:SU TSE:CVE TSE:IMO TSE:PPL TSE:FTS TSE:EMA TSE:H TSE:BCE TSE:T TSE:RCI.B TSE:CNR TSE:CP TSE:SHOP TSE:CSU TSE:ATD TSE:L TSE:DOL TSE:MRU TSE:WCN TSE:TRI TSE:NTR TSE:ABX TSE:AEM TSE:WPM TSE:FNV TSE:QSR TSE:MG TSE:WSP TSE:GIB.A TSE:TFII ' +
  'TSE:XIU TSE:XIC TSE:VFV TSE:XEQT TSE:VEQT TSE:VDY TSE:XEI TSE:ZEB TSE:ZSP TSE:XQQ NYSEARCA:VOO NYSEARCA:VTI NASDAQ:QQQ NYSEARCA:SCHD NYSEARCA:VYM NYSEARCA:IWM').split(' ');

// Best first: more dip votes, fewer sell votes, then good news over bad.
function rankScan(rows) {
  return rows.slice().sort(function (a, b) { return b.buy - a.buy || a.sell - b.sell || (b.good.length - b.bad) - (a.good.length - a.bad) || (a.symbol < b.symbol ? -1 : 1); });
}

function scanBatch_(syms) {
  var w = tab_(T_SCANW), n = syms.length; w.clear();
  if (w.getMaxColumns() < n * 2) w.insertColumnsAfter(w.getMaxColumns(), n * 2 - w.getMaxColumns());
  syms.forEach(function (x, i) { w.getRange(6, i * 2 + 1, w.getMaxRows() - 5, 1).setNumberFormat('yyyy-mm-dd hh:mm'); });
  w.getRange(2, 1, 1, n * 2).setNumberFormat('yyyy-mm-dd hh:mm');
  var f = function (x, a) { return '=IFERROR(GOOGLEFINANCE("' + x + '","' + a + '"),"")'; }, top = [[], [], [], []], hist = [];
  syms.forEach(function (x) { top[0].push(f(x, 'price'), ''); top[1].push(f(x, 'tradetime'), ''); top[2].push(f(x, 'name'), ''); top[3].push(f(x, 'currency'), ''); hist.push('=IFERROR(GOOGLEFINANCE("' + x + '","close",TODAY()-640,TODAY()+1),"")', ''); });
  w.getRange(1, 1, 4, n * 2).setFormulas(top); w.getRange(6, 1, 1, n * 2).setFormulas([hist]); SpreadsheetApp.flush();
  var v, d; for (var t = 0; t < 8; t++) { v = w.getDataRange().getValues(); if (syms.filter(function (x, i) { return typeof v[0][i * 2] === 'number' && v.length > 200; }).length >= n * 0.9) break; Utilities.sleep(1500); SpreadsheetApp.flush(); }
  d = w.getDataRange().getDisplayValues();
  return syms.map(function (x, i) {
    var h = [], c = i * 2; for (var r = 6; r < v.length; r++) if (/^\d{4}-\d\d-\d\d/.test(d[r][c]) && typeof v[r][c + 1] === 'number' && v[r][c + 1] > 0) h.push([d[r][c].slice(0, 10), v[r][c + 1]]);
    var live = typeof v[0][c] === 'number' && /^\d{4}-\d\d-\d\d/.test(d[1][c]) ? { price: v[0][c], date: d[1][c].slice(0, 10) } : null, m = mergeLive(h, live), e = evalSignals(m.map(function (q) { return q[1]; }), {}, []);
    return { symbol: x, name: cleanText(v[2][c], 80), ccy: cleanText(v[3][c], 5), status: e.status, price: e.price, buy: e.buy, sell: e.sell, checks: e.checks, date: m.length ? m[m.length - 1][0] : '' };
  });
}

// Works in slices so it never hits the six-minute limit; whatever is left continues at the next hourly run.
function scan_(force) {
  var P = props_(), st = parse_(P.getProperty('SCAN'), {}), day = now_('yyyy-MM-dd'), t0 = Date.now();
  if (force || st.day !== day) st = { day: day, i: 0, ok: 0, rows: [], news: 0 };
  if (st.done) return st;
  var w = tab_(T_SCAN), work = st.i ? parse_(w.getRange('B1').getValue(), []) : [];
  while (st.i < UNIVERSE.length && Date.now() - t0 < 170000) {
    var got = scanBatch_(UNIVERSE.slice(st.i, st.i + 20)); st.i += 20; st.ok += got.filter(function (x) { return x.status === 'ok'; }).length;
    var miss = got.filter(function (x) { return x.status !== 'ok'; }); if (miss.length) console.warn('scan skipped: ' + miss.map(function (x) { return x.symbol + ' ' + x.status; }).join(', '));
    work = work.concat(got.filter(function (x) { return x.status === 'ok' && x.buy >= SCAN_MIN; }).map(function (x) { x.votes = x.checks.map(function (c) { return [c.id, c.vote, c.text]; }); delete x.checks; delete x.status; x.good = []; x.bad = 0; return x; }));
  }
  if (st.i >= UNIVERSE.length) {
    work = rankScan(work);
    for (; st.news < Math.min(work.length, 30) && Date.now() - t0 < 230000; st.news++) {
      var x = work[st.news], nw = []; try { nw = news_(x.symbol, x.name, 14) || []; } catch (e) { console.warn(x.symbol + ' news: ' + e.message); }
      x.good = nw.filter(function (n) { return n.good; }).slice(0, 3).map(function (n) { return { t: n.t.slice(0, 160), s: n.s.slice(0, 40), u: n.u.length < 900 ? n.u : '', k: n.good }; }); x.bad = nw.filter(function (n) { return n.bad && n.lead; }).length;
    }
    if (st.news >= Math.min(work.length, 30)) { st.done = true; tab_(T_SCANW).clear(); }
  }
  // B1 = work in progress, B2 = last finished scan (what the app shows). One cell holds 50,000 characters, so long links go first.
  var fit = function (a) { var j = JSON.stringify(a); if (j.length > 48000) j = JSON.stringify(a.map(function (r) { return Object.assign({}, r, { good: r.good.map(function (g) { return { t: g.t, s: g.s, u: '', k: g.k }; }) }); })); while (j.length > 48000) { a = a.slice(0, -5); j = JSON.stringify(a); } return j; };
  w.getRange('A1:B2').setNumberFormat('@'); w.getRange('A1:B1').setValues([['working ' + day, fit(work)]]);
  if (st.done) { w.getRange('A2:B2').setValues([[JSON.stringify({ time: now_(), checked: st.ok, of: UNIVERSE.length }), fit(rankScan(work))]]); w.getRange('A1:B1').clearContent(); }
  w.hideSheet(); tab_(T_SCANW).hideSheet(); delete st.rows; P.setProperty('SCAN', JSON.stringify(st)); return st;
}
function scanNow() { var s = scan_(true); console.log('SCAN ' + JSON.stringify(s)); }
function scanMore() { var s = scan_(false); console.log('SCAN ' + JSON.stringify(s)); }
function scanResult_() {
  var w = ss_().getSheetByName(T_SCAN); if (!w || !w.getRange('B2').getValue()) return { rows: null };
  return Object.assign(parse_(w.getRange('A2').getValue(), {}), { rows: parse_(w.getRange('B2').getValue(), []) });
}

// ===== web API =====

function doGet() { return ContentService.createTextOutput('Stock Alert API'); }
function doPost(e) {
  var q = parse_(e && e.postData ? e.postData.contents : '', {}), key = props_().getProperty('APP_KEY'), o;
  if (!key || !safeEq(q.key, key)) o = { error: 'key' };
  else try { o = api_(q); } catch (x) { o = { error: String(x && x.message || x) }; }
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function newsTop_(sym, name) { try { var n = news_(sym, name, 14); return n && n.filter(function (x) { return x.bad; }).slice(0, 10).concat(n.filter(function (x) { return !x.bad; }).slice(0, 15)).sort(function (a, b) { return b.d - a.d; }); } catch (e) { return null; } }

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
        side: sideOf(e.active), checks: e.checks, buy: e.buy, sell: e.sell, need: e.need, change: d.live ? d.live.change : null, time: d.live ? d.live.time : (d.hist.length ? d.hist[d.hist.length - 1][0] : null), fresh: !!(d.live && isFresh(d.live.time, now)) };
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
    case 'scan': return scanResult_();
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
      return { dates: d.slice(k).map(function (r) { return r[0]; }), close: c.slice(k), ma: ma.slice(k), rsi: rs.slice(k), news: newsTop_(sym, s.name), fin: finnhub_(sym) };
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
    s.stocks.filter(function (x) { return t.indexOf(x.symbol) >= 0; }).forEach(function (x) { console.log([x.symbol, x.name, x.ccy, x.status, 'price ' + x.price, 'RSI ' + (x.rsi || 0).toFixed(2), 'MA200 ' + (x.ma || 0).toFixed(2), x.side, 'buy ' + x.buy + ' sell ' + x.sell, x.checks.map(function (c) { return c.name + ':' + c.vote; }).join(','), x.time, 'fresh ' + x.fresh].join(' | ')); });
    t.forEach(function (y) { var d = api_({ action: 'detail', symbol: y }); console.log(y + ' chart days ' + d.close.length + ', 200-day points ' + d.ma.filter(function (v) { return v !== null; }).length + ', news ' + (d.news ? d.news.map(function (n) { return n.t; }).join(' ## ') : 'failed')); });
    try { api_({ action: 'add', symbol: 'TSE:RY' }); console.log('duplicate NOT refused'); } catch (e) { console.log('duplicate refused: ' + e.message); }
    try { api_({ action: 'lookup', symbol: 'TSE:ZZZZQ' }); console.log('bad symbol NOT refused'); } catch (e) { console.log('bad symbol refused: ' + e.message); }
    console.log('check: ' + JSON.stringify(check_()));
  } finally { mine.forEach(function (s) { api_({ action: 'remove', symbol: s }); }); console.log('left in shortlist: ' + list_().length); }
}
