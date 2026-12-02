import {AudioSession} from './session.mjs';
import {CONFIG_SHA256} from './identity.mjs';
import {VEHICLE_PHOTOS} from './vehicle-photos.mjs';
import {MotionInput} from './motion-input.mjs';
import {EXPANSION, remapVehicleControls} from './vehicle-controls.mjs';
import {applyVehicleLoadLimit, speedControls, gpsSpeed} from './input-model.mjs';

const $ = id => document.getElementById(id);
const cars = [
  {id:'c63_w204_v6', key:'c63_w204', name:'Mercedes-AMG C63 · W204', kind:'V8'},
  {id:'hellcat_v6', key:'hellcat_storage', name:'Dodge Challenger · Hellcat', kind:'V8'},
  {id:'ferrari_458', key:'ferrari_458', name:'Ferrari 458 Italia', kind:'V8'},
  {id:'lfa', key:'lexus_lfa', name:'Lexus LFA', kind:'V10'},
  {id:'gtr_r35', key:'gtr_r35', name:'Nissan GT-R · R35', kind:'V6'},
  {id:'supra_jza80', key:'supra_jza80', name:'Toyota Supra · JZA80', kind:'I6'},
  {id:'aventador_lp700', key:'aventador_lp700', name:'Lamborghini Aventador · LP700-4', kind:'V12'},
  {id:'rx7_fd', key:'rx7_fd', name:'Mazda RX-7 · FD', kind:'双转子', syntheticCandidate:true},
  {id:'m4_f82_s55_stock', key:'m4_f82_s55_stock', name:'BMW M4 · F82 6MT', kind:'I6', qualification:'M4 S55 原厂 6MT 基线的工程合成候选。原生 B 对照和车型听感待验证。'},
  ...EXPANSION.map(car => ({...car, id:car.key, qualification:car.electric
    ? '双电机工程声源；驱动需求和回收响应为模型推算。'
    : '本车型的独立工程合成候选，原厂声音对照和听感待验证。'})),
].map(car => ({...car, redlineRpm:car.rpmRange?.[1] ?? 5200}));
let selected, mode = 'motion', running = false, starting = false, epoch = 0;
let gpsWatch = null, gps = {valid:false}, virtualSpeed = 0, targetSpeed = 0;
let previousTick = performance.now(), lastControls = null, audioStats = null;
const session = new AudioSession({expectedConfigSha256:CONFIG_SHA256, onState: state => {
  $('play-status').textContent = state.stage;
  if (state.detail) $('message').textContent = state.detail;
  if (['error','fault','stopped'].includes(state.stage) && (running || starting)) stop(false);
}, onStats: stats => { audioStats = stats; renderDiagnostics(); }});
const motion = new MotionInput({onState: state => {
  $('motion-status').textContent = state.detail || state.stage;
  $('motion-confirm').hidden = state.stage !== 'awaiting-direction';
  $('motion-start').disabled = ['pending','calibrating'].includes(state.stage);
  if (state.stage === 'stopped' && mode === 'motion' && (running || starting)) stop(false);
  refreshStart();
}});

