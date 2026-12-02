import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import {AudioSession} from '../src/session.mjs';

if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', {value: webcrypto});
const values = {rpm: 1000, load: .1, throttle: .2, valid: true};
const bytes = new TextEncoder().encode('{"profiles":{}}');
const sha = createHash('sha256').update(bytes).digest('hex');
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness({rate = 48000, expected = sha, pendingModule = null, onControlApplied, onStats, fetchConfig = async () => bytes.buffer} = {}) {
  const states = [], contexts = [], nodes = [];
  const session = new AudioSession({expectedConfigSha256: expected, onState: x => states.push(x), onControlApplied, onStats,
    fetchConfig,
    AudioContextFactory() {
      const calls = [], gainCalls = [];
      const ctx = {sampleRate: rate, state: 'suspended', currentTime: 0, destination: {}, calls, gainCalls,
        audioWorklet: {addModule: async () => { calls.push(['module', ctx.state]); await pendingModule; }},
        resume() { calls.push(['resume', this.state]); this.state='running'; this.onstatechange?.(); return Promise.resolve(); },
        suspend() { calls.push(['suspend', this.state]); this.state='suspended'; this.onstatechange?.(); return Promise.resolve(); },
        close() { calls.push(['close', this.state]); this.state='closed'; return Promise.resolve(); },
        createGain() { return {gain: {value: 0, cancelScheduledValues(){}, setValueAtTime(v){gainCalls.push(['set',v]);}, linearRampToValueAtTime(v){gainCalls.push(['ramp',v]);}}, connect(){}, disconnect(){}}; },
      };
      contexts.push(ctx); return ctx;
    },
    workletNodeFactory(ctx, name, options) {
      const sent=[];
      const port={sent, postMessage(x){sent.push(x);}, close(){this.closed=true;}};
      const node={port, options, connect(){ctx.calls.push(['connect',ctx.state]); port.onmessage({data:{type:'ready',epoch:options.processorOptions.epoch}});}, disconnect(){this.disconnected=true;}};
      nodes.push(node); return node;
    }
  });
  return {session,states,contexts,nodes};
}

test('preparing configuration shares one validation and creates audio only on start', async () => {
  let fetches = 0;
  const {session, contexts} = harness({fetchConfig: async () => { fetches++; return bytes.buffer; }});
  await Promise.all([session.prepareConfig(), session.prepareConfig()]);
  assert.equal(fetches, 1);
  assert.equal(contexts.length, 0);
  try {
    const start = session.start('supra_jza80', values);
    assert.equal(contexts[0].calls[0][0], 'resume');
    assert.equal(await start, true);
    assert.equal(fetches, 1);
  } finally { await session.stop(); }
});

test('pending or corrupt preparation falls back to an independently verified start request', async () => {
  for (const pending of [true, false]) {
    let fetches = 0, release;
    const first = new Promise(resolve => { release = resolve; });
    const {session, contexts} = harness({fetchConfig: async () => ++fetches === 1 && pending ? first :
      fetches === 1 ? new TextEncoder().encode('{}').buffer : bytes.buffer});
    const prep = session.prepareConfig();
    if (!pending) await prep;
    try {
      const start = session.start('supra_jza80', values);
      assert.equal(contexts[0].calls[0][0], 'resume');
      assert.equal(await start, true);
      assert.equal(fetches, 2);
    } finally {
      release(bytes.buffer);
      await prep;
      await session.stop();
    }
  }
});

test('all approved vehicles start with synchronous unlock, suspended graph, bounded volume and isolated epochs', async () => {
  for (const vehicle of ['hellcat_storage','c63_w204','gtr_r35','supra_jza80','ferrari_458','lexus_lfa','aventador_lp700','rx7_fd']) {
    const {session,states,contexts,nodes}=harness();
    const started=session.start(vehicle,values);
    assert.deepEqual(contexts[0].calls[0],['resume','suspended']);
    assert.equal(await started,true);
    assert.deepEqual(contexts[0].calls.slice(1,4).map(x=>x[0]), ['suspend','module','connect']);
    assert.equal(contexts[0].calls.find(x=>x[0]==='connect')[1],'suspended');
    assert.equal(nodes[0].options.processorOptions.vehicle,vehicle);
    assert.deepEqual(nodes[0].options.processorOptions.controls,{rpm:1000,load:.1,throttle:.2});
    assert.ok(contexts[0].gainCalls.some(x=>x[0]==='ramp'&&x[1]===.2));
    session.setVolume(.5);
    assert.ok(contexts[0].gainCalls.some(x=>x[0]==='ramp'&&x[1]===.5));
    assert.throws(()=>session.setVolume(.71),/volume/i);
    await assert.rejects(session.start('unapproved_vehicle',values),/unavailable/i);
    const other=vehicle==='gtr_r35'?'supra_jza80':'gtr_r35';
    await assert.rejects(session.start(other,values),/switch/i);
    const port=nodes[0].port,epoch=nodes[0].options.processorOptions.epoch;
    session.setControls({...values,rpm:1100}); session.setControls({...values,rpm:1200});
    port.onmessage({data:{type:'control-received',epoch:epoch+1,seq:1}});
    assert.equal(port.sent.filter(x=>x.type==='control').length,1);
    port.onmessage({data:{type:'control-received',epoch,seq:1}});
    assert.deepEqual(port.sent.filter(x=>x.type==='control').map(x=>x.seq),[1,2]);
    await session.stop(); assert.equal(contexts[0].state,'closed');
    assert.equal(port.closed,true); assert.equal(nodes[0].disconnected,true);
    assert.deepEqual(states.map(x=>x.stage),['starting','running','stopping','idle']);
  }
});

