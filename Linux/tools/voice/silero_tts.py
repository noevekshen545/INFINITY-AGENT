#!/usr/bin/env python3
"""Локальный синтез речи Silero для INFINITY-AGENT.

Запускается из src/voice.js (движок типа «silero»):
  python tools/voice/silero_tts.py --text "Привет" --out speech.wav --speaker xenia --model latest

Требуется Python с torch и numpy (устанавливаются в один клик из настроек голоса).
Модель Silero загружается через torch.hub (snakers4/silero-models) или напрямую по
актуальной версии из models.yml. При --model latest (по умолчанию) всегда выбирается
последняя доступная версия для языка (например, v5_6_ru).
"""
from __future__ import annotations

import argparse
import os
import re
import sys
import time
import wave

try:
    # Встроенный Python (embedded) работает в изолированном режиме без каталога скрипта в sys.path.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import ferst_voice_env  # noqa: F401  (FERST_VOICE_SITE -> sys.path/DLL)
except Exception:
    pass

MODELS_YML_URL = "https://raw.githubusercontent.com/snakers4/silero-models/master/models.yml"
LATEST_CACHE_TTL = 24 * 3600


def _latest_cache_file(lang: str) -> str:
    torch_home = os.environ.get("TORCH_HOME", "").strip()
    if not torch_home:
        return ""
    return os.path.join(torch_home, "silero_latest_%s.txt" % lang)


def _read_latest_cache(cache: str) -> tuple[str, float]:
    """Вернуть (версия, время записи) из кэша; поддерживает старый формат (только версия)."""
    if not cache:
        return "", 0.0
    try:
        if not os.path.exists(cache):
            return "", 0.0
        with open(cache, "r", encoding="utf-8") as fh:
            lines = [x.strip() for x in fh.read().splitlines() if x.strip()]
        if not lines:
            return "", 0.0
        version = lines[0]
        ts = 0.0
        if len(lines) > 1:
            try:
                ts = float(lines[1])
            except Exception:
                ts = 0.0
        if ts <= 0:
            try:
                ts = os.path.getmtime(cache)
            except Exception:
                ts = time.time()
        return version, ts
    except Exception:
        return "", 0.0


def _write_latest_cache(cache: str, version: str) -> None:
    if not cache:
        return
    try:
        os.makedirs(os.path.dirname(cache), exist_ok=True)
        with open(cache, "w", encoding="utf-8") as fh:
            fh.write(version + "\n" + str(time.time()) + "\n")
    except Exception:
        pass


