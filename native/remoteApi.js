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

// jellyfin-web's TV layout (used by JMP 1.x) already has solid focus handling and its own focus style;
// our highlight/navigation is for the desktop layout (jellyfin-desktop 2.x) where nothing is focused.
const isTv = () => document.documentElement.classList.contains('layout-tv');

// Press a key in the page as if typed: jellyfin-web's keyboard navigation (TV layout, video OSD)
// turns it into focus movement / activation using the focused element as the source.
// Bring up the video playback UI (OSD): jellyfin-web shows it when the pointer moves, so send it two
// moves of >10px; alternate positions so consecutive calls always count as movement.
let osdFlip = false;
function showPlaybackUi() {
    osdFlip = !osdFlip;
    const x = osdFlip ? 120 : 520;
    const mk = (type, sx) => {
        const init = { pointerType: 'mouse', screenX: sx, screenY: 300, clientX: sx, clientY: 300, bubbles: true };
        try { return new PointerEvent(type, init); } catch (e) { return new MouseEvent(type.replace('pointer', 'mouse'), init); }
    };
    document.dispatchEvent(mk('pointermove', x - 80));
    document.dispatchEvent(mk('pointermove', x));
    return true;
}

const KEYS = { up: ['ArrowUp', 38], down: ['ArrowDown', 40], left: ['ArrowLeft', 37], right: ['ArrowRight', 39],
               select: ['Enter', 13], pageup: ['PageUp', 33], pagedown: ['PageDown', 34] };
