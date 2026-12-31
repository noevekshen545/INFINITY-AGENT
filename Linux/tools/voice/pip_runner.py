#!/usr/bin/env python3
"""Запуск pip из изолированного каталога (pipDir) без установки pip в систему.

Использование: python pip_runner.py <pipDir> <аргументы pip...>
Нужен для встроенного Python (embedded distribution), где нет pip/ensurepip.
"""
from __future__ import annotations

import os
import runpy
import sys


def main() -> int:
    if len(sys.argv) < 3:
        sys.stderr.write("pip_runner: нужен путь к каталогу pip и аргументы pip\n")
        return 2
    pip_dir = os.path.abspath(sys.argv[1])
    if pip_dir not in sys.path:
        sys.path.insert(0, pip_dir)
    sys.argv = ["pip"] + sys.argv[2:]
    try:
        runpy.run_module("pip", run_name="__main__", alter_sys=True)
    except SystemExit as exc:
        code = exc.code
        if code is None:
            return 0
        if isinstance(code, int):
            return code
        sys.stderr.write(str(code) + "\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
