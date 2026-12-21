/**
 * Web Worker for non-blocking HSV/Motion/Kalman puck tracking, auto-detection,
 * normalization, DTW alignment, and rule-based diagnostics.
 */
import {
  autoDetectClipAttributes,
  compareWithReference,
  detectActiveRange,
  normalizeAndComputeMetrics,
  trackPuckSequence,
} from "../js/analysis-core.js";

// Keep last downscaled RGBA frames in Worker memory so One-Tap Puck Re-Lock runs instantaneously (~0.2s)
let cachedFramesRgba = [];
let cachedWidth = 0;
let cachedHeight = 0;
let cachedPoseFramesPx = [];
let cachedStickFramesPx = [];
let cachedFps = 30;

self.onmessage = (event) => {
  const { id, type, payload } = event.data;
  try {
    if (type === "ANALYZE_FULL") {
      const {
        framesBuffers,
        width,
        height,
        poseFramesPx,
        stickFramesPx,
        fps,
        surfacePreset,
        proTemplates,
        selectedTemplateKey,
        autoTrim,
        clipId,
      } = payload;

      cachedFramesRgba = framesBuffers.map(buf => new Uint8ClampedArray(buf));
      cachedWidth = width;
      cachedHeight = height;
      cachedPoseFramesPx = poseFramesPx;
      cachedStickFramesPx = stickFramesPx;
      cachedFps = fps;

      self.postMessage({ id, type: "PROGRESS", stage: "パック追跡 (HSV + 差分 + Kalman)...", progress: 0.78 });
      const puckTracksPx = trackPuckSequence(cachedFramesRgba, width, height, poseFramesPx, {
        surfacePreset,
      });

      self.postMessage({ id, type: "PROGRESS", stage: "種目・利き手・アクティブ区間を自動判定...", progress: 0.86 });
      const autoAttr = autoDetectClipAttributes(poseFramesPx, puckTracksPx);
      const range = autoTrim
        ? detectActiveRange(poseFramesPx, puckTracksPx, fps)
        : { startIdx: 0, endIdx: Math.max(0, poseFramesPx.length - 1) };

      const slicePose = poseFramesPx.slice(range.startIdx, range.endIdx + 1);
      const sliceStick = stickFramesPx.slice(range.startIdx, range.endIdx + 1);
      const slicePuck = puckTracksPx.slice(range.startIdx, range.endIdx + 1);

      // Select pro template (auto-recommended by detected technique or user override)
      const tech = selectedTemplateKey === "auto" ? autoAttr.technique : selectedTemplateKey;
      const proTemplate = proTemplates[tech] || proTemplates.stickhandling || Object.values(proTemplates)[0];
      const proHand = proTemplate?.meta?.handedness || "right";
      const mirrorX = autoAttr.handedness !== proHand;

      self.postMessage({ id, type: "PROGRESS", stage: "DTW同期・メトリクス診断...", progress: 0.94 });
      const { frames, summary } = normalizeAndComputeMetrics(slicePose, sliceStick, slicePuck, {
        fps,
        mirrorX,
      });

      // Preserve original video timestamp offsets when auto-trimmed
      frames.forEach((f, idx) => {
        f.video_t = Number(((range.startIdx + idx) / fps).toFixed(3));
      });

      const comparison = compareWithReference(frames, summary, proTemplate, tech);

      const result = {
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
      };

      self.postMessage({ id, type: "RESULT", result, selectedTech: tech, autoAttr });
      return;
    }

    if (type === "RELOCK_PUCK") {
      const { tapSeed, existingResult, proTemplate } = payload;
      if (!cachedFramesRgba.length) {
        throw new Error("動画フレームキャッシュがありません。動画を再選択してください。");
      }
      const trimStart = existingResult.meta?.trim_start_frame || 0;
      const trimEnd = existingResult.meta?.trim_end_frame ?? cachedPoseFramesPx.length - 1;

      const globalSeed = {
        frameIdx: Math.max(0, Math.min(cachedFramesRgba.length - 1, trimStart + tapSeed.frameIdx)),
        x: tapSeed.x,
        y: tapSeed.y,
        hsv: tapSeed.hsv,
      };

      const puckTracksPx = trackPuckSequence(
        cachedFramesRgba,
        cachedWidth,
        cachedHeight,
        cachedPoseFramesPx,
        { surfacePreset: existingResult.meta?.surface_preset || "auto", tapSeed: globalSeed }
      );

      const slicePose = cachedPoseFramesPx.slice(trimStart, trimEnd + 1);
      const sliceStick = cachedStickFramesPx.slice(trimStart, trimEnd + 1);
      const slicePuck = puckTracksPx.slice(trimStart, trimEnd + 1);

      const { frames, summary } = normalizeAndComputeMetrics(slicePose, sliceStick, slicePuck, {
        fps: cachedFps,
        mirrorX: Boolean(existingResult.meta?.mirrored),
      });
      frames.forEach((f, idx) => {
        f.video_t = Number(((trimStart + idx) / cachedFps).toFixed(3));
      });

      const comparison = compareWithReference(
        frames,
        summary,
        proTemplate,
        existingResult.meta?.technique || "stickhandling"
      );

      const updated = {
        ...existingResult,
        summary,
        frames,
        comparison,
      };
      self.postMessage({ id, type: "RELOCK_RESULT", result: updated });
      return;
    }

    if (type === "RECOMPARE") {
      const { mineResult, proTemplate } = payload;
      const comparison = compareWithReference(
        mineResult.frames,
        mineResult.summary,
        proTemplate,
        mineResult.meta?.technique || "stickhandling"
      );
      self.postMessage({ id, type: "RECOMPARE_RESULT", comparison });
      return;
    }
  } catch (err) {
    self.postMessage({ id, type: "ERROR", error: err?.message || String(err) });
  }
};
