# -*- coding: utf-8 -*-
#
# EventGhost plugin: Jellyfin Desktop remote control API.
#
# Install: copy this folder to  %PROGRAMFILES(X86)%\EventGhost\plugins\  (or
# %PROGRAMDATA%\EventGhost\plugins\), restart EventGhost, then
# Configuration > Add Plugin > Program > Jellyfin Desktop.
#
# One action per API command is generated from COMMANDS below; keep it in step
# with src/input/InputRemoteApi.cpp (run "help" against the app for the list).

import os
import socket
import threading
import subprocess
import time
import ctypes
import eg

# Learn mode: while this flag file exists, every event EventGhost sees is appended to the
# log file below (used by the key-capture wizard, see learn_keys.py).
LEARN_FLAG = r"C:\Users\Public\jfd_learn.flag"
LEARN_LOG = r"C:\Users\Public\jfd_events.log"

eg.RegisterPlugin(
    name="Jellyfin Desktop",
    description="Controls Jellyfin Desktop through its non-keyboard remote control API.",
    kind="program",
    version="1.0.0",
    author="local",
    guid="{6C1B5D0E-7A44-4F4E-9D7B-3E8B1B6F2A10}",
)

# (name, takes_argument, help)   takes_argument: 0 none, 1 optional, 2 required
COMMANDS = [
    ("up", 0, "Navigate up"), ("down", 0, "Navigate down"), ("left", 0, "Navigate left"),
    ("right", 0, "Navigate right"), ("select", 0, "OK / activate"), ("back", 0, "Go back"),
    ("home", 0, "Home screen"), ("menu", 0, "Context menu"), ("info", 0, "Info / OSD"),
    ("pageup", 0, "Page up"), ("pagedown", 0, "Page down"), ("search", 0, "Search"),
    ("settings", 0, "Settings"), ("guide", 0, "Live TV guide"), ("livetv", 0, "Live TV"),
    ("nowplaying", 0, "Now playing"),
    ("play", 0, "Play / resume"), ("pause", 0, "Pause"), ("playpause", 0, "Toggle play/pause"),
    ("stop", 0, "Stop"), ("next", 0, "Next item"), ("previous", 0, "Previous item"),
    ("fastforward", 0, "Fast forward"), ("rewind", 0, "Rewind"),
    ("skipforward", 0, "Seek +30s"), ("skipback", 0, "Seek -10s"),
    ("seek", 2, "Seek: +N / -N sec, N sec, N%, h:mm:ss"),
    ("nextchapter", 0, "Next chapter"), ("prevchapter", 0, "Previous chapter"),
    ("restart", 0, "Jump to start"),
    ("volumeup", 0, "Volume up"), ("volumedown", 0, "Volume down"),
    ("volume", 2, "Set volume 0-100 or +N/-N"), ("mute", 0, "Mute"), ("unmute", 0, "Unmute"),
    ("togglemute", 0, "Toggle mute"),
    ("audio", 1, "Audio track: next, prev or index"), ("audionext", 0, "Next audio track"),
    ("audioprev", 0, "Previous audio track"),
    ("subtitles", 1, "Subtitles: next, prev, on, off, toggle or index"),
    ("cc", 0, "Toggle subtitles/CC"), ("ccon", 0, "Subtitles on"), ("ccoff", 0, "Subtitles off"),
    ("cctoggle", 0, "Toggle subtitles/CC"), ("ccnext", 0, "Next subtitle track"),
    ("ccprev", 0, "Previous subtitle track"),
    ("speed", 2, "Playback speed: up, down, reset or multiplier"),
    ("shuffle", 1, "Shuffle: on, off, toggle"), ("repeat", 1, "Repeat: none, all, one, cycle"),
    ("fullscreen", 0, "Toggle fullscreen"), ("aspect", 0, "Cycle aspect ratio"),
    ("mpv", 2, "Raw mpv command"), ("raw", 2, "Raw input action"), ("quit", 0, "Quit the app"),
]


# ---- keystroke fallback -------------------------------------------------------------------
# Used only when the remote API is unreachable (e.g. an older Jellyfin client that does not
# have it). Keys follow the stock keyboard map; the Jellyfin window needs focus.
VK = dict(ctrl=0x11, back=0x08, ret=0x0D, esc=0x1B, space=0x20, pgup=0x21, pgdn=0x22, end=0x23,
          home=0x24, left=0x25, up=0x26, right=0x27, down=0x28, f11=0x7A,
          mute=0xAD, voldown=0xAE, volup=0xAF)
