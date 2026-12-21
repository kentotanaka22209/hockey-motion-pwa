/**
 * Instant offline demo clip generator so first-time visitors can test Overlay,
 * Side-by-Side, DTW waveforms, and diagnostic jumps before choosing a camera-roll video.
 */
import { compareWithReference } from "./analysis-core.js";

function solve2DKnee(hip, ankle, thigh, shin, bendDirX) {
  let dx = ankle[0] - hip[0];
  let dy = ankle[1] - hip[1];
  let dist = Math.max(1e-4, Math.hypot(dx, dy));
  const maxR = thigh + shin - 1e-3;
  if (dist > maxR) { dx *= maxR / dist; dy *= maxR / dist; dist = maxR; }
  const cosA = Math.max(-1, Math.min(1, (thigh * thigh + dist * dist - shin * shin) / (2 * thigh * dist)));
  const a = Math.acos(cosA);
  const base = Math.atan2(dy, dx);
  const c1 = [hip[0] + thigh * Math.cos(base + a), hip[1] + thigh * Math.sin(base + a)];
  const c2 = [hip[0] + thigh * Math.cos(base - a), hip[1] + thigh * Math.sin(base - a)];
  return (c1[0] - hip[0]) * bendDirX >= (c2[0] - hip[0]) * bendDirX ? c1 : c2;
}

function angle3(a, b, c) {
  const v1 = [a[0] - b[0], a[1] - b[1]];
  const v2 = [c[0] - b[0], c[1] - b[1]];
  const n1 = Math.hypot(v1[0], v1[1]), n2 = Math.hypot(v2[0], v2[1]);
  if (n1 < 1e-6 || n2 < 1e-6) return 120;
  return (Math.acos(Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / (n1 * n2)))) * 180) / Math.PI;
}

function angleV(o, t) {
  const n = Math.hypot(t[0] - o[0], t[1] - o[1]);
  if (n < 1e-6) return 0;
  return (Math.acos(Math.max(-1, Math.min(1, -(t[1] - o[1]) / n))) * 180) / Math.PI;
}

