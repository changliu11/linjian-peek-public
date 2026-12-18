#!/usr/bin/env python3
"""Acoustic features for the latest 掌心窗 recording.

The phone uploads AAC in an MP4/M4A container.  Praat (via Parselmouth)
cannot read that container directly, so ffmpeg first decodes it to mono
float PCM.  Praat then estimates F0; RMS, voice activity and the spectral
measures are calculated here with NumPy in aligned 100 ms bins.

Only numbers are returned.  The audio itself never leaves this module.
"""

from __future__ import annotations

import math
import shutil
import subprocess
from pathlib import Path

import numpy as np

ANALYSIS_SAMPLE_RATE = 22050
BIN_SEC = 0.1
PITCH_FLOOR_HZ = 70.0
# Accepted F0 range in the output.  Praat searches a little wider so that
# an octave-doubling error (e.g. 250 -> 500 Hz) is seen and discarded
# instead of being folded back into range as a plausible-looking value.
PITCH_CEILING_HZ = 400.0
PITCH_SEARCH_CEILING_HZ = 600.0
MAX_ANALYSIS_SEC = 180

# The high/low split is deliberately explicit in the JSON: a higher
# (less negative) ratio only means relatively more high-frequency energy.
# Breathiness can raise it, but so can fricatives, microphone hiss and
# room noise, so it must not be read as a breathiness score on its own.
LOW_BAND_HZ = (100.0, 1000.0)
HIGH_BAND_HZ = (4000.0, 10000.0)
CENTROID_BAND_HZ = (50.0, 10000.0)


class AudioFeaturesError(RuntimeError):
    pass


def _round(value, digits=2):
    if value is None:
        return None
    value = float(value)
    if not math.isfinite(value):
        return None
    return round(value, digits)


def _percentile(values, q):
    values = [float(v) for v in values if v is not None and math.isfinite(float(v))]
    if not values:
        return None
    return float(np.percentile(np.asarray(values, dtype=np.float64), q))


