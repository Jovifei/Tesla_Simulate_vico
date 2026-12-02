const FS = 48000;
const FRAME = 960;
const DT = FRAME / FS;
const EPS = 1e-10;
const TAU = 2 * Math.PI;

const clamp01 = value => Math.min(1, Math.max(0, value));
const smoothstep = value => value * value * (3 - 2 * value);
const inRange = (value, min, max) => value >= min - EPS && value <= max + EPS;
const positive = value => Number.isFinite(value) && value > 0;

function requireValue(ok, message) {
  if (!ok) throw new RangeError(message);
}

export function createElectricRenderer(profile, config) {
  requireValue(config?.fs === FS && config.frameSamples === FRAME && config.safetyDriveScale === .75,
    'Invalid electric renderer configuration');
  requireValue(profile?.architecture === 'electric_motor' && profile.sourceFamily === 'electric' &&
    profile.physical_banks === 1 && profile.afterfire_enabled === false &&
    Array.isArray(profile.rpm_range) && profile.rpm_range.length === 2 &&
    profile.rpm_range[0] === 800 && profile.rpm_range[1] === 5200, 'Invalid electric source profile');
  const [speedMin, speedMax] = profile.rpm_range;
  const speedSpan = speedMax - speedMin;
  const {frontReductionApprox, rearReductionApprox} = profile.vehicleSpecification ?? {};
  requireValue(Array.isArray(rearReductionApprox) && rearReductionApprox.length === 2, 'Electric source requires two rear ratios');
  const [rearFirst, rearSecond] = rearReductionApprox;
  const tuning = profile.electric_model ?? {};
  const {front_hz_per_ratio, rear_hz_per_ratio, upshift_speed, downshift_speed, shift_s,
    regen_full_slope_per_s, regen_smoothing_s, motion_fade_speed} = tuning;
  const shiftSamples = positive(shift_s) ? Math.round(shift_s * FS) : 0;
  requireValue(positive(frontReductionApprox) && positive(rearSecond) && positive(rearFirst) && rearFirst > rearSecond &&
    positive(front_hz_per_ratio) && positive(rear_hz_per_ratio) &&
    2 * front_hz_per_ratio * frontReductionApprox < FS / 2 &&
    3 * rear_hz_per_ratio * rearFirst < FS / 2 &&
    positive(downshift_speed) && positive(upshift_speed) && upshift_speed > downshift_speed && upshift_speed < 1 &&
    Number.isSafeInteger(shiftSamples) && shiftSamples >= 2 &&
    positive(regen_full_slope_per_s) && positive(regen_smoothing_s) &&
    positive(motion_fade_speed) && motion_fade_speed <= 1, 'Invalid electric model parameters');
  const frontHzPerSpeed = front_hz_per_ratio * frontReductionApprox;
  const safetyScale = config.safetyDriveScale;
  const regenAlpha = -Math.expm1(-1 / (FS * regen_smoothing_s));

  let framesStarted = 0;
  let samplesRead = 0;
  let offset = FRAME;
  let stopped = false;
  let speed0, load0, throttle0, speedStep, loadStep, throttleStep, regenBase;
  let frontPhase = 0;
  let rearPhase = 0;
  let frontFrequencyHz = 0;
  let rearFrequencyHz = 0;
  let regenDemand = 0;
  let rearGear = null;
  let shiftFrom = 0;
  let shiftStep = shiftSamples;
  let rearGearBlend = 0;

  function beginFrame(packet, macros = []) {
    requireValue(!stopped && offset === FRAME, 'A new control frame cannot start here');
    requireValue((Array.isArray(packet) || packet instanceof Float64Array) && packet.length === 9,
      'A finite nine-value control packet is required');
    const [coordinate, load, throttle, speedSlope, loadSlope, throttleSlope, afterfire, warm, time] = packet;
    requireValue(Number.isFinite(time) && Math.abs(time - framesStarted * DT) < EPS &&
      Number.isSafeInteger((framesStarted + 1) * FRAME), 'Skipped, off-grid or reordered control frame');
    requireValue(Number.isFinite(coordinate) && Number.isFinite(load) && Number.isFinite(throttle) &&
      Number.isFinite(speedSlope) && Number.isFinite(loadSlope) && Number.isFinite(throttleSlope) &&
      (afterfire === 0 || afterfire === 1) && warm === 1 &&
      inRange(coordinate, speedMin, speedMax) && inRange(coordinate + speedSlope * DT, speedMin, speedMax) &&
      inRange(load, 0, 1) && inRange(load + loadSlope * DT, 0, 1) &&
      inRange(throttle, 0, 1) && inRange(throttle + throttleSlope * DT, 0, 1),
      'Control ramp exceeds the electric source domain');
    requireValue(Array.isArray(macros) && macros.length === 0, 'Electric renderer does not accept macros');

    speed0 = (coordinate - speedMin) / speedSpan;
    load0 = load;
    throttle0 = throttle;
    speedStep = speedSlope / (speedSpan * FS);
    loadStep = loadSlope / FS;
    throttleStep = throttleSlope / FS;
    regenBase = clamp01(-speedSlope / (speedSpan * regen_full_slope_per_s));
    offset = 0;
    framesStarted++;
  }

  function readInto(raw, pre) {
    requireValue(!stopped && offset < FRAME, 'No active frame to read');
    requireValue(raw instanceof Float64Array && (pre === undefined ||
      (pre instanceof Float64Array && pre.length === raw.length && pre.buffer !== raw.buffer)),
      'Separate Float64 output buffers required');
    const count = Math.min(FRAME - offset, raw.length);
    for (let i = 0; i < count; i++, offset++) {
      const speed = clamp01(speed0 + speedStep * offset);
      const load = clamp01(load0 + loadStep * offset);
      const throttle = clamp01(throttle0 + throttleStep * offset);
      regenDemand += regenAlpha * (regenBase * (1 - throttle) - regenDemand);

      if (rearGear === null) {
        rearGear = speed >= upshift_speed ? 1 : 0;
        shiftFrom = rearGear;
      } else if (shiftStep === shiftSamples &&
        (rearGear === 0 ? speed >= upshift_speed : speed <= downshift_speed)) {
        shiftFrom = rearGear;
        rearGear = 1 - rearGear;
        shiftStep = 0;
      }
      if (shiftStep < shiftSamples) shiftStep++;
      rearGearBlend = shiftFrom + (rearGear - shiftFrom) * smoothstep(shiftStep / shiftSamples);
      const rearReduction = rearFirst + (rearSecond - rearFirst) * rearGearBlend;
      frontFrequencyHz = speed * frontHzPerSpeed;
      rearFrequencyHz = speed * rearReduction * rear_hz_per_ratio;

      const motion = smoothstep(clamp01(speed / motion_fade_speed));
      const traction = .22 + .48 * throttle + .30 * load;
      let mixed = 0;
      if (motion > 0) {
        const frontTone = Math.sin(frontPhase) + (.21 + .25 * regenDemand) * Math.sin(2 * frontPhase);
        const rearTone = Math.sin(rearPhase) + (.21 - .09 * regenDemand) * Math.sin(3 * rearPhase);
        const frontLevel = .055 + .135 * traction + .05 * regenDemand;
        const rearLevel = .055 + .20 * traction + .025 * regenDemand;
        mixed = motion * (frontTone * frontLevel + rearTone * rearLevel);
      }

      frontPhase += TAU * frontFrequencyHz / FS;
      rearPhase += TAU * rearFrequencyHz / FS;
      if (frontPhase >= TAU) frontPhase -= TAU;
      if (rearPhase >= TAU) rearPhase -= TAU;

      if (pre) pre[i] = mixed;
      raw[i] = mixed * safetyScale;
    }
    samplesRead += count;
    return count;
  }

  function snapshot() {
    return {
      framesStarted, samplesRead, stopped, charge: null, eventCount: 0, normalEvents: 0, microEvents: 0,
      macroCount: 0, startedEvents: [], pendingEvents: 0, queuedMicro: 0,
      rearGearBlend, frontFrequencyHz, rearFrequencyHz, regenDemand,
    };
  }

  function stop() {
    stopped = true;
  }

  return {beginFrame, readInto, snapshot, stop};
}
