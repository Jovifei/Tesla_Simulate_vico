// Browser Float64 replica of b_batch2_source_step and the accepted Frozen audio adapter.
import {createElectricRenderer} from './electric-renderer.mjs';
import {LEGACY_CONTROL_RANGE, matchesCommandRange, validRange} from './vehicle-controls.mjs';

const FS = 48000;
const FRAME = 960;
const DT = FRAME / FS;
const BIN = 1 / FS;
const EPS = 1e-10;
const TAU = 2 * Math.PI;
const clamp01 = value => Math.min(1, Math.max(0, value));
const unit = value => Number.isFinite(value) && value >= 0 && value <= 1;

function requireValue(ok, message) {
  if (!ok) throw new RangeError(message);
}

function finiteVector(values, length) {
  return (Array.isArray(values) || values instanceof Float64Array) &&
    values.length === length && values.every(Number.isFinite);
}

// Do not let UI mutations alter a running session's model or event schedule.
function frozenCopy(value) {
  if (value === null || typeof value !== 'object') return value;
  const copy = Array.isArray(value) ? value.map(frozenCopy) :
    Object.fromEntries(Object.entries(value).map(([key, child]) => [key, frozenCopy(child)]));
  return Object.freeze(copy);
}

function validateProfile(p, cycleDegrees) {
  const rotary = cycleDegrees === 360;
  const slots = rotary ? p.rotor_count : p.cylinders;
  if (rotary) {
    requireValue(slots === 2 && p.chambers_per_rotor === 3 && p.shaft_turns_per_rotor_turn === 3 &&
      p.phase_cycle_degrees === 360 && p.phase_degrees?.[1] === 180 && p.physical_banks === 1 &&
      !Object.hasOwn(p, 'cylinders') && p.sourceFamily === 'batch2', 'Invalid dual-rotor geometry');
  }
  const twin = p.architecture === 'piston' && p.sourceFamily === 'batch2'
    && slots === 2 && [270, 450].includes(p.phase_degrees?.[1]);
  requireValue((rotary || twin || [6,8,10,12].includes(slots)) && [1,2].includes(p.physical_banks) &&
    finiteVector(p.bank_sequence, slots) && p.bank_sequence.every(b => Number.isInteger(b) && b >= 1 && b <= p.physical_banks) &&
    finiteVector(p.phase_degrees, slots) && p.phase_degrees[0] === 0 &&
    p.phase_degrees.every((v,i,a) => v < cycleDegrees && (i === 0 || v > a[i-1])) &&
    finiteVector(p.runner_delay_s, slots) && p.runner_delay_s.every(v => v >= 0 && v < DT), 'Invalid firing sequence');
  requireValue(['batch2','identity','storage'].includes(p.sourceFamily), 'Unknown source family');
  requireValue(unit(p.bank_reflection) && p.bank_reflection < 1 && unit(p.collector_reflection) &&
    p.collector_reflection < 1 && finiteVector(p.bank_mix_weights,2) && p.bank_mix_weights.every(unit) &&
    finiteVector(p.bank_cavity_s,2), 'Invalid cavity settings');
  if (p.sourceFamily === 'storage') {
    requireValue(p.pulse_profile === 'storage_relaxation' &&
      ['gain','pulse_s','storage_duration_s','storage_peak_fraction'].every(k => Number.isFinite(p[k]) && p[k] > 0) &&
      Number.isFinite(p.storage_delay_s) && p.storage_delay_s >= 0 && p.storage_delay_s + p.storage_duration_s + BIN <= .25,
      'Invalid storage profile');
    return;
  }
  requireValue(['boost_proxy','na_charge_proxy'].includes(p.dynamic_kind) &&
    (p.sourceFamily === 'batch2' ? p.initial_state === 'first_consumed_target' : unit(p.initial_state)) &&
    p.pulse_profile === 'identity_bin_integrated_Q', 'Unknown source profile');
  for (const name of ['gain','tau_rise_s','tau_fall_s','positive_base_s','negative_base_s',
    'afterfire_positive_s','afterfire_negative_s']) {
    requireValue(Number.isFinite(p[name]) && p[name] > 0, 'Invalid ' + name);
  }
  for (const name of ['positive_state_s','negative_state_s','main_base','main_state','release_delay_s',
    'release_base','release_state','afterfire_state_base','afterfire_state_factor','state_load_weight',
    'state_throttle_weight','state_rpm_base','state_rpm_weight','release_positive_s','release_negative_s']) {
    requireValue(Number.isFinite(p[name]) && p[name] >= 0, 'Invalid ' + name);
  }
  requireValue((p.release_base === 0 && p.release_state === 0) || (p.release_positive_s > 0 && p.release_negative_s > 0), 'Invalid release durations');
  const longestPulse = Math.max(p.positive_base_s + p.positive_state_s + p.negative_base_s + p.negative_state_s,
    p.release_delay_s + p.release_positive_s + p.release_negative_s, p.afterfire_positive_s + p.afterfire_negative_s);
  requireValue(longestPulse <= .25, 'Pulse exceeds bounded event horizon');
  const micro = p.afterfire_delays_s;
  requireValue(Array.isArray(micro) && micro.length > 0 && micro.length <= 16 && micro[0] === 0 &&
    micro.every((v,i) => Number.isFinite(v) && v < .25 && (i === 0 || v > micro[i-1])) &&
    finiteVector(p.afterfire_weights,micro.length) && p.afterfire_weights.every(v => v>0), 'Invalid micro schedule');
  requireValue(unit(p.bank_reflection) && p.bank_reflection < 1 && unit(p.collector_reflection) &&
    p.collector_reflection < 1 && finiteVector(p.bank_mix_weights,2) && p.bank_mix_weights.every(unit) &&
    finiteVector(p.bank_cavity_s,2), 'Invalid cavity settings');
}

