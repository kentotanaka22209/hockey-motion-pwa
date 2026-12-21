import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  autoDetectClipAttributes,
  compareWithReference,
  computeDTW,
  detectActiveRange,
  Kalman2D,
  matchSurfaceColor,
  normalizeAndComputeMetrics,
  rgbToHsv,
  trackPuckSequence,
} from "../js/analysis-core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("HSV color matching distinguishes inline green, inline orange, and ice black", () => {
  assert.ok(matchSurfaceColor(40, 220, 90, "inline_green") > 0.5);
  assert.equal(matchSurfaceColor(220, 40, 40, "inline_green"), 0);

  assert.ok(matchSurfaceColor(245, 110, 20, "inline_orange") > 0.5);
  assert.equal(matchSurfaceColor(20, 120, 240, "inline_orange"), 0);

  assert.ok(matchSurfaceColor(20, 22, 25, "ice_black") > 0.5);
  assert.equal(matchSurfaceColor(235, 240, 245, "ice_black"), 0);
});

test("Kalman2D predicts and converges on linear motion", () => {
  const kf = new Kalman2D(10, 100);
  for (let t = 1; t <= 10; t++) {
    kf.predict(1);
    kf.update(10 + t * 5, 100);
  }
  assert.ok(Math.abs(kf.x - 60) < 4);
  assert.ok(kf.vx > 3.0);
});

test("trackPuckSequence tracks a moving Green Biscuit and supports bidirectional one-tap re-lock", () => {
  const W = 120, H = 90, N = 20;
  const framesRgba = [];
  const poses = [];
  const trueXs = [];

  for (let i = 0; i < N; i++) {
    const buf = new Uint8ClampedArray(W * H * 4);
    // Neutral asphalt gray background
    for (let p = 0; p < buf.length; p += 4) {
      buf[p] = 110; buf[p + 1] = 112; buf[p + 2] = 115; buf[p + 3] = 255;
    }
    // Paint moving neon-green biscuit (8x6 blob) in foot ROI
    const px = Math.round(35 + i * 2.5);
    const py = 72;
    trueXs.push(px);
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const idx = ((py + dy) * W + (px + dx)) * 4;
        buf[idx] = 45; buf[idx + 1] = 225; buf[idx + 2] = 85;
      }
    }
    framesRgba.push(buf);
    poses.push({
      l_hip: [50, 42], r_hip: [70, 42],
      l_knee: [46, 56], r_knee: [74, 56],
      l_ankle: [44, 68], r_ankle: [76, 68],
      l_wrist: [42, 34], r_wrist: [72, 46],
    });
  }

  const autoTracks = trackPuckSequence(framesRgba, W, H, poses, { surfacePreset: "inline_green" });
  assert.equal(autoTracks.length, N);
  const midErr = Math.abs(autoTracks[10][0] - trueXs[10]);
  assert.ok(midErr < 6, `Expected mid tracking error < 6px, got ${midErr}`);

  // Test bidirectional one-tap re-lock from middle frame using sampled HSV
  const customHsv = rgbToHsv(45, 225, 85);
  const relocked = trackPuckSequence(framesRgba, W, H, poses, {
    surfacePreset: "auto",
    tapSeed: { frameIdx: 10, x: trueXs[10], y: 72, hsv: customHsv },
  });
  assert.ok(Math.abs(relocked[2][0] - trueXs[2]) < 7);
  assert.ok(Math.abs(relocked[18][0] - trueXs[18]) < 7);
});

test("autoDetectClipAttributes and detectActiveRange identify front/side and active motion", () => {
  // Side view: narrow shoulder width relative to torso length
  const sidePoses = Array.from({ length: 40 }, (_, i) => ({
    l_shoulder: [100, 50], r_shoulder: [108, 50],
    l_hip: [100, 130], r_hip: [106, 130],
    l_wrist: [120, 80], r_wrist: [130, 100],
    l_ankle: [90 + (i >= 10 && i <= 30 ? Math.sin(i) * 20 : 0), 210],
    r_ankle: [110, 210],
  }));
  const attr = autoDetectClipAttributes(sidePoses, []);
  assert.equal(attr.camera_angle, "side");
  assert.equal(attr.technique, "forward_stride");
  assert.equal(attr.handedness, "right");

  const range = detectActiveRange(sidePoses, [], 30);
  assert.ok(range.startIdx <= 10 && range.endIdx >= 25);
});

test("normalizeAndComputeMetrics + DTW + compareWithReference work against bundled Pro templates", () => {
  const proHandling = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "templates/pro/pro_handling_front_01.json"), "utf8")
  );
  assert.equal(proHandling.meta.scale_unit, "torso_length");
  assert.equal(proHandling.frames.length, 120);

  // Build 90-frame synthetic clip and compare with 120-frame pro template
  const posePx = [];
  const puckPx = [];
  for (let i = 0; i < 90; i++) {
    const osc = Math.sin((2 * Math.PI * 1.2 * i) / 30);
    posePx.push({
      nose: [120, 42], l_ear: [112, 34], r_ear: [128, 34],
      l_shoulder: [98, 60], r_shoulder: [142, 60],
      l_wrist: [95 + 10 * osc, 95], r_wrist: [140 + 12 * osc, 118],
      l_hip: [108, 120], r_hip: [132, 120],
      l_knee: [100, 160], r_knee: [140, 160],
      l_ankle: [104, 198], r_ankle: [136, 198],
    });
    puckPx.push([120 + 28 * osc, 204, 0.9]);
  }

  const { frames, summary } = normalizeAndComputeMetrics(posePx, [], puckPx, { fps: 30, mirrorX: false });
  assert.equal(frames.length, 90);
  assert.ok(summary.avg_knee_angle > 100 && summary.avg_knee_angle < 175);
  assert.ok(summary.puck_zone_width > 0.5);

  const cmp = compareWithReference(frames, summary, proHandling, "stickhandling");
  assert.equal(cmp.dtw_align_map.length, 90);
  assert.ok(cmp.dtw_align_map[0] <= cmp.dtw_align_map[89]);
  assert.ok(cmp.diffs.length >= 3);
});
