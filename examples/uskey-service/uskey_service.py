#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""出票服务参考实现（接口壳）—— 只依赖标准库。

它不做逆向，只负责把 magpie 插件的请求转给你自己的出票命令：

    MARVIS_QIMEI36=<36 位十六进制>            # 必填，这台设备的真机指纹
    MARVIS_MINT_CMD="node mint-win.mjs"       # 必填，argv[1]=bus_info，stdout=票据
    USKEY_PORT=4617                           # 可选

启动后：

    POST /uskey      {"bus_info": "...", "guid": "..."}  →  {"uskey": "..."}
    GET  /qimei36                                         →  {"qimei36": "..."}
    GET  /health

只监听 127.0.0.1，不要暴露到公网。
"""
import json
import os
import shlex
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

QIMEI = (os.environ.get("MARVIS_QIMEI36") or "").strip()
MINT_CMD = os.environ.get("MARVIS_MINT_CMD") or ""
PORT = int(os.environ.get("USKEY_PORT", "4617"))
TIMEOUT = float(os.environ.get("MARVIS_MINT_TIMEOUT", "10"))


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("[uskey] " + (fmt % args) + "\n")

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True, "qimei36": bool(QIMEI), "mint": bool(MINT_CMD)})
        if self.path == "/qimei36":
            return self._json(200 if QIMEI else 500, {"ok": bool(QIMEI), "qimei36": QIMEI})
        return self._json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if self.path != "/uskey":
            return self._json(404, {"ok": False, "error": "not found"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n) or b"{}")
        except Exception as e:
            return self._json(400, {"ok": False, "error": "bad json: %s" % e})

        bus_info = (body.get("bus_info") or "").strip()
        if not bus_info:
            return self._json(400, {"ok": False, "error": "bus_info required"})
        if not MINT_CMD:
            return self._json(500, {"ok": False, "error": "MARVIS_MINT_CMD 未设置"})
        if not QIMEI:
            # 出票命令通常也要 qimei36；缺它出了票上游也会 403
            sys.stderr.write("[uskey] 警告：MARVIS_QIMEI36 为空，出票大概率被上游拒绝\n")

        try:
            argv = shlex.split(MINT_CMD) + [bus_info]
            env = dict(os.environ, MARVIS_QIMEI36=QIMEI)
            out = subprocess.run(argv, capture_output=True, text=True,
                                 timeout=TIMEOUT, env=env)
        except subprocess.TimeoutExpired:
            return self._json(504, {"ok": False, "error": "mint timeout"})
        except Exception as e:
            return self._json(500, {"ok": False, "error": "mint failed: %s" % str(e)[:160]})

        ticket = (out.stdout or "").strip()
        if out.returncode != 0 or not ticket:
            err = (out.stderr or "").strip().splitlines()
            return self._json(500, {"ok": False, "error": (err[-1] if err else "mint 无输出")[:200]})
        return self._json(200, {"ok": True, "uskey": ticket, "len": len(ticket)})


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print("[uskey] listening on 127.0.0.1:%d  qimei36=%s  mint=%s"
          % (PORT, "yes" if QIMEI else "MISSING", MINT_CMD or "MISSING"), flush=True)
    srv.serve_forever()
