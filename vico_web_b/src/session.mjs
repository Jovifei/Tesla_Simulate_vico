import {LIVE_VEHICLES, commandRange} from './vehicle-controls.mjs';
const SAMPLE_RATE = 48000;
const FADE_SECONDS = .01;
const STARTUP_TIMEOUT_MS = 10000;
const REQUEST_HISTORY_SIZE = 64;
const CONFIG_URL = new URL('./realtime-config.json', import.meta.url);
const WORKLET_URL = new URL('./worklet.mjs', import.meta.url);

function checkedControls(controls, [low, high]) {
  const {rpm, load, throttle} = controls ?? {};
  if (![rpm, load, throttle].every(Number.isFinite)
      || rpm < low || rpm > high || load < 0 || load > 1 || throttle < 0 || throttle > 1) {
    throw new Error('Invalid realtime controls for selected vehicle');
  }
  return {rpm, load, throttle};
}

async function fetchConfigBytes(url, signal) {
  const response = await fetch(url, {signal, cache: 'no-store', mode: 'same-origin', redirect: 'error'});
  if (!response.ok) throw new Error('Realtime configuration request failed (' + response.status + ')');
  return response.arrayBuffer();
}

function readNonNegativeNumber(source, key) {
  try {
    const value = source[key];
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function readPlaybackStats(context) {
  try {
    const stats = context.playbackStats;
    const values = typeof stats?.toJSON === 'function' ? stats.toJSON() : stats;
    if (!values || typeof values !== 'object') return null;
    const underrunEvents = readNonNegativeNumber(values, 'underrunEvents');
    return {
      totalDuration: readNonNegativeNumber(values, 'totalDuration'),
      underrunDuration: readNonNegativeNumber(values, 'underrunDuration'),
      underrunEvents: Number.isSafeInteger(underrunEvents) ? underrunEvents : null,
      averageLatency: readNonNegativeNumber(values, 'averageLatency'),
      minimumLatency: readNonNegativeNumber(values, 'minimumLatency'),
      maximumLatency: readNonNegativeNumber(values, 'maximumLatency'),
    };
  } catch {
    return null;
  }
}

function readBrowserPlaybackPath(session) {
  const {context} = session;
  const playbackStats = readPlaybackStats(context);
  const path = {
    classification: 'browser_estimated_playback_path',
    timeUnit: 'seconds',
    baseLatency: readNonNegativeNumber(context, 'baseLatency'),
    outputLatency: readNonNegativeNumber(context, 'outputLatency'),
    playbackStats,
    coverage: 'unavailable',
    snapshotProgress: 'unavailable',
    deltaScope: 'since_epoch_baseline',
    delta: null,
  };
  if (session.playbackStatsCounterRegression) return {...path, coverage: 'counter_regression'};
  if (!playbackStats) return path;

  const {totalDuration, underrunDuration, underrunEvents} = playbackStats;
  const counters = {totalDuration, underrunDuration, underrunEvents};
  const highWater = session.playbackStatsHighWater ??= {};
  const previousDuration = highWater.totalDuration;
  for (const [key, value] of Object.entries(counters)) {
    if (value === null) continue;
    if (highWater[key] !== undefined && value < highWater[key]) {
      session.playbackStatsCounterRegression = true;
      return {...path, coverage: 'counter_regression'};
    }
    highWater[key] = value;
  }
  if (Object.values(counters).includes(null)) return path;
  const baseline = session.playbackStatsBaseline;
  if (!baseline) {
    session.playbackStatsBaseline = counters;
    return {...path, coverage: 'baseline'};
  }
  const snapshotProgress = totalDuration > previousDuration ? 'advancing' : 'unchanged';
  if (totalDuration === baseline.totalDuration) return {...path, coverage: 'unchanged', snapshotProgress};
  return {...path, coverage: 'covered', snapshotProgress, delta: {
    totalDuration: totalDuration - baseline.totalDuration,
    underrunDuration: underrunDuration - baseline.underrunDuration,
    underrunEvents: underrunEvents - baseline.underrunEvents,
  }};
}

function observeStartupState(context) {
  return {state: context.state, contextTime: context.currentTime};
}

export class AudioSession {
  #current = null;
  #epoch = 0;
  #volume = .2;
  #preparedConfig = null;
  #configPreparation = null;

  constructor({
    expectedConfigSha256,
    onState = () => {},
    onStats = () => {},
    onControlApplied = null,
    AudioContextFactory = (options) => new AudioContext(options),
    workletNodeFactory = (context, name, options) => new AudioWorkletNode(context, name, options),
    fetchConfig = fetchConfigBytes,
  } = {}) {
    if (!/^[a-f0-9]{64}$/.test(expectedConfigSha256 ?? '')) {
      throw new Error('A pinned realtime configuration SHA-256 is required');
    }
    Object.assign(this, {expectedConfigSha256, onState, onStats, onControlApplied,
      AudioContextFactory, workletNodeFactory, fetchConfig});
  }

  prepareConfig() {
    const sha = this.expectedConfigSha256;
    if (this.#preparedConfig?.sha === sha || this.#current) return Promise.resolve();
    if (this.#configPreparation) return this.#configPreparation;

    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), STARTUP_TIMEOUT_MS);
    this.#configPreparation = this.#readConfig(abort.signal, sha).then(config => {
      if (!abort.signal.aborted && this.expectedConfigSha256 === sha) this.#preparedConfig = {sha, config};
    }).catch(() => {
      // The start path still verifies the configuration and reports any failure.
    }).finally(() => {
      clearTimeout(timeout);
      this.#configPreparation = null;
    });
    return this.#configPreparation;
  }

  start(vehicle, controls) {
    if (!LIVE_VEHICLES.includes(vehicle)) return Promise.reject(new Error('Realtime vehicle is unavailable'));
    if (this.#current) {
      if (this.#current.vehicle !== vehicle) return Promise.reject(new Error('Stop before switching vehicle'));
      if (this.#current.closeTask) return Promise.reject(new Error('Realtime session is stopping'));
      return this.#current.startTask;
    }
    let initial;
    try {
      initial = checkedControls(controls, commandRange(vehicle));
    } catch (error) {
      return Promise.reject(error);
    }
    const session = {
      vehicle, epoch: ++this.#epoch, abort: new AbortController(), requestedSeq: 0,
      waiting: null, inFlight: null, lastAppliedSeq: 0, lastSentSeq: 0, requests: new Map(),
    };
    this.#current = session;
    session.startTask = this.#open(session, vehicle, initial);
    this.#publish(session, 'starting');
    return session.startTask;
  }

  setControls(controls) {
    const session = this.#current;
    if (!session || session.closeTask) return null;
    let values;
    try { values = checkedControls(controls, commandRange(session.vehicle)); }
    catch (error) { this.#fail(session, error.message); throw error; }
    const seq = ++session.requestedSeq;
    const packet = {type: 'control', epoch: session.epoch, seq, controls: values};
    session.waiting = {packet, requestedPerfMs: globalThis.performance?.now?.()};
    this.#flushControl(session);
    return seq;
  }

  setVolume(volume) {
    if (!Number.isFinite(volume) || volume < 0 || volume > .7) throw new RangeError('Invalid volume');
    this.#volume = volume;
    const session = this.#current;
    if (session?.gain && !session.closeTask && session.context.state === 'running') {
      const time = session.context.currentTime;
      session.gain.gain.cancelScheduledValues(time);
      session.gain.gain.setValueAtTime(session.gain.gain.value, time);
      session.gain.gain.linearRampToValueAtTime(volume, time + FADE_SECONDS);
    }
  }

  stop() {
    const session = this.#current;
    if (!session) return Promise.resolve();
    return this.#close(session);
  }

  async #open(session, vehicle, controls) {
    let timeout;
    const {signal} = session.abort;
    const guard = new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {once: true});
      timeout = setTimeout(() => reject(new Error('Realtime audio startup timed out')), STARTUP_TIMEOUT_MS);
    });
    try {
      await Promise.race([guard, this.#initialize(session, vehicle, controls)]);
      signal.throwIfAborted();
      this.#publish(session, session.context.state === 'running' ? 'running' : 'suspended');
      session.visibility?.();
      this.#flushControl(session);
      return !session.closeTask;
    } catch (error) {
      if (session.closeTask && !session.failure) return false;
      const failure = session.failure ?? error;
      await this.#close(session, failure);
      throw failure;
    } finally {
      clearTimeout(timeout);
    }
  }

  async #initialize(session, vehicle, controls) {
    const context = this.AudioContextFactory({sampleRate: SAMPLE_RATE, latencyHint: 'interactive'});
    session.context = context;
    if (context.sampleRate !== SAMPLE_RATE) {
      throw new Error('Realtime requires a 48000 Hz AudioContext; actual rate is ' + context.sampleRate);
    }
    if (!context.audioWorklet) throw new Error('AudioWorklet is unavailable in this browser context');
    const {signal} = session.abort;
    if (typeof document !== 'undefined') {
      session.visibility = () => {
        if (document.hidden && this.#current === session && !session.closeTask) {
          this.#fail(session, 'Page hidden; start again');
        }
      };
      document.addEventListener('visibilitychange', session.visibility);
      if (document.hidden) throw new Error('Page hidden; start again');
    }
    const startup = session.startup = {constructed: observeStartupState(context)};
    // Unlock inside the initiating click, then build the graph while suspended.
    const unlock = context.resume();
    await unlock;
    signal.throwIfAborted();
    await context.suspend();
    signal.throwIfAborted();
    startup.suspended = observeStartupState(context);
    if (startup.suspended.state !== 'suspended') throw new Error('Realtime context did not suspend for startup');
    const moduleReady = Promise.resolve(context.audioWorklet.addModule(WORKLET_URL.href)).then(() => {
      startup.moduleReady = observeStartupState(context);
    });
    const prepared = this.#preparedConfig?.sha === this.expectedConfigSha256 ? this.#preparedConfig : null;
    startup.configSource = prepared ? 'prepared' : 'start-request';
    const [, config] = await Promise.all([moduleReady, prepared ? prepared.config : this.#readConfig(signal)]);
    signal.throwIfAborted();
    if (startup.moduleReady.state !== 'suspended' || context.state !== 'suspended') {
      throw new Error('Realtime context left suspension during worklet setup');
    }
    const node = this.workletNodeFactory(context, 'frozen-realtime', {
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
      processorOptions: {config, vehicle, controls, epoch: session.epoch},
    });
    session.node = node;
    const gain = context.createGain();
    session.gain = gain;
    gain.gain.value = 0;
    const ready = new Promise((resolve) => { session.markReady = resolve; });
    node.port.onmessage = ({data}) => this.#receive(session, data);
    node.onprocessorerror = () => this.#fail(session, 'Realtime audio processor stopped');
    context.onstatechange = () => {
      if (session.phase !== 'running' && session.phase !== 'suspended') return;
      if (context.state !== 'running') this.#fail(session, 'Realtime AudioContext interrupted; start again');
    };
    const resume = async () => {
      startup.beforeResume ??= observeStartupState(context);
      await context.resume();
      if (!session.closeTask) startup.afterResume ??= observeStartupState(context);
    };
    gain.connect(context.destination);
    node.connect(gain);
    await ready;
    signal.throwIfAborted();
    startup.graphReady = observeStartupState(context);
    if (startup.graphReady.state !== 'suspended') {
      throw new Error('Realtime context left suspension before the worklet was ready');
    }
    const time = context.currentTime;
    gain.gain.setValueAtTime(0, time);
    gain.gain.linearRampToValueAtTime(this.#volume, time + FADE_SECONDS);
    if (typeof document === 'undefined' || !document.hidden) {
      await resume();
      signal.throwIfAborted();
      if (typeof document !== 'undefined' && document.hidden) throw new Error('Page hidden; start again');
    }
  }

  async #readConfig(signal, expectedSha = this.expectedConfigSha256) {
    if (!globalThis.crypto?.subtle) throw new Error('Realtime SHA-256 verification is unavailable');
    const bytes = await this.fetchConfig(CONFIG_URL, signal);
    const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (digest !== expectedSha) throw new Error('Realtime configuration SHA-256 mismatch');
    return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  }

  #receive(session, data) {
    if (!data || data.epoch !== session.epoch || this.#current !== session) return;
    if (data.type === 'fault') {
      this.#fail(session, data.error, {sampleIndex: data.sampleIndex, rawMagnitude: data.rawMagnitude});
      return;
    }
    if (session.closeTask) return;
    if (data.type === 'ready' && !session.ready) {
      session.markReady();
      session.ready = true;
    } else if (data.type === 'control-received' && data.seq === session.inFlight) {
      session.inFlight = null;
      this.#flushControl(session);
    } else if (data.type === 'control-applied') {
      this.#reportControlApplied(session, data);
    } else if (data.type === 'stats') {
      session.node.port.postMessage({type: 'stats-received', epoch: session.epoch, samplesRendered: data.samplesRendered});
      this.onStats({...data, requestedSeq: session.requestedSeq, startup: {...session.startup},
        browserPlaybackPath: readBrowserPlaybackPath(session)});
    }
  }

  #reportControlApplied(session, data) {
    const {seq, appliedFrameStartContextSample} = data;
    if (!Number.isSafeInteger(seq) || seq <= session.lastAppliedSeq || seq > session.lastSentSeq) return;
    session.lastAppliedSeq = seq;
    const {requestedPerfMs = null, sentPerfMs = null} = session.requests.get(seq) ?? {};
    for (const previousSeq of session.requests.keys()) {
      if (previousSeq > seq) break;
      session.requests.delete(previousSeq);
    }
    if (this.onControlApplied === null) return;
    const receiptPerfMs = globalThis.performance?.now?.() ?? null;
    const timestamp = session.context.getOutputTimestamp?.();
    const mapped = (Number.isFinite(timestamp?.performanceTime) && timestamp.performanceTime > 0
        && Number.isFinite(timestamp.contextTime) && timestamp.contextTime >= 0
        && Number.isSafeInteger(appliedFrameStartContextSample) && appliedFrameStartContextSample >= 0)
      ? timestamp.performanceTime + 1000 * (appliedFrameStartContextSample / SAMPLE_RATE - timestamp.contextTime)
      : null;
    const estimatedOutputMappingPerfMs = Number.isFinite(mapped) && mapped >= (requestedPerfMs ?? 0) ? mapped : null;
    const acceptedAckUpperBoundMs = Number.isFinite(receiptPerfMs) && Number.isFinite(requestedPerfMs)
        && receiptPerfMs >= requestedPerfMs
      ? receiptPerfMs - requestedPerfMs
      : null;
    this.onControlApplied({...data, requestedPerfMs, sentPerfMs, receiptPerfMs,
      performanceTimeOriginMs: globalThis.performance?.timeOrigin ?? null,
      acceptedAckUpperBoundMs, estimatedOutputMappingPerfMs});
  }

  #flushControl(session) {
    if (!session.ready || session.inFlight !== null || !session.waiting || session.closeTask) return;
    const {packet, requestedPerfMs} = session.waiting;
    session.waiting = null;
    session.inFlight = packet.seq;
    session.lastSentSeq = packet.seq;
    session.requests.set(packet.seq, {requestedPerfMs, sentPerfMs: globalThis.performance?.now?.()});
    if (session.requests.size > REQUEST_HISTORY_SIZE) {
      session.requests.delete(session.requests.keys().next().value);
    }
    session.node.port.postMessage(packet);
  }

  #fail(session, message, fault) {
    if (this.#current !== session || session.failure) return;
    session.failure = new Error(message || 'Realtime audio failed');
    session.fault = fault;
    if (session.closeTask) {
      session.endFade?.();
      return;
    }
    void this.#close(session, session.failure).catch(() => {});
  }

  #close(session, failure) {
    if (session.closeTask) return session.closeTask;
    session.failure = failure;
    session.closeTask = Promise.resolve().then(async () => {
      const {context, gain, node, visibility} = session;
      let releaseError;
      try {
        if (visibility) document.removeEventListener('visibilitychange', visibility);
        if (context) context.onstatechange = null;
        session.markReady?.();
        if (!session.failure && session.ready && context.state === 'running') {
          const time = context.currentTime;
          const level = gain.gain;
          level.cancelScheduledValues(time);
          level.setValueAtTime(level.value, time);
          level.linearRampToValueAtTime(0, time + FADE_SECONDS);
          await new Promise((resolve) => {
            const endFade = () => {
              clearTimeout(timer);
              session.endFade = null;
              resolve();
            };
            const timer = setTimeout(endFade, FADE_SECONDS * 1000);
            session.endFade = endFade;
          });
        }
      } catch (error) {
        releaseError = error;
      }
      try {
        if (node) {
          try {
            node.port.postMessage({type: 'stop', epoch: session.epoch});
          } finally {
            node.disconnect();
          }
        }
      } catch (disconnectError) {
        releaseError ??= disconnectError;
      }
      try {
        gain?.disconnect();
      } catch (disconnectError) {
        releaseError ??= disconnectError;
      }
      try {
        if (context && context.state !== 'closed') await context.close();
      } catch (closeError) {
        releaseError ??= closeError;
      }
      // Allow any fault already queued during fade or context teardown to reach this epoch.
      try {
        if (node) {
          node.port.onmessage = null;
          node.onprocessorerror = null;
          node.port.close();
        }
      } catch (closeError) {
        releaseError ??= closeError;
      } finally {
        const error = session.failure ?? releaseError;
        this.#current = null;
        if (error) this.#publish(session, 'error', error.message);
        else this.#publish(session, 'idle');
      }
      if (releaseError && !session.failure) throw releaseError;
    });
    session.abort.abort();
    if (!failure) this.#publish(session, 'stopping');
    return session.closeTask;
  }

  #publish(session, state, error) {
    if (session.phase === state) return;
    session.phase = state;
    this.onState({stage: state, detail: error || '', epoch: session.epoch, ...(error ? {fault: session.fault} : {})});
  }
}