for _c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
    VK[_c.lower()] = ord(_c)
FALLBACK_KEYS = {
    "up": ["up"], "down": ["down"], "left": ["left"], "right": ["right"],
    "select": ["ret"], "back": ["back"], "home": ["h"], "search": ["ctrl", "f"],
    "playpause": ["p"], "play": ["p"], "pause": ["ctrl", "p"], "stop": ["x"],
    "next": ["end"], "previous": ["home"],
    "rewind": ["pgup"], "fastforward": ["pgdn"], "skipback": ["pgup"], "skipforward": ["pgdn"],
    "volumeup": ["volup"], "volumedown": ["voldown"], "togglemute": ["mute"], "mute": ["mute"],
    "cc": ["s"], "cctoggle": ["s"], "audio": ["a"], "audionext": ["a"],
    "fullscreen": ["f11"], "info": ["i"],
}

def _press(keys):
    u = ctypes.windll.user32
    codes = [VK[k] for k in keys]
    for c in codes:
        u.keybd_event(c, 0, 0, 0)
    for c in reversed(codes):
        u.keybd_event(c, 0, 2, 0)


# Held-key repeat. The remote sends one report per press (no OS key auto-repeat), so while the
# enduring event is still held we re-send the command ourselves. After REPEAT_DELAY seconds
# the command repeats every REPEAT_INTERVALS[cmd] seconds until the key is released.
REPEAT_DELAY = 0.5
REPEAT_MAX_HOLD = 30.0      # safety cap
REPEAT_INTERVALS = {
    "up": 0.12, "down": 0.12, "left": 0.18, "right": 0.18,
    "pageup": 0.2, "pagedown": 0.2,
    "rewind": 0.25, "fastforward": 0.25,
    "skipback": 0.4, "skipforward": 0.4,
    "volumeup": 0.1, "volumedown": 0.1,
}


class JellyfinDesktop(eg.PluginBase):
    host = "127.0.0.1"
    port = 8765
    token = ""

    def __init__(self):
        group = self.AddGroup("Commands", "One action per remote API command.")
        for name, argmode, text in COMMANDS:
            group.AddAction(_make_action(name, argmode, text))
        self.AddAction(Status)
        self.AddAction(ToggleApp)

    def __start__(self, host="127.0.0.1", port=8765, token=""):
        self.host, self.port, self.token = host, int(port), token
        eg.log.AddEventListener(self)

    def __stop__(self):
        eg.log.RemoveEventListener(self)

    def LogEvent(self, event):
        # called by EventGhost for every event
        try:
            if os.path.exists(LEARN_FLAG):
                f = open(LEARN_LOG, "ab")
                f.write("%.3f\t%s\n" % (time.time(), event.string))
                f.close()
        except Exception:
            pass

    def Configure(self, host="127.0.0.1", port=8765, token=""):
        panel = eg.ConfigPanel()
        hostCtrl = panel.TextCtrl(host)
        portCtrl = panel.SpinIntCtrl(int(port), min=1, max=65535)
        tokenCtrl = panel.TextCtrl(token)
        panel.AddLine("Host:", hostCtrl)
        panel.AddLine("Port:", portCtrl)
        panel.AddLine("Token (optional):", tokenCtrl)
        while panel.Affirmed():
            panel.SetResult(hostCtrl.GetValue(), portCtrl.GetValue(), tokenCtrl.GetValue())

    repeatId = 0

    def SendFast(self, line):
        """Fire-and-forget (UDP, no reply wait) for held-key repeats."""
        if self.token:
            line = "auth %s %s" % (self.token, line)
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                s.sendto((line + "\n").encode("utf-8"), (self.host, self.port))
            finally:
                s.close()
        except socket.error:
            pass

    def StartRepeat(self, line, interval, event):
        self.repeatId += 1          # a new press cancels any earlier repeat loop
        t = threading.Thread(target=self._Repeat, args=(line, interval, event, self.repeatId))
        t.setDaemon(True)
        t.start()

    def _Repeat(self, line, interval, event, rid):
        # (Python 2.6: Event.wait() returns None, so always test isSet() explicitly)
        event.shouldEnd.wait(REPEAT_DELAY)
        deadline = time.time() + REPEAT_MAX_HOLD
        while (rid == self.repeatId and not event.shouldEnd.isSet()
               and time.time() < deadline):
            self.SendFast(line)
            event.shouldEnd.wait(interval)

    def Send(self, line, wantReply=False):
        """Send one command over TCP; returns the reply text."""
        if self.token:
            line = "auth %s %s" % (self.token, line)
        try:
            s = socket.create_connection((self.host, self.port), timeout=3)
            try:
                s.sendall((line + "\n").encode("utf-8"))
                # Do NOT half-close: Qt drops the reply if the peer sends FIN first.
                data = s.recv(65535)
                s.settimeout(0.2)           # multi-line replies (help): collect until quiet
                try:
                    while True:
                        chunk = s.recv(65535)
                        if not chunk:
                            break
                        data += chunk
                except socket.timeout:
                    pass
            finally:
                s.close()
        except socket.error as exc:
            cmd = line.split(" ")[0] if not self.token else line.split(" ")[2]
            if cmd in FALLBACK_KEYS:
                self.PrintNotice("Jellyfin API unreachable; sending keystroke for '%s'" % cmd)
                _press(FALLBACK_KEYS[cmd])
                return "fallback"
            self.PrintError("Jellyfin Desktop API unreachable (%s:%s): %s" % (self.host, self.port, exc))
            return None
        reply = data.decode("utf-8", "replace").strip()
        if reply.startswith("ERR"):
            self.PrintError("Jellyfin Desktop: %s -> %s" % (line.split(" ", 1)[-1] if self.token else line, reply))
        return reply


