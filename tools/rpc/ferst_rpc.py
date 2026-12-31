# -*- coding: utf-8 -*-
"""RPC-клиент для Python-скриптов INFINITY-AGENT (инструмент run_rpc_script).

Пример скрипта:

    from ferst_rpc import call, try_call, list_tools

    readme = call("read_file", {"path": "README.md"})
    check = try_call("calc", {"expression": "2+2"})
    print(len(readme), check.get("result"))

Инструмент run_rpc_script сам задаёт FERST_RPC_URL и FERST_RPC_TOKEN.
Вложенные вызовы проходят те же разрешения, подтверждения, хуки и аудит,
что и обычные tool-calls, но их результаты не попадают в контекст диалога —
модель получает только итоговый stdout скрипта.
"""
import json
import os
import urllib.error
import urllib.request


class ToolError(RuntimeError):
    """Ошибка или отказ при вызове инструмента через RPC."""

    def __init__(self, tool, message, denied=False, code=None, ms=0):
        self.tool = str(tool or "?")
        self.message = str(message or "ошибка инструмента")
        self.denied = bool(denied)
        self.code = code
        self.ms = ms
        prefix = "RPC-инструмент «%s»" % self.tool
        if self.denied:
            prefix += " (запрещено)"
        super().__init__("%s: %s" % (prefix, self.message))


def _endpoint():
    url = (os.environ.get("FERST_RPC_URL") or "").strip().rstrip("/")
    token = (os.environ.get("FERST_RPC_TOKEN") or "").strip()
    if not url or not token:
        raise RuntimeError("FERST_RPC_URL / FERST_RPC_TOKEN не заданы: скрипт запущен не через run_rpc_script")
    return url, token


def _timeout(value=None):
    if value is not None:
        return float(value)
    try:
        return float(os.environ.get("FERST_RPC_TIMEOUT", "600"))
    except (TypeError, ValueError):
        return 600.0


def _request(path, payload=None, timeout=None, method=None):
    url, token = _endpoint()
    data = None
    if payload is not None:
        try:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        except (TypeError, ValueError) as exc:
            raise ToolError("?", "аргументы не сериализуются в JSON: %s" % exc) from exc
    http_method = method or ("POST" if data is not None else "GET")
    req = urllib.request.Request(
        url + path,
        data=data,
        method=http_method,
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-Ferst-Rpc-Token": token,
            "Connection": "close",
        },
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=_timeout(timeout)) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read().decode("utf-8", errors="replace")
            info = json.loads(raw)
            message = info.get("error") or raw or ("HTTP %s" % exc.code)
        except Exception:
            message = "HTTP %s" % exc.code
        raise RuntimeError("RPC-мост вернул ошибку: %s" % message) from exc
    except Exception as exc:
        raise RuntimeError("RPC-мост недоступен (%s%s): %s" % (url, path, exc)) from exc
    try:
        return json.loads(raw or "{}")
    except ValueError as exc:
        raise RuntimeError("RPC-мост вернул некорректный JSON: %s" % raw[:200]) from exc


def call(name, args=None, timeout=None):
    """Вызвать инструмент name с аргументами args и вернуть строковый результат.

    При ошибке или отказе политики разрешений поднимает ToolError.
    """
    tool = str(name or "").strip()
    if not tool:
        raise ToolError("?", "не указано имя инструмента")
    res = _request("/rpc", {"tool": tool, "args": args if args is not None else {}}, timeout=timeout)
    if not res.get("ok"):
        raise ToolError(
            tool,
            str(res.get("error") or "ошибка инструмента"),
            denied=bool(res.get("denied")),
            code=res.get("code"),
            ms=res.get("ms") or 0,
        )
    return str(res.get("result") if res.get("result") is not None else "")


call_tool = call


def try_call(name, args=None, timeout=None):
    """Вызвать инструмент и вернуть словарь {ok, result?, error?, denied?, code?, ms}.

    В отличие от call() не поднимает исключение при ошибке самого инструмента
    (но сетевые/протокольные сбои RPC возвращаются как ok=False, code='rpc_error').
    """
    tool = str(name or "").strip()
    if not tool:
        return {"ok": False, "error": "не указано имя инструмента", "denied": False, "code": None, "ms": 0}
    try:
        res = _request("/rpc", {"tool": tool, "args": args if args is not None else {}}, timeout=timeout)
    except Exception as exc:
        return {"ok": False, "error": str(exc), "denied": False, "code": "rpc_error", "ms": 0}
    if res.get("ok"):
        return {
            "ok": True,
            "result": str(res.get("result") if res.get("result") is not None else ""),
            "ms": res.get("ms") or 0,
        }
    return {
        "ok": False,
        "error": str(res.get("error") or "ошибка инструмента"),
        "denied": bool(res.get("denied")),
        "code": res.get("code"),
        "ms": res.get("ms") or 0,
    }


def list_tools():
    """Вернуть список доступных инструментов: [{name, description, risky, lang}, ...]."""
    res = _request("/tools", method="GET")
    tools = res.get("tools") if isinstance(res, dict) else None
    return tools if isinstance(tools, list) else []


__all__ = ["call", "call_tool", "try_call", "list_tools", "ToolError"]