export function buildDemoClip(technique, proTemplate) {
  const N = 120; // 4 seconds at 30fps (matches mobile Route A cadence)
  const fps = 30;
  const frames = [];
  const thigh = 0.775, shin = 0.775;

  if (technique === "forward_stride") {
    const leanDeg = 24, leanRad = (leanDeg * Math.PI) / 180;
    let kneeSum = 0, shinSum = 0;
    for (let i = 0; i < N; i++) {
      const t = i / fps;
      const ph = 2 * Math.PI * 1.12 * t;
      const shX = Math.sin(leanRad), shY = -Math.cos(leanRad);
      const l_hip = [-0.036, 0], r_hip = [0.036, 0];
      const l_shoulder = [shX - 0.048, shY - 0.018], r_shoulder = [shX + 0.048, shY + 0.018];
      const lp = Math.sin(ph), rp = Math.sin(ph + Math.PI) * 0.83;
      const l_ankle = [-0.69 * Math.max(0, lp) + 0.27 * Math.max(0, -lp), 1.22 - 0.15 * Math.max(0, -lp)];
      const r_ankle = [-0.69 * Math.max(0, rp) + 0.27 * Math.max(0, -rp), 1.22 - 0.15 * Math.max(0, -rp)];
      const l_knee = solve2DKnee(l_hip, l_ankle, thigh, shin, 1);
      const r_knee = solve2DKnee(r_hip, r_ankle, thigh, shin, 1);
      const l_foot = [l_ankle[0] + 0.14, l_ankle[1] + 0.09], r_foot = [r_ankle[0] + 0.14, r_ankle[1] + 0.09];
      const hx = shX + 0.17, hy = shY - 0.26;
      const l_wrist = [shX + 0.33 + 0.15 * Math.sin(ph), shY + 0.43];
      const r_wrist = [shX + 0.62 - 0.08 * Math.sin(ph), shY + 0.60];
      const l_elbow = [shX + 0.10, shY + 0.31], r_elbow = [shX + 0.28, shY + 0.37];
      const blade_heel = [shX + 1.05, 1.30], blade_toe = [shX + 1.27, 1.31];
      const stick_top = [l_wrist[0] - 0.05, l_wrist[1] - 0.08];
      const stick_mid = [0.5 * (stick_top[0] + blade_heel[0]), 0.5 * (stick_top[1] + blade_heel[1])];
      const lka = angle3(l_hip, l_knee, l_ankle), rka = angle3(r_hip, r_knee, r_ankle);
      const shA = 0.5 * (angleV(l_ankle, l_knee) + angleV(r_ankle, r_knee));
      kneeSum += 0.5 * (lka + rka); shinSum += shA;
      frames.push({
        t: Number(t.toFixed(3)),
        pose_norm: {
          nose: [hx + 0.11, hy + 0.01], l_eye: [hx + 0.06, hy - 0.03], r_eye: [hx + 0.07, hy - 0.03],
          l_ear: [hx - 0.03, hy - 0.01], r_ear: [hx - 0.02, hy - 0.01],
          l_shoulder, r_shoulder, l_elbow, r_elbow, l_wrist, r_wrist,
          l_hip, r_hip, l_knee, r_knee, l_ankle, r_ankle, l_foot, r_foot,
        },
        tracks_norm: { stick_top, stick_mid, blade_heel, blade_toe },
        metrics: {
          l_knee_angle: Number(lka.toFixed(1)), r_knee_angle: Number(rka.toFixed(1)),
          torso_lean_deg: leanDeg, shin_angle_deg: Number(shA.toFixed(1)),
          head_pitch_deg: 6, head_down: false,
        },
      });
    }
    const summary = {
      avg_knee_angle: Number((kneeSum / N).toFixed(1)),
      avg_torso_lean_deg: leanDeg,
      avg_shin_angle_deg: Number((shinSum / N).toFixed(1)),
      hip_vertical_std: 0.061,
      stride_symmetry_pct: 84.5,
      look_up_ratio: 1.0,
    };
    const res = {
      meta: {
        clip_id: "demo_stride_inline",
        surface: "inline",
        technique: "forward_stride",
        camera_angle: "side",
        handedness: "right",
        fps,
        frame_count: N,
        scale_unit: "torso_length",
        is_demo: true,
      },
      summary,
      frames,
    };
    res.comparison = compareWithReference(frames, summary, proTemplate, "forward_stride");
    return res;
  }

  // Default: Stickhandling (front view)
  let kneeSum = 0, upCnt = 0;
  for (let i = 0; i < N; i++) {
    const t = i / fps;
    const ph = 2 * Math.PI * 1.18 * t;
    const osc = Math.sin(ph);
    const sway = 0.08 * osc;
    const l_hip = [-0.194, 0], r_hip = [0.194, 0];
    const shY = -0.96;
    const l_shoulder = [sway - 0.327, shY + 0.02 * osc], r_shoulder = [sway + 0.327, shY - 0.02 * osc];
    const l_ankle = [-0.37 - 0.09 * osc, 1.335], r_ankle = [0.37 - 0.09 * osc, 1.335];
    const l_knee = solve2DKnee(l_hip, l_ankle, thigh, shin, -1);
    const r_knee = solve2DKnee(r_hip, r_ankle, thigh, shin, 1);
    const l_foot = [l_ankle[0] - 0.06, l_ankle[1] + 0.11], r_foot = [r_ankle[0] + 0.06, r_ankle[1] + 0.11];

    const isDown = (i >= 20 && i <= 42) || (i >= 74 && i <= 90);
    if (!isDown) upCnt++;
    const headY = shY - 0.35;
    const l_ear = [sway - 0.11, headY - 0.02], r_ear = [sway + 0.11, headY - 0.02];
    const l_eye = [sway - 0.055, headY - (isDown ? -0.03 : 0.06)], r_eye = [sway + 0.055, headY - (isDown ? -0.03 : 0.06)];
    const nose = [sway + 0.03 * osc, headY + (isDown ? 0.145 : 0.012)];

    const puckX = 0.52 * osc;
    const puckY = 1.44 + 0.03 * Math.cos(ph);
    const l_wrist = [-0.34 + 0.17 * osc, -0.27 - 0.07 * Math.cos(ph)];
    const r_wrist = [0.25 + 0.23 * osc, 0.07 + 0.04 * osc];
    const l_elbow = [0.5 * (l_shoulder[0] + l_wrist[0]) - 0.15, 0.5 * (l_shoulder[1] + l_wrist[1]) + 0.09];
    const r_elbow = [0.5 * (r_shoulder[0] + r_wrist[0]) + 0.13, 0.5 * (r_shoulder[1] + r_wrist[1]) + 0.08];
    const blade_heel = [puckX - 0.04 * osc, puckY - 0.02], blade_toe = [blade_heel[0] + 0.20, blade_heel[1] + 0.03];
    const stick_top = [l_wrist[0] - 0.05, l_wrist[1] - 0.07];
    const stick_mid = [0.5 * (stick_top[0] + blade_heel[0]), 0.5 * (stick_top[1] + blade_heel[1])];

    const lka = angle3(l_hip, l_knee, l_ankle), rka = angle3(r_hip, r_knee, r_ankle);
    const shA = 0.5 * (angleV(l_ankle, l_knee) + angleV(r_ankle, r_knee));
    kneeSum += 0.5 * (lka + rka);

    frames.push({
      t: Number(t.toFixed(3)),
      pose_norm: {
        nose, l_eye, r_eye, l_ear, r_ear,
        l_shoulder, r_shoulder, l_elbow, r_elbow, l_wrist, r_wrist,
        l_hip, r_hip, l_knee, r_knee, l_ankle, r_ankle, l_foot, r_foot,
      },
      tracks_norm: { stick_top, stick_mid, blade_heel, blade_toe, puck: [puckX, puckY] },
      metrics: {
        l_knee_angle: Number(lka.toFixed(1)),
        r_knee_angle: Number(rka.toFixed(1)),
        torso_lean_deg: 3.1,
        shin_angle_deg: Number(shA.toFixed(1)),
        head_pitch_deg: isDown ? 34.5 : 8.2,
        head_down: isDown,
        hand_spacing: Number(Math.hypot(l_wrist[0] - r_wrist[0], l_wrist[1] - r_wrist[1]).toFixed(3)),
        puck_x: Number(puckX.toFixed(3)),
      },
    });
  }

  const summary = {
    avg_knee_angle: Number((kneeSum / N).toFixed(1)),
    avg_torso_lean_deg: 3.1,
    hip_vertical_std: 0.028,
    look_up_ratio: Number((upCnt / N).toFixed(3)),
    avg_hand_spacing: 0.69,
    puck_zone_width: 1.52,
    dribble_hz: 2.32,
  };
  const res = {
    meta: {
      clip_id: "demo_handling_inline",
      surface: "inline",
      technique: "stickhandling",
      camera_angle: "front",
      handedness: "right",
      fps,
      frame_count: N,
      scale_unit: "torso_length",
      is_demo: true,
    },
    summary,
    frames,
  };
  res.comparison = compareWithReference(frames, summary, proTemplate, "stickhandling");
  return res;
}
