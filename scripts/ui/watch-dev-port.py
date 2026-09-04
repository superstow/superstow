"""Report whether anything dials the frontend dev-server port.

Used by the production smoke to tell two builds apart. A binary built with plain
`cargo build --release` points its webview at `devUrl`, so it opens a connection
to this port on launch and, with nothing serving, shows the user "connection
refused". One built by the tauri bundler serves the bundle from inside itself
and never touches the socket.

Writes "dialled" or "quiet" to the path given, so the caller can read the
outcome after the app has been started and stopped.

    python3 scripts/ui/watch-dev-port.py OUTFILE [PORT] [TIMEOUT_SECONDS]
"""

import socket
import sys

out = sys.argv[1]
port = int(sys.argv[2]) if len(sys.argv) > 2 else 3006
timeout = float(sys.argv[3]) if len(sys.argv) > 3 else 10.0

sock = socket.socket()
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sock.bind(("127.0.0.1", port))
sock.listen(5)
sock.settimeout(timeout)
try:
    conn, _ = sock.accept()
    conn.close()
    result = "dialled"
except Exception:
    result = "quiet"
with open(out, "w", encoding="utf-8") as fh:
    fh.write(result)
