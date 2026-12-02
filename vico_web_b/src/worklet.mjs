import {createRenderer} from './realtime-core.mjs';

import {LEGACY_CONTROL_RANGE, LIVE_VEHICLES, commandRange, validRange} from './vehicle-controls.mjs';
const SAMPLE_RATE = 48000;
const FRAME = 960;
const FRAME_SECONDS = FRAME / SAMPLE_RATE;
const STATS_INTERVAL = SAMPLE_RATE / 5;
const MAX_PEAK = .9;
const WATCHDOG_SAMPLES = SAMPLE_RATE * .75;
const LIFT_ARM = .30;
const LIFT_LIMIT = .08;
const LIFT_WINDOW = .30 * SAMPLE_RATE;
const LIFT_COOLDOWN = SAMPLE_RATE;
const TIMING_BUCKET_MS = .05;
const TIMING_BUCKETS = 128;

function validControls(controls, [low, high]) {
  const {rpm, load, throttle} = controls ?? {};
  return Number.isFinite(rpm) && rpm >= low && rpm <= high
    && Number.isFinite(load) && load >= 0 && load <= 1
    && Number.isFinite(throttle) && throttle >= 0 && throttle <= 1;
}

export class RealtimeOutput {
  constructor({controls, epoch, renderer, physicalBanks, sourceFamily, port, now,
    rpmRange = LEGACY_CONTROL_RANGE, afterfireEnabled = true}) {
    if (!Number.isSafeInteger(epoch) || epoch < 1 || !validRange(rpmRange) || !validControls(controls, rpmRange)
        || ![1, 2].includes(physicalBanks) || !['storage', 'identity', 'batch2', 'electric'].includes(sourceFamily)
        || typeof afterfireEnabled !== 'boolean' || (sourceFamily === 'electric' && afterfireEnabled)) {
      throw new Error('Invalid realtime session options');
    }
    Object.assign(this, {epoch, renderer, port, now, controls, sourceFamily, rpmRange, afterfireEnabled});
    const raw = new Float64Array(FRAME);
    // Reuse a view for each possible read length, including unusual device block sizes.
    this.views = Array.from({length: FRAME + 1}, (_, length) => raw.subarray(0, length));
    this.packet = new Float64Array([0, 0, 0, 0, 0, 0, Number(afterfireEnabled), 1, 0]);
    this.appliedPacket = new Float64Array(this.packet.length);
    this.macros = [];
    this.framesStarted = 0;
    this.samplesRendered = 0;
    this.requestedSeq = 0;
    this.lastControlSample = 0;
    this.appliedSeq = 0;
    this.superseded = 0;
    this.appliedFrameStartSample = 0;
    this.appliedFrameStartContextSample = null;
    this.startContextSample = null;
    this.expectedContextSample = null;
    this.contextClock = {observedQuanta: 0, unavailableQuanta: 0, gapCount: 0, gapSamples: 0, rewindCount: 0};
    this.peak = 0;
    this.callbackCount = 0;
    this.callbackMaxMs = 0;
    this.callbackOverBudget = 0;
    this.callbackZeroDeltas = 0;
    this.callbackMinPositiveDeltaMs = Infinity;
    this.callbackHistogram = now ? new Float64Array(TIMING_BUCKETS) : null;
    this.nextStatsSample = STATS_INTERVAL;
    this.lastLiftSample = -Infinity;
    port.onmessage = ({data}) => this.receive(data);
  }

  receive(data) {
    if (this.stopped || !data || data.epoch !== this.epoch) return;
    if (data.type === 'stop') {
      this.stop();
    } else if (data.type === 'stats-received' && data.samplesRendered === this.statsInFlight) {
      this.statsInFlight = null;
    } else if (data.type === 'control' && Number.isSafeInteger(data.seq)
        && data.seq > this.requestedSeq && validControls(data.controls, this.rpmRange)) {
      this.requestedSeq = data.seq;
      this.lastControlSample = this.samplesRendered;
      this.pending = data;
      this.port.postMessage({type: 'control-received', epoch: this.epoch, seq: data.seq});
    }
  }

