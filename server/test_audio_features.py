#!/usr/bin/env python3
"""Synthetic-signal tests for audio_features.

Run from this directory after `pip install -r requirements.txt`:
    python -m unittest test_audio_features -v
"""

import math
import shutil
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

from audio_features import _median_filter_f0, analyze_audio_file, analyze_samples

SR = 22050


def synthetic_voice():
    rng = np.random.default_rng(7)
    t = np.arange(SR * 4) / SR
    x = rng.normal(0, 0.001, t.size)  # quiet room noise

    # 0.5-1.5 s: louder harmonic voice, F0 gliding 200 -> 260 Hz.
    mask = (t >= 0.5) & (t < 1.5)
    phase = 2 * np.pi * np.cumsum(np.where(mask, 200 + 60 * (t - 0.5), 0)) / SR
    x[mask] += 0.25 * np.sin(phase[mask]) + 0.10 * np.sin(2 * phase[mask])

    # 2.2-3.2 s: softer harmonic voice at 180 Hz plus a little breath noise.
    mask = (t >= 2.2) & (t < 3.2)
    x[mask] += (
        0.08 * np.sin(2 * np.pi * 180 * t[mask])
        + 0.03 * np.sin(2 * np.pi * 360 * t[mask])
        + rng.normal(0, 0.008, int(mask.sum()))
    )
    return x


class AudioFeaturesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.features = analyze_samples(synthetic_voice(), SR)

    def test_duration_and_segments(self):
        f = self.features
        self.assertTrue(f["ok"])
        self.assertAlmostEqual(f["duration_sec"], 4.0, places=2)
        self.assertEqual(len(f["speech_segments"]), 2)
        self.assertAlmostEqual(f["speech_segments"][0]["start_sec"], 0.5, delta=0.11)
        self.assertAlmostEqual(f["speech_segments"][0]["end_sec"], 1.5, delta=0.11)
        self.assertAlmostEqual(f["speech_segments"][1]["start_sec"], 2.2, delta=0.11)
        self.assertEqual(len(f["pauses"]), 1)
        self.assertAlmostEqual(f["pauses"][0]["duration_sec"], 0.7, delta=0.21)

    def test_f0_and_rms(self):
        f = self.features
        self.assertGreater(f["f0_hz"]["median"], 170)
        self.assertLess(f["f0_hz"]["median"], 270)
        self.assertLess(f["f0_hz"]["min"], 210)
        self.assertGreater(f["f0_hz"]["max"], 230)
        self.assertTrue(0.5 <= f["rms_dbfs"]["loudest_speech"]["t_sec"] < 1.5)
        self.assertTrue(2.2 <= f["rms_dbfs"]["quietest_voiced"]["t_sec"] < 3.2)

    def test_curve_shape_and_spectral(self):
        curve = self.features["curve"]
        for key in ("f0_hz", "f0_confidence", "rms_dbfs", "spectral_centroid_hz", "high_low_ratio_db"):
            self.assertEqual(len(curve[key]), 40, key)
        self.assertIsNone(curve["f0_hz"][0])       # leading silence
        self.assertIsNotNone(curve["f0_hz"][10])   # first voiced segment
        self.assertIsNone(curve["f0_confidence"][0])
        self.assertGreater(curve["f0_confidence"][10], 0.5)
        # 20 voiced bins out of 40 total / 20 speech bins.
        self.assertEqual(self.features["f0_hz"]["voiced_ratio"], 0.5)
        self.assertEqual(self.features["f0_hz"]["voiced_ratio_of_speech"], 1.0)
        self.assertEqual(self.features["f0_hz"]["pitch_range_hz"], [70.0, 400.0])
        self.assertIsNotNone(self.features["spectral"]["centroid_hz"]["median_speech"])
        self.assertIsNotNone(
            self.features["spectral"]["high_low_energy_ratio"]["median_db"]
        )

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not available")
    def test_m4a_file_round_trip(self):
        samples = synthetic_voice()
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "voice.wav"
            m4a_path = Path(tmp) / "voice.m4a"
            with wave.open(str(wav_path), "wb") as wav:
                wav.setnchannels(1)
                wav.setsampwidth(2)
                wav.setframerate(SR)
                wav.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
            subprocess.run(
                ["ffmpeg", "-v", "error", "-y", "-i", str(wav_path),
                 "-c:a", "aac", "-b:a", "128k", str(m4a_path)],
                check=True,
            )
            features = analyze_audio_file(m4a_path)
        self.assertTrue(features["ok"])
        self.assertAlmostEqual(features["duration_sec"], 4.0, delta=0.1)
        self.assertEqual(len(features["speech_segments"]), 2)
        self.assertTrue(math.isfinite(features["f0_hz"]["median"]))