def _make_action(cmd, argmode, text):
    class Action(eg.ActionBase):
        name = cmd
        description = text

        def __call__(self, arg=""):
            line = cmd
            if arg:
                line += " " + arg
            result = self.plugin.Send(line)
            interval = REPEAT_INTERVALS.get(cmd)
            event = eg.event
            if interval and event is not None and not event.shouldEnd.isSet():
                self.plugin.StartRepeat(line, interval, event)
            return result

        def GetLabel(self, arg=""):
            return "%s %s" % (cmd, arg) if arg else cmd

    if argmode:
        def Configure(self, arg=""):
            panel = eg.ConfigPanel()
            ctrl = panel.TextCtrl(arg)
            panel.AddLine(text + ":", ctrl)
            while panel.Affirmed():
                panel.SetResult(ctrl.GetValue())
        Action.Configure = Configure
    Action.__name__ = cmd
    return Action


class Status(eg.ActionBase):
    name = "status"
    description = "Returns the player state as JSON text."

    def __call__(self):
        return self.plugin.Send("status")


DEFAULT_EXE = r"C:\Program Files\Jellyfin\Jellyfin Desktop\Jellyfin Desktop.exe"


class ToggleApp(eg.ActionBase):
    name = "Toggle application"
    description = ("If the Jellyfin client is running, kill it; otherwise start it in full screen. "
                   "Point the path at 'Jellyfin Desktop.exe' once the new build is installed.")

    def __call__(self, exe=DEFAULT_EXE, args="--fullscreen"):
        image = os.path.basename(exe)
        p = subprocess.Popen(["tasklist", "/fi", "imagename eq " + image, "/nh"],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        running = image.lower() in p.communicate()[0].lower()
        if running:
            subprocess.call(["taskkill", "/f", "/im", image])
            return "killed " + image
        cmd = [exe] + args.split()
        subprocess.Popen(cmd, cwd=os.path.dirname(exe))
        return "started " + image

    def GetLabel(self, exe=DEFAULT_EXE, args="--fullscreen"):
        return "Toggle " + os.path.basename(exe)

    def Configure(self, exe=DEFAULT_EXE, args="--fullscreen"):
        panel = eg.ConfigPanel()
        exeCtrl = panel.TextCtrl(exe, size=(420, -1))
        argsCtrl = panel.TextCtrl(args)
        panel.AddLine("Executable:", exeCtrl)
        panel.AddLine("Arguments:", argsCtrl)
        while panel.Affirmed():
            panel.SetResult(exeCtrl.GetValue(), argsCtrl.GetValue())
