// Pedestrian Dead Reckoning (PDR) module for indoor smartphone movement tracking.
// Pure signal-processing / map-constraint classes are exported separately from the
// browser sensor + UI controller so navigation logic in route.js stays untouched.

import { floorOf, loadFloorGrid, snap } from "./route.js";

export const DEFAULT_STEP_LENGTH_M = 0.72;
export const MIN_STEP_LENGTH_M = 0.40;
export const MAX_STEP_LENGTH_M = 1.25;
const STEP_LEN_STORAGE_KEY = "wayin.pdr.stepLength";

/** Normalize any angle in degrees into [0, 360). */
export function normDeg(deg) {
  const d = deg % 360;
  return d < 0 ? d + 360 : d;
}

/** Shortest signed angular difference (target - current) in (-180, 180]. */
export function angleDiffDeg(target, current) {
  let d = ((target - current) % 360 + 540) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

/**
 * StepDetector: detects human footsteps from 3-axis accelerometer magnitude.
 *
 * Pipeline:
 * 1. Euclidean acceleration magnitude ||a|| = sqrt(ax^2 + ay^2 + az^2) (sign-invariant across iOS/Android).
 * 2. Time-aware exponential moving average (EMA) gravity/DC baseline estimator (tau = 0.75 s) -> high-pass dynamic accel.
 * 3. Time-aware low-pass EMA smoothing (tau = 0.075 s) to suppress hand tremor & high-frequency vibration.
 * 4. Peak-then-valley hysteresis state machine + minimum peak-to-valley swing + refractory window (340 ms)
 *    to prevent counting multiple steps from a single movement or slow phone tilts.
 */
export class StepDetector {
  constructor(opts = {}) {
    this.peakThreshold = opts.peakThreshold ?? 0.95;        // m/s^2 above gravity baseline
    this.valleyThreshold = opts.valleyThreshold ?? -0.30;   // m/s^2 below gravity baseline
    this.minSwing = opts.minSwing ?? 1.35;                  // minimum (peak - valley) dynamic swing in m/s^2
    this.minStepIntervalMs = opts.minStepIntervalMs ?? 340; // max ~176 steps/min; blocks double-counting
    this.maxPeakToValleyMs = opts.maxPeakToValleyMs ?? 750; // rejects slow tilts / posture shifts
    this.maxRawDynamic = opts.maxRawDynamic ?? 24.0;        // rejects sudden drops / hard impacts
    this.gravityTauSec = opts.gravityTauSec ?? 0.75;
    this.smoothTauSec = opts.smoothTauSec ?? 0.075;
    this.reset();
  }

  reset() {
    this.gravity = null;
    this.filtered = 0;
    this.lastSampleMs = null;
    this.lastStepMs = -Infinity;
    this.inPeak = false;
    this.peakVal = 0;
    this.peakMs = 0;
    this.lastDynamicAbs = 0;
    this.steps = 0;
  }

  /**
   * Process one accelerometer sample.
   * @param {number} ax - m/s^2
   * @param {number} ay - m/s^2
   * @param {number} az - m/s^2
   * @param {number} nowMs - monotonic timestamp in ms
   * @returns {{ step: boolean, filtered: number, magnitude: number }}
   */
  update(ax, ay, az, nowMs) {
    if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) || !Number.isFinite(nowMs)) {
      return { step: false, filtered: this.filtered, magnitude: 0 };
    }
    const mag = Math.hypot(ax, ay, az);
    if (this.gravity === null || this.lastSampleMs === null) {
      this.gravity = mag;
      this.filtered = 0;
      this.lastSampleMs = nowMs;
      return { step: false, filtered: 0, magnitude: mag };
    }

    const dt = Math.min(0.25, Math.max(0.001, (nowMs - this.lastSampleMs) / 1000));
    this.lastSampleMs = nowMs;

    const alphaG = Math.exp(-dt / this.gravityTauSec);
    this.gravity = alphaG * this.gravity + (1 - alphaG) * mag;
    const dyn = mag - this.gravity;
    this.lastDynamicAbs = Math.abs(dyn);

    // Reject violent non-walking shock spikes (e.g. phone tapped hard or dropped)
    if (Math.abs(dyn) > this.maxRawDynamic) {
      this.inPeak = false;
      this.peakVal = 0;
      return { step: false, filtered: this.filtered, magnitude: mag };
    }

    const alphaLp = Math.exp(-dt / this.smoothTauSec);
    this.filtered = alphaLp * this.filtered + (1 - alphaLp) * dyn;
    const s = this.filtered;

    let detected = false;
    if (!this.inPeak) {
      if (s >= this.peakThreshold && (nowMs - this.lastStepMs) >= this.minStepIntervalMs * 0.65) {
        this.inPeak = true;
        this.peakVal = s;
        this.peakMs = nowMs;
      }
    } else {
      if (s > this.peakVal) {
        this.peakVal = s;
        this.peakMs = nowMs;
      } else if (nowMs - this.peakMs > this.maxPeakToValleyMs) {
        // Took too long to reach valley: slow tilt rather than a footstep
        this.inPeak = false;
        this.peakVal = 0;
      } else if (s <= this.valleyThreshold) {
        const swing = this.peakVal - s;
        const sinceLast = nowMs - this.lastStepMs;
        if (swing >= this.minSwing && sinceLast >= this.minStepIntervalMs) {
          this.steps += 1;
          this.lastStepMs = nowMs;
          detected = true;
        }
        this.inPeak = false;
        this.peakVal = 0;
      }
    }

    return { step: detected, filtered: s, magnitude: mag };
  }
}

/**
 * Compute tilt-compensated compass heading (0..360 CW from North) from W3C absolute Euler angles.
 * Uses the device's +Y axis for normal map-reading tilts (|beta| <= 65 deg, immune to wrist roll)
 * and smoothly blends into -Z when held nearly vertical (|beta| >= 85 deg, avoiding gimbal lock).
 */
export function w3cCompassHeading(alpha, beta, gamma, screenAngleDeg = 0) {
  if (!Number.isFinite(alpha)) return null;
  const b = Number.isFinite(beta) ? beta : 0;
  const g = Number.isFinite(gamma) ? gamma : 0;
  const aRad = (alpha * Math.PI) / 180;
  const bRad = (b * Math.PI) / 180;
  const gRad = (g * Math.PI) / 180;

  const cA = Math.cos(aRad), sA = Math.sin(aRad);
  const cB = Math.cos(bRad), sB = Math.sin(bRad);
  const cG = Math.cos(gRad), sG = Math.sin(gRad);

  // +Y device axis in Earth (East, North)
  const eastY = -sA * cB;
  const northY = cA * cB;

  // -Z device axis in Earth (East, North)
  const eastNegZ = -cA * sG - sA * sB * cG;
  const northNegZ = -sA * sG + cA * sB * cG;

  const absB = Math.abs(b);
  const t = Math.min(1, Math.max(0, (absB - 65) / 20));
  const east = (1 - t) * eastY + t * eastNegZ;
  const north = (1 - t) * northY + t * northNegZ;

  if (Math.hypot(east, north) < 1e-4) return normDeg(360 - alpha + screenAngleDeg);
  const raw = (Math.atan2(east, north) * 180) / Math.PI;
  return normDeg(raw + screenAngleDeg);
}

