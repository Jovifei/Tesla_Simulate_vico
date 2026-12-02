import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRenderer} from '../src/realtime-core.mjs';
import {RealtimeOutput} from '../src/worklet.mjs';

const config=JSON.parse(await readFile(new URL('../src/realtime-config.json',import.meta.url),'utf8'));
const vehicles=['hellcat_storage','c63_w204','gtr_r35','supra_jza80','ferrari_458','lexus_lfa','aventador_lp700','rx7_fd'];

test('all approved B renderers stream valid controls through the audio output',()=>{
  for(const vehicle of vehicles) {
    const sent=[],port={postMessage(x){sent.push(x);}}, controls={rpm:1500,load:.3,throttle:.3};
    const renderer=createRenderer(config,{vehicle,kind:'live'});
    const output=new RealtimeOutput({controls,epoch:1,renderer,physicalBanks:config.profiles[vehicle].physical_banks,
      sourceFamily:config.profiles[vehicle].sourceFamily,port,now:null});
    let peak=0,seq=0;
    for(let i=0;i<240;i++) {
      if(i%12===0) port.onmessage({data:{type:'control',epoch:1,seq:++seq,
        controls:{rpm:1500+i*4,load:.3+i/2400,throttle:.3+i/2400}}});
      const block=new Float32Array(128);
      assert.equal(output.process(block),true,vehicle+' failed: '+JSON.stringify(sent.find(x=>x.type==='fault')));
      for(const sample of block) {assert.ok(Number.isFinite(sample)); peak=Math.max(peak,Math.abs(sample));}
    }
    assert.ok(peak>1e-10 && peak<=.9,vehicle+' has invalid output peak '+peak);
    assert.ok(renderer.snapshot().framesStarted>0,vehicle+' did not render');
    output.stop();
  }
});
