"""Minimal CONNECT/absolute-URI proxy so an emulator with no route or DNS can still reach the internet.

Usage: python connect-proxy.py [port]      (default 8899)

Wire it to a device whose own networking is broken:
    adb reverse tcp:8899 tcp:8899
    adb shell settings put global http_proxy 127.0.0.1:8899
The Android app's `url.openConnection()` honors the platform proxy, so its HTTPS requests tunnel through here and this
laptop does the DNS. Undo with `settings put global http_proxy :0` and `adb reverse --remove tcp:8899`.
"""

import socket
import sys
import threading
from urllib.parse import urlparse


def pipe(a, b):
    try:
        while True:
            data = a.recv(65536)
            if not data:
                break
            b.sendall(data)
    except Exception:
        pass
    finally:
        try:
            b.shutdown(socket.SHUT_WR)
        except Exception:
            pass


def handle(client):
    try:
        request = b""
        while b"\r\n\r\n" not in request:
            chunk = client.recv(4096)
            if not chunk:
                return
            request += chunk
        first = request.split(b"\r\n")[0].decode(errors="replace").split()
        if len(first) < 2:
            return
        method, target = first[0].upper(), first[1]
        if method == "CONNECT":
            host, _, port = target.partition(":")
            try:
                upstream = socket.create_connection((host, int(port or 443)), timeout=20)
            except Exception as error:
                print(f"CONNECT {target} failed: {error}", flush=True)
                client.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                return
            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            print(f"CONNECT {target}", flush=True)
            threading.Thread(target=pipe, args=(client, upstream), daemon=True).start()
            pipe(upstream, client)
        else:
            url = urlparse(target)
            try:
                upstream = socket.create_connection((url.hostname, url.port or 80), timeout=20)
            except Exception as error:
                print(f"{method} {target} failed: {error}", flush=True)
                client.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                return
            path = url.path or "/"
            if url.query:
                path += "?" + url.query
            rest = request.split(b"\r\n", 1)[1]
            upstream.sendall(f"{first[0]} {path} HTTP/1.1\r\n".encode() + rest)
            print(f"{method} {target}", flush=True)
            pipe(upstream, client)
    except Exception as error:
        print("handler error:", error, flush=True)
    finally:
        try:
            client.close()
        except Exception:
            pass


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8899
server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("0.0.0.0", port))
server.listen(64)
print(f"connect proxy listening on 0.0.0.0:{port}", flush=True)
while True:
    conn, _addr = server.accept()
    threading.Thread(target=handle, args=(conn,), daemon=True).start()