def decode_audio_file(path: Path) -> tuple[np.ndarray, int]:
    """Decode any ffmpeg-readable recording to mono float32 PCM."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise AudioFeaturesError("ffmpeg is not available on the server")

    cmd = [
        ffmpeg,
        "-v", "error",
        "-i", str(path),
        "-t", str(MAX_ANALYSIS_SEC),
        "-ac", "1",
        "-ar", str(ANALYSIS_SAMPLE_RATE),
        "-f", "f32le",
        "-acodec", "pcm_f32le",
        "pipe:1",
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
    except subprocess.TimeoutExpired as exc:
        raise AudioFeaturesError("ffmpeg timed out while decoding the recording") from exc
    if proc.returncode != 0 or len(proc.stdout) < 4:
        detail = proc.stderr.decode("utf-8", "replace").strip().splitlines()
        raise AudioFeaturesError(
            "ffmpeg could not decode the recording" + (f": {detail[-1]}" if detail else "")
        )

    samples = np.frombuffer(proc.stdout, dtype=np.float32).astype(np.float64)
    samples = np.nan_to_num(samples, nan=0.0, posinf=0.0, neginf=0.0)
    # Decoded PCM should already be in [-1, 1]; clipping only guards
    # against a malformed file producing nonsense RMS values.
    np.clip(samples, -1.0, 1.0, out=samples)
    return samples, ANALYSIS_SAMPLE_RATE


def _pitch_by_bin(samples: np.ndarray, sample_rate: int, bin_count: int):
    """Median Praat F0 and confidence in each 100 ms bin.

    Returns (f0_by_bin, confidence_by_bin).  F0 outside 70-400 Hz is
    discarded.  Confidence is the median Praat pitch strength of the
    accepted voiced 10 ms frames in the bin (0-1, higher is more
    reliable; it is a strength score, not a calibrated probability),
    or None when the bin has no accepted F0.
    """
    try:
        import parselmouth
    except Exception as exc:  # dependency missing on an old deployment
        raise AudioFeaturesError(f"praat-parselmouth is not available: {exc}") from exc

    sound = parselmouth.Sound(samples, sampling_frequency=sample_rate)
    pitch = sound.to_pitch_ac(
        time_step=0.01,
        pitch_floor=PITCH_FLOOR_HZ,
        pitch_ceiling=PITCH_SEARCH_CEILING_HZ,
    )
    times = np.asarray(pitch.xs(), dtype=np.float64)
    selected = pitch.selected_array
    frequencies = np.asarray(selected["frequency"], dtype=np.float64)
    strengths = np.asarray(selected["strength"], dtype=np.float64)

    result: list[float | None] = []
    confidence: list[float | None] = []
    for index in range(bin_count):
        start = index * BIN_SEC
        end = start + BIN_SEC
        mask = (
            (times >= start)
            & (times < end)
            & (frequencies >= PITCH_FLOOR_HZ)
            & (frequencies <= PITCH_CEILING_HZ)
            & (strengths >= 0.35)
        )
        voiced = frequencies[mask]
        # Require at least ~20 ms of voiced frames in the bin.  A single
        # 10 ms frame is too easy to produce from a click or octave error.
        if voiced.size >= 2:
            result.append(float(np.median(voiced)))
            confidence.append(float(np.median(strengths[mask])))
        else:
            result.append(None)
            confidence.append(None)
    return result, confidence


def _median_filter_f0(f0_by_bin: list[float | None]) -> list[float | None]:
    """3-bin median filter over consecutive voiced bins.

    Only a bin whose immediate neighbours are both voiced is replaced by
    the median of the three, which removes one-bin spikes without
    flattening onsets, offsets or genuine pitch movement at edges.
    Null (unvoiced/non-speech) bins stay null.
    """
    filtered = list(f0_by_bin)
    for index in range(1, len(f0_by_bin) - 1):
        window = f0_by_bin[index - 1:index + 2]
        if all(value is not None for value in window):
            filtered[index] = float(np.median(window))
    return filtered


def _spectral_by_bin(samples: np.ndarray, sample_rate: int, bin_count: int):
    """Spectral centroid and high/low band-energy ratio per 100 ms bin."""
    bin_samples = int(round(sample_rate * BIN_SEC))
    fft_size = 4096
    window = np.hanning(bin_samples)
    freqs = np.fft.rfftfreq(fft_size, d=1.0 / sample_rate)

    centroid_mask = (freqs >= CENTROID_BAND_HZ[0]) & (freqs <= CENTROID_BAND_HZ[1])
    low_mask = (freqs >= LOW_BAND_HZ[0]) & (freqs < LOW_BAND_HZ[1])
    high_mask = (freqs >= HIGH_BAND_HZ[0]) & (freqs <= HIGH_BAND_HZ[1])

    centroids: list[float | None] = []
    ratios_db: list[float | None] = []
    for index in range(bin_count):
        frame = samples[index * bin_samples:(index + 1) * bin_samples]
        if frame.size < bin_samples:
            frame = np.pad(frame, (0, bin_samples - frame.size))
        spectrum = np.fft.rfft(frame * window, n=fft_size)
        power = np.abs(spectrum) ** 2

        centroid_power = power[centroid_mask]
        total = float(np.sum(centroid_power))
        if total <= 1e-20:
            centroids.append(None)
            ratios_db.append(None)
            continue
        centroids.append(float(np.sum(freqs[centroid_mask] * centroid_power) / total))

        low_energy = float(np.sum(power[low_mask]))
        high_energy = float(np.sum(power[high_mask]))
        if low_energy <= 1e-20:
            ratios_db.append(None)
        else:
            ratios_db.append(float(10.0 * math.log10(max(high_energy, 1e-20) / low_energy)))
    return centroids, ratios_db


def _segments_from_active(active: list[bool], f0_by_bin: list[float | None], duration: float):
    """Merge active bins into speech segments.

    Gaps of up to 200 ms are treated as part of the same utterance, so the
    reported pauses are the longer gaps between utterances.  A lone 100 ms
    active bin with no F0 is dropped as a likely click/transient.
    """
    runs: list[list[int]] = []
    start = None
    for index, is_active in enumerate(active + [False]):
        if is_active and start is None:
            start = index
        elif not is_active and start is not None:
            runs.append([start, index])  # end bin is exclusive
            start = None

    merged: list[list[int]] = []
    for run in runs:
        if merged and run[0] - merged[-1][1] <= 2:
            merged[-1][1] = run[1]
        else:
            merged.append(list(run))

    kept = [
        run for run in merged
        if run[1] - run[0] >= 2 or any(f0_by_bin[i] is not None for i in range(run[0], run[1]))
    ]
    if not kept and merged:
        # A very short recording/interjection should not vanish entirely.
        kept = [max(merged, key=lambda run: run[1] - run[0])]

    segments = []
    for start_bin, end_bin in kept:
        start_sec = start_bin * BIN_SEC
        end_sec = min(duration, end_bin * BIN_SEC)
        segments.append({
            "start_sec": _round(start_sec, 2),
            "end_sec": _round(end_sec, 2),
            "duration_sec": _round(max(0.0, end_sec - start_sec), 2),
            "_start_bin": start_bin,
            "_end_bin": end_bin,
        })
    return segments


def analyze_samples(samples: np.ndarray, sample_rate: int) -> dict:
    samples = np.asarray(samples, dtype=np.float64).reshape(-1)
    if samples.size == 0:
        raise AudioFeaturesError("recording contains no audio samples")

    duration = samples.size / float(sample_rate)
    bin_samples = int(round(sample_rate * BIN_SEC))
    bin_count = max(1, int(math.ceil(samples.size / bin_samples)))

    rms_dbfs: list[float] = []
    for index in range(bin_count):
        frame = samples[index * bin_samples:(index + 1) * bin_samples]
        rms = float(np.sqrt(np.mean(frame ** 2))) if frame.size else 0.0
        rms_dbfs.append(max(-90.0, 20.0 * math.log10(max(rms, 1e-7))))

    f0_by_bin, confidence_by_bin = _pitch_by_bin(samples, sample_rate, bin_count)
    centroid_by_bin, ratio_by_bin = _spectral_by_bin(samples, sample_rate, bin_count)

    noise_floor_db = _percentile(rms_dbfs, 10)
    peak_db = max(rms_dbfs) if rms_dbfs else -90.0
    if noise_floor_db is None:
        noise_floor_db = -90.0
    # Adaptive threshold: quiet recordings and noisy rooms should not need
    # the same absolute cut-off.  A confidently voiced bin can still count
    # as speech slightly below the RMS threshold (soft voicing).
    threshold_db = max(
        noise_floor_db + 10.0,
        min(peak_db - 30.0, noise_floor_db + 18.0),
        -62.0,
    )
    if peak_db - noise_floor_db < 10.0:
        # No real quiet part to learn the noise floor from (e.g. talking
        # through the whole clip, or a steady tone): the relative threshold
        # would sit above every bin.  Fall back to "has F0 and is audible",
        # so continuous speech is kept while steady noise (no F0) is not.
        active = [f0 is not None and rms >= -62.0 for rms, f0 in zip(rms_dbfs, f0_by_bin)]
    else:
        active = [
            rms >= threshold_db or (f0 is not None and rms >= noise_floor_db + 6.0)
            for rms, f0 in zip(rms_dbfs, f0_by_bin)
        ]

    segments = _segments_from_active(active, f0_by_bin, duration)
    in_speech = [False] * bin_count
    for segment in segments:
        for index in range(segment["_start_bin"], min(segment["_end_bin"], bin_count)):
            in_speech[index] = True

    # Keep the curves internally consistent: pitch/spectral values outside
    # a kept speech segment are usually noise, hum or a transient.
    f0_curve = _median_filter_f0(
        [f0 if in_speech[i] else None for i, f0 in enumerate(f0_by_bin)]
    )
    confidence_curve = [
        confidence_by_bin[i] if f0_curve[i] is not None else None
        for i in range(bin_count)
    ]
    centroid_curve = [v if in_speech[i] else None for i, v in enumerate(centroid_by_bin)]
    ratio_curve = [v if in_speech[i] else None for i, v in enumerate(ratio_by_bin)]

    pauses = []
    for previous, following in zip(segments, segments[1:]):
        start_sec = previous["end_sec"]
        end_sec = following["start_sec"]
        pauses.append({
            "start_sec": start_sec,
            "end_sec": end_sec,
            "duration_sec": _round(end_sec - start_sec, 2),
        })

    public_segments = [
        {key: segment[key] for key in ("start_sec", "end_sec", "duration_sec")}
        for segment in segments
    ]
    speech_bins = [i for i, value in enumerate(in_speech) if value]
    voiced_bins = [i for i, value in enumerate(f0_curve) if value is not None]
    f0_values = [float(f0_curve[i]) for i in voiced_bins]
    confidence_values = [float(confidence_curve[i]) for i in voiced_bins
                         if confidence_curve[i] is not None]

    def rms_point(index):
        if index is None:
            return None
        return {"t_sec": _round(index * BIN_SEC, 2), "rms_dbfs": _round(rms_dbfs[index], 1)}

    loudest_bin = max(speech_bins, key=lambda i: rms_dbfs[i]) if speech_bins else None
    quietest_voiced_bin = min(voiced_bins, key=lambda i: rms_dbfs[i]) if voiced_bins else None
    quietest_bin = min(range(bin_count), key=lambda i: rms_dbfs[i]) if bin_count else None

    centroid_values = [float(v) for v in centroid_curve if v is not None]
    ratio_values = [float(v) for v in ratio_curve if v is not None]
    ratio_median_db = _percentile(ratio_values, 50)

    return {
        "ok": True,
        "method": (
            "ffmpeg decode to mono PCM; Parselmouth/Praat autocorrelation F0 "
            "sampled as the median of voiced 10 ms frames in each 100 ms bin, "
            "accepted range 70-400 Hz, 3-bin median filtered; "
            "RMS and spectral measures per 100 ms bin"
        ),
        "duration_sec": _round(duration, 3),
        "analysis_sample_rate_hz": sample_rate,
        "speech_segments": public_segments,
        "speech_start_sec": public_segments[0]["start_sec"] if public_segments else None,
        "speech_end_sec": public_segments[-1]["end_sec"] if public_segments else None,
        "total_speech_sec": _round(sum(s["duration_sec"] for s in public_segments), 2),
        "leading_silence_sec": public_segments[0]["start_sec"] if public_segments else _round(duration, 2),
        "trailing_silence_sec": (
            _round(max(0.0, duration - public_segments[-1]["end_sec"]), 2)
            if public_segments else 0.0
        ),
        "pauses": pauses,
        "pause_definition": "gaps between speech segments; gaps up to 0.2 s are merged into one segment",
        "vad": {
            "noise_floor_dbfs": _round(noise_floor_db, 1),
            "threshold_dbfs": _round(threshold_db, 1),
        },
        "f0_hz": {
            "mean": _round(np.mean(f0_values), 1) if f0_values else None,
            "median": _round(_percentile(f0_values, 50), 1),
            "min": _round(min(f0_values), 1) if f0_values else None,
            "max": _round(max(f0_values), 1) if f0_values else None,
            "p10": _round(_percentile(f0_values, 10), 1),
            "p90": _round(_percentile(f0_values, 90), 1),
            "voiced_bin_count": len(voiced_bins),
            "total_bin_count": bin_count,
            "speech_bin_count": len(speech_bins),
            # voiced_ratio: voiced bins over the whole recording.
            # voiced_ratio_of_speech: voiced bins over speech bins only.
            "voiced_ratio": _round(len(voiced_bins) / bin_count, 3) if bin_count else None,
            "voiced_ratio_of_speech": (
                _round(len(voiced_bins) / len(speech_bins), 3) if speech_bins else None
            ),
            "speech_ratio": _round(len(speech_bins) / bin_count, 3) if bin_count else None,
            "confidence_median": _round(_percentile(confidence_values, 50), 3),
            "confidence_note": "Praat pitch strength 0-1, higher is more reliable; not a calibrated probability",
            "pitch_range_hz": [PITCH_FLOOR_HZ, PITCH_CEILING_HZ],
        },
        "rms_dbfs": {
            "loudest_speech": rms_point(loudest_bin),
            "quietest_voiced": rms_point(quietest_voiced_bin),
            "quietest_overall": rms_point(quietest_bin),
            "median_speech": _round(_percentile([rms_dbfs[i] for i in speech_bins], 50), 1),
        },
        "spectral": {
            "centroid_hz": {
                "median_speech": _round(_percentile(centroid_values, 50), 0),
                "mean_speech": _round(np.mean(centroid_values), 0) if centroid_values else None,
                "band_hz": list(CENTROID_BAND_HZ),
            },
            "high_low_energy_ratio": {
                "median_db": _round(ratio_median_db, 1),
                "median_ratio": (
                    _round(10 ** (ratio_median_db / 10.0), 4)
                    if ratio_median_db is not None else None
                ),
                "low_band_hz": list(LOW_BAND_HZ),
                "high_band_hz": list(HIGH_BAND_HZ),
                "note": (
                    "higher/less negative means relatively more high-frequency energy; "
                    "breathiness can raise it, but fricatives and noise can too"
                ),
            },
        },
        "curve": {
            "step_sec": BIN_SEC,
            "start_sec": 0.0,
            "bin_definition": "index i covers i*0.1 to (i+1)*0.1 seconds; null means unvoiced or non-speech for that measure",
            "f0_hz": [_round(v, 0) for v in f0_curve],
            "f0_confidence": [_round(v, 3) for v in confidence_curve],
            "rms_dbfs": [_round(v, 1) for v in rms_dbfs],
            "spectral_centroid_hz": [_round(v, 0) for v in centroid_curve],
            "high_low_ratio_db": [_round(v, 1) for v in ratio_curve],
        },
    }


def analyze_audio_file(path: str | Path) -> dict:
    samples, sample_rate = decode_audio_file(Path(path))
    return analyze_samples(samples, sample_rate)
