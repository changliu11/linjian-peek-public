// Compact text view of audio_features for latest_audio.
//
// The backend (/api/latest_audio_features.json) still returns the full
// JSON; this only changes how it is shown to the model.  Every number is
// taken from that JSON as-is (confidence is shown to 2 decimals), so the
// compact view and verbose=true always agree.
//
// Rules (agreed 2026-12-19):
// - curves only cover speech segments, padded 0.2 s on each side;
// - every point carries its own time (bin start, covers t..t+0.1 s);
// - inside a speech segment a bin with no F0 is "u" (unvoiced: consonant,
//   breath); padding outside speech is "—" (silence / not measured);
// - F0 and its confidence are paired per point as f0/conf;
// - spectral centroid and high/low ratio curves are kept;
// - field explanations live in AUDIO_FEATURES_DOC (tool description),
//   the output only carries the format version.

export const AUDIO_COMPACT_VERSION = "v1";
const PAD_SEC = 0.2;

export const AUDIO_FEATURES_DOC =
  `声学特征紧凑格式 ${AUDIO_COMPACT_VERSION}（Praat 自相关测 F0，70–400Hz，3 点中值滤波；其余按 100ms 一格）：` +
  "时长=总长；说话=语音段（间隔 ≤0.2s 的合并），停顿=语音段之间的间隙；噪底=10% 分位 RMS，阈值=判定说话的 RMS 门限。" +
  "音高行：有声率(说话内)=说话格里测到音高的比例，全段=占整条录音的比例；置信=Praat 音高强度 0–1，越高越可靠，不是概率。" +
  "响度单位 dBFS（0 为满幅，越负越轻）。重心=50–10000Hz 频谱重心；高低比=4–10kHz 对 100–1000Hz 的能量比 dB，越不负高频越多，气声、摩擦音(s/sh)和噪声都会让它升高，不能单独当气声分数。" +
  "曲线行只覆盖说话段前后各多 0.2s，每个点写成「时间 值」，时间是该格起点（覆盖 t 到 t+0.1s）；音高写成「时间 音高/置信」；音高行里「u」= 说话段内没测到音高（清辅音、气声、换气），是信息不是缺失；「—」= 说话段外的静音或该格不计算；多段之间用 ‖ 隔开。";

function num(v, digits) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return null;
  const n = Number(v);
  return digits === undefined ? String(n) : n.toFixed(digits);
}
function t1(sec) { return Number(sec).toFixed(1); }
function conf2(v) {
  const s = num(v, 2);
  if (s === null) return null;
  return s.replace(/^0\./, ".").replace(/^-0\./, "-.");
}
function pct(r) { return r === null || r === undefined ? "?" : `${Math.round(Number(r) * 1000) / 10}%`; }

// Bin windows: each speech segment padded by PAD_SEC, clamped, merged when
// they touch.  Returned as [startBin, endBin) pairs.
function curveWindows(af, binCount, step) {
  const pad = Math.round(PAD_SEC / step);
  const wins = [];
  for (const s of af.speech_segments || []) {
    const a = Math.max(0, Math.round(Number(s.start_sec) / step) - pad);
    const b = Math.min(binCount, Math.ceil(Number(s.end_sec) / step - 1e-6) + pad);
    if (b <= a) continue;
    const last = wins[wins.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else wins.push([a, b]);
  }
  return wins;
}

function curveLine(label, wins, step, cell) {
  const parts = wins.map(([a, b]) => {
    const pts = [];
    for (let i = a; i < b; i++) pts.push(`${t1(i * step)} ${cell(i) ?? "—"}`);
    return pts.join(" | ");
  });
  return `${label} ${parts.join(" ‖ ")}`;
}

export function formatAudioFeaturesCompact(af) {
  if (!af || af.ok !== true) {
    return `声学特征 ${AUDIO_COMPACT_VERSION}：计算失败（${af?.error || "unknown"}），以上 Gemini 分析为完整版。`;
  }
  const c = af.curve || {};
  const step = Number(c.step_sec) || 0.1;
  const binCount = (c.rms_dbfs || []).length;
  const segs = af.speech_segments || [];
  const f = af.f0_hz || {};
  const r = af.rms_dbfs || {};
  const sp = af.spectral || {};
  const vad = af.vad || {};

  const segText = segs.length ? segs.map((s) => `${s.start_sec}-${s.end_sec}s`).join(", ") : "无";
  const pauseText = (af.pauses || []).length
    ? af.pauses.map((p) => `${p.start_sec}-${p.end_sec}s(${p.duration_sec}s)`).join(", ")
    : "无";
  const lines = [];
  lines.push(`声学特征 ${AUDIO_COMPACT_VERSION} | 时长 ${num(af.duration_sec, 2)}s | 说话 ${segText}（共 ${af.total_speech_sec}s） | 停顿 ${pauseText} | 噪底 ${vad.noise_floor_dbfs}dB 阈值 ${vad.threshold_dbfs}dB`);
  if (!segs.length) {
    lines.push("没检测到说话。");
    return lines.join("\n");
  }
  lines.push(`音高Hz 均值${f.mean} 中位${f.median} 范围${f.min}-${f.max} p10 ${f.p10} p90 ${f.p90} | 有声率 说话内${pct(f.voiced_ratio_of_speech)} 全段${pct(f.voiced_ratio)} | 置信中位${conf2(f.confidence_median)}`);
  const pt = (p) => (p ? `${t1(p.t_sec)}s ${p.rms_dbfs}` : "?");
  lines.push(`响度dBFS 说话中位${r.median_speech} | 最响 ${pt(r.loudest_speech)} | 最轻有声 ${pt(r.quietest_voiced)}`);
  lines.push(`频谱 重心中位${sp.centroid_hz?.median_speech}Hz | 高低比中位${sp.high_low_energy_ratio?.median_db}dB`);

  const wins = curveWindows(af, binCount, step);
  const inSpeech = new Array(binCount).fill(false);
  for (const sg of segs) {
    const a = Math.max(0, Math.round(Number(sg.start_sec) / step));
    const b = Math.min(binCount, Math.ceil(Number(sg.end_sec) / step - 1e-6));
    for (let i = a; i < b; i++) inSpeech[i] = true;
  }
  const at = (arr, i) => (arr && i < arr.length ? arr[i] : null);
  lines.push(curveLine("音高/置信", wins, step, (i) => {
    const v = num(at(c.f0_hz, i), 0);
    if (v === null) return inSpeech[i] ? "u" : null;
    const cf = conf2(at(c.f0_confidence, i));
    return cf === null ? v : `${v}/${cf}`;
  }));
  lines.push(curveLine("响度dB", wins, step, (i) => num(at(c.rms_dbfs, i))));
  lines.push(curveLine("重心Hz", wins, step, (i) => num(at(c.spectral_centroid_hz, i), 0)));
  lines.push(curveLine("高低比dB", wins, step, (i) => num(at(c.high_low_ratio_db, i))));
  return lines.join("\n");
}
