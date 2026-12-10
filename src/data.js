// Shared game data. The server is the single source of truth: the client receives all of
// this in the "welcome" message, so routes can be tuned here without touching index.html.
// World: roads run along x = 60*k and z = 60*k (k = -4..4), junction centres at multiples of 60.
// Cars drive on a 14 m wide road, the playable area is +-252 m.

export const LIMITS = { PUBLIC_MAX: 20, PRIVATE_MAX: 8, RACE_MAX: 8, GHOST_MS: 30000, ZOMBIE_MS: 15000 };
export const CP_RADIUS = 13;       // checkpoint trigger radius (m)
export const MAP_HALF = 262;       // reported positions outside this are rejected
// Top speed (km/h) of each car in the game's garage, same order as CARS in index.html.
// Boost adds +28%, the server allows another 20% margin on top of that.
export const CAR_TOP = [150, 175, 195, 170, 165, 230, 210, 200, 250, 310];
export const maxSpeed = (car) => (CAR_TOP[car] ?? 150) / 3.6 * 1.28 * 1.2 + 2; // m/s

const P = Math.PI;
const leg = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);

function route(o) {
  const cps = o.cps;
  const pts = [[o.start.x, o.start.z], ...cps];
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += leg(pts[i - 1], pts[i]);
  // lap length for circuits: finish gate -> first checkpoint -> ... -> finish gate
  let lap = len;
  if (o.type === 'race' && o.circuit) {
    lap = leg(cps[cps.length - 1], cps[0]);
    for (let i = 1; i < cps.length; i++) lap += leg(cps[i - 1], cps[i]);
  }
  return Object.assign({ laps: 1, maxLaps: 1, circuit: false }, o, { lenM: Math.round(len), lapM: Math.round(lap) });
}

export const ROUTES = [
  // ---- timed checkpoint challenges (solo, compete for the fastest time) ----
  route({ id: 'c1', type: 'challenge', name: 'Downtown Dash', diff: 1, limit: 90,
    start: { x: 0, z: -30, y: 0 },
    cps: [[0, 0], [0, 60], [60, 60], [60, 0], [60, -60], [0, -60]] }),
  route({ id: 'c2', type: 'challenge', name: 'Harbour Run', diff: 2, limit: 190,
    start: { x: -180, z: -30, y: 0 },
    cps: [[-180, 0], [-120, 0], [-120, 120], [0, 120], [0, 60], [120, 60], [120, -60], [180, -60], [180, 60], [180, 180]] }),
  route({ id: 'c3', type: 'challenge', name: 'Grand Tour', diff: 3, limit: 330,
    start: { x: -60, z: -30, y: 0 },
    cps: [[-60, 0], [-60, -120], [-180, -120], [-180, 120], [-60, 120], [-60, 180], [120, 180], [120, -120],
          [180, -120], [180, -180], [-120, -180], [-120, -60], [0, -60], [0, 60], [60, 60], [60, 0]] }),
  // ---- races (the last checkpoint is the finish gate; for circuits it sits on the start line) ----
  route({ id: 'r1', type: 'race', name: 'Inner Loop', diff: 1, circuit: true, laps: 3, maxLaps: 5,
    start: { x: 0, z: -14, y: 0 },
    cps: [[0, 0], [0, 60], [60, 60], [60, -60], [0, -60], [0, -14]] }),
  route({ id: 'r2', type: 'race', name: 'Outer Ring', diff: 2, circuit: true, laps: 2, maxLaps: 4,
    start: { x: -24, z: -180, y: P / 2 },
    cps: [[180, -180], [180, 180], [-180, 180], [-180, -180], [-24, -180]] }),
  route({ id: 'r3', type: 'race', name: 'Cross-town Sprint', diff: 2, circuit: false,
    start: { x: -204, z: 60, y: P / 2 },
    cps: [[-120, 60], [0, 60], [120, 60], [120, -60], [180, -60], [180, -180]] }),
  route({ id: 'r4', type: 'race', name: 'Figure Eight', diff: 3, circuit: true, laps: 2, maxLaps: 4,
    start: { x: 0, z: -14, y: 0 },
    cps: [[0, 0], [60, 0], [60, 60], [0, 60], [0, 0], [-60, 0], [-60, -60], [0, -60], [0, -14]] }),
];
export const ROUTE_BY_ID = Object.fromEntries(ROUTES.map(r => [r.id, r]));

// Delivery depots (job boards). Drive in slowly to see the available jobs.
export const DEPOTS = [
  { id: 'd1', n: 'Central Depot', x: 0, z: 30 },
  { id: 'd2', n: 'North Docks', x: 120, z: 210 },
  { id: 'd3', n: 'West Market', x: -210, z: 60 },
  { id: 'd4', n: 'East Freight', x: 210, z: -60 },
  { id: 'd5', n: 'South Yard', x: -120, z: -150 },
  { id: 'd6', n: 'Uptown Hub', x: 60, z: 150 },
];

// Pickup / drop-off candidates: mid-block points on the road grid.
export const ROAD_POINTS = (() => {
  const out = [];
  const mids = [-210, -150, -90, -30, 30, 90, 150, 210];
  for (let k = -3; k <= 3; k++) for (const m of mids) { out.push([k * 60, m]); out.push([m, k * 60]); }
  return out;
})();

export const JOB_DIFF = [
  { id: 0, name: 'Easy',   min: 120, max: 260, speed: 8,  mult: 1.0, bonus: 75 },
  { id: 1, name: 'Medium', min: 260, max: 480, speed: 10, mult: 1.4, bonus: 105 },
  { id: 2, name: 'Hard',   min: 480, max: 800, speed: 13, mult: 2.0, bonus: 150 },
];

export const SPAWNS = (() => {
  const out = [];
  for (let s = 0; s < 24; s++) {
    const row = Math.floor(s / 6), col = s % 6, a = Math.floor(col / 2) - 1, lane = col % 2 ? 3 : -3;
    out.push({ x: 60 * a + lane, z: -48 + 8 * row, y: 0 });
  }
  return out;
})();

// Starting grid: two columns, 7 m rows, behind the start line (against the driving direction).
export function gridSlot(r, slot) {
  const y = r.start.y, fx = Math.sin(y), fz = Math.cos(y), rx = Math.cos(y), rz = -Math.sin(y);
  const row = Math.floor(slot / 2), side = slot % 2 ? 2.5 : -2.5, back = 7 * (row + 1);
  return { x: +(r.start.x - fx * back + rx * side).toFixed(2), z: +(r.start.z - fz * back + rz * side).toFixed(2), y };
}

// What the client needs to know (kept small).
export function clientData() {
  return {
    cpR: CP_RADIUS,
    routes: ROUTES.map(r => ({ id: r.id, type: r.type, name: r.name, diff: r.diff, circuit: r.circuit, laps: r.laps,
      maxLaps: r.maxLaps, limit: r.limit || 0, lenM: r.lenM, lapM: r.lapM, start: r.start, cps: r.cps })),
    depots: DEPOTS,
    jd: JOB_DIFF.map(d => ({ id: d.id, name: d.name })),
  };
}
