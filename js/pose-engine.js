/**
 * MediaPipe Pose Landmarker (JS/WASM + WebGL/WebGPU) engine with iOS Safari memory safeguards:
 * - Downscales inference canvas to 480px long edge (pose) & 240px (puck tracking buffer)
 * - Decimates analysis to 30fps equivalent (max 20s clip -> <= 600 frames)
 * - Lightweight stick estimation: wrist vector extension + directional edge contrast search
 */

const MEDIAPIPE_VERSION = "0.10.18";
const VISION_BUNDLE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/vision_bundle.mjs`;
const VISION_WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;
const POSE_MODEL_URLS = [
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
  "https://huggingface.co/litert-community/MediaPipe-PoseLandmarker-Lite/resolve/main/pose_landmarker_lite.task",
];

// MediaPipe 33-point landmark indices matching Route B canonical names
const MP_LANDMARK_MAP = {
  0: "nose",
  2: "l_eye",
  5: "r_eye",
  7: "l_ear",
  8: "r_ear",
  11: "l_shoulder",
  12: "r_shoulder",
  13: "l_elbow",
  14: "r_elbow",
  15: "l_wrist",
  16: "r_wrist",
  23: "l_hip",
  24: "r_hip",
  25: "l_knee",
  26: "r_knee",
  27: "l_ankle",
  28: "r_ankle",
  29: "l_heel",
  30: "r_heel",
  31: "l_foot",
  32: "r_foot",
};

let landmarkerPromise = null;

/**
 * Initialize MediaPipe PoseLandmarker once (GPU WebGL/WebGPU first, CPU fallback).
 */
export async function getPoseLandmarker(onStatus) {
  if (landmarkerPromise) return landmarkerPromise;

  landmarkerPromise = (async () => {
    onStatus?.("MediaPipe 骨格モデルを読み込み中...", 0.06);
    const vision = await import(VISION_BUNDLE_URL);
    const fileset = await vision.FilesetResolver.forVisionTasks(VISION_WASM_URL);

    let lastErr = null;
    for (const modelUrl of POSE_MODEL_URLS) {
      for (const delegate of ["GPU", "CPU"]) {
        try {
          const lm = await vision.PoseLandmarker.createFromOptions(fileset, {
            baseOptions: {
              modelAssetPath: modelUrl,
              delegate,
            },
            runningMode: "VIDEO",
            numPoses: 1,
            minPoseDetectionConfidence: 0.45,
            minPosePresenceConfidence: 0.45,
            minTrackingConfidence: 0.45,
          });
          return lm;
        } catch (err) {
          lastErr = err;
        }
      }
    }
    landmarkerPromise = null;
    throw new Error(`MediaPipe Pose の初期化に失敗しました: ${lastErr?.message || lastErr}`);
  })();

  return landmarkerPromise;
}

/**
 * Lightweight stick shaft & blade estimator using wrist vector extension + perpendicular edge search.
 * Avoids heavy neural networks while adapting to real shaft angle on every frame (<0.5ms/frame).
 */
export function estimateStickFromPoseAndEdges(posePx, rgba, width, height) {
  if (!posePx || !posePx.l_wrist || !posePx.r_wrist) return {};

  const lw = posePx.l_wrist;
  const rw = posePx.r_wrist;
  // Higher wrist (smaller Y) is top hand; lower wrist is bottom hand
  const topHand = lw[1] <= rw[1] ? lw : rw;
  const botHand = lw[1] <= rw[1] ? rw : lw;

  let dx = botHand[0] - topHand[0];
  let dy = botHand[1] - topHand[1];
  const handDist = Math.hypot(dx, dy);
  if (handDist < 4) return {};
  dx /= handDist;
  dy /= handDist;

  // Estimate torso length to determine realistic stick reach to ground/ice
  const lHip = posePx.l_hip, rHip = posePx.r_hip;
  const lSh = posePx.l_shoulder, rSh = posePx.r_shoulder;
  let torso = height * 0.24;
  if (lHip && rHip && lSh && rSh) {
    torso = Math.max(24, Math.hypot(
      0.5 * (lSh[0] + rSh[0]) - 0.5 * (lHip[0] + rHip[0]),
      0.5 * (lSh[1] + rSh[1]) - 0.5 * (lHip[1] + rHip[1])
    ));
  }

  // Target floor Y near feet/ankles
  const footY = Math.max(
    posePx.l_foot?.[1] ?? 0,
    posePx.r_foot?.[1] ?? 0,
    posePx.l_ankle?.[1] ?? 0,
    posePx.r_ankle?.[1] ?? 0,
    botHand[1] + torso * 0.9
  );

  // Sweep candidate ray angles (-18 to +18 deg) around wrist-to-wrist direction and score edge contrast
  const baseAngle = Math.atan2(dy, dx);
  const rayLen = Math.max(torso * 1.15, Math.min(torso * 2.2, (footY - botHand[1]) / Math.max(0.35, Math.abs(dy))));

  const luma = (x, y) => {
    const ix = Math.max(0, Math.min(width - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(height - 1, Math.round(y)));
    const idx = (iy * width + ix) * 4;
    return 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
  };

  let bestAngle = baseAngle;
  let bestScore = -1;

  for (let deg = -18; deg <= 18; deg += 3) {
    const ang = baseAngle + (deg * Math.PI) / 180;
    const ux = Math.cos(ang);
    const uy = Math.sin(ang);
    if (uy < 0.2) continue; // Stick shaft points downward toward ice/floor
    const nx = -uy;
    const ny = ux;

    let edgeSum = 0;
    const samples = 14;
    for (let s = 2; s <= samples; s++) {
      const dist = (rayLen * s) / samples;
      const sx = botHand[0] + ux * dist;
      const sy = botHand[1] + uy * dist;
      if (sx < 3 || sx >= width - 3 || sy < 3 || sy >= height - 3) continue;
      // Perpendicular contrast (shaft against lighter ice/asphalt or darker background)
      const cCenter = luma(sx, sy);
      const cLeft = luma(sx + nx * 3, sy + ny * 3);
      const cRight = luma(sx - nx * 3, sy - ny * 3);
      edgeSum += Math.abs(cLeft - cCenter) + Math.abs(cRight - cCenter);
    }
    // Slight Gaussian prior favoring close alignment to wrist-to-wrist axis
    const prior = Math.exp(-(deg * deg) / (2 * 14 * 14));
    const score = edgeSum * (0.65 + 0.35 * prior);
    if (score > bestScore) {
      bestScore = score;
      bestAngle = ang;
    }
  }

  const fx = Math.cos(bestAngle);
  const fy = Math.sin(bestAngle);
  // Extend ray down to floor/ice level (clamped to realistic stick shaft length)
  const reachToFloor = fy > 0.25 ? (footY - botHand[1]) / fy : rayLen;
  const shaftLen = Math.max(torso * 0.75, Math.min(torso * 1.95, reachToFloor));

  const stickTop = [
    topHand[0] - fx * (torso * 0.08),
    topHand[1] - fy * (torso * 0.08),
  ];
  const bladeHeel = [
    Math.max(0, Math.min(width - 1, botHand[0] + fx * shaftLen)),
    Math.max(0, Math.min(height - 1, botHand[1] + fy * shaftLen)),
  ];
  const stickMid = [
    0.5 * (stickTop[0] + bladeHeel[0]),
    0.5 * (stickTop[1] + bladeHeel[1]),
  ];
  // Blade extends roughly horizontally along the floor in the direction of the shaft's horizontal lean
  const bladeDir = fx >= 0 ? 1 : -1;
  const bladeToe = [
    Math.max(0, Math.min(width - 1, bladeHeel[0] + bladeDir * torso * 0.24)),
    Math.min(height - 1, bladeHeel[1] + torso * 0.03),
  ];

  return {
    stick_top: stickTop,
    stick_mid: stickMid,
    blade_heel: bladeHeel,
    blade_toe: bladeToe,
  };
}

/**
 * Simple 1D exponential zero-phase smoother for pose jitter removal on mobile.
 */
function smoothPoseTracks(rawPoseFrames) {
  const n = rawPoseFrames.length;
  if (n < 3) return rawPoseFrames;

  const joints = new Set();
  rawPoseFrames.forEach(f => Object.keys(f).forEach(k => joints.add(k)));

  const out = Array.from({ length: n }, () => ({}));
  const alpha = 0.42;

  for (const joint of joints) {
    const xs = new Float64Array(n).fill(NaN);
    const ys = new Float64Array(n).fill(NaN);
    const vs = new Float64Array(n).fill(0);

    for (let i = 0; i < n; i++) {
      const pt = rawPoseFrames[i][joint];
      if (pt) {
        vs[i] = pt[2] ?? 1;
        if (vs[i] >= 0.45) {
          xs[i] = pt[0];
          ys[i] = pt[1];
        }
      }
    }

    // Linear interpolate low-visibility gaps
    const valid = [];
    for (let i = 0; i < n; i++) if (Number.isFinite(xs[i])) valid.push(i);
    if (!valid.length) continue;

    for (let i = 0; i < n; i++) {
      if (Number.isFinite(xs[i])) continue;
      let prev = valid[0], next = valid[valid.length - 1];
      for (const vi of valid) {
        if (vi < i) prev = vi;
        if (vi > i) { next = vi; break; }
      }
      if (i <= prev) { xs[i] = xs[prev]; ys[i] = ys[prev]; }
      else if (i >= next) { xs[i] = xs[next]; ys[i] = ys[next]; }
      else {
        const r = (i - prev) / (next - prev);
        xs[i] = xs[prev] + (xs[next] - xs[prev]) * r;
        ys[i] = ys[prev] + (ys[next] - ys[prev]) * r;
      }
    }

    // Forward-backward EMA (zero-phase smoothing)
    const smooth1d = (arr) => {
      const f = new Float64Array(n);
      f[0] = arr[0];
      for (let i = 1; i < n; i++) f[i] = alpha * arr[i] + (1 - alpha) * f[i - 1];
      const b = new Float64Array(n);
      b[n - 1] = f[n - 1];
      for (let i = n - 2; i >= 0; i--) b[i] = alpha * f[i] + (1 - alpha) * b[i + 1];
      return b;
    };

    const sxs = smooth1d(xs);
    const sys = smooth1d(ys);
    for (let i = 0; i < n; i++) {
      out[i][joint] = [sxs[i], sys[i], vs[i]];
    }
  }
  return out;
}

function seekVideo(videoEl, timeSec) {
  return new Promise((resolve) => {
    const onSeeked = () => {
      videoEl.removeEventListener("seeked", onSeeked);
      resolve();
    };
    videoEl.addEventListener("seeked", onSeeked, { once: true });
    videoEl.currentTime = timeSec;
  });
}

/**
 * Decode a local video file at 30fps equivalent (capped at 20s), downscaled to 480px long edge,
 * run MediaPipe Pose + lightweight stick estimation, and return compact buffers for the Web Worker.
 */
export async function extractPoseAndFramesFromVideo(videoFile, options = {}, onProgress) {
  const targetFps = options.targetFps || 30;
  const maxDurationSec = options.maxDurationSec || 20;
  const poseLongEdge = options.poseLongEdge || 480;
  const puckLongEdge = options.puckLongEdge || 240;

  const landmarker = await getPoseLandmarker(onProgress);

  const videoUrl = URL.createObjectURL(videoFile);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = videoUrl;

  await new Promise((resolve, reject) => {
    video.onloadedmetadata = () => resolve();
    video.onerror = () => reject(new Error("動画の読み込みに失敗しました（対応形式: MP4 / MOV / WebM）"));
  });

  const srcW = video.videoWidth || 640;
  const srcH = video.videoHeight || 360;
  const duration = Math.min(maxDurationSec, Number.isFinite(video.duration) ? video.duration : 10);
  const totalSamples = Math.max(10, Math.min(600, Math.floor(duration * targetFps)));

  // Downscale dimensions (keep even integers)
  const poseScale = Math.min(1, poseLongEdge / Math.max(srcW, srcH));
  const pw = Math.max(64, Math.round((srcW * poseScale) / 2) * 2);
  const ph = Math.max(64, Math.round((srcH * poseScale) / 2) * 2);

  const puckScale = Math.min(1, puckLongEdge / Math.max(srcW, srcH));
  const kw = Math.max(48, Math.round((srcW * puckScale) / 2) * 2);
  const kh = Math.max(48, Math.round((srcH * puckScale) / 2) * 2);
  const poseToPuckX = kw / pw;
  const poseToPuckY = kh / ph;

  const poseCanvas = document.createElement("canvas");
  poseCanvas.width = pw;
  poseCanvas.height = ph;
  const poseCtx = poseCanvas.getContext("2d", { willReadFrequently: true });

  const puckCanvas = document.createElement("canvas");
  puckCanvas.width = kw;
  puckCanvas.height = kh;
  const puckCtx = puckCanvas.getContext("2d", { willReadFrequently: true });

  const rawPoseFrames = [];
  const stickFramesPx = [];
  const puckBuffers = [];

  // Strictly monotonic timestamp in ms for MediaPipe VIDEO mode
  let lastTsMs = -1;

  for (let i = 0; i < totalSamples; i++) {
    const t = Math.min(Math.max(0, duration - 0.01), i / targetFps);
    await seekVideo(video, t);

    poseCtx.drawImage(video, 0, 0, pw, ph);
    puckCtx.drawImage(poseCanvas, 0, 0, kw, kh);

    const poseImg = poseCtx.getImageData(0, 0, pw, ph);
    const puckImg = puckCtx.getImageData(0, 0, kw, kh);
    puckBuffers.push(puckImg.data.buffer);

    let tsMs = Math.round(i * (1000 / targetFps));
    if (tsMs <= lastTsMs) tsMs = lastTsMs + 1;
    lastTsMs = tsMs;

    const res = landmarker.detectForVideo(poseCanvas, tsMs);
    const framePose = {};
    if (res.landmarks && res.landmarks.length > 0) {
      const lms = res.landmarks[0];
      for (const [idxStr, name] of Object.entries(MP_LANDMARK_MAP)) {
        const lm = lms[Number(idxStr)];
        if (lm) {
          // Store in puck-buffer coordinate space so Worker puck tracking & pose share 1 coordinate space
          framePose[name] = [
            lm.x * pw * poseToPuckX,
            lm.y * ph * poseToPuckY,
            lm.visibility ?? 1.0,
          ];
        }
      }
    }
    rawPoseFrames.push(framePose);

    // Lightweight stick shaft edge search on the 480px pose canvas, then scale to puck space
    const pose480 = {};
    for (const [k, v] of Object.entries(framePose)) {
      pose480[k] = [v[0] / poseToPuckX, v[1] / poseToPuckY, v[2]];
    }
    const stick480 = estimateStickFromPoseAndEdges(pose480, poseImg.data, pw, ph);
    const stickScaled = {};
    for (const [k, pt] of Object.entries(stick480)) {
      stickScaled[k] = [pt[0] * poseToPuckX, pt[1] * poseToPuckY];
    }
    stickFramesPx.push(stickScaled);

    if (i % 4 === 0 || i === totalSamples - 1) {
      const pct = 0.12 + ((i + 1) / totalSamples) * 0.62;
      onProgress?.(`骨格33点 & スティック解析中 (${i + 1}/${totalSamples}f)...`, pct);
      // Yield to browser paint loop so progress bar animates smoothly on mobile
      await new Promise(r => setTimeout(r, 0));
    }
  }

  URL.revokeObjectURL(videoUrl);
  const smoothedPose = smoothPoseTracks(rawPoseFrames);

  return {
    poseFramesPx: smoothedPose,
    stickFramesPx,
    framesBuffers: puckBuffers,
    width: kw,
    height: kh,
    fps: targetFps,
    sourceWidth: srcW,
    sourceHeight: srcH,
  };
}
