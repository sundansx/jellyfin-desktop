#!/usr/bin/env python3
"""Black-box smoke test: run against a live Jellyfin Desktop (API enabled)."""
import socket, sys, json
HOST, PORT = "127.0.0.1", 8765

def ask(line):
    with socket.create_connection((HOST, PORT), timeout=3) as s:
        s.sendall((line + "\n").encode())
        return s.makefile().readline().strip()

fails = 0
def check(name, cond, got):
    global fails
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  -> %r" % got))
    fails += not cond

r = ask("ping");               check("ping", r == "pong", r)
r = ask("help");               check("help lists commands", "playpause" in r and "ccoff" in r, r)
r = ask("bogus");              check("unknown -> ERR", r.startswith("ERR"), r)
r = ask("seek");               check("missing arg -> ERR", r.startswith("ERR"), r)
r = ask('{"cmd":"ping"}');     check("json ping", json.loads(r)["ok"] is True, r)
r = ask("status");             check("status is JSON", isinstance(json.loads(r), dict), r)
import urllib.request
r = urllib.request.urlopen("http://%s:%d/api/ping" % (HOST, PORT)).read().decode()
check("http ping", json.loads(r)["reply"] == "pong", r)
sys.exit(1 if fails else 0)
