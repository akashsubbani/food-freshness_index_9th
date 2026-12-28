/*
  FreshBelt: connects FreshScan to the ESP32 conveyor over Bluetooth (Web Bluetooth,
  Nordic UART Service). The person taps Check food, the app scans once and sends
  R|verdict|index|label. The ESP32 then follows the card: spoiled ones are pushed into
  the tray by the servo half way along, the rest fall off the end. The motor starts when a check
  finds food and stops after the rotation time. The scene in the panel mirrors all that.
  Protocol details are at the top of firmware/FreshBelt_ESP32/FreshBelt_ESP32.ino.
*/
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  const RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';  // we write
  const TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';  // ESP32 notifies
  const VERDICT_NAME = { fresh: 'Fresh', soon: 'Eat soon', spoiled: 'Spoiled', other: 'Not food', unsure: 'Not sure' };

  const DEF_RPM = 60;    // default and safe speed
  const REF_RPM = 30;    // travel times are given at this speed
  // Scene positions in % of its width (match .scene in styles.css).
  const CAM_X = 14, ARM_X = 43, END_X = 84;

  // Cards the demo "scans" with its sample button.
  const SAMPLES = [
    { icon: 'apple', name: 'Apple', verdict: 'fresh', index: 94 },
    { icon: 'banana', name: 'Banana', verdict: 'spoiled', index: 9 },
    { icon: 'bread', name: 'Bread', verdict: 'fresh', index: 88 },
    { icon: 'strawberry', name: 'Strawberry', verdict: 'soon', index: 55 },
    { icon: 'fish', name: 'Fish', verdict: 'spoiled', index: 14 },
    { icon: 'tomato', name: 'Tomato', verdict: 'fresh', index: 91 },
  ];
  const noStats = () => ({ items: 0, fresh: 0, soon: 0, spoiled: 0, pushed: 0 });

  const belt = {
    device: null, rx: null, queue: Promise.resolve(),
    connected: false, state: 'stopped', cfg: null,
    stats: noStats(),
    log: [],
    rpm: DEF_RPM,
    travel: 0,        // how far the belt has moved, in ms at 30 RPM
    cards: [],        // cards drawn on the belt
    lastScan: null,
    demo: null,       // the pretend ESP32 while the demo runs
  };
  window.FreshBelt = belt;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toast = (m) => (window.FreshScanApp && window.FreshScanApp.toast ? window.FreshScanApp.toast(m) : console.log(m));
  // Fields are split on '|', so strip it (and anything unprintable) from labels.
  const field = (s) => String(s == null ? '' : s).replace(/[^\x20-\x7E]/g, '').replace(/\|/g, '/').slice(0, 40);

  // ---------- Bluetooth ----------
  function send(line) {
    if (line === 'STOP') endTests();
    if (belt.demo) { belt.demo.receive(line); return Promise.resolve(); }
    if (!belt.rx) return Promise.resolve();
    const data = new TextEncoder().encode(line + '\n');
    // One write at a time; split into 20-byte chunks for older phones.
    belt.queue = belt.queue.then(async () => {
      for (let i = 0; i < data.length; i += 20) {
        const part = data.slice(i, i + 20);
        if (belt.rx.writeValueWithoutResponse) await belt.rx.writeValueWithoutResponse(part);
        else await belt.rx.writeValue(part);
      }
    }).catch((e) => toast('Bluetooth send failed: ' + e.message));
    return belt.queue;
  }

  async function connect() {
    if (!navigator.bluetooth) {
      toast('This browser has no Bluetooth. Use Chrome on Android or a laptop (on iPhone, the Bluefy browser).');
      return;
    }
    try {
      const device = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'FreshBelt' }], optionalServices: [NUS] });
      belt.device = device;
      device.addEventListener('gattserverdisconnected', onDisconnect);
      setStatus('Connecting…');
      const gatt = await device.gatt.connect();
      const svc = await gatt.getPrimaryService(NUS);
      belt.rx = await svc.getCharacteristic(RX);
      const tx = await svc.getCharacteristic(TX);
      tx.addEventListener('characteristicvaluechanged', (e) => onData(new TextDecoder().decode(e.target.value)));
      await tx.startNotifications();
      belt.connected = true;
      render();
      showBeside();
      await send('HELLO');
    } catch (e) {
      if (e && e.name !== 'NotFoundError') toast('Could not connect: ' + e.message);
      setStatus(belt.connected ? 'Connected' : 'Not connected');
    }
  }

  function disconnect() {
    if (belt.device && belt.device.gatt.connected) belt.device.gatt.disconnect();
    else onDisconnect();
  }

  function onDisconnect() {
    belt.connected = false;
    belt.rx = null;
    belt.state = 'stopped';
    endMeasure();
    endTests();
    render();
    toast('Conveyor disconnected. The belt stops by itself.');
  }

  // On a laptop the camera, result and conveyor now fit side by side: bring them into view.
  function showBeside() {
    if (matchMedia('(min-width: 1000px)').matches) $('viewCheck').scrollIntoView();
  }

  // ---------- demo ----------
  function startDemo() {
    belt.real = { stats: belt.stats, log: belt.log };   // the demo gets its own summary
    belt.stats = noStats();
    belt.log = [];
    clearCards();
    // Answer a moment later, like Bluetooth does.
    const demo = window.FreshDemo.create((line) => setTimeout(() => { if (belt.demo === demo) handle(line); }, 0));
    belt.demo = demo;
    belt.sampleNo = 0;
    belt.connected = true;
    let last = performance.now();
    belt.demoTimer = setInterval(() => {
      const now = performance.now();
      for (let left = now - last; left > 0; left -= 40) demo.step(Math.min(40, left));
      last = now;
    }, 40);
    render();
    showBeside();
    send('HELLO');
  }

  function stopDemo() {
    clearInterval(belt.demoTimer);
    belt.demo = null;
    belt.connected = false;
    belt.state = 'stopped';
    belt.stats = belt.real.stats;
    belt.log = belt.real.log;
    belt.lastScan = null;
    endMeasure();
    endTests();
    clearCards();
    render();
  }

  function scanSample() {
    const s = SAMPLES[belt.sampleNo++ % SAMPLES.length];
    belt.lastScan = { verdict: s.verdict, index: s.index, label: s.name, icon: s.icon };
    window.FreshScanApp.say(s.verdict);
    send(`R|${s.verdict}|${s.index}|${s.name}`);
  }

  // The ESP32 sends one message per notification (no newline); a newline also splits.
  function onData(text) {
    text.split(/\r?\n/).forEach((line) => handle(line.trim()));
  }

  // ---------- messages from the ESP32 ----------
  function handle(line) {
    if (!line) return;
    const f = line.split('|');
    switch (f[0]) {
      case 'HELLO':
        if (!(parseFloat(f[2]) >= 3.3)) { toast('The ESP32 has old firmware. Upload the new FreshBelt_ESP32 sketch (3.3).'); break; }
        belt.rpm = +f[3] || DEF_RPM;
        if (belt.cfg && belt.cfg.back !== (f[11] === '1')) forgetCards();   // the ESP32 forgets them too
        belt.cfg = { sort: f[4] === '1', rest: +f[6], push: +f[7], gateMs: +f[8], clearMs: +f[9], runMs: +f[10], back: f[11] === '1' };
        if (f[5] === '0') forgetCards();   // the board has just been switched on
        fillForm();
        render();
        break;
      case 'STATE':
        tick();
        belt.state = f[1];
        belt.timed = f[1] === 'on' ? +f[2] : 0;   // ms, 0 = until Motor off
        belt.back = f[1] === 'testing' && f[2] === 'B';
        if (f[1] === 'testing') forgetCards();   // the ESP32 forgets them too
        if (measure.step === 2) {
          if (f[1] === 'on') measure.running = true;
          else if (f[1] === 'stopped' && measure.running) { endMeasure(); toast('Timing setup cancelled: the belt stopped.'); }
        }
        render();
        startLoop();
        nextTest();
        break;
      case 'RPM':
        tick();
        belt.rpm = +f[1] || DEF_RPM;
        showSpeed(belt.rpm);
        renderHwTest();
        break;
      case 'CARD':
        cardScanned(+f[1], f[2], f[3] === '1');
        break;
      case 'EMPTY': {
        const n = +f[1], old = belt.cards.find((x) => x.n === n);
        if (old) removeCard(old);
        belt.log = belt.log.filter((x) => x.n !== n || x.done);
        toast('No food found, so nothing to sort.');
        render();
        break;
      }
      case 'GATE':
        setArm(f[1] === '1');
        hwTest.servo = f[1] === '1' && f[2] === '0';   // card 0 = servo test
        renderHwTest();
        nextTest();
        break;
      case 'DONE': {
        const v = f[2];
        const card = belt.cards.find((x) => x.n === +f[1]);
        if (card) { card.done = true; if (card.bad) dropCard(card); }
        belt.stats.items++;
        if (belt.stats[v] !== undefined) belt.stats[v]++;
        if (f[3] === 'spoiled') belt.stats.pushed++;
        const last = belt.log.find((x) => x.n === +f[1] && !x.done);
        if (last) { last.done = true; last.bin = f[3]; }
        else belt.log.unshift({ n: +f[1], verdict: v, bin: f[3], at: Date.now(), done: true });
        render();
        break;
      }
      case 'BTN':
        if (f[1] === 'stop') endTests();
        render();
        toast(f[1] === 'stop' ? 'STOP button pressed on the conveyor.' : 'START button pressed on the conveyor.');
        break;
      case 'ERR':
        endTests();
        render();
        toast('Conveyor: ' + (f[1] || 'error'));
        break;
      default: break;
    }
  }

  // A Check food result, from the camera or an uploaded photo: the servo reacts to it.
  belt.result = (r) => {
    if (!belt.connected || !belt.cfg || belt.state === 'testing') return;
    const index = r.verdict === 'other' || r.verdict === 'unsure' ? '' : r.index;
    const c = window.FreshScanApp.lastCanvas;
    belt.lastScan = { verdict: r.verdict, index, label: r.top.name, pic: c ? c.toDataURL('image/jpeg', 0.6) : '' };
    send(`R|${r.verdict}|${index}|${field(r.top.name)}`);
  };

  // The ESP32 accepted a scan and is now following that card.
  function cardScanned(n, verdict, bad) {
    const s = belt.lastScan && belt.lastScan.verdict === verdict ? belt.lastScan : {};
    belt.lastScan = null;
    // Same number again = the same card was checked twice before the belt moved.
    belt.log = belt.log.filter((x) => x.n !== n || x.done);
    belt.log.unshift({ n, verdict, index: s.index, label: s.label, at: Date.now() });
    const old = belt.cards.find((x) => x.n === n);
    if (old) removeCard(old);
    addCard(n, verdict, bad, s.pic, s.icon);
    popup(verdict, bad);
    if (verdict === 'unsure' && !running()) toast('Not sure what this is, so the belt did not start. Check again, or tap Motor on.');
    render();
  }

  // ---------- conveyor animation ----------
  const running = () => belt.connected && (['on', 'moving', 'testing'].includes(belt.state));
  const gateMs = () => (belt.cfg && belt.cfg.gateMs) || 2000;
  let tickAt = 0, looping = false, popTimer;

  function tick() {
    const now = performance.now();
    if (running()) belt.travel += (belt.back ? -1 : 1) * (now - tickAt) * belt.rpm / REF_RPM;
    tickAt = now;
  }

  function startLoop() {
    if (looping || !running()) return;
    looping = true;
    requestAnimationFrame(frame);
  }
  function frame() {
    tick();
    draw();
    looping = running();
    if (looping) requestAnimationFrame(frame);
  }

  function draw() {
    const perMs = (ARM_X - CAM_X) / gateMs();   // % of the scene per ms of travel
    const px = belt.travel * perMs / 100 * $('scene').clientWidth;
    $('scBelt').style.backgroundPositionX = (px % 24) + 'px';
    document.querySelectorAll('#scene .roller').forEach((r) => { r.style.transform = `rotate(${(px * 7) % 360}deg)`; });
    belt.cards.slice().forEach((c) => {
      if (c.dropped) return;
      const x = CAM_X + (belt.travel - c.from) * perMs;
      c.el.style.left = Math.min(x, c.bad ? ARM_X : END_X) + '%';   // a spoiled card waits at the arm
      if (!c.bad && x >= END_X) dropCard(c);
    });
  }

  function addCard(n, verdict, bad, pic, icon) {
    const el = document.createElement('div');
    el.className = 'sc-card ' + (VERDICT_NAME[verdict] ? verdict : '');
    if (pic) el.style.backgroundImage = `url(${pic})`;
    if (icon) el.innerHTML = `<svg aria-hidden="true"><use href="img/food.svg#${icon}"></use></svg>`;
    $('scCards').appendChild(el);
    belt.cards.push({ n, bad, from: belt.travel, el });
    draw();
  }
  function removeCard(c) {
    c.el.remove();
    belt.cards = belt.cards.filter((x) => x !== c);
  }
  function dropCard(c) {
    if (c.dropped) return;
    c.dropped = true;
    c.el.style.left = (c.bad ? ARM_X : END_X + 4) + '%';
    c.el.classList.add('drop');
    setTimeout(() => removeCard(c), 900);
  }
  function forgetCards() {
    clearCards();
    belt.log.forEach((x) => { if (!x.done) { x.done = true; x.bin = ''; } });
  }
  function clearCards() { belt.cards.slice().forEach(removeCard); setArm(false); }

  function setArm(closed) {
    belt.armClosed = closed;
    $('scArm').classList.toggle('closed', closed);
    const c = belt.cfg;
    $('scServoText').textContent = '2. Servo' + (c ? ` ${closed ? c.push : c.rest}°` : '');
  }

  function popup(verdict, bad) {
    const p = $('scPop');
    const hold = 'Servo closed until it is in the tray';
    const text = {
      fresh: ['✓ Good food', 'Rides to the end'],
      soon: ['! Eat soon', bad ? hold : 'Rides to the end'],
      spoiled: ['✗ Spoiled food', bad ? hold : 'Servo is off, rides to the end'],
    }[verdict];
    if (!text) return;
    p.className = 'sc-pop ' + verdict;
    p.innerHTML = `${text[0]}<small>${text[1]}</small>`;
    p.hidden = true;
    void p.offsetWidth;   // restart the animation
    p.hidden = false;
    clearTimeout(popTimer);
    popTimer = setTimeout(() => { p.hidden = true; }, 2400);
  }

  // How long the servo stays closed for a spoiled card at this motor speed. It is set in
  // seconds but kept as belt travel, so a slower motor gets a longer time by itself.
  const holdSeconds = (rpm) => (gateMs() + ((belt.cfg && belt.cfg.clearMs) || 8000)) * REF_RPM / rpm / 1000;
  function showHold(rpm) {
    const hold = holdSeconds(rpm), run = belt.cfg ? belt.cfg.runMs / 1000 : 15;
    if (document.activeElement !== $('bServo')) $('bServo').value = hold.toFixed(1);
    if (document.activeElement !== $('bRun')) $('bRun').value = run;
    $('servoHold').textContent = 'The servo time is for this motor speed: slower motor, longer time.'
      + (hold > run ? ` The servo needs longer than the rotation time, so for each card the belt runs ${hold.toFixed(1)} s.` : '');
  }

  function showSpeed(rpm) {
    $('bSpeed').value = rpm;
    $('bSpeedOut').textContent = rpm + ' RPM' + (rpm === DEF_RPM ? ' · safe speed' : '');
    showHold(rpm);
  }

  // Rotation and servo time are sent as soon as they are changed. The ESP32 answers with
  // what it saved, and that fills the boxes in again.
  function sendTimes() {
    const c = belt.cfg;
    if (!c) return;
    const sec = (id, old) => { const v = parseFloat($(id).value); return v > 0 ? Math.min(120, v) : old; };
    const run = sec('bRun', c.runMs / 1000), now = holdSeconds(belt.rpm);
    const hold = $('bServo').value === now.toFixed(1) ? now : sec('bServo', now);   // unchanged: keep it exact
    const least = (c.gateMs + 200) * REF_RPM / belt.rpm / 1000;
    if (hold < least) toast(`The card needs ${(c.gateMs * REF_RPM / belt.rpm / 1000).toFixed(1)} s to reach the servo, so it can't open sooner.`);
    const clear = Math.round(Math.min(120000, Math.max(hold, least) * 1000 * belt.rpm / REF_RPM - c.gateMs));
    send(`CFG|${c.gateMs}|${clear}|${Math.round(Math.max(1, run) * 1000)}`);
  }

  // ---------- hardware test ----------
  const TEST_S = 10;
  const turns = () => (belt.rpm * TEST_S / 60).toFixed(1).replace('.0', '');
  // "Test both": motor forward, motor backward, then the servo. Each starts when the last has finished.
  const hwTest = { queue: [], servo: false };

  function nextTest() {
    if (belt.state !== 'stopped' || hwTest.servo || !hwTest.queue.length) return;
    send(hwTest.queue.shift());
  }
  function endTests() { hwTest.queue = []; hwTest.servo = false; }

  function renderHwTest() {
    const motor = belt.state === 'testing';
    const busy = motor || hwTest.servo || hwTest.queue.length > 0;
    $('motorTestMsg').textContent = hwTest.servo ? `Servo: ${belt.cfg.rest}° to ${belt.cfg.push}° and back.`
      : motor ? `Gear motor turning ${belt.back ? 'backward' : 'forward'} at ${belt.rpm} RPM.`
      : `Take all cards off the belt and keep hands clear of the servo arm. The motor turns for ${TEST_S} s: at ${belt.rpm} RPM you should count about ${turns()} turns. "Test both" runs the motor forward and backward for 3 s each, then the servo.`;
    ['testFwd', 'testBack', 'beltTestArm', 'testBoth'].forEach((id) => {
      $(id).disabled = !belt.connected || !belt.cfg || busy || belt.state !== 'stopped' || measure.step > 0;
    });
    $('testStop').disabled = !busy;
  }

  // ---------- timing setup ----------
  // Two taps measure the belt travel from the camera to the servo. Travel is counted
  // in ms at 30 RPM, so it is right at any speed.
  const measure = { step: 0, from: 0, running: false };

  function endMeasure() {
    measure.step = 0;
    measure.running = false;
    const c = belt.cards.find((x) => x.n === -1);
    if (c) removeCard(c);
  }

  async function measureNext() {
    if (measure.step === 0) { measure.step = 1; render(); return; }
    if (measure.step === 1) {
      Object.assign(measure, { step: 2, running: false, from: belt.travel });
      addCard(-1, '', false);
      render();
      await send('RUN');
      return;
    }
    tick();
    const ms = Math.round(belt.travel - measure.from);
    endMeasure();
    await send('STOP');
    if (ms < 200 || ms > 20000) toast('That was too ' + (ms < 200 ? 'short' : 'long') + ' to be right. Please try again.');
    else {
      await send(`CFG|${ms}|${belt.cfg.clearMs}`);
      toast(`Travel time set to ${(ms / 1000).toFixed(1)} s. Take the card off the belt.`);
    }
    render();
  }

  async function measureCancel() {
    const moved = measure.step === 2;
    endMeasure();
    render();
    if (moved) await send('STOP');
  }

  function renderMeasure() {
    const { step, running: on } = measure;
    $('measureMsg').textContent = ['Measures how long a card takes from the camera to the servo and fills in the travel time.',
      'Put a card under the camera. Tap the button and the motor starts.',
      on ? 'Tap the moment the card reaches the servo arm.' : 'Starting the motor…'][step];
    $('measureGo').textContent = ['Start timing setup', 'Card leaves the camera', 'Card is at the servo'][step];
    $('measureGo').disabled = !belt.connected || !belt.cfg || (step < 2 ? belt.state !== 'stopped' : !on);
    $('measureCancel').hidden = step === 0;
  }

  // ---------- session summary ----------
  function renderSession() {
    const s = belt.stats, unsure = s.items - s.fresh - s.soon - s.spoiled;
    const pct = (v) => Math.round((v / s.items) * 100);
    $('sesLine').textContent = s.items
      ? `${s.items} card${s.items === 1 ? '' : 's'} sorted${belt.demo ? ' in the demo' : ''}, ${s.pushed} pushed into the spoiled tray.`
      : 'No cards sorted yet.';
    const rows = [['Fresh', s.fresh, 'fresh'], ['Eat soon', s.soon, 'soon'], ['Spoiled', s.spoiled, 'spoiled'], ['Not sure', unsure, '']];
    const max = Math.max(1, ...rows.map((r) => r[1]));
    $('sesChart').innerHTML = rows.map(([k, v, cls]) => {
      const text = v ? `${v} (${pct(v)}%)` : '0';
      return `<div class="ses-row ${cls}" title="${k}: ${text}"><span>${k}</span><div><i style="width:calc((100% - 6em) * ${v / max})"></i><span>${text}</span></div></div>`;
    }).join('');
    $('sesCsv').disabled = $('sesReset').disabled = !belt.log.length;
  }

  function sessionCsv() {
    // Quote everything; a leading = + - @ would run as a formula in Excel.
    const cell = (v) => '"' + String(v == null ? '' : v).replace(/^[=+\-@]/, "'$&").replace(/"/g, '""') + '"';
    const rows = belt.log.slice().reverse().map((x) => [x.n, new Date(x.at).toLocaleString(), VERDICT_NAME[x.verdict] || x.verdict, x.index, x.label,
      x.bin === 'spoiled' ? 'Spoiled tray' : x.bin === 'belt' ? 'Good box' : x.done ? 'Unknown' : 'On the belt', belt.demo ? 'Demo' : 'Conveyor']);
    return [['Card', 'Time', 'Result', 'Freshness index', 'Label', 'Went to', 'Source'], ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
  }

  function downloadCsv() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + sessionCsv()], { type: 'text/csv' }));
    a.download = `freshscan-session${belt.demo ? '-demo' : ''}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function resetSession() {
    belt.stats = noStats();
    belt.log = belt.log.filter((x) => !x.done);   // cards still on the belt count when they land
    render();
  }

  // ---------- panel ----------
  function setStatus(t) { $('beltStatus').textContent = t; }

  function render() {
    const c = belt.connected;
    $('beltConnect').textContent = c ? 'Disconnect' : 'Connect conveyor';
    const demo = Boolean(belt.demo);
    $('beltConnect').hidden = demo;
    $('beltDemo').hidden = c && !demo;
    $('beltDemo').textContent = demo ? 'Exit demo' : 'Try demo';
    $('beltSample').hidden = !demo;
    document.body.classList.toggle('belt-live', c);
    $('beltChip').className = 'chip-belt ' + (demo ? 'demo' : c ? 'on' : '');
    $('beltChip').textContent = demo ? 'Demo, no ESP32' : c ? 'Connected' : 'Not connected';
    ['beltStop', 'beltSave', 'beltJog', 'bSpeed', 'bRun', 'bServo'].forEach((id) => { $(id).disabled = !c; });
    $('bDir').disabled = !c || !belt.cfg || belt.state !== 'stopped' || measure.step > 0;
    $('beltRun').disabled = !c || belt.state !== 'stopped' || measure.step > 0;
    $('beltSample').disabled = belt.state === 'testing';
    showHold(belt.rpm);
    const msg = !c ? 'Connect to the ESP32 conveyor ("FreshBelt") over Bluetooth.'
      : belt.state === 'testing' ? `Motor test: turning ${belt.back ? 'backward' : 'forward'}…`
      : belt.state === 'stopped' ? 'Motor off. It starts when Check food finds food.'
      : belt.timed ? `Motor on, stops by itself after ${Math.max(belt.timed / 1000, holdSeconds(belt.rpm)).toFixed(1).replace('.0', '')} s.` : 'Motor on until you tap Motor off.';
    setStatus(msg);
    renderSession();
    renderMeasure();
    renderHwTest();
    $('beltLog').innerHTML = belt.log.slice(0, 5).map((x) =>
      `<div class="belt-row"><span>#${x.n}</span><span class="pill ${esc(x.verdict)}">${esc(VERDICT_NAME[x.verdict] || x.verdict)}</span><span>${x.index !== undefined && x.index !== '' ? 'Index ' + esc(x.index) : ''}</span><span class="muted">${x.bin === 'spoiled' ? 'Pushed off → spoiled tray' : x.bin === 'belt' ? 'Past the servo → good box' : x.done ? '' : 'On the belt'}</span></div>`).join('') || '<p class="muted small">No items yet.</p>';
  }

  function fillForm() {
    const c = belt.cfg;
    if (!c) return;
    $('bGate').value = (c.gateMs / 1000).toFixed(1);
    $('bDir').value = c.back ? 'B' : 'F';
    $('bSort').checked = c.sort;
    if (Number.isFinite(c.rest)) $('bRest').value = c.rest;
    if (Number.isFinite(c.push)) $('bPush').value = c.push;
    showSpeed(belt.rpm);
    setArm(Boolean(belt.armClosed));
  }

  async function save() {
    const sec = (id, lo, hi) => Math.round(Math.max(lo, Math.min(hi, parseFloat($(id).value) || lo)) * 1000);
    const deg = (id) => Math.max(0, Math.min(180, parseInt($(id).value, 10) || 0));
    // Read the whole form first: each answer from the ESP32 fills it in again.
    const lines = [
      'RPM|' + $('bSpeed').value,
      `CFG|${sec('bGate', 0.2, 20)}|${belt.cfg.clearMs}`,
      'SORT|' + ($('bSort').checked ? 1 : 0),
      `SA|${deg('bRest')}|${deg('bPush')}`,
    ];
    for (const l of lines) await send(l);
    toast(belt.demo ? 'Demo settings changed.' : 'Conveyor settings sent to the ESP32.');
  }

  function bind() {
    $('beltConnect').onclick = () => (belt.connected ? disconnect() : connect());
    $('beltRun').onclick = () => send('RUN');
    $('beltDemo').onclick = () => (belt.demo ? stopDemo() : startDemo());
    $('beltSample').onclick = scanSample;
    $('testFwd').onclick = () => send(`TMOTOR|F|${TEST_S * 1000}`);
    $('testBack').onclick = () => send(`TMOTOR|B|${TEST_S * 1000}`);
    $('testStop').onclick = () => send('STOP');
    $('testBoth').onclick = () => { hwTest.queue = ['TMOTOR|F|3000', 'TMOTOR|B|3000', 'TSORT']; nextTest(); };
    $('measureGo').onclick = measureNext;
    $('measureCancel').onclick = measureCancel;
    $('sesCsv').onclick = downloadCsv;
    $('sesReset').onclick = resetSession;
    $('beltStop').onclick = () => send('STOP');
    $('beltJog').onclick = () => send('JOG|400');
    $('beltTestArm').onclick = () => send('TSORT');
    $('beltSave').onclick = save;
    $('bSpeed').oninput = () => showSpeed(+$('bSpeed').value);
    $('bRun').onchange = $('bServo').onchange = (e) => { e.target.blur(); sendTimes(); };
    $('bDir').onchange = () => send('DIR|' + $('bDir').value);
    $('bSpeed').onchange = () => send('RPM|' + $('bSpeed').value);
    // Escape on a laptop: emergency stop.
    addEventListener('keydown', (e) => {
      if (belt.connected && (e.key === 'Escape') && !e.repeat) send('STOP');
    });
    render();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
  belt._handle = handle;   // for tests
  belt._onData = onData;
  belt._csv = sessionCsv;
})();
