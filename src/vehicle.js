import * as THREE from "three";
import { HakoniwaFrame } from "./frame.js";
import { jointBindingSpec } from "./joint_motion.js";
import { attachedCameraConfigs } from "./vehicle_camera.js";
import { renderCamera } from "./viewer_plugins.js";

const gltfCache = new Map();

function finiteVector(values, length, label) {
  if (!Array.isArray(values) || values.length !== length
    || values.some((value) => !Number.isFinite(value))) {
    throw new Error(`[Vehicle] ${label} must contain ${length} finite numbers.`);
  }
  return values;
}

function fluVectorToThree(values) {
  const [x, y, z] = finiteVector(values, 3, "FLU vector");
  return new THREE.Vector3(-y, z, -x);
}

function fluRpyToThreeQuaternion(rpyRad) {
  finiteVector(rpyRad, 3, "RPY");
  return HakoniwaFrame.rosRpyToThreeQuaternion(
    rpyRad.map((value) => value * 180 / Math.PI),
  );
}

function fluQuaternionToThree(quaternion) {
  const { x, y, z, w } = quaternion ?? {};
  if (![x, y, z, w].every(Number.isFinite)) {
    throw new Error("[Vehicle] world quaternion is invalid.");
  }
  return new THREE.Quaternion(-y, z, -x, w).normalize();
}

function fluAssetBasis() {
  const matrix = new THREE.Matrix4();
  matrix.set(
    0, -1, 0, 0,
    0, 0, 1, 0,
    -1, 0, 0, 0,
    0, 0, 0, 1,
  );
  return matrix;
}

async function loadGltfScene(loader, url) {
  if (!gltfCache.has(url)) {
    gltfCache.set(url, loader.loadAsync(url).then((gltf) => gltf.scene));
  }
  return withSpotTargets((await gltfCache.get(url)).clone(true));
}

// SpotLight.clone() gives the light a copy of its target that is not in the
// scene graph (while the cloned child target stays unused), so a cloned GLB's
// spot lights would aim at the world origin. Re-aim each one along its own -Z
// (glTF's light axis), with a target that moves with it.
function withSpotTargets(root) {
  const spots = [];
  root.traverse((object) => {
    if (object.isSpotLight) spots.push(object);
  });
  for (const light of spots) {
    for (const child of [...light.children]) {
      if (!child.isLight && child.children.length === 0 && child.type === "Object3D") light.remove(child);
    }
    light.target = new THREE.Object3D();
    light.target.position.set(0, 0, -1);
    light.add(light.target);
  }
  return root;
}

// Brake lamps: the meshes of a view model's parts named like these light up
// while the vehicle slows (the deceleration is read from its poses, so it works
// for any vehicle, physics or not) and while it stands.
const BRAKE_LAMP_NAME = /(^|[/_])(tail_light|stop_lamp|high_stop_lamp|brake_lamp)/;
const BRAKE_ON_MPS2 = 1.0;        // deceleration that lights the lamps
const BRAKE_OFF_MPS2 = 0.4;       // and that puts them out (hysteresis)
const BRAKE_WINDOW_SEC = 0.2;     // poses arrive in bursts: measure over this window
const BRAKE_STANDSTILL_MPS = 0.3;
const BRAKE_EMISSIVE_GAIN = 5.0;

export class Vehicle {
  constructor(scene, loader, config) {
    this.scene = scene;
    this.loader = loader;
    this.config = config;
    this.vehicleId = config.name;
    this.root = new THREE.Object3D();
    this.root.name = config.name;
    this.parts = new Map();
    this.joints = new Map();
    this.latestPose = null;
    this.viewCameras = [];
    this.brakeLamps = [];
    this.motion = null;   // {time, position, speed} for the brake lamps
  }

  static async create(scene, loader, config) {
    const vehicle = new Vehicle(scene, loader, config);
    await vehicle.initialize();
    return vehicle;
  }

