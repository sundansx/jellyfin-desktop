// Remote control API handler (web-client side).
//
// The host (src/input/InputRemoteApi.cpp) turns every command received over
// TCP/UDP/HTTP into an input action "api:<op> [arg]" and emits it through
// api.input.hostInput. inputPlugin.js hands those here.
//
// Also publishes a state snapshot back to the host (api.input.reportState) so
// that the "status" command works.
(function() {
const TICKS_PER_MS = 10000;

function parseTime(arg) {
    // "h:mm:ss" / "m:ss" / "90" -> seconds
    if (arg.includes(':')) {
        return arg.split(':').reduce((acc, p) => acc * 60 + parseFloat(p), 0);
    }
    return parseFloat(arg);
}

window._createRemoteApi = function({ api, inputManager, playbackManager }) {
    let lastSubtitleIndex = null;   // remembered so "subtitles on" restores the last track
    let reportTimer = null;

    const pm = playbackManager;
    const player = () => pm._currentPlayer;

    const nav = (cmd) => inputManager.handleCommand(cmd, {});

    function state() {
        const p = player();
        if (!p) return null;
        return pm.getPlayerState(p);
    }

    function streams(type) {
        const st = state();
        const all = st?.NowPlayingItem?.MediaStreams || [];
        return all.filter(s => s.Type === type);
    }

    function describe(s) {
        return {
            index: s.Index,
            language: s.Language || null,
            title: s.DisplayTitle || s.Title || null,
            codec: s.Codec || null,
            default: !!s.IsDefault,
            forced: !!s.IsForced,
            external: !!s.IsExternal,
        };
    }

    function snapshot() {
        const p = player();
        const st = p ? pm.getPlayerState(p) : null;
        const item = st?.NowPlayingItem;
        const ps = st?.PlayState || {};
        const out = {
            webClientConnected: true,
            playing: !!item,
            paused: !!ps.IsPaused,
            title: item?.Name || null,
            seriesName: item?.SeriesName || null,
            type: item?.Type || null,
            mediaType: item?.MediaType || null,
            positionSec: p ? Math.round(pm.currentTime(p) / 100) / 10 : 0,
            durationSec: item?.RunTimeTicks ? Math.round(item.RunTimeTicks / TICKS_PER_MS / 100) / 10 : 0,
            volume: ps.VolumeLevel ?? null,
            muted: !!ps.IsMuted,
            audioIndex: ps.AudioStreamIndex ?? null,
            subtitleIndex: ps.SubtitleStreamIndex ?? null,
            subtitlesOn: ps.SubtitleStreamIndex !== undefined && ps.SubtitleStreamIndex !== null && ps.SubtitleStreamIndex >= 0,
            audioTracks: streams('Audio').map(describe),
            subtitleTracks: streams('Subtitle').map(describe),
            rate: p && typeof pm.getPlaybackRate === 'function' ? pm.getPlaybackRate(p) : 1,
            repeat: ps.RepeatMode || null,
            shuffle: ps.ShuffleMode || null,
            fullscreen: !!window.jmpInfo?.settings?.main?.fullscreen,
        };
        if (out.subtitleIndex !== null && out.subtitleIndex >= 0) lastSubtitleIndex = out.subtitleIndex;
        return out;
    }

    function publish() {
        try {
            api.input.reportState(JSON.stringify(snapshot()));
        } catch (e) {
            console.error('remoteApi: reportState failed', e);
        }
    }

    function startReporting() {
        if (reportTimer) return;
        reportTimer = setInterval(publish, 1000);
        publish();
    }

    // ---- individual operations --------------------------------------------------------------------

    function seek(arg) {
        const p = player();
        if (!p) return;
        const a = (arg || '').trim();
        const duration = pm.duration(p) / TICKS_PER_MS; // ms
        let targetMs;
        if (a.endsWith('%')) {
            targetMs = duration * parseFloat(a) / 100;
        } else if (a.startsWith('+') || (a.startsWith('-') && !a.includes(':'))) {
            targetMs = pm.currentTime(p) + parseTime(a.slice(a.startsWith('+') ? 1 : 0)) * 1000;
        } else {
            targetMs = parseTime(a) * 1000;
        }
        if (!isFinite(targetMs)) return;
        targetMs = Math.max(0, duration ? Math.min(targetMs, duration - 1000) : targetMs);
        pm.seek(Math.floor(targetMs * TICKS_PER_MS), p);
    }

    function volume(arg) {
        const p = player();
        if (!p) return;
        const a = (arg || '').trim();
        let v = parseFloat(a);
        if (!isFinite(v)) return;
        if (a.startsWith('+') || a.startsWith('-')) v = pm.getVolume ? pm.getVolume(p) + v : (p.getVolume ? p.getVolume() + v : v);
        pm.setVolume(Math.max(0, Math.min(100, Math.round(v))), p);
    }

    function cycleStream(type, arg, includeOff) {
        const list = streams(type).map(s => s.Index);
        if (includeOff) list.unshift(-1);
        if (!list.length) return;
        const st = state()?.PlayState || {};
        const cur = type === 'Audio' ? st.AudioStreamIndex : st.SubtitleStreamIndex;
        let pos = list.indexOf(cur ?? -1);
        if (pos < 0) pos = 0;
        const step = arg === 'prev' ? -1 : 1;
        const idx = list[(pos + step + list.length) % list.length];
        setStream(type, idx);
    }

    function setStream(type, idx) {
        const p = player();
        if (!p) return;
        if (type === 'Audio') pm.setAudioStreamIndex(idx, p);
        else {
            if (idx >= 0) lastSubtitleIndex = idx;
            pm.setSubtitleStreamIndex(idx, p);
        }
    }

    function audio(arg) {
        const a = (arg || 'next').trim();
        if (a === 'next' || a === 'prev') return cycleStream('Audio', a, false);
        const n = parseInt(a, 10);
        if (isFinite(n)) setStream('Audio', n);
    }

    function subtitleOn() {
        const subs = streams('Subtitle');
        if (!subs.length) return;
        let idx = subs.some(s => s.Index === lastSubtitleIndex) ? lastSubtitleIndex : null;
        if (idx === null) idx = (subs.find(s => s.IsDefault) || subs.find(s => !s.IsForced) || subs[0]).Index;
        setStream('Subtitle', idx);
    }

    function subtitles(arg) {
        const a = (arg || 'next').trim().toLowerCase();
        const cur = state()?.PlayState?.SubtitleStreamIndex;
        const isOn = cur !== undefined && cur !== null && cur >= 0;
        switch (a) {
            case 'off': return setStream('Subtitle', -1);
            case 'on': return isOn ? undefined : subtitleOn();
            case 'toggle': return isOn ? setStream('Subtitle', -1) : subtitleOn();
            case 'next':
            case 'prev': return cycleStream('Subtitle', a, true);
            default: {
                const n = parseInt(a, 10);
                if (isFinite(n)) setStream('Subtitle', n);
            }
        }
    }

    function speed(arg) {
        const p = player();
        if (!p) return;
        const steps = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3, 4];
        const a = (arg || '').trim().toLowerCase();
        const cur = pm.getPlaybackRate(p) || 1;
        let target;
        if (a === 'reset') target = 1;
        else if (a === 'up') target = steps.find(s => s > cur + 0.001) ?? steps[steps.length - 1];
        else if (a === 'down') target = [...steps].reverse().find(s => s < cur - 0.001) ?? steps[0];
        else target = parseFloat(a);
        if (isFinite(target) && target > 0) pm.setPlaybackRate(target, p);
    }

    function shuffle(arg) {
        const a = (arg || 'toggle').trim().toLowerCase();
        const p = player();
        const on = pm.getQueueShuffleMode(p) === 'Shuffle';
        const want = a === 'on' ? true : a === 'off' ? false : !on;
        pm.setQueueShuffleMode(want ? 'Shuffle' : 'Sorted', p);
    }

    function repeat(arg) {
        const a = (arg || 'cycle').trim().toLowerCase();
        const p = player();
        const modes = { none: 'RepeatNone', all: 'RepeatAll', one: 'RepeatOne' };
        if (modes[a]) return pm.setRepeatMode(modes[a], p);
        const order = ['RepeatNone', 'RepeatAll', 'RepeatOne'];
        const cur = pm.getRepeatMode(p);
        pm.setRepeatMode(order[(Math.max(0, order.indexOf(cur)) + 1) % order.length], p);
    }

    function stepChapter(dir) {
        nav(dir > 0 ? 'nextchapter' : 'previouschapter');
    }

    // ---- dispatch ---------------------------------------------------------------------------------

    // Operations that map straight onto jellyfin-web's inputManager commands.
    const navCommands = {
        up: 'up', down: 'down', left: 'left', right: 'right', select: 'select',
        back: 'back', home: 'home', menu: 'menu', info: 'info', pageup: 'pageup',
        pagedown: 'pagedown', search: 'search', settings: 'settings', guide: 'guide',
        livetv: 'livetv', nowplaying: 'nowplaying',
        fastforward: 'fastforward', rewind: 'rewind',
        volumeup: 'volumeup', volumedown: 'volumedown', togglemute: 'togglemute',
    };

    function handle(text) {
        const sp = text.indexOf(' ');
        const op = (sp < 0 ? text : text.slice(0, sp)).toLowerCase();
        const arg = sp < 0 ? '' : text.slice(sp + 1).trim();
        const p = player();
        try {
            switch (op) {
                case 'play': return p ? pm.unpause(p) : nav('play');
                case 'pause': return p && pm.pause(p);
                case 'playpause': return p ? pm.playPause(p) : nav('playpause');
                case 'stop': return p && pm.stop(p);
                case 'next': return p && pm.nextTrack(p);
                case 'previous': return p && pm.previousTrack(p);
                case 'nextchapter': return stepChapter(1);
                case 'prevchapter': return stepChapter(-1);
                case 'seek': return seek(arg);
                case 'volume': return volume(arg);
                case 'mute': return p && pm.setMute(true, p);
                case 'unmute': return p && pm.setMute(false, p);
                case 'audio': return audio(arg);
                case 'subtitles': return subtitles(arg);
                case 'speed': return speed(arg);
                case 'shuffle': return shuffle(arg);
                case 'repeat': return repeat(arg);
                default:
                    if (navCommands[op]) return nav(navCommands[op]);
                    console.warn('remoteApi: unknown op', op);
            }
        } catch (e) {
            console.error('remoteApi: op failed', op, arg, e);
        } finally {
            setTimeout(publish, 150); // reflect the change quickly
        }
    }

    startReporting();
    return { handle, publish, destroy() { if (reportTimer) clearInterval(reportTimer); reportTimer = null; } };
};
})();
