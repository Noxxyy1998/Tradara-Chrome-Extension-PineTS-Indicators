// PineTS Overlay: Auto-Trading. Follows EMA Rejections (arrows) or Bloop Pro (LONG/SHORT, trailing stop, TP1/TP2).
// Shared by the content script (engine) and the manager page (settings UI).
// Modes: off / paper (simulated) / live (real orders through Tradara). Locked behind a password.
'use strict';

(() => {
  if (typeof window !== 'undefined' && window.PTOBot) return;

  // Live orders use Tradara's own order endpoints (verified against its app: OTOCO bracket, flatten, positions).
  const LIVE_READY = true;

  const DEFAULTS = () => ({
    mode: 'off', // off | paper | live
    accountId: '', accountName: '',
    liveAck: false, // user ticked "I understand this places real orders"
    source: 'ema', // which indicator to follow: 'ema' (EMA Rejections) | 'bloop' (Bloop Pro)
    bloop: { onOpposite: 'reverse' }, // Bloop: stop trails its line; half the contracts at TP1, the rest at TP2
    signal: {
      tf: 'chart', // 'chart' or a timeframe in ms (built from the chart's candles, like alerts)
      useRsiFilter: true, rsiLength: 14, rsiLevel: 50,
      sides: 'both', // both | long | short
    },
    exits: {
      stopTicks: 40, targetTicks: 80, // attached to every entry (0 = none, not allowed in live mode)
      onOpposite: 'close', // close | reverse | ignore
      flattenAt: '15:55', // ET, '' = never
    },
    order: { qty: 1 },
    risk: {
      maxTradesPerDay: 3, maxDailyLoss: 500, maxLossStreak: 3, maxQty: 1,
      start: '09:30', end: '15:45', // ET trading window for new entries
    },
  });

  const STATE_DEFAULTS = () => ({
    day: '', tradesToday: 0, pnlToday: 0, lossStreak: 0,
    position: null, // { dir, qty, entry, stop, target, t, tfMs, symbol, mode }
    halted: '', // reason the bot stopped itself
  });

  function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
  function deepMerge(base, over) {
    if (!isObj(over)) return base;
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
    return out;
  }

  // ---------- storage ----------
  async function loadCfg() { const d = await chrome.storage.local.get('bot'); return deepMerge(DEFAULTS(), d.bot || {}); }
  async function saveCfg(cfg) { await chrome.storage.local.set({ bot: cfg }); }
  async function loadState() { const d = await chrome.storage.local.get('botState'); return deepMerge(STATE_DEFAULTS(), d.botState || {}); }
  async function saveState(st) { await chrome.storage.local.set({ botState: st }); }
  async function journal(entry) {
    const d = await chrome.storage.local.get('botJournal');
    const list = Array.isArray(d.botJournal) ? d.botJournal : [];
    list.push({ at: Date.now(), ...entry });
    while (list.length > 500) list.shift();
    await chrome.storage.local.set({ botJournal: list });
  }

  // ---------- password ----------
  const enc = new TextEncoder();
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  async function derive(pw, saltHex, iterations) {
    const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
    const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
    return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
  }
  const auth = {
    async hasPassword() { const d = await chrome.storage.local.get('botAuth'); return !!(d.botAuth && d.botAuth.hash); },
    async setPassword(pw) {
      if (!pw || pw.length < 6) throw new Error('Use at least 6 characters.');
      const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      const iterations = 210000;
      await chrome.storage.local.set({ botAuth: { salt, iterations, hash: await derive(pw, salt, iterations) } });
    },
    async verify(pw) {
      const d = await chrome.storage.local.get('botAuth');
      const a = d.botAuth;
      if (!a || !a.hash) return false;
      return (await derive(pw || '', a.salt, a.iterations)) === a.hash;
    },
    // Unlocking lasts until you lock it again or close Chrome (kept in session storage, never on disk)
    async unlock(pw) {
      if (!(await auth.verify(pw))) return false;
      await chrome.storage.session.set({ botUnlocked: true });
      return true;
    },
    async lock() {
      await chrome.storage.session.set({ botUnlocked: false });
      const cfg = await loadCfg();
      if (cfg.mode !== 'off') { cfg.mode = 'off'; await saveCfg(cfg); }
    },
    async isUnlocked() { try { const d = await chrome.storage.session.get('botUnlocked'); return !!d.botUnlocked; } catch (_) { return false; } },
    // Forgot password: wipes the password and all bot settings (the bot is switched off)
    async resetEverything() {
      await chrome.storage.local.remove(['botAuth', 'bot', 'botState']);
      await chrome.storage.session.set({ botUnlocked: false });
    },
  };

  // ---------- time helpers (New York) ----------
  const etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  function et(t) {
    const p = Object.fromEntries(etFmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, mins: (+p.hour) * 60 + (+p.minute), hhmm: `${p.hour}:${p.minute}` };
  }
  // trading day rolls at 6 PM ET (CME futures session)
  const sessionDay = (t) => et(t + 6 * 3600000).date;
  const toMins = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim()); return m ? (+m[1]) * 60 + (+m[2]) : null; };
  function inWindow(t, start, end) {
    const a = toMins(start), b = toMins(end);
    if (a === null || b === null) return true;
    const m = et(t).mins;
    return a <= b ? m >= a && m <= b : m >= a || m <= b; // window may wrap past midnight
  }

  // Temporary connection problems between Tradara and the broker (no order was accepted)
  const VENUE_PAUSE_MS = 3 * 60 * 1000;
  // order / group ids in a Tradara response (to recognise the bot's own stop orders later)
  function collectIds(o, out = new Set(), depth = 0) {
    if (!o || typeof o !== 'object' || depth > 4) return out;
    for (const [k, v] of Object.entries(o)) {
      if ((k === 'id' || k === 'group_id' || k === 'order_id') && typeof v === 'string') out.add(v);
      else if (v && typeof v === 'object') collectIds(v, out, depth + 1);
    }
    return out;
  }
  function isConnectionError(e) {
    const m = String((e && e.message) || e || '');
    return /session (is )?(connecting|unavailable|disconnected|not connected)|venue session|not connected|reconnect|temporarily unavailable|timed? ?out|did not respond|HTTP 50[234]|gateway|ECONN|network/i.test(m);
  }

  // ---------- engine (runs in the content script on the Tradara page) ----------
  class Engine {
    constructor(opts) {
      this.say = opts.say; // (text, title, {voice, notify}) => void
      this.broker = opts.broker; // live adapter (page.js), or null
      this.onStatus = opts.onStatus || (() => {});
      this.instance = Math.random().toString(36).slice(2);
      this.cfg = DEFAULTS(); this.state = STATE_DEFAULTS(); this.unlocked = false;
      this.seen = new Map();
      this.busy = Promise.resolve();
      this.ready = this.reload();
      chrome.storage.onChanged.addListener((ch, area) => {
        if ((area === 'local' && (ch.bot || ch.botState || ch.license)) || (area === 'session' && ch.botUnlocked)) this.reload();
        // requests from the manager page (it can't reach Tradara itself)
        if (area === 'local' && ch.botKillRequest && ch.botKillRequest.newValue) this.queue(() => this.kill('you (manager)'));
        if (area === 'local' && ch.botAccountsRequest && ch.botAccountsRequest.newValue) this.queue(() => this.fetchAccounts());
      });
      setInterval(() => this.queue(() => this.heartbeat()), 2000);
      setInterval(() => this.reload(), 3600000); // re-check the license (expiry) every hour
    }

    // save the in-memory state; remember what we wrote so reload() can tell our own saves from outside changes
    async save() { this.savedJson = JSON.stringify(this.state); await saveState(this.state); }

    async reload() {
      this.lastMode = this.cfg && this.cfg.mode;
      this.cfg = await loadCfg();
      const st = await loadState();
      // only replace the live state object when something else changed it (e.g. Resume in the manager)
      if (JSON.stringify(st) !== this.savedJson) { this.state = st; this.savedJson = JSON.stringify(st); }
      this.unlocked = await auth.isUnlocked();
      try { this.licensed = typeof PTOLicense !== 'undefined' ? (await PTOLicense.status()).ok : false; } catch (_) { this.licensed = false; }
      if (!this.licensed) this.unlocked = false; // Auto-Trading needs an active license
      if (this.unlocked && !this.accountsFetched) { this.accountsFetched = true; setTimeout(() => this.queue(() => this.fetchAccounts()), 1500); }
      this.publish();
    }

    queue(fn) { this.busy = this.busy.then(fn).catch((e) => console.warn('[PineTS Bot]', e)); return this.busy; }

    get active() { return this.unlocked && (this.cfg.mode === 'paper' || (this.cfg.mode === 'live' && LIVE_READY)) && !this.state.halted; }

    // what the indicator run needs from the bot (so the sandbox computes the bot's timeframe + all arrows)
    wants(chartTfMs) {
      if (!this.unlocked || this.cfg.mode === 'off' || this.cfg.source === 'bloop') return null;
      const tf = this.cfg.signal.tf === 'chart' ? chartTfMs : Number(this.cfg.signal.tf);
      return { tfMs: tf, rsiLength: this.cfg.signal.rsiLength, rsiLevel: this.cfg.signal.rsiLevel };
    }

    // only one Tradara tab may run the bot at a time
    async holdLease() {
      const d = await chrome.storage.local.get('botLease');
      const l = d.botLease;
      const now = Date.now();
      if (l && l.id !== this.instance && now - l.at < 6000) return false;
      await chrome.storage.local.set({ botLease: { id: this.instance, at: now } });
      return true;
    }

    async newDayCheck(t) {
      const day = sessionDay(t);
      if (this.state.day !== day) {
        this.state.day = day; this.state.tradesToday = 0; this.state.pnlToday = 0; this.state.lossStreak = 0;
        if (this.state.halted && /daily|streak/i.test(this.state.halted)) this.state.halted = '';
        await this.save();
      }
    }

    async halt(reason) {
      this.state.halted = reason;
      await this.save();
      await journal({ kind: 'halt', mode: this.cfg.mode, text: `Bot stopped: ${reason}` });
      this.say(`Trading bot stopped. ${reason}`, '⏹ Trading bot stopped', { voice: true, notify: true });
      this.publish();
    }

    // You pressed stop: switch off, and close any open position
    async kill(by = 'you') {
      const cfg = await loadCfg();
      cfg.mode = 'off'; await saveCfg(cfg); this.cfg = cfg;
      if (this.state.position) await this.exit(this.state.position.lastPrice || this.state.position.entry, `Stopped by ${by}`);
      await journal({ kind: 'halt', mode: 'off', text: `Bot switched off by ${by}` });
      this.publish();
    }

    // Called with every EMA Rejections result
    onResult(ctx) { return this.queue(() => this.process(ctx)); }

    async process({ chartKey, symbol, chartTfMs, payload, bars }) {
      if (this.cfg.source === 'bloop') return this.processBloop({ chartKey, symbol, chartTfMs, payload, bars });
      if (!this.active || !payload || !Array.isArray(payload.alertSignals) || !Array.isArray(payload.alertTfs)) { this.publish(); return; }
      if (!(await this.holdLease())) { this.publish('Running in another Tradara tab'); return; }
      this.chartKey = chartKey;
      const now = Date.now();
      await this.newDayCheck(now);
      const pv = payload.pointValue || 1, tick = payload.mintick || 0.25;
      const want = this.wants(chartTfMs);
      const tf = payload.alertTfs.find((x) => x.ms === want.tfMs);
      const lastClosed = bars && bars.length ? bars[bars.length - (bars.lastBarForming ? 2 : 1)] : null;

      // manage an open paper position against the candles that have closed since entry
      if (this.state.position && this.cfg.mode === 'paper' && bars) await this.paperManage(bars, pv);
      if (this.state.position && lastClosed) this.state.position.lastPrice = lastClosed.c;

      // flatten-at time
      const fa = toMins(this.cfg.exits.flattenAt);
      if (this.state.position && fa !== null && et(now).mins >= fa && et(now).mins < fa + 60) {
        await this.exit(lastClosed ? lastClosed.c : this.state.position.entry, `Flatten time ${this.cfg.exits.flattenAt} ET`, pv);
      }

      if (!tf || tf.unsupported || tf.tooShort) { this.publish(tf && tf.unsupported ? 'Signal timeframe needs a lower chart timeframe' : ''); return; }
      const key = `${chartKey}|${symbol}|${want.tfMs}|${want.rsiLength}|${want.rsiLevel}`;
      const closed = tf.signals.filter((x) => !x.forming);
      const newest = closed.length ? closed[closed.length - 1].t : 0;
      if (!this.seen.has(key)) { this.seen.set(key, newest); this.publish(); return; } // never trade old signals
      const seen = this.seen.get(key);
      this.seen.set(key, Math.max(seen, newest));
      const fresh = closed.filter((x) => x.t > seen && x.i >= tf.n - 2); // only the candle that just closed
      for (const sgl of fresh) await this.onSignal(sgl, { symbol, tfMs: want.tfMs, pv, tick, now });
      this.publish();
    }

    async onSignal(sgl, m) {
      const c = this.cfg, s = this.state;
      const side = sgl.dir > 0 ? 'LONG' : 'SHORT';
      const label = `${sgl.dir > 0 ? 'Green' : 'Orange'} arrow, RSI ${sgl.rsiB ?? sgl.rsi}`;
      const skip = (why) => journal({ kind: 'skip', mode: c.mode, text: `${label}: skipped (${why})` });
      const r = sgl.rsiB !== undefined && sgl.rsiB !== null ? sgl.rsiB : sgl.rsi;
      const lvl = Number(c.signal.rsiLevel) || 50;
      const meets = (sgl.dir > 0 && r < lvl) || (sgl.dir < 0 && r > lvl);
      if (c.signal.useRsiFilter && !meets) return skip(`RSI ${r} doesn't meet the ${sgl.dir > 0 ? 'below' : 'above'} ${lvl} rule`);
      if ((c.signal.sides === 'long' && sgl.dir < 0) || (c.signal.sides === 'short' && sgl.dir > 0)) return skip(`${side.toLowerCase()}s are off`);

      // opposite position open
      if (s.position && s.position.dir !== sgl.dir) {
        if (c.exits.onOpposite === 'ignore') return skip('opposite position open');
        await this.exit(sgl.price, `Opposite signal (${label})`, m.pv);
        if (c.exits.onOpposite !== 'reverse') return;
      }
      if (s.position && s.position.dir === sgl.dir) return skip(`already ${side.toLowerCase()}`);
      if (c.mode === 'live' && s.venuePauseUntil && Date.now() < s.venuePauseUntil) return skip(`paused after a broker connection error, resumes ${new Date(s.venuePauseUntil).toLocaleTimeString()}`);
      if (!inWindow(sgl.t, c.risk.start, c.risk.end)) return skip(`outside trading hours ${c.risk.start}–${c.risk.end} ET`);
      if (s.tradesToday >= c.risk.maxTradesPerDay) return skip(`max ${c.risk.maxTradesPerDay} trades today`);
      if (c.risk.maxDailyLoss > 0 && s.pnlToday <= -Math.abs(c.risk.maxDailyLoss)) { await this.halt(`daily loss limit reached`); return; }
      if (c.risk.maxLossStreak > 0 && s.lossStreak >= c.risk.maxLossStreak) { await this.halt(`${s.lossStreak} losses in a row`); return; }
      const qty = Math.max(1, Math.min(Math.round(c.order.qty || 1), Math.round(c.risk.maxQty || 1)));
      await this.enter(sgl, qty, m, label);
    }

    // plan (Bloop): { brackets: [{ qty, stopTicks, targetTicks }], stop, legs: [{ qty, target }] }
    async enter(sgl, qty, m, label, plan = null) {
      const c = this.cfg;
      const brackets = plan ? plan.brackets : [{ qty, stopTicks: c.exits.stopTicks, targetTicks: c.exits.targetTicks }];
      let entry = sgl.price;
      let st = plan ? plan.stop : c.exits.stopTicks > 0 ? sgl.price - sgl.dir * c.exits.stopTicks * m.tick : null;
      let tg = plan ? plan.legs[0].target : c.exits.targetTicks > 0 ? sgl.price + sgl.dir * c.exits.targetTicks * m.tick : null;
      let legs = plan ? plan.legs.map((l) => ({ ...l })) : null;
      const orderIds = new Set();
      let partialAtStart = 0;
      let equityAtEntry = null;
      if (c.mode === 'live') {
        if (!brackets.every((b) => b.stopTicks > 0)) { await this.halt('live trading needs a stop-loss'); return; }
        if (!c.accountId) { await this.halt('no account selected'); return; }
        try {
          const inst = await this.instrument();
          const risk = await this.broker.call('risk', { accountId: c.accountId });
          if (risk.locked) { await this.halt(`Tradara has locked the account${risk.reason ? ` (${risk.reason})` : ''}`); return; }
          const pos = await this.broker.call('position', { accountId: c.accountId, instrumentId: inst.id });
          if (pos.qty !== 0) { await this.halt(`the account already has ${pos.qty} ${inst.symbol} open that the bot didn't open`); return; }
          equityAtEntry = Number.isFinite(risk.equity) ? risk.equity : null;
          // place the order ONCE. If the broker link is down (e.g. "Tradovate session is connecting") the bot does NOT
          // resend: repeated orders against a reconnecting broker link only add load. It checks nothing went through,
          // skips the signal and pauses new entries for a few minutes.
          const orderKey = `pto-${sgl.t}-${sgl.dir}-${Math.random().toString(36).slice(2, 10)}`;
          const argsOf = (b, k) => ({ accountId: c.accountId, instrumentId: inst.id, symbol: inst.symbol, side: sgl.dir > 0 ? 'BUY' : 'SELL', qty: b.qty, stopTicks: b.stopTicks, targetTicks: b.targetTicks, key: `${orderKey}-${k}` });
          let placed = false, lastErr = null;
          // all halves go out at the same moment (Bloop: TP1 half + TP2 half)
          const res = await Promise.allSettled(brackets.map((b, k) => this.broker.call('placeBracket', argsOf(b, k))));
          for (const r of res) if (r.status === 'fulfilled') collectIds(r.value, orderIds);
          const bad = res.filter((r) => r.status === 'rejected').map((r) => r.reason);
          if (!bad.length) placed = true;
          else if (bad.length === res.length && bad.every(isConnectionError)) lastErr = bad[0]; // nothing went through: handled below
          else if (bad.length === res.length) throw bad[0];
          else throw new Error(`only part of the order went through, so the bot closed it (${bad[0] && bad[0].message ? bad[0].message : bad[0]})`);
          if (!placed) {
            // still not connected: make sure nothing went through late, then skip this signal and keep running
            await new Promise((r) => setTimeout(r, 3000));
            const late = await this.broker.call('position', { accountId: c.accountId, instrumentId: inst.id }).catch(() => ({ qty: 0 }));
            if (late.qty === 0) {
              this.state.venueFails = (this.state.venueFails || 0) + 1;
              this.state.venuePauseUntil = Date.now() + VENUE_PAUSE_MS;
              await this.save();
              const msg = String(lastErr && lastErr.message || lastErr);
              await journal({ kind: 'skip', mode: 'live', text: `${label}: skipped, broker not connected (${msg}). No order was placed. New entries paused ${VENUE_PAUSE_MS / 60000} min.` });
              if (this.state.venueFails >= 2) { await this.halt(`broker connection failed on ${this.state.venueFails} signals in a row (${msg})`); return; }
              this.say(`Signal skipped. ${/tradovate/i.test(msg) ? 'Tradovate' : 'The broker'} isn't connected. Pausing new trades for ${VENUE_PAUSE_MS / 60000} minutes.`, '🤖 Signal skipped: broker not connected', { voice: true, notify: true });
              return;
            }
            // it did go through: carry on and manage it (its stop and target are attached on Tradara)
          }
          this.state.venueFails = 0;
          // confirm the fill
          let filled = null;
          for (let k = 0; k < 10 && !(filled && Math.abs(filled.qty) === qty); k++) {
            await new Promise((r) => setTimeout(r, 800));
            const p = await this.broker.call('position', { accountId: c.accountId, instrumentId: inst.id });
            if (p.qty !== 0) filled = p;
          }
          if (!filled) {
            // no position now: either it never filled, or it filled and its stop/target was hit before we looked
            const after = await this.broker.call('risk', { accountId: c.accountId });
            if (Number.isFinite(after.equity) && Number.isFinite(equityAtEntry) && Math.abs(after.equity - equityAtEntry) > 0.004) {
              const usd = Math.round((after.equity - equityAtEntry) * 100) / 100;
              const exitPx = Math.round((sgl.price + usd / (qty * (inst.pointValue || m.pv) * sgl.dir)) / inst.tick) * inst.tick;
              this.state.tradesToday += 1;
              this.state.pnlToday = Math.round((this.state.pnlToday + usd) * 100) / 100;
              this.state.lossStreak = usd < 0 ? this.state.lossStreak + 1 : 0;
              await this.save();
              await journal({ kind: 'entry', mode: 'live', text: `${sgl.dir > 0 ? 'Bought' : 'Sold'} ${qty} ${inst.symbol}. ${label}` });
              await journal({ kind: 'exit', mode: 'live', pnl: usd, text: `Closed ${sgl.dir > 0 ? 'long' : 'short'} ${qty} near ${exitPx}: ${usd >= 0 ? '+' : '-'}$${Math.abs(usd).toFixed(2)}. Stop/target filled within a second` });
              this.say(`Trade opened and closed right away. ${usd >= 0 ? 'Profit' : 'Loss'} of ${Math.abs(usd).toFixed(0)} dollars.`, `🤖 LIVE quick trade ${usd >= 0 ? '+' : '-'}$${Math.abs(usd).toFixed(2)}`, { voice: true, notify: true });
              if (this.cfg.risk.maxDailyLoss > 0 && this.state.pnlToday <= -Math.abs(this.cfg.risk.maxDailyLoss)) await this.halt('daily loss limit reached');
              return;
            }
            await this.broker.call('flatten', { accountId: c.accountId }).catch(() => {});
            await this.halt('entry order was not filled');
            return;
          }
          // split trades (Bloop): one half may already have hit its stop/target before we looked
          if (legs && filled && Math.sign(filled.qty) === sgl.dir && Math.abs(filled.qty) < qty) partialAtStart = Math.abs(filled.qty);
          else if (Math.sign(filled.qty) !== sgl.dir || Math.abs(filled.qty) !== qty) {
            await this.broker.call('flatten', { accountId: c.accountId }).catch(() => {});
            await this.halt(`unexpected position size ${filled.qty} after the order, closed it`);
            return;
          }
          if (filled.avg) {
            entry = filled.avg;
            st = entry - sgl.dir * brackets[0].stopTicks * inst.tick;
            tg = brackets[0].targetTicks > 0 ? entry + sgl.dir * brackets[0].targetTicks * inst.tick : null;
            if (legs) legs = brackets.map((b) => ({ qty: b.qty, target: entry + sgl.dir * b.targetTicks * inst.tick }));
          }
          m.symbol = inst.symbol;
        } catch (e) {
          await this.broker.call('flatten', { accountId: c.accountId }).catch(() => {});
          await this.halt(`order failed: ${e && e.message ? e.message : e}`);
          return;
        }
      }
      this.state.position = { dir: sgl.dir, qty, entry, stop: st, target: tg, t: sgl.t, tfMs: m.tfMs, symbol: m.symbol, mode: c.mode, lastPrice: entry, equityAtEntry, accountId: c.mode === 'live' ? c.accountId : '' };
      if (legs) Object.assign(this.state.position, { src: 'bloop', legs, qty0: qty, realized: 0, orderIds: [...orderIds] });
      this.state.tradesToday += 1;
      await this.save();
      const what = `${sgl.dir > 0 ? 'Bought' : 'Sold'} ${qty} ${m.symbol} at ${entry}`;
      const tgts = legs ? legs.map((l, k) => `TP${k + 1} ${l.target} (${l.qty})`).join(', ') : `target ${tg ?? '–'}`;
      await journal({ kind: 'entry', mode: c.mode, text: `${what}. ${label}. Stop ${st ?? '–'}${legs ? ' (trails the Bloop line)' : ''}, ${tgts}` });
      if (partialAtStart) await this.bloopPartial(partialAtStart);
      this.say(`${c.mode === 'paper' ? 'Paper trade. ' : ''}${sgl.dir > 0 ? 'Long' : 'Short'} ${qty} ${String(m.symbol).replace(/^\//, '')} at ${entry}.`, `🤖 ${c.mode === 'paper' ? 'Paper ' : 'LIVE '}${what}`, { voice: true, notify: true });
    }

    async instrument() {
      if (this.inst && this.inst.chartKey === this.chartKey && Date.now() - this.inst.at < 600000) return this.inst;
      const i = await this.broker.call('instrument', { chartKey: this.chartKey });
      if (!i.tick) throw new Error('unknown tick size');
      this.inst = { ...i, chartKey: this.chartKey, at: Date.now() };
      return this.inst;
    }

    // Only one close-out at a time: if one is already running (e.g. the trailing stop and the ⏹ button at the same
    // moment), the second waits for it and does nothing, so a trade can never be closed or recorded twice.
    async exit(price, why, pv = 1, opts = {}) {
      if (this._exiting) { try { await this._exiting; } catch (_) {} return; }
      this._exiting = this._exit(price, why, pv, opts);
      try { return await this._exiting; } finally { this._exiting = null; }
    }

    async _exit(price, why, pv = 1, opts = {}) {
      const p = this.state.position;
      if (!p) return;
      let usd = null;
      if (p.mode === 'live') {
        const acct = p.accountId || this.cfg.accountId;
        try {
          if (!opts.alreadyFlat) {
            const inst0 = await this.instrument();
            const now0 = await this.broker.call('position', { accountId: acct, instrumentId: inst0.id });
            if (now0.qty === 0) { opts.alreadyFlat = true; why = 'Closed on Tradara'; }
          }
          if (!opts.alreadyFlat) {
            await this.broker.call('flatten', { accountId: acct });
            const inst = await this.instrument();
            let flat = false;
            for (let k = 0; k < 10 && !flat; k++) {
              await new Promise((r) => setTimeout(r, 700));
              flat = (await this.broker.call('position', { accountId: acct, instrumentId: inst.id })).qty === 0;
            }
            if (!flat) { await this.halt('could not confirm the position was closed. Check Tradara now'); return; }
          }
          const risk = await this.broker.call('risk', { accountId: acct });
          if (Number.isFinite(risk.equity) && Number.isFinite(p.equityAtEntry)) {
            usd = Math.round((risk.equity - p.equityAtEntry) * 100) / 100;
            // the real exit price, worked out from the account's equity change
            const inst = this.inst || {};
            const ppv = inst.pointValue || pv;
            if (opts.alreadyFlat && p.qty0 && p.qty0 !== p.qty && Number.isFinite(p.equityAfterPartial)) why = risk.equity >= p.equityAfterPartial ? 'TP2 filled' : 'Stop-loss filled';
            if (ppv > 0 && p.qty && !(p.qty0 && p.qty0 !== p.qty)) { // (blended price is meaningless after a partial exit)
              let px = p.entry + usd / (p.qty * ppv * p.dir);
              if (inst.tick) px = Math.round(px / inst.tick) * inst.tick;
              price = Math.round(px * 1e6) / 1e6;
              if (opts.alreadyFlat) {
                const t = (inst.tick || 0.25) * 1.01;
                why = p.target !== null && Math.abs(price - p.target) <= t ? 'Take-profit filled'
                  : p.stop !== null && Math.abs(price - p.stop) <= t ? 'Stop-loss filled' : 'Closed on Tradara';
              }
            }
          }
        } catch (e) { await this.halt(`could not close position: ${e && e.message ? e.message : e}. Check Tradara now`); return; }
      }
      const pts = (price - p.entry) * p.dir;
      if (usd === null) usd = pts * p.qty * pv + (p.realized || 0);
      this.state.position = null;
      this.state.pnlToday = Math.round((this.state.pnlToday + usd) * 100) / 100;
      this.state.lossStreak = usd < 0 ? this.state.lossStreak + 1 : 0;
      await this.save();
      const split = p.qty0 && p.qty0 !== p.qty;
      const txt = split
        ? `Closed the rest of ${p.dir > 0 ? 'long' : 'short'} ${p.qty0} (last ${p.qty}): ${usd >= 0 ? '+' : '-'}$${Math.abs(usd).toFixed(2)} for the whole trade. ${why}`
        : `Closed ${p.dir > 0 ? 'long' : 'short'} ${p.qty} at ${price}: ${usd >= 0 ? '+' : '-'}$${Math.abs(usd).toFixed(2)} (${pts.toFixed(2)} pts). ${why}`;
      await journal({ kind: 'exit', mode: p.mode, pnl: usd, text: txt });
      this.say(`${p.mode === 'paper' ? 'Paper trade closed. ' : 'Position closed. '}${usd >= 0 ? 'Profit' : 'Loss'} of ${Math.abs(usd).toFixed(0)} dollars.`, `🤖 ${txt}`, { voice: true, notify: true });
      if (this.cfg.risk.maxDailyLoss > 0 && this.state.pnlToday <= -Math.abs(this.cfg.risk.maxDailyLoss)) await this.halt('daily loss limit reached');
      else if (this.cfg.risk.maxLossStreak > 0 && this.state.lossStreak >= this.cfg.risk.maxLossStreak) await this.halt(`${this.state.lossStreak} losses in a row`);
    }

    // paper fills: walk closed candles after entry; if stop and target are both inside one candle, assume the stop (conservative)
    async paperManage(bars, pv) {
      const p = this.state.position;
      if (!p) return;
      if (p.src === 'bloop') return this.paperManageBloop(bars, pv);
      const closedCount = bars.length - (bars.lastBarForming ? 1 : 0);
      for (let i = 0; i < closedCount; i++) {
        const b = bars[i];
        if (b.t <= p.t || (p.checkedTo && b.t <= p.checkedTo)) continue;
        p.checkedTo = b.t;
        const hitStop = p.stop !== null && (p.dir > 0 ? b.l <= p.stop : b.h >= p.stop);
        const hitTarget = p.target !== null && (p.dir > 0 ? b.h >= p.target : b.l <= p.target);
        if (hitStop) { await this.exit(p.stop, 'Stop-loss hit', pv); return; }
        if (hitTarget) { await this.exit(p.target, 'Take-profit hit', pv); return; }
      }
      await this.save();
    }

    async fetchAccounts() {
      if (!this.broker) return;
      try {
        const list = await this.broker.call('accounts', {});
        await chrome.storage.local.set({ botAccounts: { at: Date.now(), list } });
      } catch (e) {
        await chrome.storage.local.set({ botAccounts: { at: Date.now(), list: [], error: String(e && e.message || e) } });
      }
    }

    async heartbeat() {
      if (this.active) await this.holdLease();
      const p = this.state.position;
      // keep watching a live position even if the bot was switched off or locked (its stop/target are still on Tradara)
      if (p && p.mode === 'live' && this.cfg.accountId && this.chartKey && Date.now() - (this.lastLiveCheck || 0) > 3000) {
        this.lastLiveCheck = Date.now();
        try {
          const inst = await this.instrument();
          const pos = await this.broker.call('position', { accountId: p.accountId || this.cfg.accountId, instrumentId: inst.id });
          if (pos.qty === 0) await this.exit(p.lastPrice || p.entry, 'Closed on Tradara', inst.pointValue || 1, { alreadyFlat: true });
          else if (p.src === 'bloop' && Math.abs(pos.qty) < p.qty) await this.bloopPartial(Math.abs(pos.qty));
        } catch (e) { /* network hiccup: try again next beat */ }
      }
      this.publish();
    }

    // ---------- Bloop Pro ----------
    async processBloop({ chartKey, symbol, payload, bars }) {
      if (!payload || !payload.bloop) return; // not the Bloop result
      if (!this.active) { this.publish(); return; }
      if (!(await this.holdLease())) { this.publish('Running in another Tradara tab'); return; }
      this.chartKey = chartKey;
      const now = Date.now();
      await this.newDayCheck(now);
      const pv = payload.pointValue || 1, tick = payload.mintick || 0.25;
      const rows = payload.bloop.rows || [];
      const closed = rows.filter((r) => !r.forming);
      const lastClosed = closed[closed.length - 1];
      const live = bars && bars.length ? bars[bars.length - 1] : null;
      let p = this.state.position;

      if (p && p.src === 'bloop') {
        if (this.cfg.mode === 'paper' && bars) { await this.paperManageBloop(bars, pv, rows); p = this.state.position; }
        else if (p.mode === 'live') {
          // follow Bloop's trailing line (it only ever tightens) and move the real stop orders on Tradara
          if (lastClosed && lastClosed.pos === p.dir && Number.isFinite(lastClosed.stop) && (p.dir > 0 ? lastClosed.stop > p.stop : lastClosed.stop < p.stop)) {
            p.stop = lastClosed.stop; await this.save();
            await this.moveLiveStops(p, live ? live.c : null);
          }
          // backup: if price is through the line (e.g. a stop move was refused), close it
          if (live) {
            p.lastPrice = live.c;
            if (p.dir > 0 ? live.c <= p.stop : live.c >= p.stop) { await this.exit(live.c, `Trailing stop hit: price ${live.c} crossed the Bloop line ${p.stop}`, pv); p = this.state.position; }
          }
        }
      }
      const fa = toMins(this.cfg.exits.flattenAt);
      if (this.state.position && fa !== null && et(now).mins >= fa && et(now).mins < fa + 60) {
        await this.exit(live ? live.c : this.state.position.entry, `Flatten time ${this.cfg.exits.flattenAt} ET`, pv);
      }

      const key = `bloop|${chartKey}|${symbol}`;
      const newest = lastClosed ? lastClosed.t : 0;
      if (!this.seen.has(key)) { this.seen.set(key, newest); this.publish(); return; } // never trade old signals
      const seen = this.seen.get(key);
      this.seen.set(key, Math.max(seen, newest));
      const n = payload.bloop.n;
      for (const r of closed) if (r.t > seen && r.i >= n - 2 && r.sig) await this.onBloopSignal(r, { symbol, tfMs: 0, pv, tick, now });
      this.publish();
    }

    async moveLiveStops(p, price) {
      try {
        const inst = await this.instrument();
        const tick = inst.tick || 0.25;
        const px = Math.round((p.dir > 0 ? Math.floor(p.stop / tick) : Math.ceil(p.stop / tick)) * tick * 1e6) / 1e6;
        if (price !== null && (p.dir > 0 ? px >= price : px <= price)) return; // price is already through it: the check below closes the trade
        const stops = await this.broker.call('workingStops', { accountId: p.accountId || this.cfg.accountId, instrumentId: inst.id, dir: p.dir, ids: p.orderIds || [] });
        let moved = 0;
        for (const o of stops) {
          if (p.dir > 0 ? o.stop >= px : o.stop <= px) continue; // never loosen
          await this.broker.call('moveStop', { orderId: o.id, stopPrice: px });
          moved++;
        }
        if (moved) await journal({ kind: 'entry', mode: 'live', text: `Stop moved to ${px} on Tradara (Bloop line)` });
        p.stopFails = 0;
      } catch (e) {
        // the stop just filled or was cancelled while we were moving it: nothing to warn about
        if (/409|invalid order state/i.test(String(e && e.message || e))) { await this.save(); return; }
        p.stopFails = (p.stopFails || 0) + 1;
        if (p.stopFails === 1) {
          await journal({ kind: 'skip', mode: 'live', text: `Couldn't move the stop on Tradara (${e && e.message ? e.message : e}). The bot is still watching the Bloop line and will close the trade if price crosses it.` });
          this.say('Could not move the stop on Tradara. The bot is still watching the trailing line.', '🤖 Stop move failed', { voice: true, notify: true });
        }
      }
      await this.save();
    }

    async onBloopSignal(r, m) {
      const c = this.cfg, s = this.state;
      const dir = r.sig > 0 ? 1 : -1, side = dir > 0 ? 'LONG' : 'SHORT';
      const label = `Bloop ${side}`;
      const skip = (why) => journal({ kind: 'skip', mode: c.mode, text: `${label}: skipped (${why})` });
      if ((c.signal.sides === 'long' && dir < 0) || (c.signal.sides === 'short' && dir > 0)) return skip(`${side.toLowerCase()}s are off`);
      if (s.position && s.position.dir !== dir) {
        const opp = (c.bloop && c.bloop.onOpposite) || 'reverse';
        if (opp === 'ignore') return skip('opposite position open');
        await this.exit(r.close, `Opposite signal (${label})`, m.pv);
        if (this.state.halted) return;
        if (opp !== 'reverse') return;
      }
      if (s.position && s.position.dir === dir) return skip(`already ${side.toLowerCase()}`);
      if (c.mode === 'live' && s.venuePauseUntil && Date.now() < s.venuePauseUntil) return skip(`paused after a broker connection error, resumes ${new Date(s.venuePauseUntil).toLocaleTimeString()}`);
      if (!inWindow(r.t, c.risk.start, c.risk.end)) return skip(`outside trading hours ${c.risk.start}–${c.risk.end} ET`);
      if (s.tradesToday >= c.risk.maxTradesPerDay) return skip(`max ${c.risk.maxTradesPerDay} trades today`);
      if (c.risk.maxDailyLoss > 0 && s.pnlToday <= -Math.abs(c.risk.maxDailyLoss)) { await this.halt('daily loss limit reached'); return; }
      if (c.risk.maxLossStreak > 0 && s.lossStreak >= c.risk.maxLossStreak) { await this.halt(`${s.lossStreak} losses in a row`); return; }
      if (![r.stop, r.tp1, r.tp2].every(Number.isFinite)) return skip('Bloop gave no stop/targets for this signal');
      if (dir > 0 ? r.stop >= r.close : r.stop <= r.close) return skip('stop line is on the wrong side of price');
      const ticks = (px) => Math.max(1, Math.round(Math.abs(px - r.close) / m.tick));
      const qty = Math.max(1, Math.min(Math.round(c.order.qty || 1), Math.round(c.risk.maxQty || 1)));
      const q1 = qty >= 2 ? Math.ceil(qty / 2) : 1, q2 = qty - q1;
      const stopT = ticks(r.stop);
      const brackets = [{ qty: q1, stopTicks: stopT, targetTicks: ticks(r.tp1) }];
      const legs = [{ qty: q1, target: r.tp1 }];
      if (q2 > 0) { brackets.push({ qty: q2, stopTicks: stopT, targetTicks: ticks(r.tp2) }); legs.push({ qty: q2, target: r.tp2 }); }
      await this.enter({ t: r.t, dir, price: r.close }, qty, m, label, { brackets, stop: r.stop, legs });
    }

    // live: part of the position closed on Tradara (TP1 filled)
    async bloopPartial(left) {
      const p = this.state.position;
      if (!p || left >= p.qty) return;
      const gone = p.qty - left;
      p.qty = left;
      // which order closed it? profit = TP1, loss = that half's stop
      let won = true;
      try { const r = await this.broker.call('risk', { accountId: p.accountId || this.cfg.accountId }); if (Number.isFinite(r.equity) && Number.isFinite(p.equityAtEntry)) { won = r.equity >= p.equityAtEntry; p.equityAfterPartial = r.equity; } } catch (_) {}
      const leg = (p.legs || []).find((l) => !l.done);
      if (leg) leg.done = true;
      p.target = ((p.legs || []).find((l) => !l.done) || {}).target ?? null;
      await this.save();
      const what = won ? 'TP1 filled' : 'Stop filled on one half';
      await journal({ kind: 'entry', mode: p.mode, text: `${what}: ${gone} closed, ${left} still running${won ? ' to TP2' : ''} (stop keeps trailing the Bloop line)` });
      this.say(`${won ? 'Take profit one hit' : 'One half was stopped out'}. ${left} contract${left === 1 ? '' : 's'} still running.`, `🤖 ${what}, ${left} left`, { voice: true, notify: true });
      this.publish();
    }

    // paper: walk the closed candles after entry. Each candle: stop first (conservative), then TP1/TP2, then tighten the stop
    async paperManageBloop(bars, pv, rows = []) {
      const p = this.state.position;
      if (!p) return;
      const stopAt = new Map(rows.filter((r) => r.pos === p.dir && Number.isFinite(r.stop)).map((r) => [r.t, r.stop]));
      const closedCount = bars.length - (bars.lastBarForming ? 1 : 0);
      for (let i = 0; i < closedCount; i++) {
        const b = bars[i];
        if (b.t <= p.t || (p.checkedTo && b.t <= p.checkedTo)) continue;
        p.checkedTo = b.t;
        if (p.dir > 0 ? b.l <= p.stop : b.h >= p.stop) { await this.exit(p.stop, `Trailing stop hit (Bloop line ${p.stop})`, pv); return; }
        for (const l of p.legs) {
          if (l.done || !(p.dir > 0 ? b.h >= l.target : b.l <= l.target)) continue;
          l.done = true;
          const k = p.legs.indexOf(l) + 1;
          if (p.legs.every((x) => x.done)) { await this.exit(l.target, `TP${k} hit`, pv); return; }
          const gain = (l.target - p.entry) * p.dir * l.qty * pv;
          p.realized = Math.round(((p.realized || 0) + gain) * 100) / 100;
          p.qty -= l.qty;
          p.target = (p.legs.find((x) => !x.done) || {}).target ?? null;
          await journal({ kind: 'entry', mode: 'paper', text: `TP${k} hit at ${l.target}: ${l.qty} closed (${gain >= 0 ? '+' : '-'}$${Math.abs(gain).toFixed(2)}), ${p.qty} still running` });
        }
        const ns = stopAt.get(b.t);
        if (Number.isFinite(ns) && (p.dir > 0 ? ns > p.stop : ns < p.stop)) p.stop = ns;
      }
      await this.save();
    }

    publish(note) {
      const c = this.cfg, s = this.state;
      this.onStatus({
        mode: c.mode, unlocked: this.unlocked, liveReady: LIVE_READY, halted: s.halted || '', note: note || '',
        position: s.position ? { dir: s.position.dir, qty: s.position.qty, entry: s.position.entry, stop: s.position.stop, target: s.position.target, last: s.position.lastPrice } : null,
        tradesToday: s.tradesToday, maxTrades: c.risk.maxTradesPerDay, pnlToday: s.pnlToday, source: c.source || 'ema',
      });
    }
  }

  const api = { LIVE_READY, DEFAULTS, STATE_DEFAULTS, loadCfg, saveCfg, loadState, saveState, journal, auth, Engine, et, sessionDay, inWindow };
  if (typeof window !== 'undefined') window.PTOBot = api;
})();
