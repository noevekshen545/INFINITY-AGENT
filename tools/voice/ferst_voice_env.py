#!/usr/bin/env python3
"""Окружение локальных голосовых движков INFINITY-AGENT (faster-whisper, Silero, pip).

Добавляет каталог пакетов, установленных в один клик (FERST_VOICE_SITE), в sys.path и
DLL-поиск Windows. Импортируется helper-скриптами до импорта тяжёлых библиотек.
"""
from __future__ import annotations

import os
import sys


def dll_dirs(site: str) -> list[str]:
    """Каталоги site с DLL для Windows: torch, ctranslate2, onnxruntime, numpy/av и все *.libs."""
    out = [site]
    rels = [
        "torch/lib", "torch/bin", "ctranslate2", "ctranslate2.libs", "onnxruntime/capi",
        "numpy.libs", "av.libs", "PyAV.libs", "tokenizers", "huggingface_hub",
    ]
    for rel in rels:
        out.append(os.path.join(site, *rel.split("/")))
    try:
        for name in os.listdir(site):
            low = name.lower()
            if low.endswith(".libs") or low in ("torch", "ctranslate2", "av", "onnxruntime"):
                out.append(os.path.join(site, name))
    except Exception:
        pass
    seen: set[str] = set()
    result: list[str] = []
    for d in out:
        if d in seen or not os.path.isdir(d):
            continue
        seen.add(d)
        result.append(d)
    return result


def _add_dll_dirs(site: str) -> None:
    if os.name != "nt":
        return
    for d in dll_dirs(site):
        try:
            os.add_dll_directory(d)
        except Exception:
            pass


def setup() -> str:
    site = os.environ.get("FERST_VOICE_SITE", "").strip()
    if site and os.path.isdir(site):
        if site not in sys.path:
            sys.path.insert(0, site)
        _add_dll_dirs(site)
    torch_home = os.environ.get("TORCH_HOME", "").strip()
    if torch_home:
        try:
            os.makedirs(torch_home, exist_ok=True)
        except Exception:
            pass
    return site


SITE = setup()

if __name__ == "__main__":
    print(SITE)
