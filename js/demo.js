/*
  FreshBelt demo: a pretend ESP32 conveyor for presentations or when Bluetooth
  fails. It takes the same commands and sends the same messages as
  firmware/FreshBelt_ESP32/FreshBelt_ESP32.ino, so the app can't tell them apart.
*/
(function (root) {
  'use strict';

  const REF_RPM = 30, SWING_MS = 230, TEST_HOLD_MS = 500;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, parseInt(v, 10) || 0));

  function create(emit) {
    const cfg = { rpm: 60, sort: 1, rest: 0, push: 90, gateMs: 2000, clearMs: 8000, runMs: 15000, back: 0 };
    let phase = 'stopped';                      // stopped, on, moving (nudge), testing
    let now = 0, phaseAt = 0, travel = 0;       // travel is in ms at 30 RPM
    let itemNo = 0, jogMs = 0, testMs = 0, back = false;
    let timed = false;                          // started by a check, so it stops by itself
    let cards = [], gate = 0, armReadyAt = 0, testEnd = 0;

    const state = () => emit('STATE|' + phase + (phase === 'testing' ? (back ? '|B' : '|F') : phase === 'on' ? '|' + (timed ? cfg.runMs : 0) : ''));
    const setPhase = (p) => { phase = p; phaseAt = now; state(); };
    const hello = () => emit(['HELLO', 'FreshBelt', '3.3', cfg.rpm, cfg.sort, itemNo, cfg.rest, cfg.push, cfg.gateMs, cfg.clearMs, cfg.runMs, cfg.back].join('|'));
    const openArm = () => { armReadyAt = now + SWING_MS; emit('GATE|0'); };

    function step(dt) {
      now += dt;
      if (phase === 'on' || phase === 'moving') travel += dt * cfg.rpm / REF_RPM;
      const t = now - phaseAt;
      if ((phase === 'moving' && t >= jogMs) || (phase === 'testing' && t >= testMs)) setPhase('stopped');
      if (phase === 'on' && timed && t >= cfg.runMs && !cards.length) setPhase('stopped');

      while (cards.length && travel - cards[0].from >= cfg.gateMs + cfg.clearMs) {
        const c = cards.shift();
        emit(`DONE|${c.n}|${c.v}|${c.push ? 'spoiled' : 'belt'}`);
      }
      const want = cards.length > 0 && cards[0].push;
      if (testEnd && now >= testEnd) { testEnd = 0; openArm(); }
      if (gate && !(want && cards[0].n === gate)) { gate = 0; openArm(); }
      else if (!gate && want && !testEnd && now >= armReadyAt) { gate = cards[0].n; emit('GATE|1|' + gate); }
    }

    function result(v) {
      // Checked again before the belt moved = same card, so replace its result.
      if (cards.length && cards[cards.length - 1].from === travel) cards.pop();
      else itemNo++;
      if (v === 'other') { emit('EMPTY|' + itemNo--); return; }   // no food there: nothing to follow
      const push = Boolean(cfg.sort) && v === 'spoiled';
      cards.push({ n: itemNo, v, push, from: travel });
      emit(`CARD|${itemNo}|${v}|${push ? 1 : 0}`);
      if (v !== 'unsure' && (phase !== 'on' || timed)) { timed = true; setPhase('on'); }
    }

    function receive(line) {
      const f = line.trim().split('|');
      const stopped = () => { if (phase !== 'stopped') emit('ERR|Stop the belt first'); return phase === 'stopped'; };
      switch (f[0]) {
        case 'HELLO': hello(); state(); break;
        case 'RUN': if (phase === 'stopped' || phase === 'moving') { timed = false; setPhase('on'); } else state(); break;
        case 'STOP': if (testEnd) { testEnd = 0; openArm(); } setPhase('stopped'); break;
        case 'RPM': cfg.rpm = clamp(f[1], 15, 60); emit('RPM|' + cfg.rpm); break;
        case 'DIR': if (stopped()) { cfg.back = f[1] === 'B' ? 1 : 0; cards = []; hello(); } break;
        case 'SORT': cfg.sort = f[1] === '1' ? 1 : 0; hello(); break;
        case 'SA': cfg.rest = clamp(f[1], 0, 180); cfg.push = clamp(f[2], 0, 180); hello(); break;
        case 'CFG': cfg.gateMs = clamp(f[1], 200, 20000); cfg.clearMs = clamp(f[2], 200, 120000); if (f[3]) cfg.runMs = clamp(f[3], 1000, 120000); hello(); break;
        case 'JOG': if (stopped()) { jogMs = clamp(f[1], 50, 5000); setPhase('moving'); } break;
        case 'TMOTOR':
          if (!stopped()) break;
          if (testEnd) { emit('ERR|Servo test running'); break; }
          back = f[1] === 'B';
          testMs = clamp(f[2] || 10000, 500, 30000);
          cards = [];
          setPhase('testing');
          break;
        case 'TSORT':
          if (!stopped()) break;
          if (gate) emit('ERR|A spoiled card is waiting. Start the belt first');
          else if (!testEnd) { testEnd = now + SWING_MS + TEST_HOLD_MS; emit('GATE|1|0'); }
          break;
        case 'R': if (phase === 'testing') emit('ERR|Motor test running'); else result(f[1]); break;
        default: break;
      }
    }

    return { step, receive };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FreshDemo = api;
})(typeof window !== 'undefined' ? window : globalThis);
