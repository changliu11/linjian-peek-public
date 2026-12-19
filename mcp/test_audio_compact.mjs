// node --test test_audio_compact.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { formatAudioFeaturesCompact } from "./audio_compact.js";

const N = 29;
const fill = (n, v = null) => Array(n).fill(v);
function realLike() {
  const f0 = fill(N), conf = fill(N), cen = fill(N), ratio = fill(N);
  const rms = fill(N, -83.4);
  const F = [213, 201, 201, 218, 218, 195, 186, 186, 196, 198, 201];
  const C = [0.983, 0.99, 0.91, 0.97, 0.9, 0.98, 0.99, 1.0, 1.0, 0.99, 0.98];
  const R = [-35.4, -29.1, -34.0, -26.2, -29.3, -25.0, -27.7, -27.1, -24.9, -26.0, -30.2];
  const CE = [247, 242, 2587, 445, 350, 528, 320, 232, 308, 318, 215];
  for (let k = 0; k < 11; k++) {
    f0[6 + k] = F[k]; conf[6 + k] = C[k]; rms[6 + k] = R[k]; cen[6 + k] = CE[k]; ratio[6 + k] = -30 + k;
  }
  rms[8] = -24.9; // loudest elsewhere irrelevant
  return {
    ok: true, duration_sec: 2.833, speech_segments: [{ start_sec: 0.6, end_sec: 1.7, duration_sec: 1.1 }],
    total_speech_sec: 1.1, pauses: [], vad: { noise_floor_dbfs: -83.4, threshold_dbfs: -62 },
    f0_hz: { mean: 201, median: 200.8, min: 186.1, max: 217.9, p10: 186, p90: 218, voiced_ratio: 0.379, voiced_ratio_of_speech: 1, confidence_median: 0.983 },
    rms_dbfs: { median_speech: -27.7, loudest_speech: { t_sec: 1.4, rms_dbfs: -24.9 }, quietest_voiced: { t_sec: 0.6, rms_dbfs: -35.4 } },
    spectral: { centroid_hz: { median_speech: 318 }, high_low_energy_ratio: { median_db: -32.9 } },
    curve: { step_sec: 0.1, start_sec: 0, f0_hz: f0, f0_confidence: conf, rms_dbfs: rms, spectral_centroid_hz: cen, high_low_ratio_db: ratio }
  };
}

test("real-like recording: window 0.4-1.8, every point timed, f0/conf paired", () => {
  const out = formatAudioFeaturesCompact(realLike());
  console.log(out);
  const pitch = out.split("\n").find((l) => l.startsWith("音高/置信"));
  assert.ok(pitch.startsWith("音高/置信 0.4 — | 0.5 — | 0.6 213/.98 | 0.7 201/.99"));
  assert.ok(pitch.endsWith("1.6 201/.98 | 1.7 — | 1.8 —"));
  assert.ok(!pitch.includes("0.3 ") && !pitch.includes("1.9 "));
  assert.ok(out.includes("0.8 2587"));
  assert.ok(out.includes("有声率 说话内100% 全段37.9%"));
  assert.ok(out.split("\n").length <= 10);
});

test("gap inside speech stays as —", () => {
  const af = realLike(); af.curve.f0_hz[10] = null; af.curve.f0_confidence[10] = null;
  const pitch = formatAudioFeaturesCompact(af).split("\n").find((l) => l.startsWith("音高/置信"));
  assert.ok(pitch.includes("1.0 — | 1.1 195/.98"));
});

test("two segments far apart are split with ‖, padding clamped at edges", () => {
  const af = realLike();
  af.speech_segments = [{ start_sec: 0, end_sec: 0.3, duration_sec: 0.3 }, { start_sec: 2.0, end_sec: 2.83, duration_sec: 0.83 }];
  af.pauses = [{ start_sec: 0.3, end_sec: 2.0, duration_sec: 1.7 }];
  const rms = formatAudioFeaturesCompact(af).split("\n").find((l) => l.startsWith("响度dB "));
  assert.ok(rms.startsWith("响度dB 0.0 "));
  assert.ok(rms.includes("0.4 -83.4 ‖ 1.8 "));
  assert.ok(rms.endsWith("2.8 -83.4"));
});

test("close segments merge into one window", () => {
  const af = realLike();
  af.speech_segments = [{ start_sec: 0.6, end_sec: 1.0, duration_sec: 0.4 }, { start_sec: 1.3, end_sec: 1.7, duration_sec: 0.4 }];
  const out = formatAudioFeaturesCompact(af);
  assert.ok(!out.includes("‖"));
});

test("failure and no-speech cases", () => {
  assert.match(formatAudioFeaturesCompact({ ok: false, error: "ffmpeg missing" }), /计算失败（ffmpeg missing）/);
  const af = realLike(); af.speech_segments = [];
  assert.match(formatAudioFeaturesCompact(af), /没检测到说话/);
});