test('wrong rate or configuration identity fails closed', async () => {
  for (const opts of [{rate:44100},{expected:'0'.repeat(64)}]) {
    const {session,contexts,nodes,states}=harness(opts);
    await assert.rejects(session.start('supra_jza80',values));
    assert.equal(contexts[0].state,'closed'); assert.equal(nodes.length,0);
    assert.equal(states.at(-1).stage,'error');
  }
});

test('hidden page closes session and never automatically resumes', async t => {
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  const doc=new EventTarget(); doc.hidden=false;
  Object.defineProperty(globalThis,'document',{configurable:true,value:doc});
  t.after(()=>previous?Object.defineProperty(globalThis,'document',previous):delete globalThis.document);
  const {session,contexts,states}=harness();
  await session.start('supra_jza80',values);
  doc.hidden=true; doc.dispatchEvent(new Event('visibilitychange'));
  await tick(); await tick();
  assert.equal(contexts[0].state,'closed'); assert.equal(states.at(-1).stage,'error');
  const resumes=contexts[0].calls.filter(x=>x[0]==='resume').length;
  doc.hidden=false; doc.dispatchEvent(new Event('visibilitychange')); await tick();
  assert.equal(contexts[0].calls.filter(x=>x[0]==='resume').length,resumes);
});

test('invalid control fails the active session closed', async () => {
  const {session,contexts,states}=harness(); await session.start('supra_jza80',values);
  assert.throws(()=>session.setControls({...values,rpm:NaN}),/controls/i);
  await tick(); await tick(); assert.equal(contexts[0].state,'closed');
  assert.equal(states.at(-1).stage,'error');
});

test('stop during asynchronous setup prevents late worklet allocation', async () => {
  let release; const pendingModule=new Promise(resolve=>{release=resolve;});
  const {session,contexts,nodes}=harness({pendingModule});
  const start=session.start('supra_jza80',values); await tick();
  await session.stop(); release(); assert.equal(await start,false); await tick();
  assert.equal(contexts[0].state,'closed'); assert.equal(nodes.length,0);
});

test('page initially hidden fails without unlocking audio', async t => {
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  const doc=new EventTarget(); doc.hidden=true;
  Object.defineProperty(globalThis,'document',{configurable:true,value:doc});
  t.after(()=>previous?Object.defineProperty(globalThis,'document',previous):delete globalThis.document);
  const {session,contexts,nodes}=harness();
  await assert.rejects(session.start('supra_jza80',values),/hidden/i);
  assert.equal(contexts[0].state,'closed');
  assert.equal(contexts[0].calls.filter(x=>x[0]==='resume').length,0);
  assert.equal(nodes.length,0);
});

test('hidden then visible during module setup cancels instead of resuming', async t => {
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  const doc=new EventTarget(); doc.hidden=false;
  Object.defineProperty(globalThis,'document',{configurable:true,value:doc});
  t.after(()=>previous?Object.defineProperty(globalThis,'document',previous):delete globalThis.document);
  let release; const pendingModule=new Promise(resolve=>{release=resolve;});
  const {session,contexts,nodes}=harness({pendingModule});
  const result=session.start('supra_jza80',values).then(value=>({value}),error=>({error}));
  try {
    await tick();
    assert.ok(contexts[0].calls.some(x=>x[0]==='module'));
    doc.hidden=true; doc.dispatchEvent(new Event('visibilitychange'));
    await tick(); await tick();
    assert.equal(contexts[0].state,'closed');
    doc.hidden=false; doc.dispatchEvent(new Event('visibilitychange'));
    release();
    const end=await result;
    assert.match(end.error?.message??'',/hidden/i);
    assert.equal(nodes.length,0);
    assert.equal(contexts[0].calls.filter(x=>x[0]==='resume').length,1);
  } finally {
    release(); await session.stop(); await result;
  }
});

