#!/usr/bin/env python3
"""Generates JellyfinRemote.xml: an EventGhost tree with the Jellyfin Desktop plugin and a
macro for every PHX01RN (W-01RN) remote button. Open it in EventGhost with File > Open, or
copy the 'Jellyfin Desktop' folder + plugin into your own config.
Edit MAP below and re-run to change bindings."""
import base64, pickle, sys
from xml.sax.saxutils import escape, quoteattr

HOST, PORT, TOKEN = "127.0.0.1", 8765, ""

MAP = [  # (PHX01RN event, command, argument)
    ("Up", "up", ""), ("Down", "down", ""), ("Left", "left", ""), ("Right", "right", ""),
    ("Enter", "select", ""), ("Back", "back", ""), ("More", "menu", ""), ("DvdMenu", "menu", ""),
    ("MyVideo", "home", ""), ("MediaCenter", "home", ""), ("MyTV", "livetv", ""),
    ("MyMusic", "nowplaying", ""), ("MyPicture", "search", ""), ("WWW", "search", ""),
    ("E-mail", "settings", ""), ("Rec", "info", ""),
    ("PlayPause", "playpause", ""), ("Stop", "stop", ""),
    ("Rew", "rewind", ""), ("Fwd", "fastforward", ""),
    ("Replay", "skipback", ""), ("Skip", "skipforward", ""),
    ("Previous", "previous", ""), ("Next", "next", ""),
    ("VolPlus", "volumeup", ""), ("VolMinus", "volumedown", ""), ("Mute", "togglemute", ""),
    ("ChUp", "pageup", ""), ("ChDown", "pagedown", ""),
    ("FullScreen", "fullscreen", ""), ("Desktop", "fullscreen", ""),
    ("Star", "cctoggle", ""), ("Clear", "ccoff", ""), ("Hash", "audio", "next"),
    ("0", "restart", ""),
] + [(str(n), "seek", "%d0%%" % n) for n in range(1, 10)]

def action_text(cmd, arg):
    return "JellyfinDesktop.%s(%s)" % (cmd, "u%r" % arg if arg else "")

def main():
    args = base64.b64encode(pickle.dumps((HOST, PORT, TOKEN), protocol=2)).decode()
    out = ['<?xml version="1.0" encoding="UTF-8" ?>',
           '<EventGhost Version="1722" Guid="{4E0B7C32-5C3D-4D55-8F0B-2A6B0F6C9E71}" Time="0">',
           '    <Autostart Name="Autostart" Expanded="True">',
           '        <Plugin Identifier="JellyfinDesktop" Guid="{6C1B5D0E-7A44-4F4E-9D7B-3E8B1B6F2A10}" File="JellyfinDesktop">',
           '            ' + args, '        </Plugin>',
           '        <Plugin Identifier="PHX01RN" Guid="{0B5511F9-6E8D-447D-9BD7-340E2C3548DD}" File="PHX01RN">',
           '            gAIpLg==', '        </Plugin>', '    </Autostart>',
           '    <Folder Name="Jellyfin Desktop" Expanded="True">']
    for ev, cmd, arg in MAP:
        out += ['        <Macro Name=%s>' % quoteattr("%s -> %s %s" % (ev, cmd, arg)).strip(),
                '            <Event Name=%s />' % quoteattr("PHX01RN." + ev),
                '            <Action>', '                ' + escape(action_text(cmd, arg)), '            </Action>',
                '        </Macro>']
    out += ['    </Folder>', '</EventGhost>', '']
    open("JellyfinRemote.xml", "w", encoding="utf-8").write("\n".join(out))
    print("wrote JellyfinRemote.xml with %d bindings" % len(MAP))

if __name__ == "__main__":
    sys.exit(main())
