import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {speedControls} from '../src/input-model.mjs';
import {createRenderer} from '../src/realtime-core.mjs';
import {EXPANSION, remapVehicleControls} from '../src/vehicle-controls.mjs';
import {RealtimeOutput} from '../src/worklet.mjs';

const config = JSON.parse(readFileSync(new URL('../src/realtime-config.json',import.meta.url)));
const FS = 48000, FRAME = 960, BLOCK = 128;
const peakOf = samples => samples.reduce((peak,sample) => Math.max(peak,Math.abs(sample)),0);

test('five expansion profiles run the shared guard through high demand and lift', () => {
  for (const car of EXPANSION) {
    const {key, rpmRange, electric} = car, p = config.profiles[key];
    const renderer = createRenderer(config,{vehicle:key,kind:'live'});
    const initial = remapVehicleControls(car,speedControls(0));
    assert.equal(initial.rpm,rpmRange[0],key);
    assert.deepEqual(p.rpm_range,rpmRange,key);
    const port = {postMessage(message) {
      assert.notEqual(message.type,'fault',key + ': ' + message.error);
    }};
    const output = new RealtimeOutput({controls:initial,epoch:1,renderer,physicalBanks:p.physical_banks,
      sourceFamily:p.sourceFamily,rpmRange,afterfireEnabled:p.afterfire_enabled !== false,port});
    const out = new Float32Array(BLOCK);
    try {
      for (let sample=0,seq=0; sample<6*FS; sample+=BLOCK) {
        if (seq*FRAME<=sample) {
          const time=seq*FRAME/FS;
          const speed=time<2?72*time:time<4?144:Math.max(0,144-72*(time-4));
          const controls=remapVehicleControls(car,speedControls(speed,time<2?3.5:time<4?0:-4));
          output.receive({type:'control',epoch:1,seq:++seq,controls});
        }
        assert.equal(output.process(out,sample),true,key);
      }
      assert.ok(output.peak>0 && output.peak<=.85,key);
      const events = renderer.snapshot();
      assert.equal(events.normalEvents===0,Boolean(electric),key);
      if (p.afterfire_enabled===false) assert.equal(events.macroCount+events.microEvents,0,key);
    } finally {
      output.stop();
    }
    assert.equal(output.process(out,6*FS),false,key);
    assert.equal(peakOf(out),0,key);
  }
});

test('Panigale 270/450 phasing and Taycan idle have distinct source behavior', () => {
  const bike = createRenderer(config,{vehicle:'panigale_v2_955',kind:'live'});
  const ev = createRenderer(config,{vehicle:'taycan_turbo_s',kind:'live'});
  const raw = new Float64Array(FRAME), ignitions=[];
  try {
    for (let frame=0; frame<8; frame++) {
      bike.beginFrame([6000,.45,.35,0,0,0,0,1,frame*.02]);
      assert.equal(bike.readInto(raw),FRAME);
      for(const {values} of bike.snapshot().startedEvents) ignitions.push(values[3]);
      ev.beginFrame([800,.45,.35,0,0,0,0,1,frame*.02]);
      assert.equal(ev.readInto(raw),FRAME);
      assert.equal(peakOf(raw),0);
    }
    assert.ok(ignitions.length>=3);
    assert.ok(Math.abs((ignitions[1]-ignitions[0])*6*6000-270)<1e-8);
    assert.ok(Math.abs((ignitions[2]-ignitions[1])*6*6000-450)<1e-8);
  } finally {
    bike.stop();
    ev.stop();
  }
});