test('unsubscribed control acknowledgments do not access output timestamp or block stats', async () => {
  const stats=[];
  const {session,contexts,nodes}=harness({onStats:value=>stats.push(value)});
  await session.start('supra_jza80',values);
  try {
    Object.defineProperty(contexts[0],'getOutputTimestamp',{configurable:true,get(){throw new Error('timestamp getter was accessed');}});
    const port=nodes[0].port,epoch=nodes[0].options.processorOptions.epoch;
    session.setControls({...values,rpm:1100}); session.setControls({...values,rpm:1200}); session.setControls({...values,rpm:1300});
    port.onmessage({data:{type:'control-received',epoch:epoch+1,seq:1}});
    assert.deepEqual(port.sent.filter(x=>x.type==='control').map(x=>x.seq),[1]);
    port.onmessage({data:{type:'control-received',epoch,seq:1}});
    assert.deepEqual(port.sent.filter(x=>x.type==='control').map(x=>x.seq),[1,3]);
    assert.doesNotThrow(()=>port.onmessage({data:{type:'control-applied',epoch,seq:3,appliedFrameStartContextSample:960}}));
    assert.doesNotThrow(()=>port.onmessage({data:{type:'control-applied',epoch,seq:1,appliedFrameStartContextSample:960}}));
    port.onmessage({data:{type:'stats',epoch,samplesRendered:9600}});
    assert.equal(stats.length,1);
    assert.ok(port.sent.some(x=>x.type==='stats-received' && x.samplesRendered===9600));
    const late=[]; session.onControlApplied=value=>late.push(value);
    Object.defineProperty(contexts[0],'getOutputTimestamp',{configurable:true,value:()=>({contextTime:0,performanceTime:performance.now()})});
    port.onmessage({data:{type:'control-applied',epoch,seq:3,appliedFrameStartContextSample:960}});
    assert.equal(late.length,0);
    port.onmessage({data:{type:'control-received',epoch,seq:3}});
    session.setControls({...values,rpm:1400});
    port.onmessage({data:{type:'control-applied',epoch,seq:4,appliedFrameStartContextSample:1920}});
    assert.equal(late.length,1); assert.equal(late[0].seq,4);
    assert.ok(Number.isFinite(late[0].requestedPerfMs));
  } finally { await session.stop(); }
});

test('subscribed applied controls retain timestamps, coalescing and stale sequence filtering', async () => {
  const applied=[];
  const {session,contexts,nodes}=harness({onControlApplied:value=>applied.push(value)});
  await session.start('supra_jza80',values);
  try {
    let reads=0;const timestamp={contextTime:0,performanceTime:performance.now()};
    contexts[0].getOutputTimestamp=()=>{reads++;return timestamp;};
    const port=nodes[0].port,epoch=nodes[0].options.processorOptions.epoch;
    session.setControls({...values,rpm:1100}); session.setControls({...values,rpm:1200}); session.setControls({...values,rpm:1300});
    port.onmessage({data:{type:'control-received',epoch,seq:1}});
    assert.deepEqual(port.sent.filter(x=>x.type==='control').map(x=>x.seq),[1,3]);
    port.onmessage({data:{type:'control-applied',epoch:epoch+1,seq:3,appliedFrameStartContextSample:960}});
    port.onmessage({data:{type:'control-applied',epoch,seq:4,appliedFrameStartContextSample:960}});
    assert.equal(reads,0);
    port.onmessage({data:{type:'control-applied',epoch,seq:3,appliedFrameStartContextSample:960}});
    port.onmessage({data:{type:'control-applied',epoch,seq:3,appliedFrameStartContextSample:960}});
    port.onmessage({data:{type:'control-applied',epoch,seq:1,appliedFrameStartContextSample:960}});
    assert.equal(reads,1); assert.equal(applied.length,1); assert.equal(applied[0].seq,3);
    assert.ok(Number.isFinite(applied[0].requestedPerfMs));
    assert.ok(Number.isFinite(applied[0].sentPerfMs));
    assert.ok(Number.isFinite(applied[0].receiptPerfMs));
    assert.equal(applied[0].estimatedOutputMappingPerfMs,timestamp.performanceTime+20);
    assert.ok(applied[0].acceptedAckUpperBoundMs>=0);
  } finally { await session.stop(); }
});