  beginFrame(contextSample) {
    const first = this.framesStarted === 0;
    const previous = this.controls;
    const applied = !first && this.pending;
    if (applied) {
      this.superseded += this.pending.seq - this.appliedSeq - 1;
      this.appliedSeq = this.pending.seq;
      this.appliedFrameStartSample = this.samplesRendered;
      this.controls = this.pending.controls;
      this.pending = null;
    }
    if (first || applied) this.appliedFrameStartContextSample = contextSample;
    const {rpm, load, throttle} = this.controls;
    this.packet[0] = previous.rpm;
    this.packet[1] = previous.load;
    this.packet[2] = previous.throttle;
    this.packet[3] = (rpm - previous.rpm) / FRAME_SECONDS;
    this.packet[4] = (load - previous.load) / FRAME_SECONDS;
    this.packet[5] = (throttle - previous.throttle) / FRAME_SECONDS;
    this.packet[8] = this.framesStarted * FRAME_SECONDS;
    if (first || applied) this.appliedPacket.set(this.packet);
    this.macros.length = 0;
    if (this.nextFrameLift) {
      this.nextFrameLift.time_s = this.packet[8];
      this.macros.push(this.nextFrameLift);
      this.nextFrameLift = null;
    }
    if (this.afterfireEnabled) this.detectLift(previous, this.controls);
    this.renderer.beginFrame(this.packet, this.macros);
    this.framesStarted += 1;
    if (applied) {
      this.port.postMessage({
        type: 'control-applied',
        epoch: this.epoch,
        seq: this.appliedSeq,
        controlChanged: rpm !== previous.rpm || load !== previous.load || throttle !== previous.throttle,
        appliedFrameStartSample: this.appliedFrameStartSample,
        appliedFrameStartContextSample: this.appliedFrameStartContextSample,
        controlPacket: Array.from(this.appliedPacket),
        controls: this.controls,
        sourceTimeS: this.packet[8],
      });
    }
  }

  detectLift(previous, current) {
    const start = this.samplesRendered;
    if (this.liftAnchor && start - this.liftAnchor.sample > LIFT_WINDOW) this.liftAnchor = null;
    if (current.throttle >= LIFT_ARM && current.throttle >= previous.throttle) this.liftAnchor = null;
    if (!this.liftAnchor && previous.throttle >= LIFT_ARM && current.throttle < previous.throttle) {
      const observedCharge = this.renderer.snapshot().charge;
      const charge = this.sourceFamily === 'storage' && observedCharge === null ? 0 : observedCharge;
      if (Number.isFinite(charge) && charge >= 0 && charge <= 1) {
        this.liftAnchor = {sample: start, load: previous.load, throttle: previous.throttle, charge};
      }
    }
    if (!this.liftAnchor || previous.throttle <= LIFT_LIMIT || current.throttle > LIFT_LIMIT) return;
    const anchor = this.liftAnchor;
    this.liftAnchor = null;
    const fraction = (previous.throttle - LIFT_LIMIT) / (previous.throttle - current.throttle);
    const offset = Math.ceil(fraction * FRAME);
    const sample = start + offset;
    const crossingRpm = previous.rpm + (current.rpm - previous.rpm) * fraction;
    if (crossingRpm < 1800 || current.rpm >= previous.rpm || sample - anchor.sample > LIFT_WINDOW
        || sample - this.lastLiftSample < LIFT_COOLDOWN) return;
    this.lastLiftSample = sample;
    const macro = {
      time_s: this.packet[8] + offset / SAMPLE_RATE,
      bank: 1,
      // The live fraction is a fixed candidate. The profile supplies the actual micro-event shape.
      fraction: .5,
      anchorLoad: anchor.load,
      anchorThrottle: anchor.throttle,
      anchorCharge: anchor.charge,
    };
    if (offset === FRAME) this.nextFrameLift = macro;
    else this.macros.push(macro);
  }

