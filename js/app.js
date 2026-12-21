/**
 * Main UI controller for Hockey Motion 1-Tap Mobile PWA.
 * Coordinates:
 * - Bundled Pro template loading (~30-110KB compact Route-B-compatible JSON)
 * - 1-tap local video ingestion -> MediaPipe Pose + Web Worker HSV/Kalman/DTW pipeline
 * - Overlay (video + pelvis-aligned pro overlay) & Side-by-Side playback
 * - One-tap Puck HSV Re-Lock directly on the video stage
 * - 3-tab mobile UI (Summary, Waveform Chart, IndexedDB Practice Logs & Past-Self comparison)
 */
import {
  autoDetectClipAttributes,
  compareWithReference,
  detectActiveRange,
  normalizeAndComputeMetrics,
  rgbToHsv,
  trackPuckSequence,
} from "./analysis-core.js";
import { deletePracticeLog, listPracticeLogs, savePracticeLog } from "./db.js";
import { buildDemoClip } from "./demo-data.js";
import { extractPoseAndFramesFromVideo } from "./pose-engine.js";

const SKELETON_EDGES = [
  ["l_shoulder", "r_shoulder"], ["l_shoulder", "l_hip"], ["r_shoulder", "r_hip"], ["l_hip", "r_hip"],
  ["l_shoulder", "l_elbow"], ["l_elbow", "l_wrist"], ["r_shoulder", "r_elbow"], ["r_elbow", "r_wrist"],
  ["l_hip", "l_knee"], ["l_knee", "l_ankle"], ["l_ankle", "l_foot"],
  ["r_hip", "r_knee"], ["r_knee", "r_ankle"], ["r_ankle", "r_foot"],
  ["l_ear", "l_eye"], ["l_eye", "nose"], ["nose", "r_eye"], ["r_eye", "r_ear"],
];
const STICK_EDGES = [
  ["stick_top", "stick_mid"], ["stick_mid", "blade_heel"], ["blade_heel", "blade_toe"],
];

const state = {
  proTemplates: {},
  activeRef: null,        // Currently compared Pro template OR Past Self log
  activeRefName: "プロ",
  mineData: null,
  mineVideoUrl: null,
  surfacePreset: "auto",
  selectedTemplateKey: "auto",
  mode: "overlay",        // overlay | sidebyside
  chartMetric: "knee",
  frame: 0,
  playing: false,
  speed: 0.5,
  dtwSync: true,
  manualOffset: 0,
  relockMode: false,
  layers: { mine: true, pro: true, trail: true },
  lastTickMs: 0,
  frameAccum: 0,
  worker: null,
  workerBroken: false,
  workerReqId: 0,
  workerResolvers: new Map(),
  // Fallback cache if Web Worker is unavailable
  fallbackFramesRgba: [],
  fallbackMeta: null,
};

const el = {
  videoInput: document.getElementById("video-file-input"),
  proJsonInput: document.getElementById("pro-json-input"),
  proSelect: document.getElementById("pro-select"),
  offlineStatus: document.getElementById("offline-status"),

  videoOverlay: document.getElementById("video-overlay"),
  canvasOverlay: document.getElementById("canvas-overlay"),
  videoSbs: document.getElementById("video-sbs"),
  canvasSbsMine: document.getElementById("canvas-sbs-mine"),
  canvasSbsPro: document.getElementById("canvas-sbs-pro"),
  viewOverlay: document.getElementById("view-overlay"),
  viewSbs: document.getElementById("view-sidebyside"),

  refBadgeLabel: document.getElementById("ref-badge-label"),
  sbsProLabel: document.getElementById("sbs-pro-label"),
  sbsMineF: document.getElementById("sbs-mine-f"),
  sbsProF: document.getElementById("sbs-pro-f"),
  hudKnee: document.getElementById("hud-knee"),
  hudLean: document.getElementById("hud-lean"),
  hudHead: document.getElementById("hud-head-badge"),

  btnRelockMode: document.getElementById("btn-relock-mode"),
  relockBanner: document.getElementById("relock-banner"),
  progressOverlay: document.getElementById("progress-overlay"),
  progressStage: document.getElementById("progress-stage"),
  progressFill: document.getElementById("progress-bar-fill"),

  frameSlider: document.getElementById("frame-slider"),
  scrubberMarkers: document.getElementById("scrubber-markers"),
  btnPlay: document.getElementById("btn-play"),
  btnDtw: document.getElementById("btn-dtw"),
  tcFrame: document.getElementById("tc-frame"),
  tcTotal: document.getElementById("tc-total"),

  autoMetaBar: document.getElementById("auto-meta-bar"),
  demoBar: document.getElementById("demo-bar"),
  kpiGrid: document.getElementById("kpi-grid"),
  diffList: document.getElementById("diff-list"),

  chartCanvas: document.getElementById("metric-chart"),
  chartReadout: document.getElementById("chart-readout"),
  offsetSlider: document.getElementById("offset-slider"),
  offsetVal: document.getElementById("offset-val"),

  logList: document.getElementById("log-list"),
  logCountPill: document.getElementById("log-count-pill"),
  toast: document.getElementById("toast"),
};

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.toast.classList.remove("show"), 2600);
}

function setProgress(stage, ratio, visible = true) {
  el.progressOverlay.hidden = !visible;
  if (visible) {
    el.progressStage.textContent = stage;
    el.progressFill.style.width = `${Math.max(4, Math.min(100, Math.round(ratio * 100)))}%`;
  }
}

/* ============================================================
   1. Web Worker Bridge (with transparent main-thread fallback)
   ============================================================ */
