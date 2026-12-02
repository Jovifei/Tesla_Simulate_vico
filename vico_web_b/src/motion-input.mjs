const AXES = ['x', 'y', 'z'];
const MAX_AGE_MS = 300;
const FIRST_SAMPLE_MS = 6000;
const CALIBRATION_MS = 5000;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/** Device motion controls are virtual sound inputs, never measured vehicle speed. */
export class MotionInput {
  constructor({win = window, doc = document, now = () => win.performance.now(), onState = () => {}, onControls = () => {}} = {}) {
    Object.assign(this, {win, doc, now, onState, onControls});
    this.epoch = 0;
    this.stage = 'stopped';
    this.onMotion = this.onMotion.bind(this);
    this.onVisibility = () => { if (this.doc.hidden) this.stop('页面隐藏，已停止'); };
    this.onPageHide = () => this.stop('页面关闭，已停止');
    this.onOrientation = () => this.stop('设备方向变化，请重新校准');
    this.check = this.check.bind(this);
  }

  notify(stage, detail, extra = {}) {
    this.stage = stage;
    this.onState({stage, detail, ...(this.bias ? {bias: {...this.bias}} : {}), ...extra});
  }

  stop(detail = '已停止') {
    ++this.epoch;
    this.win.removeEventListener('devicemotion', this.onMotion);
    this.win.removeEventListener('pagehide', this.onPageHide);
    this.win.removeEventListener('orientationchange', this.onOrientation);
    this.doc.removeEventListener('visibilitychange', this.onVisibility);
    if (this.timer != null) this.win.clearInterval(this.timer);
    this.timer = null;
    this.bias = null;
    this.samples = [];
    this.lastAt = null;
    this.controls = null;
    this.filtered = 0;
    this.preview = null;
    this.onControls({valid: false});
    this.notify('stopped', detail);
  }

  start({axis = 'y', sign = 1} = {}) {
    this.stop();
    if (!AXES.includes(axis) || ![1, -1].includes(sign)) {
      this.notify('stopped', '请选择有效的前向轴和正负方向');
      return Promise.resolve(false);
    }
    if (!this.win.isSecureContext || !this.win.DeviceMotionEvent || this.doc.hidden) {
      this.notify('stopped', '设备运动不可用：需要安全连接和支持的浏览器');
      return Promise.resolve(false);
    }
    const owner = ++this.epoch;
    this.axis = axis;
    this.sign = sign;
    this.samples = [];
    this.win.addEventListener('devicemotion', this.onMotion);
    this.win.addEventListener('pagehide', this.onPageHide);
    this.win.addEventListener('orientationchange', this.onOrientation);
    this.doc.addEventListener('visibilitychange', this.onVisibility);
    this.notify('pending', '正在请求设备运动权限');
    let permission;
    try {
      // Request while still in the initiating click stack, before any await.
      permission = typeof this.win.DeviceMotionEvent.requestPermission === 'function'
        ? this.win.DeviceMotionEvent.requestPermission() : 'granted';
    } catch (_) {
      if (this.epoch === owner) this.stop('设备运动权限请求失败');
      return Promise.resolve(false);
    }
    return Promise.resolve(permission).then(result => {
      if (this.epoch !== owner) return false;
      if (this.doc.hidden || result !== 'granted') {
        this.stop(this.doc.hidden ? '页面隐藏，已停止' : '设备运动权限未获得');
        return false;
      }
      this.startedAt = this.now();
      this.lastAt = null;
      this.timer = this.win.setInterval(this.check, 50);
      this.notify('calibrating', '请停车固定设备，保持静止 5 秒');
      return true;
    }, () => {
      if (this.epoch === owner) this.stop('设备运动权限请求失败');
      return false;
    });
  }