/**
 * HeadingTracker: fuses 3-axis gyroscope yaw integration with DeviceOrientation compass data.
 *
 * Drift & interference mitigations:
 * - Projects device rotationRate (beta, gamma, alpha) onto the Earth vertical unit vector derived from (beta, gamma)
 *   so turning works accurately whether the phone is held flat or tilted in hand.
 * - Estimates resting gyroscope zero-rate bias when quasi-stationary + applies a small deadband so heading
 *   does not drift while the user pauses to read the floor plan.
 * - Complementary filter gently pulls gyro heading toward calibrated absolute compass while gating out sudden
 *   indoor magnetic anomalies (steel columns, elevators) where compass jumps disagree with gyro rotation.
 * - Supports relative-only fallback + manual heading offset calibration.
 */
export class HeadingTracker {
  constructor(opts = {}) {
    this.compassGain = opts.compassGain ?? 0.06;
    this.anomalyDeg = opts.anomalyDeg ?? 28;
    this.deadbandDegPerSec = opts.deadbandDegPerSec ?? 0.65;
    this.defaultHeadingDeg = opts.defaultHeadingDeg ?? 0;
    this.reset(this.defaultHeadingDeg);
  }

  reset(initialHeadingDeg = 0) {
    this.defaultHeadingDeg = normDeg(initialHeadingDeg);
    this.heading = null;           // fused heading in [0, 360), or null before first sample
    this.hasAbsoluteCompass = false;
    this.hasGyro = false;
    this.magneticAnomaly = false;
    this.manualOffsetDeg = 0;      // user calibration offset applied on top of sensor reference
    this.pitchBeta = 30;           // deg, typical map-reading tilt before first orientation sample
    this.rollGamma = 0;
    this.lastGyroMs = null;
    this.gyroBiasYaw = 0;          // estimated resting vertical yaw bias (deg/s)
    this.stillSinceMs = null;
    this.lastCompassRaw = null;
    this.lastCompassMs = null;
    this.accumGyroSinceCompass = 0;
    this.lastRelAlpha = null;
  }

  getHeading() {
    return this.heading !== null ? this.heading : normDeg(this.defaultHeadingDeg + this.manualOffsetDeg);
  }

  /** Explicitly set the user's current true heading (e.g. aligned to corridor or map-up). */
  calibrateHeading(targetHeadingDeg) {
    const target = normDeg(targetHeadingDeg);
    const current = this.getHeading();
    const delta = angleDiffDeg(target, current);
    this.manualOffsetDeg = normDeg(this.manualOffsetDeg + delta);
    this.heading = target;
    this.magneticAnomaly = false;
  }

  /** Gently fuse an external true-north heading reference (e.g. GPS course-over-ground while walking). */
  fuseExternalHeading(trueHeadingDeg, gain = 0.25) {
    if (!Number.isFinite(trueHeadingDeg)) return;
    const target = normDeg(trueHeadingDeg);
    if (this.heading === null) {
      this.heading = target;
      return;
    }
    const err = angleDiffDeg(target, this.heading);
    this.heading = normDeg(this.heading + Math.min(1, Math.max(0, gain)) * err);
    this.magneticAnomaly = false;
  }

  /**
   * Feed a DeviceOrientation sample.
   * @param {{ webkitCompassHeading?: number, webkitCompassAccuracy?: number, alpha?: number, beta?: number, gamma?: number, absolute?: boolean, screenAngle?: number }} ev
   * @param {number} nowMs
   */
  updateOrientation(ev, nowMs) {
    if (!ev) return;
    if (Number.isFinite(ev.beta)) this.pitchBeta = ev.beta;
    if (Number.isFinite(ev.gamma)) this.rollGamma = ev.gamma;
    const screenAngle = ev.screenAngle || 0;

    let absHeading = null;
    if (Number.isFinite(ev.webkitCompassHeading) && ev.webkitCompassHeading >= 0) {
      const acc = ev.webkitCompassAccuracy;
      // On iOS, negative accuracy or > 45 deg indicates heavy magnetic interference / uncalibrated compass
      if (acc === undefined || acc === null || (acc >= 0 && acc <= 45)) {
        absHeading = normDeg(ev.webkitCompassHeading + screenAngle);
      } else {
        this.magneticAnomaly = true;
      }
    } else if (ev.absolute === true && Number.isFinite(ev.alpha)) {
      absHeading = w3cCompassHeading(ev.alpha, ev.beta, ev.gamma, screenAngle);
    }

    if (absHeading !== null) {
      this.hasAbsoluteCompass = true;
      const target = normDeg(absHeading + this.manualOffsetDeg);
      if (this.heading === null) {
        this.heading = target;
        this.lastCompassRaw = absHeading;
        this.lastCompassMs = nowMs;
        this.accumGyroSinceCompass = 0;
        return;
      }

      // Check if compass jumped sharply without corresponding gyroscope rotation (indoor steel interference)
      let gain = this.compassGain;
      if (this.hasGyro && this.lastCompassRaw !== null && this.lastCompassMs !== null && (nowMs - this.lastCompassMs) < 1200) {
        const magDelta = Math.abs(angleDiffDeg(absHeading, this.lastCompassRaw));
        const gyroDelta = Math.abs(this.accumGyroSinceCompass);
        if (magDelta > this.anomalyDeg && Math.abs(magDelta - gyroDelta) > this.anomalyDeg) {
          this.magneticAnomaly = true;
          gain = 0.006; // heavily damp magnetic spike; trust gyro in the short term
        } else {
          this.magneticAnomaly = false;
        }
      } else if (!this.hasGyro) {
        // Device without gyroscope: smooth compass directly
        gain = 0.25;
      }

      const err = angleDiffDeg(target, this.heading);
      this.heading = normDeg(this.heading + gain * err);
      this.lastCompassRaw = absHeading;
      this.lastCompassMs = nowMs;
      this.accumGyroSinceCompass = 0;
      return;
    }

    // Relative-only orientation fallback (devices without magnetometer or before absolute event arrives)
    if (!this.hasAbsoluteCompass && Number.isFinite(ev.alpha)) {
      const rel = w3cCompassHeading(ev.alpha, ev.beta, ev.gamma, screenAngle);
      if (rel !== null) {
        if (this.heading === null) {
          this.heading = normDeg(this.defaultHeadingDeg + this.manualOffsetDeg);
          this.lastRelAlpha = rel;
        } else if (!this.hasGyro && this.lastRelAlpha !== null) {
          const dRel = angleDiffDeg(rel, this.lastRelAlpha);
          this.heading = normDeg(this.heading + dRel);
        }
        this.lastRelAlpha = rel;
      }
    }
  }

