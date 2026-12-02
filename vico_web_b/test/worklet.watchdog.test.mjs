import test from 'node:test';
import assert from 'node:assert/strict';
import {RealtimeOutput} from '../src/worklet.mjs';

const controls={rpm:1800,load:.4,throttle:.4};
function harness(sample=.125, physicalBanks=2, sourceFamily="identity", charge=.3) {
  const sent=[], frames=[]; let stopped=false;
  const port={postMessage(x){sent.push(x);}};
  const renderer={beginFrame(packet,macros){frames.push(structuredClone(macros));}, readInto(out){out.fill(sample);return out.length;},
    snapshot(){return {charge,eventCount:0,macroCount:0,pendingEvents:0,queuedMicro:0};},
    stop(){stopped=true;}};
  const out=new RealtimeOutput({controls,epoch:7,renderer,physicalBanks,sourceFamily,port,now:null});
  const run=()=>{const buffer=new Float32Array(128);buffer.fill(-1);return {active:out.process(buffer),buffer};};
  const send=(data)=>port.onmessage({data});
  return {out,run,send,sent,frames,stopped:()=>stopped};
}

test('independent 750ms watchdog silences and faults without valid control',()=>{
  const h=harness();
  for(let i=0;i<281;i++) assert.equal(h.run().active,true);
  h.send({type:'control',epoch:8,seq:1,controls});
  h.send({type:'control',epoch:7,seq:1,controls:{...controls,rpm:NaN}});
  const expired=h.run();
  assert.equal(expired.active,false); assert.ok(expired.buffer.every(x=>x===0));
  assert.equal(h.stopped(),true);
  assert.match(h.sent.find(x=>x.type==='fault').error,/expired/);
  assert.ok(h.run().buffer.every(x=>x===0));
});

test('fresh valid control resets deadline; replay does not',()=>{
  const h=harness(.125,1);
  for(let i=0;i<200;i++) assert.equal(h.run().active,true);
  h.send({type:'control',epoch:7,seq:1,controls:{...controls,rpm:2000}});
  for(let i=0;i<200;i++) assert.equal(h.run().active,true);
  h.send({type:'control',epoch:7,seq:1,controls});
  for(let i=0;i<81;i++) assert.equal(h.run().active,true);
  assert.equal(h.run().active,false);
});

test('nonfinite and over-limit raw samples are silenced before output',()=>{
  for (const sample of [NaN,.9001]) {
    const h=harness(sample),result=h.run();
    assert.equal(result.active,false); assert.ok(result.buffer.every(x=>x===0));
    assert.ok(h.sent.some(x=>x.type==='fault'));
  }
});

test('invalid physical bank counts cannot instantiate output',()=>{
  assert.throws(()=>harness(.1,3),/options/);
});


test('storage lift supports absent charge without inventing charge for other sources',()=>{
  for (const [family,expected] of [['storage',1],['identity',0]]) {
    const sent=[], frames=[];
    const port={postMessage(x){sent.push(x);}};
    const renderer={beginFrame(packet,macros){frames.push(structuredClone(macros));},
      readInto(out){out.fill(.1);return out.length;},snapshot(){return {charge:null};},stop(){}};
    const out=new RealtimeOutput({controls:{rpm:2600,load:.6,throttle:.6},epoch:1,
      renderer,physicalBanks:2,sourceFamily:family,port,now:null});
    const frame=()=>assert.equal(out.process(new Float32Array(960)),true);
    frame();
    port.onmessage({data:{type:'control',epoch:1,seq:1,controls:{rpm:2400,load:.5,throttle:.2}}}); frame();
    port.onmessage({data:{type:'control',epoch:1,seq:2,controls:{rpm:2200,load:.3,throttle:.05}}}); frame();
    assert.equal(frames.flat().length,expected);
    if(expected) assert.equal(frames.flat()[0].anchorCharge,0);
  }
});