def resolve_latest_model(lang: str, timeout: float = 8.0) -> str:
    """Определить последнюю версию TTS-модели Silero для языка (models.yml).

    Кэш обновляется раз в сутки (или принудительно при FERST_SILERO_FRESH=1); если сеть
    недоступна, используется последняя сохранённая версия, затем встроенный фолбэк.
    """
    lang = (lang or "ru").strip().lower().replace("_", "-").split("-")[0] or "ru"
    cache = _latest_cache_file(lang)
    force = os.environ.get("FERST_SILERO_FRESH", "").strip().lower() in ("1", "true", "yes")
    cached_version, cached_ts = _read_latest_cache(cache)
    if not force and cached_version and (time.time() - cached_ts) < LATEST_CACHE_TTL:
        return cached_version
    latest = ""
    try:
        import urllib.request
        req = urllib.request.Request(MODELS_YML_URL, headers={"User-Agent": "INFINITY-AGENT/1.9"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            text = resp.read().decode("utf-8", errors="replace")
        in_tts = False
        in_lang = False
        candidates = []
        for raw in text.splitlines():
            if not raw.strip() or raw.lstrip().startswith("#"):
                continue
            indent = len(raw) - len(raw.lstrip(" "))
            line = raw.strip()
            if indent == 0:
                in_tts = line.startswith("tts_models:")
                in_lang = False
                continue
            if not in_tts:
                continue
            if indent == 2 and line.endswith(":"):
                in_lang = (line[:-1].strip().strip("'\"") == lang)
                continue
            if in_lang and indent == 4 and line.endswith(":"):
                key = line[:-1].strip().strip("'\"")
                m = re.match(r"^v(\d+)(?:_(\d+))?_%s$" % re.escape(lang), key, re.I)
                if m:
                    candidates.append(((int(m.group(1)), int(m.group(2) or 0)), key))
        if candidates:
            candidates.sort()
            latest = candidates[-1][1]
    except Exception:
        latest = ""
    if latest:
        _write_latest_cache(cache, latest)
        return latest
    if cached_version:
        return cached_version
    # Фолбэк, если models.yml недоступен и кэша нет.
    fallback = {
        "ru": "v5_6_ru", "en": "v3_en", "de": "v3_de", "fr": "v3_fr", "es": "v3_es",
        "it": "v3_it", "ua": "v4_ua", "uk": "v4_ua",
    }
    return fallback.get(lang, "v5_5_%s" % lang)


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="Silero TTS for INFINITY-AGENT")
    parser.add_argument("--text", default="")
    parser.add_argument("--out", default="")
    parser.add_argument("--speaker", default="xenia")
    parser.add_argument("--lang", default="ru")
    parser.add_argument("--model", default="latest")
    parser.add_argument("--sample-rate", type=int, default=48000)
    parser.add_argument("--hub-dir", default="")
    parser.add_argument("--print-latest-model", action="store_true")
    parser.add_argument("--download-only", action="store_true")
    args = parser.parse_args()

    lang = (args.lang or "ru").strip().lower().replace("_", "-").split("-")[0] or "ru"
    raw_model = (args.model or "latest").strip()
    if args.print_latest_model:
        sys.stdout.write(resolve_latest_model(lang) + "\n")
        return 0
    if raw_model.lower() in ("", "latest", "auto"):
        model_version = resolve_latest_model(lang)
    else:
        model_version = raw_model

    text = (args.text or "").strip()
    if not text and not args.download_only:
        sys.stderr.write("silero: пустой текст\n")
        return 2

    try:
        import torch
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(
            "MODULE_MISSING: Python-пакет torch не установлен. "
            "Установите зависимости для Silero: pip install torch numpy "
            f"({exc})\n"
        )
        return 3

    # Разные версии моделей в torch.hub: language='ru', speaker='v5_5_ru' (v5),
    # для старых версий v4_ru и т.п. Если пользователь указал просто v5_ru — ок.
    repo = args.hub_dir or "snakers4/silero-models"
    hub_kwargs = dict(model="silero_tts", language=lang, speaker=model_version)
    if args.hub_dir:
        hub_kwargs["source"] = "local"
    try:
        # trust_repo появился в torch 2.x; для старых версий повторяем без него.
        try:
            loaded = torch.hub.load(repo, trust_repo=True, **hub_kwargs)
        except TypeError:
            loaded = torch.hub.load(repo, **hub_kwargs)
        model = loaded[0] if isinstance(loaded, (tuple, list)) else loaded
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"silero: не удалось загрузить модель {model_version} ({lang}): {exc}\n")
        return 2
    if args.download_only:
        sys.stdout.write("OK " + model_version + "\n")
        return 0
    if not args.out:
        sys.stderr.write("silero: не указан --out\n")
        return 2

    speaker = (args.speaker or "xenia").strip() or "xenia"
    speakers = list(getattr(model, "speakers", []) or [])
    if speakers and speaker not in speakers and speaker != "random":
        speaker = speakers[0]
    try:
        audio = model.apply_tts(text=text, speaker=speaker, sample_rate=args.sample_rate)
    except Exception:
        # Некоторые версии моделей не принимают sample_rate или текст с латиницей.
        try:
            audio = model.apply_tts(text=text, speaker=speaker)
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f"silero: ошибка синтеза: {type(exc).__name__}: {exc}\n")
            return 2

    try:
        import numpy as np
        samples = audio.detach().cpu().numpy() if hasattr(audio, "detach") else np.asarray(audio)
        samples = np.asarray(samples).reshape(-1)
        peak = float(np.max(np.abs(samples))) if samples.size else 0.0
        if peak > 1.0:
            samples = samples / peak
        pcm = (samples.clip(-1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"silero: не удалось преобразовать аудио в WAV: {exc}\n")
        return 2

    try:
        with wave.open(args.out, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(int(args.sample_rate) or 48000)
            wf.writeframes(pcm)
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"silero: не удалось записать {args.out}: {exc}\n")
        return 2
    sys.stdout.write("OK\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