  process(output, contextSample = null) {
    if (this.stopped) {
      output.fill(0);
      return false;
    }
    if (this.samplesRendered + output.length > this.lastControlSample + WATCHDOG_SAMPLES) {
      return this.fault(output, 'Realtime control expired; start again', this.samplesRendered);
    }
    const knownContextSample = Number.isSafeInteger(contextSample) && contextSample >= 0;
    const started = this.now?.();
    if (output.length) this.recordContextQuantum(knownContextSample ? contextSample : null, output.length);
    if (this.samplesRendered === 0 && knownContextSample) {
      this.startContextSample = contextSample;
    }
    let written = 0;
    try {
      while (written < output.length) {
        const offset = this.samplesRendered % FRAME;
        if (offset === 0) {
          this.beginFrame(knownContextSample ? contextSample + written : null);
        }
        const length = Math.min(output.length - written, FRAME - offset);
        const raw = this.views[length];
        if (this.renderer.readInto(raw) !== length) throw new Error('Realtime renderer underrun');
        for (let index = 0; index < length; index += 1) {
          const sample = raw[index];
          const magnitude = Math.abs(sample);
          if (!Number.isFinite(sample) || magnitude > MAX_PEAK) {
            const sampleIndex = this.samplesRendered + index;
            const rawMagnitude = Number.isFinite(magnitude) ? magnitude : null;
            const error = rawMagnitude === null
              ? 'Nonfinite realtime sample at index ' + sampleIndex
              : 'Realtime raw magnitude ' + rawMagnitude + ' exceeds 0.9 at sample ' + sampleIndex;
            return this.fault(output, error, sampleIndex, rawMagnitude);
          }
          if (magnitude > this.peak) this.peak = magnitude;
          output[written + index] = sample;
        }
        this.samplesRendered += length;
        written += length;
      }
      if (this.samplesRendered >= this.nextStatsSample && !this.statsInFlight) this.sendStats();
      if (Number.isFinite(started)) this.recordCallback(this.now() - started, output.length);
      return true;
    } catch (error) {
      return this.fault(output, error.message, this.samplesRendered);
    }
  }

  sendStats() {
    const snapshot = this.renderer.snapshot();
    const elapsed = ((this.samplesRendered - 1) % FRAME) / SAMPLE_RATE;
    this.statsInFlight = this.samplesRendered;
    this.nextStatsSample = (Math.floor(this.samplesRendered / STATS_INTERVAL) + 1) * STATS_INTERVAL;
    this.port.postMessage({
      type: 'stats',
      epoch: this.epoch,
      requestedSeq: this.requestedSeq,
      appliedSeq: this.appliedSeq,
      superseded: this.superseded,
      startContextSample: this.startContextSample,
      appliedFrameStartSample: this.appliedFrameStartSample,
      appliedFrameStartContextSample: this.appliedFrameStartContextSample,
      appliedPacket: Array.from(this.appliedPacket),
      samplesRendered: this.samplesRendered,
      controls: {
        rpm: this.packet[0] + elapsed * this.packet[3],
        load: this.packet[1] + elapsed * this.packet[4],
        throttle: this.packet[2] + elapsed * this.packet[5],
      },
      charge: snapshot.charge,
      macroCount: snapshot.macroCount,
      eventCount: snapshot.eventCount,
      pendingEvents: snapshot.pendingEvents,
      queuedMicro: snapshot.queuedMicro,
      peak: this.peak,
      contextClock: {...this.contextClock},
      callbackTiming: this.summarizeTiming(),
    });
  }

