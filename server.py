#!/usr/bin/env python3
"""Local server for ROOM RTA standalone Omarchy webapp (127.0.0.1:7760/room-rta)."""
import argparse
import http.server
import json
import os
import socketserver
import subprocess
import tomllib
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent
THEME_DIR = Path.home() / ".local/state/omarchy/current/theme"
COLORS_TOML = THEME_DIR / "colors.toml"
THEME_NAME_FILE = THEME_DIR.parent / "theme.name"

_theme_cache: dict[str, object] = {"key": None, "payload": None}


def _run_cmd(cmd):
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, text=True, timeout=1.5).strip()
        return out
    except Exception:
        return ""


def _get_rounding():
    raw = _run_cmd(["hyprctl", "getoption", "decoration:rounding", "-j"])
    if raw:
        try:
            return int(json.loads(raw).get("int", 0))
        except Exception:
            pass
    return 0


def _read_theme():
    try:
        mtime = COLORS_TOML.stat().st_mtime_ns
    except OSError:
        mtime = 0

    try:
        name_mtime = THEME_NAME_FILE.stat().st_mtime_ns
    except OSError:
        name_mtime = 0

    rounding = _get_rounding()
    cache_key = (mtime, name_mtime, rounding)
    if _theme_cache["key"] == cache_key and _theme_cache["payload"] is not None:
        return _theme_cache["payload"]

    colors = {}
    if COLORS_TOML.is_file():
        try:
            with COLORS_TOML.open("rb") as f:
                raw = tomllib.load(f)
            for k, v in raw.items():
                if isinstance(v, str):
                    colors[k] = v
        except Exception:
            pass

    theme_name = ""
    if THEME_NAME_FILE.is_file():
        try:
            theme_name = THEME_NAME_FILE.read_text(encoding="utf-8").strip()
        except OSError:
            pass
    if not theme_name:
        theme_name = _run_cmd(["omarchy", "theme", "current"]) or "default"

    font_name = _run_cmd(["omarchy", "font", "current"])

    payload = {
        "name": theme_name,
        "mtime": mtime,
        "rounding": rounding,
        "font": font_name,
        "colors": colors,
    }
    _theme_cache["key"] = cache_key
    _theme_cache["payload"] = payload
    return payload


MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
}


class RoomRtaHandler(http.server.BaseHTTPRequestHandler):
    def _resolve_asset(self, req_path: str):
        clean = urlparse(req_path).path
        if clean in ("/", "/room-rta", "/room-rta/"):
            return ROOT / "index.html", True
        if clean.startswith("/room-rta/"):
            rel = clean[len("/room-rta/"):]
        else:
            rel = clean.lstrip("/")
        if not rel or ".." in rel.split("/"):
            return None, False
        candidate = (ROOT / rel).resolve()
        try:
            candidate.relative_to(ROOT)
        except ValueError:
            return None, False
        if candidate.is_file():
            return candidate, candidate.suffix == ".html"
        return None, False

    def _serve(self, head_only=False):
        clean = urlparse(self.path).path
        if clean in ("/api/theme", "/room-rta/api/theme"):
            body = json.dumps(_read_theme()).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if not head_only:
                self.wfile.write(body)
            return

        asset, is_html = self._resolve_asset(clean)
        if not asset:
            self.send_error(404, "Not Found")
            return

        data = asset.read_bytes()
        ctype = MIME_TYPES.get(asset.suffix.lower(), "application/octet-stream")
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store" if is_html else "no-cache")
        self.end_headers()
        if not head_only:
            self.wfile.write(data)

    def do_GET(self):
        self._serve(head_only=False)

    def do_HEAD(self):
        self._serve(head_only=True)

    def log_message(self, format, *args):
        pass


class ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    parser = argparse.ArgumentParser(description="Serve ROOM RTA locally")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=7760)
    args = parser.parse_args()

    with ReusableTCPServer((args.host, args.port), RoomRtaHandler) as httpd:
        print(f"ROOM RTA serving at http://{args.host}:{args.port}/room-rta", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