  async initialize() {
    const viewModelUrl = this.config.viewModelPath;
    const response = await fetch(viewModelUrl);
    if (!response.ok) {
      throw new Error(`[Vehicle] failed to load view model: ${viewModelUrl}`);
    }
    const model = await response.json();
    if (model.format !== "hako_viewer_model" || model.coordinate_system !== "mujoco") {
      throw new Error("[Vehicle] expected a MuJoCo hako_viewer_model.");
    }
    const assets = new Map(
      (model.assets ?? []).map((asset) => [
        asset.id,
        new URL(asset.path, viewModelUrl).toString(),
      ]),
    );
    const parts = [model.base, ...(model.fixed_parts ?? []), ...(model.movable_parts ?? [])];
    const pending = [...parts];
    while (pending.length > 0) {
      let progress = false;
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const part = pending[index];
        const isBase = part.name === model.base?.name;
        const parent = isBase ? this.root : this.parts.get(part.parent);
        if (!parent) continue;
        const node = new THREE.Object3D();
        node.name = `${this.vehicleId}/${part.name}`;
        const mount = part.mount ?? { xyz: [0, 0, 0], rpy: [0, 0, 0] };
        node.position.copy(fluVectorToThree(mount.xyz));
        node.quaternion.copy(fluRpyToThreeQuaternion(mount.rpy));
        node.userData.mountQuaternion = node.quaternion.clone();
        parent.add(node);
        this.parts.set(part.name, node);
        if (part.joint) {
          const { sourceJoint, multiplier } = jointBindingSpec(part);
          const bindings = this.joints.get(sourceJoint) ?? [];
          bindings.push({
            node,
            axis: fluVectorToThree(part.motion?.axis ?? [0, 0, 1]).normalize(),
            motionType: part.motion?.type,
            mountQuaternion: node.quaternion.clone(),
            multiplier,
          });
          this.joints.set(sourceJoint, bindings);
        }
        if (part.asset) {
          const assetUrl = assets.get(part.asset);
          if (!assetUrl) throw new Error(`[Vehicle] unknown asset: ${part.asset}`);
          const visual = await loadGltfScene(this.loader, assetUrl);
          visual.name = `${node.name}/visual`;
          visual.applyMatrix4(fluAssetBasis());
          node.add(visual);
        }
        pending.splice(index, 1);
        progress = true;
      }
      if (!progress) {
        throw new Error(`[Vehicle] unresolved part hierarchy: ${pending.map((p) => p.name).join(", ")}`);
      }
    }
    for (const { name, config: cameraConfig, primary } of attachedCameraConfigs(this.config)) {
      const camera = new THREE.PerspectiveCamera(
        cameraConfig.fov ?? 70,
        1.0,
        cameraConfig.near ?? 0.1,
        cameraConfig.far ?? 1000,
      );
      camera.name = `${this.vehicleId}/${name}-camera`;
      camera.position.copy(fluVectorToThree(cameraConfig.position ?? [1.2, 0, 1.2]));
      camera.quaternion.copy(fluRpyToThreeQuaternion(cameraConfig.rpy ?? [0, 0, 0]));
      this.root.add(camera);
      this.viewCameras.push({
        name: `${this.vehicleId}/${name}`,
        camera,
        primary,
        viewport: cameraConfig.window ?? {
          x: 0.70, y: 0.70, width: 0.28, height: 0.28,
        },
        backgroundColor: new THREE.Color(cameraConfig.backgroundColor ?? 0x000000),
        borderColor: new THREE.Color(cameraConfig.borderColor ?? 0xffffff),
        borderWidthPx: cameraConfig.borderWidthPx ?? 3,
      });
    }
    this.collectBrakeLamps();
    this.scene.add(this.root);
  }

  collectBrakeLamps() {
    this.root.traverse((object) => {
      if (!object.isMesh) return;
      let named = object;
      while (named && !BRAKE_LAMP_NAME.test(named.name ?? "")) named = named.parent;
      if (!named || named === this.root) return;
      // The cached GLB's materials are shared between vehicles: own a copy.
      object.material = object.material.clone();
      this.brakeLamps.push({
        material: object.material,
        emissive: object.material.emissive?.clone(),
        intensity: object.material.emissiveIntensity ?? 1.0,
      });
    });
  }

  updateBrakeLamps(position, stampMsec = null) {
    // The motion (speed, deceleration) is kept for every vehicle (the viewer
    // shows speeds); only vehicles with brake lamps light them. With stamped
    // poses the time is the simulation's: the browser's clock ran at the
    // simulation's real-time factor and its arrival bursts, and the speed
    // read 68-80 km/h for a car holding 80.
    const simulated = Number.isFinite(stampMsec);
    const now = simulated ? stampMsec / 1000 : performance.now() / 1000;
    if (this.motion && (this.motion.simulated !== simulated || now < this.motion.time)) this.motion = null;
    if (!this.motion) {
      this.motion = { time: now, position: position.clone(), speed: null, deceleration: 0, braking: false, simulated };
      return;
    }
    const dt = now - this.motion.time;
    if (dt < BRAKE_WINDOW_SEC) return;
    const speed = position.distanceTo(this.motion.position) / dt;
    if (this.motion.speed !== null) {
      this.motion.deceleration = 0.5 * this.motion.deceleration + 0.5 * (this.motion.speed - speed) / dt;
    }
    this.motion.speed = speed;
    this.motion.time = now;
    this.motion.position.copy(position);
    const threshold = this.motion.braking ? BRAKE_OFF_MPS2 : BRAKE_ON_MPS2;
    const braking = this.motion.deceleration > threshold || speed < BRAKE_STANDSTILL_MPS;
    if (this.brakeLamps.length === 0) return;
    if (braking === this.motion.braking && this.motion.speed !== null && this.brakeLampsSet) return;
    this.motion.braking = braking;
    this.brakeLampsSet = true;
    for (const lamp of this.brakeLamps) {
      lamp.material.emissiveIntensity = braking ? lamp.intensity * BRAKE_EMISSIVE_GAIN : lamp.intensity;
      if (braking && lamp.emissive && lamp.emissive.getHex() === 0) lamp.material.emissive.setRGB(1.0, 0.05, 0.03);
      if (!braking && lamp.emissive) lamp.material.emissive.copy(lamp.emissive);
    }
  }

  applyState({ transform, joints = {}, stampMsec = null } = {}) {
    if (transform) {
      const translation = transform.translation;
      this.root.position.copy(fluVectorToThree([
        translation.x, translation.y, translation.z,
      ]));
      this.root.quaternion.copy(fluQuaternionToThree(transform.rotation));
      this.latestPose = transform;
      this.updateBrakeLamps(this.root.position, stampMsec);
    }
    for (const [jointName, value] of Object.entries(joints)) {
      const bindings = this.joints.get(jointName);
      if (!bindings || !Number.isFinite(value)) continue;
      for (const binding of bindings) {
        if (!["continuous", "revolute"].includes(binding.motionType)) continue;
        const motion = new THREE.Quaternion().setFromAxisAngle(
          binding.axis,
          value * binding.multiplier,
        );
        binding.node.quaternion.copy(binding.mountQuaternion).multiply(motion);
      }
    }
  }

  getWorldPosition(target = new THREE.Vector3()) {
    return this.root.getWorldPosition(target);
  }

  renderAttachedCameras(
    renderer, scene, fullWidth, fullHeight, { includePrimary = true } = {},
  ) {
    for (const {
      name, viewport, camera, backgroundColor, borderColor, borderWidthPx, primary,
    } of this.viewCameras) {
      if (!includePrimary && primary) continue;
      const vpW = Math.max(1, Math.floor(fullWidth * viewport.width));
      const vpH = Math.max(1, Math.floor(fullHeight * viewport.height));
      const vpX = Math.floor(fullWidth * viewport.x);
      const vpY = Math.floor(fullHeight * viewport.y);
      camera.aspect = vpW / vpH;
      camera.updateProjectionMatrix();
      renderer.setScissorTest(true);
      renderer.setViewport(vpX, vpY, vpW, vpH);
      renderer.setScissor(vpX, vpY, vpW, vpH);
      const previousColor = renderer.getClearColor(new THREE.Color());
      const previousAlpha = renderer.getClearAlpha();
      renderer.setClearColor(borderColor, 1.0);
      renderer.clear(true, false, false);
      const border = Math.max(0, Math.floor(borderWidthPx));
      renderer.setViewport(
        vpX + border, vpY + border,
        Math.max(1, vpW - border * 2), Math.max(1, vpH - border * 2),
      );
      renderer.setScissor(
        vpX + border, vpY + border,
        Math.max(1, vpW - border * 2), Math.max(1, vpH - border * 2),
      );
      renderer.setClearColor(backgroundColor, 1.0);
      renderer.clearDepth();
      renderCamera(renderer, scene, camera, name, {
        x: vpX + border, y: vpY + border,
        width: Math.max(1, vpW - border * 2), height: Math.max(1, vpH - border * 2),
      });
      renderer.setClearColor(previousColor, previousAlpha);
      renderer.setScissorTest(false);
    }
  }

  renderExtraAttachedCameras(renderer, scene, fullWidth, fullHeight) {
    this.renderAttachedCameras(
      renderer, scene, fullWidth, fullHeight, { includePrimary: false },
    );
  }

  getPrimaryAttachedCamera() {
    return this.viewCameras[0]?.camera ?? null;
  }

  // "<vehicle>/<camera>" of the primary camera (viewer plugins draw cameras by this name).
  getPrimaryAttachedCameraName() {
    return this.viewCameras[0]?.name ?? null;
  }

  // The names of all this vehicle's cameras, "<vehicle>/front" first.
  getAttachedCameraNames() {
    return this.viewCameras.map((view) => view.name);
  }
}
