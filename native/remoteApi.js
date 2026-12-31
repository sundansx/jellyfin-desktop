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

// ---- on-screen focus navigation ---------------------------------------------------------------
// jellyfin-web's inputManager.handleCommand('up'...) only works well in its TV layout; in the
// desktop layout it jumps into the (hidden) side drawer. This does geometric focus movement
// among what is actually visible, and draws a focus ring so you can see where you are.
window._remoteNav = (function() {
    const SELECTOR = [
        'a[href]', 'button', 'input', 'select', 'textarea', '[tabindex]:not([tabindex="-1"])',
        '[role="button"]', '[role="menuitem"]', '[role="tab"]', '.listItem', 'a.cardImageContainer', 'button.cardImageContainer'
    ].join(',');

    // ---- always-visible highlight ------------------------------------------------------------------
    // We draw our own ring + caption on top of the page instead of relying on :focus styling,
    // which many elements (selects, poster images, icon buttons) don't show.
    let cur = null, ring = null, caption = null, raf = 0;

    function ensureOverlay() {
        if (ring && ring.isConnected) return;
        ring = document.createElement('div');
        ring.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:4px solid #00a4dc;' +
            'border-radius:8px;box-shadow:0 0 0 2px rgba(0,0,0,.85),0 0 18px 4px rgba(0,164,220,.75);display:none;' +
            'transition:left .08s,top .08s,width .08s,height .08s;box-sizing:border-box';
        caption = document.createElement('div');
        caption.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;background:#00a4dc;color:#fff;' +
            'font:600 18px/1.2 sans-serif;padding:6px 12px;border-radius:6px;max-width:60vw;white-space:nowrap;' +
            'overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 10px rgba(0,0,0,.7);display:none';
        document.body.appendChild(ring);
        document.body.appendChild(caption);
    }

    function textOf(el) {
        const card = el.closest('.card, .listItem');
        let t = el.getAttribute('aria-label') || el.getAttribute('title') ||
                (el.innerText || el.textContent || '').trim();
        if (!t && card) t = (card.querySelector('.cardText, .listItemBodyText') || card).innerText || '';
        if (!t && el.tagName === 'SELECT') t = el.selectedOptions[0] ? el.selectedOptions[0].text : '';
        if (!t && el.tagName === 'INPUT') t = el.placeholder || el.value || '';
        t = (t || '').replace(/\s+/g, ' ').trim();
        if (!t && card) t = ((card.innerText || '').split('\n')[0] || '').trim();
        return t.slice(0, 60);
    }

    function verb(el) {
        if (el.matches('.btnPlay, .btnResume')) return 'Play';
        if (el.tagName === 'SELECT') return 'Choose';
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return 'Edit';
        if (el.matches('.btnMoreCommands, .btnUserRating, .btnPlaystate')) return 'Toggle';
        if (el.matches('.cardImageContainer, .listItem, .card *')) return 'Open';
        if (el.tagName === 'A') return 'Go to';
        return 'Press';
    }

    function paint() {
        raf = 0;
        if (!cur || !cur.isConnected) { if (ring) { ring.style.display = 'none'; caption.style.display = 'none'; } return; }
        const r = cur.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) { ring.style.display = 'none'; caption.style.display = 'none'; return; }
        const pad = 4;
        ring.style.display = 'block';
        ring.style.left = (r.left - pad) + 'px'; ring.style.top = (r.top - pad) + 'px';
        ring.style.width = (r.width + pad * 2) + 'px'; ring.style.height = (r.height + pad * 2) + 'px';
        caption.textContent = 'OK \u25B8 ' + verb(cur) + ': ' + (textOf(cur) || '(item)');
        caption.style.display = 'block';
        const cw = caption.offsetWidth, ch = caption.offsetHeight;
        let top = r.bottom + pad + 6;
        if (top + ch > window.innerHeight - 4) top = Math.max(4, r.top - pad - 6 - ch);
        let left = Math.min(Math.max(4, r.left - pad), window.innerWidth - cw - 4);
        caption.style.left = left + 'px'; caption.style.top = top + 'px';
        raf = requestAnimationFrame(paint);   // keep tracking (scroll, animation, lazy layout)
    }

    function mark(el) {
        ensureOverlay();
        cur = el;
        if (!raf) raf = requestAnimationFrame(paint);
    }

    function focusEl(el) {
        try { el.focus({ preventScroll: true }); } catch (e) { /* not focusable: ring still tracks it */ }
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const r = el.getBoundingClientRect();           // keep clear of the fixed header / bottom edge
        if (r.top < 90) window.scrollBy(0, r.top - 120);
        else if (r.bottom > window.innerHeight - 30) window.scrollBy(0, r.bottom - window.innerHeight + 60);
        mark(el);
    }

    function visible(el) {
        if (el.disabled || el.getAttribute('aria-hidden') === 'true') return false;
        if (el.matches('.emby-scrollbuttons-button, .cardOverlayButton, .textActionButton, .cardOverlayFab-primary')) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return false;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') return false;
        // must be on screen (horizontally always; vertically allow the whole scrollable page later)
        if (r.right <= 0 || r.left >= window.innerWidth) return false;
        // ignore the off-canvas drawer unless it is open
        const drawer = el.closest('.mainDrawer');
        if (drawer && drawer.getBoundingClientRect().right <= 1) return false;
        return true;
    }

    function scope() {
        // topmost modal-ish layer wins
        const layers = document.querySelectorAll('.dialog.opened, .actionSheet.opened, .dialogContainer .dialog, .formDialog');
        for (let i = layers.length - 1; i >= 0; i--) {
            const l = layers[i];
            if (l.getBoundingClientRect().width > 0) return l;
        }
        const drawer = document.querySelector('.mainDrawer');
        if (drawer && drawer.getBoundingClientRect().right > 1) return drawer;
        return document;
    }

    function candidates() {
        const root = scope();
        const list = Array.from(root.querySelectorAll(SELECTOR)).filter(visible);
        // drop wrappers that contain another candidate (keep the innermost)
        return list.filter(el => !list.some(o => o !== el && el.contains(o)));
    }

    function center(r) { return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }

    function pick(cur, cands, dir) {
        const cr = cur.getBoundingClientRect(), cc = center(cr);
        let best = null, bestScore = Infinity;
        for (const el of cands) {
            if (el === cur) continue;
            const r = el.getBoundingClientRect(), c = center(r);
            const dx = c.x - cc.x, dy = c.y - cc.y;
            let main, cross, overlap;
            if (dir === 'down')  { main = r.top - cr.bottom;  cross = Math.abs(dx); overlap = Math.min(r.right, cr.right) - Math.max(r.left, cr.left); if (dy <= 1) continue; }
            if (dir === 'up')    { main = cr.top - r.bottom;  cross = Math.abs(dx); overlap = Math.min(r.right, cr.right) - Math.max(r.left, cr.left); if (dy >= -1) continue; }
            if (dir === 'right') { main = r.left - cr.right;  cross = Math.abs(dy); overlap = Math.min(r.bottom, cr.bottom) - Math.max(r.top, cr.top); if (dx <= 1) continue; }
            if (dir === 'left')  { main = cr.left - r.right;  cross = Math.abs(dy); overlap = Math.min(r.bottom, cr.bottom) - Math.max(r.top, cr.top); if (dx >= -1) continue; }
            main = Math.max(0, main);
            const score = main + cross * (overlap > 0 ? 1 : 3);
            if (score < bestScore) { bestScore = score; best = el; }
        }
        return best;
    }

    function firstFocus(cands) {
        // prefer main content over header: first candidate below the top bar, else the first one
        const content = cands.filter(el => el.getBoundingClientRect().top > 70);
        return (content.length ? content : cands).sort((a, b) => {
            const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
            return (ra.top - rb.top) || (ra.left - rb.left);
        })[0];
    }

    function current(cands) {
        // the element we highlighted last, if it is still a valid target on screen
        if (cur && cur.isConnected && cands.includes(cur)) return cur;
        const a = document.activeElement;
        if (a && a !== document.body) return cands.find(c => c === a || c.contains(a)) || null;
        return null;
    }

    function move(dir) {
        const cands = candidates();
        if (!cands.length) return false;
        const from = current(cands);
        if (!from) { focusEl(firstFocus(cands)); return true; }
        let next = pick(from, cands, dir);
        if (!next && (dir === 'down' || dir === 'up')) {
            // nothing further in view: scroll the page and look again (lazy lists / long pages)
            const before = window.scrollY;
            window.scrollBy(0, dir === 'down' ? window.innerHeight * 0.7 : -window.innerHeight * 0.7);
            if (window.scrollY !== before) next = pick(from, candidates(), dir);
        }
        if (next) { focusEl(next); return true; }
        return false;
    }

    function select() {
        const cands = candidates();
        const el = current(cands);
        if (!el) { move('down'); return false; }   // nothing highlighted yet: just show where we are
        if (el.tagName === 'SELECT' && el.showPicker) { try { el.showPicker(); return true; } catch (e) { /* fall through */ } }
        el.click();
        return true;
    }

    function page(dir) {
        window.scrollBy(0, (dir === 'down' ? 1 : -1) * window.innerHeight * 0.85);
        const c = candidates().filter(e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; });
        if (c.length) focusEl(dir === 'down' ? c.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0] : c[c.length - 1]);
    }

    // ---- screen-level commands (not provided reliably by inputManager in the desktop layout) ----
    function drawerOpen() {
        const d = document.querySelector('.mainDrawer');
        return !!d && d.getBoundingClientRect().right > 1;
    }

    function back() {
        if (drawerOpen()) { document.querySelector('.mainDrawerButton')?.click(); return true; }
        // dialogs/action sheets push a history entry, so back() closes them too
        history.back();
        return true;
    }

    function goto(hash) { location.hash = hash; return true; }

    function menu() {
        const el = document.activeElement;
        if (!el || el === document.body) return false;
        const target = el.closest('.card, .listItem') || el;
        const r = target.getBoundingClientRect();
        target.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, button: 2, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
        }));
        return true;
    }

    function wake() {
        // show the playback OSD (it hides on inactivity and reappears on pointer movement)
        document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 10, clientY: 10 }));
        return true;
    }

    window.addEventListener('hashchange', () => { cur = null; });
    return { move, select, page, candidates, back, goto, menu, wake, drawerOpen };
})();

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
                case 'up': case 'down': case 'left': case 'right': return window._remoteNav.move(op);
                case 'select': return window._remoteNav.select();
                case 'back': return window._remoteNav.back();
                case 'home': return window._remoteNav.goto('#/home');
                case 'search': return window._remoteNav.goto('#/search');
                case 'settings': return window._remoteNav.goto('#/mypreferencesmenu');
                case 'menu': return window._remoteNav.menu();
                case 'info': return p && pm.isPlayingVideo(p) ? window._remoteNav.wake() : window._remoteNav.menu();
                case 'pageup': return window._remoteNav.page('up');
                case 'pagedown': return window._remoteNav.page('down');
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
