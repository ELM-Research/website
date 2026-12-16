"""Serve the chat UI and forward requests to the two local model servers."""

import http.client
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = "127.0.0.1"
WEB = Path(__file__).parent / "web"
FILES = {"/": "index.html", "/chat.js": "chat.js", "/style.css": "style.css"}
MODELS = {"/api/agent": ("Eko", 8001), "/api/orah": ("Orah", 8002)}


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, data, content_type="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def error(self, status, message):
        self.reply(status, json.dumps({"error": message}).encode())

    def do_GET(self):
        route = self.path.split("?", 1)[0]
        if route not in FILES:
            return self.send_error(404)
        path = WEB / FILES[route]
        mime = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}
        self.reply(200, path.read_bytes(), mime[path.suffix] + "; charset=utf-8")

    def do_POST(self):
        if self.path not in MODELS:
            return self.send_error(404)
        if self.headers.get_content_type() != "application/json":
            return self.error(415, "Expected JSON.")
        try:
            size = int(self.headers.get("Content-Length", 0))
        except ValueError:
            return self.error(400, "Invalid request size.")
        if size <= 0:
            return self.error(400, "Empty request.")

        name, port = MODELS[self.path]
        connection = http.client.HTTPConnection(HOST, port, timeout=600)
        try:
            connection.request("POST", self.path, self.rfile.read(size), {"Content-Type": "application/json"})
            response = connection.getresponse()
            status, data = response.status, response.read()
        except TimeoutError:
            return self.error(504, f"{name} timed out.")
        except (OSError, http.client.HTTPException):
            return self.error(503, f"Couldn’t reach {name}. Check its server.")
        finally:
            connection.close()
        self.reply(status, data)


if __name__ == "__main__":
    with ThreadingHTTPServer((HOST, 8000), Handler) as server:
        print(f"Website listening on http://{HOST}:8000", flush=True)
        server.serve_forever()
