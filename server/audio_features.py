"""掌心窗录音声学特征。

对一段录音（手机上传的 m4a / AAC）计算可量化的声音特征，返回纯 JSON 可序列化的 dict，
不返回音频本身。只依赖 numpy 和 av（PyAV 的 wheel 自带 ffmpeg 解码库，不需要系统装 ffmpeg）。

基频用 YIN 算法（librosa.pyin 的基础算法）逐 10 ms 估计，再按 100 ms 汇总成曲线。

输出字段（时间单位都是秒，频率 Hz，响度 dBFS）：
- duration_s：总时长
- speech：有声段，总体起止 + 每一段起止
- f0：均值、最低、最高（另给 p5/p95 稳健值，防倍频误差），每 100 ms 一个点的曲线（无声为 null）
- rms：每 100 ms 一个点的响度曲线，最轻 / 最响的位置（只在有声段里找）
- pauses：句中每段静音的起止和时长
- spectrum：频谱重心（均值 + 每 100 ms 曲线），高低频能量比，周期性（越低气声越多）
"""
from __future__ import annotations

import math
from pathlib import Path

import numpy as np

SR = 16000          # 分析采样率
STEP = 0.1          # 输出曲线步长 100 ms
F0_HOP = 0.01       # 基频内部估计步长 10 ms
F0_MIN, F0_MAX = 70.0, 400.0   # 超出这个范围的估计直接丢掉
MEDIAN_K = 5      # 基频中值滤波窗口：5 个 10 ms 点
YIN_THRESHOLD = 0.15
MIN_PAUSE_S = 0.2   # 短于这个的静音不算停顿
MIN_SPEECH_S = 0.1  # 短于这个的有声段当噪声丢掉
LOW_BAND = (80.0, 1000.0)
HIGH_BAND = (4000.0, 8000.0)


def _r(x, nd=1):
    if x is None:
        return None
    x = float(x)
    if math.isnan(x) or math.isinf(x):
        return None
    return round(x, nd)


def decode_mono(path: str | Path, sr: int = SR) -> np.ndarray:
    import av

    out = []
    with av.open(str(path)) as container:
        stream = next(s for s in container.streams if s.type == "audio")
        resampler = av.AudioResampler(format="flt", layout="mono", rate=sr)
        for frame in container.decode(stream):
            for f in resampler.resample(frame):
                out.append(f.to_ndarray().reshape(-1))
        for f in resampler.resample(None):
            out.append(f.to_ndarray().reshape(-1))
    if not out:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(out).astype(np.float32)


