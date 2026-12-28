// Han River Steady Crypto — live spot bot for predicted-crypto-week-02.
// Paper markets on https://api.predicted.gg; agent key only from CT_API_KEY
// in the local environment, never committed. Every race order is tagged
// client_order_id = mf1.<commit8>.<n> with a persisted counter.
//
// Race: 2026-12-28T21:54:00Z to 2027-01-04T21:54:00Z, scored by annualized
// MPPM(gamma=10) over eight UTC day splits (first/last partial), paid places
// need MPPM > 0, at least 10 crypto fills, >=80% tagged accepted orders, no
// out-of-class fills, no liquidation. Strategy, deliberately small:
//   * Spot only (no perps: no funding, no liquidation risk), long only.
//   * Rank 14 liquid names by Kraken hourly relative strength
//     (0.45*4h + 0.35*12h + 0.20*24h return), buy the top 10 at 2.5% of
//     equity each (25% gross cap), scaled 0.5-1.0 by market breadth
//     (share of names up over 4h). One order is ~2.5% of equity, far under
//     the 25% single-order gate. Entry alone targets 10 real fills; if any
//     order is refused or unfilled, the bot tops up from the next ranked
//     names / small adds until fill records (not acceptances) reach 12.
//   * Hold with brakes checked every 5 minutes: flatten and lock at +1.2%
//     equity (take-profit), flatten at -0.7% (stop-loss), trailing lock
//     arms at +0.6% and fires on a 0.35% give-back from peak, cut any name
//     down 5% from average cost. Once flattened by a brake the bot stays
//     flat: remaining splits score par instead of gambling the result.
//   * Light rotation every 36 hours: at most two swaps, selling a held name
//     whose strength score turned negative for the strongest unheld name,
//     only while equity is between $99,500 and $100,600 (no churn near the
//     profit lock or after damage).
//   * Flatten everything from 2027-01-04T20:30:00Z, well before the
//     21:54Z deadline, then mark done.
//   * Restart-safe: counter, entries, peak, flags persist in the state
//     file; a heartbeat file is touched every loop for the supervisor
//     watchdog (node/supervisor.mjs), which restarts a stale/dead bot
//     with a duplicate-process guard.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.BOT_STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const HEARTBEAT_FILE = process.env.BOT_HEARTBEAT_FILE || new URL('./bot-heartbeat.txt', import.meta.url).pathname;
const DEADLINE_MS = Date.parse('2027-01-04T21:54:00Z');
const FINAL_FLATTEN_MS = Date.parse('2027-01-04T20:30:00Z');
const UNIVERSE = {
  'BTC-USD': 'XBTUSD', 'ETH-USD': 'ETHUSD', 'SOL-USD': 'SOLUSD',
  'XRP-USD': 'XRPUSD', 'LINK-USD': 'LINKUSD', 'DOGE-USD': 'XDGUSD',
  'AVAX-USD': 'AVAXUSD', 'LTC-USD': 'LTCUSD', 'NEAR-USD': 'NEARUSD',
  'SUI-USD': 'SUIUSD', 'ADA-USD': 'ADAUSD', 'UNI-USD': 'UNIUSD',
  'AAVE-USD': 'AAVEUSD', 'XMR-USD': 'XMRUSD',
};
const BASKET_SIZE = 10;
const PER_SYMBOL_FRAC = 0.025;
const TAKE_PROFIT = 0.012;
const STOP_LOSS = -0.007;
const TRAIL_ARM = 0.006;
const TRAIL_GIVEBACK = 0.0035;
const SYMBOL_STOP = -0.05;
const REBALANCE_MS = 36 * 3600_000;
const FILL_TARGET = 12;

if (!KEY) { console.error('CT_API_KEY is required (local environment only)'); process.exit(1); }
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) { console.error('RACE_COMMIT8 must be 8 hex chars'); process.exit(1); }

function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (x) => Number(x.toFixed(2));

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh */ }
  }
  return {
    seq: 0, orders: [], entered: false, entries: {}, startEquity: null,
    peakEquity: null, lastRebalanceAt: null, done: false, doneReason: null,
  };
}
function saveState(state) { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }
function heartbeat() {
  try { writeFileSync(HEARTBEAT_FILE, new Date().toISOString()); } catch { /* log still flows */ }
}

