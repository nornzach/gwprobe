"""Run the pinned eval inside a guest with no network interface except loopback."""
import base64
import json
import re
import select
import socket
import socketserver
import subprocess
import threading
from pathlib import Path


class Gateway(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as host:
            host.settimeout(120)
            host.connect((socket.VMADDR_CID_HOST, 19554))
            self.request.settimeout(120)
            peers = {host: self.request, self.request: host}
            while peers:
                ready, _, _ = select.select(list(peers), [], [], 120)
                if not ready:
                    return
                for source in ready:
                    data = source.recv(65536)
                    if data:
                        peers[source].sendall(data)
                    else:
                        peers.pop(source).shutdown(socket.SHUT_WR)


encoded = next(value.removeprefix("gwprobe.job=") for value in Path("/proc/cmdline").read_text().split() if value.startswith("gwprobe.job="))
job = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Gateway) as gateway:
    gateway.daemon_threads = True
    threading.Thread(target=gateway.serve_forever, daemon=True).start()
    endpoint = f"http://127.0.0.1:{gateway.server_address[1]}{job['relayPath']}"
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "UP_ANTHROPIC": endpoint, "UP_OPENAI": endpoint, "UP_GEMINI": endpoint,
        "MODEL_ANTHROPIC": job["model"], "MODEL_OPENAI": job["model"], "MODEL_GEMINI": job["model"],
    }
    level = job.get("level", "default")
    if not isinstance(level, str) or not re.fullmatch(r"[a-z0-9-]+", level):
        level = "default"
    result = subprocess.run(
        ["node", "/eval/run_eval.mjs", "--summary-json", "--agents", job["agent"], "--scenarios", job["scenario"], "--levels", level, "--timeout", "180", "--label", "desktop"],
        user="node", group="node", env=env, capture_output=True, text=True,
    )
    if result.returncode or not result.stdout.strip():
        print("GWPROBE_ERROR " + json.dumps(result.stderr[-2000:]), flush=True)
    else:
        print("GWPROBE_RESULT " + result.stdout.strip(), flush=True)
