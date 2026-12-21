/**
 * Lightweight IndexedDB persistence for Practice Logs (JSON-only storage, zero video bloat).
 * Enables comparing today's clip against "1週間前の自分" (past self) offline.
 */

const DB_NAME = "hockey-motion-pwa-db";
const DB_VERSION = 1;
const STORE_LOGS = "practice_logs";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_LOGS)) {
        const store = db.createObjectStore(STORE_LOGS, { keyPath: "id" });
        store.createIndex("created_at", "created_at", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function savePracticeLog(analysisResult, title = null) {
  const db = await openDb();
  const id = analysisResult.meta?.clip_id || `log_${Date.now()}`;
  const created_at = analysisResult.meta?.created_at || new Date().toISOString();

  // Strip heavy pixel-only caches if needed; keep compact normalized frames + summary (~60-120KB)
  const compactFrames = (analysisResult.frames || []).map(f => ({
    t: f.t,
    pose_norm: f.pose_norm,
    tracks_norm: f.tracks_norm,
    metrics: f.metrics,
  }));

  const record = {
    id,
    title: title || formatDefaultTitle(analysisResult.meta),
    created_at,
    technique: analysisResult.meta?.technique || "stickhandling",
    surface: analysisResult.meta?.surface || "inline",
    summary: analysisResult.summary || {},
    data: {
      meta: { ...analysisResult.meta, is_past_self: true },
      summary: analysisResult.summary || {},
      frames: compactFrames,
      comparison: analysisResult.comparison || null,
    },
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_LOGS, "readwrite");
    tx.objectStore(STORE_LOGS).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
  });
}

export async function listPracticeLogs() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_LOGS, "readonly");
    const req = tx.objectStore(STORE_LOGS).getAll();
    req.onsuccess = () => {
      const rows = (req.result || []).sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
      resolve(rows);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function deletePracticeLog(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_LOGS, "readwrite");
    tx.objectStore(STORE_LOGS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function formatDefaultTitle(meta = {}) {
  const d = new Date(meta.created_at || Date.now());
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const techJa = {
    stickhandling: "ハンドリング",
    forward_stride: "ストライド",
    crossover: "クロスオーバー",
  }[meta.technique] || "練習";
  return `${mm}/${dd} ${hh}:${mi} ${techJa}`;
}
