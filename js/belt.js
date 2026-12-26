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

  const SAFE_RPM = 30;
  // Scene positions in % of its width (match .scene in styles.css).
  const CAM_X = 14, ARM_X = 43, END_X = 84;

  const belt = {
    device: null, rx: null, queue: Promise.resolve(),
    connected: false, state: 'stopped', cfg: null,
    stats: { items: 0, fresh: 0, soon: 0, spoiled: 0, pushed: 0 },
    log: [],
    motor: 'A', rpm: SAFE_RPM,
    travel: 0,        // how far the belt has moved, in ms at 30 RPM
    cards: [],        // cards drawn on the belt
    lastScan: null,
  };
  window.FreshBelt = belt;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toast = (m) => (window.FreshScanApp && window.FreshScanApp.toast ? window.FreshScanApp.toast(m) : console.log(m));
  // Fields are split on '|', so strip it (and anything unprintable) from labels.
  const field = (s) => String(s == null ? '' : s).replace(/[^\x20-\x7E]/g, '').replace(/\|/g, '/').slice(0, 40);

  // ---------- Bluetooth ----------
  function send(line) {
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
    render();
    toast('Conveyor disconnected. The belt stops by itself.');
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
        if (!(parseFloat(f[2]) >= 2)) { toast('The ESP32 has old firmware. Upload the new FreshBelt_ESP32 sketch.'); break; }
        belt.cfg = { mode: f[3], runMs: +f[4], dwellMs: +f[6], timeoutMs: +f[7], settleMs: +f[8], sort: f[9] === '1', rest: +f[11], push: +f[12], gateMs: +f[14], clearMs: +f[15] };
        belt.rpm = +f[5] || SAFE_RPM;
        belt.motor = f[13] === 'M' ? 'M' : 'A';
        if (f[10] === '0') clearCards();   // the board has just been switched on
        fillForm();
        render();
        break;
      case 'STATE':
        tick();
        belt.state = f[1];
        if (f[1] === 'waiting') belt.current = +f[2];
        render();
        startLoop();
        break;
      case 'RPM':
        tick();
        belt.rpm = +f[1] || SAFE_RPM;
        showSpeed(belt.rpm);
        break;
      case 'MOTOR':
        belt.motor = f[1] === 'M' ? 'M' : 'A';
        render();
        break;
      case 'CARD':
        cardScanned(+f[1], f[2], f[3] === '1');
        break;
      case 'GATE':
        setArm(f[1] === '1');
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
        toast(f[1] === 'stop' ? 'STOP button pressed on the conveyor.' : 'START button pressed on the conveyor.');
        break;
      case 'ERR':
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
    if (!app || !app.cameraOn()) {
      toast('Start the camera so the conveyor items can be scanned.');
      await send(`R|${n}|unsure||Camera off`);
      return;
    }
    const r = await app.check(true, { wait: true, source: 'belt' });
    if (!r) { await send(`R|${n}|unsure||Not trained`); return; }
    const idx = r.verdict === 'other' || r.verdict === 'unsure' ? '' : r.index;
    rememberScan(r, idx);
    await send(`R|${n}|${r.verdict}|${idx}|${field(r.top.name)}`);
  }

  // Manual motor: the person taps Check freshness, the servo still reacts by itself.
  belt.manualResult = (r) => {
    if (!belt.connected || belt.motor !== 'M') return;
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
    belt.log = belt.log.slice(0, 30);
    const old = belt.cards.find((x) => x.n === n);
    if (old) removeCard(old);
    if (verdict !== 'other') addCard(n, verdict, bad, s.pic);   // "Not food" is usually the empty belt
    popup(verdict, bad);
    render();
  }

  // ---------- conveyor animation ----------
  const running = () => belt.connected && (belt.state === 'moving' || belt.state === 'manual');
  const gateMs = () => (belt.cfg && belt.cfg.gateMs) || 2000;
  let tickAt = 0, looping = false, popTimer;

  function tick() {
    const now = performance.now();
    if (running()) belt.travel += (now - tickAt) * belt.rpm / SAFE_RPM;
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

  function addCard(n, verdict, bad, pic) {
    const el = document.createElement('div');
    el.className = 'sc-card ' + (VERDICT_NAME[verdict] ? verdict : '');
    if (pic) el.style.backgroundImage = `url(${pic})`;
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
  function clearCards() { belt.cards.slice().forEach(removeCard); setArm(false); }

  function setArm(closed) {
    belt.armClosed = closed;
    $('scArm').classList.toggle('closed', closed);
    const c = belt.cfg;
    $('scServoText').textContent = '2. Servo' + (c ? ` ${closed ? c.push : c.rest}°` : '');
  }

  function popup(verdict, bad) {
    const p = $('scPop');
    const text = {
      fresh: ['✓ Good food', 'Rides to the end'],
      soon: ['! Eat soon', bad ? 'Servo pushes it into the tray' : 'Rides to the end'],
      spoiled: ['✗ Spoiled food', bad ? 'Servo pushes it into the tray' : 'Servo is off, rides to the end'],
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

  function showSpeed(rpm) {
    $('bSpeed').value = rpm;
    const out = $('bSpeedOut');
    out.textContent = `${rpm} RPM · ${rpm > SAFE_RPM ? 'above safe speed, cards may slip' : rpm === SAFE_RPM ? 'safe speed' : 'slow'}`;
    out.classList.toggle('fast', rpm > SAFE_RPM);
  }

  // ---------- panel ----------
  function setStatus(t) { $('beltStatus').textContent = t; }

  function render() {
    const c = belt.connected;
    $('beltConnect').textContent = c ? 'Disconnect' : 'Connect conveyor';
    $('beltChip').className = 'chip-belt ' + (c ? 'on' : '');
    $('beltChip').textContent = c ? 'Connected' : 'Not connected';
    ['beltRun', 'beltStop', 'beltSave', 'beltJog', 'beltTestArm'].forEach((id) => { $(id).disabled = !c; });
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
      ? 'You switch the motor on and off. Put a card under the camera and tap Check freshness: the servo still reacts by itself.'
      : 'The belt stops for each scan and moves on by itself.';
    $('scene').classList.toggle('scanning', c && belt.state === 'waiting');
    const msg = !c ? 'Connect to the ESP32 conveyor ("FreshBelt") over Bluetooth.'
      : belt.state === 'moving' ? 'Belt moving…'
      : belt.state === 'waiting' ? `Item ${belt.current || ''} under the camera, scanning…`
      : belt.state === 'showing' ? 'Showing result…'
      : belt.state === 'manual' ? 'Motor on (manual).'
      : manual ? 'Motor off (manual).'
      : 'Belt stopped.';
    setStatus(msg);
    const s = belt.stats;
    $('beltStats').innerHTML = [['Items', s.items, ''], ['Fresh', s.fresh, 'fresh'], ['Eat soon', s.soon, 'soon'], ['Spoiled (pushed off)', s.spoiled, 'spoiled']]
      .map(([k, v, cls]) => `<div class="stat ${cls}"><b>${v}</b><span>${k}</span></div>`).join('');
    $('beltLog').innerHTML = belt.log.slice(0, 8).map((x) =>
      `<div class="belt-row"><span>#${x.n}</span><span class="pill ${esc(x.verdict)}">${esc(VERDICT_NAME[x.verdict] || x.verdict)}</span><span>${x.index !== undefined && x.index !== '' ? 'Index ' + esc(x.index) : ''}</span><span class="muted">${x.bin === 'spoiled' ? 'Pushed off → spoiled tray' : x.bin === 'belt' ? 'Past the servo → good box' : 'On the belt'}</span></div>`).join('') || '<p class="muted small">No items yet.</p>';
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
    toast('Conveyor settings sent to the ESP32.');
  }

  function bind() {
    $('beltConnect').onclick = () => (belt.connected ? disconnect() : connect());
    $('beltRun').onclick = async () => {
      const app = window.FreshScanApp;
      if (belt.motor === 'A' && app && !app.cameraOn()) await app.startCamera();
      send('RUN');
    };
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
})();