class PitchRangeTest(unittest.TestCase):
    def _tone(self, freq):
        t = np.arange(SR * 2) / SR
        x = np.zeros_like(t)
        mask = (t >= 0.5) & (t < 1.5)
        x[mask] = (0.3 * np.sin(2 * np.pi * freq * t[mask])
                   + 0.15 * np.sin(2 * np.pi * 2 * freq * t[mask]))
        return x

    def test_220hz_self_check(self):
        features = analyze_samples(self._tone(220), SR)
        self.assertAlmostEqual(features["f0_hz"]["median"], 220, delta=2)
        self.assertAlmostEqual(features["f0_hz"]["mean"], 220, delta=2)
        self.assertGreater(features["f0_hz"]["confidence_median"], 0.9)

    def test_above_400hz_is_discarded(self):
        features = analyze_samples(self._tone(500), SR)
        self.assertIsNone(features["f0_hz"]["median"])
        self.assertEqual(features["f0_hz"]["voiced_ratio"], 0.0)

    def test_median_filter_removes_one_bin_spike(self):
        self.assertEqual(
            _median_filter_f0([200.0, 390.0, 210.0, None, 180.0]),
            [200.0, 210.0, 210.0, None, 180.0],
        )


class NoSilenceTest(unittest.TestCase):
    def test_continuous_voice_without_silence_is_kept(self):
        # Whole clip voiced, no quiet part to estimate the noise floor from.
        t = np.arange(SR * 2) / SR
        x = 0.3 * np.sin(2 * np.pi * 220 * t) + 0.1 * np.sin(2 * np.pi * 440 * t)
        features = analyze_samples(x, SR)
        self.assertAlmostEqual(features["f0_hz"]["median"], 220, delta=2)
        self.assertGreater(features["f0_hz"]["voiced_ratio"], 0.8)
        self.assertEqual(len(features["speech_segments"]), 1)

    def test_steady_noise_is_not_speech(self):
        rng = np.random.default_rng(3)
        features = analyze_samples(rng.normal(0, 0.05, SR * 2), SR)
        self.assertEqual(features["speech_segments"], [])



class RobustnessTest(unittest.TestCase):
    """Failure modes seen in real recordings (suggested by Claude)."""

    @staticmethod
    def _padded(signal):
        silence = np.zeros(int(SR * 0.5))
        return np.concatenate([silence, signal, silence])

    def test_rich_harmonics_do_not_jump_octave(self):
        # 200 Hz with many strong harmonics: must not read as 100 or 400 Hz.
        t = np.arange(int(SR * 1.5)) / SR
        x = sum(np.sin(2 * np.pi * 200 * k * t) / k ** 0.5 for k in range(1, 16))
        x = 0.3 * x / np.max(np.abs(x))
        features = analyze_samples(self._padded(x), SR)
        values = [v for v in features["curve"]["f0_hz"] if v is not None]
        self.assertGreater(len(values), 10)
        self.assertAlmostEqual(features["f0_hz"]["median"], 200, delta=3)
        octave_errors = [v for v in values if abs(v - 200) > 20]
        self.assertEqual(octave_errors, [])

    def test_noisy_tone_lowers_confidence_without_wild_jumps(self):
        rng = np.random.default_rng(11)
        t = np.arange(int(SR * 1.5)) / SR
        tone = 0.2 * np.sin(2 * np.pi * 220 * t) + 0.1 * np.sin(2 * np.pi * 440 * t)
        clean = analyze_samples(self._padded(tone), SR)
        noisy_signal = tone + rng.normal(0, 0.05, t.size)  # roughly 10 dB SNR
        noisy = analyze_samples(self._padded(noisy_signal), SR)

        self.assertAlmostEqual(noisy["f0_hz"]["median"], 220, delta=4)
        self.assertLess(noisy["f0_hz"]["confidence_median"], clean["f0_hz"]["confidence_median"])
        values = [v for v in noisy["curve"]["f0_hz"] if v is not None]
        jumps = [v for v in values if abs(v - 220) > 22]
        self.assertLessEqual(len(jumps), max(1, len(values) // 10))


if __name__ == "__main__":
    unittest.main()
