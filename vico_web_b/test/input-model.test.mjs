import test from 'node:test';
import assert from 'node:assert/strict';
import {applyVehicleLoadLimit,speedControls,gpsSpeed} from '../src/input-model.mjs';
test('virtual controls stay bounded and reject missing inputs', () => {
  for (const speed of [0,30,80,144,200]) for (const acceleration of [-4,0,3.5]) {
    const c = speedControls(speed,acceleration);
    assert.equal(c.valid,true); assert.ok(c.rpm >= 800 && c.rpm <= 5200);
    assert.ok(c.throttle >= 0 && c.throttle <= .60 && c.load >= 0 && c.load <= .65);
  }
  for (const bad of [NaN,Infinity,-1,201,null,undefined]) assert.equal(speedControls(bad).valid,false);
});
test('GPS never derives speed from position and rejects stale/missing/future speed', () => {
  assert.equal(gpsSpeed({coords:{latitude:1,longitude:1},timestamp:1000},1000).valid,false);
  assert.equal(gpsSpeed({coords:{speed:10},timestamp:1000},3001).valid,false);
  assert.equal(gpsSpeed({coords:{speed:10},timestamp:1300},1000).valid,false);
  assert.equal(gpsSpeed({coords:{speed:10},timestamp:1000},1500).speedKmh,36);
});

test('Hellcat web demand caps load while retaining the request and the other controls', () => {
  const high = Object.freeze(speedControls(116, 3.5));
  assert.equal(high.load, .65);
  assert.deepEqual(applyVehicleLoadLimit('hellcat_storage', high), {...high, load:.55, requestedLoad:.65});
  for (const vehicle of ['c63_w204','ferrari_458','lexus_lfa','gtr_r35','supra_jza80','aventador_lp700','rx7_fd']) {
    assert.equal(applyVehicleLoadLimit(vehicle, high), high);
  }
  for (const unchanged of [speedControls(0), {valid:false, load:.65}, {valid:true, load:Infinity}]) {
    assert.equal(applyVehicleLoadLimit('hellcat_storage', unchanged), unchanged);
  }
});