function runAnalysisSyncFallback(type, payload) {
  if (type === "RECOMPARE") {
    const { mineResult, proTemplate } = payload;
    const comparison = compareWithReference(
      mineResult.frames,
      mineResult.summary,
      proTemplate,
      mineResult.meta?.technique || "stickhandling"
    );
    return { type: "RECOMPARE_RESULT", comparison };
  }

  if (type === "ANALYZE_FULL") {
    const {
      framesBuffers, width, height, poseFramesPx, stickFramesPx,
      fps, surfacePreset, proTemplates, selectedTemplateKey, autoTrim, clipId,
    } = payload;
    const framesRgba = framesBuffers.map(b => new Uint8ClampedArray(b));
    state.fallbackFramesRgba = framesRgba;
    state.fallbackMeta = { width, height, poseFramesPx, stickFramesPx, fps };

    const puckTracksPx = trackPuckSequence(framesRgba, width, height, poseFramesPx, { surfacePreset });
    const autoAttr = autoDetectClipAttributes(poseFramesPx, puckTracksPx);
    const range = autoTrim
      ? detectActiveRange(poseFramesPx, puckTracksPx, fps)
      : { startIdx: 0, endIdx: Math.max(0, poseFramesPx.length - 1) };

    const tech = selectedTemplateKey === "auto" ? autoAttr.technique : selectedTemplateKey;
    const proTemplate = proTemplates[tech] || proTemplates.stickhandling || Object.values(proTemplates)[0];
    const mirrorX = autoAttr.handedness !== (proTemplate?.meta?.handedness || "right");

    const { frames, summary } = normalizeAndComputeMetrics(
      poseFramesPx.slice(range.startIdx, range.endIdx + 1),
      stickFramesPx.slice(range.startIdx, range.endIdx + 1),
      puckTracksPx.slice(range.startIdx, range.endIdx + 1),
      { fps, mirrorX }
    );
    frames.forEach((f, idx) => { f.video_t = Number(((range.startIdx + idx) / fps).toFixed(3)); });
    const comparison = compareWithReference(frames, summary, proTemplate, tech);
    return {
      type: "RESULT",
      selectedTech: tech,
      autoAttr,
      result: {
        meta: {
          clip_id: clipId || `clip_${Date.now()}`,
          surface: surfacePreset === "ice_black" ? "ice" : "inline",
          surface_preset: surfacePreset,
          technique: tech,
          camera_angle: autoAttr.camera_angle,
          handedness: autoAttr.handedness,
          mirrored: mirrorX,
          fps,
          frame_count: frames.length,
          trim_start_frame: range.startIdx,
          trim_end_frame: range.endIdx,
          video_width: width,
          video_height: height,
          scale_unit: "torso_length",
          format_version: "route-ab-shared-v1",
          created_at: new Date().toISOString(),
        },
        summary,
        frames,
        comparison,
      },
    };
  }

  if (type === "RELOCK_PUCK") {
    const { tapSeed, existingResult, proTemplate } = payload;
    const fm = state.fallbackMeta;
    if (!fm || !state.fallbackFramesRgba.length) {
      throw new Error("動画フレームキャッシュがありません。動画を再選択してください。");
    }
    const trimStart = existingResult.meta?.trim_start_frame || 0;
    const trimEnd = existingResult.meta?.trim_end_frame ?? fm.poseFramesPx.length - 1;
    const puckTracksPx = trackPuckSequence(
      state.fallbackFramesRgba, fm.width, fm.height, fm.poseFramesPx,
      {
        surfacePreset: existingResult.meta?.surface_preset || "auto",
        tapSeed: { ...tapSeed, frameIdx: Math.max(0, Math.min(state.fallbackFramesRgba.length - 1, trimStart + tapSeed.frameIdx)) },
      }
    );
    const { frames, summary } = normalizeAndComputeMetrics(
      fm.poseFramesPx.slice(trimStart, trimEnd + 1),
      fm.stickFramesPx.slice(trimStart, trimEnd + 1),
      puckTracksPx.slice(trimStart, trimEnd + 1),
      { fps: fm.fps, mirrorX: Boolean(existingResult.meta?.mirrored) }
    );
    frames.forEach((f, idx) => { f.video_t = Number(((trimStart + idx) / fm.fps).toFixed(3)); });
    const comparison = compareWithReference(frames, summary, proTemplate, existingResult.meta?.technique || "stickhandling");
    return { type: "RELOCK_RESULT", result: { ...existingResult, summary, frames, comparison } };
  }

  throw new Error(`Unknown worker command: ${type}`);
}

function initWorker() {
  if (state.workerBroken || typeof Worker === "undefined") return null;
  if (state.worker) return state.worker;
  try {
    const workerUrl = new URL("../workers/analyzer-worker.js", import.meta.url);
    const w = new Worker(workerUrl, { type: "module" });
    w.onmessage = (e) => {
      const { id, type, stage, progress, error } = e.data;
      if (type === "PROGRESS") {
        setProgress(stage, progress, true);
        return;
      }
      const pending = state.workerResolvers.get(id);
      if (!pending) return;
      state.workerResolvers.delete(id);
      if (type === "ERROR") pending.reject(new Error(error));
      else pending.resolve(e.data);
    };
    w.onerror = () => {
      // Gracefully switch to main-thread fallback and fulfill all pending requests
      state.workerBroken = true;
      state.worker = null;
      try { w.terminate(); } catch {}
      for (const [id, pending] of state.workerResolvers.entries()) {
        state.workerResolvers.delete(id);
        try {
          pending.resolve(runAnalysisSyncFallback(pending.type, pending.payload));
        } catch (err) {
          pending.reject(err);
        }
      }
    };
    state.worker = w;
    return w;
  } catch {
    state.workerBroken = true;
    return null;
  }
}

function callWorker(type, payload, transferables = []) {
  // Fast lightweight re-comparison (~2ms) can run immediately in-thread or via Worker
  if (type === "RECOMPARE") {
    return Promise.resolve(runAnalysisSyncFallback(type, payload));
  }
  const w = initWorker();
  if (!w) {
    return Promise.resolve(runAnalysisSyncFallback(type, payload));
  }
  const id = ++state.workerReqId;
  return new Promise((resolve, reject) => {
    state.workerResolvers.set(id, { resolve, reject, type, payload });
    try {
      w.postMessage({ id, type, payload }, transferables);
    } catch {
      state.workerResolvers.delete(id);
      state.workerBroken = true;
      try { resolve(runAnalysisSyncFallback(type, payload)); }
      catch (err) { reject(err); }
    }
  });
}

/* ============================================================
   2. Load Bundled Compact Pro Templates (Route B Compatible)
   ============================================================ */