def _frames(y: np.ndarray, win: int, hop: int) -> np.ndarray:
    n = 1 + max(0, (len(y) - 1) // hop)
    pad = np.pad(y, (0, max(0, (n - 1) * hop + win - len(y))))
    idx = np.arange(win)[None, :] + hop * np.arange(n)[:, None]
    return pad[idx]


def _yin(y: np.ndarray, sr: int):
    """返回每 10 ms 的 (f0 数组, 非周期性数组)；无声处 f0 为 nan。"""
    hop = int(F0_HOP * sr)
    tau_min = int(sr / F0_MAX)
    tau_max = int(sr / F0_MIN)
    win = tau_max * 2 + 2
    allfr = _frames(np.pad(y, (win // 2, win // 2)), win, hop)
    parts = [_yin_block(allfr[i : i + 400], sr, tau_min, tau_max, win) for i in range(0, allfr.shape[0], 400)]
    f0 = np.concatenate([p[0] for p in parts]); aper = np.concatenate([p[1] for p in parts])
    n = f0.size
    f0[(f0 < F0_MIN) | (f0 > F0_MAX)] = np.nan
    # 1) 去掉孤立的倍频/半频跳点：和前后邻居都差半个八度以上
    lg = np.log2(f0)
    for i in range(1, n - 1):
        if np.isnan(lg[i]):
            continue
        nb = [lg[j] for j in (i - 1, i + 1) if not np.isnan(lg[j])]
        if not nb or all(abs(lg[i] - v) > 0.5 for v in nb):
            f0[i] = np.nan
    # 2) 5 点中值滤波（只在有基频的点上做，忽略无声点）
    sm = f0.copy()
    h = MEDIAN_K // 2
    for i in range(n):
        if np.isnan(f0[i]):
            continue
        win_vals = f0[max(0, i - h) : i + h + 1]
        win_vals = win_vals[~np.isnan(win_vals)]
        sm[i] = np.median(win_vals)
    return sm, aper


def _yin_block(fr, sr, tau_min, tau_max, win):
    """分块算，避免长录音一次占太多内存（Render 免费实例只有 512 MB）。"""
    fr = fr.astype(np.float64) - fr.mean(axis=1, keepdims=True)
    w = win - tau_max  # 用于差分的长度
    # 差分函数 d(tau) = sum (x[j] - x[j+tau])^2，用 FFT 自相关加速
    nfft = 1 << int(np.ceil(np.log2(2 * win)))
    head = fr.copy(); head[:, w:] = 0  # 只取前 w 个样本与整帧做互相关
    acf = np.fft.irfft(np.conj(np.fft.rfft(head, nfft, axis=1)) * np.fft.rfft(fr, nfft, axis=1), nfft, axis=1)[:, : tau_max + 1]
    sq = np.cumsum(fr ** 2, axis=1)
    sq = np.concatenate([np.zeros((fr.shape[0], 1)), sq], axis=1)
    e0 = sq[:, w] - sq[:, 0]
    taus = np.arange(tau_max + 1)
    e_tau = sq[:, w + taus] - sq[:, taus]
    d = e0[:, None] + e_tau - 2 * acf
    d[:, 0] = 0
    cum = np.cumsum(d[:, 1:], axis=1) / np.arange(1, tau_max + 1)[None, :]
    cmnd = np.ones_like(d)
    cmnd[:, 1:] = d[:, 1:] / np.maximum(cum, 1e-12)

    n = cmnd.shape[0]
    f0 = np.full(n, np.nan)
    aper = np.ones(n)
    seg = cmnd[:, tau_min : tau_max + 1]
    for i in range(n):
        row = seg[i]
        below = np.where(row < YIN_THRESHOLD)[0]
        if not below.size:
            # 没有点低于绝对阈值（气声/噪声大）：放宽到"全局最小值 + 0.1"，仍取最小的周期，
            # 避免直接取全局最小导致选到 2 倍、3 倍周期（低八度错误）
            below = np.where(row < row.min() + 0.1)[0]
        if below.size:
            k = below[0]
            while k + 1 < row.size and row[k + 1] < row[k]:
                k += 1
        else:
            k = int(np.argmin(row))
        aper[i] = float(row[k])
        if row[k] > 0.35:  # 太不周期 → 当作无声
            continue
        t = k + tau_min
        if 1 <= t < tau_max:  # 抛物线插值
            a, b, c = cmnd[i, t - 1], cmnd[i, t], cmnd[i, t + 1]
            den = a - 2 * b + c
            t = t + (0.5 * (a - c) / den if abs(den) > 1e-12 else 0.0)
        f0[i] = sr / t
    return f0, aper


def _segments(mask: np.ndarray, step: float):
    segs, start = [], None
    for i, v in enumerate(mask):
        if v and start is None:
            start = i
        elif not v and start is not None:
            segs.append([start * step, i * step]); start = None
    if start is not None:
        segs.append([start * step, len(mask) * step])
    return segs


def compute_features(path: str | Path) -> dict:
    return compute_from_array(decode_mono(path))


def compute_from_array(y: np.ndarray) -> dict:
    duration = len(y) / SR
    if duration < 0.05:
        return {"ok": False, "error": "audio too short", "duration_s": _r(duration, 2)}

    hop = int(STEP * SR)
    fr = _frames(y, hop, hop)                      # 不重叠 100 ms 帧
    n = fr.shape[0]
    rms = np.sqrt(np.mean(fr ** 2, axis=1) + 1e-12)
    db = 20 * np.log10(rms + 1e-9)

    # 有声 / 静音：相对最响帧 35 dB 以内，且比底噪高 8 dB
    floor = np.percentile(db, 10)
    thr = max(db.max() - 35.0, floor + 8.0)
    if db.max() - floor < 8.0:      # 整段几乎一样响（全是噪声或全是声音）
        thr = db.max() - 35.0
    voiced = db > thr
    segs = [s for s in _segments(voiced, STEP) if s[1] - s[0] >= MIN_SPEECH_S - 1e-9]
    # 合并间隔太短的段
    merged = []
    for s in segs:
        if merged and s[0] - merged[-1][1] < MIN_PAUSE_S - 1e-9:
            merged[-1][1] = s[1]
        else:
            merged.append(list(s))
    segs = merged
    vmask = np.zeros(n, dtype=bool)
    for a, b in segs:
        vmask[int(round(a / STEP)) : int(round(b / STEP))] = True

    # 基频
    f0_10ms, aper_10ms = _yin(y, SR)
    per = int(round(STEP / F0_HOP))
    f0_curve, aper_curve, conf_curve = [], [], []
    for i in range(n):
        chunk = f0_10ms[i * per : (i + 1) * per]
        chunk = chunk[~np.isnan(chunk)]
        f0_curve.append(_r(np.median(chunk)) if vmask[i] and chunk.size >= per // 3 else None)
        a = aper_10ms[i * per : (i + 1) * per]
        aper_curve.append(float(np.median(a)) if a.size else 1.0)
        conf_curve.append(_r(1.0 - min(1.0, aper_curve[-1]), 2) if vmask[i] else None)
    f0_all = np.array([v for i, v in enumerate(f0_10ms) if not np.isnan(v) and i // per < n and vmask[i // per]])
    if f0_all.size:
        f0_stats = {
            "mean_hz": _r(f0_all.mean()), "min_hz": _r(f0_all.min()), "max_hz": _r(f0_all.max()),
            "p5_hz": _r(np.percentile(f0_all, 5)), "p95_hz": _r(np.percentile(f0_all, 95)),
            "voiced_ratio": _r(f0_all.size / max(1, int(vmask.sum()) * per), 2),
        }
    else:
        f0_stats = {"mean_hz": None, "min_hz": None, "max_hz": None, "p5_hz": None, "p95_hz": None, "voiced_ratio": 0.0}

    # 响度
    vi = np.where(vmask)[0]
    if vi.size:
        q, l = vi[np.argmin(db[vi])], vi[np.argmax(db[vi])]
        quietest = {"t_s": _r(q * STEP + STEP / 2, 2), "db": _r(db[q])}
        loudest = {"t_s": _r(l * STEP + STEP / 2, 2), "db": _r(db[l])}
    else:
        quietest = loudest = None

    # 停顿：有声段之间的静音
    pauses = [
        {"start_s": _r(segs[i][1], 2), "end_s": _r(segs[i + 1][0], 2), "dur_s": _r(segs[i + 1][0] - segs[i][1], 2)}
        for i in range(len(segs) - 1)
    ]

    # 频谱：重心 + 高低频能量比
    win = np.hanning(hop)
    mag2 = np.abs(np.fft.rfft(fr * win, axis=1)) ** 2
    freqs = np.fft.rfftfreq(hop, 1 / SR)
    centroid = (mag2 * freqs).sum(axis=1) / np.maximum(mag2.sum(axis=1), 1e-12)
    lo = mag2[:, (freqs >= LOW_BAND[0]) & (freqs < LOW_BAND[1])].sum(axis=1)
    hi = mag2[:, (freqs >= HIGH_BAND[0]) & (freqs < HIGH_BAND[1])].sum(axis=1)
    if vi.size:
        cen_mean = _r(centroid[vi].mean(), 0)
        ratio_db = _r(10 * np.log10(hi[vi].sum() / max(lo[vi].sum(), 1e-12)))
        aper_mean = _r(np.mean([aper_curve[i] for i in vi]), 3)
    else:
        cen_mean = ratio_db = aper_mean = None
    cen_curve = [_r(centroid[i], 0) if vmask[i] else None for i in range(n)]

    return {
        "ok": True,
        "duration_s": _r(duration, 2),
        "frame_step_s": STEP,
        "curve_note": "曲线第 i 个点代表 i*0.1 到 (i+1)*0.1 秒；null 表示该处无声或测不到基频",
        "speech": {
            "start_s": _r(segs[0][0], 2) if segs else None,
            "end_s": _r(segs[-1][1], 2) if segs else None,
            "total_voiced_s": _r(sum(b - a for a, b in segs), 2),
            "segments": [{"start_s": _r(a, 2), "end_s": _r(b, 2)} for a, b in segs],
        },
        "f0": {
            "algorithm": "YIN（差分函数 + 累积均值归一化 + 绝对阈值 0.15 + 抛物线插值），每 10 ms 一个估计；非周期性 > 0.35 判为无基频；范围锁 70-400 Hz，超出丢弃；再剔除孤立倍频跳点并做 5 点中值滤波，最后每 100 ms 取中位数",
            **f0_stats,
            "voiced_ratio_note": "有声段（按响度判定）里，成功测到可信基频的 10 ms 帧占比；气声多时会偏低",
            "curve_hz": f0_curve,
            "confidence_curve": conf_curve,
            "confidence_note": "每 100 ms 的基频置信度 0-1（=1-YIN 非周期性），null 为静音；< 0.65 的点基本不可信，建议忽略对应的 curve_hz",
        },
        "rms": {
            "curve_db": [_r(v) for v in db],
            "quietest_voiced": quietest,
            "loudest": loudest,
            "silence_threshold_db": _r(thr),
        },
        "pauses": pauses,
        "spectrum": {
            "centroid_mean_hz": cen_mean,
            "centroid_curve_hz": cen_curve,
            "high_low_ratio_db": ratio_db,
            "high_low_bands_hz": [list(HIGH_BAND), list(LOW_BAND)],
            "high_low_note": "4-8 kHz 能量 / 80-1000 Hz 能量，dB；越高说明高频气流噪声越多、越偏气声",
            "aperiodicity_mean": aper_mean,
            "aperiodicity_note": "0-1，有声段平均非周期性；越高声带振动越不规整、气声/沙哑越多",
        },
    }


def selftest() -> dict:
    """用已知音高的合成信号检验基频算法有没有写错。"""
    rng = np.random.default_rng(0)
    t = np.arange(int(1.5 * SR)) / SR
    sil = np.zeros(int(0.3 * SR))
    cases = {}

    def run(name, sig, expect):
        y = np.concatenate([sil, sig, sil]).astype(np.float32) + rng.normal(0, 1e-4, len(sil) * 2 + len(sig)).astype(np.float32)
        r = compute_from_array(y)
        f = r["f0"]
        cases[name] = {
            "expected_hz": expect, "mean_hz": f["mean_hz"], "min_hz": f["min_hz"], "max_hz": f["max_hz"],
            "voiced_ratio": f["voiced_ratio"],
            "pass": f["mean_hz"] is not None and abs(f["mean_hz"] - expect) / expect < 0.02,
        }

    run("sine_220", 0.3 * np.sin(2 * np.pi * 220 * t), 220.0)
    run("sine_110", 0.3 * np.sin(2 * np.pi * 110 * t), 110.0)
    harm = sum(np.sin(2 * np.pi * 220 * k * t) / k for k in range(1, 8))
    run("harmonic_220", 0.15 * harm, 220.0)
    # 模拟气声：弱周期成分 + 强宽带噪声（信噪比约 3 dB）
    breathy = 0.1 * harm + rng.normal(0, 0.1 * np.std(harm) * 0.7, len(t))
    run("breathy_220", breathy, 220.0)
    basic = ["sine_220", "sine_110", "harmonic_220"]
    return {"ok": all(cases[k]["pass"] for k in basic), "note": "ok 只看纯净信号；breathy_220 是模拟气声，用来看退化程度", "cases": cases}


if __name__ == "__main__":
    import json, sys
    out = selftest() if len(sys.argv) < 2 or sys.argv[1] == "--selftest" else compute_features(sys.argv[1])
    print(json.dumps(out, ensure_ascii=False, indent=1))
