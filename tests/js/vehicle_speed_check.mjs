// node tests/js/vehicle_speed_check.mjs -> prints JSON; run by tests/test_static_contract.py
// A car holding 22.222 m/s (80 km/h), stamped every 20 ms of simulation time.
// The simulation runs at a real-time factor that swings between 0.8 and 1.0,
// and the poses arrive in bursts; the viewer draws at 60 Hz. Speed over 0.2 s
// windows, as Vehicle.updateBrakeLamps measures it: simulation distance over
// simulation time (sampleStampMsec), and, for contrast, over the browser's time.
import { PoseInterpolator, StampClock } from "../../src/state_source/pose_interpolator.js";

const SPEED = 22.222;
const pose = (x) => ({ translation: { x, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } });
const ip = new PoseInterpolator({ clock: new StampClock(), periodMsec: 20 });
const arrivals = [];
let wall = 0;
for (let k = 0; k < 1000; k += 1) {
  const rtf = 0.9 + 0.1 * Math.sin(k / 40);            // 0.8 .. 1.0, changing over seconds
  wall += 20 / rtf;
  const burst = k % 3 === 2 ? 0 : 12;                   // two of three held back, then all at once
  arrivals.push({ at: wall + burst, stampMsec: 1000 + k * 20, x: k * 0.02 * SPEED });
}
arrivals.sort((a, b) => a.at - b.at);
let next = 0;
let simWindow = null;
let wallWindow = null;
const simSpeeds = [];
const wallSpeeds = [];
for (let now = 0; now < wall; now += 1000 / 60) {
  while (next < arrivals.length && arrivals[next].at <= now) {
    ip.push(pose(arrivals[next].x), arrivals[next].at, arrivals[next].stampMsec);
    next += 1;
  }
  const sample = ip.sample(now);
  if (!sample || now < 2000) continue;
  const x = sample.translation.x;
  const stamp = ip.sampleStampMsec;
  if (simWindow === null) simWindow = { t: stamp, x };
  else if (stamp - simWindow.t >= 200) {
    simSpeeds.push((x - simWindow.x) / ((stamp - simWindow.t) / 1000));
    simWindow = { t: stamp, x };
  }
  if (wallWindow === null) wallWindow = { t: now, x };
  else if (now - wallWindow.t >= 200) {
    wallSpeeds.push((x - wallWindow.x) / ((now - wallWindow.t) / 1000));
    wallWindow = { t: now, x };
  }
}
const unstamped = new PoseInterpolator();
unstamped.push(pose(0), 0);
unstamped.sample(10);
console.log(JSON.stringify({
  speed: SPEED,
  simMin: Math.min(...simSpeeds), simMax: Math.max(...simSpeeds), simCount: simSpeeds.length,
  wallMin: Math.min(...wallSpeeds), wallMax: Math.max(...wallSpeeds),
  unstampedSampleStamp: unstamped.sampleStampMsec,
}));