function cavity(seconds, reflection) {
  const delay = seconds * FS;
  requireValue(Number.isFinite(delay) && delay > 1 && delay < FS, 'Invalid fractional cavity delay');
  const whole = Math.floor(delay);
  const fraction = delay - whole;
  const history = new Float64Array(whole + 1);
  let index = 0;
  return input => {
    let next = index + 1;
    if (next === history.length) next = 0;
    const delayed = (1 - fraction) * history[next] + fraction * history[index];
    const output = (1 - reflection) * input + reflection * delayed;
    history[index] = output;
    index = next;
    return output;
  };
}

function radiation(pkg) {
  requireValue(pkg.schema === 'radiation_boundary_package.v1' &&
    pkg.source_commit === '4afe65a67ed21822422f1eb6dbf43fdd627072d3' &&
    Array.isArray(pkg.state_space_A) && pkg.state_space_A.length === 2 &&
    pkg.state_space_A.every(row => finiteVector(row,2)) && finiteVector(pkg.state_space_B,2) &&
    finiteVector(pkg.state_space_C,2) && finiteVector(pkg.initial_state,2) && Number.isFinite(pkg.state_space_D),
    'Invalid Frozen radiation package');
  const [[a00,a01],[a10,a11]] = pkg.state_space_A;
  const [b0,b1] = pkg.state_space_B.map(b => BIN*b);
  const [c0,c1] = pkg.state_space_C;
  const d = pkg.state_space_D;
  const h = .5*BIN;
  const l00 = 1-h*a00, l01 = -h*a01, l10 = -h*a10, l11 = 1-h*a11;
  const r00 = 1+h*a00, r01 = h*a01, r10 = h*a10, r11 = 1+h*a11;
  const determinant = l00*l11 - l01*l10;
  requireValue(Number.isFinite(determinant) && Math.abs(determinant) >= 1e-15, 'Singular Frozen Tustin update');
  const upstream = new Float64Array(8), downstream = new Float64Array(12);
  let up = 0, down = 0, [x0,x1] = pkg.initial_state;
  return pre => {
    const mid = .98 * upstream[up];
    upstream[up] = pre;
    up = (up+1) % upstream.length;
    const out = .97 * downstream[down];
    downstream[down] = mid;
    down = (down+1) % downstream.length;
    const rhs0 = r00*x0 + r01*x1 + b0*out;
    const rhs1 = r10*x0 + r11*x1 + b1*out;
    x0 = (l11*rhs0 - l01*rhs1) / determinant;
    x1 = (l00*rhs1 - l10*rhs0) / determinant;
    return out + (c0*x0 + c1*x1) + d*out;
  };
}

