#!/usr/bin/env python3
"""Gemini transcription / impression for a 掌心窗 recording.

Run in the background right after upload (when the backend is awake), and
stored as gem_<stem>.json so latest_audio only reads a file.  Needs
GEMINI_API_KEY in this service's environment; without it the MCP service
calls Gemini itself as before.

The two prompts must stay identical to GEMINI_AUDIO_PROMPT_COMPACT /
GEMINI_AUDIO_PROMPT_FULL in mcp/server.js (the MCP side uses them as its
fallback and checks `prompt` to see which one was used).
"""

from __future__ import annotations

import base64
import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path

MODEL = "gemini-3.6-flash"

PROMPT_COMPACT = "请分析这段音频，按以下结构用中文输出，只输出这四部分，不要增加其他标题：\n\n1. 【完整转写】：把说话内容逐字转写出来。\n\n2. 【重音/加重的词】：有没有哪个字或词说得比其他部分更用力、更强调，如果有请直接引用是哪个词；没有明显重音就写“无明显”。\n\n3. 【整体印象】：一两句话总结整体的情绪状态和说话人当下的心理状态，可以带一点你自己的感受和判断，不用完全客观克制。\n\n4. 【音色质感】：清亮/沙哑/气声/浑重/纤细/鼻音重（可以多选或组合描述），具体到哪一句、哪个词体现了这个感觉，不要只堆笼统形容词。\n\n不要输出逐句语气分析、语速、音调走向、停顿、音量、音调范围或共鸣位置，这些会由另外的声学特征数据提供。"

PROMPT_FULL = "请分析这段音频，按以下结构用中文输出：\n\n1. 【完整转写】：把说话内容逐字转写出来。\n\n2. 【逐句语气分析】：把转写内容按自然停顿切成若干句/短语，每一句单独一行，标注：\n   - 语速（明显偏快 / 正常 /偏慢，能感觉出来的具体变化就说，感觉不出来就跳过这条）\n   - 音调走向（这句话整体是上扬、下沉、还是平稳；如果句尾有明显的上扬或下坠，说明是哪种）\n   - 重音/加重的词（这句话里有没有哪个字或词说得比其他部分更用力、更强调，如果有请直接引用是哪个词）\n   - 停顿（这句话说完之后、或句子中间，有没有明显的停顿或换气，停顿感觉长还是短）\n   - 音量（这句话比整体音量更大声还是更轻，还是没有明显变化）\n   如果某一句在某个维度上没有明显特征，直接跳过那一条，不要为了凑格式硬编一个，宁可少写也不要空泛的形容词堆砌。\n\n3. 【整体印象】：一两句话总结整体的情绪状态和说话人当下的心理状态，可以带一点你自己的感受和判断，不用完全客观克制。\n\n4. 【音色判断】：\n   - 音调：整体偏高/中/低，大概音区范围\n   - 音色质感：清亮/沙哑/气声/浑重/纤细/鼻音重（可以多选或组合描述）\n   - 共鸣位置：胸腔/喉部/头腔为主\n\n不要笼统地说'轻柔''平缓'这种大而化之的形容词就结束，要具体到\"哪一句、哪个词\"体现了这个感觉。"


def gemini_key() -> str:
    return os.environ.get("GEMINI_API_KEY", "").strip()


def analyze_with_gemini(path: Path, compact: bool, timeout: float = 90.0) -> dict:
    key = gemini_key()
    if not key:
        return {"ok": False, "error": "no_gemini_key"}
    audio_b64 = base64.b64encode(Path(path).read_bytes()).decode("ascii")
    body = json.dumps({
        "contents": [{
            "parts": [
                {"text": PROMPT_COMPACT if compact else PROMPT_FULL},
                {"inline_data": {"mime_type": "audio/mp4", "data": audio_b64}},
            ]
        }]
    }).encode("utf-8")
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent?key={key}"
    last = ""
    # Retry transient overload (429/5xx) twice, 2 s then 5 s apart.
    for wait in (0, 2, 5):
        if wait:
            time.sleep(wait)
        status = 0
        try:
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status = resp.status
                data = json.loads(resp.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as exc:
            status = exc.code
            try:
                data = json.loads(exc.read().decode("utf-8") or "{}")
            except Exception:
                data = {}
        except Exception as exc:
            last = str(exc)[:200]
            continue
        try:
            text = data["candidates"][0]["content"]["parts"][0]["text"]
        except (KeyError, IndexError, TypeError):
            text = ""
        if text:
            return {"ok": True, "prompt": "compact" if compact else "full", "text": text}
        last = json.dumps(data, ensure_ascii=False)[:200]
        if not (status == 429 or status >= 500):
            break
    return {"ok": False, "error": last or "gemini_failed"}
