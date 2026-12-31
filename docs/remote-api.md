# Remote control API

A keyboard-free way to drive Jellyfin Desktop from other programs on Windows, Linux or macOS
(EventGhost, LIRC scripts, Home Assistant, `curl`, shell scripts, ...). Everything the UI can do
with a remote is exposed: navigation, transport, seek, volume, audio/subtitle tracks, speed,
shuffle/repeat, fullscreen, plus a `status` query.

## Settings (`jellyfin-desktop.conf`, section `main`)

| key                | default     | meaning                                                      |
|--------------------|-------------|--------------------------------------------------------------|
| `remoteApiEnabled` | `true`      | turn the server on/off                                       |
| `remoteApiBind`    | `127.0.0.1` | listen address (`0.0.0.0` = whole network, **set a token**)  |
| `remoteApiPort`    | `8765`      | TCP **and** UDP port                                         |
| `remoteApiToken`   | *(empty)*   | if set, clients must authenticate                            |

## Protocols (same port, auto-detected)

**Plain text** - one command per line, reply `OK`, `pong`, data, or `ERR <reason>`:

    $ printf "seek +30\n" | nc -q1 127.0.0.1 8765
    OK

**JSON lines** - `{"cmd":"seek","arg":"+30"}` -> `{"ok":true,"reply":"OK"}`; add `"token"` if needed.

**HTTP** - `GET /api/<cmd>[/<arg>]` or `?arg=`:

    curl http://127.0.0.1:8765/api/playpause
    curl "http://127.0.0.1:8765/api/seek/+30"
    curl http://127.0.0.1:8765/api/status

**UDP** - same text/JSON lines in a datagram; reply is sent back to the sender.
With a token, every datagram must start `auth <token> <command>`. HTTP accepts `?token=`,
`X-Token:` or `Authorization: Bearer`. TCP: send `auth <token>` once per connection.

CLI helper: `tools/jfdctl.py [--host H] [--port P] [--token T] [--udp] <command> [arg]`.

## Commands

Run `help` for the authoritative list (it is generated from the table in
`src/input/InputRemoteApi.cpp`).

| group      | commands |
|------------|----------|
| navigate   | `up down left right select(ok,enter) back home menu info pageup pagedown search settings guide livetv nowplaying` |
| transport  | `play pause playpause stop next previous fastforward(ff) rewind(rew) skipforward(+30s) skipback(-10s) restart nextchapter prevchapter` |
| seek       | `seek +N` / `seek -N` (seconds), `seek N` (absolute s), `seek N%`, `seek h:mm:ss` |
| volume     | `volumeup volumedown mute unmute togglemute`, `volume 0-100`, `volume +5` / `volume -5` |
| audio      | `audio [next\|prev\|<stream index>]`, `audionext`, `audioprev` |
| subtitles  | `subtitles [next\|prev\|on\|off\|toggle\|<index>]`, `cc` / `cctoggle`, `ccon`, `ccoff`, `ccnext`, `ccprev` (next/prev cycle through "off"; `ccon` restores the last-used track, else the default one) |
| modes      | `speed up\|down\|reset\|<x>`, `shuffle [on\|off\|toggle]`, `repeat [none\|all\|one\|cycle]` |
| window     | `fullscreen aspect quit` |
| advanced   | `mpv <raw mpv command>`, `raw <any input action>` (e.g. `raw cycle_audio`) |
| query      | `status` (JSON: playing/paused, title, position/duration, volume, muted, current + available audio and subtitle tracks, rate, repeat, shuffle), `ping`, `help` |

Playback/navigation commands need the web client to be connected and return
`ERR web client not connected` otherwise. `fullscreen`, `aspect`, `mpv`, `quit` work regardless.

## How it works

`InputRemoteApi` (host) -> input action `api:<op> [arg]` -> `api.input.hostInput` ->
`native/inputPlugin.js` -> `native/remoteApi.js`, which calls jellyfin-web's `playbackManager` /
`inputManager`. `remoteApi.js` also pushes a state snapshot to the host once a second
(`api.input.reportState`), which is what `status` returns.

## EventGhost

`tools/eventghost/JellyfinDesktop/` is a plugin with one action per command.
`tools/eventghost/make_mapping.py` generates `JellyfinRemote.xml` binding every button of the
PHX01RN/W-01RN receiver to a command; edit `MAP` and re-run to rebind.