function integral(t, duration) {
  if (t <= 0) return 0;
  // At the upper clipped limit both sine terms round away in the native primitive.
  if (t >= duration) return duration * .375;
  const u = t / duration;
  return duration * (3*u/8 - Math.sin(TAU*u)/(4*Math.PI) + Math.sin(2*TAU*u)/(32*Math.PI));
}
function qMean(age, positive, negative) {
  return (integral(age+BIN,positive) - integral(age,positive) - (positive/negative) *
    (integral(age+BIN-positive,negative) - integral(age-positive,negative))) * FS;
}

function scheduledMacros(drive) {
  const columns = ['time_s','rpm','throttle','load'];
  requireValue(drive && drive.classification === 'SYNTHETIC_ENGINEERING_ONLY' &&
    [6,24].includes(drive.duration_s) && drive.fs === FS && drive.frame_samples === FRAME &&
    drive.safety_drive_scale === .75 && drive.gear_native === false &&
    Array.isArray(drive.knot_columns) && drive.knot_columns.length === columns.length &&
    columns.every((name,i) => drive.knot_columns[i] === name), 'Invalid captured control contract');
  const knots = drive.knots;
  requireValue(Array.isArray(knots) && knots.length >= 2 && knots.every((row,i) =>
    finiteVector(row,4) && (i === 0 || row[0] > knots[i-1][0]) &&
    row[1] >= 800 && row[1] <= 6000 && unit(row[2]) && unit(row[3])) &&
    knots[0][0] === 0 && knots[knots.length-1][0] === drive.duration_s, 'Invalid captured trajectory');
  requireValue(Number.isFinite(drive.afterfire_reference_s) && drive.afterfire_reference_s >= 0 &&
    drive.afterfire_reference_s <= drive.duration_s && Array.isArray(drive.afterfire) &&
    drive.afterfire.length <= 3, 'Invalid compatibility reference or macro list');

  function segmentAt(time) {
    const upper = knots.findIndex(row => row[0] > time);
    const index = upper < 0 ? knots.length-2 : Math.max(0,upper-1);
    return [knots[index],knots[index+1]];
  }
  const anchor = drive.afterfire_reference_s;
  const [prev,next] = segmentAt(anchor);
  const weight = (anchor-prev[0])/(next[0]-prev[0]);
  const anchorLoad = prev[3] + weight*(next[3]-prev[3]);
  const anchorThrottle = prev[2] + weight*(next[2]-prev[2]);
  return drive.afterfire.map((macro,i,macros) => {
    requireValue(macro && Object.keys(macro).length === 3 && (macro.bank === 1 || macro.bank === 2) &&
      unit(macro.fraction) && macro.fraction > 0 && Number.isFinite(macro.time_s) &&
      macro.time_s >= 0 && macro.time_s < drive.duration_s-.1 &&
      (i === 0 || macro.time_s > macros[i-1].time_s), 'Invalid or out-of-run captured macro');
    const start = Math.floor((macro.time_s+EPS)/DT)*DT;
    const [a,b] = segmentAt(start+EPS);
    const throttle = a[2]+(b[2]-a[2])/(b[0]-a[0])*(start-a[0]);
    requireValue(b[1] < a[1] && throttle < .05, 'Captured macro is outside a lift frame');
    return {...macro,anchorLoad,anchorThrottle};
  });
}

