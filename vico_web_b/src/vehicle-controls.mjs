export const LEGACY_CONTROL_RANGE = Object.freeze([800, 6000]);
export const LEGACY_VEHICLES = Object.freeze([
  'hellcat_storage', 'c63_w204', 'gtr_r35', 'supra_jza80', 'ferrari_458',
  'lexus_lfa', 'aventador_lp700', 'rx7_fd', 'm4_f82_s55_stock',
]);

export const EXPANSION = Object.freeze([
  {key:'gt3_rs_992', name:'Porsche 911 GT3 RS · 992', kind:'F6', line:'GT3 RS', rpmRange:[800, 9000]},
  {key:'charger_rt_1969_426', name:'Dodge Charger R/T · 1969 426 HEMI', kind:'V8', line:'426', rpmRange:[800, 5500]},
  {key:'ram_2500_2019_cummins', name:'Ram 2500 · 2019 6.7 Cummins', kind:'柴油 I6', line:'RAM HD', rpmRange:[700, 3000]},
  {key:'panigale_v2_955', name:'Ducati Panigale V2 · 955', kind:'L2', line:'V2', rpmRange:[1300, 11000]},
  {key:'taycan_turbo_s', name:'Porsche Taycan Turbo S', kind:'双电机', line:'TAYCAN', rpmRange:[800, 5200], electric:true},
].map(car => Object.freeze({...car, rpmRange:Object.freeze(car.rpmRange)})));

export const LIVE_VEHICLES = Object.freeze([...LEGACY_VEHICLES, ...EXPANSION.map(car => car.key)]);

export function commandRange(vehicle) {
  return EXPANSION.find(car => car.key === vehicle)?.rpmRange ?? LEGACY_CONTROL_RANGE;
}

export function matchesCommandRange(vehicle, range) {
  const [low, high] = commandRange(vehicle);
  return Array.isArray(range) && range.length === 2 && range[0] === low && range[1] === high;
}

export function validRange(range) {
  return Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger)
    && range[0] >= 500 && range[1] <= 11000 && range[0] < range[1];
}

export function remapVehicleControls(car, controls) {
  if (!controls.valid || !car?.rpmRange || car.electric) return controls;
  const [low, high] = car.rpmRange;
  const demand = Math.max(0, Math.min(1, (controls.rpm - 800) / 4400));
  return {...controls, rpm:low + demand * (high - low)};
}
