import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {createRenderer} from '../src/realtime-core.mjs';
import {applyVehicleLoadLimit,speedControls} from '../src/input-model.mjs';
const config=JSON.parse(readFileSync(new URL('../src/realtime-config.json',import.meta.url)));
const keys=['supra_jza80','ferrari_458','lexus_lfa','gtr_r35','c63_w204','hellcat_storage','aventador_lp700','rx7_fd','m4_f82_s55_stock'];
const packet=(frame,rpm=1800,load=.65,throttle=.6)=>[rpm,load,throttle,0,0,0,1,1,frame*.02];
const renderer=vehicle=>createRenderer(config,{vehicle,kind:'live'});
test('Hellcat completes the web highway ramp without tripping the raw peak guard',async()=>{
 const {RealtimeOutput}=await import('../src/worklet.mjs');
 const vehicle='hellcat_storage', profile=config.profiles[vehicle];
 let fault=null, speed=0, requested=0, sequence=0, limited=false;
 const port={postMessage(m){if(m.type==='fault')fault=m;}};
 const output=new RealtimeOutput({controls:speedControls(0),epoch:1,renderer:renderer(vehicle),
   physicalBanks:profile.physical_banks,sourceFamily:profile.sourceFamily,port,now:null});
 const block=new Float32Array(128);
 try {
  for(let sample=0;sample<34*48000;sample+=block.length){
   if(sample>=requested){
    const target=requested<4*48000?0:requested<14*48000?60:requested<25*48000?80:144;
    speed+=Math.max(-.24,Math.min(.18,target-speed));
    const controls=applyVehicleLoadLimit(vehicle,speedControls(speed,Math.max(-4,Math.min(3.5,(target-speed)/8))));
    limited ||= controls.requestedLoad > controls.load;
    output.receive({type:'control',epoch:1,seq:++sequence,controls});
    requested+=960;
   }
   assert.equal(output.process(block,sample),true,fault?.error);
  }
  assert.equal(limited,true);
  assert.equal(output.samplesRendered,34*48000);
  assert.ok(output.peak>0 && output.peak<=.85);
 } finally { output.stop(); }
});

test('only approved profiles can render',()=>{assert.deepEqual(Object.keys(config.profiles).sort(),[...keys,'gt3_rs_992','charger_rt_1969_426','ram_2500_2019_cummins','panigale_v2_955','taycan_turbo_s'].sort());assert.throws(()=>renderer('unapproved_vehicle'));});
test('RX-7 uses two rotor events per eccentric-shaft turn across fixed and ramped inputs',()=>{
 for(const [rpm,ramp,expected] of [[1200,0,40],[1000,100,35]]){
  const output=renderer('rx7_fd'), events=[], raw=new Float64Array(960);
  try{
   for(let frame=0;frame<51;frame++){
    output.beginFrame([rpm+ramp*frame*.02,.3,.3,ramp,0,0,1,1,frame*.02]);
    assert.equal(output.readInto(raw),960);
    for(const {values} of output.snapshot().startedEvents){
     if(values[0]===0 && values[3]<1-1e-10)events.push({rotor:values[1],time:values[3]});
    }
   }
   assert.equal(events.length,expected);
   for(const [index,event] of events.entries()){
    // Each event advances one half of a shaft revolution.
    const expectedTime=60*index/(rpm+Math.sqrt(rpm**2+60*ramp*index));
    assert.equal(event.rotor,index%2+1);
    assert.ok(Math.abs(event.time-expectedTime)<1e-9);
   }
  }finally{output.stop();}
 }
 const bad=structuredClone(config);
 bad.profiles.rx7_fd.phase_degrees[1]=360;
 assert.throws(()=>createRenderer(bad,{vehicle:'rx7_fd',kind:'live'}),/rotor geometry/);
 bad.profiles.c63_w204.architecture='unknown';
 assert.throws(()=>createRenderer(bad,{vehicle:'c63_w204',kind:'live'}),/source architecture/);
});
test('every profile keeps state through mixed blocks and rejects stale frames',()=>{
 for(const vehicle of keys){
  const a=renderer(vehicle),b=renderer(vehicle);
  for(let frame=0;frame<5;frame++){
   a.beginFrame(packet(frame));b.beginFrame(packet(frame));const full=new Float64Array(960),chunks=new Float64Array(960);
   assert.equal(a.readInto(full),960);let index=0;for(const n of [64,128,256,512]){assert.equal(b.readInto(chunks.subarray(index,index+n)),n);index+=n;}
   assert.deepEqual(full,chunks,vehicle);assert.ok(full.every(Number.isFinite));assert.ok(a.inspect().startedEvents.every(e=>e.values.every(Number.isFinite)),vehicle);assert.throws(()=>a.beginFrame(packet(frame)));
  }
  assert.equal(a.inspect().samplesRead,4800);a.stop();b.stop();assert.throws(()=>a.readInto(new Float64Array(1)));
 }
});
test('identity fixed initial state and unclamped target match original model',()=>{
 for(const vehicle of ['gtr_r35','c63_w204']){
  const r=renderer(vehicle), rpm=3000,load=.9,throttle=.3;r.beginFrame(packet(0,rpm,load,throttle));r.readInto(new Float64Array(960));
  const p=config.profiles[vehicle],start=p.initial_state, ratio=(rpm-800)/4400;
  const target=Math.min(1,vehicle==='gtr_r35' ? ratio*load/.65*throttle/.60 : (load+.35*throttle/.60)*(.85+.15*ratio));
  const tau=target>=start?p.tau_rise_s:p.tau_fall_s;
  assert.ok(Math.abs(r.inspect().charge-(target+(start-target)*Math.exp(-.02/tau)))<1e-14);
 }
});
test('profile validation retains positive-duration and storage protections',()=>{
 const bad=structuredClone(config);bad.profiles.c63_w204.release_base=.1;assert.throws(()=>createRenderer(bad,{vehicle:'c63_w204',kind:'live'}));
 const bad2=structuredClone(config);bad2.profiles.hellcat_storage.storage_duration_s=1;assert.throws(()=>createRenderer(bad2,{vehicle:'hellcat_storage',kind:'live'}));
});