async function loadBundledTemplates() {
  const entries = [
    ["stickhandling", "./templates/pro/pro_handling_front_01.json"],
    ["forward_stride", "./templates/pro/pro_stride_side_01.json"],
    ["crossover", "./templates/pro/pro_crossover_front_01.json"],
  ];
  await Promise.all(
    entries.map(async ([key, url]) => {
      try {
        const res = await fetch(url);
        if (res.ok) state.proTemplates[key] = await res.json();
      } catch {
        // Offline before SW activation -> handled gracefully
      }
    })
  );
}

/* ============================================================
   3. 1-Tap Local Video Analysis Pipeline
   ============================================================ */
async function handleVideoSelected(file) {
  if (!file) return;
  setPlaying(false);
  setRelockMode(false);
  setProgress("動画を読み込み中...", 0.04, true);

  try {
    // Attach original high-res video directly to playback elements
    if (state.mineVideoUrl) URL.revokeObjectURL(state.mineVideoUrl);
    state.mineVideoUrl = URL.createObjectURL(file);
    el.videoOverlay.src = state.mineVideoUrl;
    el.videoOverlay.hidden = false;
    el.videoSbs.src = state.mineVideoUrl;
    el.videoSbs.hidden = false;

    const extracted = await extractPoseAndFramesFromVideo(
      file,
      { targetFps: 30, maxDurationSec: 20, poseLongEdge: 480, puckLongEdge: 240 },
      (stage, pct) => setProgress(stage, pct, true)
    );

    const workerRes = await callWorker(
      "ANALYZE_FULL",
      {
        framesBuffers: extracted.framesBuffers,
        width: extracted.width,
        height: extracted.height,
        poseFramesPx: extracted.poseFramesPx,
        stickFramesPx: extracted.stickFramesPx,
        fps: extracted.fps,
        surfacePreset: state.surfacePreset,
        proTemplates: state.proTemplates,
        selectedTemplateKey: state.selectedTemplateKey,
        autoTrim: true,
        clipId: `clip_${Date.now()}`,
      },
      extracted.framesBuffers // Zero-copy transfer to Web Worker
    );

    const result = workerRes.result;
    const tech = workerRes.selectedTech;
    state.mineData = result;
    state.activeRef = state.proTemplates[tech] || state.proTemplates.stickhandling;
    state.activeRefName = "プロ";
    state.frame = 0;
    state.manualOffset = 0;
    el.offsetSlider.value = "0";
    el.offsetVal.textContent = "0f";

    // Automatically save compact JSON to IndexedDB Practice Log
    try {
      await savePracticeLog(result);
      await refreshLogsUI();
    } catch {
      // Ignore private-browsing IndexedDB quota issues
    }

    el.demoBar.hidden = true;
    renderSummaryAndFeedback();
    renderFrame();
    showToast(`解析完了 (${result.frames.length}フレーム・ローカル保存済み)`);
  } catch (err) {
    console.error(err);
    showToast(`解析エラー: ${err.message}`);
  } finally {
    setProgress("", 0, false);
  }
}

/* ============================================================
   4. One-Tap Puck HSV Re-Lock Recovery
   ============================================================ */
function setRelockMode(enabled) {
  state.relockMode = enabled;
  el.btnRelockMode.classList.toggle("alert-active", enabled);
  el.relockBanner.hidden = !enabled;
  el.viewOverlay.classList.toggle("relock-cursor", enabled);
}

async function handleCanvasTapForRelock(event) {
  if (!state.relockMode) return;
  if (!state.mineData || state.mineData.meta?.is_demo || el.videoOverlay.hidden) {
    showToast("パック補正は自分の動画を解析した後に利用できます");
    setRelockMode(false);
    return;
  }

  const rect = el.canvasOverlay.getBoundingClientRect();
  const tapX = event.clientX - rect.left;
  const tapY = event.clientY - rect.top;

  // Map tap position onto letterboxed video coordinate space -> worker buffer space
  const vw = el.videoOverlay.videoWidth;
  const vh = el.videoOverlay.videoHeight;
  if (!vw || !vh) return;

  const scale = Math.min(rect.width / vw, rect.height / vh);
  const offX = (rect.width - vw * scale) * 0.5;
  const offY = (rect.height - vh * scale) * 0.5;
  const vx = (tapX - offX) / scale;
  const vy = (tapY - offY) / scale;
  if (vx < 0 || vy < 0 || vx > vw || vy > vh) return;

  // Sample average RGB in a 5x5 patch around tapped pixel on a scratch canvas
  const sampleCanvas = document.createElement("canvas");
  sampleCanvas.width = 16;
  sampleCanvas.height = 16;
  const sctx = sampleCanvas.getContext("2d");
  sctx.drawImage(el.videoOverlay, Math.max(0, vx - 8), Math.max(0, vy - 8), 16, 16, 0, 0, 16, 16);
  const patch = sctx.getImageData(6, 6, 4, 4).data;
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < patch.length; i += 4) { r += patch[i]; g += patch[i + 1]; b += patch[i + 2]; }
  const count = patch.length / 4;
  const hsv = rgbToHsv(r / count, g / count, b / count);

  const kw = state.mineData.meta.video_width || 240;
  const kh = state.mineData.meta.video_height || 135;
  const bufX = (vx / vw) * kw;
  const bufY = (vy / vh) * kh;

  setRelockMode(false);
  setProgress("タップしたパック色で再追跡中...", 0.65, true);
  try {
    const res = await callWorker("RELOCK_PUCK", {
      tapSeed: { frameIdx: state.frame, x: bufX, y: bufY, hsv },
      existingResult: state.mineData,
      proTemplate: state.activeRef,
    });
    state.mineData = res.result;
    renderSummaryAndFeedback();
    renderFrame();
    showToast("パックの色と位置を再ロックしました");
  } catch (err) {
    showToast(`再ロック失敗: ${err.message}`);
  } finally {
    setProgress("", 0, false);
  }
}

/* ============================================================
   5. Canvas Rendering (Overlay on Video & Normalized Stage)
   ============================================================ */
