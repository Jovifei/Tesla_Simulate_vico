import test from 'node:test';
import assert from 'node:assert/strict';
import {MotionInput} from '../src/motion-input.mjs';

class Events {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  emit(type, event = {}) { for (const fn of [...(this.listeners.get(type) || [])]) fn(event); }
}
function rig(requestPermission = () => Promise.resolve('granted')) {
  const win = new Events(), doc = new Events();
  let time = 0, interval = null;
  Object.assign(win, {isSecureContext: true, DeviceMotionEvent: {requestPermission},
    setInterval(fn) { interval = fn; return 1; }, clearInterval() { interval = null; }});
  doc.hidden = false;
  const states = [], packets = [];
  const motion = new MotionInput({win, doc, now: () => time, onState: s => states.push(s), onControls: p => packets.push(p)});
  return {win, doc, motion, states, packets,
    advance(ms) { time += ms; interval?.(); },
    sample(x = 0, y = 0, z = 0) { win.emit('devicemotion', {acceleration: {x, y, z}}); },
    async calibrate() { await motion.start({axis:'y', sign:1}); for (let i=0; i<=50; i++) { this.sample(.03,.1,-.02); if (i<50) this.advance(100); } }};
}

test('permission request is synchronous and cancellation blocks late grant', async () => {
  let invoked = false, resolve;
  const h = rig(() => { invoked = true; return new Promise(r => { resolve = r; }); });
  const pending = h.motion.start({axis:'y',sign:1});
  assert.equal(invoked, true);
  assert.equal(h.motion.stage, 'pending');
  h.motion.stop(); resolve('granted');
  assert.equal(await pending, false);
  assert.equal(h.motion.stage, 'stopped');
  assert.equal(h.win.listeners.get('devicemotion').size, 0);
});

test('stable calibration, directional confirmation, acceleration and braking drive virtual controls', async () => {
  const h = rig(); await h.calibrate();
  assert.equal(h.motion.stage, 'awaiting-direction');
  assert.equal(h.motion.getControls().valid, false);
  assert.ok(Math.abs(h.motion.getControls().acceleration) < 1e-10);
  h.advance(100); h.sample(.03,1.1,-.02);
  assert.equal(h.motion.getControls().valid, false);
  assert.ok(Math.abs(h.motion.getControls().acceleration - 1) < 1e-10);
  assert.equal(h.motion.confirmDirection(), true);
  assert.equal(h.motion.getControls().rpm, 800);
  for (let i=0; i<15; i++) { h.advance(100); h.sample(.03,2.6,-.02); }
  const accelerated = h.motion.getControls();
  assert.ok(accelerated.rpm > 1800 && accelerated.rpm <= 2300);
  assert.ok(accelerated.throttle > .5 && accelerated.throttle <= .60);
  assert.ok(accelerated.load > .55 && accelerated.load <= .65);
  for (let i=0; i<15; i++) { h.advance(100); h.sample(.03,-2,-.02); }
  const braking = h.motion.getControls();
  assert.equal(braking.throttle, 0); assert.ok(braking.rpm < accelerated.rpm);
  assert.ok(!Object.hasOwn(braking, 'speed'));
  assert.ok(h.packets.some(p => p.valid));
});

test('strong acceleration stays within candidate control limits', async () => {
  const h = rig(); await h.calibrate(); h.motion.confirmDirection();
  for (let i = 0; i < 60; i++) { h.advance(100); h.sample(.03, 12, -.02); }
  const c = h.motion.getControls();
  assert.equal(c.rpm, 5200);
  assert.equal(c.load, .65);
  assert.equal(c.throttle, .60);
  for (const packet of h.packets.filter(p => p.valid)) {
    assert.ok(packet.rpm >= 800 && packet.rpm <= 5200);
    assert.ok(packet.load >= 0 && packet.load <= .65);
    assert.ok(packet.throttle >= 0 && packet.throttle <= .60);
  }
});

test('negative axis direction works and drift invalidates immediately', async () => {
  const h = rig(); await h.motion.start({axis:'x',sign:-1});
  for (let i=0;i<=50;i++) { h.sample(); if(i<50) h.advance(100); }
  h.advance(100); h.sample(-2,0,0);
  assert.deepEqual(h.motion.getControls(), {valid:false, acceleration:2});
  assert.equal(h.motion.confirmDirection(), true);
  h.advance(100); h.sample(-2,0,0);
  assert.ok(h.motion.getControls().throttle > 0);
  h.advance(301);
  assert.equal(h.motion.stage, 'stopped');
  assert.deepEqual(h.motion.getControls(), {valid:false});
  assert.equal(h.packets.at(-1).valid, false);
});

test('rejects unstable calibration, invalid samples, and gravity-only input', async () => {
  const unstable = rig(); await unstable.motion.start({axis:'y',sign:1});
  for (let i=0;i<=50;i++) { unstable.sample(i%2 ? .3 : -.3,0,0); if(i<50) unstable.advance(100); }
  assert.equal(unstable.motion.stage, 'stopped');
  const invalid = rig(); await invalid.motion.start({axis:'y',sign:1});
  invalid.win.emit('devicemotion', {acceleration:null, accelerationIncludingGravity:{x:0,y:0,z:9.8}});
  assert.equal(invalid.motion.stage, 'stopped');
  const nan = rig(); await nan.motion.start({axis:'y',sign:1}); nan.sample(0,NaN,0);
  assert.equal(nan.motion.stage, 'stopped');
});

test('hidden, orientation, denied, unsupported and no samples fail closed', async () => {
  for (const type of ['visibilitychange','orientationchange','pagehide']) {
    const h = rig(); await h.calibrate(); assert.equal(h.motion.confirmDirection(), true);
    if (type === 'visibilitychange') { h.doc.hidden = true; h.doc.emit(type); } else h.win.emit(type);
    assert.equal(h.motion.stage, 'stopped');
    assert.equal(h.motion.getControls().valid, false);
  }
  const denied = rig(() => Promise.resolve('denied')); assert.equal(await denied.motion.start(), false);
  const unsupported = rig(); unsupported.win.isSecureContext = false; assert.equal(await unsupported.motion.start(), false);
  const silent = rig(); await silent.motion.start(); silent.advance(6001); assert.equal(silent.motion.stage, 'stopped');
});