  /**
   * Feed a 3-axis gyroscope rotationRate sample (in deg/s, W3C DeviceMotionEvent convention).
   * @param {number} rotAlpha - rotation around Z axis (deg/s)
   * @param {number} rotBeta  - rotation around X axis (deg/s)
   * @param {number} rotGamma - rotation around Y axis (deg/s)
   * @param {number} nowMs    - monotonic timestamp in ms
   * @param {number} dynAccel - current |dynamic acceleration| (m/s^2) to aid stationary detection
   */
  updateGyro(rotAlpha, rotBeta, rotGamma, nowMs, dynAccel = 0) {
    if (!Number.isFinite(rotAlpha) && !Number.isFinite(rotBeta) && !Number.isFinite(rotGamma)) return;
    const wx = Number.isFinite(rotBeta) ? rotBeta : 0;
    const wy = Number.isFinite(rotGamma) ? rotGamma : 0;
    const wz = Number.isFinite(rotAlpha) ? rotAlpha : 0;

    this.hasGyro = true;
    if (this.heading === null) {
      this.heading = normDeg(this.defaultHeadingDeg + this.manualOffsetDeg);
    }
    if (this.lastGyroMs === null) {
      this.lastGyroMs = nowMs;
      return;
    }
    const dt = Math.min(0.25, Math.max(0.001, (nowMs - this.lastGyroMs) / 1000));
    this.lastGyroMs = nowMs;

    // Project angular velocity onto upward world vertical unit vector in device coordinates
    const bRad = (this.pitchBeta * Math.PI) / 180;
    const gRad = (this.rollGamma * Math.PI) / 180;
    const ux = -Math.cos(bRad) * Math.sin(gRad);
    const uy = Math.sin(bRad);
    const uz = Math.cos(bRad) * Math.cos(gRad);

    // Positive clockwise yaw rate (increasing compass heading)
    const rawYawRateCw = -(wx * ux + wy * uy + wz * uz);
    const totalSpin = Math.hypot(wx, wy, wz);

    // Online zero-rate bias estimation when phone is held still
    if (totalSpin < 1.8 && dynAccel < 0.35) {
      if (this.stillSinceMs === null) this.stillSinceMs = nowMs;
      if (nowMs - this.stillSinceMs > 400) {
        this.gyroBiasYaw = 0.98 * this.gyroBiasYaw + 0.02 * rawYawRateCw;
      }
    } else {
      this.stillSinceMs = null;
    }

    const correctedRate = rawYawRateCw - this.gyroBiasYaw;
    if (Math.abs(correctedRate) < this.deadbandDegPerSec && dynAccel < 0.45) return;

    const dHeading = correctedRate * dt;
    this.heading = normDeg(this.heading + dHeading);
    this.accumGyroSinceCompass += dHeading;
  }
}

/**
 * Convert a physical step (in metres) along a compass heading (degrees CW from North)
 * into floor-plan coordinate deltas (dx, dy), where +x is plan-right and +y is plan-down.
 */
export function stepDeltaInPlan(pkg, headingDeg, stepMetres) {
  const mpp = pkg?.geo?.metresPerPt || 0.1063;
  const planUpBearing = pkg?.geo?.bearing || 0;
  const pts = stepMetres / mpp;
  const rad = ((headingDeg - planUpBearing) * Math.PI) / 180;
  return {
    dx: pts * Math.sin(rad),
    dy: -pts * Math.cos(rad),
  };
}

/** Bounding box of a floor in plan coordinates (supports both routable grids and view-only sheets). */
export function getFloorBounds(pkg, fl) {
  if (fl?.page) {
    const [pw, ph] = fl.page;
    return { minX: -pw / 2, maxX: pw / 2, minY: -ph / 2, maxY: ph / 2 };
  }
  const w = fl?.w || pkg?.w || 0;
  const h = fl?.h || pkg?.h || 0;
  return { minX: 0, maxX: Math.max(0, w - 1), minY: 0, maxY: Math.max(0, h - 1) };
}

/** Check whether plan coordinate (x, y) is inside floor bounds and on a walkable cell (if grid exists). */
export function isCellWalkable(pkg, fl, x, y) {
  const { minX, maxX, minY, maxY } = getFloorBounds(pkg, fl);
  if (x < minX || x > maxX || y < minY || y > maxY) return false;
  if (!fl?.cells) return true;
  const open = (px, py) => {
    const cx = Math.round(px), cy = Math.round(py);
    if (cx < 0 || cy < 0 || cx >= fl.w || cy >= fl.h) return false;
    return fl.cells[cy * fl.w + cx] > 0;
  };
  // Keep a small 0.2-cell clearance from wall edges while still allowing 1-cell doorways
  return open(x, y) && open(x - 0.2, y) && open(x + 0.2, y) && open(x, y - 0.2) && open(x, y + 0.2);
}

function raycastWalkable(pkg, fl, x0, y0, dx, dy) {
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-6) return { x: x0, y: y0, ratio: 1, hitWall: false };
  const steps = Math.max(1, Math.ceil(dist * 2)); // 0.5-pt resolution prevents tunneling across thin walls
  let lastX = x0, lastY = y0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const nx = x0 + dx * t;
    const ny = y0 + dy * t;
    if (!isCellWalkable(pkg, fl, nx, ny)) {
      return { x: lastX, y: lastY, ratio: (i - 1) / steps, hitWall: true };
    }
    lastX = nx;
    lastY = ny;
  }
  return { x: lastX, y: lastY, ratio: 1, hitWall: false };
}

/**
 * Advance a floor-plan position by (dx, dy) while enforcing map boundaries and wall collision.
 * When `fl.cells` is present and the step grazes a corridor wall (common with slight compass drift),
 * slides smoothly along open corridor space instead of walking through walls or freezing on grazes.
 */
