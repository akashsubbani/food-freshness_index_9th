/*
  FreshBelt: connects FreshScan to the ESP32 conveyor over Bluetooth (Web Bluetooth,
  Nordic UART Service). When the belt stops with food under the camera the ESP32
  sends AT|n; we scan with the camera and answer R|n|verdict|index|label. The ESP32
  then follows the card: spoiled ones are pushed into the tray by the servo half way
  along, the rest fall off the end. The scene in the panel mirrors that.
  Protocol details are at the top of firmware/FreshBelt_ESP32/FreshBelt_ESP32.ino.
*/
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  const RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';  // we write
  const TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';  // ESP32 notifies
  const VERDICT_NAME = { fresh: 'Fresh', soon: 'Eat soon', spoiled: 'Spoiled', other: 'Not food', unsure: 'Not sure', timeout: 'No answer' };

  const SAFE_RPM = 40;   // default speed and the mark on the slider
  const REF_RPM = 30;    // travel times are given at this speed
  // Scene positions in % of its width (match .scene in styles.css).
  const CAM_X = 14, ARM_X = 43, END_X = 84;

  // Cards the demo "scans" when there is no camera. null = an empty place on the belt.
  const SAMPLES = [
    { icon: 'apple', name: 'Apple', verdict: 'fresh', index: 94 },
    { icon: 'banana', name: 'Banana', verdict: 'spoiled', index: 9 },
    { icon: 'bread', name: 'Bread', verdict: 'fresh', index: 88 },
    null,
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
    motor: 'A', rpm: SAFE_RPM, fw: 0,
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

  const canScan = () => { const a = window.FreshScanApp; return Boolean(a && a.cameraOn() && a.net && a.samples.length); };

  function scanSample(n) {
    const s = SAMPLES[belt.sampleNo++ % SAMPLES.length];
    if (!s && belt.motor === 'M') { scanSample(n); return; }
    if (!s) { send(`R|${n}|other||`); return; }
    belt.lastScan = { verdict: s.verdict, index: s.index, label: s.name, icon: s.icon };
    window.FreshScanApp.say(s.verdict);
    send(`R|${n}|${s.verdict}|${s.index}|${s.name}`);
  }

  // The ESP32 sends one message per notification (no newline); a newline also splits.
  function onData(text) {
    text.split(/\r?\n/).forEach((line) => handle(line.trim()));
  }

  // ---------- messages from the ESP32 ----------
  async function handle(line) {
    if (!line) return;
    const f = line.split('|');
    switch (f[0]) {
      case 'HELLO':
        if (!(parseFloat(f[2]) >= 2.1)) { toast('The ESP32 has old firmware. Upload the new FreshBelt_ESP32 sketch.'); break; }
        belt.cfg = { mode: f[3], runMs: +f[4], dwellMs: +f[6], timeoutMs: +f[7], settleMs: +f[8], sort: f[9] === '1', rest: +f[11], push: +f[12], gateMs: +f[14], clearMs: +f[15] };
        belt.fw = parseFloat(f[2]);
        belt.rpm = +f[5] || SAFE_RPM;
        belt.motor = f[13] === 'M' ? 'M' : 'A';
        if (f[10] === '0') {   // the board has just been switched on
          forgetCards();
        }
        fillForm();
        render();
        break;
      case 'STATE':
        tick();
        belt.state = f[1];
        belt.back = f[1] === 'testing' && f[2] === 'B';
        if (f[1] === 'testing') forgetCards();   // the ESP32 forgets them too
        if (f[1] === 'waiting') { belt.current = +f[2]; belt.empty = false; }
        if (f[1] === 'stopped') belt.empty = false;
        if (measure.step === 2) {
          if (f[1] === 'manual') measure.running = true;
          else if (f[1] === 'stopped' && measure.running) { endMeasure(); toast('Timing setup cancelled: the belt stopped.'); }
        }
        render();
        startLoop();
        nextTest();
        break;
      case 'RPM':
        tick();
        belt.rpm = +f[1] || SAFE_RPM;
        showSpeed(belt.rpm);
        renderHwTest();
        break;
      case 'MOTOR':
        belt.motor = f[1] === 'M' ? 'M' : 'A';
        render();
        break;
      case 'CARD':
        cardScanned(+f[1], f[2], f[3] === '1');
        break;
      case 'EMPTY': {
        const n = +f[1], old = belt.cards.find((x) => x.n === n);
        if (old) removeCard(old);
        belt.log = belt.log.filter((x) => x.n !== n || x.done);
        belt.empty = true;
        render();
        break;
      }
      case 'GATE':
        setArm(f[1] === '1');
        hwTest.servo = f[1] === '1' && f[2] === '0';   // card 0 = servo test
        renderHwTest();
        nextTest();
        break;
      case 'AT':
        await scanItem(+f[1]);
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

  // Food is under the camera: scan it and send the answer back.
  async function scanItem(n) {
    const app = window.FreshScanApp;
    belt.current = n;
    setStatus(`Item ${n} under the camera, scanning…`);
    if (belt.demo && !canScan()) {
      const demo = belt.demo;
      setTimeout(() => { if (belt.demo === demo && belt.state === 'waiting') scanSample(n); }, 900);
      return;
    }
    if (!app || !app.cameraOn()) {
      toast('Turn on the camera so the conveyor items can be scanned.');
      await send(`R|${n}|unsure||Camera off`);
      return;
    }
    const r = await app.check(true, { wait: true, source: 'belt' });
    if (!r) { await send(`R|${n}|unsure||Not trained`); return; }
    const idx = r.verdict === 'other' || r.verdict === 'unsure' ? '' : r.index;
    rememberScan(r, idx);
    await send(`R|${n}|${r.verdict}|${idx}|${field(r.top.name)}`);
  }

  // The person taps Check food: the servo reacts by itself. In automatic mode this works
  // while the belt is stopped; when it runs, the belt asks for its own scans.
  belt.manualResult = (r) => {
    if (!belt.connected || belt.state === 'testing') return;
    if (belt.motor === 'A' && (belt.state !== 'stopped' || !(belt.fw >= 2.3))) return;
    const idx = r.verdict === 'other' || r.verdict === 'unsure' ? '' : r.index;
    rememberScan(r, idx);
    send(`R|0|${r.verdict}|${idx}|${field(r.top.name)}`);
  };

  function rememberScan(r, index) {
    const c = window.FreshScanApp.lastCanvas;
    belt.lastScan = { verdict: r.verdict, index, label: r.top.name, pic: c ? c.toDataURL('image/jpeg', 0.6) : '' };
  }

  // The ESP32 accepted a scan and is now following that card.
  function cardScanned(n, verdict, bad) {
    const s = belt.lastScan && belt.lastScan.verdict === verdict ? belt.lastScan : {};
    belt.lastScan = null;
    // Same number again = the same card was checked twice before the belt moved.
    belt.log = belt.log.filter((x) => x.n !== n || x.done);
    belt.log.unshift({ n, verdict, index: s.index, label: s.label, at: Date.now() });

    const old = belt.cards.find((x) => x.n === n);
    if (old) removeCard(old);
    if (verdict !== 'other') addCard(n, verdict, bad, s.pic, s.icon);   // "Not food" is usually the empty belt
    popup(verdict, bad);
    render();
  }

  // ---------- conveyor animation ----------
  const running = () => belt.connected && (['moving', 'manual', 'testing'].includes(belt.state));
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
    const hold = running() || belt.motor === 'A' && belt.state !== 'stopped' ? 'Servo closed until it is in the tray' : 'Servo closed, start the belt';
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

  // How long the servo stays closed for a spoiled card: the time the card needs to reach
  // it and fall, at this motor speed. The ESP32 works it out the same way.
  const holdSeconds = (rpm) => (gateMs() + ((belt.cfg && belt.cfg.clearMs) || 1000)) * REF_RPM / rpm / 1000;
  function showHold(rpm) {
    $('servoHold').innerHTML = `Spoiled food at <b>${rpm} RPM</b>: the servo stays closed for <b>${holdSeconds(rpm).toFixed(1)} s</b> of belt movement, until the card has fallen into the tray.`;
  }

  function showSpeed(rpm) {
    $('bSpeed').value = rpm;
    const out = $('bSpeedOut');
    out.textContent = `${rpm} RPM · ${rpm > SAFE_RPM ? 'above safe speed, cards may slip' : rpm === SAFE_RPM ? 'safe speed' : 'safe'}`;
    out.classList.toggle('fast', rpm > SAFE_RPM);
    showHold(rpm);  }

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
    const old = belt.connected && belt.fw < 2.2, motor = belt.state === 'testing';
    const busy = motor || hwTest.servo || hwTest.queue.length > 0;
    $('motorTestMsg').textContent = old ? 'Upload the new FreshBelt_ESP32 sketch (2.2) to use the hardware test.'
      : hwTest.servo ? `Servo: ${belt.cfg.rest}° to ${belt.cfg.push}° and back.`
      : motor ? `Gear motor turning ${belt.back ? 'backward' : 'forward'} at ${belt.rpm} RPM.`
      : `Take all cards off the belt and keep hands clear of the servo arm. The motor turns for ${TEST_S} s: at ${belt.rpm} RPM you should count about ${turns()} turns. "Test both" runs the motor forward and backward for 3 s each, then the servo.`;
    ['testFwd', 'testBack', 'beltTestArm', 'testBoth'].forEach((id) => {
      $(id).disabled = !belt.connected || !belt.cfg || old || busy || belt.state !== 'stopped' || measure.step > 0;
    });
    $('testStop').disabled = !busy;
  }
  // ---------- timing setup ----------
  // Two taps measure the belt travel from the camera to the servo. Travel is counted
  // in ms at 30 RPM, so it is right at any speed.
  const measure = { step: 0, from: 0, running: false, motor: 'A' };

  function endMeasure() {
    measure.step = 0;
    measure.running = false;
    const c = belt.cards.find((x) => x.n === -1);
    if (c) removeCard(c);
  }

  async function measureNext() {
    if (measure.step === 0) { measure.step = 1; render(); return; }
    if (measure.step === 1) {
      Object.assign(measure, { step: 2, running: false, motor: belt.motor, from: belt.travel });
      addCard(-1, '', false);
      render();
      await send('MOTOR|M');
      await send('RUN');
      return;
    }
    tick();
    const ms = Math.round(belt.travel - measure.from);
    endMeasure();
    await send('STOP');
    if (measure.motor === 'A') await send('MOTOR|A');
    if (ms < 200 || ms > 20000) toast('That was too ' + (ms < 200 ? 'short' : 'long') + ' to be right. Please try again.');
    else {
      const c = belt.cfg;
      await send(`CFG|${c.runMs}|${belt.rpm}|${c.dwellMs}|${c.timeoutMs}|${c.settleMs}|${ms}|${c.clearMs}`);
      toast(`Travel time set to ${(ms / 1000).toFixed(1)} s. Take the card off the belt.`);
    }
    render();
  }

  async function measureCancel() {
    const moved = measure.step === 2;
    endMeasure();
    render();
    if (moved) { await send('STOP'); if (measure.motor === 'A') await send('MOTOR|A'); }
  }

  function renderMeasure() {
    const { step, running: on } = measure;
    $('measureMsg').textContent = ['Measures how long a card takes from the camera to the servo and fills in the travel time.',
      'Put a card under the camera. Tap the button and the belt starts moving.',
      on ? 'Tap the moment the card reaches the servo arm.' : 'Starting the belt…'][step];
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
    $('beltSample').hidden = !demo || belt.motor !== 'M';
    document.body.classList.toggle('belt-live', c);
    $('beltChip').className = 'chip-belt ' + (demo ? 'demo' : c ? 'on' : '');
    $('beltChip').textContent = demo ? 'Demo, no ESP32' : c ? 'Connected' : 'Not connected';
    ['beltRun', 'beltStop', 'beltSave', 'beltJog'].forEach((id) => { $(id).disabled = !c; });
    const manual = belt.motor === 'M';
    ['motorAuto', 'motorManual', 'bSpeed'].forEach((id) => { $(id).disabled = !c; });
    [['motorAuto', !manual], ['motorManual', manual]].forEach(([id, on]) => {
      $(id).classList.toggle('on', on);
      $(id).setAttribute('aria-checked', String(on));
    });
    $('beltRun').disabled = !c || belt.state !== 'stopped';
    $('beltRun').textContent = manual ? 'Motor on' : 'Start belt';
    $('beltStop').textContent = manual ? 'Motor off' : 'STOP';
    $('motorHint').textContent = manual
      ? 'You switch the motor on and off. Put a card under the camera and tap Check food: the servo still reacts by itself.'
      : 'The belt stops for each scan and moves on by itself. While it is stopped you can also tap Check food.';
    showHold(belt.rpm);
    $('scene').classList.toggle('scanning', c && belt.state === 'waiting');
    const msg = !c ? 'Connect to the ESP32 conveyor ("FreshBelt") over Bluetooth.'
      : belt.state === 'moving' ? (belt.empty ? 'No card there, moving on…' : 'Belt moving…')
      : belt.state === 'waiting' ? `Item ${belt.current || ''} under the camera, scanning…`
      : belt.state === 'showing' ? 'Showing result…'
      : belt.state === 'testing' ? `Motor test: turning ${belt.back ? 'backward' : 'forward'}…`
      : belt.state === 'manual' ? 'Motor on (manual).'
      : manual ? 'Motor off (manual).'
      : 'Belt stopped.';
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
    $('bMode').value = c.mode === 'S' ? 'S' : 'T';
    $('bRun').value = (c.runMs / 1000).toFixed(1);
    $('bGate').value = (c.gateMs / 1000).toFixed(1);
    $('bClear').value = (c.clearMs / 1000).toFixed(1);
    $('bDwell').value = (c.dwellMs / 1000).toFixed(1);
    $('bSettle').value = (c.settleMs / 1000).toFixed(1);
    $('bTimeout').value = Math.round(c.timeoutMs / 1000);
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
      'MODE|' + $('bMode').value,
      `CFG|${sec('bRun', 0.3, 20)}|${$('bSpeed').value}|${sec('bDwell', 0.2, 10)}|${sec('bTimeout', 2, 60)}|${sec('bSettle', 0, 3)}|${sec('bGate', 0.2, 20)}|${sec('bClear', 0.2, 5)}`,
      'SORT|' + ($('bSort').checked ? 1 : 0),
      `SA|${deg('bRest')}|${deg('bPush')}`,
    ];
    for (const l of lines) await send(l);
    toast(belt.demo ? 'Demo settings changed.' : 'Conveyor settings sent to the ESP32.');
  }

  function bind() {
    $('beltConnect').onclick = () => (belt.connected ? disconnect() : connect());
    $('beltRun').onclick = async () => {
      const app = window.FreshScanApp;
      if (belt.motor === 'A' && !belt.demo && app && !app.cameraOn()) await app.startCamera();
      send('RUN');
    };
    $('beltDemo').onclick = () => (belt.demo ? stopDemo() : startDemo());
    $('beltSample').onclick = () => scanSample(0);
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
    $('motorAuto').onclick = () => send('MOTOR|A');
    $('motorManual').onclick = () => send('MOTOR|M');
    $('bSpeed').oninput = () => showSpeed(+$('bSpeed').value);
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
