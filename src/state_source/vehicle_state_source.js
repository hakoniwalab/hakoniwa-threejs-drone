import { Hakoniwa } from "../hakoniwa/hakoniwa-pdu.js";
import { pduToJs_JointState } from "../../thirdparty/hakoniwa-pdu-javascript/src/pdu_msgs/sensor_msgs/pdu_conv_JointState.js";
import { pduToJs_MultiDOFJointState } from "../../thirdparty/hakoniwa-pdu-javascript/src/pdu_msgs/sensor_msgs/pdu_conv_MultiDOFJointState.js";
import { validateCompactPdudef, loadPdutypeTable, collectChannelsByPdutype } from "./compact_pdudef_loader.js";
import { PoseInterpolator, StampClock } from "./pose_interpolator.js";

function frameTimeMsec() {
  const frame = typeof document !== "undefined" ? document.timeline?.currentTime : null;
  return Number.isFinite(frame) ? frame : performance.now();
}

export class VehicleStateSource {
  constructor(config = {}) {
    this.config = config;
    this.poseChannels = [];
    this.jointChannels = [];
    this.states = new Map();
    this.declared = false;
    this.lastInvalidPacketWarningMsec = 0;
    // Optional (stateInput.vehicles.interpolation.enabled): draw poses a short
    // delay behind the newest one, interpolated, instead of jumping to each
    // pose as it arrives. Off by default.
    const interpolation = config.interpolation ?? {};
    this.interpolation = interpolation.enabled === true ? interpolation : null;
    this.interpolators = new Map();
    this.stampClock = new StampClock();   // shared by all vehicles (stamped poses)
  }

  async initialize({ pduDefPath } = {}) {
    const roleMap = this.config.roleMap ?? {};
    if (!roleMap.vehicle_states || !roleMap.joint_states) {
      throw new Error("[VehicleStateSource] vehicle_states and joint_states roles are required.");
    }
    const response = await fetch(pduDefPath);
    if (!response.ok) throw new Error(`[VehicleStateSource] failed to load pdudef: ${pduDefPath}`);
    const pdudef = validateCompactPdudef(await response.json(), "VehicleStateSource");
    const table = await loadPdutypeTable(pdudef, pduDefPath, "VehicleStateSource");
    this.poseChannels = collectChannelsByPdutype(pdudef.robots, roleMap.vehicle_states, table);
    this.jointChannels = collectChannelsByPdutype(pdudef.robots, roleMap.joint_states, table);
    if (this.poseChannels.length === 0 || this.jointChannels.length === 0) {
      throw new Error("[VehicleStateSource] required UrbanFleet state channels were not found.");
    }
    await Hakoniwa.withPdu(async (pdu) => {
      for (const channel of [...this.poseChannels, ...this.jointChannels]) {
        await pdu.declare_pdu_for_read(channel.robotName, channel.pduName);
      }
    });
    this.declared = true;
  }

  updatePosePacket(packet) {
    const names = packet?.joint_names ?? [];
    // The publisher's (simulation) time, which the interpolator spaces poses by.
    const stamp = packet?.header?.stamp;
    const stampMsec = stamp ? Number(stamp.sec) * 1000 + Number(stamp.nanosec) / 1e6 : null;
    const transforms = packet?.transforms ?? [];
    for (let index = 0; index < Math.min(names.length, transforms.length); index += 1) {
      const name = names[index];
      if (!name) continue;
      const state = this.states.get(name) ?? { joints: {} };
      state.transform = transforms[index];
      this.states.set(name, state);
      if (this.interpolation) {
        let interpolator = this.interpolators.get(name);
        if (!interpolator) {
          interpolator = new PoseInterpolator({
            clock: this.stampClock,
            delayMsec: this.interpolation.delayMsec,
            periodMsec: this.interpolation.periodMsec,
            snapDistanceM: this.interpolation.snapDistanceM,
          });
          this.interpolators.set(name, interpolator);
        }
        interpolator.push(transforms[index], frameTimeMsec(), stampMsec);
      }
    }
  }

  updateJointPacket(packet) {
    const names = packet?.name ?? [];
    const positions = packet?.position ?? [];
    for (let index = 0; index < Math.min(names.length, positions.length); index += 1) {
      const qualified = names[index];
      const slash = qualified.indexOf("/");
      if (slash <= 0) continue;
      const vehicleName = qualified.slice(0, slash);
      const jointName = qualified.slice(slash + 1);
      const state = this.states.get(vehicleName) ?? { joints: {} };
      state.joints[jointName] = positions[index];
      this.states.set(vehicleName, state);
    }
  }

  async update() {
    Hakoniwa.withPdu((pdu) => {
      for (const channel of this.poseChannels) {
        const raw = pdu.read_pdu_raw_data(channel.robotName, channel.pduName);
        if (raw) this.decodePacket(
          channel,
          () => this.updatePosePacket(pduToJs_MultiDOFJointState(raw)),
        );
      }
      for (const channel of this.jointChannels) {
        const raw = pdu.read_pdu_raw_data(channel.robotName, channel.pduName);
        if (raw) this.decodePacket(
          channel,
          () => this.updateJointPacket(pduToJs_JointState(raw)),
        );
      }
    });
  }

  decodePacket(channel, decode) {
    try {
      decode();
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!message.includes("MetaData not found or corrupted")) throw error;
      const now = Date.now();
      if (now - this.lastInvalidPacketWarningMsec >= 5000) {
        console.warn(
          `[VehicleStateSource] skipped an incomplete state packet on ${channel.robotName}/${channel.pduName}`,
        );
        this.lastInvalidPacketWarningMsec = now;
      }
    }
  }

  getState(vehicleId) {
    const state = this.states.get(vehicleId) ?? null;
    const interpolator = state && this.interpolators.get(vehicleId);
    if (!interpolator) return state;
    // The frame's time (the same for everything drawn in this frame), not the
    // moment of the call: calls land a few ms apart within a frame, which
    // showed as the vehicle speeding up and slowing down from frame to frame.
    const transform = interpolator.sample(frameTimeMsec());
    // The simulation time of that pose (stamped poses), so speeds are simulation distance over simulation time.
    return transform ? { ...state, transform, stampMsec: interpolator.sampleStampMsec } : state;
  }

  async dispose() {
    this.states.clear();
    this.interpolators.clear();
    this.declared = false;
  }
}