export function advancePositionOnFloor(pkg, fl, pos, dx, dy) {
  const bounds = getFloorBounds(pkg, fl);
  const clamp = (x, y) => ({
    x: Math.min(bounds.maxX, Math.max(bounds.minX, x)),
    y: Math.min(bounds.maxY, Math.max(bounds.minY, y)),
  });
  const mpp = pkg?.geo?.metresPerPt || 0.1063;

  // View-only floor (no walkability grid): clamp strictly inside plan boundaries
  if (!fl?.cells) {
    const next = clamp(pos.x + dx, pos.y + dy);
    const movedPts = Math.hypot(next.x - pos.x, next.y - pos.y);
    const hitEdge = Math.abs(next.x - (pos.x + dx)) > 1e-3 || Math.abs(next.y - (pos.y + dy)) > 1e-3;
    return { x: next.x, y: next.y, movedMetres: movedPts * mpp, blocked: hitEdge && movedPts < 0.2, slid: false };
  }

  // Ensure current anchor is on a walkable cell if slightly off
  let startX = pos.x, startY = pos.y;
  if (!isCellWalkable(pkg, fl, startX, startY)) {
    const snapped = snap(fl, startX, startY, 12);
    if (!snapped) return { x: pos.x, y: pos.y, movedMetres: 0, blocked: true, slid: false };
    startX = snapped.x;
    startY = snapped.y;
  }

  // 1. Direct raycast along heading
  const direct = raycastWalkable(pkg, fl, startX, startY, dx, dy);
  if (!direct.hitWall) {
    return {
      x: direct.x,
      y: direct.y,
      movedMetres: Math.hypot(direct.x - startX, direct.y - startY) * mpp,
      blocked: false,
      slid: false,
    };
  }

  // 2. Remaining movement blocked by a wall: test corridor wall-sliding candidates
  const remRatio = 1 - direct.ratio;
  const remDx = dx * remRatio;
  const remDy = dy * remRatio;
  const remLen = Math.hypot(remDx, remDy);
  const baseAngle = Math.atan2(remDy, remDx);

  const candidates = [
    // Axis-aligned projections (most building corridors are squared horizontally/vertically on plans)
    { vx: remDx, vy: 0 },
    { vx: 0, vy: remDy },
  ];
  for (const deg of [22, -22, 42, -42, 62, -62]) {
    const rad = (deg * Math.PI) / 180;
    const proj = Math.max(0.25, Math.cos(rad)) * remLen;
    const ang = baseAngle + rad;
    candidates.push({ vx: Math.cos(ang) * proj, vy: Math.sin(ang) * proj });
  }

  let best = { x: direct.x, y: direct.y, score: 0, slid: false };
  for (const c of candidates) {
    if (Math.hypot(c.vx, c.vy) < 0.25) continue;
    const r = raycastWalkable(pkg, fl, direct.x, direct.y, c.vx, c.vy);
    const gain = Math.hypot(r.x - direct.x, r.y - direct.y);
    if (gain < 0.35) continue;
    const cx = Math.round(r.x), cy = Math.round(r.y);
    const clearance = Math.min(6, fl.cells[cy * fl.w + cx] || 1);
    const forwardDot = (c.vx * remDx + c.vy * remDy) / ((Math.hypot(c.vx, c.vy) * remLen) || 1);
    if (forwardDot <= 0.08) continue; // never slide backward
    const score = gain * (0.7 + 0.3 * forwardDot) * (1 + 0.08 * clearance);
    if (score > best.score) {
      best = { x: r.x, y: r.y, score, slid: true };
    }
  }

  const movedPts = Math.hypot(best.x - startX, best.y - startY);
  return {
    x: best.x,
    y: best.y,
    movedMetres: movedPts * mpp,
    blocked: movedPts < 0.45,
    slid: best.slid,
  };
}

/**
 * GpsPdrFuser: Variance-weighted 2D Kalman fusion of GPS (WGS84 projected to plan points)
 * and Pedestrian Dead Reckoning (steps + heading), constrained to building floor bounds & walkable cells.
 *
 * - Preserves sharp QR / room / manual calibration anchors (sigma ~ 1.5 m) when indoor GPS is coarse.
 * - As dead-reckoning drift grows with steps (sigma grows ~0.12*L per step), accurate GPS fixes near
 *   windows, entrances, or glass atriums pull the estimated position back onto truth and shrink sigma.
 * - Gates out coarse cell-tower fixes (> 40 m), off-building fixes (e.g. testing away from campus),
 *   and single-sample multipath jumps, while snapping blended positions out of walls.
 */
export class GpsPdrFuser {
  constructor(opts = {}) {
    this.maxIndoorAccuracyM = opts.maxIndoorAccuracyM ?? 40;
    this.outsideBufferM = opts.outsideBufferM ?? 22;
    this.driftPerMetre = opts.driftPerMetre ?? 0.08;
    this.driftAnomalyPerMetre = opts.driftAnomalyPerMetre ?? 0.15;
    this.maxSigmaM = opts.maxSigmaM ?? 35;
    this.sigmaMetres = opts.initialSigmaM ?? 2.0;
    this.lastFixMs = null;
  }

  setAnchor(kind = "manual", accuracyM = 2.0) {
    if (kind === "gps") {
      this.sigmaMetres = Math.min(this.maxSigmaM, Math.max(3.0, Number.isFinite(accuracyM) ? accuracyM : 8.0));
    } else {
      // QR code, typed room, or manual tap on floor plan has ~1.5 m precision
      this.sigmaMetres = 1.5;
    }
  }

  onStep(stepMetres, magneticAnomaly = false) {
    // Stride-scale and heading biases accumulate linearly with distance walked (~8% normal, ~15% under magnetic skew)
    const rate = magneticAnomaly ? this.driftAnomalyPerMetre : this.driftPerMetre;
    const grow = Math.max(0.04, stepMetres * rate);
    this.sigmaMetres = Math.min(this.maxSigmaM, this.sigmaMetres + grow);
  }

