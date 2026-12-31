#!/usr/bin/env python3
"""Command-line client for the Jellyfin Desktop remote control API (Windows/Linux/macOS).

    jfdctl.py play
    jfdctl.py seek +30
    jfdctl.py ccoff
    jfdctl.py status
    jfdctl.py --host 192.168.1.20 --token secret volume 40
    jfdctl.py --udp playpause          # fire and forget
"""
import argparse, socket, sys

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--token", default="")
    ap.add_argument("--udp", action="store_true", help="send as a UDP datagram (no delivery guarantee)")
    ap.add_argument("command", nargs="+", help="command and optional argument, see 'help'")
    a = ap.parse_args()
    line = " ".join(a.command)
    if a.token:
        line = "auth %s %s" % (a.token, line)
    if a.udp:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(2)
        s.sendto((line + "\n").encode(), (a.host, a.port))
        try:
            print(s.recv(65535).decode().rstrip())
        except socket.timeout:
            pass
        return 0
    with socket.create_connection((a.host, a.port), timeout=3) as s:
        s.sendall((line + "\n").encode())
        # No half-close: Qt drops the reply if the peer sends FIN first.
        data = s.recv(65535)
        s.settimeout(0.2)
        try:
            while True:
                chunk = s.recv(65535)
                if not chunk:
                    break
                data += chunk
        except socket.timeout:
            pass
    out = data.decode().rstrip()
    print(out)
    return 0 if not out.startswith("ERR") else 1

if __name__ == "__main__":
    sys.exit(main())