function getTotalFrames() { return state.mineData?.frames?.length || 1; }
function getFps() { return state.mineData?.meta?.fps || 30; }

function getRefFrameIdx(myIdx) {
  const refLen = state.activeRef?.frames?.length || 0;
  if (!refLen) return 0;
  const align = state.mineData?.comparison?.dtw_align_map;
  let base;
  if (state.dtwSync && align && align.length > myIdx) base = align[myIdx];
  else base = Math.round((myIdx / Math.max(1, getTotalFrames() - 1)) * (refLen - 1));
  return Math.max(0, Math.min(refLen - 1, base + state.manualOffset));
}

function fitCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: rect.width, h: rect.height };
}

function drawSkeletonAndStick(ctx, pose, tracks, toXY, color, isMine) {
  ctx.save();
  // Stick
  if (tracks) {
    ctx.strokeStyle = isMine ? "#e2e8f0" : "rgba(251, 146, 60, 0.72)";
    ctx.lineWidth = isMine ? 3.2 : 2.3;
    ctx.lineCap = "round";
    for (const [a, b] of STICK_EDGES) {
      if (tracks[a] && tracks[b]) {
        const [x1, y1] = toXY(tracks[a]);
        const [x2, y2] = toXY(tracks[b]);
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      }
    }
  }
  // Bones
  ctx.strokeStyle = color;
  ctx.lineWidth = isMine ? 3.0 : 2.2;
  ctx.lineCap = "round";
  if (!isMine) ctx.setLineDash([5, 4]);
  for (const [a, b] of SKELETON_EDGES) {
    if (pose[a] && pose[b]) {
      const [x1, y1] = toXY(pose[a]);
      const [x2, y2] = toXY(pose[b]);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    }
  }
  ctx.setLineDash([]);

  // Joints
  ctx.fillStyle = color;
  for (const [k, pt] of Object.entries(pose)) {
    if (k.includes("eye") || k.includes("ear")) continue;
    const [jx, jy] = toXY(pt);
    ctx.beginPath(); ctx.arc(jx, jy, isMine ? 3.6 : 2.7, 0, Math.PI * 2); ctx.fill();
  }

  // Puck
  if (tracks?.puck) {
    const [px, py] = toXY(tracks.puck);
    ctx.fillStyle = isMine ? "#4ade80" : "rgba(251, 146, 60, 0.85)";
    ctx.beginPath(); ctx.ellipse(px, py, 7.5, 4.5, 0, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#0b0f14"; ctx.lineWidth = 1.5; ctx.stroke();
  }
  ctx.restore();
}

function drawNormalizedCanvas(canvas, showMine, showPro) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);

  const grad = ctx.createRadialGradient(w * 0.5, h * 0.45, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
  grad.addColorStop(0, "#101722");
  grad.addColorStop(1, "#070a0f");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  const cx = w * 0.5, cy = h * 0.47;
  const unit = Math.min(w, h) * 0.25;
  const toXY = (pt) => [cx + pt[0] * unit, cy + pt[1] * unit];

  // Pelvis origin & floor reference
  ctx.strokeStyle = "rgba(148,163,184,0.16)";
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(w * 0.1, cy); ctx.lineTo(w * 0.9, cy); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx, h * 0.1); ctx.lineTo(cx, h * 0.9); ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = "rgba(148,163,184,0.22)";
  ctx.beginPath(); ctx.moveTo(w * 0.12, cy + 1.48 * unit); ctx.lineTo(w * 0.88, cy + 1.48 * unit); ctx.stroke();

  const drawTrail = (frames, endIdx, rgbaTpl) => {
    if (!state.layers.trail || !frames?.length) return;
    const start = Math.max(0, endIdx - 28);
    for (let k = start + 1; k <= endIdx; k++) {
      const p0 = frames[k - 1]?.tracks_norm?.puck;
      const p1 = frames[k]?.tracks_norm?.puck;
      if (!p0 || !p1) continue;
      const a = ((k - start) / Math.max(1, endIdx - start)) * 0.85;
      const [x0, y0] = toXY(p0), [x1, y1] = toXY(p1);
      ctx.strokeStyle = rgbaTpl.replace("A", a.toFixed(2));
      ctx.lineWidth = 1.5 + a * 2.2;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
    }
  };

  if (showPro && state.activeRef?.frames?.length) {
    const pIdx = getRefFrameIdx(state.frame);
    drawTrail(state.activeRef.frames, pIdx, "rgba(251,146,60,A)");
    const pf = state.activeRef.frames[pIdx];
    drawSkeletonAndStick(ctx, pf.pose_norm || {}, pf.tracks_norm || {}, toXY, "#fb923c", false);
  }
  if (showMine && state.mineData?.frames?.length) {
    drawTrail(state.mineData.frames, state.frame, "rgba(74,222,128,A)");
    const mf = state.mineData.frames[state.frame];
    drawSkeletonAndStick(ctx, mf.pose_norm || {}, mf.tracks_norm || {}, toXY, "#22d3ee", true);
  }
}