export function createRenderer(config, {vehicle, kind}) {
  requireValue(config.schema === 'b_frozen_incremental_config.v1' && config.fs === FS &&
    config.frameSamples === FRAME && config.safetyDriveScale === .75, 'Invalid B renderer configuration');
  requireValue(kind === 'live' || kind === 'compatibility', 'Unknown renderer mode');
  requireValue(Object.hasOwn(config.profiles,vehicle), 'Unknown B vehicle');
  const p = frozenCopy(config.profiles[vehicle]);
  const explicitRange = Object.hasOwn(p, 'rpm_range');
  const [low, high] = explicitRange && validRange(p.rpm_range) ? p.rpm_range : LEGACY_CONTROL_RANGE;
  const afterfireEnabled = p.afterfire_enabled !== false;
  requireValue(!explicitRange || (kind === 'live' && validRange(p.rpm_range) &&
    matchesCommandRange(vehicle, p.rpm_range)), 'Invalid vehicle control range');
  requireValue(!Object.hasOwn(p, 'afterfire_enabled') || typeof p.afterfire_enabled === 'boolean',
    'Invalid afterfire capability');
  if (p.architecture === 'electric_motor') {
    requireValue(kind === 'live' && explicitRange && !afterfireEnabled, 'Invalid electric source mode');
    return createElectricRenderer(p, config);
  }
  requireValue(!Object.hasOwn(p, 'architecture') || p.architecture === 'piston' ||
    p.architecture === 'rotary_wankel', 'Unknown source architecture');
  const cycleDegrees = p.architecture === 'rotary_wankel' ? 360 : 720;
  validateProfile(p, cycleDegrees);
  const rpmPerCyclePerSecond = cycleDegrees / 6;
  const eventBoundaryTolerance = 1e-12 * 720 / cycleDegrees;
  const sourceGain = p.gain * config.safetyDriveScale;
  const project = radiation(config.radiation);
  const banks = p.bank_cavity_s.slice(0,p.physical_banks).map(s => cavity(s,p.bank_reflection));
  const collector = cavity(p.collector_s,p.collector_reflection);
  const schedule = kind === 'compatibility' ? scheduledMacros(config.compatibility) : [];
  const frameLimit = kind === 'compatibility' ? Math.round(config.compatibility.duration_s/DT) : Infinity;

  let framesStarted = 0, samplesRead = 0, offset = FRAME, frameTime = 0;
  let phase = 0, phaseCorrection = 0, charge = null;
  if (p.sourceFamily === 'identity') charge = p.initial_state;
  let normalEvents = 0, microEvents = 0, macroCount = 0, maxCarriedEvents = 0;
  let pending = [], queued = [], startedEvents = [], stopped = false;
  const slots = p.bank_sequence.length;

  const envelope = (time, duration) => time > 0 && time < duration ? Math.sin(Math.PI*time/duration)**4 : 0;
  function diffPeak(duration, storage) {
    let peak=0;
    for (let i=0; i<=Math.round(duration*FS)+1; i++) {
      const t=i/FS, v=storage ? envelope(t-BIN,duration)-envelope(t,duration) : envelope(t,duration)-envelope(t-BIN,duration);
      peak=Math.max(peak,Math.abs(v));
    }
    return peak;
  }
  const storagePeak = p.sourceFamily === 'storage' ? diffPeak(p.storage_duration_s,true) : 1;
  const afterfirePeak = p.sourceFamily === 'storage' ? diffPeak(.005,false) : 1;
  function addEvent(values) {
    const [kind,,bank,,arrival,,amplitude,,,,,,,state,positive,negative,release] = values;
    let duration = p.sourceFamily === 'storage' ? (kind === 1 ? .005+BIN : p.storage_delay_s+p.storage_duration_s+BIN) : positive + negative;
    if (p.sourceFamily !== 'storage' && kind === 0 && release > 0) duration = Math.max(duration,p.release_delay_s + p.release_positive_s + p.release_negative_s);
    if (kind === 0) normalEvents++;
    else microEvents++;
    pending.push({id:normalEvents+microEvents, values, bank, arrival, amplitude, positive, negative, release,
      main:p.sourceFamily === 'storage' ? 1 : p.main_base+p.main_state*state, duration, isMicro:kind===1, started:false});
  }

  function beginFrame(packet, macros = []) {
    requireValue(!stopped && offset === FRAME && framesStarted < frameLimit, 'A new control frame cannot start here');
    requireValue(finiteVector(packet,9), 'A finite nine-value control packet is required');
    const [rpm,load,throttle,drpm,dload,dthrottle,afterfire,warm,time] = packet;
    const clock = framesStarted*DT;
    requireValue(Math.abs(time-clock) < EPS && Number.isSafeInteger((framesStarted+1)*FRAME),
      'Skipped, off-grid or reordered control frame');
    requireValue(rpm >= low-EPS && rpm <= high+EPS && rpm+drpm*DT >= low-EPS && rpm+drpm*DT <= high+EPS &&
      load >= -EPS && load <= 1+EPS && throttle >= -EPS && throttle <= 1+EPS &&
      load+dload*DT >= -EPS && load+dload*DT <= 1+EPS && throttle+dthrottle*DT >= -EPS && throttle+dthrottle*DT <= 1+EPS &&
      ((afterfireEnabled && afterfire === 1) || (kind === 'live' && afterfire === 0)) && warm === 1, 'Control ramp exceeds the source domain');
    requireValue(Array.isArray(macros) && macros.length <= 1 && (!macros.length || kind === 'live'), 'Invalid live macro list');
    // Captured scheduling used a numeric tolerance. New live macros belong to the exact half-open frame.
    const begin = kind === 'live' ? clock : clock-EPS;
    const end = kind === 'live' ? (framesStarted+1)*DT : clock+DT-EPS;
    const selected = kind === 'live' ? macros : schedule.filter(e => e.time_s >= begin && e.time_s < end);
    for (const m of selected) {
      requireValue(m && Number.isFinite(m.time_s) && m.time_s >= begin && m.time_s < end &&
        (m.bank===1 || m.bank===2) && unit(m.fraction) && m.fraction>0 && unit(m.anchorLoad) &&
        unit(m.anchorThrottle) && (kind !== 'live' || unit(m.anchorCharge)) && afterfire===1, 'Invalid afterfire macro');
      requireValue(kind !== 'compatibility' || (throttle < .05 && drpm < 0), 'Afterfire outside captured lift');
    }
    const r = clamp01((rpm-low)/(explicitRange ? high-low : 4400)), l = clamp01(load/.65), u = clamp01(throttle/.60);
    const target = p.sourceFamily === 'storage' ? 0 : p.sourceFamily === 'identity' ?
      clamp01(p.dynamic_kind === 'boost_proxy' ? r*load/.65*throttle/.60 : (load+.35*throttle/.60)*(.85+.15*r)) :
      (p.dynamic_kind === 'boost_proxy' ? r*l*u : (p.state_load_weight*l+p.state_throttle_weight*u)*(p.state_rpm_base+p.state_rpm_weight*r));
    const start = charge ?? target;
    const tau = target >= start ? p.tau_rise_s : p.tau_fall_s;
    const chargeAt = seconds => p.sourceFamily === 'storage' ? 0 : target + (start-target)*Math.exp(-seconds/tau);
    const increment = (rpm*DT + .5*drpm*(DT**2))/rpmPerCyclePerSecond;
    const corrected = p.sourceFamily === 'storage' ? increment : increment-phaseCorrection;
    const phaseEnd = phase+corrected;
    phaseCorrection = p.sourceFamily === 'storage' ? 0 : (phaseEnd-phase)-corrected;
    frameTime = clock;
    startedEvents = [];
    for (;;) {
      const slot = normalEvents % slots;
      const eventPhase = Math.floor(normalEvents/slots) + p.phase_degrees[slot]/cycleDegrees;
      if (eventPhase >= phaseEnd-eventBoundaryTolerance) break;
      const cycles = Math.max(0,eventPhase-phase);
      const b = rpm/rpmPerCyclePerSecond, a = drpm/(2*rpmPerCyclePerSecond);
      const off = 2*cycles / (b+Math.sqrt(b*b+4*a*cycles));
      const ignition = clock+off;
      const x = chargeAt(off), ln = load+dload*off, th = throttle+dthrottle*off;
      const amp = sourceGain*(.2+.8*ln)*(.3+.7*th);
      addEvent([0,slot+1,p.bank_sequence[slot],ignition,ignition+p.runner_delay_s[slot],-1,amp,
        rpm+drpm*off,ln,th,eventPhase,0,0,x,p.sourceFamily === 'storage' ? p.pulse_s : p.positive_base_s+p.positive_state_s*x,
        p.sourceFamily === 'storage' ? 0 : p.negative_base_s+p.negative_state_s*x, p.sourceFamily === 'storage' ? 0 : p.release_base+p.release_state*x]);
    }
    for (const macro of selected) {
      const x = kind === 'live' ? macro.anchorCharge : chargeAt(macro.time_s-clock);
      const bank = p.physical_banks===1 ? 1 : macro.bank;
      const amp = sourceGain*(.2+.8*macro.anchorLoad)*(.3+.7*macro.anchorThrottle)*
        macro.fraction*(p.sourceFamily === 'storage' ? 1 : (p.afterfire_state_base+p.afterfire_state_factor*x));
      ++macroCount;
      for (const [i,delay] of (p.sourceFamily === 'storage' ? [0] : p.afterfire_delays_s).entries()) {
        queued.push({macro:macroCount,micro:i+1,t:macro.time_s+delay,bank,amp:amp*(p.sourceFamily === 'storage' ? 1 : p.afterfire_weights[i]),x});
      }
    }
    let waiting = 0;
    for (const micro of queued) {
      if (micro.t >= end) {
        queued[waiting++] = micro;
        continue;
      }
      const off = Math.max(0,micro.t-clock);
      const phaseAt = phase+(rpm*off+.5*drpm*off**2)/rpmPerCyclePerSecond;
      addEvent([1,micro.macro,micro.bank,micro.t,micro.t,-1,micro.amp,rpm+drpm*off,
        load+dload*off,throttle+dthrottle*off,phaseAt,micro.macro,micro.micro,micro.x,
        p.sourceFamily === 'storage' ? .005 : p.afterfire_positive_s, p.sourceFamily === 'storage' ? 0 : p.afterfire_negative_s,0]);
    }
    queued.length = waiting;
    phase = phaseEnd;
    charge = p.sourceFamily === 'storage' ? null : chargeAt(DT);
    offset = 0;
    framesStarted++;
  }

  // A block may straddle control frames. Return the consumed prefix so the caller can latch the next packet.
  function readInto(raw, pre) {
    requireValue(!stopped && offset < FRAME, 'No active frame to read');
    requireValue(raw instanceof Float64Array && (pre === undefined ||
      (pre instanceof Float64Array && pre.length === raw.length && pre.buffer !== raw.buffer)), 'Separate Float64 output buffers required');
    const count = Math.min(FRAME-offset,raw.length);
    for (let i=0; i<count; i++,offset++) {
      const time = frameTime+offset/FS;
      let main0=0, main1=0, fire0=0, fire1=0;
      for (let j=0; j<pending.length; j++) {
        const e = pending[j];
        const age = time-e.arrival;
        if ((p.sourceFamily === 'storage' ? age < -1e-12 : age+BIN <= 1e-12) || age >= e.duration) continue;
        if (!e.started) {
          e.started = true;
          e.values[5] = time;
          startedEvents.push(e);
        }
        let q;
        if (p.sourceFamily === 'storage') {
          const age0=Math.max(0,age);
          if (e.isMicro) q=(envelope(age0,.005)-envelope(age0-BIN,.005))/afterfirePeak;
          else {
            const u=age0/p.pulse_s;
            q=(age0<p.pulse_s ? (8/(3*Math.sqrt(3)))*Math.sin(Math.PI*u)**2*Math.sin(2*Math.PI*u) : 0) +
              p.storage_peak_fraction/storagePeak*(envelope(age0-p.storage_delay_s-BIN,p.storage_duration_s)-envelope(age0-p.storage_delay_s,p.storage_duration_s));
          }
        } else q = qMean(age,e.positive,e.negative);
        if (e.isMicro) {
          if (e.bank===1) fire0 += e.amplitude*q;
          else fire1 += e.amplitude*q;
        } else {
          q = e.main*q;
          if (p.sourceFamily !== 'storage' && e.release > 0) q += e.release*qMean(age-p.release_delay_s,p.release_positive_s,p.release_negative_s);
          if (e.bank===1) main0 += e.amplitude*q;
          else main1 += e.amplitude*q;
        }
      }
      let mixed = banks[0](main0+fire0)*p.bank_mix_weights[0];
      if (banks.length===2) mixed += banks[1](main1+fire1)*p.bank_mix_weights[1];
      const pressure = collector(mixed);
      const output = project(pressure);
      if (!Number.isFinite(output)) {
        stop();
        throw new RangeError('Frozen radiation produced nonfinite samples');
      }
      if (pre) pre[i] = pressure;
      raw[i] = output;
    }
    samplesRead += count;
    if (offset===FRAME) {
      pending = pending.filter(e => e.arrival+e.duration > frameTime+DT);
      maxCarriedEvents = Math.max(maxCarriedEvents,pending.length);
    }
    return count;
  }

  function snapshot() {
    return {framesStarted,samplesRead,phase,charge,normalEvents,microEvents,macroCount,
      eventCount:normalEvents+microEvents,pendingEvents:pending.length,maxCarriedEvents,queuedMicro:queued.length,
      startedEvents:startedEvents.map(e => ({id:e.id,values:e.values.slice()})),stopped};
  }
  function stop() {
    stopped = true;
    pending = [];
    queued = [];
    startedEvents = [];
  }
  return {beginFrame,readInto,snapshot,inspect:snapshot,stop};
}