  /**
   * Fuse a projected GPS position (gx, gy in plan points) with current PDR position `pos`.
   * Returns { accepted, reason?, x?, y?, weight?, sigmaMetres }.
   */
  fuseGps({ pkg, fl, pos, gx, gy, accuracyM, nowMs = 0 }) {
    if (!pkg || !fl || !Number.isFinite(gx) || !Number.isFinite(gy) || !Number.isFinite(accuracyM) || accuracyM <= 0) {
      return { accepted: false, reason: "invalid", sigmaMetres: this.sigmaMetres };
    }
    const mpp = pkg?.geo?.metresPerPt || 0.1063;
    const bounds = getFloorBounds(pkg, fl);

    // Distance outside the floor plan's bounding box (in metres)
    const outDx = gx < bounds.minX ? bounds.minX - gx : gx > bounds.maxX ? gx - bounds.maxX : 0;
    const outDy = gy < bounds.minY ? bounds.minY - gy : gy > bounds.maxY ? gy - bounds.maxY : 0;
    const outMetres = Math.hypot(outDx, outDy) * mpp;
    if (outMetres > Math.max(this.outsideBufferM, Math.min(35, accuracyM))) {
      return { accepted: false, reason: "outside-building", sigmaMetres: this.sigmaMetres };
    }

    // Reject very coarse indoor Wi-Fi/cell fixes when we already have an indoor position
    if (pos && accuracyM > this.maxIndoorAccuracyM) {
      return { accepted: false, reason: "low-accuracy", sigmaMetres: this.sigmaMetres };
    }

    // Snap raw GPS point to nearest walkable indoor cell (or clamp on view-only floors)
    let sx = Math.min(bounds.maxX, Math.max(bounds.minX, gx));
    let sy = Math.min(bounds.maxY, Math.max(bounds.minY, gy));
    if (fl.cells) {
      const searchPts = Math.min(65, Math.max(18, Math.ceil(accuracyM / mpp)));
      const snapped = snap(fl, sx, sy, searchPts);
      if (!snapped) {
        return { accepted: false, reason: "unwalkable", sigmaMetres: this.sigmaMetres };
      }
      sx = snapped.x;
      sy = snapped.y;
    }

    // Cold start (no indoor position yet): seed directly from GPS if reasonably accurate
    if (!pos) {
      if (accuracyM > 55) {
        return { accepted: false, reason: "low-accuracy", sigmaMetres: this.sigmaMetres };
      }
      this.setAnchor("gps", accuracyM);
      this.lastFixMs = nowMs;
      return { accepted: true, x: sx, y: sy, weight: 1, sigmaMetres: this.sigmaMetres };
    }

    // Multipath outlier damping: check if jump exceeds plausible walking speed + combined uncertainty
    const dtSec = this.lastFixMs !== null && nowMs > this.lastFixMs ? Math.min(30, (nowMs - this.lastFixMs) / 1000) : 2.0;
    this.lastFixMs = nowMs;
    const distM = Math.hypot(sx - pos.x, sy - pos.y) * mpp;
    const gateM = dtSec * 2.8 + 2.2 * Math.hypot(this.sigmaMetres, accuracyM) + 4.0;
    const effAcc = distM > gateM ? accuracyM * 2.5 : Math.max(2.5, accuracyM);

    // Variance-weighted Kalman gain K = sigma_pdr^2 / (sigma_pdr^2 + sigma_gps^2)
    const pVar = this.sigmaMetres * this.sigmaMetres;
    const rVar = effAcc * effAcc;
    const K = pVar / (pVar + rVar);

    let bx = pos.x + K * (sx - pos.x);
    let by = pos.y + K * (sy - pos.y);
    bx = Math.min(bounds.maxX, Math.max(bounds.minX, bx));
    by = Math.min(bounds.maxY, Math.max(bounds.minY, by));

    if (fl.cells && !isCellWalkable(pkg, fl, bx, by)) {
      const nearBlend = snap(fl, bx, by, 16);
      if (nearBlend) {
        bx = nearBlend.x;
        by = nearBlend.y;
      } else if (K >= 0.5) {
        bx = sx;
        by = sy;
      } else {
        bx = pos.x;
        by = pos.y;
      }
    }

    this.sigmaMetres = Math.max(1.8, Math.sqrt((1 - K) * pVar));
    return { accepted: true, x: bx, y: by, weight: K, sigmaMetres: this.sigmaMetres };
  }
}

function loadSavedStepLength() {
  try {
    const v = parseFloat(localStorage.getItem(STEP_LEN_STORAGE_KEY));
    if (Number.isFinite(v) && v >= MIN_STEP_LENGTH_M && v <= MAX_STEP_LENGTH_M) return Math.round(v * 100) / 100;
  } catch {}
  return DEFAULT_STEP_LENGTH_M;
}

function saveStepLength(v) {
  try { localStorage.setItem(STEP_LEN_STORAGE_KEY, String(v)); } catch {}
}

function getScreenAngle() {
  if (typeof screen !== "undefined" && screen.orientation && Number.isFinite(screen.orientation.angle)) {
    return screen.orientation.angle;
  }
  if (typeof window !== "undefined" && typeof window.orientation === "number") {
    return window.orientation;
  }
  return 0;
}

/**
 * Browser sensor + UI controller for live movement tracking in WayIn.
 * Keeps all sensor listeners, iOS permission prompts, recalibration, and reset flows self-contained.
 */