function pressKey(op) {
    const k = KEYS[op];
    if (!k) return false;
    // untrusted key events don't trigger a button's default click, so activate directly
    if (op === 'select' && document.activeElement && document.activeElement !== document.body) {
        document.activeElement.click();
        return true;
    }
    const target = document.activeElement || document.body;
    const init = { key: k[0], code: k[0], keyCode: k[1], which: k[1], bubbles: true, cancelable: true };
    target.dispatchEvent(new KeyboardEvent('keydown', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    return true;
}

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
        '[role="button"]', '[role="menuitem"]', '[role="tab"]', '.listItem', '.listItemImage', 'a.cardImageContainer', 'button.cardImageContainer'
    ].join(',');

    // ---- always-visible highlight ------------------------------------------------------------------
    // We draw our own ring on top of the page instead of relying on :focus styling,
    // which many elements (selects, poster images, icon buttons) don't show.
    let cur = null, ring = null, raf = 0;

    function ensureOverlay() {
        if (ring && ring.isConnected) return;
        ring = document.createElement('div');
        ring.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:4px solid #00a4dc;' +
            'border-radius:8px;box-shadow:0 0 0 2px rgba(0,0,0,.85),0 0 18px 4px rgba(0,164,220,.75);display:none;' +
            'transition:left .08s,top .08s,width .08s,height .08s;box-sizing:border-box';
        (document.body || document.documentElement).appendChild(ring);
        // While navigating with the remote, don't let the page pop its hover/focus play+check+heart
        // overlays over the highlighted thumbnail: the thumbnail itself is the target.
        const st = document.createElement('style');
        st.textContent = 'html.remote-nav .cardOverlayContainer,html.remote-nav .cardOverlayButton,' +
            'html.remote-nav .cardOverlayFab-primary{display:none !important}';
        document.documentElement.appendChild(st);
    }

    let burstUntil = 0, lastMark = 0, prevCur = null;
    // real mouse use gives the page its normal hover overlays back
    window.addEventListener('pointermove', () => { if (performance.now() - lastMark > 400) document.documentElement.classList.remove('remote-nav'); });

    function paint() {
        raf = 0;
        if (!autoOk()) {                       // video playing: no highlight over the picture
            if (ring) ring.style.display = 'none';
            document.documentElement.classList.remove('remote-nav');
            return;
        }
        if (!cur || !cur.isConnected) { if (ring) ring.style.display = 'none'; return; }
        const r = cur.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) { ring.style.display = 'none'; return; }
        const pad = 4;
        ring.style.display = 'block';
        ring.style.left = (r.left - pad) + 'px'; ring.style.top = (r.top - pad) + 'px';
        ring.style.width = (r.width + pad * 2) + 'px'; ring.style.height = (r.height + pad * 2) + 'px';
        // keep following only while things are moving (scroll animation / page settling)
        if (performance.now() < burstUntil) raf = requestAnimationFrame(paint);
    }

    function schedulePaint(ms) {
        burstUntil = Math.max(burstUntil, performance.now() + (ms || 0));
        if (!raf) raf = requestAnimationFrame(paint);
    }

    window.addEventListener('scroll', () => schedulePaint(150), true);
    window.addEventListener('resize', () => schedulePaint(150));

    function mark(el) {
        ensureOverlay();
        cur = el;
        lastMark = performance.now();
        document.documentElement.classList.add('remote-nav');
        schedulePaint(700);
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
        if (el.matches('.emby-scrollbuttons-button, .cardOverlayButton, .textActionButton, .cardOverlayFab-primary, .listItemImageButton')) return false;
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
        const saved = restoreOk ? memory[location.hash] : null;
        if (saved) {
            const hit = cands.find(el => idOf(el) === saved);
            if (hit) return hit;
        }
        // movie / episode pages: the Play button is the natural start
        if (location.hash.startsWith('#/details')) {
            const hasEpisodes = cands.some(el => el.matches('.listItemImage'));
            const play = cands.find(el => el.matches('.btnPlay') && el.getBoundingClientRect().top > 70);
            if (play && !hasEpisodes) return play;
        }
        // season / series pages: start on the first episode thumbnail
        const eps = cands.filter(el => el.matches('.listItemImage') &&
            el.getBoundingClientRect().top > 70 && el.getBoundingClientRect().top < window.innerHeight);
        if (eps.length) return eps.sort((x, y) => x.getBoundingClientRect().top - y.getBoundingClientRect().top)[0];
        // on list/grid pages the logical start is the first poster, not the toolbar above it
        if (!location.hash.startsWith('#/details')) {
            const cards = cands.filter(el => el.matches('a.cardImageContainer, button.cardImageContainer, .listItemImage') &&
                el.getBoundingClientRect().top > 70 && el.getBoundingClientRect().top < window.innerHeight);
            if (cards.length) {
                return cards.sort((x, y) => {
                    const rx = x.getBoundingClientRect(), ry = y.getBoundingClientRect();
                    return (Math.round(rx.top / 20) - Math.round(ry.top / 20)) || (rx.left - ry.left);
                })[0];
            }
        }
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

    // remember what was highlighted on each route so Back returns to the same item
    const memory = {};
    // stable identity of a highlighted element: owning item id + first css class + position among
    // same-class siblings in that item (css state classes like "lazy-loaded" change, so avoid them)
    const idOf = el => {
        const c = el && el.closest('[data-id]');
        if (!c || !el.classList.length) return null;
        const cls = el.classList[0];
        const same = Array.from(c.querySelectorAll('.' + CSS.escape(cls)));
        return c.dataset.id + '|' + cls + '|' + same.indexOf(el);
    };
    // only restore when arriving via Back (popstate fires before hashchange); fresh visits start fresh
    let popped = false, restoreOk = false;
    window.addEventListener('popstate', () => { popped = true; });
    // jellyfin-web routes with pushState as well as hash changes, so don't rely on hashchange alone:
    // routeCheck() is also called from the DOM-change path and notices any URL change.
    let lastHash = location.hash;
    function routeCheck() {
        if (location.hash === lastHash) return;
        try { if (cur && cur.isConnected) memory[lastHash] = idOf(cur); } catch (err) { /* ignore */ }
        lastHash = location.hash;
        cur = null;
        restoreOk = popped; popped = false;
    }
    window.addEventListener('hashchange', routeCheck);

    // Always have something highlighted so the next OK press has an obvious target: whenever the
    // current highlight is gone (page just loaded, route changed, element removed), pick the first
    // item of the page content. Paused while a video is playing (the OSD has its own controls) and
    // while the user is typing in a field.
    let autoOk = () => true, lastCount = -1, timer = 0, tries = 0;

    function autoCheck() {
        timer = 0;
        try {
            if (!autoOk()) return;
            const a = document.activeElement;
            if (a && /^(INPUT|TEXTAREA)$/.test(a.tagName)) return;
            if (cur && cur.isConnected && cur.getBoundingClientRect().width > 1) { tries = 0; lastCount = -1; return; }
            const content = candidates().filter(el => el.getBoundingClientRect().top > 70);
            // wait until the page stops adding items (posters load after the toolbar), re-checking
            // a few times; every further DOM change restarts the check via the observer
            if (!content.length || content.length !== lastCount) {
                lastCount = content.length;
                if (++tries < 12) timer = setTimeout(autoCheck, 350);
                return;
            }
            tries = 0; lastCount = -1;
            focusEl(firstFocus(content));
        } catch (e) { /* ignore */ }
    }

    function scheduleAuto() { routeCheck(); if (!timer) { tries = 0; timer = setTimeout(autoCheck, 300); } }

    // Event driven: only look when the DOM changed or the route changed.
    // NOTE: this file is concatenated with the other native-shell scripts and is injected when the
    // document is created, i.e. before <html>/<body> exist. An exception here would abort everything
    // after it, so stay defensive and start observing only once documentElement is there.
    window.addEventListener('hashchange', () => { tries = 0; scheduleAuto(); });
    function startAuto() {
        try {
            new MutationObserver(scheduleAuto).observe(document.documentElement, { childList: true, subtree: true });
            scheduleAuto();
        } catch (e) { console.error('remoteApi: auto-highlight setup failed', e); }
    }
    if (document.documentElement) {
        startAuto();
    } else {
        const boot = new MutationObserver(() => {
            if (document.documentElement) { boot.disconnect(); startAuto(); }
        });
        boot.observe(document, { childList: true });
    }

    return { move, select, page, candidates, back, goto, menu, wake, drawerOpen, setAuto(f) { autoOk = f; },
        highlighted() { return cur && cur.isConnected ? cur : null; },
        refresh(reset) {
            // remember the highlighted item over playback so Stop returns to it
            if (reset) { if (cur && cur.isConnected) prevCur = cur; cur = null; }
            else if (!cur && prevCur && prevCur.isConnected) { cur = prevCur; prevCur = null; }
            schedulePaint(0); scheduleAuto();
            // player state settles a moment after the event
            setTimeout(() => schedulePaint(0), 500); setTimeout(() => { schedulePaint(0); scheduleAuto(); }, 1500); } };
})();