function drawVideoOverlayCanvas(canvas, videoEl, includeProOnPelvis) {
  if (!videoEl || videoEl.hidden || !videoEl.videoWidth || !state.mineData?.frames?.[state.frame]?.pose_px) {
    drawNormalizedCanvas(canvas, state.layers.mine, includeProOnPelvis && state.layers.pro);
    return;
  }

  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);

  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  const scale = Math.min(w / vw, h / vh);
  const offX = (w - vw * scale) * 0.5;
  const offY = (h - vh * scale) * 0.5;

  const kw = state.mineData.meta.video_width || vw;
  const kh = state.mineData.meta.video_height || vh;
  const pxToCanvas = (pt) => [
    offX + (pt[0] / kw) * vw * scale,
    offY + (pt[1] / kh) * vh * scale,
  ];

  const mf = state.mineData.frames[state.frame];

  // Project Pro normalized skeleton onto the user's real pelvis & torso scale on the video!
  if (includeProOnPelvis && state.layers.pro && state.activeRef?.frames?.length && mf.hip_px && mf.torso_px) {
    const pIdx = getRefFrameIdx(state.frame);
    const pf = state.activeRef.frames[pIdx];
    const [hx, hy] = pxToCanvas(mf.hip_px);
    const torsoCanvasPx = (mf.torso_px / kh) * vh * scale;
    const signX = state.mineData.meta?.mirrored ? -1 : 1;
    const proToCanvas = (pt) => [hx + pt[0] * torsoCanvasPx * signX, hy + pt[1] * torsoCanvasPx];

    if (state.layers.trail) {
      const start = Math.max(0, pIdx - 24);
      for (let k = start + 1; k <= pIdx; k++) {
        const p0 = state.activeRef.frames[k - 1]?.tracks_norm?.puck;
        const p1 = state.activeRef.frames[k]?.tracks_norm?.puck;
        if (!p0 || !p1) continue;
        const a = ((k - start) / Math.max(1, pIdx - start)) * 0.7;
        const [x0, y0] = proToCanvas(p0), [x1, y1] = proToCanvas(p1);
        ctx.strokeStyle = `rgba(251,146,60,${a.toFixed(2)})`;
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
      }
    }
    drawSkeletonAndStick(ctx, pf.pose_norm || {}, pf.tracks_norm || {}, proToCanvas, "#fb923c", false);
  }

  // User puck trail in pixel space
  if (state.layers.trail) {
    const start = Math.max(0, state.frame - 28);
    for (let k = start + 1; k <= state.frame; k++) {
      const p0 = state.mineData.frames[k - 1]?.tracks_px?.puck;
      const p1 = state.mineData.frames[k]?.tracks_px?.puck;
      if (!p0 || !p1) continue;
      const a = ((k - start) / Math.max(1, state.frame - start)) * 0.9;
      const [x0, y0] = pxToCanvas(p0), [x1, y1] = pxToCanvas(p1);
      ctx.strokeStyle = `rgba(74,222,128,${a.toFixed(2)})`;
      ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
    }
  }

  // User skeleton & stick
  if (state.layers.mine) {
    drawSkeletonAndStick(ctx, mf.pose_px || {}, mf.tracks_px || {}, pxToCanvas, "#22d3ee", true);
  }
}

/* ============================================================
   6. Time-Series Waveform Chart
   ============================================================ */
function metricExtractor(key) {
  switch (key) {
    case "knee":
      return {
        label: "膝屈曲角", unit: "°",
        fn: f => {
          const l = f.metrics?.l_knee_angle, r = f.metrics?.r_knee_angle;
          return l != null && r != null ? 0.5 * (l + r) : (l ?? r ?? null);
        },
      };
    case "puck_x":
      return { label: "パック左右X", unit: "", fn: f => f.tracks_norm?.puck?.[0] ?? f.metrics?.puck_x ?? null };
    case "torso_lean":
      return { label: "上体前傾角", unit: "°", fn: f => f.metrics?.torso_lean_deg ?? null };
    case "shin":
      return { label: "すね傾き", unit: "°", fn: f => f.metrics?.shin_angle_deg ?? null };
    case "head_pitch":
      return { label: "顔ピッチ角", unit: "°", threshold: 22, fn: f => f.metrics?.head_pitch_deg ?? null };
    default:
      return { label: "", unit: "", fn: () => null };
  }
}

function renderChart() {
  if (!el.chartCanvas.offsetParent) return; // Hidden tab
  const { ctx, w, h } = fitCanvas(el.chartCanvas);
  ctx.clearRect(0, 0, w, h);
  const mineFrames = state.mineData?.frames || [];
  const refFrames = state.activeRef?.frames || [];
  if (!mineFrames.length) return;

  const ext = metricExtractor(state.chartMetric);
  const mineVals = mineFrames.map(ext.fn);
  const refVals = mineFrames.map((_, i) => (refFrames.length ? ext.fn(refFrames[getRefFrameIdx(i)]) : null));
  const finite = [...mineVals, ...refVals].filter(v => v != null && Number.isFinite(v));

  if (!finite.length) {
    ctx.fillStyle = "#64748b"; ctx.font = "12px system-ui"; ctx.textAlign = "center";
    ctx.fillText("選択した指標のデータがありません", w * 0.5, h * 0.5);
    el.chartReadout.textContent = "--";
    return;
  }

  let minV = Math.min(...finite), maxV = Math.max(...finite);
  if (ext.threshold != null) { minV = Math.min(minV, 10); maxV = Math.max(maxV, 35); }
  const pad = Math.max(0.05, (maxV - minV) * 0.15);
  minV -= pad; maxV += pad;

  const padL = 38, padR = 12, padT = 14, padB = 18;
  const plotW = Math.max(10, w - padL - padR), plotH = Math.max(10, h - padT - padB);
  const xOf = (i) => padL + (i / Math.max(1, mineFrames.length - 1)) * plotW;
  const yOf = (v) => padT + (1 - (v - minV) / Math.max(1e-6, maxV - minV)) * plotH;

  ctx.strokeStyle = "rgba(255,255,255,0.07)";
  ctx.fillStyle = "#64748b";
  ctx.font = "10px ui-monospace, monospace";
  ctx.textAlign = "right";
  for (let k = 0; k <= 3; k++) {
    const val = minV + ((maxV - minV) * k) / 3;
    const y = yOf(val);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(Math.abs(val) >= 10 ? val.toFixed(0) : val.toFixed(2), padL - 5, y + 3);
  }

  if (state.chartMetric === "head_pitch") {
    ctx.fillStyle = "rgba(248,113,113,0.18)";
    mineFrames.forEach((f, i) => {
      if (f.metrics?.head_down) ctx.fillRect(xOf(i), padT, Math.max(2, plotW / mineFrames.length + 1), plotH);
    });
  }

  const drawLine = (vals, color, dashed) => {
    ctx.save();
    ctx.strokeStyle = color; ctx.lineWidth = dashed ? 1.8 : 2.3;
    if (dashed) ctx.setLineDash([4, 4]);
    ctx.beginPath();
    let started = false;
    vals.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) { started = false; return; }
      const x = xOf(i), y = yOf(v);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  };

  drawLine(refVals, "#fb923c", true);
  drawLine(mineVals, "#22d3ee", false);

  const cx = xOf(state.frame);
  ctx.strokeStyle = "rgba(241,245,249,0.75)"; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, h - padB); ctx.stroke();

  const mv = mineVals[state.frame], pv = refVals[state.frame];
  const fmt = v => v == null ? "--" : (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)) + ext.unit;
  el.chartReadout.textContent = `${ext.label}: 自分 ${fmt(mv)} / ${state.activeRefName} ${fmt(pv)}`;
}

