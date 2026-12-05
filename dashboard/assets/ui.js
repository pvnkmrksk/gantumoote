(() => {
    'use strict';

    const $ = id => document.getElementById(id);
    const boot = window.WALK_BOOT;
    const T = window.WalkTrajectory;
    const mapView = window.GantuMapView;
    let archive = boot.history;

    const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
    const defaults = {
        window: 'all', from: '', to: '', accuracy: 'all', gap: 30,
        theme: 'light', mode: mapView.saved(), smooth: false, median: 5,
        steps: true, points: true, route: true, circle: true,
        follow: true, loop: false, lo: 0, hi: 1000, speed: 1, at: ''
    };

    const params = new URLSearchParams(location.hash.slice(1));
    let currentDeviceId = params.get('device') || boot.history.device_id;
    const selectedDevice = () => currentDeviceId;

    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('walk-view-v2') || '{}'); } catch (_) {}
    const hasViewParams = [...Object.keys(defaults), 'c', 'z'].some(k => params.has(k));
    const source = hasViewParams ? Object.fromEntries(params) : {...saved, ...Object.fromEntries(params)};
    let access = boot.access;
    if (params.has('access')) {
        params.delete('access');
        history.replaceState(null, '', '#' + params.toString());
    }

    let state = {...defaults};
    for (const k of ['window', 'from', 'to', 'accuracy', 'at', 'mode']) {
        if (source[k] !== undefined) state[k] = String(source[k]);
    }
    // Street mode uses the clean light Positron map unless #theme=dark is explicitly requested in the URL.
    if (params.get('theme') === 'dark') state.theme = 'dark';
    for (const k of ['steps', 'route', 'circle', 'follow', 'smooth', 'points', 'loop']) {
        if (source[k] !== undefined) state[k] = source[k] === true || source[k] === '1' || source[k] === 'true';
    }
    for (const [k, min, max] of [['lo', 0, 999], ['hi', 1, 1000], ['gap', 5, 60], ['speed', .5, 8], ['median', 3, 7]]) {
        if (Number.isFinite(Number(source[k]))) state[k] = clamp(Number(source[k]), min, max);
    }
    if (!['15', '60', '180', 'today', '10080', 'all', 'custom'].includes(state.window)) state.window = 'all';
    if (!['all', '50', '100', '250', '1000'].includes(state.accuracy)) state.accuracy = 'all';
    if (!['dark', 'light'].includes(state.theme)) state.theme = 'light';
    if (!mapView.modes.includes(state.mode)) state.mode = mapView.saved();
    if (![3, 5, 7].includes(state.median)) state.median = 5;
    if (![0.5, 1, 2, 4, 8].includes(state.speed)) state.speed = 1;
    if (state.lo >= state.hi) { state.lo = 0; state.hi = 1000; }
    for (const k of ['from', 'to']) {
        if (state[k] && !Number.isFinite(Date.parse(state[k]))) state[k] = '';
    }

    // Avoid flashing default device's sightings when URL explicitly selects a second tracker.
    let awaitingDeviceSwitch = Boolean(currentDeviceId && currentDeviceId !== archive.device_id);
    if (awaitingDeviceSwitch) {
        archive = {...archive, device_id: currentDeviceId, tag: 'Loading…', reports: []};
    }
    $('deviceName').textContent = archive.tag;
    document.title = archive.tag + ' · Live map';

    let camera = null;
    if (typeof source.c === 'string') {
        const a = source.c.split(',').map(Number);
        if (a.length === 2 && a.every(Number.isFinite) && Math.abs(a[0]) <= 180 && Math.abs(a[1]) <= 85) camera = a;
    }
    let zoom = Number.isFinite(Number(source.z)) ? clamp(Number(source.z), 1, 19) : 15;

    let visible = [];
    let selected = -1;
    let page = 0;
    let player = null;
    let playSchedule = null;
    let cachedScheduleKey = '';
    let cachedSchedule = null;
    let playCursor = 0;
    let lastFrameAt = 0;
    let scrubTime = null;
    let lastFollowPanAt = 0;
    let lastFootprintZoom = null;
    let historyController = null;
    let mapReady = false;
    let saveTimer, toastTimer, pendingCamera = null;
    const PAGE = 15;

    function toast(msg) {
        $('toast').textContent = msg;
        $('toast').hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
    }

    function save() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            const p = new URLSearchParams({v: '4'});
            if (selectedDevice()) p.set('device', selectedDevice());
            for (const [k, v] of Object.entries(state)) {
                if (k === 'theme' && v === 'light') continue;
                if (v !== '' && v !== null) p.set(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
            }
            if (mapReady && !awaitingDeviceSwitch) {
                const c = map.getCenter();
                p.set('c', c.lng.toFixed(5) + ',' + c.lat.toFixed(5));
                p.set('z', map.getZoom().toFixed(2));
            }
            history.replaceState(null, '', '#' + p.toString());
            try {
                localStorage.setItem('walk-view-v2', JSON.stringify(Object.fromEntries(p)));
                localStorage.setItem('walk-access', access);
            } catch (_) {}
        }, 130);
    }

    async function authFetch(path, options = {}) {
        let r = await fetch(path, {cache: 'no-store', ...options});
        if (r.status === 401) {
            const login = await fetch('/session', {
                method: 'POST', headers: {Authorization: 'Bearer ' + access}, signal: options.signal
            });
            if (!login.ok) throw Error('Dashboard access expired');
            r = await fetch(path, {cache: 'no-store', ...options});
        }
        return r;
    }

    const fullDate = t => new Date(t).toLocaleString();
    const clock = t => new Date(t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', second: '2-digit'});
    const shortClock = t => new Date(t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
    const ago = t => {
        const ms = typeof t === 'number' ? t : Date.parse(t);
        const minutes = Math.max(0, Math.floor((Date.now() - ms) / 60000));
        if (minutes < 1) return 'just now';
        if (minutes < 60) return `${minutes} min ago`;
        if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m ago`;
        const days = Math.floor(minutes / 1440);
        return days === 1 ? '1 day ago' : `${days} days ago`;
    };
    const compactAge = ms => {
        const mins = Math.max(0, Math.round((Date.now() - ms) / 60000));
        if (mins < 1) return 'now';
        if (mins < 60) return `${mins}m ago`;
        if (mins < 2880) return `${Math.round(mins / 60)}h ago`;
        return `${Math.round(mins / 1440)}d ago`;
    };

    function localInput(t) {
        if (!t) return '';
        const d = new Date(t);
        return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }

    function identify(r) {
        let h = 2166136261;
        for (const c of `${r.timestamp}|${r.latitude}|${r.longitude}|${r.accuracy_m}`) {
            h = Math.imul(h ^ c.charCodeAt(0), 16777619);
        }
        return (h >>> 0).toString(36);
    }

    function normalize() {
        archive.reports = archive.reports
            .map(r => ({...r, id: identify(r), time: Date.parse(r.timestamp)}))
            .sort((a, b) => a.time - b.time);
    }
    normalize();

    mapView.addPalettes(T.palettes);
    const palette = () => state.mode === 'watercolor' ? 'watercolor' : state.theme === 'dark' ? 'streetDark' : 'streetLight';
    const uiColor = t => T.color(.16 + .84 * t, palette());

    function applyAppearance() {
        const root = document.documentElement;
        root.dataset.mode = state.mode;
        root.dataset.theme = state.mode === 'watercolor' ? 'light' : state.theme;
        document.querySelector('meta[name="theme-color"]').content =
            state.mode === 'watercolor' ? '#f6efe1' : state.theme === 'dark' ? '#202831' : '#ffffff';
        mapView.remember(state.mode);
    }

    function syncMapMode() {
        for (const button of $('mapModePicker').querySelectorAll('button')) {
            button.setAttribute('aria-pressed', String(button.dataset.mapMode === state.mode));
        }
    }

    function ageProgress(r) {
        return T.visualProgress(r.time, visible[0]?.time || 0, visible.at(-1)?.time || 0);
    }

    function updateLegend(activeTime = null) {
        const table = T.palettes[palette()];
        const stops = table.filter((_, i) => i % 16 === 0);
        stops.push(table[255]);
        const grad = $('ageGradient');
        grad.style.background = 'linear-gradient(90deg,' + stops.join(',') + ')';
        const legend = $('ageLegend');
        legend.dataset.palette = palette();
        legend.dataset.oldestColor = table[0];
        legend.dataset.newestColor = table[255];
        legend.title = visible.length
            ? `${fullDate(visible[0].timestamp)} → ${fullDate(visible.at(-1).timestamp)}`
            : 'Oldest → newest in the visible time range';
        if (visible.length >= 2) {
            $('oldestLabel').textContent = compactAge(visible[0].time);
            $('newestLabel').textContent = state.window === 'all' && state.hi === 1000 ? 'Latest' : compactAge(visible.at(-1).time);
        } else {
            $('oldestLabel').textContent = 'Oldest';
            $('newestLabel').textContent = 'Newest';
        }
        const cursor = $('legendCursor');
        const t = activeTime ?? visible[selected]?.time ?? null;
        if (visible.length && t !== null) {
            const p = T.visualProgress(t, visible[0].time, visible.at(-1).time);
            cursor.hidden = false;
            grad.style.setProperty('--cursor-pct', (p * 100).toFixed(1) + '%');
            grad.style.setProperty('--cursor-color', T.color(p, palette()));
        } else {
            cursor.hidden = true;
        }
    }

    applyAppearance();
    syncMapMode();

    const last = archive.reports.at(-1);
    const initial = camera || (last ? [last.longitude, last.latitude] : [0, 20]);
    if (!camera && !last && !Number.isFinite(Number(source.z))) zoom = 1.5;

    function setSidebar(open) {
        $('sidebar').classList.toggle('open', open);
        $('scrim').classList.toggle('open', open);
        $('settingsButton').setAttribute('aria-expanded', String(open));
    }
    function closeSidebar() { setSidebar(false); }
    $('settingsButton').onclick = () => setSidebar(!$('sidebar').classList.contains('open'));
    $('closeSidebar').onclick = $('scrim').onclick = closeSidebar;

    let map;
    try {
        map = new maplibregl.Map({
            container: 'map', style: mapView.watercolor, center: initial, zoom,
            attributionControl: {compact: true}, pitch: 0, bearing: 0
        });
        map.addControl(new maplibregl.NavigationControl({showCompass: false}), 'top-right');
        map.dragRotate.disable();
        map.touchZoomRotate.disableRotation();
    } catch (e) {
        $('mapError').hidden = false;
        $('mapError').textContent = 'This browser could not start the map. Try Safari or Chrome with graphics acceleration enabled.';
        return;
    }

    map.on('styleimagemissing', e => {
        if (e.id && !map.hasImage(e.id)) {
            map.addImage(e.id, {width: 1, height: 1, data: new Uint8Array(4)});
        }
    });
    map.on('error', () => {
        if (!mapReady) {
            $('mapError').hidden = false;
            $('mapError').textContent = 'Loading map… If it stays blank, check your connection.';
        }
    });

    let firstStyle = true;
    let mapMode = 'watercolor';
    let modeRequest = 0;

    map.on('style.load', () => {
        if (firstStyle) applyPadding(false);
        mapReady = true;
        lastFootprintZoom = null;
        $('map').dataset.ready = 'true';
        $('map').dataset.mode = mapMode;
        $('mapError').hidden = true;
        installLayers();
        drawMap();
        if (pendingCamera === 'fit') fit();
        else if (pendingCamera === 'pan' && visible[selected]) pan(visible[selected]);
        else if (firstStyle && !camera && !params.has('c') && !awaitingDeviceSwitch) fit(false);
        pendingCamera = null;
        firstStyle = false;
        camera = [map.getCenter().lng, map.getCenter().lat];
        save();
    });

    async function chooseMapMode(mode) {
        if (!mapView.modes.includes(mode)) return;
        const request = ++modeRequest;
        const picker = $('mapModePicker');
        picker.setAttribute('aria-busy', String(mode === 'street' && mode !== mapMode));
        let style;
        try {
            if (mode !== mapMode) style = mode === 'street' ? await mapView.street(state.theme) : mapView.watercolor;
        } catch (_) {
            if (request === modeRequest) {
                picker.setAttribute('aria-busy', 'false');
                if (state.mode !== mapMode) {
                    state.mode = mapMode;
                    applyAppearance();
                    syncMapMode();
                    drawMap();
                    save();
                }
                toast('Street map could not load. Try again.');
            }
            return;
        }
        if (request !== modeRequest) return;
        picker.setAttribute('aria-busy', 'false');
        state.mode = mode;
        if (style) {
            mapMode = mode;
            mapReady = false;
            $('map').dataset.ready = 'false';
            hideTip();
            map.setStyle(style, {diff: false});
        }
        applyAppearance();
        syncMapMode();
        drawMap();
        drawHistogram(bounds(), true);
        renderHistory();
        save();
    }

    $('mapModePicker').onclick = event => {
        const button = event.target.closest('[data-map-mode]');
        if (button) chooseMapMode(button.dataset.mapMode);
    };
    if (state.mode === 'street') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => chooseMapMode('street'), {once: true});
        } else {
            chooseMapMode('street');
        }
    }

    map.on('moveend', save);
    map.on('zoomend', () => {
        if (!mapReady || !visible.length || !state.steps) return;
        const z = map.getZoom();
        if (lastFootprintZoom === null || Math.abs(z - lastFootprintZoom) >= 0.45) {
            refreshFootprints();
            if (activeRevealTime() !== null) applyPlaybackPaint(activeRevealTime());
        }
    });

    // The controls can move over the map while the camera keeps its place.
    const immersive = () => document.body.classList.contains('immersive');
    function chromePadding() {
        if (immersive()) return {top: 24, bottom: 24, left: 24, right: 24};
        const wide = innerWidth > 760;
        const h = document.querySelector('header');
        const top = document.querySelector('.map-top');
        const tl = document.querySelector('.timeline-card');
        const side = $('sidebar');
        const container = $('map');
        const mapW = container.clientWidth || innerWidth;
        const mapH = container.clientHeight || innerHeight;
        const pad = {
            top: Math.max(h.offsetTop + h.offsetHeight, top.offsetTop + top.offsetHeight) + 12,
            bottom: Math.max(0, innerHeight - tl.offsetTop) + 12,
            left: wide ? side.offsetLeft + side.offsetWidth + 12 : 12,
            right: wide ? 60 : 52,
        };
        const maxV = Math.max(40, mapH - 72);
        if (pad.top + pad.bottom > maxV) {
            const s = maxV / (pad.top + pad.bottom);
            pad.top = Math.floor(pad.top * s);
            pad.bottom = Math.floor(pad.bottom * s);
        }
        const maxH = Math.max(40, mapW - 72);
        if (pad.left + pad.right > maxH) {
            const s = maxH / (pad.left + pad.right);
            pad.left = Math.floor(pad.left * s);
            pad.right = Math.floor(pad.right * s);
        }
        return pad;
    }
    function applyPadding(controlsOnly) {
        const padding = chromePadding();
        document.documentElement.style.setProperty('--map-bottom', (immersive() ? 0 : Math.max(0, padding.bottom - 6)) + 'px');
        if (!controlsOnly) map.setPadding(padding);
    }
    function setImmersive(on) {
        if (on === immersive()) return;
        document.body.classList.toggle('immersive', on);
        setSidebar(false);
        $('immersive').setAttribute('aria-pressed', String(on));
        applyPadding(true);
        if (on) {
            try {
                if (!sessionStorage.getItem('gantu-map-only-hint')) {
                    toast('Tap the map, or press Esc, to bring the controls back');
                    sessionStorage.setItem('gantu-map-only-hint', '1');
                }
            } catch (_) {}
        }
    }
    let tapTimer;

    map.on('click', event => {
        clearTimeout(tapTimer);
        const hit = mapView.markerNear(map, event.point, mapView.tapRadius(event));
        const index = hit ? visible.findIndex(report => report.id === hit.properties.id) : -1;
        if (index >= 0) {
            stopPlay(false);
            scrubTime = null;
            state.follow = false;
            if (immersive()) setImmersive(false);
            select(index);
            return;
        }
        tapTimer = setTimeout(() => setImmersive(!immersive()), 250);
    });
    map.on('dblclick', () => clearTimeout(tapTimer));
    $('immersive').onclick = () => setImmersive(true);

    document.addEventListener('keydown', e => {
        if ($('deviceDialog').open) return;
        if (e.key === 'Escape') {
            if (immersive()) setImmersive(false);
            else if ($('sidebar').classList.contains('open')) closeSidebar();
            return;
        }
        const tag = e.target?.tagName;
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === ' ' && visible.length >= 2) {
            e.preventDefault();
            player ? stopPlay(false) : startPlay();
        } else if (e.key === 'ArrowLeft' && visible.length && selected > 0) {
            e.preventDefault();
            stepSighting(-1);
        } else if (e.key === 'ArrowRight' && visible.length && selected < visible.length - 1) {
            e.preventDefault();
            stepSighting(1);
        }
    });

    map.on('dragstart', () => {
        if (state.follow) {
            state.follow = false;
            syncFollow();
            save();
        }
    });

    const fc = features => ({type: 'FeatureCollection', features});
    let mapInteractionsInstalled = false;
    // Temperature from the tag's Find My status byte or Hubble packet, decoded by the server.
    function tempText(r) { return r && r.temp_c != null ? r.temp_c.toFixed(1) + ' °C' : ''; }

    let hoverTip = null;
    function showTip(f) {
        if (!f) return hideTip();
        const r = visible.find(x => x.id === f.properties?.id);
        const stepTime = Number(f.properties?.time) || r?.time;
        if (!r && !stepTime) return hideTip();
        const box = document.createElement('div');
        box.className = 'tip-body';
        const heading = document.createElement('strong');
        const temp = r ? tempText(r) : '';
        heading.textContent = temp ? `${temp} · ${clock(r ? r.timestamp : stepTime)}` : clock(r ? r.timestamp : stepTime);
        box.append(heading);
        const m = document.createElement('span');
        const dwell = Number(f.properties?.dwellMinutes) || 0;
        const parts = [ago(r ? r.timestamp : stepTime)];
        if (dwell >= 8) parts.push(`stayed ${T.shortSpan(dwell)}`);
        if (r) parts.push(`±${r.accuracy_m} m`);
        m.textContent = parts.join(' · ');
        box.append(m);
        hoverTip ??= new maplibregl.Popup({
            closeButton: false, closeOnClick: false, offset: 12, className: 'hover-tip', maxWidth: 'none'
        });
        hoverTip.setLngLat(f.geometry.coordinates).setDOMContent(box).addTo(map);
    }
    function hideTip() { hoverTip?.remove(); }

    function installLayers() {
        mapView.installTrailLayers(map, mapMode === 'watercolor', {theme: state.theme});
        if (!mapInteractionsInstalled) {
            map.on('mousemove', event => {
                if (event.originalEvent?.pointerType === 'touch') return;
                const hit = mapView.markerNear(map, event.point, 14);
                map.getCanvas().style.cursor = hit ? 'pointer' : '';
                showTip(hit);
            });
            map.getCanvas().addEventListener('mouseleave', () => {
                map.getCanvas().style.cursor = '';
                hideTip();
            });
            mapInteractionsInstalled = true;
        }
    }

    // Marauder folded-paper walker banner anchored cleanly above the active walker / latest position.
    let walkerPin = null;
    function syncWalkerBanner(walker) {
        if (!walker || !mapReady) {
            if (walkerPin) {
                walkerPin.marker.remove();
                walkerPin = null;
            }
            return;
        }
        if (!walkerPin) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'walker-banner';
            const copy = document.createElement('span');
            copy.className = 'walker-banner-copy';
            const nameEl = document.createElement('strong');
            const subEl = document.createElement('small');
            copy.append(nameEl, subEl);
            button.append(copy);
            button.addEventListener('click', event => {
                event.stopPropagation();
                clearTimeout(tapTimer);
                const idx = visible.findIndex(r => r.id === button.dataset.sighting);
                if (idx >= 0) {
                    stopPlay(false);
                    scrubTime = null;
                    state.follow = false;
                    select(idx, true);
                }
            });
            const marker = new maplibregl.Marker({element: button, anchor: 'bottom', offset: [0, -14]})
                .setLngLat([walker.longitude, walker.latitude]).addTo(map);
            walkerPin = {button, nameEl, subEl, marker};
        }
        walkerPin.button.dataset.sighting = walker.sighting.id;
        walkerPin.button.dataset.walking = String(Boolean(walker.walking));
        if (walkerPin.nameEl.textContent !== walker.name) walkerPin.nameEl.textContent = walker.name;
        if (walkerPin.subEl.textContent !== walker.subtitle) walkerPin.subEl.textContent = walker.subtitle;
        walkerPin.button.style.setProperty('--pin-ink', walker.color);
        walkerPin.button.title = fullDate(walker.sighting.timestamp);
        walkerPin.button.setAttribute('aria-label', `${walker.name}, ${walker.subtitle}`);
        walkerPin.marker.setLngLat([walker.longitude, walker.latitude]);
    }

    function activeRevealTime() {
        if (!visible.length) return null;
        if (player && playSchedule) return T.playbackAtCursor(playSchedule, playCursor).worldTime;
        return scrubTime;
    }

    function computeWalker(revealTime) {
        if (!visible.length) return null;
        const painted = mapMode === 'watercolor';
        const first = visible[0].time, last = visible.at(-1).time;
        const head = revealTime !== null
            ? T.walkerAtTime(visible, revealTime, {gap: state.gap, smooth: state.smooth, median: state.median, wavy: painted})
            : {
                longitude: (visible[selected] || visible.at(-1)).longitude,
                latitude: (visible[selected] || visible.at(-1)).latitude,
                time: (visible[selected] || visible.at(-1)).time,
                sighting: visible[selected] || visible.at(-1),
                resting: true,
            };
        if (!head) return null;
        const p = T.visualProgress(head.time, first, last);
        const temp = tempText(head.sighting);
        const subtitle = revealTime !== null
            ? `${shortClock(head.time)}${head.resting ? '' : ' · walking'}${temp ? ' · ' + temp : ''}`
            : `${ago(head.sighting.timestamp)}${temp ? ' · ' + temp : ''}`;
        return {
            name: archive.tag || 'Tracker',
            subtitle,
            longitude: head.longitude,
            latitude: head.latitude,
            time: head.time,
            sighting: head.sighting,
            color: T.color(Math.max(0.35, p), palette()),
            walking: Boolean(player && !head.resting),
        };
    }

    function refreshFootprints() {
        if (!mapReady || !map.getSource('walk-steps')) return;
        if (!state.steps || !visible.length) {
            map.getSource('walk-steps').setData(fc([]));
            return;
        }
        const z = map.getZoom();
        lastFootprintZoom = z;
        const steps = T.footprintFeatures(visible, {
            zoom: z,
            gap: state.gap,
            smooth: state.smooth,
            median: state.median,
            palette: palette(),
            wavy: mapMode === 'watercolor',
            first: visible[0].time,
            last: visible.at(-1).time,
        });
        map.getSource('walk-steps').setData(fc(steps));
    }

    // Pure GPU expressions unveil footsteps & ink at 60-120fps without rebuilding GeoJSON per frame.
    function applyPlaybackPaint(revealTime) {
        if (!mapReady || !map.getLayer('walk-footprints')) return;
        const painted = mapMode === 'watercolor';
        const baseRouteOpacity = state.steps
            ? ['*', ['coalesce', ['get', 'baseOpacity'], .72], painted ? .72 : .58]
            : ['coalesce', ['get', 'baseOpacity'], .88];

        if (revealTime === null || !visible.length) {
            map.setPaintProperty('walk-footprints', 'icon-opacity', ['coalesce', ['get', 'baseOpacity'], .88]);
            map.setPaintProperty('walk-footprints', 'icon-halo-width', painted ? 0.95 : 1.05);
            map.setPaintProperty('walk-route-line', 'line-opacity', baseRouteOpacity);
            if (map.getLayer('walk-route-wash')) {
                map.setPaintProperty('walk-route-wash', 'line-opacity', ['*', ['coalesce', ['get', 'baseOpacity'], .7], .18]);
            }
            map.setPaintProperty('walk-dots', 'circle-opacity', painted ? (state.steps ? .18 : .75) : (state.steps ? .70 : .95));
            if (map.getLayer('walk-point-wash')) {
                map.setPaintProperty('walk-point-wash', 'circle-opacity', .20);
            }
            return;
        }

        const first = visible[0].time;
        const span = Math.max(60000, visible.at(-1).time - first);
        const rel = revealTime - first;
        const fadeIn = Math.max(800, Math.min(45000, span * 0.012));
        const wake = Math.max(fadeIn * 2.5, Math.min(20 * 60000, span * 0.09));
        const settle = wake * 2.4;
        const delta = ['-', rel, ['get', 't']];

        map.setPaintProperty('walk-footprints', 'icon-opacity', [
            'min', 0.98,
            ['max', 0, [
                '*',
                ['interpolate', ['linear'], delta,
                    -1, 0,
                    0, 0,
                    fadeIn, 1.4,
                    wake, 1.22,
                    settle, 0.80
                ],
                ['coalesce', ['get', 'baseOpacity'], .84]
            ]]
        ]);
        map.setPaintProperty('walk-footprints', 'icon-halo-width', [
            'interpolate', ['linear'], delta,
            -1, 0,
            0, 1.75,
            wake, 1.15,
            settle, painted ? 0.9 : 1.0
        ]);
        map.setPaintProperty('walk-route-line', 'line-opacity', [
            'case',
            ['<=', ['get', 't1'], rel], painted ? .58 : .66,
            ['<=', ['get', 't0'], rel], painted ? .42 : .48,
            0.10
        ]);
        if (map.getLayer('walk-route-wash')) {
            map.setPaintProperty('walk-route-wash', 'line-opacity', [
                'case', ['<=', ['get', 't1'], rel], .14, .03
            ]);
        }
        map.setPaintProperty('walk-dots', 'circle-opacity', [
            'case',
            ['<=', ['get', 'relTime'], rel], painted ? (state.steps ? .22 : .80) : .82,
            0.12
        ]);
        if (map.getLayer('walk-point-wash')) {
            map.setPaintProperty('walk-point-wash', 'circle-opacity', [
                'case', ['<=', ['get', 'relTime'], rel], .20, .04
            ]);
        }
    }

    function drawMap() {
        const revealTime = activeRevealTime();
        updateLegend(revealTime);
        $('journeyMode').textContent = state.smooth ? 'Journey · median ' + state.median : 'Explore your journey';
        if (!mapReady || !map.getSource('walk-points')) return;

        const painted = mapMode === 'watercolor';
        const firstTime = visible[0]?.time || 0;
        const lastTime = visible.at(-1)?.time || 0;
        const marks = mapView.trailMarks(visible, state.gap);

        map.getSource('walk-points').setData(fc(visible.map(r => ({
            type: 'Feature',
            properties: {
                id: r.id,
                time: r.time,
                relTime: r.time - firstTime,
                color: T.color(ageProgress(r), palette()),
                ...marks.get(r.id),
            },
            geometry: {type: 'Point', coordinates: [r.longitude, r.latitude]}
        }))));

        const walker = computeWalker(revealTime);
        map.getSource('walk-latest').setData(fc(walker ? [{
            type: 'Feature',
            properties: {color: walker.color},
            geometry: {type: 'Point', coordinates: [walker.longitude, walker.latitude]}
        }] : []));

        const route = state.route ? T.routeFeatures(visible, {
            gap: state.gap, smooth: state.smooth, median: state.median,
            palette: palette(), recency: true, first: firstTime, last: lastTime,
        }) : [];
        map.getSource('walk-route').setData(fc(painted ? mapView.wavyRoutes(route) : route));

        refreshFootprints();

        const r = visible[selected];
        const accTarget = revealTime !== null && walker && r
            ? {...r, longitude: walker.longitude, latitude: walker.latitude} : r;
        const accColor = r ? T.color(Math.max(0.28, ageProgress(r)), palette()) : T.color(1, palette());
        const acc = accTarget && state.circle ? mapView.accuracy(accTarget, accColor, painted) : [];
        map.getSource('walk-accuracy').setData(fc(acc));

        const selectedPoint = ['==', ['get', 'id'], r?.id || ''];
        map.setLayoutProperty('walk-footprints', 'visibility', state.steps ? 'visible' : 'none');
        map.setPaintProperty('walk-footprints', 'icon-halo-color',
            painted ? '#fbf5e9' : (state.theme === 'dark' ? '#1b232c' : '#ffffff'));

        if (map.getLayer('walk-point-wash')) {
            map.setLayoutProperty('walk-point-wash', 'visibility', state.points ? 'visible' : 'none');
        }
        if (map.getLayer('walk-waypoint')) {
            map.setLayoutProperty('walk-waypoint', 'visibility', (state.points || state.steps) && !player ? 'visible' : 'none');
            map.setFilter('walk-waypoint', selectedPoint);
        }

        map.setLayoutProperty('walk-dots', 'visibility', state.points ? 'visible' : 'none');
        map.setPaintProperty('walk-dots', 'circle-stroke-opacity', painted ? (state.steps ? .26 : .85) : 1);
        map.setPaintProperty('walk-dots', 'circle-radius', [
            'case', selectedPoint, 6.5, state.steps ? 2.8 : 4.2
        ]);
        map.setPaintProperty('walk-dots', 'circle-stroke-color', [
            'case', selectedPoint,
            state.mode === 'street' && state.theme === 'dark' ? '#ddf0fc' : '#28334c',
            painted ? '#fbf4e7' : '#ffffff'
        ]);
        map.setPaintProperty('walk-dots', 'circle-stroke-width', ['case', selectedPoint, 2, 1]);

        applyPlaybackPaint(revealTime);
        syncWalkerBanner(walker);
        $('map').dataset.smoothing = String(state.smooth);
        $('map').dataset.palette = palette();
        $('map').dataset.footsteps = String(state.steps);
    }

    function fit(animate = true) {
        if (!visible.length) return;
        if (!mapReady) { pendingCamera = 'fit'; return; }
        // Sync base chrome padding first; MapLibre adds fitBounds padding on top of transform.padding.
        applyPadding(false);
        const base = chromePadding();
        const container = $('map');
        const availW = Math.max(40, (container.clientWidth || innerWidth) - base.left - base.right);
        const availH = Math.max(40, (container.clientHeight || innerHeight) - base.top - base.bottom);
        const margin = {
            top: Math.min(48, Math.floor(availH * 0.22)),
            bottom: Math.min(24, Math.floor(availH * 0.14)),
            left: Math.min(34, Math.floor(availW * 0.16)),
            right: Math.min(34, Math.floor(availW * 0.16)),
        };
        const b = new maplibregl.LngLatBounds();
        visible.forEach(r => b.extend([r.longitude, r.latitude]));
        map.fitBounds(b, {
            padding: margin,
            maxZoom: mapMode === 'watercolor' ? 16.4 : 17,
            duration: animate ? 600 : 0,
        });
    }

    function bounds() {
        const data = archive.reports, t = Date.now();
        let start = data[0]?.time || t - 3600000;
        let end = Math.max(start + 1, data.at(-1)?.time || t);
        if (['15', '60', '180', '10080'].includes(state.window)) {
            end = t;
            start = t - Number(state.window) * 60000;
        } else if (state.window === 'today') {
            const d = new Date();
            d.setHours(0, 0, 0, 0);
            start = +d;
            end = t;
        } else if (state.window === 'custom') {
            start = state.from ? Date.parse(state.from) : start;
            end = state.to ? Date.parse(state.to) : end;
        }
        if (end <= start) end = start + 1;
        return {
            start, end,
            from: start + (end - start) * state.lo / 1000,
            to: start + (end - start) * state.hi / 1000,
        };
    }

    function syncFollow() { $('follow').setAttribute('aria-pressed', String(state.follow)); }
    function syncLoop() { $('loopPlay').setAttribute('aria-pressed', String(state.loop)); }

    function syncPlayheadUI(activeTime = null) {
        const head = $('histogramPlayhead');
        const b = bounds();
        const t = activeTime ?? visible[selected]?.time ?? null;
        if (!visible.length || t === null || b.end <= b.start) {
            head.hidden = true;
            return;
        }
        const pct = clamp((t - b.start) / (b.end - b.start) * 100, 0, 100);
        head.hidden = false;
        head.style.setProperty('--playhead-pct', pct.toFixed(2) + '%');
    }

    function syncControls() {
        for (const k of ['accuracy', 'gap', 'speed', 'median']) $(k).value = String(state[k]);
        for (const [id, key] of [
            ['footsteps', 'steps'], ['route', 'route'], ['uncertainty', 'circle'],
            ['smooth', 'smooth'], ['points', 'points']
        ]) {
            $(id).checked = state[key];
        }
        if (document.activeElement !== $('windowStart')) $('windowStart').value = state.lo;
        if (document.activeElement !== $('windowEnd')) $('windowEnd').value = state.hi;
        const tr = $('timeRange'), b = bounds();
        tr.style.setProperty('--lo', state.lo / 10 + '%');
        tr.style.setProperty('--hi', state.hi / 10 + '%');
        $('windowStart').style.zIndex = state.lo > 500 ? '3' : '1';
        $('windowEnd').style.zIndex = '2';
        $('windowStart').setAttribute('aria-valuetext', fullDate(b.from));
        $('windowEnd').setAttribute('aria-valuetext', fullDate(b.to));
        $('startTime').textContent = new Date(b.from).toLocaleString([], {
            month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });
        $('endTime').textContent = new Date(b.to).toLocaleString([], {
            month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });
        syncMapMode();
        $('median').disabled = !state.smooth;
        if (document.activeElement !== $('from')) $('from').value = localInput(state.from);
        if (document.activeElement !== $('to')) $('to').value = localInput(state.to);
        document.querySelectorAll('[data-window]').forEach(btn => {
            const on = btn.dataset.window === state.window;
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-pressed', String(on));
        });
        syncFollow();
        syncLoop();
    }

    function currentSchedule() {
        const key = `${archive.device_id}|${visible.length}|${visible[0]?.id || ''}|${visible.at(-1)?.id || ''}|${state.gap}`;
        if (key !== cachedScheduleKey || !cachedSchedule) {
            cachedScheduleKey = key;
            cachedSchedule = T.buildPlaybackSchedule(visible, {gap: state.gap});
        }
        return cachedSchedule;
    }

    function render({refit = false, newData = false, keepPage = false} = {}) {
        const b = bounds();
        const max = state.accuracy === 'all' ? Infinity : Number(state.accuracy);
        visible = archive.reports.filter(r => r.time >= b.from && r.time <= b.to && r.accuracy_m <= max);

        if (visible.length < 2 && player) stopPlay(true);
        else if (player) playSchedule = currentSchedule();

        selected = state.follow && newData && !player ? visible.length - 1 : visible.findIndex(r => r.id === state.at);
        if (selected < 0) selected = visible.length - 1;
        if (visible[selected]) state.at = visible[selected].id;
        if (selected >= visible.length - 1 && !player) scrubTime = null;

        const maxPage = Math.max(0, Math.ceil(visible.length / PAGE) - 1);
        page = keepPage ? clamp(page, 0, maxPage) : 0;

        $('count').textContent = awaitingDeviceSwitch ? '—' : visible.length;
        $('total').textContent = awaitingDeviceSwitch ? '—' : archive.reports.length;
        $('historyCount').textContent = awaitingDeviceSwitch ? '' : visible.length + (visible.length === 1 ? ' reading' : ' readings');

        const hasSightings = Boolean(archive.reports.length);
        $('empty').hidden = Boolean(awaitingDeviceSwitch || visible.length);
        $('emptyTitle').textContent = hasSightings ? 'No sightings in this window' : 'No sightings yet';
        $('emptyDescription').textContent = hasSightings
            ? 'Try All history or widen the time range.'
            : 'Sightings appear here after the network reports this tag.';
        $('emptyAll').hidden = !hasSightings || (state.window === 'all' && state.lo === 0 && state.hi === 1000 && state.accuracy === 'all');
        $('fit').disabled = !visible.length;
        $('latest').disabled = !hasSightings;

        const tl = $('timeline');
        tl.min = 0;
        tl.max = visible.length > 1 ? visible.length - 1 : 1;
        tl.disabled = !visible.length;
        if (!player && document.activeElement !== tl) {
            tl.value = visible.length <= 1 ? (visible.length ? 1 : 0) : Math.max(0, selected);
        }

        syncControls();
        drawHistogram(b);
        selectionDetails();
        renderHistory();
        if (mapReady && !immersive()) applyPadding(false);
        drawMap();
        if (refit) fit();
        else if (newData && state.follow && !player && visible[selected]) pan(visible[selected]);
        save();
    }

    function formatRangeLabel(b) {
        if (state.window === 'all' && state.lo === 0 && state.hi === 1000) return 'All history';
        const dFrom = new Date(b.from), dTo = new Date(b.to);
        const sameDay = dFrom.toDateString() === dTo.toDateString();
        const startStr = `${dFrom.toLocaleDateString([], {month: 'short', day: 'numeric'})} ${shortClock(b.from)}`;
        const endStr = sameDay
            ? shortClock(b.to)
            : `${dTo.toLocaleDateString([], {month: 'short', day: 'numeric'})} ${shortClock(b.to)}`;
        return `${startStr} – ${endStr}`;
    }

    function selectionDetails(liveSnap = null) {
        const r = visible[selected];
        const tl = $('timeline');
        if (!liveSnap && document.activeElement !== tl) {
            tl.value = visible.length <= 1 ? (visible.length ? 1 : 0) : Math.max(0, selected);
        }
        $('previous').disabled = selected <= 0;
        $('next').disabled = selected < 0 || selected >= visible.length - 1;
        $('play').disabled = visible.length < 2;
        $('loopPlay').disabled = visible.length < 2;
        $('position').textContent = visible.length ? `${selected + 1} / ${visible.length}` : '0 / 0';

        const badge = $('chapterBadge');
        const playNote = $('playbackNote');
        if (liveSnap?.isGap) {
            const jumpText = `↷ +${T.shortSpan(liveSnap.gapMs / 60000)} later`;
            badge.textContent = jumpText;
            badge.hidden = false;
            playNote.textContent = jumpText;
            playNote.hidden = false;
        } else if (player) {
            badge.textContent = `Playing · ${state.speed}×`;
            badge.hidden = false;
            playNote.textContent = `${state.speed}×`;
            playNote.hidden = false;
        } else {
            badge.textContent = '';
            badge.hidden = true;
            playNote.textContent = '';
            playNote.hidden = true;
        }

        $('observationLabel').textContent = !r ? 'Observation'
            : player ? 'Replaying journey'
            : selected === visible.length - 1 ? 'Latest in this view' : 'Selected observation';

        const displayTime = liveSnap ? liveSnap.worldTime : r?.timestamp;
        $('selectedTime').textContent = r ? clock(displayTime) : (awaitingDeviceSwitch ? 'Loading…' : 'No sightings');
        $('selectedMeta').textContent = r
            ? `${new Date(displayTime).toLocaleDateString()} · ${ago(displayTime)} · ±${r.accuracy_m} m${r.temp_c != null ? ' · ' + tempText(r) : ''}`
            : (awaitingDeviceSwitch ? 'Fetching tracker history…' : 'Widen the time window to see saved readings');
        $('coordinates').textContent = r ? `${r.latitude.toFixed(6)}, ${r.longitude.toFixed(6)}` : '';

        const latest = archive.reports.at(-1);
        $('deviceAge').textContent = latest ? 'Last seen ' + ago(latest.timestamp) : 'No sightings yet';
        $('checked').textContent = archive.checked_at ? 'Fetched ' + clock(archive.checked_at) : 'Waiting for first fetch';
        const b = bounds();
        $('rangeLabel').textContent = formatRangeLabel(b);
        syncPlayheadUI(liveSnap ? liveSnap.worldTime : (scrubTime ?? r?.time ?? null));
    }

    function pan(r, duration = 350) {
        if (mapReady) map.easeTo({center: [r.longitude, r.latitude], duration});
        else pendingCamera = 'pan';
    }

    function softFollowWalker(lng, lat, force = false) {
        if (!mapReady || !state.follow) return;
        const now = performance.now();
        if (!force && now - lastFollowPanAt < 340) return;
        const pt = map.project([lng, lat]);
        const pad = chromePadding();
        const w = $('map').clientWidth || innerWidth;
        const h = $('map').clientHeight || innerHeight;
        const safeW = Math.max(80, w - pad.left - pad.right);
        const safeH = Math.max(80, h - pad.top - pad.bottom);
        const marginX = safeW * 0.24;
        const marginY = safeH * 0.24;
        const outside = pt.x < pad.left + marginX || pt.x > w - pad.right - marginX ||
            pt.y < pad.top + marginY || pt.y > h - pad.bottom - marginY;
        if (force || outside) {
            lastFollowPanAt = now;
            map.easeTo({center: [lng, lat], duration: force ? 500 : 400, easing: t => 1 - Math.pow(1 - t, 2.4)});
        }
    }

    function select(i, move = false) {
        if (!visible.length) return;
        selected = clamp(i, 0, visible.length - 1);
        state.at = visible[selected].id;
        syncFollow();
        selectionDetails();
        drawMap();
        page = Math.floor((visible.length - 1 - selected) / PAGE);
        renderHistory();
        if (move) pan(visible[selected]);
        save();
    }

    function stepSighting(delta) {
        stopPlay(false);
        if (!visible.length) return;
        state.follow = false;
        const nextIdx = clamp(selected + delta, 0, visible.length - 1);
        scrubTime = nextIdx < visible.length - 1 ? visible[nextIdx].time : null;
        select(nextIdx, true);
    }

    let histogramSig = '';
    function drawHistogram(b, forceColors = false) {
        const host = $('histogram');
        const sig = `${archive.device_id}|${archive.reports.length}|${b.start}|${b.end}|${palette()}`;
        if (forceColors || sig !== histogramSig || host.children.length !== 40) {
            histogramSig = sig;
            const bins = Array(40).fill(0);
            for (const r of archive.reports) {
                if (r.time < b.start || r.time > b.end) continue;
                bins[clamp(Math.floor((r.time - b.start) / (b.end - b.start) * 40), 0, 39)]++;
            }
            const max = Math.max(1, ...bins);
            host.replaceChildren(...bins.map((n, i) => {
                const d = document.createElement('div');
                d.style.height = Math.max(2, n / max * 25) + 'px';
                d.style.background = uiColor((i + .5) / 40);
                d.style.boxShadow = '0 0 0 1px #ffffff10';
                d.title = n + (n === 1 ? ' saved sighting' : ' saved sightings');
                return d;
            }));
        }
        const kids = host.children;
        for (let i = 0; i < kids.length; i++) {
            const pos = (i + .5) / 40;
            const inWin = pos >= state.lo / 1000 && pos <= state.hi / 1000;
            kids[i].style.opacity = inWin ? '1' : '.18';
            kids[i].className = inWin ? 'in-window' : '';
        }
        syncPlayheadUI();
    }

    function renderHistory() {
        const len = visible.length;
        const start = page * PAGE;
        const end = Math.min(len, start + PAGE);
        const rows = [];
        for (let pos = start; pos < end; pos++) {
            const idx = len - 1 - pos;
            const r = visible[idx];
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'history-row' + (r.id === state.at ? ' active' : '');
            b.style.setProperty('--age-color', uiColor(ageProgress(r)));
            const a = document.createElement('span');
            const c = document.createElement('span');
            a.textContent = new Date(r.timestamp).toLocaleString([], {
                month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'
            });
            c.textContent = (r.temp_c != null ? tempText(r) + ' · ' : '') + '± ' + r.accuracy_m + ' m';
            b.append(a, c);
            b.onclick = () => {
                stopPlay(false);
                scrubTime = null;
                state.follow = false;
                select(idx, true);
                if (innerWidth <= 760) closeSidebar();
            };
            rows.push(b);
        }
        $('historyList').replaceChildren(...rows);
        $('older').disabled = start + PAGE >= len;
        $('newer').disabled = page === 0;
        $('pageLabel').textContent = len ? `${start + 1}–${end} / ${len}` : 'No readings';
    }

    $('older').onclick = () => {
        const maxPage = Math.max(0, Math.ceil(visible.length / PAGE) - 1);
        if (page < maxPage) { page++; renderHistory(); }
    };
    $('newer').onclick = () => {
        if (page > 0) { page--; renderHistory(); }
    };

    function setPlayButton(playing) {
        $('play').textContent = playing ? 'Ⅱ' : '▶';
        $('play').setAttribute('aria-label', playing ? 'Pause history' : 'Play history');
        $('play').title = (playing ? 'Pause history' : 'Play history') + ' (Space)';
    }

    function applyLivePlaybackFrame(snap, forceCamera = false) {
        const prevSelected = selected;
        selected = clamp(snap.nearestIndex, 0, visible.length - 1);
        if (visible[selected]) state.at = visible[selected].id;
        if (document.activeElement !== $('timeline')) {
            $('timeline').value = snap.floatIndex.toFixed(3);
        }

        updateLegend(snap.worldTime);
        selectionDetails(snap);
        if (selected !== prevSelected) {
            page = Math.floor((visible.length - 1 - selected) / PAGE);
            renderHistory();
        }

        if (mapReady && map.getSource('walk-points')) {
            const painted = mapMode === 'watercolor';
            const walker = computeWalker(snap.worldTime);
            if (walker) {
                map.getSource('walk-latest').setData(fc([{
                    type: 'Feature',
                    properties: {color: walker.color},
                    geometry: {type: 'Point', coordinates: [walker.longitude, walker.latitude]}
                }]));
                if (state.circle && visible[selected]) {
                    const accTarget = {...visible[selected], longitude: walker.longitude, latitude: walker.latitude};
                    const accColor = T.color(Math.max(0.28, ageProgress(visible[selected])), palette());
                    map.getSource('walk-accuracy').setData(fc(mapView.accuracy(accTarget, accColor, painted)));
                }
            }
            if (selected !== prevSelected) {
                const selectedPoint = ['==', ['get', 'id'], visible[selected]?.id || ''];
                map.setPaintProperty('walk-dots', 'circle-radius', [
                    'case', selectedPoint, 6.5, state.steps ? 2.8 : 4.2
                ]);
                map.setPaintProperty('walk-dots', 'circle-stroke-color', [
                    'case', selectedPoint,
                    state.mode === 'street' && state.theme === 'dark' ? '#ddf0fc' : '#28334c',
                    painted ? '#fbf4e7' : '#ffffff'
                ]);
                map.setPaintProperty('walk-dots', 'circle-stroke-width', ['case', selectedPoint, 2, 1]);
            }
            if (map.getLayer('walk-waypoint')) {
                map.setLayoutProperty('walk-waypoint', 'visibility', 'none');
            }
            applyPlaybackPaint(snap.worldTime);
            syncWalkerBanner(walker);
            if (state.follow && walker) {
                softFollowWalker(walker.longitude, walker.latitude, forceCamera);
            }
        }
    }

    function stopPlay(restoreFull = false) {
        if (player) cancelAnimationFrame(player);
        player = null;
        lastFrameAt = 0;
        if (restoreFull || selected >= visible.length - 1) scrubTime = null;
        setPlayButton(false);
        selectionDetails();
        if (mapReady && map.getSource('walk-points')) drawMap();
        save();
    }

    function tickPlay(now) {
        if (!player) return;
        if (visible.length < 2 || !playSchedule || playSchedule.totalMs <= 0) {
            stopPlay(true);
            return;
        }
        const dt = lastFrameAt ? Math.min(64, Math.max(0, now - lastFrameAt)) : 16;
        lastFrameAt = now;
        playCursor += dt * state.speed;

        if (playCursor >= playSchedule.totalMs) {
            if (state.loop) {
                playCursor = playCursor % playSchedule.totalMs;
                const snap = T.playbackAtCursor(playSchedule, playCursor);
                scrubTime = snap.worldTime;
                applyLivePlaybackFrame(snap, true);
                player = requestAnimationFrame(tickPlay);
                return;
            }
            playCursor = playSchedule.totalMs;
            selected = visible.length - 1;
            if (visible[selected]) state.at = visible[selected].id;
            scrubTime = null;
            stopPlay(true);
            return;
        }

        const snap = T.playbackAtCursor(playSchedule, playCursor);
        scrubTime = snap.worldTime;
        applyLivePlaybackFrame(snap, snap.isGap && snap.gapProgress > 0.86);
        player = requestAnimationFrame(tickPlay);
    }

    function startPlay() {
        if (visible.length < 2) return;
        playSchedule = currentSchedule();
        const restarting = selected >= visible.length - 1 || (scrubTime === null && selected <= 0);
        const startIndex = selected >= visible.length - 1 ? 0 : Math.max(0, selected);
        playCursor = restarting && selected >= visible.length - 1
            ? 0 : T.scheduleCursorForIndex(playSchedule, Number($('timeline').value) || startIndex);
        if (playCursor >= playSchedule.totalMs - 10) playCursor = 0;

        const initialSnap = T.playbackAtCursor(playSchedule, playCursor);
        scrubTime = initialSnap.worldTime;
        lastFrameAt = 0;
        state.follow = true;
        syncFollow();
        setPlayButton(true);
        drawMap();
        applyLivePlaybackFrame(initialSnap, true);
        player = requestAnimationFrame(tickPlay);
    }

    function setWindow(value) {
        stopPlay(true);
        state.window = value;
        state.lo = 0;
        state.hi = 1000;
        state.from = state.to = '';
        render({refit: true});
    }

    $('presets').onclick = e => {
        const v = e.target.closest('[data-window]')?.dataset.window;
        if (v) setWindow(v);
    };
    $('resetWindow').onclick = () => setWindow('all');
    $('emptyAll').onclick = () => {
        state.accuracy = 'all';
        setWindow('all');
    };

    function applyCustomDates() {
        const a = $('from').value, b = $('to').value;
        if (!a && !b) {
            setWindow('all');
            return;
        }
        if (a && b && new Date(a) > new Date(b)) {
            toast('Start must be before end');
            return;
        }
        stopPlay(true);
        state.window = 'custom';
        state.from = a ? new Date(a).toISOString() : '';
        state.to = b ? new Date(+new Date(b) + 59999).toISOString() : '';
        state.lo = 0;
        state.hi = 1000;
        render({refit: true});
    }
    $('applyDates').onclick = applyCustomDates;
    for (const id of ['from', 'to']) {
        $(id).addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault();
                applyCustomDates();
            }
        });
    }

    $('footsteps').onchange = () => { state.steps = $('footsteps').checked; drawMap(); save(); };
    $('smooth').onchange = () => { state.smooth = $('smooth').checked; $('median').disabled = !state.smooth; drawMap(); save(); };
    $('median').onchange = () => { state.median = Number($('median').value); drawMap(); save(); };
    $('points').onchange = () => { state.points = $('points').checked; drawMap(); save(); };

    // Keep whichever range thumb is closer to pointer on top so overlapped handles never jam.
    $('timeRange').addEventListener('pointermove', e => {
        if (e.buttons !== 0) return;
        const box = $('timeRange').getBoundingClientRect();
        if (!box.width) return;
        const v = clamp((e.clientX - box.left) / box.width * 1000, 0, 1000);
        const pickStart = Math.abs(v - state.lo) <= Math.abs(v - state.hi);
        $('windowStart').style.zIndex = pickStart ? '3' : '1';
        $('windowEnd').style.zIndex = pickStart ? '1' : '3';
    });

    $('timeRange').addEventListener('pointerdown', e => {
        if (e.target.tagName === 'INPUT') return;
        const box = $('timeRange').getBoundingClientRect();
        const v = clamp(Math.round((e.clientX - box.left) / box.width * 1000), 0, 1000);
        if (Math.abs(v - state.lo) <= Math.abs(v - state.hi)) {
            state.lo = Math.min(v, state.hi - 1);
            $('windowStart').focus();
        } else {
            state.hi = Math.max(v, state.lo + 1);
            $('windowEnd').focus();
        }
        state.follow = false;
        stopPlay(true);
        render();
    });

    $('windowStart').oninput = e => {
        state.lo = Math.min(Number(e.target.value), state.hi - 1);
        state.follow = false;
        if (player) stopPlay(true);
        render();
    };
    $('windowEnd').oninput = e => {
        state.hi = Math.max(Number(e.target.value), state.lo + 1);
        state.follow = false;
        if (player) stopPlay(true);
        render();
    };

    for (const id of ['accuracy', 'gap']) {
        $(id).onchange = () => {
            state[id] = id === 'gap' ? Number($(id).value) : $(id).value;
            render();
        };
    }
    $('route').onchange = () => { state.route = $('route').checked; drawMap(); save(); };
    $('uncertainty').onchange = () => { state.circle = $('uncertainty').checked; drawMap(); save(); };

    $('timeline').oninput = e => {
        if (player) {
            cancelAnimationFrame(player);
            player = null;
            setPlayButton(false);
        }
        if (!visible.length) return;
        state.follow = false;
        syncFollow();
        const rawVal = clamp(Number(e.target.value), 0, Math.max(0, visible.length - 1));
        if (visible.length >= 2) {
            const sched = currentSchedule();
            const cursor = T.scheduleCursorForIndex(sched, rawVal);
            const snap = T.playbackAtCursor(sched, cursor);
            scrubTime = rawVal >= visible.length - 1.001 ? null : snap.worldTime;
            applyLivePlaybackFrame({...snap, isGap: false});
            const walker = computeWalker(scrubTime);
            if (walker && mapReady) {
                map.easeTo({center: [walker.longitude, walker.latitude], duration: 120});
            }
            save();
        } else {
            scrubTime = null;
            select(0, true);
        }
    };

    $('previous').onclick = () => stepSighting(-1);
    $('next').onclick = () => stepSighting(1);
    $('play').onclick = () => (player ? stopPlay(false) : startPlay());
    $('loopPlay').onclick = () => {
        state.loop = !state.loop;
        syncLoop();
        save();
    };
    $('speed').onchange = () => {
        state.speed = Number($('speed').value);
        if (player) selectionDetails();
        save();
    };
    $('fit').onclick = () => fit();
    $('latest').onclick = () => {
        stopPlay(true);
        scrubTime = null;
        state.follow = true;
        const latestOverall = archive.reports.at(-1);
        const latestHidden = latestOverall && (!visible.length || visible.at(-1).id !== latestOverall.id);
        if (latestHidden) {
            state.hi = 1000;
            if (state.window !== 'all') state.window = 'all';
            if (state.accuracy !== 'all' && latestOverall.accuracy_m > Number(state.accuracy)) state.accuracy = 'all';
            render({newData: true});
        }
        if (visible.length) select(visible.length - 1, true);
    };
    $('follow').onclick = () => {
        state.follow = !state.follow;
        syncFollow();
        if (state.follow) {
            if (player && playSchedule) {
                const snap = T.playbackAtCursor(playSchedule, playCursor);
                const walker = computeWalker(snap.worldTime);
                if (walker) softFollowWalker(walker.longitude, walker.latitude, true);
            } else if (visible.length) {
                scrubTime = null;
                select(visible.length - 1, true);
            }
        }
        save();
    };

    async function copy(text, message) {
        try {
            await navigator.clipboard.writeText(text);
            toast(message);
        } catch (_) {
            prompt('Copy this private value:', text);
        }
    }
    $('share').onclick = () => {
        save();
        setTimeout(() => copy(
            location.href,
            'Link to this view copied. It holds no access code: whoever opens it signs in first.'
        ), 180);
    };
    $('copyKey').onclick = () => copy(access, 'Dashboard access code copied');

    function download(name, text, type) {
        const u = URL.createObjectURL(new Blob([text], {type}));
        const a = document.createElement('a');
        a.href = u;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(u), 1000);
    }
    function csvCell(val) {
        const text = String(val ?? '');
        return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
    }
    $('csv').onclick = () => download(
        'gantu-history.csv',
        'timestamp,latitude,longitude,accuracy_m,temp_c\n' +
            visible.map(r => [r.timestamp, r.latitude, r.longitude, r.accuracy_m, r.temp_c ?? ''].map(csvCell).join(',')).join('\n'),
        'text/csv'
    );
    $('geo').onclick = () => download(
        'gantu-history.geojson',
        JSON.stringify(fc(visible.map(r => ({
            type: 'Feature',
            properties: {
                observed_at: r.timestamp,
                accuracy_m: r.accuracy_m,
                ...(r.temp_c != null ? {temp_c: r.temp_c} : {}),
            },
            geometry: {type: 'Point', coordinates: [r.longitude, r.latitude]}
        }))), null, 2),
        'application/geo+json'
    );

    function historySignature() {
        return JSON.stringify(archive.reports.map(r => [r.id, r.temp_c]));
    }
    let version = historySignature();

    function updateStatus() {
        const c = archive.collector || {};
        const latest = archive.reports.at(-1);
        $('status').className = 'status-pill';
        if (c.state === 'ok') {
            $('status').textContent = archive.provider === 'hubble' ? 'Hubble connected' : 'Live · 1 min';
            $('status').title = 'Next check: ' + (c.next_poll_at ? fullDate(c.next_poll_at) : 'pending');
        } else if (c.state === 'polling') {
            $('status').textContent = 'Checking…';
        } else if (c.state === 'needs_login') {
            $('status').textContent = 'Sign-in needed';
            $('status').classList.add('error');
        } else if (c.state === 'backoff') {
            $('status').textContent = 'Retry pending';
            $('status').classList.add('warn');
            $('status').title = 'Retry at ' + fullDate(c.next_poll_at);
        } else {
            $('status').textContent = (c.state || 'Connecting').replaceAll('_', ' ');
        }
        if (latest) $('deviceAge').textContent = 'Last seen ' + ago(latest.timestamp);
        if (!player) selectionDetails();
    }

    async function refresh() {
        if (historyController) return;
        const controller = new AbortController();
        historyController = controller;
        const targetId = selectedDevice();
        try {
            const r = await authFetch(
                targetId ? '/api/history?device=' + encodeURIComponent(targetId) : '/api/history',
                {signal: controller.signal}
            );
            if (!r.ok) throw Error('Connection unavailable');
            const nextArchive = await r.json();
            if (historyController !== controller) return;
            const switched = awaitingDeviceSwitch || archive.device_id !== nextArchive.device_id;
            awaitingDeviceSwitch = false;
            archive = nextArchive;
            currentDeviceId = archive.device_id || currentDeviceId;
            $('deviceName').textContent = archive.tag;
            document.title = archive.tag + ' · Live map';
            normalize();
            const next = historySignature();
            const changed = switched || next !== version;
            version = next;
            if (changed) render({newData: true, refit: switched, keepPage: !switched});
            updateStatus();
        } catch (e) {
            if (historyController !== controller) return;
            $('status').textContent = 'Disconnected';
            $('status').className = 'status-pill error';
        } finally {
            if (historyController === controller) historyController = null;
        }
    }

    function activateDevice(id) {
        if (!id || id === currentDeviceId && !awaitingDeviceSwitch) return;
        historyController?.abort();
        historyController = null;
        stopPlay(true);
        hideTip();
        map.stop();
        scrubTime = null;
        currentDeviceId = id;
        awaitingDeviceSwitch = true;
        state.at = '';
        state.lo = 0;
        state.hi = 1000;
        archive = {device_id: id, tag: 'Loading…', reports: []};
        $('deviceName').textContent = archive.tag;
        if (innerWidth <= 760) closeSidebar();
        render();
        refresh();
    }

    document.addEventListener('gantu:switch-device', e => activateDevice(e.detail?.id));

    let registration;
    async function preparePush() {
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
        registration = await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
        const existing = await registration.pushManager.getSubscription();
        if (existing) {
            $('pushstatus').textContent = 'Notifications are enabled on this device.';
            $('testpush').hidden = false;
            $('pushbutton').textContent = 'Notifications enabled';
            await authFetch('/api/subscribe', {
                method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(existing)
            });
        }
    }

    function bytes(s) {
        return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    }

    $('pushbutton').onclick = async () => {
        try {
            if (/iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone && !matchMedia('(display-mode: standalone)').matches) {
                $('pushstatus').textContent = 'Safari → Share → Add to Home Screen. Open Gantumoote from your Home Screen, then enable notifications.';
                return;
            }
            if (!registration) await preparePush();
            if (!registration) throw Error('Push is unavailable in this browser');
            if (await Notification.requestPermission() !== 'granted') throw Error('Notification permission was not granted');
            const cfg = await (await authFetch('/api/push-config')).json();
            const existing = await registration.pushManager.getSubscription();
            const sub = existing || await registration.pushManager.subscribe({
                userVisibleOnly: true, applicationServerKey: bytes(cfg.public_key)
            });
            const r = await authFetch('/api/subscribe', {
                method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(sub)
            });
            if (!r.ok) throw Error('Could not save subscription');
            $('pushstatus').textContent = 'Enabled. New collected sightings will notify this device.';
            $('pushbutton').textContent = 'Notifications enabled';
            $('testpush').hidden = false;
        } catch (e) {
            $('pushstatus').textContent = e.message;
        }
    };
    $('testpush').onclick = async () => {
        const r = await authFetch('/api/test-push', {method: 'POST'});
        toast(r.ok ? 'Test notification sent' : 'Could not deliver a test notification');
    };

    render();
    updateStatus();
    preparePush().catch(() => {});
    refresh();
    setInterval(refresh, 10000);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            lastFrameAt = 0;
            refresh();
        }
    });
    window.addEventListener('resize', () => { map.resize(); applyPadding(false); });
    window.addEventListener('hashchange', () => {
        const nextDev = new URLSearchParams(location.hash.slice(1)).get('device');
        if (nextDev && nextDev !== currentDeviceId) activateDevice(nextDev);
    });
})();
