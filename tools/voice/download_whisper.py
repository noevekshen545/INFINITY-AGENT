#!/usr/bin/env python3
"""Скачивание модели faster-whisper в локальную папку для установки в один клик.

Запускается из src/voice-install.js:
  python tools/voice/download_whisper.py --model small --output-dir <папка>
Печатает строку MODEL_PATH=<путь к папке с весами>.
"""
from __future__ import annotations

import argparse
import os
import sys

try:
    # Встроенный Python (embedded) работает в изолированном режиме без каталога скрипта в sys.path.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import ferst_voice_env  # noqa: F401  (добавляет FERST_VOICE_SITE в sys.path)
except Exception:
    pass

REPO_MAP = {
    "tiny": "Systran/faster-whisper-tiny",
    "tiny.en": "Systran/faster-whisper-tiny.en",
    "base": "Systran/faster-whisper-base",
    "base.en": "Systran/faster-whisper-base.en",
    "small": "Systran/faster-whisper-small",
    "small.en": "Systran/faster-whisper-small.en",
    "medium": "Systran/faster-whisper-medium",
    "medium.en": "Systran/faster-whisper-medium.en",
    "large-v2": "Systran/faster-whisper-large-v2",
    "large-v3": "Systran/faster-whisper-large-v3",
    "large-v3-turbo": "mobiuslabsgmbh/faster-whisper-large-v3-turbo",
    "distil-large-v3": "Systran/faster-distil-whisper-large-v3",
}


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="Download faster-whisper model")
    parser.add_argument("--model", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()
    model = (args.model or "").strip()
    out_dir = os.path.abspath(args.output_dir)
    os.makedirs(out_dir, exist_ok=True)
    path = ""
    try:
        from faster_whisper.utils import download_model
        try:
            path = download_model(model, output_dir=out_dir)
        except TypeError:
            path = download_model(model, output_dir=out_dir, local_files_only=False)
    except Exception as first_exc:
        sys.stderr.write(f"download_model недоступен ({first_exc}); пробую huggingface_hub.snapshot_download\n")
        try:
            from huggingface_hub import snapshot_download
            repo = REPO_MAP.get(model, model if "/" in model else f"Systran/faster-whisper-{model}")
            path = snapshot_download(repo_id=repo, local_dir=out_dir)
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f"Не удалось скачать модель {model}: {type(exc).__name__}: {exc}\n")
            return 2
    if not path:
        path = out_dir
    sys.stdout.write("MODEL_PATH=" + os.path.abspath(str(path)) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