/* ============================================================
   7. Summary, Feedback & Practice Logs UI
   ============================================================ */
function renderSummaryAndFeedback() {
  const mine = state.mineData;
  if (!mine) return;
  const m = mine.meta || {};
  const ms = mine.summary || {};
  const ps = state.activeRef?.summary || {};
  const refLabel = state.activeRefName;

  el.refBadgeLabel.textContent = `● ${refLabel}`;
  el.sbsProLabel.textContent = refLabel;

  const techJa = { stickhandling: "ハンドリング", forward_stride: "ストライド", crossover: "クロスオーバー" }[m.technique] || m.technique;
  const angleJa = { front: "正面", side: "横", back: "背面" }[m.camera_angle] || m.camera_angle;
  const handJa = m.handedness === "left" ? "左利き" : "右利き";

  const pills = [
    `自動判定: ${techJa}`,
    `アングル: ${angleJa}`,
    `${handJa}${m.mirrored ? " (自動反転)" : ""}`,
    `${m.fps || 30}fps · ${mine.frames.length}f`,
  ];
  el.autoMetaBar.innerHTML = pills.map(t => `<span class="meta-pill">${t}</span>`).join("");

  const kpis = [];
  const pushKpi = (label, v, pv, fmt) => {
    if (v == null) return;
    kpis.push({ label, val: fmt(v), ref: pv != null ? `${refLabel} ${fmt(pv)}` : "" });
  };
  pushKpi("平均 膝屈曲角", ms.avg_knee_angle, ps.avg_knee_angle, v => `${v.toFixed(1)}°`);
  if (m.technique === "stickhandling") {
    pushKpi("ルックアップ率", ms.look_up_ratio, ps.look_up_ratio, v => `${Math.round(v * 100)}%`);
    pushKpi("パック可動幅", ms.puck_zone_width, ps.puck_zone_width, v => `${v.toFixed(2)}x`);
    pushKpi("切り返しテンポ", ms.dribble_hz, ps.dribble_hz, v => `${v.toFixed(2)}Hz`);
  } else {
    pushKpi("上体前傾角", ms.avg_torso_lean_deg, ps.avg_torso_lean_deg, v => `${v.toFixed(1)}°`);
    pushKpi("すね傾き", ms.avg_shin_angle_deg, ps.avg_shin_angle_deg, v => `${v.toFixed(1)}°`);
    pushKpi("重心上下動", ms.hip_vertical_std, ps.hip_vertical_std, v => v.toFixed(3));
    if (kpis.length < 4) pushKpi("左右対称性", ms.stride_symmetry_pct, ps.stride_symmetry_pct, v => `${v.toFixed(1)}%`);
  }

  el.kpiGrid.innerHTML = kpis.slice(0, 4).map(k => `
    <div class="kpi-card">
      <div class="kpi-label">${k.label}</div>
      <div class="kpi-val tabular">${k.val}</div>
      <div class="kpi-ref tabular">${k.ref || "&nbsp;"}</div>
    </div>
  `).join("");

  const diffs = mine.comparison?.diffs || [];
  const sevJa = { critical: "要改善", warn: "注意", ok: "良好" };
  el.diffList.innerHTML = diffs.map(d => {
    const wf = Math.max(0, Math.min(mine.frames.length - 1, d.worst_frame ?? 0));
    return `
      <button type="button" class="diff-card ${d.severity || "ok"}" data-jump="${wf}">
        <div class="diff-head">
          <span class="diff-title">${d.label || d.metric}</span>
          <span class="sev-badge ${d.severity || "ok"}">${sevJa[d.severity] || "確認"}</span>
        </div>
        <div class="diff-msg">${d.message}</div>
        <div class="diff-foot tabular">
          <span>自分: ${d.mine ?? "-"} ${d.pro != null ? `/ ${refLabel}: ${d.pro}` : ""}</span>
          <span class="jump-cta">F${wf} へ移動 →</span>
        </div>
      </button>
    `;
  }).join("");

  el.diffList.querySelectorAll(".diff-card").forEach(btn => {
    btn.addEventListener("click", () => {
      const f = Number(btn.dataset.jump) || 0;
      setPlaying(false);
      seekFrame(f);
      showToast(`フレーム F${f} に移動しました`);
    });
  });

  const total = Math.max(1, mine.frames.length - 1);
  el.scrubberMarkers.innerHTML = diffs
    .filter(d => d.severity === "warn" || d.severity === "critical")
    .map(d => `<span class="marker-pin ${d.severity}" style="left:${(((d.worst_frame ?? 0) / total) * 100).toFixed(1)}%"></span>`)
    .join("");
}