  check() {
    if (!['calibrating', 'awaiting-direction', 'ready'].includes(this.stage)) return;
    const t = this.now();
    if (!Number.isFinite(t) || t < this.startedAt || (this.lastAt !== null && (t < this.lastAt || t - this.lastAt > MAX_AGE_MS))) {
      this.stop('设备运动数据已过期，请重新校准');
      return;
    }
    if (this.lastAt === null && t - this.startedAt > FIRST_SAMPLE_MS) {
      this.stop('未收到线性加速度，设备可能不支持');
      return;
    }
    if (this.stage === 'ready') this.onControls(this.getControls());
  }

  onMotion(event) {
    if (!['calibrating', 'awaiting-direction', 'ready'].includes(this.stage)) return;
    if (this.doc.hidden) { this.stop('页面隐藏，已停止'); return; }
    const a = event?.acceleration, t = this.now();
    if (!a || !AXES.every(axis => Number.isFinite(a[axis]) && Math.abs(a[axis]) <= 20) || !Number.isFinite(t) ||
        (this.lastAt !== null && (t < this.lastAt || t - this.lastAt > MAX_AGE_MS))) {
      this.stop('线性加速度无效或过期，请重新校准');
      return;
    }
    const previousAt = this.lastAt;
    this.lastAt = t;
    if (this.stage === 'calibrating') {
      const lastSample = this.samples[this.samples.length - 1];
      if (!lastSample || t - lastSample.t >= 20) this.samples.push({t, x: a.x, y: a.y, z: a.z});
      if (this.samples.length >= 25 && t - this.samples[0].t >= 4500 && t - this.startedAt >= CALIBRATION_MS) {
        const mean = {}, deviation = {};
        for (const axis of AXES) {
          mean[axis] = this.samples.reduce((sum, s) => sum + s[axis], 0) / this.samples.length;
          deviation[axis] = Math.sqrt(this.samples.reduce((sum, s) => sum + (s[axis] - mean[axis]) ** 2, 0) / this.samples.length);
        }
        this.samples = [];
        if (AXES.some(axis => deviation[axis] > .15)) { this.stop('静止校准不稳定，请固定设备后重试'); return; }
        this.bias = mean;
        this.preview = this.sign * (a[this.axis] - this.bias[this.axis]);
        this.notify('awaiting-direction', '请确认前向轴和正负方向后开始');
      }
      return;
    }
    if (this.stage === 'awaiting-direction') {
      this.preview = this.sign * (a[this.axis] - this.bias[this.axis]);
      return;
    }
    if (this.stage !== 'ready') return;
    const dt = previousAt === null ? 0 : clamp((t - previousAt) / 1000, 0, .3);
    const longitudinal = this.sign * (a[this.axis] - this.bias[this.axis]);
    this.filtered += (1 - Math.exp(-dt / .15)) * (longitudinal - this.filtered);
    const demand = clamp((this.filtered - .12) / (2.5 - .12), 0, 1);
    const desired = 800 + 4400 * demand;
    const rpm = this.controls.rpm + clamp(desired - this.controls.rpm, -1600 * dt, 1000 * dt);
    this.controls = {rpm, load: .65 * demand, throttle: .60 * demand, valid: true, acceleration: this.filtered};
    this.onControls({...this.controls});
  }

  confirmDirection() {
    if (this.stage !== 'awaiting-direction' || this.lastAt === null || this.now() - this.lastAt > MAX_AGE_MS || this.now() < this.lastAt) {
      if (this.stage === 'awaiting-direction') this.stop('设备运动数据已过期，请重新校准');
      return false;
    }
    this.filtered = 0;
    this.controls = {rpm: 800, load: 0, throttle: 0, valid: true, acceleration: 0};
    this.notify('ready', '已校准，声浪使用虚拟工况');
    this.onControls({...this.controls});
    return true;
  }

  getControls() {
    if (this.lastAt === null || this.now() < this.lastAt || this.now() - this.lastAt > MAX_AGE_MS) return {valid: false};
    if (this.stage === 'awaiting-direction' && Number.isFinite(this.preview)) return {valid: false, acceleration: this.preview};
    if (this.stage !== 'ready' || !this.controls) return {valid: false};
    return {...this.controls};
  }
}
