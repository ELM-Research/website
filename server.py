"""Serve the chat UI and forward requests to the two local model servers."""

import argparse
import http.client
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WEB = Path(__file__).parent / "web"
FILES = {"/": "index.html", "/chat.js": "chat.js", "/style.css": "style.css"}
UPSTREAM_HOST = "127.0.0.1"
MODELS = {"/api/agent": ("Eko", 8001), "/api/orah": ("Orah", 8002)}


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, data, content_type="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def error(self, status, message):
        self.reply(status, json.dumps({"error": message}).encode())

    def forward(self, method, route, body=None, headers=None, timeout=600):
        name, port = MODELS[route.removesuffix("/reset")]
        connection = http.client.HTTPConnection(UPSTREAM_HOST, port, timeout=timeout)
        try:
            connection.request(method, route, body, headers or {})
            response = connection.getresponse()
            content_type = response.getheader("Content-Type") or "application/json"
            if "text/event-stream" in content_type.lower():
                self.send_response(response.status)
                self.send_header("Content-Type", content_type)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                try:
                    while line := response.readline():
                        self.wfile.write(line)
                        self.wfile.flush()
                except (OSError, http.client.HTTPException):
                    pass
                return
            status, data = response.status, response.read()
        except TimeoutError:
            return self.error(504, f"{name} timed out.")
        except (OSError, http.client.HTTPException):
            return self.error(503, f"Couldn’t reach {name}. Check its server.")
        finally:
            connection.close()
        self.reply(status, data)

    def do_GET(self):
        route = self.path.split("?", 1)[0]
        if route in MODELS:
            return self.forward("GET", route, timeout=5)
        if route not in FILES:
            return self.send_error(404)
        path = WEB / FILES[route]
        mime = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}
        self.reply(200, path.read_bytes(), mime[path.suffix] + "; charset=utf-8")

    def do_POST(self):
        route = self.path.split("?", 1)[0]
        if route.endswith("/reset") and route.removesuffix("/reset") in MODELS:
            return self.forward("POST", route, b"", timeout=10)
        if route not in MODELS:
            return self.send_error(404)
        if self.headers.get_content_type() != "application/json":
            return self.error(415, "Expected JSON.")
        try:
            size = int(self.headers.get("Content-Length", 0))
        except ValueError:
            return self.error(400, "Invalid request size.")
        if size <= 0:
            return self.error(400, "Empty request.")
        headers = {"Content-Type": "application/json"}
        if accept := self.headers.get("Accept"):
            headers["Accept"] = accept
        self.forward("POST", route, self.rfile.read(size), headers)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.getenv("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.getenv("PORT", 8000)))
    parser.add_argument("--agent-port", type=int, default=int(os.getenv("AGENT_PORT", 8001)))
    parser.add_argument("--orah-port", type=int, default=int(os.getenv("ORAH_PORT", 8002)))
    args = parser.parse_args()
    for flag, value in (("--port", args.port), ("--agent-port", args.agent_port), ("--orah-port", args.orah_port)):
        if not 1 <= value <= 65535:
            parser.error(f"{flag} must be between 1 and 65535.")

    global MODELS
    MODELS = {"/api/agent": ("Eko", args.agent_port), "/api/orah": ("Orah", args.orah_port)}
    with ThreadingHTTPServer((args.host, args.port), Handler) as server:
        print(f"Website listening on http://{args.host}:{args.port} (Eko :{args.agent_port}, Orah :{args.orah_port})", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