window._createRemoteApi = function({ api, inputManager, playbackManager }) {
    let lastSubtitleIndex = null;   // remembered so "subtitles on" restores the last track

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

    // Event driven: publish when the player says something changed (throttled for timeupdate),
    // instead of polling on a timer.
    let attachedPlayer = null, lastPublish = 0, pending = 0;
    const PLAYER_EVENTS = ['playing', 'pause', 'volumechange', 'ratechange', 'timeupdate', 'playbackstop'];

    function throttledPublish() {
        const now = performance.now();
        if (now - lastPublish >= 1000) { lastPublish = now; publish(); return; }
        if (!pending) pending = setTimeout(() => { pending = 0; lastPublish = performance.now(); publish(); }, 1000 - (now - lastPublish));
    }

    function attach(p) {
        if (attachedPlayer === p) return;
        if (attachedPlayer) PLAYER_EVENTS.forEach(e => window.Events.off(attachedPlayer, e, throttledPublish));
        attachedPlayer = p;
        if (p) PLAYER_EVENTS.forEach(e => window.Events.on(p, e, throttledPublish));
    }

    function startReporting() {
        publish();
        if (!window.Events) return;
        window.Events.on(pm, 'playbackstart', (e, p) => { attach(p || player()); publish(); window._remoteNav.refresh(true); });
        window.Events.on(pm, 'playbackstop', () => { publish(); window._remoteNav.refresh(false); });
        window.Events.on(pm, 'playerchange', () => { attach(player()); publish(); });
        attach(player());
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

    // Info with nothing playing: open the details page of the highlighted item
    function openDetails() {
        const el = isTv() ? document.activeElement : window._remoteNav.highlighted();
        const card = el && el.closest && el.closest('[data-id]');
        if (card && card.dataset.id) {
            location.hash = '#/details?id=' + card.dataset.id + (card.dataset.serverid ? '&serverId=' + card.dataset.serverid : '');
            return true;
        }
        return window._remoteNav.menu();
    }

    // Remote "play" with nothing playing: start the highlighted movie/episode/etc.
    function playHighlighted() {
        const el = isTv() ? document.activeElement : window._remoteNav.highlighted();
        const card = el && el.closest && el.closest('[data-id]');
        if (card && card.dataset.id) {
            pm.play({ ids: [card.dataset.id], serverId: card.dataset.serverid });
            return true;
        }
        const btn = Array.from(document.querySelectorAll('.btnPlay')).find(b => b.getBoundingClientRect().width > 0);
        if (btn) { btn.click(); return true; }
        return false;
    }

    // ---- held keys -----------------------------------------------------------------------------------
    // EventGhost sends "raw api:hold <cmd>" when a remote key has been held past its initial delay and
    // "raw api:holdend" on release. All timing happens here, so nothing can queue up behind a slow
    // player: we seek at most every 400 ms towards a target, and on release we stop at once.
    const HOLD_MAX_MS = 30000;
    const HOLD_SEEK = { left: -1, right: 1, rewind: -1, fastforward: 1 };
    const HOLD_REPEAT_MS = { up: 120, down: 120, left: 180, right: 180, pageup: 200, pagedown: 200,
                             volumeup: 100, volumedown: 100, skipback: 400, skipforward: 400,
                             rewind: 250, fastforward: 250 };
    let hold = null;

    // Progressive scrub speed, in seconds of video per second of holding: starts at 30x and doubles
    // every 2 s (60x, 120x, 240x ...), capped at 600x.
    const scrubSpeed = (heldSec) => Math.min(600, 30 * Math.pow(2, heldSec / 2));

    function applyScrub() {
        const p = player();
        if (!hold || !p) return;
        const durMs = pm.duration(p) / TICKS_PER_MS;
        let target = hold.base + hold.dir * hold.offsetSec * 1000;
        target = Math.max(0, durMs ? Math.min(target, durMs - 2000) : target);
        hold.lastTarget = target;
        pm.seek(Math.floor(target * TICKS_PER_MS), p);
    }

    function holdEnd(final) {
        if (!hold) return true;
        clearInterval(hold.timer);
        if (final && hold.scrub) applyScrub();       // land exactly where the scrub got to
        hold = null;
        return true;
    }

    function holdTick() {
        if (!hold) return;
        const t = performance.now();
        if (t - hold.t0 > HOLD_MAX_MS) { holdEnd(true); return; }   // safety cap
        if (hold.scrub) {
            const dt = (t - hold.last) / 1000;
            hold.last = t;
            // Don't pile seeks up behind a slow player/network: only move the target on once the previous
            // seek has arrived (playback position is near it), or after a timeout. While waiting the
            // target stands still, so the final landing matches what is on screen.
            const p = player();
            const arrived = hold.lastTarget === undefined || !p ||
                            Math.abs(pm.currentTime(p) - hold.lastTarget) < 4000;
            if (arrived || t - hold.lastSeek >= 1500) {
                hold.offsetSec += scrubSpeed((t - hold.t0) / 1000) * dt;
                if (t - hold.lastSeek >= 400) { hold.lastSeek = t; applyScrub(); showPlaybackUi(); }
            }
        } else {
            handle(hold.cmd, true);
        }
    }

    function holdStart(cmd) {
        holdEnd(false);
        if (!cmd) return false;
        const p = player();
        const scrub = !!(HOLD_SEEK[cmd] && p && pm.getPlayerState(p)?.NowPlayingItem && pm.isPlayingVideo(p));
        const now = performance.now();
        hold = { cmd, t0: now, last: now, lastSeek: 0, scrub, dir: HOLD_SEEK[cmd] || 0, offsetSec: 0,
                 base: scrub ? pm.currentTime(p) : 0, timer: 0 };
        hold.timer = setInterval(holdTick, scrub ? 100 : (HOLD_REPEAT_MS[cmd] || 200));
        holdTick();
        return true;
    }

    function handle(text, fromHold) {
        const sp = text.indexOf(' ');
        const op = (sp < 0 ? text : text.slice(0, sp)).toLowerCase();
        const arg = sp < 0 ? '' : text.slice(sp + 1).trim();
        const p = player();
        const active = !!(p && pm.getPlayerState(p)?.NowPlayingItem);
        const videoOn = active && pm.isPlayingVideo(p);
        // any other command ends a hold that is still running
        if (!fromHold && op !== 'hold' && op !== 'holdend') holdEnd(false);
        try {
            // TV layout, or a video on screen: the page's own focus / OSD handling does the navigation
            if ((isTv() || (active && pm.isPlayingVideo(p))) && ['up', 'down', 'left', 'right', 'select', 'pageup', 'pagedown'].includes(op)) {
                return pressKey(op);
            }
            switch (op) {
                case 'play': return active ? pm.unpause(p) : (playHighlighted() || nav('play'));
                case 'pause': return p && pm.pause(p);
                case 'playpause': return active ? pm.playPause(p) : (playHighlighted() || nav('playpause'));
                case 'stop': return p && pm.stop(p);
                case 'next': return p && pm.nextTrack(p);
                case 'previous': return p && pm.previousTrack(p);
                case 'nextchapter': return stepChapter(1);
                case 'prevchapter': return stepChapter(-1);
                case 'hold': return holdStart(arg.toLowerCase());
                case 'holdend': return holdEnd(true);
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
                case 'info': return videoOn ? showPlaybackUi() : openDetails();
                case 'pageup': return window._remoteNav.page('up');
                case 'pagedown': return window._remoteNav.page('down');
                default:
                    if (navCommands[op]) return nav(navCommands[op]);
                    console.warn('remoteApi: unknown op', op);
            }
        } catch (e) {
            console.error('remoteApi: op failed', op, arg, e);
        } finally {
            // every remote action during video playback brings up the playback UI
            if (videoOn && op !== 'stop' && op !== 'info') showPlaybackUi();
            setTimeout(publish, 150); // reflect the change quickly
        }
    }

    window._remoteNav.setAuto(() => { const p = player(); return !isTv() && !(p && pm.isPlayingVideo(p)); });
    startReporting();
    return { handle, publish, destroy() { holdEnd(false); attach(null); } };
};
})();
