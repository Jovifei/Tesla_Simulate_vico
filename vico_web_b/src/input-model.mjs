// Virtual controls only. DeviceMotion is handled separately; never infer measured speed.
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const HELLCAT_WEB_LOAD_LIMIT = .55;

export function applyVehicleLoadLimit(vehicle, controls) {
  if (vehicle !== 'hellcat_storage' || !controls.valid ||
      !Number.isFinite(controls.load) || controls.load <= HELLCAT_WEB_LOAD_LIMIT) return controls;
  // The storage source can exceed its raw peak guard under sustained web demand.
  return {...controls, requestedLoad: controls.load, load: HELLCAT_WEB_LOAD_LIMIT};
}

export function speedControls(speedKmh, acceleration = 0) {
  if (!Number.isFinite(speedKmh) || speedKmh < 0 || speedKmh > 200 ||
      !Number.isFinite(acceleration)) return {valid: false};
  const demand = clamp(.12 + acceleration / 4, 0, 1);
  return {valid: true, rpm: 800 + 4400 * clamp(speedKmh / 144, 0, 1),
    load: .65 * clamp(.12 + speedKmh / 240 + Math.max(0, acceleration) / 5, 0, 1),
    throttle: .60 * demand, speedKmh, gear: '—'};
}

export function gpsSpeed(position, now = Date.now()) {
  const speed = position?.coords?.speed, stamp = position?.timestamp;
  if (!Number.isFinite(speed) || speed < 0 || speed > 200 / 3.6 ||
      !Number.isFinite(stamp) || now - stamp > 2000 || stamp > now + 250)
    return {valid: false};
  return {...speedControls(speed * 3.6), timestamp: stamp};
}
