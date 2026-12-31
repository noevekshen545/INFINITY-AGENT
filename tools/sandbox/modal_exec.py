#!/usr/bin/env python3
"""Выполнение shell-команды INFINITY-AGENT в изолированной песочнице Modal.

Запускается адаптером src/execution.js:
  modal run tools/sandbox/modal_exec.py --command "..." --workdir /workspace --image-name python:3.12-slim

Требуется установленный Modal CLI (`pip install modal`) и авторизация
(`modal token new` или переменные MODAL_TOKEN_ID / MODAL_TOKEN_SECRET).
Рабочая папка INFINITY-AGENT при необходимости загружается в контейнер через
add_local_dir; результат печатается маркерами __FERST_MODAL_RESULT__…__FERST_MODAL_RESULT_END__.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys

try:
    import modal  # type: ignore
except Exception as exc:  # noqa: BLE001
    sys.stderr.write(
        "MODULE_MISSING: Python-пакет modal не установлен. Установите Modal CLI: pip install modal "
        f"({exc})\n"
    )
    raise SystemExit(3)


def _run_remote(command: str, workdir: str) -> dict:
    try:
        p = subprocess.run(["sh", "-lc", command], cwd=workdir, text=True, capture_output=True, timeout=3000)
        out = p.stdout or ""
        err = p.stderr or ""
        # Ограничиваем размер результата, чтобы не переполнить ответ инструмента
        return {"code": p.returncode, "stdout": out[-800000:], "stderr": err[-200000:]}
    except Exception as exc:  # noqa: BLE001
        return {"code": 1, "stdout": "", "stderr": f"modal sandbox: {type(exc).__name__}: {exc}"}


APP_NAME = os.environ.get("FERST_MODAL_APP", "ferst-agent").strip() or "ferst-agent"
app = modal.App(APP_NAME)


@app.local_entrypoint()
def entry(
    command: str = "",
    workdir: str = "/workspace",
    image_name: str = "python:3.12-slim",
    mount_root: str = "",
    remote_root: str = "/workspace",
    timeout_sec: int = 300,
) -> None:
    if not command:
        print("__FERST_MODAL_RESULT__" + json.dumps({"code": 2, "stdout": "", "stderr": "empty command"}) + "__FERST_MODAL_RESULT_END__")
        return
    try:
        image = modal.Image.from_registry(image_name or "python:3.12-slim")
        if mount_root and os.path.isdir(mount_root):
            image = image.add_local_dir(mount_root, remote_path=remote_root or "/workspace")
        fn = app.function(image=image, timeout=int(timeout_sec) or 300)(_run_remote)
        res = fn.remote(command, workdir or "/workspace")
        if not isinstance(res, dict):
            res = {"code": 1, "stdout": "", "stderr": f"unexpected modal result: {type(res).__name__}"}
    except Exception as exc:  # noqa: BLE001
        res = {"code": 1, "stdout": "", "stderr": f"modal run error: {type(exc).__name__}: {exc}"}
    print("__FERST_MODAL_RESULT__" + json.dumps(res, ensure_ascii=False) + "__FERST_MODAL_RESULT_END__")
