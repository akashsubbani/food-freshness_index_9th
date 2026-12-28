/*
  FreshBelt demo: a pretend ESP32 conveyor for presentations or when Bluetooth
  fails. It takes the same commands and sends the same messages as
  firmware/FreshBelt_ESP32/FreshBelt_ESP32.ino, so the app can't tell them apart.
*/
(function (root) {
  'use strict';

  const SAFE_RPM = 40, REF_RPM = 30, SWING_MS = 230, TEST_HOLD_MS = 500;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, parseInt(v, 10) || 0));

  function create(emit) {
    const cfg = { mode: 'T', runMs: 3500, dwellMs: 1500, timeoutMs: 10000, settleMs: 500, sort: 1, rest: 0, push: 90, gateMs: 2000, clearMs: 1000 };
    let phase = 'stopped', auto = true, rpm = SAFE_RPM;
    let now = 0, phaseAt = 0, travel = 0, stepFrom = 0;   // travel is in ms at 30 RPM
    let itemNo = 0, asked = false, rescan = false, jogMs = 0, testMs = 0, back = false;
    let cards = [], gate = 0, armReadyAt = 0, testEnd = 0;

    const state = () => emit(phase === 'jog' ? 'STATE|moving' : phase === 'waiting' ? 'STATE|waiting|' + itemNo : phase === 'testing' ? 'STATE|testing|' + (back ? 'B' : 'F') : 'STATE|' + phase);
    const setPhase = (p) => { phase = p; phaseAt = now; state(); };
    const hello = () => emit(['HELLO', 'FreshBelt', '2.3', cfg.mode, cfg.runMs, rpm, cfg.dwellMs, cfg.timeoutMs, cfg.settleMs,
      cfg.sort, itemNo, cfg.rest, cfg.push, auto ? 'A' : 'M', cfg.gateMs, cfg.clearMs].join('|'));

    function move() { rescan = false; stepFrom = travel; setPhase('moving'); }
    function wait() { rescan = false; asked = false; setPhase('waiting'); }
    function stop() { if (testEnd) { testEnd = 0; armReadyAt = now + SWING_MS; emit('GATE|0'); } if (phase === 'waiting') rescan = true; setPhase('stopped'); }

    function finish(v) {
      if (v === 'other') {   // nothing there: don't follow it, don't wait
        emit('EMPTY|' + itemNo--);
        if (auto && phase !== 'stopped') move();
        return;
      }
      const push = Boolean(cfg.sort) && v === 'spoiled';
      cards.push({ n: itemNo, v, push, from: travel });
      emit(`CARD|${itemNo}|${v}|${push ? 1 : 0}`);
      if (auto && phase !== 'stopped') setPhase('showing');
    }

    function step(dt) {
      now += dt;
      if (phase === 'moving' || phase === 'manual' || phase === 'jog') travel += dt * rpm / REF_RPM;
      const t = now - phaseAt;
      if (phase === 'moving' && travel - stepFrom >= cfg.runMs) { itemNo++; wait(); }
      else if (phase === 'waiting' && !asked && t >= cfg.settleMs) { asked = true; emit('AT|' + itemNo); }
      else if (phase === 'waiting' && t >= cfg.settleMs + cfg.timeoutMs) finish('timeout');
      else if (phase === 'showing' && t >= cfg.dwellMs) move();
      else if ((phase === 'jog' && t >= jogMs) || (phase === 'testing' && t >= testMs)) setPhase('stopped');

      while (cards.length && travel - cards[0].from >= cfg.gateMs + cfg.clearMs) {
        const c = cards.shift();
        emit(`DONE|${c.n}|${c.v}|${c.push ? 'spoiled' : 'belt'}`);
      }
      const want = cards.length > 0 && cards[0].push;
      if (testEnd && now >= testEnd) { testEnd = 0; armReadyAt = now + SWING_MS; emit('GATE|0'); }
      if (gate && !(want && cards[0].n === gate)) { gate = 0; armReadyAt = now + SWING_MS; emit('GATE|0'); }
      else if (!gate && want && !testEnd && now >= armReadyAt) { gate = cards[0].n; emit('GATE|1|' + gate); }
    }

    function receive(line) {
      const f = line.trim().split('|');
      switch (f[0]) {
        case 'HELLO': hello(); state(); break;
        case 'RUN':
          if (phase !== 'stopped') state();
          else if (!auto) setPhase('manual');
          else if (rescan) wait();
          else move();
          break;
        case 'STOP': stop(); break;
        case 'MOTOR': {
          const a = f[1] === 'A';
          if (a !== auto) { stop(); rescan = false; auto = a; }
          emit('MOTOR|' + (auto ? 'A' : 'M'));
          break;
        }
        case 'RPM': rpm = clamp(f[1], 15, 60); emit('RPM|' + rpm); break;
        case 'MODE': cfg.mode = f[1] === 'S' ? 'S' : 'T'; hello(); break;
        case 'SORT': cfg.sort = f[1] === '1' ? 1 : 0; hello(); break;
        case 'SA': cfg.rest = clamp(f[1], 0, 180); cfg.push = clamp(f[2], 0, 180); hello(); break;
        case 'CFG':
          cfg.runMs = clamp(f[1], 300, 20000); rpm = clamp(f[2], 15, 60); cfg.dwellMs = clamp(f[3], 200, 10000);
          cfg.timeoutMs = clamp(f[4], 2000, 60000); cfg.settleMs = clamp(f[5], 0, 3000);
          cfg.gateMs = clamp(f[6], 200, 20000); cfg.clearMs = clamp(f[7], 200, 5000);
          hello();
          break;
        case 'JOG':
          if (phase !== 'stopped') emit('ERR|Stop the belt first');
          else { jogMs = clamp(f[1], 50, 5000); setPhase('jog'); }
          break;
        case 'TMOTOR':
          if (phase !== 'stopped') emit('ERR|Stop the belt first');
          else if (testEnd) emit('ERR|Servo test running');
          else { back = f[1] === 'B'; testMs = clamp(f[2] || 10000, 500, 30000); cards = []; rescan = false; setPhase('testing'); }
          break;
        case 'TSORT':
          if (phase !== 'stopped') emit('ERR|Stop the belt first');
          else if (gate) emit('ERR|A spoiled card is waiting. Start the belt first');
          else if (!testEnd) { testEnd = now + SWING_MS + TEST_HOLD_MS; emit('GATE|1|0'); }
          break;
        case 'R':
          if (phase === 'testing') { emit('ERR|Motor test running'); break; }
          if (auto && !(phase === 'stopped' && f[1] === '0')) {
            if (phase !== 'waiting' || +f[1] !== itemNo) break;
          } else if (cards.length && cards[cards.length - 1].from === travel) cards.pop();   // same card checked again
          else if (rescan) rescan = false;   // the card that was waiting when the belt stopped
          else itemNo++;
          finish(f[2]);
          break;
        default: break;
      }
    }

    return { step, receive };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FreshDemo = api;
})(typeof window !== 'undefined' ? window : globalThis);