async function refreshLogsUI() {
  try {
    const logs = await listPracticeLogs();
    el.logCountPill.textContent = String(logs.length);
    if (!logs.length) {
      el.logList.innerHTML = `<div style="color:var(--text-muted);font-size:12px;padding:8px;">保存された練習ログはまだありません。動画を解析すると自動で記録されます。</div>`;
      return;
    }
    el.logList.innerHTML = logs.map(log => {
      const s = log.summary || {};
      const stats = [
        s.avg_knee_angle != null ? `膝 ${s.avg_knee_angle}°` : null,
        s.look_up_ratio != null ? `ルックアップ ${Math.round(s.look_up_ratio * 100)}%` : null,
        s.puck_zone_width != null ? `幅 ${s.puck_zone_width}x` : null,
        s.hip_vertical_std != null ? `上下動 ${s.hip_vertical_std}` : null,
      ].filter(Boolean).join(" · ");
      return `
        <div class="log-card" data-log-id="${log.id}">
          <div class="log-top">
            <span class="log-title">${log.title}</span>
            <span class="meta-pill">${log.surface === "ice" ? "氷上" : "インライン"}</span>
          </div>
          <div class="log-stats tabular">${stats || "解析データ保存済み"}</div>
          <div class="log-actions">
            <button type="button" class="btn btn-sm" data-log-open="${log.id}">開く</button>
            <button type="button" class="btn btn-primary btn-sm" data-log-compare="${log.id}">この自分と比較</button>
            <button type="button" class="btn btn-ghost btn-sm" data-log-del="${log.id}">削除</button>
          </div>
        </div>
      `;
    }).join("");

    const byId = new Map(logs.map(l => [l.id, l]));
    el.logList.querySelectorAll("[data-log-open]").forEach(btn => {
      btn.addEventListener("click", () => {
        const rec = byId.get(btn.dataset.logOpen);
        if (!rec) return;
        setPlaying(false);
        el.videoOverlay.hidden = true;
        el.videoSbs.hidden = true;
        state.mineData = rec.data;
        state.frame = 0;
        el.demoBar.hidden = true;
        renderSummaryAndFeedback();
        renderFrame();
        switchTab("summary");
        showToast(`ログ「${rec.title}」を開きました`);
      });
    });

    el.logList.querySelectorAll("[data-log-compare]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const rec = byId.get(btn.dataset.logCompare);
        if (!rec || !state.mineData) return;
        await recompareAgainst(rec.data, `過去(${rec.title.slice(0, 5)})`);
        switchTab("summary");
      });
    });

    el.logList.querySelectorAll("[data-log-del]").forEach(btn => {
      btn.addEventListener("click", async () => {
        await deletePracticeLog(btn.dataset.logDel);
        await refreshLogsUI();
        showToast("ログを削除しました");
      });
    });
  } catch {
    el.logList.innerHTML = `<div style="color:var(--text-muted);font-size:12px;">IndexedDB が利用できません。</div>`;
  }
}

async function recompareAgainst(refTemplate, refLabel) {
  if (!state.mineData || !refTemplate) return;
  state.activeRef = refTemplate;
  state.activeRefName = refLabel;
  try {
    const res = await callWorker("RECOMPARE", {
      mineResult: state.mineData,
      proTemplate: refTemplate,
    });
    state.mineData.comparison = res.comparison;
    renderSummaryAndFeedback();
    renderFrame();
    showToast(`比較対象を「${refLabel}」に切り替えました`);
  } catch (err) {
    showToast(`比較エラー: ${err.message}`);
  }
}

/* ============================================================
   8. Master Frame Render & Playback Loop
   ============================================================ */
function syncVideo(videoEl, frameObj) {
  if (!videoEl || videoEl.hidden || !Number.isFinite(videoEl.duration)) return;
  const target = frameObj?.video_t ?? frameObj?.t ?? 0;
  if (Math.abs(videoEl.currentTime - target) > 0.025) {
    videoEl.currentTime = Math.min(videoEl.duration, Math.max(0, target));
  }
}

function renderFrame() {
  const total = getTotalFrames();
  state.frame = Math.max(0, Math.min(total - 1, state.frame));
  const mf = state.mineData?.frames?.[state.frame];
  const pIdx = getRefFrameIdx(state.frame);

  el.frameSlider.max = Math.max(0, total - 1);
  el.frameSlider.value = state.frame;
  el.tcFrame.textContent = String(state.frame);
  el.tcTotal.textContent = String(total);
  el.sbsMineF.textContent = `F${state.frame}`;
  el.sbsProF.textContent = `F${pIdx}`;

  if (mf?.metrics) {
    const lk = mf.metrics.l_knee_angle, rk = mf.metrics.r_knee_angle;
    const avgK = lk != null && rk != null ? 0.5 * (lk + rk) : (lk ?? rk);
    el.hudKnee.textContent = avgK != null ? `${Math.round(avgK)}°` : "--°";
    el.hudLean.textContent = mf.metrics.torso_lean_deg != null ? `${Math.round(mf.metrics.torso_lean_deg)}°` : "--°";
    if (mf.metrics.head_down != null) {
      el.hudHead.hidden = false;
      el.hudHead.className = `head-tag ${mf.metrics.head_down ? "down" : "up"}`;
      el.hudHead.textContent = mf.metrics.head_down ? "HEAD DOWN" : "HEAD UP";
    } else {
      el.hudHead.hidden = true;
    }
  }

  if (state.mode === "overlay") {
    syncVideo(el.videoOverlay, mf);
    drawVideoOverlayCanvas(el.canvasOverlay, el.videoOverlay, true);
  } else {
    syncVideo(el.videoSbs, mf);
    drawVideoOverlayCanvas(el.canvasSbsMine, el.videoSbs, false);
    drawNormalizedCanvas(el.canvasSbsPro, false, true);
  }

  renderChart();
}

function seekFrame(idx) {
  const total = getTotalFrames();
  state.frame = ((idx % total) + total) % total;
  renderFrame();
}

function setPlaying(flag) {
  state.playing = flag;
  el.btnPlay.textContent = flag ? "⏸ 停止" : "▶ 再生";
  if (flag) {
    state.lastTickMs = performance.now();
    state.frameAccum = 0;
    requestAnimationFrame(tick);
  }
}

function tick(now) {
  if (!state.playing) return;
  const dt = Math.min(0.1, (now - state.lastTickMs) / 1000);
  state.lastTickMs = now;
  state.frameAccum += dt * getFps() * state.speed;
  if (state.frameAccum >= 1) {
    const step = Math.floor(state.frameAccum);
    state.frameAccum -= step;
    state.frame = (state.frame + step) % getTotalFrames();
    renderFrame();
  }
  requestAnimationFrame(tick);
}

function switchTab(tabName) {
  document.querySelectorAll(".tab-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === tabName));
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === `tab-${tabName}`));
  if (tabName === "chart") renderChart();
}

function loadDemo(tech) {
  setPlaying(false);
  el.videoOverlay.hidden = true;
  el.videoSbs.hidden = true;
  const pro = state.proTemplates[tech] || state.proTemplates.stickhandling;
  state.activeRef = pro;
  state.activeRefName = "プロ";
  state.mineData = buildDemoClip(tech, pro);
  state.frame = 0;
  el.demoBar.hidden = false;
  renderSummaryAndFeedback();
  renderFrame();
}

