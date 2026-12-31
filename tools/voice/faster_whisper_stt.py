#!/usr/bin/env python3
"""Локальное распознавание речи для INFINITY-AGENT через faster-whisper.

Запускается из src/voice.js (движок типа «faster-whisper»):
  python tools/voice/faster_whisper_stt.py --input audio.wav --model small --language ru

Требуется Python-пакет faster-whisper:
  pip install faster-whisper
Модель можно указать именем (tiny/base/small/medium/large-v3/large-v3-turbo —
скачается при первом запуске) или путём к локальной папке с весами CTranslate2.
Результат печатается в stdout одной строкой (UTF-8).
"""
from __future__ import annotations

import argparse
import os
import sys

try:
    # Встроенный Python (embedded) работает в изолированном режиме без каталога скрипта в sys.path.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import ferst_voice_env  # noqa: F401  (FERST_VOICE_SITE -> sys.path/DLL)
except Exception:
    pass


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="faster-whisper STT for INFINITY-AGENT")
    parser.add_argument("--input", required=True)
    parser.add_argument("--model", default="small")
    parser.add_argument("--language", default="ru")
    parser.add_argument("--device", default="auto")
    parser.add_argument("--compute-type", default="auto")
    parser.add_argument("--threads", type=int, default=0)
    args = parser.parse_args()

    try:
        from faster_whisper import WhisperModel
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(
            "MODULE_MISSING: Python-пакет faster-whisper не установлен. "
            "Установите его в выбранный Python: pip install faster-whisper "
            f"({exc})\n"
        )
        return 3

    device = (args.device or "auto").strip().lower()
    compute_type = (args.compute_type or "auto").strip().lower()
    if device in ("", "auto"):
        # CUDA используем только если сам torch сообщает о доступной видеокарте:
        # без torch/CUDA-библиотек ctranslate2 падает на cublas64_12.dll.
        cuda_ok = False
        try:
            import torch  # noqa: F401
            cuda_ok = bool(torch.cuda.is_available())
        except Exception:
            cuda_ok = False
        device = "cuda" if cuda_ok else "cpu"
    chosen_compute = compute_type
    if chosen_compute in ("", "auto"):
        chosen_compute = "float16" if device == "cuda" else "int8"

    lang = (args.language or "ru").strip().lower().replace("_", "-")
    if lang == "auto":
        lang = ""
    else:
        lang = lang.split("-")[0] or None

    threads = args.threads or max(1, min(16, (os.cpu_count() or 4) // 2))

    def transcribe_on(dev: str, ctype: str) -> str:
        model = WhisperModel(args.model, device=dev, compute_type=ctype, cpu_threads=threads)
        segments, _info = model.transcribe(
            args.input,
            language=lang or None,
            beam_size=1,
            best_of=1,
            temperature=0.0,
            vad_filter=False,
            condition_on_previous_text=False,
            without_timestamps=True,
            word_timestamps=False,
        )
        return " ".join((seg.text or "").strip() for seg in segments).strip()

    try:
        try:
            text = transcribe_on(device, chosen_compute)
        except Exception as exc:  # noqa: BLE001
            if device != "cuda":
                raise
            sys.stderr.write(f"faster-whisper: CUDA недоступна ({type(exc).__name__}: {exc}); пробую CPU\n")
            text = transcribe_on("cpu", "int8" if compute_type in ("", "auto") else compute_type)
        sys.stdout.write(text + "\n")
        return 0
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"faster-whisper: {type(exc).__name__}: {exc}\n")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
