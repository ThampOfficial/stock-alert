// node test.js - checks the signal rules in Code.gs, with a fake Sheet and LINE for the hourly check
const fs = require('fs'), vm = require('vm'), assert = require('assert');
const ctx = { console }; vm.createContext(ctx); vm.runInContext(fs.readFileSync(__dirname + '/Code.gs', 'utf8'), ctx);
const { evalSignals, rsiSeries, smaSeries, mergeLive, isFresh, marketWindow, sideOf, walletHoldings, validSymbol, cleanText, newCodes } = ctx;
const eq = (a, b, m) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, m);
let n = 0; const t = (name, f) => { f(); n++; console.log('ok', name); };
const wave = (k, v) => Array.from({ length: k }, (_, i) => v + (i % 2 ? .3 : -.3)), vote = (e, id) => e.checks.find(c => c.id === id).vote, line = (k, a, b) => Array.from({ length: k }, (_, i) => a + (b - a) * i / (k - 1) + (i % 2 ? .2 : -.2));
t('RSI matches the published Wilder example', () => {   // StockCharts worksheet: first RSI 70.53, then 66.32
  const c = [44.3389, 44.0902, 44.1497, 43.6124, 44.3278, 44.8264, 45.0955, 45.4245, 45.8433, 46.0826, 45.8931, 46.0328, 45.6140, 46.2820, 46.2820, 46.0028];
  const r = rsiSeries(c); assert(Math.abs(r[14] - 70.53) < .05, r[14]); assert(Math.abs(r[15] - 66.32) < .05, r[15]);
});
t('SMA', () => eq(smaSeries([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]));
t('under 200 days gives no signal', () => { const e = evalSignals(wave(150, 10), {}, []); assert.equal(e.status, 'short'); eq(e.active, []); });
t('split-like jump gives no signal', () => assert.equal(evalSignals([...wave(250, 100), ...wave(10, 50)], {}, []).status, 'jump'));
t('MACD and EMA', () => { const e = ctx.emaSeries([1, 2, 3, 4, 5], 3); eq(e, [null, null, 2, 3, 4]); const m = ctx.macdSeries(line(100, 50, 100)); assert(m.macd[99] > 0 && m.signal[99] !== null && m.signal[32] === null && m.signal[33] !== null); });
t('dip in an uptrend = buy', () => { const c = [...line(300, 60, 140), ...line(12, 137, 116)]; const e = evalSignals(c, {}, []); assert(vote(e, 'rsi') === 1 && vote(e, 'high') === 1 && vote(e, 'trend') === 1, JSON.stringify(e)); eq(e.active, ['BUY']); });
t('long fall below both lines = sell side counts, one indicator is not enough', () => { const e = evalSignals(line(320, 140, 80), {}, []); assert(vote(e, 'ma200') === -1 && vote(e, 'trend') === -1); eq(evalSignals(wave(260, 100), {}, []).active, []); });
t('run-up far above the line = sell', () => { const e = evalSignals([...wave(240, 100), ...line(30, 101, 175)], {}, []); assert(vote(e, 'rsi') === -1 && vote(e, 'ma200') === -1, JSON.stringify(e)); assert(e.sell >= 2); });
t('rising up through the line is not a dip', () => { const c = [...wave(230, 100), ...Array.from({ length: 30 }, (_, i) => 80 + i * .7)]; assert.notEqual(vote(evalSignals(c, {}, []), 'ma200'), 1); });
t('a side stays on until two indicators drop out', () => {
  const c = [...line(300, 60, 140), ...line(12, 137, 116)], k = evalSignals(c, {}, []).buy; assert(k >= 3);
  eq(evalSignals(c, { need: k + 1 }, []).active, []); eq(evalSignals(c, { need: k + 1 }, ['BUY']).active, ['BUY']); eq(evalSignals(c, { need: k + 2 }, ['BUY']).active, []);
});
t('sides and settings limits', () => { assert.equal(sideOf(['BUY', 'SELL']), 'mix'); assert.equal(sideOf([]), 'none'); eq(ctx.cleanParams({ need: '1', dip: 'x', ext: 999 }), { need: 3, ext: 150 }); });
t('live price replaces or adds today only', () => { eq(mergeLive([['2026-12-28', 5]], { price: 6, date: '2026-12-29' }), [['2026-12-28', 5], ['2026-12-29', 6]]); eq(mergeLive([['2026-12-28', 5]], { price: 6, date: '2026-12-28' }), [['2026-12-28', 6]]); eq(mergeLive([['2026-12-28', 5]], { price: 6, date: '2026-12-24' }), [['2026-12-28', 5]]); });
t('stale prices never alert', () => { assert(isFresh('2026-12-29 14:45', '2026-12-29 15:11')); assert(!isFresh('2026-12-28 16:00', '2026-12-29 10:00')); assert(!isFresh('2026-12-29 10:00', '2026-12-29 13:00')); assert(!isFresh('', '2026-12-29 13:00')); });
t('market window', () => { assert(marketWindow(2, '10:00')); assert(!marketWindow(6, '10:00')); assert(!marketWindow(2, '08:00')); });
t('wallet: overrides, deletes, kinds', () => {
  const p = { interest: [{ a: 'A', k: 'fund' }, { a: 'B', k: 'fund' }, { a: 'C', k: 'dep' }, { a: 'E', k: 'dep' }], hold: { A: [['RY', 5, 1]], B: [['X', 1, 1]] }, holdCcy: { A: 'CAD' } };
  const d = { del: ['B'], add: [{ a: 'D', k: 'fund' }], ov: { E: { k: 'fund' } }, hold: { D: [['AAPL', 2, 1], ['VTI', 3, 1]], E: [['Z', 1, 1]] }, holdCcy: { D: 'USD' } };
  eq(walletHoldings(p, d).map(x => [x.account, x.name, x.ccy]), [['A', 'RY', 'CAD'], ['E', 'Z', 'THB'], ['D', 'AAPL', 'USD'], ['D', 'VTI', 'USD']]);
});
t('symbols and text are safe to put in a formula cell', () => { assert(validSymbol('TSE:RY') && validSymbol('BRK.B')); assert(!validSymbol('RY","x') && !validSymbol('=A1')); assert.equal(cleanText('=HYPERLINK(1)', 50), 'HYPERLINK(1)'); });

t('news query', () => { assert.equal(ctx.newsQuery('NASDAQ:AAPL', 'Apple Inc'), '"Apple" (stock OR shares OR company) when:14d'); assert.equal(ctx.newsQuery('TSE:XEQT', 'iShares Core Equity ETF Portfolio'), 'XEQT ETF when:30d'); });

t('settings catch the usual LINE mix-ups', () => {
  const p = ctx.configProblems, tok = 'a'.repeat(170) + '=', id = 'U' + 'ab12'.repeat(8);
  eq(p({ LINE_TOKEN: tok, LINE_TO: id, WALLET_URL: 'https://script.google.com/macros/s/AB-c_1/exec' }), {}); eq(p({ LINE_TOKEN: '', LINE_TO: '' }), {});
  assert(/secret/.test(p({ LINE_TOKEN: 'ab12'.repeat(8) }).LINE_TOKEN)); assert(p({ LINE_TOKEN: '1234567890' }).LINE_TOKEN); assert(p({ LINE_TO: 'thamp' }).LINE_TO); assert(p({ WALLET_URL: 'https://x.com' }).WALLET_URL);
});

t('news: junk out, bad flagged, publishers counted', () => {
  const now = 1e12, h = 36e5, mk = (t, ago = 1) => ({ t, s: '', u: 'https://x', d: now - ago * h });
  const raw = [mk('Google sued by states over ad tech - Reuters'), mk('Alphabet faces new antitrust lawsuit from states - Bloomberg'), mk('Alphabet faces new antitrust lawsuit from states - MSN'), mk('Rosen Law Firm reminds Alphabet investors of lawsuit - GlobeNewswire'), mk('Smith Wealth buys shares of Tesla - X'), mk('Alphabet unveils new model for developers - CNBC'), mk('Alphabet probe widens in Europe - FT', 60)];
  const n = ctx.tidyNews(raw, 'NASDAQ:GOOGL', 'Alphabet Inc Class A', now - 14 * 864e5); assert.equal(n.length, 4, JSON.stringify(n)); assert.equal(n.filter(x => x.bad).length, 3);
  assert.equal(ctx.newsAlert(n, now, {}, 0.5), null); const a = ctx.newsAlert(n, now, {}, -3); assert.equal(a.kind, 'คดีหรือการสอบสวน'); assert.equal(a.items.length, 2);
  assert.equal(ctx.newsAlert(n, now, { [a.kind]: now + 1 }, -3), null); assert.equal(ctx.newsAlert(n.slice(0, 1), now, {}, -3), null);
  const ms = ctx.tidyNews(['Hackers breach Microsoft Cloud partner - A News', 'Attackers used stolen credentials to search Microsoft 365 - B News', 'Recap: Microsoft 365 spoofing and Redis hack - C News'].map(x => mk(x)), 'MSFT', 'Microsoft Corp', 0); assert.equal(ms.length, 3); assert.equal(ctx.newsAlert(ms, now, {}, -3), null);
  const go = ctx.tidyNews(['Google says hacker stole Gemini code - Reuters', 'Alphabet discloses breach - CNBC', 'Google says attacker copied code - Bloomberg', 'Google AI code stolen in hack - BBC'].map(x => mk(x)), 'GOOGL', 'Alphabet Inc Class A', 0); assert(ctx.newsAlert(go, now, {}, null)); assert.equal(ctx.newsAlert(go.slice(0, 3), now, {}, null), null); assert.equal(ctx.tidyNews([mk('Makers bought Amazon wood from suppliers fined for records - X')], 'AMZN', 'Amazon.com Inc', 0).length, 0);
  assert.equal(ctx.badKind('Realty Income raises dividend again'), null); assert.equal(ctx.badKind('Royal Bank CFO steps down'), 'ผู้บริหารออก'); assert(ctx.badKind('Nvidia cuts full-year guidance'));
  for (const x of ["S&P cuts Nvidia's credit rating", 'Nvidia Credit Rating Cut as Huang Reveals Emergency Plan', "Nvidia stock plunge: How the scandal unfolded"]) assert.equal(ctx.badKind(x), 'เครดิตหรือการกำกับดูแลบริษัท', x);
  assert(ctx.badKind('Google Says Attacker Copied Code')); assert.equal(ctx.badKind('Microsoft CEO Warns of Growing Global AI Risks'), null); assert.equal(ctx.badKind('Why Alphabet by default wins search'), null);
});

t('names as headlines write them', () => {
  const b = ctx.brand; eq([b('NASDAQ:COST', 'Costco Wholesale Corp'), b('NYSE:DIS', 'Walt Disney Co'), b('TSE:RY', 'Royal Bank of Canada'), b('NASDAQ:MU', 'Micron Technology Inc'), b('NYSE:O', 'Realty Income Corp'), b('NASDAQ:META', 'Meta Platforms Inc')], ['Costco', 'Disney', 'Royal Bank of Canada', 'Micron', 'Realty Income', 'Meta']);
  assert(ctx.mentions('Why Meta stock fell', 'META', 'Meta Platforms Inc')); assert(!ctx.mentions('Metal prices fell', 'META', 'Meta Platforms Inc')); assert(ctx.mentions("Costco's sales jump", 'COST', 'Costco Wholesale Corp'));
});
t('good news', () => {
  const g = ctx.goodKind; for (const x of ['Costco beats quarterly estimates', 'Enbridge raises dividend for 32nd year', 'Micron lifts full-year outlook', 'Visa upgraded to buy at Citi', 'Boeing wins $4B Air Force contract']) assert(g(x), x);
  assert.equal(g('Microsoft rolls out software upgrade'), null); assert.equal(g('Telus stock falls'), null);
  const n = ctx.tidyNews([{ t: 'Costco beats quarterly estimates - Reuters', s: '', u: 'u', d: 2 }, { t: 'Costco sued after it beats estimates - X', s: '', u: 'u', d: 1 }], 'COST', 'Costco Wholesale Corp', 0);
  assert.equal(n.filter(x => x.good).length, 1); assert.equal(n.filter(x => x.bad).length, 1);
});
t('scan list and ranking', () => {
  assert.equal(new Set(ctx.UNIVERSE).size, ctx.UNIVERSE.length); assert(ctx.UNIVERSE.every(x => validSymbol(x))); console.log('   universe', ctx.UNIVERSE.length);
  const r = (symbol, buy, sell, good, bad) => ({ symbol, buy, sell, good: Array(good).fill({}), bad });
  eq(ctx.rankScan([r('A', 3, 0, 3, 0), r('B', 4, 1, 0, 0), r('C', 4, 0, 0, 2), r('D', 4, 0, 1, 0)]).map(x => x.symbol), ['D', 'C', 'B', 'A']);
});

// hourly check end to end
const world = (closes) => {
  const w = { sent: [], state: [], log: [], fail: false, time: '2026-12-29 14:45', ready: true };
  ctx.LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock() { } }) };
  ctx.list_ = () => [{ row: 2, symbol: 'TSE:RY', name: 'Royal Bank', ccy: 'CAD', cost: 100, params: {}, active: w.state }];
  ctx.load_ = () => ({ 'TSE:RY': { hist: w.closes.map(c => ['d', c]), live: { time: w.time } } });
  ctx.now_ = () => '2026-12-29 15:00'; ctx.lineReady_ = () => w.ready;
  ctx.line_ = m => { if (w.fail) throw new Error('LINE 429'); w.sent.push(m); };
  ctx.tab_ = () => ({ getRange: () => ({ setValue: v => { w.state = JSON.parse(v); } }), appendRow: r => w.log.push(r) });
  w.closes = closes; return w;
};
const lo = [...line(300, 60, 140), ...line(12, 137, 116)], hi = wave(312, 100);
t('same signal is sent once, and again after it clears', () => { const w = world(lo); ctx.check_(); ctx.check_(); ctx.check_(); assert.equal(w.sent.length, 1); w.closes = hi; ctx.check_(); assert.equal(w.sent.length, 1); w.closes = lo; ctx.check_(); assert.equal(w.sent.length, 2); assert.equal(w.log.length, 2); });
t('LINE failure is retried next hour, not lost', () => { const w = world(lo); w.fail = true; assert.throws(() => ctx.check_()); assert.equal(w.state.length, 0); w.fail = false; ctx.check_(); assert.equal(w.sent.length, 1); });
t('old price or no LINE sends nothing', () => { let w = world(lo); w.time = '2026-12-28 16:00'; ctx.check_(); assert.equal(w.sent.length, 0); w = world(lo); w.ready = false; ctx.check_(); assert.equal(w.sent.length, 0); eq(w.state, []); });
console.log(n + ' passed'); console.log('---\n' + (() => { const w = world(lo); ctx.check_(); return w.sent[0]; })());