  recordContextQuantum(start, samples) {
    const clock = this.contextClock;
    if (start === null) {
      clock.unavailableQuanta += 1;
      this.expectedContextSample = null;
      return;
    }
    clock.observedQuanta += 1;
    if (this.expectedContextSample !== null) {
      const gap = start - this.expectedContextSample;
      if (gap > 0) {
        clock.gapCount += 1;
        clock.gapSamples += gap;
      } else if (gap < 0) {
        clock.rewindCount += 1;
      }
    }
    this.expectedContextSample = start + samples;
  }

  recordCallback(ms, samples) {
    if (!Number.isFinite(ms) || ms < 0) return;
    const bucket = Math.min(TIMING_BUCKETS - 1, Math.floor(ms / TIMING_BUCKET_MS));
    this.callbackHistogram[bucket] += 1;
    this.callbackCount += 1;
    this.callbackMaxMs = Math.max(this.callbackMaxMs, ms);
    if (ms === 0) this.callbackZeroDeltas += 1;
    else this.callbackMinPositiveDeltaMs = Math.min(this.callbackMinPositiveDeltaMs, ms);
    if (ms >= samples * 1000 / SAMPLE_RATE) this.callbackOverBudget += 1;
  }

  summarizeTiming() {
    if (!Number.isFinite(this.callbackMinPositiveDeltaMs)) return null;
    let accumulated = 0;
    const threshold = Math.ceil(this.callbackCount * .99);
    for (let bucket = 0; bucket < TIMING_BUCKETS; bucket += 1) {
      accumulated += this.callbackHistogram[bucket];
      if (accumulated >= threshold) {
        const upperBound = bucket === TIMING_BUCKETS - 1 ? this.callbackMaxMs : (bucket + 1) * TIMING_BUCKET_MS;
        return {measured: this.callbackCount, maxMs: this.callbackMaxMs,
          zeroDeltas: this.callbackZeroDeltas, minPositiveDeltaMs: this.callbackMinPositiveDeltaMs,
          overBudget: this.callbackOverBudget,
          measuredP99BucketUpperMs: this.callbackZeroDeltas >= threshold
            ? null : Math.min(upperBound, this.callbackMaxMs),
        };
      }
    }
    return null;
  }

  fault(output, error, sampleIndex, rawMagnitude = null) {
    output.fill(0);
    this.stop();
    this.port.postMessage({type: 'fault', epoch: this.epoch, error, sampleIndex, rawMagnitude});
    return false;
  }

  stop() {
    this.stopped = true;
    this.pending = null;
    this.liftAnchor = null;
    this.nextFrameLift = null;
    this.renderer.stop();
  }
}

if (typeof registerProcessor === 'function') {
  class FrozenRealtimeProcessor extends AudioWorkletProcessor {
    constructor({processorOptions}) {
      super();
      const {config, vehicle, controls, epoch} = processorOptions;
      if (sampleRate !== SAMPLE_RATE || !LIVE_VEHICLES.includes(vehicle)) {
        throw new Error('Realtime worklet requires a supported 48 kHz session');
      }
      const renderer = createRenderer(config, {vehicle, kind: 'live'});
      const perf = globalThis.performance;
      const now = typeof perf?.now === 'function' ? () => perf.now() : null;
      this.output = new RealtimeOutput({
        controls, epoch, renderer, physicalBanks: config.profiles[vehicle].physical_banks,
        sourceFamily: config.profiles[vehicle].sourceFamily,
        rpmRange: commandRange(vehicle), afterfireEnabled: config.profiles[vehicle].afterfire_enabled !== false,
        port: this.port, now,
      });
      this.port.postMessage({type: 'ready', epoch});
    }

    process(_inputs, outputs) {
      const output = outputs[0]?.[0];
      if (!output) return !this.output.stopped;
      return this.output.process(output, typeof currentFrame === 'number' ? currentFrame : null);
    }
  }
  registerProcessor('frozen-realtime', FrozenRealtimeProcessor);
}