/* ============================================================
   9. Event Bindings & PWA Boot
   ============================================================ */
el.videoInput.addEventListener("change", e => {
  if (e.target.files?.[0]) handleVideoSelected(e.target.files[0]);
  e.target.value = "";
});

el.proJsonInput.addEventListener("change", e => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(reader.result);
      if (!Array.isArray(parsed.frames) || !parsed.frames.length) throw new Error("frames配列がありません");
      await recompareAgainst(parsed, parsed.meta?.label?.slice(0, 12) || "カスタムプロ");
    } catch (err) {
      showToast(`JSON読込エラー: ${err.message}`);
    }
  };
  reader.readAsText(file);
  e.target.value = "";
});

document.querySelectorAll(".surface-chip").forEach(btn => {
  btn.addEventListener("click", () => {
    state.surfacePreset = btn.dataset.surface;
    document.querySelectorAll(".surface-chip").forEach(b => b.classList.toggle("active", b === btn));
    showToast(`サーフェス設定: ${btn.textContent.trim()}`);
  });
});

el.proSelect.addEventListener("change", async () => {
  state.selectedTemplateKey = el.proSelect.value;
  const key = state.selectedTemplateKey === "auto"
    ? (state.mineData?.meta?.technique || "stickhandling")
    : state.selectedTemplateKey;
  if (state.proTemplates[key]) {
    await recompareAgainst(state.proTemplates[key], "プロ");
  }
});

document.querySelectorAll("[data-mode]").forEach(btn => {
  btn.addEventListener("click", () => {
    state.mode = btn.dataset.mode;
    document.querySelectorAll("[data-mode]").forEach(b => b.classList.toggle("active", b === btn));
    el.viewOverlay.classList.toggle("active", state.mode === "overlay");
    el.viewSbs.classList.toggle("active", state.mode === "sidebyside");
    renderFrame();
  });
});

document.querySelectorAll("[data-layer]").forEach(btn => {
  btn.addEventListener("click", () => {
    const k = btn.dataset.layer;
    state.layers[k] = !state.layers[k];
    btn.classList.toggle("on", state.layers[k]);
    renderFrame();
  });
});

el.btnRelockMode.addEventListener("click", () => setRelockMode(!state.relockMode));
el.canvasOverlay.addEventListener("click", handleCanvasTapForRelock);

el.btnPlay.addEventListener("click", () => setPlaying(!state.playing));
document.getElementById("btn-prev").addEventListener("click", () => { setPlaying(false); seekFrame(state.frame - 1); });
document.getElementById("btn-next").addEventListener("click", () => { setPlaying(false); seekFrame(state.frame + 1); });
el.frameSlider.addEventListener("input", () => { setPlaying(false); seekFrame(Number(el.frameSlider.value)); });

document.querySelectorAll("[data-speed]").forEach(btn => {
  btn.addEventListener("click", () => {
    state.speed = Number(btn.dataset.speed) || 0.5;
    document.querySelectorAll("[data-speed]").forEach(b => b.classList.toggle("active", b === btn));
  });
});

el.btnDtw.addEventListener("click", () => {
  state.dtwSync = !state.dtwSync;
  el.btnDtw.classList.toggle("on", state.dtwSync);
  renderFrame();
});

document.querySelectorAll(".tab-btn").forEach(btn => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

document.querySelectorAll("[data-demo]").forEach(btn => {
  btn.addEventListener("click", () => loadDemo(btn.dataset.demo));
});

document.querySelectorAll("#chart-metric-bar button").forEach(btn => {
  btn.addEventListener("click", () => {
    state.chartMetric = btn.dataset.metric;
    document.querySelectorAll("#chart-metric-bar button").forEach(b => b.classList.toggle("on", b === btn));
    renderChart();
  });
});

let draggingChart = false;
function scrubChart(e) {
  const rect = el.chartCanvas.getBoundingClientRect();
  const rel = (e.clientX - rect.left - 38) / Math.max(1, rect.width - 50);
  const idx = Math.round(Math.max(0, Math.min(1, rel)) * (getTotalFrames() - 1));
  setPlaying(false);
  seekFrame(idx);
}
el.chartCanvas.addEventListener("pointerdown", e => { draggingChart = true; el.chartCanvas.setPointerCapture(e.pointerId); scrubChart(e); });
el.chartCanvas.addEventListener("pointermove", e => { if (draggingChart) scrubChart(e); });
el.chartCanvas.addEventListener("pointerup", () => { draggingChart = false; });

el.offsetSlider.addEventListener("input", () => {
  state.manualOffset = Number(el.offsetSlider.value);
  el.offsetVal.textContent = `${state.manualOffset >= 0 ? "+" : ""}${state.manualOffset}f`;
  renderFrame();
});

document.getElementById("btn-save-log").addEventListener("click", async () => {
  if (!state.mineData) return;
  try {
    await savePracticeLog(state.mineData);
    await refreshLogsUI();
    showToast("練習ログに保存しました");
  } catch (err) {
    showToast(`保存エラー: ${err.message}`);
  }
});

document.getElementById("btn-export-json").addEventListener("click", () => {
  if (!state.mineData) return;
  const blob = new Blob([JSON.stringify(state.mineData, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${state.mineData.meta?.clip_id || "hockey_analysis"}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  showToast("ルートB互換JSONを書き出しました");
});

window.addEventListener("resize", () => renderFrame());
window.addEventListener("online", () => { el.offlineStatus.textContent = "ローカル完結"; });
window.addEventListener("offline", () => { el.offlineStatus.textContent = "オフライン動作中"; });

// Register Service Worker for offline PWA
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").then(() => {
    el.offlineStatus.textContent = navigator.onLine ? "オフライン対応" : "オフライン動作中";
  }).catch(() => {});
}

// Boot
(async function boot() {
  await loadBundledTemplates();
  loadDemo("stickhandling");
  await refreshLogsUI();
})();