function renderDiagnostics() {
  $('diagnostics').textContent = JSON.stringify({candidate:'B27', vehicle:selected?.key,
    input:mode, virtualControls:selected?.electric && lastControls?.valid
      ? {valid:true, driveDemand:(lastControls.rpm - 800) / 4400, load:lastControls.load,
        throttle:lastControls.throttle, speedKmh:lastControls.speedKmh}
      : lastControls, audio:audioStats,
    acceptance:{underrun:'UNRESOLVED',cpu:'UNVERIFIED',physicalLatency:'UNVERIFIED',device:'UNVERIFIED'}}, null, 2);
}
function readControls() {
  let controls;
  if (mode === 'motion') controls = motion.getControls();
  else if (mode === 'gps') controls = gps.valid && Date.now() - gps.timestamp <= 2000 ? gps : {valid:false};
  else controls = speedControls(virtualSpeed, Math.max(-4, Math.min(3.5, (targetSpeed - virtualSpeed) / 8)));
  return remapVehicleControls(selected, applyVehicleLoadLimit(selected?.key, controls));
}
function refreshStart() {
  $('start').disabled = !selected || running || starting || !readControls().valid;
}
function instrument(controls, active = running) {
  if (selected?.electric) {
    const speed = mode === 'motion' ? null : controls?.speedKmh;
    $('electric-speed').textContent = active && controls?.valid && Number.isFinite(speed) ? Math.round(speed) + ' km/h' : '—';
    $('electric-demand').textContent = active && controls?.valid
      ? Math.round(100 * (controls.rpm - 800) / 4400) + '%' : '—';
    return;
  }
  const valid = Boolean(controls?.valid);
  window.VicoCockpit?.update({inputUsable:valid, rpm:controls?.rpm, load:controls?.load,
    speedKmh:mode === 'motion' ? null : controls?.speedKmh, gear:'—', source:mode}, active);
}
function stop(clearMotion = true) {
  ++epoch; running = false; starting = false;
  session.stop();
  if (gpsWatch !== null) navigator.geolocation.clearWatch(gpsWatch);
  gpsWatch = null; gps = {valid:false};
  if (clearMotion) motion.stop();
  $('play-status').textContent = '已停止';
  $('signal').textContent = '已停声；重新开始需有效输入和主动点击';
  instrument(null, true); refreshStart();
}
function route() {
  stop();
  const id = /^#\/drive\/([a-z0-9_]+)$/.exec(location.hash)?.[1];
  selected = cars.find(car => car.id === id);
  audioStats = null; lastControls = null;
  $('garage').hidden = Boolean(selected); $('drive').hidden = !selected;
  if (id && !selected) $('garage-error').textContent = '未知车型，请从车库选择。';
  else $('garage-error').textContent = '';
  if (!selected) return;
  virtualSpeed = 0; targetSpeed = 0;
  $('vehicle-name').textContent = selected.name;
  $('combustion-instrument').hidden = Boolean(selected.electric);
  $('display-controls').hidden = Boolean(selected.electric);
  $('cluster-controls').hidden = Boolean(selected.electric);
  $('electric-instrument').hidden = !selected.electric;
  if (!selected.electric) window.VicoCockpit?.prepare(selected);
  const qualification = selected.qualification ?? (selected.syntheticCandidate ? 'RX-7 双转子合成候选。原生 B 对照和车型听感待验证。' : '');
  $('source-qualification').textContent = qualification;
  $('source-qualification').hidden = !qualification;
  $('message').textContent = 'B 方案工程候选。运动模式：固定设备、选择前向轴、静止校准后确认方向。';
  refreshStart(); instrument(null, true); renderDiagnostics();
  void session.prepareConfig();
}
function switchMode(next) {
  if (mode === next) return;
  stop(); mode = next; virtualSpeed = 0; targetSpeed = 0;
  for (const value of ['motion','demo','manual','gps']) {
    $('mode-' + value).setAttribute('aria-pressed', String(value === mode));
    const panel = $(value + '-controls'); if (panel) panel.hidden = value !== mode;
  }
  $('pedal').hidden = mode !== 'demo';
  $('mode-tag').textContent = {motion:'MOTION · 加速度驱动虚拟声浪',demo:'DEMO · 虚拟工况',manual:'MANUAL · 虚拟速度',gps:'GPS · 设备速度 / 虚拟工况'}[mode];
  $('message').textContent = mode === 'motion' ? '请停车固定设备并校准。没有有效传感器时保持停声。' : '输入模式已切换，请主动开始；GPS需另行授权。';
  refreshStart(); instrument(null, true);
}
const garageArt = [];
function showVehicleArt({img, fallback, photo, path}, view) {
  const showroom = view === 'showroom';
  img.width = showroom ? 900 : photo.width;
  img.height = showroom ? 600 : photo.height;
  img.hidden = false;
  fallback.hidden = true;
  img.src = './assets/' + (showroom ? 'showroom/' : 'vehicles/') + path;
}