export function initPdr({
  getAppState,
  resolveTypedStart,
  toPlan,
  onVisualUpdate,
  onSwitchFloor,
  onAutoGpsStart,
  onCampusGps,
}) {
  const $ = (id) => document.getElementById(id);

  const stepDetector = new StepDetector();
  const headingTracker = new HeadingTracker();
  const fuser = new GpsPdrFuser({ maxIndoorAccuracyM: 65, outsideBufferM: 32 });

  const state = {
    active: false,
    status: "idle",
    pos: null,                // { b, f, x, y } current estimated position
    initialAnchor: null,      // { b, f, x, y, label }
    trail: [],                // [[x, y], ...] recent path on current floor
    steps: 0,
    distanceMetres: 0,
    stepLengthM: loadSavedStepLength(),
    wallHitsInRow: 0,
    gpsState: "idle",
    gpsAccuracyM: null,
  };

  let receivedMotionSample = false;
  let lastMotionStepMs = 0;
  let listenersAttached = false;
  let iosGestureHooked = false;
  let iosPermissionResolved = false;
  let gpsWatchId = null;
  let gpsPollTimer = null;
  let gpsFallbackUsed = false;

  // Initial route corridor bearing helper (if a route is active on the current floor)
  function getActiveCorridorBearing(pkg, b, f, x, y) {
    const app = getAppState();
    const legs = (app.route?.legs || []).filter((l) => l.b === b && String(l.f) === String(f));
    if (!legs.length) return null;
    const leg = legs[0];
    if (!leg.points || leg.points.length < 2) return null;
    let bestIdx = 0, bestD = Infinity;
    for (let i = 0; i < leg.points.length - 1; i++) {
      const [ax, ay] = leg.points[i];
      const d = Math.hypot(ax - x, ay - y);
      if (d < bestD) { bestD = d; bestIdx = i; }
    }
    const [p0, p1] = [leg.points[bestIdx], leg.points[bestIdx + 1]];
    const dx = p1[0] - p0[0], dy = p1[1] - p0[1];
    if (Math.hypot(dx, dy) < 1e-3) return null;
    const planUp = pkg?.geo?.bearing || 0;
    return normDeg(planUp + (Math.atan2(dx, -dy) * 180) / Math.PI);
  }

  function defaultBearingFor(b, f, x, y) {
    const app = getAppState();
    const pkg = app.buildings[b];
    const routeBearing = pkg ? getActiveCorridorBearing(pkg, b, f, x, y) : null;
    if (routeBearing !== null) return routeBearing;
    return pkg?.geo?.bearing || 0;
  }

  function closestOnActiveRoute(pkg, b, f, x, y) {
    const app = getAppState();
    const legs = (app.route?.legs || []).filter((l) => l.b === b && String(l.f) === String(f));
    if (!legs.length) return null;
    let best = null;
    for (const leg of legs) {
      const pts = leg.points || [];
      for (let i = 0; i < pts.length - 1; i++) {
        const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
        const vx = bx - ax, vy = by - ay;
        const len2 = vx * vx + vy * vy;
        const t = len2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * vx + (y - ay) * vy) / len2)) : 0;
        const px = ax + t * vx, py = ay + t * vy;
        const distPts = Math.hypot(x - px, y - py);
        if (!best || distPts < best.distPts) {
          const planUp = pkg?.geo?.bearing || 0;
          const segBearing = len2 > 1e-4 ? normDeg(planUp + (Math.atan2(vx, -vy) * 180) / Math.PI) : null;
          best = { x: px, y: py, distPts, bearing: segBearing };
        }
      }
    }
    return best;
  }

  function onDeviceOrientation(ev) {
    const nowMs = performance.now();
    headingTracker.updateOrientation({
      webkitCompassHeading: ev.webkitCompassHeading,
      webkitCompassAccuracy: ev.webkitCompassAccuracy,
      alpha: ev.alpha,
      beta: ev.beta,
      gamma: ev.gamma,
      absolute: ev.absolute === true || ev.type === "deviceorientationabsolute",
      screenAngle: getScreenAngle(),
    }, nowMs);
    if (state.pos) {
      renderUi();
      onVisualUpdate({ reason: "orientation" });
    }
  }

  function onDeviceMotion(ev) {
    const acc = ev.accelerationIncludingGravity || ev.acceleration;
    const nowMs = performance.now();
    const ax = acc?.x, ay = acc?.y, az = acc?.z;
    if (Number.isFinite(ax) && Number.isFinite(ay) && Number.isFinite(az)) {
      if (!receivedMotionSample) {
        receivedMotionSample = true;
        if (state.status === "starting") {
          state.status = "tracking";
          renderUi();
        }
      }
      const res = stepDetector.update(ax, ay, az, nowMs);
      if (ev.rotationRate) {
        headingTracker.updateGyro(
          ev.rotationRate.alpha,
          ev.rotationRate.beta,
          ev.rotationRate.gamma,
          nowMs,
          stepDetector.lastDynamicAbs
        );
      }
      if (res.step && state.active && state.pos) {
        handleDetectedStep();
      }
    }
  }

  function onGpsPosition(geoPos) {
    const app = getAppState();
    if (!app.b) {
      onCampusGps?.(geoPos);
      return;
    }
    if (!state.active || !toPlan) return;
    const pkg = app.buildings[app.b];
    if (!pkg) return;

    const { longitude, latitude, accuracy, heading, speed } = geoPos.coords;
    const accM = Number.isFinite(accuracy) && accuracy > 0 ? accuracy : 12;
    state.gpsAccuracyM = Math.round(accM);

    if (Number.isFinite(heading) && heading >= 0 && Number.isFinite(speed) && speed >= 0.4 && accM <= 25) {
      headingTracker.fuseExternalHeading(heading, 0.45);
    }

    const targetFloorId = state.pos?.b === app.b ? state.pos.f : app.f;
    const fl = floorOf(pkg, targetFloorId);
    if (!fl) return;
    const mpp = pkg?.geo?.metresPerPt || 0.1063;
    const [gx, gy] = toPlan(pkg, longitude, latitude);

    // When walking without active footstep events (e.g. steady hand, iOS/laptop GPS), open Kalman gain so GPS follows smoothly
    const nowMs = performance.now();
    const motionIdle = (nowMs - lastMotionStepMs) > 3200;
    if (motionIdle && state.pos && state.pos.b === app.b) {
      fuser.sigmaMetres = Math.max(fuser.sigmaMetres, Math.max(14, accM * 1.25));
    }

    const prevPos = state.pos && state.pos.b === app.b ? { ...state.pos } : null;
    const res = fuser.fuseGps({
      pkg,
      fl,
      pos: prevPos,
      gx,
      gy,
      accuracyM: accM,
      nowMs,
    });

    if (res.accepted) {
      state.gpsState = "locked";
      let fx = res.x, fy = res.y;

      // Gently guide indoor GPS along the active route hallway when within ~7.5 m
      const nearRoute = closestOnActiveRoute(pkg, app.b, String(fl.id), fx, fy);
      if (nearRoute && nearRoute.distPts * mpp <= 7.5) {
        const bx = fx + (nearRoute.x - fx) * 0.38;
        const by = fy + (nearRoute.y - fy) * 0.38;
        if (!fl?.cells || isCellWalkable(pkg, fl, bx, by)) {
          fx = bx;
          fy = by;
        }
      }

      // Infer travel heading from GPS displacement when browser doesn't supply coords.heading indoors
      if (prevPos) {
        const moveDx = fx - prevPos.x, moveDy = fy - prevPos.y;
        const movedM = Math.hypot(moveDx, moveDy) * mpp;
        if (movedM >= 1.0) {
          const planUp = pkg?.geo?.bearing || 0;
          const moveBearing = normDeg(planUp + (Math.atan2(moveDx, -moveDy) * 180) / Math.PI);
          headingTracker.fuseExternalHeading(moveBearing, headingTracker.hasAbsoluteCompass ? 0.35 : 0.72);
        } else if (nearRoute && nearRoute.bearing !== null && !headingTracker.hasAbsoluteCompass) {
          headingTracker.fuseExternalHeading(nearRoute.bearing, 0.25);
        }
      }

      const wasNull = !state.pos;
      state.pos = { b: app.b, f: String(fl.id), x: fx, y: fy };
      if (wasNull) {
        state.initialAnchor = { ...state.pos, label: "Current location" };
        state.trail = [[fx, fy]];
        onAutoGpsStart?.({ ...state.pos, accuracyM: state.gpsAccuracyM || 8 });
      } else {
        const last = state.trail[state.trail.length - 1];
        if (!last || Math.hypot(fx - last[0], fy - last[1]) >= 1.2) {
          state.trail.push([fx, fy]);
          if (state.trail.length > 120) state.trail.shift();
        }
      }
      if (res.weight >= 0.25) {
        state.wallHitsInRow = 0;
      }
      state.status = "tracking";
    } else {
      state.gpsState = res.reason === "outside-building" ? "outside" : "weak";
    }

    renderUi();
    onVisualUpdate({ reason: "gps" });
  }

  function startGpsWatch(highAccuracy = true) {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      state.gpsState = "unavailable";
      return;
    }
    if (gpsWatchId !== null) {
      navigator.geolocation.clearWatch(gpsWatchId);
      gpsWatchId = null;
    }
    if (gpsPollTimer !== null) {
      clearInterval(gpsPollTimer);
      gpsPollTimer = null;
    }
    state.gpsState = "searching";
    try {
      gpsWatchId = navigator.geolocation.watchPosition(
        onGpsPosition,
        () => {
          if (highAccuracy && !gpsFallbackUsed && state.active) {
            gpsFallbackUsed = true;
            startGpsWatch(false);
            return;
          }
          state.gpsState = "unavailable";
          renderUi();
        },
        highAccuracy
          ? { enableHighAccuracy: true, maximumAge: 0, timeout: 8000 }
          : { enableHighAccuracy: false, maximumAge: 5000, timeout: 12000 }
      );
      // Active 2.5s poll alongside watchPosition so mobile/desktop browsers that throttle watchPosition indoors still follow live movement
      gpsPollTimer = setInterval(() => {
        if (!state.active || !navigator.geolocation) return;
        navigator.geolocation.getCurrentPosition(
          onGpsPosition,
          () => {},
          { enableHighAccuracy: !gpsFallbackUsed, maximumAge: 0, timeout: 4500 }
        );
      }, 2500);
    } catch {
      state.gpsState = "unavailable";
    }
  }

  function attachMotionListeners() {
    if (listenersAttached || typeof window === "undefined" || typeof DeviceMotionEvent === "undefined") return;
    listenersAttached = true;
    window.addEventListener("devicemotion", onDeviceMotion, { passive: true });
    if ("ondeviceorientationabsolute" in window) {
      window.addEventListener("deviceorientationabsolute", onDeviceOrientation, { passive: true });
    }
    window.addEventListener("deviceorientation", onDeviceOrientation, { passive: true });
  }

  function requestIosMotionSilentlyOnFirstTap() {
    if (iosGestureHooked || iosPermissionResolved || typeof window === "undefined") return;
    const needsIosGesture =
      (typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") ||
      (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function");
    if (!needsIosGesture) {
      attachMotionListeners();
      return;
    }
    iosGestureHooked = true;
    const onFirstTap = () => {
      document.removeEventListener("click", onFirstTap, true);
      iosGestureHooked = false;
      if (!window.isSecureContext) return;
      const tasks = [];
      if (typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") {
        tasks.push(DeviceMotionEvent.requestPermission().catch(() => "denied"));
      }
      if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
        tasks.push(DeviceOrientationEvent.requestPermission().catch(() => "denied"));
      }
      Promise.all(tasks).then((res) => {
        iosPermissionResolved = true;
        if (res.some((r) => r === "granted")) {
          attachMotionListeners();
        }
      });
    };
    document.addEventListener("click", onFirstTap, true);
  }

  function detachSensors() {
    if (listenersAttached) {
      listenersAttached = false;
      window.removeEventListener("devicemotion", onDeviceMotion);
      window.removeEventListener("deviceorientationabsolute", onDeviceOrientation);
      window.removeEventListener("deviceorientation", onDeviceOrientation);
    }
    if (gpsWatchId !== null && typeof navigator !== "undefined" && navigator.geolocation) {
      navigator.geolocation.clearWatch(gpsWatchId);
      gpsWatchId = null;
    }
    if (gpsPollTimer !== null) {
      clearInterval(gpsPollTimer);
      gpsPollTimer = null;
    }
  }

  function handleDetectedStep() {
    lastMotionStepMs = performance.now();
    const app = getAppState();
    const pos = state.pos;
    if (!pos) return;
    const pkg = app.buildings[pos.b];
    if (!pkg) return;
    const fl = floorOf(pkg, pos.f);
    const mpp = pkg?.geo?.metresPerPt || 0.1063;

    // If navigating without an absolute compass lock, gently guide heading along the active route corridor
    if (!headingTracker.hasAbsoluteCompass) {
      const nearPre = closestOnActiveRoute(pkg, pos.b, pos.f, pos.x, pos.y);
      if (nearPre && nearPre.bearing !== null && nearPre.distPts * mpp <= 4.5) {
        headingTracker.fuseExternalHeading(nearPre.bearing, 0.22);
      }
    }

    const heading = headingTracker.getHeading();
    const { dx, dy } = stepDeltaInPlan(pkg, heading, state.stepLengthM);
    const next = advancePositionOnFloor(pkg, fl, pos, dx, dy);
    let nx = next.x, ny = next.y;

    // Gentle corridor centering when walking along an active route
    const nearRoute = closestOnActiveRoute(pkg, pos.b, pos.f, nx, ny);
    if (nearRoute && nearRoute.distPts * mpp <= 3.8) {
      const bx = nx + (nearRoute.x - nx) * 0.22;
      const by = ny + (nearRoute.y - ny) * 0.22;
      if (!fl?.cells || isCellWalkable(pkg, fl, bx, by)) {
        nx = bx;
        ny = by;
      }
    }

    state.steps += 1;
    state.distanceMetres += next.movedMetres > 0 ? state.stepLengthM : 0;
    state.pos = { b: pos.b, f: pos.f, x: nx, y: ny };
    fuser.onStep(state.stepLengthM, headingTracker.magneticAnomaly);

    if (next.blocked) {
      state.wallHitsInRow += 1;
    } else {
      state.wallHitsInRow = 0;
      const last = state.trail[state.trail.length - 1];
      if (!last || Math.hypot(nx - last[0], ny - last[1]) >= 1.2) {
        state.trail.push([nx, ny]);
        if (state.trail.length > 120) state.trail.shift();
      }
    }

    renderUi();
    onVisualUpdate({ reason: "sensor" });
  }

  function resolveInitialPosition() {
    const app = getAppState();
    if (!app.b || app.f == null) return null;

    if (state.pos && state.pos.b === app.b) {
      return { ...state.pos };
    }
    if (app.route) {
      const ins = app.route.instructions?.[app.step];
      if (ins && ins.b === app.b && String(ins.f) === String(app.f) && Array.isArray(ins.at)) {
        return { b: ins.b, f: String(ins.f), x: ins.at[0], y: ins.at[1], label: "current route step" };
      }
    }
    if (app.start && app.start.b === app.b && Number.isFinite(app.start.x) && Number.isFinite(app.start.y)) {
      return { b: app.start.b, f: String(app.start.f), x: app.start.x, y: app.start.y, label: app.start.label };
    }
    const typed = resolveTypedStart?.();
    if (typed && typed.b === app.b) {
      return { b: typed.b, f: String(typed.f), x: typed.x, y: typed.y, label: typed.label };
    }
    return null;
  }

  function stopTracking() {
    state.active = false;
    detachSensors();
    state.status = state.pos ? "paused" : "idle";
    renderUi();
    onVisualUpdate({ reason: "stop" });
  }

  function setStepLength(metres) {
    const clamped = Math.min(MAX_STEP_LENGTH_M, Math.max(MIN_STEP_LENGTH_M, Math.round(metres * 100) / 100));
    state.stepLengthM = clamped;
    saveStepLength(clamped);
    renderUi();
  }

  /** Called when user changes floor or advances a multi-floor / cross-building route instruction. */
  function onFloorOrRouteStepChanged({ viaRouteStep = null } = {}) {
    const app = getAppState();
    if (!app.b) {
      stopTracking();
      state.pos = null;
      state.initialAnchor = null;
      state.trail = [];
      state.steps = 0;
      state.distanceMetres = 0;
      state.status = "idle";
      renderUi();
      return;
    }

    if (viaRouteStep && Array.isArray(viaRouteStep.at)) {
      state.pos = { b: viaRouteStep.b, f: String(viaRouteStep.f), x: viaRouteStep.at[0], y: viaRouteStep.at[1] };
      state.trail = [[state.pos.x, state.pos.y]];
      state.wallHitsInRow = 0;
      renderUi();
      onVisualUpdate({ reason: "step-sync" });
      return;
    }

    if (state.pos && state.pos.b !== app.b) {
      stopTracking();
      state.pos = null;
      state.initialAnchor = null;
      state.trail = [];
      state.steps = 0;
      state.distanceMetres = 0;
      state.status = "idle";
      renderUi();
      return;
    }

    if (state.pos && String(app.f) !== String(state.pos.f)) {
      const pkg = app.buildings[app.b];
      if (pkg?.connectors) {
        const mpp = pkg.geo?.metresPerPt || 0.1063;
        for (const conn of pkg.connectors) {
          const fromStop = conn.stops.find((s) => String(s.f) === String(state.pos.f));
          const toStop = conn.stops.find((s) => String(s.f) === String(app.f));
          if (fromStop && toStop && Math.hypot(fromStop.x - state.pos.x, fromStop.y - state.pos.y) * mpp <= 4.5) {
            state.pos = { b: app.b, f: String(app.f), x: toStop.x, y: toStop.y };
            state.trail = [[toStop.x, toStop.y]];
            break;
          }
        }
      }
    }

    renderUi();
    onVisualUpdate({ reason: "floor" });
  }

  /**
   * Automatically start GPS + accelerometer/gyroscope fusion in the background
   * with zero manual controls or error popups.
   */
  async function autoStartSilent() {
    if (typeof window === "undefined") return;
    const app = getAppState();
    if (!app.b) return;
    const pkg = app.buildings[app.b];
    if (pkg && app.f != null) {
      await loadFloorGrid(pkg, app.f).catch(() => {});
    }
    const seed = resolveInitialPosition();
    if (seed && (!state.pos || state.pos.b !== seed.b)) {
      const fl = pkg ? floorOf(pkg, seed.f) : null;
      const snapped = (fl?.cells && snap(fl, seed.x, seed.y, 20)) || { x: seed.x, y: seed.y };
      state.pos = { b: seed.b, f: String(seed.f), x: snapped.x, y: snapped.y };
      state.initialAnchor = { ...state.pos, label: seed.label || "Starting spot" };
      state.trail = [[state.pos.x, state.pos.y]];
      stepDetector.reset();
      headingTracker.reset(defaultBearingFor(seed.b, seed.f, snapped.x, snapped.y));
      fuser.setAnchor(seed.source === "gps" ? "gps" : "manual", seed.accuracyM || 2.0);
    }
    state.active = true;
    state.status = state.pos ? "tracking" : "starting";
    if (window.isSecureContext) {
      requestIosMotionSilentlyOnFirstTap();
      if (gpsWatchId === null) {
        gpsFallbackUsed = false;
        startGpsWatch(true);
      }
    }
    renderUi();
    onVisualUpdate({ reason: "seed" });
  }

  function seedPosition({ b, f, x, y, headingDeg = null, label = "Starting spot", source = "manual", accuracyM = 2.0 } = {}) {
    if (!b || f == null || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const app = getAppState();
    const pkg = app.buildings[b];
    const fl = pkg ? floorOf(pkg, f) : null;
    const snapped = (fl?.cells && snap(fl, x, y, 20)) || { x, y };
    state.pos = { b, f: String(f), x: snapped.x, y: snapped.y };
    state.initialAnchor = { ...state.pos, label };
    state.trail = [[snapped.x, snapped.y]];
    state.wallHitsInRow = 0;
    state.active = true;
    state.status = "tracking";
    fuser.setAnchor(source === "gps" ? "gps" : "manual", accuracyM);
    const targetHdg = Number.isFinite(headingDeg) ? headingDeg : defaultBearingFor(b, f, snapped.x, snapped.y);
    if (!headingTracker.hasAbsoluteCompass || Number.isFinite(headingDeg)) {
      headingTracker.calibrateHeading(targetHdg);
    }
    autoStartSilent();
    renderUi();
    onVisualUpdate({ reason: "seed" });
  }

  /**
   * Move the live user arrow & trail to match an active route instruction step (e.g. clicking Next / Prev),
   * while keeping live accelerometer + compass + GPS tracking active from that spot.
   */
  function syncToRouteStep({ b, f, x, y, headingDeg = null, trail = null } = {}) {
    if (!b || f == null || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const app = getAppState();
    const pkg = app.buildings[b];
    const fl = pkg ? floorOf(pkg, f) : null;
    const snapped = (fl?.cells && snap(fl, x, y, 16)) || { x, y };
    state.pos = { b, f: String(f), x: snapped.x, y: snapped.y };
    state.trail = Array.isArray(trail) && trail.length ? trail.map(([tx, ty]) => [tx, ty]) : [[snapped.x, snapped.y]];
    state.wallHitsInRow = 0;
    state.active = true;
    state.status = "tracking";
    fuser.setAnchor("manual", 1.8);
    const targetHdg = Number.isFinite(headingDeg) ? headingDeg : defaultBearingFor(b, f, snapped.x, snapped.y);
    headingTracker.calibrateHeading(targetHdg);
    if (typeof window !== "undefined" && window.isSecureContext) {
      requestIosMotionSilentlyOnFirstTap();
      if (gpsWatchId === null) {
        gpsFallbackUsed = false;
        startGpsWatch(true);
      }
    }
    renderUi();
    onVisualUpdate({ reason: "step-sync" });
  }

  function syncFromGpsFix({ b, f, x, y, accuracyM = 8 }) {
    state.gpsState = "locked";
    state.gpsAccuracyM = Math.round(accuracyM);
    seedPosition({ b, f, x, y, label: "GPS spot", source: "gps", accuracyM });
  }

  function renderUi() {
    const locBtn = $("gps-locate-btn");
    const app = getAppState();
    const inBuilding = Boolean(app.b);
    locBtn?.classList?.toggle("is-tracking", Boolean(inBuilding && state.active && state.pos));
  }

  // Register silent motion/orientation listener hook right away so the user's first tap unlocks sensors
  requestIosMotionSilentlyOnFirstTap();

  return {
    getState: () => ({
      active: state.active,
      calibrating: false,
      status: state.status,
      steps: state.steps,
      distanceMetres: state.distanceMetres,
      stepLengthM: state.stepLengthM,
      heading: headingTracker.getHeading(),
      accuracyMetres: Math.round(fuser.sigmaMetres * 10) / 10,
      gpsState: state.gpsState,
      pos: state.pos ? { ...state.pos } : null,
      trail: state.trail,
    }),
    isCalibrating: () => false,
    cancelCalibration: () => {},
    handleMapClick: () => false,
    onFloorOrRouteStepChanged,
    seedPosition,
    syncToRouteStep,
    syncFromGpsFix,
    autoStartSilent,
    setStepLength,
    stop: stopTracking,
  };
}