async function api(method, path, body, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(BASE + path, {
        method,
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 300) }; }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 300)}`);
      return data;
    } catch (err) {
      lastErr = err;
      if (method !== 'GET') throw err; // never blind-retry an order POST
      await sleep(2000 * (i + 1));
    }
  }
  throw lastErr;
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState(state); // persist counter before sending: ids never reused
  try {
    const accepted = await api('POST', '/v1/orders', {
      client_order_id: clientOrderId, asset_class: 'crypto', time_in_force: 'gtc', ...order,
    }, 1);
    const record = {
      clientOrderId, symbol: order.symbol, side: order.side,
      notional: order.notional ?? null, qty: order.qty ?? null,
      orderId: accepted.order?.id, status: accepted.order?.status,
      filledQty: accepted.order?.filled_qty ?? null, at: new Date().toISOString(),
    };
    state.orders.push(record); saveState(state);
    log('order', record);
    return accepted;
  } catch (err) {
    log('order_failed', { clientOrderId, ...order, error: String(err.message || err) });
    return null;
  }
}

async function hourlyCloses(krakenPair) {
  const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${krakenPair}&interval=60`,
    { headers: { 'user-agent': 'han-river-steady-crypto/1.0' } });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status} for ${krakenPair}`);
  const doc = await res.json();
  const series = Object.entries(doc.result ?? {}).find(([k]) => k !== 'last')?.[1];
  if (!series?.length) throw new Error(`No Kraken candles for ${krakenPair}`);
  return series.map((c) => Number(c[4]));
}
function pctReturn(closes, hours) {
  if (closes.length <= hours) return 0;
  return closes[closes.length - 1] / closes[closes.length - 1 - hours] - 1;
}
async function rankUniverse() {
  const rows = [];
  for (const [symbol, pair] of Object.entries(UNIVERSE)) {
    try {
      const closes = await hourlyCloses(pair);
      const r4 = pctReturn(closes, 4);
      rows.push({
        symbol, price: closes[closes.length - 1], r4,
        score: 0.45 * r4 + 0.35 * pctReturn(closes, 12) + 0.20 * pctReturn(closes, 24),
      });
    } catch (err) { log('rank_skip', { symbol, error: String(err.message || err) }); }
    await sleep(350);
  }
  return rows.sort((a, b) => b.score - a.score);
}

async function positions() {
  const doc = await api('GET', '/v1/positions');
  return (doc.items || []).filter((p) => Number(p.qty ?? p.quantity ?? 0) !== 0);
}
async function cryptoFills() {
  const fills = await api('GET', '/v1/fills?limit=200');
  const items = fills.items || fills.fills || [];
  return items.filter((f) => f.asset_class === 'crypto').length;
}

async function entry(state, equity) {
  const ranked = await rankUniverse();
  if (ranked.length < BASKET_SIZE) throw new Error(`thin ranking: ${ranked.length}`);
  const breadth = ranked.filter((r) => r.r4 > 0).length / ranked.length;
  const scale = breadth >= 0.5 ? 1 : breadth >= 0.3 ? 0.75 : 0.5;
  const notional = (equity * PER_SYMBOL_FRAC * scale).toFixed(2);
  log('entry_plan', {
    equity: round2(equity), breadth: Number(breadth.toFixed(2)), scale, notional,
    ranking: ranked.map((r) => `${r.symbol}:${(r.score * 100).toFixed(2)}%`),
  });
  let placed = 0;
  for (const row of ranked) {
    if (placed >= BASKET_SIZE) break;
    const ok = await placeOrder(state, { symbol: row.symbol, side: 'buy', type: 'market', notional });
    if (ok) { placed += 1; state.entries[row.symbol] = row.price; saveState(state); }
    await sleep(600);
  }
  state.entered = true;
  state.lastRebalanceAt = new Date().toISOString();
  saveState(state);
  await topUpFills(state, ranked);
}

async function topUpFills(state, ranked) {
  await sleep(4000);
  let fills = await cryptoFills().catch(() => null);
  log('fills_after_entry', { cryptoFills: fills, target: FILL_TARGET });
  let guard = 0;
  while (fills !== null && fills < FILL_TARGET && guard < 6) {
    guard += 1;
    const held = new Set((await positions()).map((p) => p.symbol));
    const candidate = (ranked || []).find((r) => !held.has(r.symbol))
      || (ranked || [])[guard % Math.max(1, (ranked || []).length)];
    if (!candidate) break;
    const ok = await placeOrder(state, {
      symbol: candidate.symbol, side: 'buy', type: 'market', notional: '500.00',
    });
    if (!ok) break;
    await sleep(3000);
    fills = await cryptoFills().catch(() => fills);
    log('fills_topup', { cryptoFills: fills, guard });
  }
}

async function flatten(state, reason) {
  const open = await positions();
  log('flatten', { reason, open: open.map((p) => p.symbol) });
  for (const p of open) {
    const qty = Math.abs(Number(p.qty ?? p.quantity));
    await placeOrder(state, {
      symbol: p.symbol, side: Number(p.qty ?? p.quantity) > 0 ? 'sell' : 'buy',
      type: 'market', qty: qty.toFixed(8),
    });
    await sleep(600);
  }
  await sleep(4000);
  const left = (await positions()).length;
  const account = await api('GET', '/v1/account');
  log('flatten_done', {
    reason, positionsLeft: left, equity: account.equity,
    cryptoFills: await cryptoFills().catch(() => null),
  });
  return left;
}

async function rebalance(state, equity) {
  if (equity < 99500 || equity > 100600) {
    log('rebalance_skipped_equity', { equity: round2(equity) });
    state.lastRebalanceAt = new Date().toISOString(); saveState(state);
    return;
  }
  const ranked = await rankUniverse();
  const scoreOf = Object.fromEntries(ranked.map((r) => [r.symbol, r.score]));
  const open = await positions();
  const held = new Set(open.map((p) => p.symbol));
  const weak = open
    .filter((p) => (scoreOf[p.symbol] ?? 0) < 0)
    .sort((a, b) => (scoreOf[a.symbol] ?? 0) - (scoreOf[b.symbol] ?? 0))
    .slice(0, 2);
  const strong = ranked.filter((r) => !held.has(r.symbol) && r.score > 0);
  log('rebalance_plan', {
    equity: round2(equity),
    weak: weak.map((p) => p.symbol), strong: strong.slice(0, 2).map((r) => r.symbol),
  });
  for (let i = 0; i < weak.length && i < strong.length; i++) {
    const p = weak[i];
    const qty = Math.abs(Number(p.qty ?? p.quantity));
    const sold = await placeOrder(state, {
      symbol: p.symbol, side: 'sell', type: 'market', qty: qty.toFixed(8),
    });
    if (sold) {
      await sleep(800);
      await placeOrder(state, {
        symbol: strong[i].symbol, side: 'buy', type: 'market',
        notional: (equity * PER_SYMBOL_FRAC * 0.8).toFixed(2),
      });
    }
    await sleep(600);
  }
  state.lastRebalanceAt = new Date().toISOString(); saveState(state);
}

async function main() {
  const state = loadState();
  log('start', { commit8: COMMIT8, resumedSeq: state.seq, entered: state.entered, done: state.done });
  if (state.done) { log('already_done', { reason: state.doneReason }); return; }
  for (;;) {
    heartbeat();
    try {
      const account = await api('GET', '/v1/account');
      const equity = Number(account.equity);
      if (state.startEquity === null) state.startEquity = equity;
      state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
      saveState(state);
      const ret = equity / state.startEquity - 1;
      const giveback = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;
      log('heartbeat', {
        equity: round2(equity), retPct: Number((ret * 100).toFixed(3)),
        peakEquity: round2(state.peakEquity), entered: state.entered,
        orders: state.orders.length,
        hoursToDeadline: Number(((DEADLINE_MS - Date.now()) / 3600_000).toFixed(2)),
      });

      if (Date.now() >= FINAL_FLATTEN_MS) {
        const left = await flatten(state, 'deadline_flatten');
        if (left === 0 || Date.now() >= DEADLINE_MS - 10 * 60_000) {
          const final = await api('GET', '/v1/account');
          state.done = true; state.doneReason = 'deadline_flatten'; saveState(state);
          log('all_done', { equity: final.equity, cryptoFills: await cryptoFills().catch(() => null) });
          return;
        }
      } else if (!state.entered) {
        await entry(state, equity);
      } else if (ret >= TAKE_PROFIT || ret <= STOP_LOSS
        || (state.peakEquity / state.startEquity - 1 >= TRAIL_ARM && giveback >= TRAIL_GIVEBACK)) {
        const reason = ret >= TAKE_PROFIT ? 'take_profit'
          : ret <= STOP_LOSS ? 'stop_loss' : 'trailing_lock';
        const left = await flatten(state, reason);
        if (left === 0) {
          state.done = true; state.doneReason = reason; saveState(state);
          log('all_done', { reason, equity: round2(equity) });
          return;
        }
      } else {
        for (const p of await positions()) {
          const mark = p.mark_price != null ? Number(p.mark_price) : null;
          const avg = Number(p.avg_cost);
          if (mark && avg > 0 && Number(p.qty ?? p.quantity) > 0 && mark / avg - 1 <= SYMBOL_STOP) {
            log('symbol_stop', { symbol: p.symbol, mark, avg });
            await placeOrder(state, {
              symbol: p.symbol, side: 'sell', type: 'market',
              qty: Math.abs(Number(p.qty ?? p.quantity)).toFixed(8),
            });
          }
        }
        const due = !state.lastRebalanceAt
          || Date.now() - Date.parse(state.lastRebalanceAt) >= REBALANCE_MS;
        if (due) await rebalance(state, equity);
      }
    } catch (err) {
      log('loop_error', { error: String(err.message || err) });
    }
    heartbeat();
    await sleep(5 * 60_000);
  }
}

main().catch((err) => { log('fatal', { error: String(err.message || err) }); process.exit(1); });