for (const [index, car] of cars.entries()) {
  const photo = VEHICLE_PHOTOS[car.key];
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'vehicle-card';
  card.dataset.key = car.id;

  const frame = document.createElement('span');
  frame.className = 'vehicle-photo';
  const img = document.createElement('img');
  img.alt = '';
  img.loading = index < 3 ? 'eager' : 'lazy';
  img.decoding = 'async';
  const fallback = document.createElement('span');
  fallback.className = 'photo-fallback';
  fallback.textContent = '图片暂不可用';
  const artwork = {img, fallback, photo, path:car.key+'.webp'};
  garageArt.push(artwork);
  img.addEventListener('error', () => {
    if (img.getAttribute('src').startsWith('./assets/showroom/')) {
      showVehicleArt(artwork,'photo');
      return;
    }
    img.hidden = true;
    fallback.hidden = false;
  });
  showVehicleArt(artwork,'showroom');
  frame.append(img, fallback);

  const info = document.createElement('span');
  info.className = 'vehicle-info';
  const name = document.createElement('span');
  name.className = 'title';
  name.textContent = car.name;
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = car.kind + (car.electric
    ? ' · 虚拟驱动需求'
    : ' · 虚拟 ' + (car.rpmRange?.[0] ?? 800) + '–' + car.redlineRpm + ' rpm');
  info.append(name, meta);
  if (photo.caption) {
    const note = document.createElement('span');
    note.className = 'vehicle-photo-note';
    note.textContent = photo.caption;
    info.append(note);
  }
  card.append(frame, info);
  card.addEventListener('click', () => { location.hash = '#/drive/' + car.id; });
  $('vehicles').append(card);

  const credit = document.createElement('li');
  const source = document.createElement('a');
  source.href = photo.sourceUrl;
  source.textContent = car.name;
  const license = document.createElement('a');
  license.href = photo.licenseUrl;
  license.textContent = photo.license;
  credit.append(source, ' · ' + photo.title + ' · ' + photo.author + ' · ', license, ' · ' + photo.changes);
  if (photo.depiction) credit.append('。' + photo.depiction);
  $('photo-credit-list').append(credit);
}
const artworkButtons = document.querySelectorAll('[data-artwork]');
for (const button of artworkButtons) button.addEventListener('click', () => {
  if (button.getAttribute('aria-pressed') === 'true') return;
  for (const item of artworkButtons) item.setAttribute('aria-pressed', String(item === button));
  for (const artwork of garageArt) showVehicleArt(artwork,button.dataset.artwork);
});