// Exercise the real renderer through the real output safety path; this is synthetic, not a browser/audio-device test.
test('real output under motion-range controls preserves the raw peak gate', async t=>{
 const {RealtimeOutput}=await import('../src/worklet.mjs');
 for(const vehicle of keys){
  const profile=config.profiles[vehicle], messages=[];
  const port={onmessage:null,postMessage:m=>messages.push(m)};
  const initial={rpm:800,load:0,throttle:0};
  const output=new RealtimeOutput({controls:initial,epoch:1,renderer:renderer(vehicle),physicalBanks:profile.physical_banks,sourceFamily:profile.sourceFamily,port,now:null});
  let previousFrame=-1, seq=0, fault=null, samples=0; let maxOutput=0;
  for(let n=0;n<2250;n++){
   const frame=Math.floor(samples/960);
   if(frame!==previousFrame){
    previousFrame=frame;
    const t=frame*.02;
    const x=t<3?Math.min(1,t/3):t<4?1:Math.max(0,1-(t-4)/.5);
    const controls={rpm:800+4400*x,load:x,throttle:x};
    output.receive({type:'control',epoch:1,seq:++seq,controls});
   }
   const block=new Float32Array(128),live=output.process(block,samples);
   for(const v of block){assert.ok(Number.isFinite(v));maxOutput=Math.max(maxOutput,Math.abs(v));}
   samples+=128;
   if(!live){fault=messages.find(m=>m.type==='fault');assert.ok(fault,vehicle+' missing fault');assert.ok(block.every(x=>x===0));
    assert.ok(fault.rawMagnitude!==null && fault.rawMagnitude>.9); break;}
  }
  t.diagnostic(JSON.stringify({vehicle,samples,outputPeak:maxOutput,rawPeakBeforeFault:output.peak,fault:fault?{error:fault.error,rawMagnitude:fault.rawMagnitude}:null}));
  assert.ok(maxOutput<=.9000001);if(!fault)output.stop();
 }
});

 test('real output can complete a moderate acceleration and lift without suppressing faults', async t=>{
 const {RealtimeOutput}=await import('../src/worklet.mjs');
 for(const vehicle of keys){
  const profile=config.profiles[vehicle],messages=[];const port={onmessage:null,postMessage:m=>messages.push(m)};
  const output=new RealtimeOutput({controls:{rpm:800,load:0,throttle:0},epoch:1,renderer:renderer(vehicle),physicalBanks:profile.physical_banks,sourceFamily:profile.sourceFamily,port,now:null});
  let last=-1,seq=0,samples=0,peak=0;
  for(let n=0;n<2250;n++){
   const frame=Math.floor(samples/960);
   if(frame!==last){last=frame;const t=frame*.02;const x=.4*(t<3?t/3:t<4?1:Math.max(0,1-(t-4)/.2));
    output.receive({type:'control',epoch:1,seq:++seq,controls:{rpm:t<4?800+4400*x:Math.max(800,2560-(t-4)*600),load:x,throttle:x}});}
   const block=new Float32Array(128);const live=output.process(block,samples);samples+=128;
   for(const v of block)peak=Math.max(peak,Math.abs(v));
   if(!live)break;
  }
  const fault=messages.find(m=>m.type==='fault');const state=output.renderer.snapshot();
  t.diagnostic(JSON.stringify({vehicle,samples,peak,fault:fault?.error??null,macros:state.macroCount,microEvents:state.microEvents}));
  assert.equal(fault,undefined,vehicle+' unexpected fault');assert.equal(samples,288000);assert.ok(state.macroCount>=1,vehicle+' no lift event');output.stop();
 }
});

test('real worklets cover candidate mapped demand at 5200 rpm with lift',async t=>{
 const {RealtimeOutput}=await import('../src/worklet.mjs');
 const failures=[];
 for(const vehicle of keys){
  const p=config.profiles[vehicle],messages=[],port={onmessage:null,postMessage:m=>messages.push(m)};
  const output=new RealtimeOutput({controls:{rpm:800,load:0,throttle:0},epoch:1,renderer:renderer(vehicle),physicalBanks:p.physical_banks,sourceFamily:p.sourceFamily,port,now:null});
  let last=-1,seq=0,samples=0,peak=0;
  for(let n=0;n<3000;n++){
   const frame=Math.floor(samples/960);
   if(frame!==last){last=frame;const t=frame*.02;const x=t<3?t/3:t<5?1:Math.max(0,1-(t-5)/.2);
    const rpm=t<5?800+4400*x:Math.max(800,5200-(t-5)*1600);
    output.receive({type:'control',epoch:1,seq:++seq,controls:{rpm,load:.65*x,throttle:.6*x}});}
   const block=new Float32Array(128),live=output.process(block,samples);samples+=128;
   for(const v of block)peak=Math.max(peak,Math.abs(v));if(!live)break;
  }
  const fault=messages.find(m=>m.type==='fault'),state=output.renderer.snapshot();
  t.diagnostic(JSON.stringify({vehicle,samples,peak,rawPeakBeforeFault:output.peak,fault:fault?{error:fault.error,rawMagnitude:fault.rawMagnitude}:null,macros:state.macroCount}));
  if(fault||samples!==384000||state.macroCount<1)failures.push(vehicle);
  if(!fault)output.stop();
 }
 assert.deepEqual(failures,[],'Mapped control domain did not complete');
});