for (const value of ['motion','demo','manual','gps']) $('mode-' + value).addEventListener('click', () => switchMode(value));
$('motion-start').addEventListener('click', () => {
  stop();
  motion.start({axis:$('motion-axis').value, sign:Number($('motion-sign').value)}).catch(error => {
    $('motion-status').textContent = error.message; refreshStart();
  });
});
$('motion-confirm').addEventListener('click', () => { motion.confirmDirection(); refreshStart(); });
$('motion-stop').addEventListener('click', () => stop());
for (const id of ['motion-axis','motion-sign']) $(id).addEventListener('change', () => {
  stop(); $('motion-status').textContent = '安装方向已改变，需重新校准。';
});
$('start').addEventListener('click', async () => {
  const controls = readControls();
  if (!selected || !controls.valid || starting || running) return;
  const owner = ++epoch; starting = true; refreshStart();
  audioStats = null; renderDiagnostics();
  try {
    await session.start(selected.key, controls);
    if (owner !== epoch) return;
    // Authorization/load can take longer than the sensor freshness window.
    if (!readControls().valid || document.hidden) { stop(); return; }
    running = true; starting = false;
    $('signal').textContent = selected.electric
      ? 'B 双电机声源实时计算 · 数值为虚拟驱动需求' : 'B 声源实时计算 · 数值为虚拟发动机工况';
    $('play-status').textContent = '运行中'; refreshStart();
    $('sample-rate').textContent = '48,000 Hz';
  } catch (error) {
    if (owner !== epoch) return;
    stop(); $('message').textContent = '启动失败：' + error.message;
  }
});
$('stop').addEventListener('click', () => stop());
$('back-garage').addEventListener('click', () => { stop(); location.hash = '#/garage'; });
$('settings-toggle').addEventListener('click', () => {
  $('settings').hidden = !$('settings').hidden;
  $('settings-toggle').setAttribute('aria-expanded', String(!$('settings').hidden));
});
$('volume').addEventListener('input', () => {
  session.setVolume(Number($('volume').value) / 100); $('volume-value').textContent = $('volume').value + '%';
});
$('target').addEventListener('input', () => {
  targetSpeed = Number($('target').value); $('target-value').textContent = targetSpeed + ' km/h';
});
for (const button of document.querySelectorAll('[data-scenario]')) button.addEventListener('click', () => {
  if (mode === 'demo') targetSpeed = {launch:60,cruise:80,overspeed:144,decel:0}[button.dataset.scenario];
});
let held = false;
const release = () => { if (held) targetSpeed = 0; held = false; $('pedal').setAttribute('aria-pressed','false'); };
$('pedal').addEventListener('pointerdown', event => {
  if (mode !== 'demo' || event.isPrimary === false) return;
  held = true; targetSpeed = 144; $('pedal').setPointerCapture(event.pointerId); $('pedal').setAttribute('aria-pressed','true');
});
for (const type of ['pointerup','pointercancel','lostpointercapture','blur']) $('pedal').addEventListener(type, release);
$('pedal').addEventListener('keydown', event => { if (['Space','Enter'].includes(event.code) && mode === 'demo') { event.preventDefault(); held = true; targetSpeed = 144; } });
$('pedal').addEventListener('keyup', release);
$('gps').addEventListener('click', () => {
  if (mode !== 'gps' || !isSecureContext || !navigator.geolocation) { $('gps-status').textContent = '需要HTTPS与浏览器定位支持'; return; }
  stop(); const owner = epoch;
  $('gps-status').textContent = '等待定位；仅使用设备报告的速度，不保存或上传坐标';
  gpsWatch = navigator.geolocation.watchPosition(position => {
    if (owner !== epoch || mode !== 'gps') return;
    gps = gpsSpeed(position);
    $('gps-status').textContent = gps.valid ? '设备速度有效，声源工况由模型推算' : '速度缺失或陈旧，保持停声';
    if (!gps.valid && running) stop(); refreshStart();
  }, error => { if (owner === epoch) { stop(); $('gps-status').textContent = '定位不可用（' + error.code + '）'; } },
  {enableHighAccuracy:true, maximumAge:0, timeout:5000});
});
if (document.documentElement.requestFullscreen) {
  $('fullscreen').hidden = false;
  $('fullscreen').addEventListener('click', async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); }
    catch { $('message').textContent = '浏览器未允许全屏。'; }
  });
}
$('export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([$('diagnostics').textContent], {type:'application/json'}));
  const link = document.createElement('a'); link.href = url; link.download = 'vico-b-diagnostic.json'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
window.addEventListener('hashchange', route);
window.addEventListener('pagehide', () => stop());
document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape') stop(); });
setInterval(() => {
  const now = performance.now(), dt = Math.min(.1, Math.max(0,(now - previousTick) / 1000)); previousTick = now;
  if (!selected) return;
  if (mode === 'demo' || mode === 'manual') virtualSpeed += Math.max(-12 * dt, Math.min(9 * dt, targetSpeed - virtualSpeed));
  const controls = readControls(); lastControls = controls;
  if (mode === 'motion') $('motion-value').textContent = Number.isFinite(controls.acceleration) ? controls.acceleration.toFixed(2) + ' m/s²' : '—';
  if (running || starting) {
    if (!controls.valid) { stop(); $('message').textContent = '输入已失效或过期，已停止声音；请重新校准或授权。'; return; }
    session.setControls(controls);
  }
  instrument(controls, running || starting); refreshStart();
}, 20);
$('vehicles').replaceChildren(...$('vehicles').querySelectorAll('.vehicle-card'));
$('vehicle-count').textContent = String(cars.length).padStart(2, '0');
$('build-id').textContent = 'B27 · 本机圆盘展台';
route();
