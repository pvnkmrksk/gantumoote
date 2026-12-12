(() => {
    'use strict';

    const $ = id => document.getElementById(id);
    const boot = window.WALK_BOOT;
    const ASSET_BASE = window.GANTU_ASSET_BASE || '/assets/';
    const T = window.WalkTrajectory;
    const mapView = window.GantuMapView;
    let archive = boot.history;
    $('deviceName').textContent = archive.tag;
    document.title = archive.tag + ' · Live map';

    const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
    const defaults = {
        window: 'all', from: '', to: '', accuracy: 'all', maxSpeed: '150', gap: 30,
        theme: 'light', mode: mapView.saved(), smooth: false, median: 5,
        steps: true, points: true, route: true, circle: true,
        follow: true, trails: false, loop: false, lo: 0, hi: 1000, speed: 1, at: ''
    };

    const params = new URLSearchParams(location.hash.slice(1));
    const initialTracker = params.get('device') || archive.device_id;
    let trackerId = archive.device_id;
    const histories = new Map();
    const staleHistories = new Set();
    const historyCacheSize = 24;
    let inventoryVersions = new Map();
    let historyRequest = null;
    let backgroundHistory = null;
    let trackerLoadState = '';

    if (initialTracker && !params.has('device')) {
        params.set('device', initialTracker);
        history.replaceState(history.state, '', '#' + params.toString());
    }

    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('walk-view-v2') || '{}'); } catch (_) {}
    const hasViewParams = [...Object.keys(defaults), 'c', 'z'].some(k => params.has(k));
    const source = hasViewParams ? Object.fromEntries(params) : {...saved, ...Object.fromEntries(params)};
    let access = boot.access;
    if (params.has('access')) {
        params.delete('access');
        history.replaceState(history.state, '', '#' + params.toString());
    }

    let state = {...defaults};
    for (const k of ['window', 'from', 'to', 'accuracy', 'maxSpeed', 'at', 'mode']) {
        if (source[k] !== undefined) state[k] = String(source[k]);
    }
    // Street mode uses the clean light Positron map unless #theme=dark is explicitly requested in the URL.
    if (params.get('theme') === 'dark') state.theme = 'dark';
    for (const k of ['steps', 'route', 'circle', 'follow', 'smooth', 'points', 'trails', 'loop']) {
        if (source[k] !== undefined) state[k] = source[k] === true || source[k] === '1' || source[k] === 'true';
    }
    for (const [k, min, max] of [['lo', 0, 999], ['hi', 1, 1000], ['gap', 5, 60], ['speed', .5, 16], ['median', 3, 7]]) {
        if (Number.isFinite(Number(source[k]))) state[k] = clamp(Number(source[k]), min, max);
    }
    if (!['15', '60', '180', 'today', '10080', 'all', 'custom'].includes(state.window)) state.window = 'all';
    if (!['all', '50', '100', '250', '1000'].includes(state.accuracy)) state.accuracy = 'all';
    if (!['all', '50', '100', '150', '300'].includes(state.maxSpeed)) state.maxSpeed = '150';
    if (!['dark', 'light'].includes(state.theme)) state.theme = 'light';
    if (!mapView.modes.includes(state.mode)) state.mode = mapView.saved();
    if (![3, 5, 7].includes(state.median)) state.median = 5;
    if (![0.5, 1, 2, 4, 8, 16].includes(state.speed)) state.speed = 1;
    if (state.lo >= state.hi) { state.lo = 0; state.hi = 1000; }
    for (const k of ['from', 'to']) {
        if (state[k] && !Number.isFinite(Date.parse(state[k]))) state[k] = '';
    }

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
    let lastFootprintKey = '';
    let waveCursor = 0;
    let idleWaveRaf = null;
    let lastWaveAt = 0;
    let lastWavePaintAt = 0;
    let lastAccuracySyncAt = 0;
    let lastAccuracyEmpty = true;
    let lastWalkerFeetKey = '';
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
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
            if (trackerId) p.set('device', trackerId);
            for (const [k, v] of Object.entries(state)) {
                if (k === 'theme' && v === 'light') continue;
                if (v !== '' && v !== null) p.set(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
            }
            if (mapReady && !trackerLoadState) {
                const c = map.getCenter();
                p.set('c', c.lng.toFixed(5) + ',' + c.lat.toFixed(5));
                p.set('z', map.getZoom().toFixed(2));
            }
            history.replaceState(history.state, '', '#' + p.toString());
            try {
                localStorage.setItem('walk-view-v2', JSON.stringify(Object.fromEntries(p)));
                if (!window.GANTU_MIRROR) localStorage.setItem('walk-access', access);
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

    const fmtFullDate = new Intl.DateTimeFormat(undefined, {
        year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: '2-digit', second: '2-digit',
    });
    const fmtDateOnly = new Intl.DateTimeFormat(undefined);
    const fmtClock = new Intl.DateTimeFormat([], {hour: '2-digit', minute: '2-digit', second: '2-digit'});
    const fmtShortClock = new Intl.DateTimeFormat([], {hour: '2-digit', minute: '2-digit'});
    const fmtMonthDay = new Intl.DateTimeFormat([], {month: 'short', day: 'numeric'});
    const fmtMonthDayTime = new Intl.DateTimeFormat([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
    const fmtHistoryRow = new Intl.DateTimeFormat([], {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    const fullDate = t => fmtFullDate.format(new Date(t));
    const clock = t => fmtClock.format(new Date(t));
    const shortClock = t => fmtShortClock.format(new Date(t));
    const setText = (el, text) => {
        const next = String(text);
        if (el.textContent !== next) el.textContent = next;
    };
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
        for (const c of `${r.device_id || ''}|${r.timestamp}|${r.latitude}|${r.longitude}|${r.accuracy_m}`) {
            h = Math.imul(h ^ c.charCodeAt(0), 16777619);
        }
        return (h >>> 0).toString(36);
    }

    const inOverview = () => archive.device_id === 'all';

    function reportViewed() {
        document.dispatchEvent(new CustomEvent('gantu:viewed-tracker', {
            detail: {deviceId: archive.device_id, receivedAt: archive.last_received_at}
        }));
    }

    function historySnapshot(history) {
        const reports = history.reports.map(report => ({
            ...report, id: identify(report), time: Date.parse(report.timestamp)
        })).sort((a, b) => a.time - b.time);
        history.reports = reports;
        return {
            history,
            version: JSON.stringify(reports.map(report => [report.id, report.device_name, report.temp_c])),
        };
    }

    function keepHistory(id, snapshot) {
        if (!id) return;
        histories.delete(id);
        histories.set(id, snapshot);
        if (histories.size > historyCacheSize) {
            const oldest = histories.keys().next().value;
            histories.delete(oldest);
            staleHistories.delete(oldest);
            if (backgroundHistory?.id === oldest) backgroundHistory.controller.abort();
        }
    }

    const initialHistory = historySnapshot(archive);
    keepHistory(archive.device_id, initialHistory);
    let version = initialHistory.version;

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

    function updateLegendCursor(activeTime = null) {
        const cursor = $('legendCursor');
        const grad = $('ageGradient');
        const t = activeTime ?? visible[selected]?.time ?? null;
        if (visible.length && t !== null) {
            const p = T.visualProgress(t, visible[0].time, visible.at(-1).time);
            if (cursor.hidden) cursor.hidden = false;
            grad.style.setProperty('--cursor-pct', (p * 100).toFixed(1) + '%');
            grad.style.setProperty('--cursor-color', T.color(p, palette()));
        } else if (!cursor.hidden) {
            cursor.hidden = true;
        }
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
        updateLegendCursor(activeTime);
    }

    applyAppearance();
    syncMapMode();

    const last = archive.reports.at(-1);
    const initial = camera || (last ? [last.longitude, last.latitude] : [0, 20]);
    if (!camera && !last && !Number.isFinite(Number(source.z))) zoom = 1.5;

    const smallScreen = matchMedia('(max-width: 760px)');
    const sidebar = $('sidebar');
    const settingsButton = $('settingsButton');
    function syncSidebar() {
        const open = sidebar.classList.contains('open');
        sidebar.inert = document.body.classList.contains('immersive') || (smallScreen.matches && !open);
        $('scrim').classList.toggle('open', smallScreen.matches && open);
        settingsButton.setAttribute('aria-expanded', String(open));
    }
    function setSidebar(open, moveFocus = false) {
        sidebar.classList.toggle('open', open);
        syncSidebar();
        if (moveFocus && smallScreen.matches) (open ? $('closeSidebar') : settingsButton).focus();
    }
    settingsButton.onclick = () => setSidebar(!sidebar.classList.contains('open'), true);
    $('closeSidebar').onclick = $('scrim').onclick = () => setSidebar(false, true);
    smallScreen.addEventListener('change', () => setSidebar(false));
    syncSidebar();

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
        lastFootprintKey = '';
        $('map').dataset.ready = 'true';
        $('map').dataset.mode = mapMode;
        $('mapError').hidden = true;
        installLayers();
        drawMap();
        if (pendingCamera === 'fit') fit();
        else if (pendingCamera === 'pan' && visible[selected]) pan(visible[selected]);
        else if (firstStyle && !camera && !params.has('c') && initialTracker === trackerId) fit(false);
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
            lastWalkerFeetKey = '';
            syncIdleWave();
            $('map').dataset.ready = 'false';
            hideTip();
            map.setStyle(style, {diff: false});
        }
        applyAppearance();
        syncControls();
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
            refreshFootprints(true);
            const rev = activeRevealTime();
            if (rev !== null) {
                const groups = groupSightings();
                const walker = computeWalker(rev, groups);
                syncLiveHead(rev, groups, walker);
                applyPlaybackPaint(rev, walker);
            }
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
    function setImmersive(on, moveFocus = false) {
        if (on === immersive()) return;
        document.body.classList.toggle('immersive', on);
        for (const element of document.querySelectorAll('.dashboard-header, .map-top, .timeline-card')) {
            element.inert = on;
        }
        setSidebar(false);
        $('immersive').setAttribute('aria-pressed', String(on));
        $('showControls').hidden = !on;
        if (moveFocus) (on ? $('showControls') : $('immersive')).focus();
        applyPadding(true);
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
        tapTimer = setTimeout(() => setImmersive(!immersive()), 260);
    });
    map.on('dblclick', () => clearTimeout(tapTimer));
    $('immersive').onclick = () => setImmersive(true, true);
    $('showControls').onclick = () => setImmersive(false, true);

    document.addEventListener('keydown', e => {
        if ($('deviceDialog').open) return;
        if (e.key === 'Escape') {
            if (immersive()) setImmersive(false, true);
            else if (sidebar.classList.contains('open')) setSidebar(false, true);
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
        const prefix = inOverview() && r?.device_name ? r.device_name + ' · ' : '';
        heading.textContent = prefix + (temp ? `${temp} · ${clock(r ? r.timestamp : stepTime)}` : clock(r ? r.timestamp : stepTime));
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

    const trackerPins = new Map();

    function groupSightings() {
        if (!inOverview()) return [visible];
        const byDevice = new Map();
        for (const sighting of visible) {
            if (!byDevice.has(sighting.device_id)) byDevice.set(sighting.device_id, []);
            byDevice.get(sighting.device_id).push(sighting);
        }
        return [...byDevice.values()];
    }

    function markerFeature(sighting, properties) {
        return {
            type: 'Feature',
            properties,
            geometry: {type: 'Point', coordinates: [sighting.longitude, sighting.latitude]},
        };
    }

    function trackerPinColor(sighting) {
        const hours = Math.max(0, (Date.now() - sighting.time) / 3600000);
        return T.color(.28 + .72 * clamp(1 - Math.log1p(hours) / Math.log1p(168), 0, 1), palette());
    }

    function showTrackerPins(latest, current) {
        const devices = new Set(latest.map(sighting => sighting.device_id));
        for (const [id, pin] of trackerPins) {
            if (devices.has(id)) continue;
            pin.marker.remove();
            trackerPins.delete(id);
        }
        const stacked = new Map();
        const sorted = [...latest].sort((a, b) => b.time - a.time);
        for (const sighting of sorted) {
            let pin = trackerPins.get(sighting.device_id);
            if (!pin) {
                const button = document.createElement('button');
                button.className = 'tracker-map-pin';
                button.type = 'button';
                button.addEventListener('click', event => {
                    event.stopPropagation();
                    clearTimeout(tapTimer);
                    const index = visible.findIndex(report => report.id === button.dataset.sighting);
                    if (index >= 0) {
                        stopPlay(false);
                        scrubTime = null;
                        state.follow = false;
                        select(index, true);
                    }
                });
                const marker = new maplibregl.Marker({element: button, anchor: 'bottom'})
                    .setLngLat([sighting.longitude, sighting.latitude]).addTo(map);
                pin = {button, marker};
                trackerPins.set(sighting.device_id, pin);
            }
            pin.button.dataset.sighting = sighting.id;
            pin.button.textContent = sighting.device_name;
            pin.button.title = fullDate(sighting.timestamp);
            pin.button.setAttribute('aria-label', sighting.device_name + ', last reported ' + ago(sighting.timestamp));
            pin.button.setAttribute('aria-pressed', String(current?.device_id === sighting.device_id));
            pin.button.style.setProperty('--pin-recency', trackerPinColor(sighting));
            const cell = sighting.latitude.toFixed(4) + ',' + sighting.longitude.toFixed(4);
            const position = stacked.get(cell) || 0;
            stacked.set(cell, position + 1);
            pin.marker.setLngLat([sighting.longitude, sighting.latitude]).setOffset([0, -9 - 25 * position]);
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
            const marker = new maplibregl.Marker({element: button, anchor: 'bottom', offset: [0, -25]})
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

    function computeWalker(revealTime, groups = null) {
        if (!visible.length) return null;
        const painted = mapMode === 'watercolor';
        const first = visible[0].time, last = visible.at(-1).time;
        const current = visible[selected] || visible.at(-1);
        const series = inOverview()
            ? ((groups || groupSightings()).find(g => g[0]?.device_id === current?.device_id) || [current])
            : visible;
        let staticBearing = 18;
        if (revealTime === null && series.length > 1) {
            const idx = Math.max(0, series.findIndex(r => r.id === current.id));
            staticBearing = idx > 0
                ? T.bearingDegrees(series[idx - 1], series[idx])
                : T.bearingDegrees(series[0], series[1]);
        }
        let stridePair = null;
        let normalizedFeet = null;
        if (painted && state.steps && revealTime !== null && mapReady && series.length && typeof T.activeStridePair === 'function') {
            stridePair = T.activeStridePair(series, revealTime, {
                zoom: map.getZoom(),
                gap: state.gap,
                smooth: state.smooth,
                median: state.median,
                wavy: painted,
                palette: palette(),
                first,
                last,
            });
            if (stridePair && Array.isArray(stridePair.feet) && stridePair.feet.length) {
                const defaultColor = stridePair.walker?.color || T.color(1, palette());
                normalizedFeet = stridePair.feet.map(f => normalizeFootFeature(f, defaultColor)).filter(Boolean);
            }
        }
        let head = null;
        if (stridePair && (stridePair.walker || normalizedFeet?.length)) {
            let lng = stridePair.walker?.longitude;
            let lat = stridePair.walker?.latitude;
            if ((!Number.isFinite(lng) || !Number.isFinite(lat)) && normalizedFeet?.length) {
                const refLng = normalizedFeet[0].geometry.coordinates[0];
                lng = refLng + normalizedFeet.reduce((sum, f) =>
                    sum + (((f.geometry.coordinates[0] - refLng + 540) % 360) - 180), 0
                ) / normalizedFeet.length;
                lat = normalizedFeet.reduce((sum, f) => sum + f.geometry.coordinates[1], 0) / normalizedFeet.length;
            }
            const fallbackHead = !stridePair.walker?.sighting
                ? T.walkerAtTime(series, revealTime, {
                    gap: state.gap, smooth: state.smooth, median: state.median,
                    curve: painted, wavy: painted,
                })
                : null;
            head = {
                longitude: lng,
                latitude: lat,
                bearing: stridePair.walker?.bearing ?? normalizedFeet?.at(-1)?.properties?.bearing ?? fallbackHead?.bearing ?? 18,
                time: stridePair.walker?.time ?? fallbackHead?.time ?? revealTime,
                sighting: stridePair.walker?.sighting || fallbackHead?.sighting || current,
                resting: Boolean(stridePair.resting),
            };
        } else {
            head = revealTime !== null
                ? T.walkerAtTime(series, revealTime, {
                    gap: state.gap, smooth: state.smooth, median: state.median,
                    curve: painted, wavy: painted,
                })
                : {
                    longitude: current.longitude,
                    latitude: current.latitude,
                    bearing: staticBearing,
                    time: current.time,
                    sighting: current,
                    resting: true,
                };
        }
        if (!head || !Number.isFinite(head.longitude) || !Number.isFinite(head.latitude)) return null;
        const p = T.visualProgress(head.time, first, last);
        const temp = tempText(head.sighting);
        const subtitle = revealTime !== null
            ? `${shortClock(head.time)}${head.resting ? ' · lingering' : ' · pacing'}${temp ? ' · ' + temp : ''}`
            : `${ago(head.sighting.timestamp)}${temp ? ' · ' + temp : ''}`;
        return {
            name: head.sighting?.device_name || archive.tag || 'Tracker',
            subtitle,
            longitude: head.longitude,
            latitude: head.latitude,
            bearing: Number.isFinite(head.bearing) ? head.bearing : 18,
            time: head.time,
            sighting: head.sighting,
            color: painted ? T.color(Math.max(0.72, p), palette()) : T.color(p, palette()),
            resting: Boolean(head.resting),
            walking: Boolean(player && !head.resting),
            scrubbing: Boolean(!player && revealTime !== null && !head.resting),
            stridePair,
            normalizedFeet,
            series,
            first,
            last,
        };
    }

    function normalizeFootFeature(item, fallbackColor) {
        if (!item) return null;
        if (item.type === 'Feature' && item.geometry?.coordinates) {
            const props = item.properties || {};
            return {
                type: 'Feature',
                properties: {
                    icon: props.icon || 'walk-step-stance',
                    bearing: Number.isFinite(Number(props.bearing))
                        ? Number((((Number(props.bearing) % 360) + 360) % 360).toFixed(1))
                        : 18,
                    color: props.color || fallbackColor,
                    footOpacity: Number.isFinite(Number(props.footOpacity ?? props.opacity))
                        ? Number(Number(props.footOpacity ?? props.opacity).toFixed(3))
                        : 0.96,
                },
                geometry: item.geometry,
            };
        }
        const lng = item.longitude ?? item.lng ?? item.coordinates?.[0];
        const lat = item.latitude ?? item.lat ?? item.coordinates?.[1];
        if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
        return {
            type: 'Feature',
            properties: {
                icon: item.icon || 'walk-step-stance',
                bearing: Number.isFinite(Number(item.bearing))
                    ? Number((((Number(item.bearing) % 360) + 360) % 360).toFixed(1))
                    : 18,
                color: item.color || fallbackColor,
                footOpacity: Number.isFinite(Number(item.footOpacity ?? item.opacity))
                    ? Number(Number(item.footOpacity ?? item.opacity).toFixed(3))
                    : 0.96,
            },
            geometry: {type: 'Point', coordinates: [lng, lat]},
        };
    }

    function fallbackStrideFeet(walker, revealTime) {
        const bearing = Number((((walker.bearing || 0) % 360 + 360) % 360).toFixed(1));
        const stance = () => [{
            type: 'Feature',
            properties: {icon: 'walk-step-stance', bearing, color: walker.color, footOpacity: 0.96},
            geometry: {type: 'Point', coordinates: [walker.longitude, walker.latitude]},
        }];
        if (revealTime === null || (!walker.walking && !walker.scrubbing) || !walker.series || walker.series.length < 2) {
            return stance();
        }
        const segs = T.segments(walker.series, state.gap).map(raw =>
            state.smooth ? T.smooth(raw, state.median) : raw
        );
        const seg = segs.find(s => s.length >= 2 && revealTime >= s[0].time && revealTime <= s.at(-1).time);
        if (!seg) return stance();

        const stride = Math.max(2.5, T.strideForZoom(map.getZoom(), walker.latitude));
        const cum = [0];
        for (let i = 1; i < seg.length; i++) {
            cum.push(cum[i - 1] + T.distanceMeters(seg[i - 1], seg[i]));
        }
        const totalDist = cum.at(-1);
        if (totalDist < stride * 0.5) return stance();

        let lo = 0, hi = seg.length - 2;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (seg[mid].time <= revealTime) lo = mid;
            else hi = mid - 1;
        }
        const legDt = seg[lo + 1].time - seg[lo].time;
        const legU = legDt > 0 ? clamp((revealTime - seg[lo].time) / legDt, 0, 1) : 1;
        const distAlong = cum[lo] + (cum[lo + 1] - cum[lo]) * legU;
        const stepK = Math.floor(distAlong / stride);
        const stepFrac = clamp((distAlong / stride) - stepK, 0, 1);

        const sampleAtDist = sMeters => {
            const target = clamp(sMeters, 0, totalDist);
            let k = 0;
            while (k < seg.length - 2 && cum[k + 1] < target) k++;
            const dLeg = cum[k + 1] - cum[k];
            const u = dLeg > 0.01 ? clamp((target - cum[k]) / dLeg, 0, 1) : 0;
            const tSample = seg[k].time + (seg[k + 1].time - seg[k].time) * u;
            return T.walkerAtTime(seg, tSample, {gap: state.gap, curve: true, wavy: true});
        };

        const leadSample = sampleAtDist(stepK * stride);
        if (!leadSample) return stance();
        const leadIcon = stepK % 2 === 0 ? 'walk-step-left' : 'walk-step-right';
        const leadOpacity = stepFrac < 0.24
            ? 0.36 + 0.63 * (0.5 - 0.5 * Math.cos(Math.PI * (stepFrac / 0.24)))
            : 0.99;
        const leadFeature = normalizeFootFeature({
            longitude: leadSample.longitude,
            latitude: leadSample.latitude,
            bearing: leadSample.bearing,
            icon: leadIcon,
            color: walker.color,
            footOpacity: leadOpacity,
        }, walker.color);

        if (stepK < 1) return leadFeature ? [leadFeature] : stance();
        const trailSample = sampleAtDist((stepK - 1) * stride);
        const trailIcon = stepK % 2 === 0 ? 'walk-step-right' : 'walk-step-left';
        const trailOpacity = Math.max(0.16, 0.90 * (0.5 + 0.5 * Math.cos(Math.PI * Math.min(1, stepFrac * 1.12))));
        const trailFeature = trailSample ? normalizeFootFeature({
            longitude: trailSample.longitude,
            latitude: trailSample.latitude,
            bearing: trailSample.bearing,
            icon: trailIcon,
            color: walker.color,
            footOpacity: trailOpacity,
        }, walker.color) : null;
        return [trailFeature, leadFeature].filter(Boolean);
    }

    function walkerFeetFeatures(walker, revealTime = null) {
        if (!walker || !mapReady || mapMode !== 'watercolor' || !state.steps) return [];
        if (walker.normalizedFeet?.length) {
            return walker.normalizedFeet.map(f => normalizeFootFeature(f, walker.color)).filter(Boolean);
        }
        const painted = mapMode === 'watercolor';
        const pair = walker.stridePair ?? (revealTime !== null && walker.series?.length && typeof T.activeStridePair === 'function'
            ? T.activeStridePair(walker.series, revealTime, {
                zoom: map.getZoom(),
                gap: state.gap,
                smooth: state.smooth,
                median: state.median,
                wavy: painted,
                palette: palette(),
                first: walker.first,
                last: walker.last,
            })
            : null);
        if (pair && Array.isArray(pair.feet) && pair.feet.length) {
            const feet = pair.feet.map(f => normalizeFootFeature(f, walker.color)).filter(Boolean);
            if (feet.length) return feet;
        }
        return fallbackStrideFeet(walker, revealTime);
    }

    function refreshFootprints(force = false) {
        if (!mapReady || !map.getSource('walk-steps')) return;
        const painted = mapMode === 'watercolor';
        const overview = inOverview();
        const showHistory = !overview || state.trails;
        // Street mode stays strictly academic/on-point; Marauder footsteps belong to Watercolor mode.
        if (!painted || !state.steps || !showHistory || !visible.length) {
            lastFootprintKey = '';
            map.getSource('walk-steps').setData(fc([]));
            return;
        }
        const z = map.getZoom();
        const key = `${archive.device_id}|${version}|${visible.length}|${visible[0]?.id}|${visible.at(-1)?.id}|${state.maxSpeed}|${state.gap}|${state.smooth}|${state.median}|${palette()}|${mapMode}|${state.trails}|${Math.round(z * 2)}`;
        if (!force && key === lastFootprintKey) return;
        lastFootprintKey = key;
        lastFootprintZoom = z;
        const groups = groupSightings();
        const perGroupMax = overview ? Math.max(100, Math.floor(1400 / Math.max(1, groups.length))) : 1400;
        const stepOptions = {
            zoom: z,
            gap: state.gap,
            smooth: state.smooth,
            median: state.median,
            palette: palette(),
            wavy: mapMode === 'watercolor',
            first: visible[0].time,
            last: visible.at(-1).time,
            maxSteps: perGroupMax,
        };
        const steps = groups.flatMap(group => T.footprintFeatures(group, stepOptions));
        map.getSource('walk-steps').setData(fc(steps));
    }

    const WAVE_PERIOD = 14;
    const WAVE_RISE = 2.0;
    const WAVE_TAIL = 4.8;

    function marauderWaveOpacityExpr(cursor) {
        // Smooth raised-cosine 14-step Marauder stride wave over m = 0..13:
        // 0.74 crisp parchment baseline -> smooth cosine rise to 1.0 wet ink -> smooth cosine ease back to 0.74.
        const weights = [];
        for (let m = 0; m < WAVE_PERIOD; m++) {
            const behind = ((cursor - m) % WAVE_PERIOD + WAVE_PERIOD) % WAVE_PERIOD;
            let bell = 0;
            if (behind < WAVE_RISE) {
                bell = 0.5 - 0.5 * Math.cos(Math.PI * (behind / WAVE_RISE));
            } else if (behind < WAVE_RISE + WAVE_TAIL) {
                bell = 0.5 + 0.5 * Math.cos(Math.PI * ((behind - WAVE_RISE) / WAVE_TAIL));
            }
            weights.push(Number((0.74 + 0.26 * bell).toFixed(4)));
        }
        const matchExpr = [
            'match',
            ['coalesce', ['get', 'stepMod'], ['get', 'stepPhase'], -1],
            -1, 0.94,
        ];
        for (let k = 0; k < WAVE_PERIOD * 2; k++) {
            matchExpr.push(k, weights[k % WAVE_PERIOD]);
        }
        matchExpr.push(0.84);
        const stepWave = [
            'case',
            ['==', ['get', 'icon'], 'walk-step-stance'], 0.94,
            matchExpr,
        ];
        return [
            'min', 1.0,
            ['max', 0.72, [
                '*',
                stepWave,
                ['+', 0.84, ['*', 0.18, ['coalesce', ['get', 'baseOpacity'], 0.90]]],
            ]],
        ];
    }

    function shouldAnimateIdleWave() {
        return document.visibilityState === 'visible'
            && !reducedMotion.matches
            && mapReady
            && mapMode === 'watercolor'
            && state.steps
            && (!inOverview() || state.trails)
            && !player
            && scrubTime === null
            && visible.length >= 2
            && Boolean(map.getLayer('walk-footprints'));
    }

    function tickIdleWave(ts) {
        idleWaveRaf = null;
        if (!shouldAnimateIdleWave()) {
            lastWaveAt = 0;
            lastWavePaintAt = 0;
            return;
        }
        const dt = lastWaveAt ? Math.min(64, Math.max(0, ts - lastWaveAt)) : 16.67;
        lastWaveAt = ts;
        waveCursor = (waveCursor + dt * 0.0036) % WAVE_PERIOD;
        if (!map.isMoving() && (!lastWavePaintAt || ts - lastWavePaintAt >= 15)) {
            lastWavePaintAt = ts;
            map.setPaintProperty('walk-footprints', 'icon-opacity', marauderWaveOpacityExpr(waveCursor));
        }
        idleWaveRaf = requestAnimationFrame(tickIdleWave);
    }

    function syncIdleWave() {
        if (shouldAnimateIdleWave()) {
            if (!idleWaveRaf) {
                lastWaveAt = 0;
                lastWavePaintAt = 0;
                idleWaveRaf = requestAnimationFrame(tickIdleWave);
            }
        } else if (idleWaveRaf) {
            cancelAnimationFrame(idleWaveRaf);
            idleWaveRaf = null;
            lastWaveAt = 0;
            lastWavePaintAt = 0;
        }
    }

    // Pure GPU expressions unveil footsteps & ink at 60-120fps without rebuilding GeoJSON per frame.
    function applyPlaybackPaint(revealTime, walker = null) {
        if (!mapReady || !map.getLayer('walk-footprints')) return;
        const painted = mapMode === 'watercolor';
        const showHistory = !inOverview() || state.trails;
        const stepsActive = painted && state.steps && showHistory;

        if (revealTime === null || !visible.length) {
            if (stepsActive && !reducedMotion.matches && visible.length >= 2) {
                map.setPaintProperty('walk-footprints', 'icon-opacity', marauderWaveOpacityExpr(waveCursor));
            } else {
                map.setPaintProperty('walk-footprints', 'icon-opacity', ['coalesce', ['get', 'baseOpacity'], 0.90]);
            }
            map.setPaintProperty('walk-footprints', 'icon-halo-width', painted ? 1.1 : 1.35);
            map.setPaintProperty('walk-route-line', 'line-opacity',
                stepsActive ? 0.18 : ['coalesce', ['get', 'baseOpacity'], painted ? 0.88 : 0.94]
            );
            if (map.getLayer('walk-route-casing') && !stepsActive) {
                map.setPaintProperty('walk-route-casing', 'line-opacity', painted ? 0.42 : 0.88);
            }
            if (map.getLayer('walk-route-arrows') && !stepsActive) {
                map.setPaintProperty('walk-route-arrows', 'icon-opacity', painted ? 0.78 : 0.85);
            }
            if (map.getLayer('walk-route-wash') && !stepsActive) {
                map.setPaintProperty('walk-route-wash', 'line-opacity', 0.18);
            }
            if (!stepsActive) {
                map.setPaintProperty('walk-dots', 'circle-opacity', painted ? 0.88 : 0.98);
            }
            if (map.getLayer('walk-point-wash') && !stepsActive) {
                map.setPaintProperty('walk-point-wash', 'circle-opacity', 0.20);
            }
            return;
        }

        const first = visible[0].time;
        const span = Math.max(60000, visible.at(-1).time - first);
        const rel = revealTime - first;
        const fadeIn = clamp(span * 0.0035, 350, 12000);
        const wake = clamp(fadeIn * 3.5, 3500, 120000);
        const evaporate = wake * 3.0;

        if (stepsActive) {
            const rawTrailTime = Number.isFinite(walker?.stridePair?.trailTime)
                ? walker.stridePair.trailTime
                : revealTime;
            const relTrail = rawTrailTime - first;
            const cutoff = relTrail - fadeIn * 0.25;
            const trailDelta = ['-', cutoff, ['get', 't']];
            const baseStepOpacity = ['coalesce', ['get', 'baseOpacity'], 0.84];
            map.setPaintProperty('walk-footprints', 'icon-opacity', [
                'case',
                ['>', ['get', 't'], cutoff], 0,
                [
                    'min', 1.0,
                    [
                        '*',
                        baseStepOpacity,
                        [
                            'interpolate', ['linear'], trailDelta,
                            0, 0,
                            fadeIn * 0.4, 0.65,
                            fadeIn, 1.15,
                            wake, 1.05,
                            evaporate, 1.0,
                        ],
                    ],
                ],
            ]);
            map.setPaintProperty('walk-footprints', 'icon-halo-width', [
                'case',
                ['>', ['get', 't'], cutoff], 0,
                [
                    'interpolate', ['linear'], trailDelta,
                    0, 0,
                    fadeIn, 1.15,
                    wake, 1.1,
                ],
            ]);
        }
        if (state.route && showHistory) {
            map.setPaintProperty('walk-route-line', 'line-opacity', stepsActive ? [
                'case',
                ['<=', ['get', 't1'], rel], 0.18,
                ['<=', ['get', 't0'], rel], 0.12,
                0.03,
            ] : [
                'case',
                ['<=', ['get', 't1'], rel], painted ? 0.86 : 0.94,
                ['<=', ['get', 't0'], rel], painted ? 0.65 : 0.74,
                0.14,
            ]);
            if (!stepsActive && map.getLayer('walk-route-casing')) {
                map.setPaintProperty('walk-route-casing', 'line-opacity', [
                    'case',
                    ['<=', ['get', 't1'], rel], painted ? 0.42 : 0.88,
                    0.12,
                ]);
            }
            if (!stepsActive && map.getLayer('walk-route-arrows')) {
                map.setPaintProperty('walk-route-arrows', 'icon-opacity', [
                    'case',
                    ['<=', ['get', 't1'], rel], painted ? 0.78 : 0.86,
                    0.0,
                ]);
            }
            if (!stepsActive && map.getLayer('walk-route-wash')) {
                map.setPaintProperty('walk-route-wash', 'line-opacity', [
                    'case',
                    ['<=', ['get', 't1'], rel], 0.18,
                    0.03,
                ]);
            }
        }
        if (!stepsActive && state.points) {
            map.setPaintProperty('walk-dots', 'circle-opacity', [
                'case',
                ['<=', ['get', 't'], rel], painted ? 0.84 : 0.96,
                0.08,
            ]);
            if (map.getLayer('walk-point-wash')) {
                map.setPaintProperty('walk-point-wash', 'circle-opacity', [
                    'case',
                    ['<=', ['get', 't'], rel], 0.20,
                    0.03,
                ]);
            }
        }
    }

    function syncLiveHead(revealTime, groups = null, precomputedWalker = undefined) {
        if (!mapReady || !map.getSource('walk-latest')) return;
        const overview = inOverview();
        const grouped = groups || groupSightings();
        const latestGroups = grouped.map(group => group.at(-1)).filter(Boolean);
        const current = visible[selected];
        const walker = precomputedWalker !== undefined ? precomputedWalker : computeWalker(revealTime, grouped);

        if (overview && revealTime === null) {
            map.getSource('walk-latest').setData(fc(state.points ? latestGroups.map(sighting =>
                markerFeature(sighting, {color: trackerPinColor(sighting)})
            ) : []));
            if (map.getSource('walk-walker') && lastWalkerFeetKey !== '[]') {
                lastWalkerFeetKey = '[]';
                map.getSource('walk-walker').setData(fc([]));
            }
            const accuracy = state.circle && current
                ? mapView.accuracy(current, T.color(ageProgress(current), palette()), mapMode === 'watercolor')
                : [];
            lastAccuracyEmpty = accuracy.length === 0;
            map.getSource('walk-accuracy').setData(fc(accuracy));
            syncWalkerBanner(null);
            showTrackerPins(latestGroups, current);
            return walker;
        }

        if (!walker) {
            map.getSource('walk-latest').setData(fc([]));
            if (map.getSource('walk-walker') && lastWalkerFeetKey !== '[]') {
                lastWalkerFeetKey = '[]';
                map.getSource('walk-walker').setData(fc([]));
            }
            lastAccuracyEmpty = true;
            map.getSource('walk-accuracy').setData(fc([]));
            syncWalkerBanner(null);
            showTrackerPins([], null);
            return null;
        }

        const painted = mapMode === 'watercolor';
        const showLatestPoint = painted
            ? (revealTime === null ? (state.points || state.steps) : (!state.steps && state.points))
            : state.points;
        map.getSource('walk-latest').setData(fc(showLatestPoint ? [{
            type: 'Feature',
            properties: {color: walker.color},
            geometry: {type: 'Point', coordinates: [walker.longitude, walker.latitude]},
        }] : []));
        if (map.getSource('walk-walker')) {
            const feet = walkerFeetFeatures(walker, revealTime);
            const feetKey = JSON.stringify(feet);
            if (feetKey !== lastWalkerFeetKey) {
                lastWalkerFeetKey = feetKey;
                map.getSource('walk-walker').setData(fc(feet));
            }
        }
        if (Boolean(player) && painted && state.steps) {
            if (!lastAccuracyEmpty) {
                lastAccuracyEmpty = true;
                map.getSource('walk-accuracy').setData(fc([]));
            }
        } else {
            const now = performance.now();
            if (revealTime === null || !player || now - lastAccuracySyncAt >= 60) {
                lastAccuracySyncAt = now;
                const accTarget = revealTime !== null
                    ? {...walker.sighting, longitude: walker.longitude, latitude: walker.latitude}
                    : (current || walker.sighting);
                const accuracy = state.circle && accTarget
                    ? mapView.accuracy(accTarget, walker.color, painted)
                    : [];
                lastAccuracyEmpty = accuracy.length === 0;
                map.getSource('walk-accuracy').setData(fc(accuracy));
            }
        }

        // Unfolded parchment scroll ribbon in Watercolor; clean on-point scientific view in Street!
        if (overview) {
            syncWalkerBanner(painted ? walker : null);
            showTrackerPins(latestGroups, current);
        } else {
            showTrackerPins([], null);
            syncWalkerBanner(painted ? walker : null);
        }
        return walker;
    }

    function syncSelectedPointStyle(selectedId) {
        const painted = mapMode === 'watercolor';
        const showHistory = !inOverview() || state.trails;
        const stepsActive = painted && state.steps && showHistory;
        const selectedPoint = ['==', ['get', 'id'], selectedId || ''];
        if (map.getLayer('walk-waypoint')) {
            map.setFilter('walk-waypoint', selectedPoint);
        }
        if (map.getLayer('walk-dots') && !stepsActive) {
            map.setPaintProperty('walk-dots', 'circle-radius', [
                'case', selectedPoint, painted ? 6.2 : 7.0,
                painted ? 4.2 : 4.5,
            ]);
            map.setPaintProperty('walk-dots', 'circle-stroke-color', [
                'case', selectedPoint,
                state.mode === 'street' && state.theme === 'dark' ? '#fcfdbf' : '#182230',
                painted ? '#f5ebd6' : '#ffffff',
            ]);
            map.setPaintProperty('walk-dots', 'circle-stroke-width', ['case', selectedPoint, 2.3, 1.35]);
        }
    }

    function drawMap() {
        const revealTime = activeRevealTime();
        updateLegend(revealTime);
        $('journeyMode').textContent = state.smooth ? `Journey · median ${state.median}` :
            inOverview() ? 'All trackers timeline' : 'Explore your journey';
        if (!mapReady || !map.getSource('walk-points')) return;

        const first = visible[0]?.time || 0;
        const last = visible.at(-1)?.time || 0;
        const groups = groupSightings();
        const latest = groups.map(group => group.at(-1)).filter(Boolean);
        const current = visible[selected];
        const overview = inOverview();
        const showHistory = !overview || state.trails;
        const plotted = showHistory ? visible : [...new Set([...latest, current].filter(Boolean))];

        map.getSource('walk-points').setData(fc(plotted.map(r => {
            const p = ageProgress(r);
            return {
                type: 'Feature',
                properties: {
                    id: r.id,
                    time: r.time,
                    t: r.time - first,
                    progress: Number(p.toFixed(4)),
                    color: T.color(p, palette()),
                },
                geometry: {type: 'Point', coordinates: [r.longitude, r.latitude]},
            };
        })));

        const painted = mapMode === 'watercolor';
        const routeOptions = {
            gap: state.gap, smooth: state.smooth, median: state.median,
            palette: palette(), first, last, recency: true,
            curve: painted, subdivide: !painted, wavy: painted,
        };
        const route = state.route && showHistory ? groups.flatMap(group => T.routeFeatures(group, routeOptions)) : [];
        map.getSource('walk-route').setData(fc(route));

        lastWalkerFeetKey = '';
        lastAccuracyEmpty = false;
        refreshFootprints();
        const activeWalker = syncLiveHead(revealTime, groups);

        const stepsActive = painted && state.steps && showHistory;
        if (map.getLayer('walk-footprints')) {
            map.setLayoutProperty('walk-footprints', 'visibility', stepsActive ? 'visible' : 'none');
        }
        if (map.getLayer('walk-route-line')) {
            map.setLayoutProperty('walk-route-line', 'visibility', state.route && showHistory ? 'visible' : 'none');
        }
        if (map.getLayer('walk-route-casing')) {
            map.setLayoutProperty('walk-route-casing', 'visibility', state.route && showHistory && !stepsActive ? 'visible' : 'none');
        }
        if (map.getLayer('walk-route-wash')) {
            map.setLayoutProperty('walk-route-wash', 'visibility', painted && state.route && showHistory && !stepsActive ? 'visible' : 'none');
        }
        if (map.getLayer('walk-route-arrows')) {
            map.setLayoutProperty('walk-route-arrows', 'visibility', state.route && showHistory && !stepsActive ? 'visible' : 'none');
        }
        if (map.getLayer('walk-walker-feet')) {
            map.setLayoutProperty('walk-walker-feet', 'visibility', painted && state.steps ? 'visible' : 'none');
        }
        if (map.getLayer('walk-academic-head')) {
            map.setLayoutProperty('walk-academic-head', 'visibility', !painted && state.points ? 'visible' : 'none');
        }
        if (map.getLayer('walk-point-wash')) {
            map.setLayoutProperty('walk-point-wash', 'visibility', painted && state.points && !stepsActive ? 'visible' : 'none');
        }
        if (map.getLayer('walk-waypoint')) {
            map.setLayoutProperty('walk-waypoint', 'visibility', painted && !state.steps && state.points ? 'visible' : 'none');
        }

        map.setLayoutProperty('walk-dots', 'visibility', state.points && !stepsActive ? 'visible' : 'none');
        if (!stepsActive) {
            map.setPaintProperty('walk-dots', 'circle-stroke-opacity', painted ? 0.78 : 0.96);
        }
        syncSelectedPointStyle(current?.id || '');

        applyPlaybackPaint(revealTime, activeWalker);
        syncIdleWave();

        $('map').dataset.smoothing = String(state.smooth);
        $('map').dataset.footsteps = String(state.steps);
        $('map').dataset.palette = palette();
    }

    function fit(animate = true) {
        if (!visible.length) return;
        if (!mapReady) {
            pendingCamera = 'fit';
            return;
        }
        applyPadding(false);
        const b = new maplibregl.LngLatBounds();
        const points = inOverview() && !state.trails ? groupSightings().map(group => group.at(-1)).filter(Boolean) : visible;
        points.forEach(r => b.extend([r.longitude, r.latitude]));
        map.fitBounds(b, {
            padding: 28,
            maxZoom: 17,
            duration: animate ? 550 : 0,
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
        const overview = inOverview();
        $('overviewTrailsSetting').hidden = !overview;
        $('fit').querySelector('span').textContent = overview ? 'Fit trackers' : 'Fit route';
        $('fit').title = overview ? 'Fit visible trackers' : 'Fit visible sightings';
        $('fit').setAttribute('aria-label', $('fit').title);
        $('overviewTrails').checked = state.trails;

        for (const k of ['accuracy', 'maxSpeed', 'gap', 'speed', 'median']) $(k).value = String(state[k]);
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
        const footstepsRow = $('footsteps')?.closest('label');
        if (footstepsRow) footstepsRow.hidden = state.mode !== 'watercolor';
        const overlayNote = footstepsRow?.closest('section')?.querySelector('p.note');
        if (overlayNote) {
            overlayNote.textContent = state.mode === 'watercolor'
                ? 'Newest footsteps draw in wet iron-gall ink; older trails weather into sepia wash.'
                : 'Observations are colored chronologically with the perceptually-uniform Magma colormap.';
        }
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

    function updateEmptyState() {
        const hasDevice = inOverview() ? archive.device_count > 0 : Boolean(archive.device_id);
        const hasSightings = Boolean(archive.reports.length);
        $('empty').hidden = Boolean(trackerLoadState || visible.length);
        $('emptyTitle').textContent = hasSightings
            ? 'No sightings in this window'
            : hasDevice ? 'No sightings yet' : 'Add a device to get started';
        $('emptyDescription').textContent = hasSightings
            ? 'Expand the time window or adjust the accuracy filter.'
            : hasDevice ? 'Sightings appear here after the network reports this tag.' : 'Add an OpenHaystack tag or connect Hubble.';
        $('emptyAll').hidden = !hasSightings || (state.window === 'all' && state.lo === 0 && state.hi === 1000 && state.accuracy === 'all' && state.maxSpeed === 'all');
        $('emptySetup').hidden = hasDevice;
        $('fit').disabled = !visible.length;
        $('latest').disabled = !hasSightings;
        $('ageLegend').hidden = !visible.length;
    }
    $('emptySetup').onclick = () => document.dispatchEvent(new Event('gantu:add-device'));

    function trackerLoadMessage() {
        return trackerLoadState === 'loading' ? 'Loading sightings…' : 'Sightings unavailable';
    }

    function applyOutlierFilter(items) {
        if (state.maxSpeed === 'all' || items.length <= 1) return items;
        const limit = Number(state.maxSpeed);
        if (!inOverview()) return T.filterSpeedOutliers(items, limit);
        const byDevice = new Map();
        for (const r of items) {
            if (!byDevice.has(r.device_id)) byDevice.set(r.device_id, []);
            byDevice.get(r.device_id).push(r);
        }
        const merged = [];
        for (const group of byDevice.values()) merged.push(...T.filterSpeedOutliers(group, limit));
        return merged.sort((a, b) => a.time - b.time);
    }

    function render({refit = false, newData = false, keepPage = false} = {}) {
        const b = bounds();
        const max = state.accuracy === 'all' ? Infinity : Number(state.accuracy);
        const windowed = archive.reports.filter(r => r.time >= b.from && r.time <= b.to && r.accuracy_m <= max);
        visible = applyOutlierFilter(windowed);
        const outliersHidden = windowed.length - visible.length;

        if (visible.length < 2 && player) stopPlay(true);
        else if (player) playSchedule = currentSchedule();

        selected = state.follow && newData && !player ? visible.length - 1 : visible.findIndex(r => r.id === state.at);
        if (selected < 0) selected = visible.length - 1;
        if (visible[selected]) state.at = visible[selected].id;
        if (selected >= visible.length - 1 && !player) scrubTime = null;

        const maxPage = Math.max(0, Math.ceil(visible.length / PAGE) - 1);
        page = keepPage ? clamp(page, 0, maxPage) : 0;

        $('count').textContent = trackerLoadState ? '—' : visible.length;
        $('total').textContent = trackerLoadState ? '—' : archive.reports.length;
        const readingText = visible.length + (visible.length === 1 ? ' reading' : ' readings');
        $('historyCount').textContent = trackerLoadState ? ''
            : outliersHidden > 0 ? `${readingText} · ${outliersHidden} outlier${outliersHidden === 1 ? '' : 's'} hidden`
            : readingText;

        updateEmptyState();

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
        else if (newData && state.follow && !player && visible[selected]) {
            if (inOverview()) fit();
            else pan(visible[selected]);
        }
        save();
    }

    function formatRangeLabel(b) {
        if (state.window === 'all' && state.lo === 0 && state.hi === 1000) return 'All history';
        const dFrom = new Date(b.from), dTo = new Date(b.to);
        const sameDay = dFrom.toDateString() === dTo.toDateString();
        const startStr = `${fmtMonthDay.format(dFrom)} ${shortClock(b.from)}`;
        const endStr = sameDay
            ? shortClock(b.to)
            : `${fmtMonthDay.format(dTo)} ${shortClock(b.to)}`;
        return `${startStr} – ${endStr}`;
    }

    function selectionDetails(liveSnap = null) {
        const r = visible[selected];
        const device = r?.device_name || '';
        setText($('observationDevice'), device);
        $('observationDevice').hidden = !device;
        $('openObservationTracker').hidden = !device;

        const tl = $('timeline');
        if (!liveSnap && document.activeElement !== tl) {
            tl.value = visible.length <= 1 ? (visible.length ? 1 : 0) : Math.max(0, selected);
        }
        $('previous').disabled = selected <= 0;
        $('next').disabled = selected < 0 || selected >= visible.length - 1;
        $('play').disabled = visible.length < 2;
        $('loopPlay').disabled = visible.length < 2;
        setText($('position'), visible.length ? `${selected + 1} / ${visible.length}` : '0 / 0');

        const badge = $('chapterBadge');
        const playNote = $('playbackNote');
        if (liveSnap?.isGap) {
            const jumpText = `↷ +${T.shortSpan(liveSnap.gapMs / 60000)} later`;
            setText(badge, jumpText);
            badge.hidden = false;
            setText(playNote, jumpText);
            playNote.hidden = false;
        } else if (player) {
            const remSec = playSchedule ? Math.max(1, Math.ceil((playSchedule.totalMs - playCursor) / (1000 * state.speed))) : 0;
            setText(badge, `Walking · ${state.speed}×`);
            badge.hidden = false;
            setText(playNote, remSec ? `${state.speed}× · ${remSec}s left` : `${state.speed}×`);
            playNote.hidden = false;
        } else {
            setText(badge, '');
            badge.hidden = true;
            setText(playNote, '');
            playNote.hidden = true;
        }

        setText($('observationLabel'), !r ? 'Sighting'
            : player ? 'Replaying journey'
            : selected === visible.length - 1 ? 'Latest in this view' : 'Selected sighting');

        const displayTime = liveSnap ? liveSnap.worldTime : r?.timestamp;
        setText($('selectedTime'), r ? clock(displayTime) : (trackerLoadState ? 'Loading…' : 'No sightings'));
        setText($('selectedMeta'), r
            ? `${fmtDateOnly.format(new Date(displayTime))} · ${ago(displayTime)} · ±${r.accuracy_m} m${r.temp_c != null ? ' · ' + tempText(r) : ''}`
            : (trackerLoadState ? trackerLoadMessage() : 'Widen the time window to see saved sightings'));
        setText($('coordinates'), r ? `${r.latitude.toFixed(6)}, ${r.longitude.toFixed(6)}` : '');

        if (!liveSnap) {
            const latest = archive.reports.at(-1);
            setText($('deviceAge'), latest ? 'Last seen ' + ago(latest.timestamp) : 'No sightings yet');
            setText($('checked'), archive.checked_at ? 'Fetched ' + clock(archive.checked_at) : 'Waiting for first fetch');
            if (trackerLoadState) {
                setText($('checked'), trackerLoadMessage());
                setText($('deviceAge'), $('checked').textContent);
            }
            const b = bounds();
            setText($('rangeLabel'), formatRangeLabel(b));
        }
        syncPlayheadUI(liveSnap ? liveSnap.worldTime : (scrubTime ?? r?.time ?? null));
    }

    $('overviewTrails').onchange = () => {
        state.trails = $('overviewTrails').checked;
        drawMap();
        fit();
        save();
    };
    $('openObservationTracker').onclick = () => {
        const id = visible[selected]?.device_id;
        if (id) document.dispatchEvent(new CustomEvent('gantu:open-tracker', {detail: id}));
    };

    function pan(r, duration = 350) {
        if (mapReady) map.easeTo({center: [r.longitude, r.latitude], duration});
        else pendingCamera = 'pan';
    }

    function keepWalkerInFrame(lng, lat) {
        if (!mapReady || !state.follow) return;
        const now = performance.now();
        if (now - lastFollowPanAt < 380) return;
        const pt = map.project([lng, lat]);
        const pad = chromePadding();
        const w = map.getCanvas().clientWidth, h = map.getCanvas().clientHeight;
        const mx = 44, my = 44;
        if (pt.x < pad.left + mx || pt.x > w - pad.right - mx || pt.y < pad.top + my || pt.y > h - pad.bottom - my) {
            lastFollowPanAt = now;
            map.easeTo({center: [lng, lat], duration: 420});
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
        if (!visible.length) return;
        stopPlay(false);
        const nextIdx = clamp(selected + delta, 0, visible.length - 1);
        scrubTime = nextIdx >= visible.length - 1 ? null : visible[nextIdx].time;
        state.follow = false;
        select(nextIdx, true);
    }

    let lastHistogramKey = '';
    function drawHistogram(b, force = false) {
        const key = `${archive.device_id}|${version}|${b.start}|${b.end}|${state.lo}|${state.hi}|${palette()}`;
        if (!force && key === lastHistogramKey) {
            syncPlayheadUI(activeRevealTime());
            return;
        }
        lastHistogramKey = key;
        const bins = Array(40).fill(0);
        for (const r of archive.reports) {
            if (r.time < b.start || r.time > b.end) continue;
            bins[clamp(Math.floor((r.time - b.start) / (b.end - b.start) * 40), 0, 39)]++;
        }
        const max = Math.max(1, ...bins);
        const container = $('histogram');
        container.replaceChildren(...bins.map((n, i) => {
            const d = document.createElement('div');
            const tMid = b.start + (b.end - b.start) * ((i + 0.5) / 40);
            const p = T.visualProgress(tMid, b.start, b.end);
            const inWin = (i + 0.5) / 40 >= state.lo / 1000 && (i + 0.5) / 40 <= state.hi / 1000;
            d.style.height = Math.max(2, n / max * 25) + 'px';
            d.style.background = uiColor(p);
            d.style.opacity = inWin ? (n ? '0.95' : '0.32') : '0.16';
            d.title = `${n} saved ${n === 1 ? 'sighting' : 'sightings'} · ${fmtMonthDayTime.format(new Date(tMid))}`;
            if (inWin) d.className = 'in-window';
            return d;
        }));
        syncPlayheadUI(activeRevealTime());
    }

    function syncHistoryActiveRow() {
        for (const row of $('historyList').children) {
            row.classList.toggle('active', row.dataset.id === state.at);
        }
    }

    function renderHistory() {
        const all = [...visible].reverse();
        const start = page * PAGE;
        $('historyList').replaceChildren(...all.slice(start, start + PAGE).map(r => {
            const b = document.createElement('button');
            b.type = 'button';
            b.dataset.id = r.id;
            b.className = 'history-row' + (r.id === state.at ? ' active' : '');
            b.style.setProperty('--age-color', uiColor(ageProgress(r)));
            const a = document.createElement('span'), c = document.createElement('span');
            a.textContent = fmtHistoryRow.format(new Date(r.timestamp));
            c.textContent = (r.temp_c != null ? tempText(r) + ' · ' : '') + '± ' + r.accuracy_m + ' m';
            if (r.device_name) {
                const device = document.createElement('strong');
                device.textContent = r.device_name;
                a.prepend(device);
            }
            b.append(a, c);
            b.onclick = () => {
                stopPlay(false);
                scrubTime = null;
                state.follow = false;
                select(visible.findIndex(x => x.id === r.id), true);
                if (smallScreen.matches) setSidebar(false, true);
            };
            return b;
        }));
        $('older').disabled = start + PAGE >= all.length;
        $('newer').disabled = page === 0;
        $('pageLabel').textContent = all.length
            ? `${start + 1}–${Math.min(start + PAGE, all.length)} / ${all.length}`
            : 'No readings';
    }

    $('older').onclick = () => {
        const maxPage = Math.max(0, Math.ceil(visible.length / PAGE) - 1);
        if (page < maxPage) {
            page++;
            renderHistory();
        }
    };
    $('newer').onclick = () => {
        if (page > 0) {
            page--;
            renderHistory();
        }
    };

    function setPlayButton(playing) {
        const button = $('play');
        const label = playing ? 'Pause history' : 'Play history';
        button.setAttribute('aria-label', label);
        button.title = label + ' (Space)';
        const use = button.querySelector('use');
        if (use) use.setAttribute('href', ASSET_BASE + 'icons.svg#' + (playing ? 'pause' : 'play'));
        else button.textContent = playing ? '❚❚' : '▶';
    }

    function stopPlay(resetReveal = false) {
        if (player) {
            if (player > 0) cancelAnimationFrame(player);
            player = null;
        }
        lastFrameAt = 0;
        if (resetReveal) scrubTime = null;
        setPlayButton(false);
        selectionDetails();
        drawMap();
        renderHistory();
        save();
    }

    function applyLivePlaybackFrame(snap, forceCamera = false) {
        const idx = clamp(Math.floor(snap.floatIndex + 0.0001), 0, visible.length - 1);
        const changedIdx = idx !== selected;
        if (changedIdx) {
            selected = idx;
            if (visible[selected]) state.at = visible[selected].id;
            const targetPage = Math.floor((visible.length - 1 - selected) / PAGE);
            if (targetPage !== page) {
                page = targetPage;
                renderHistory();
            } else {
                syncHistoryActiveRow();
            }
            if (mapReady) syncSelectedPointStyle(visible[selected]?.id || '');
        }
        $('timeline').value = snap.floatIndex.toFixed(3);
        selectionDetails(snap);
        updateLegendCursor(snap.worldTime);
        const groups = groupSightings();
        const walker = computeWalker(snap.worldTime, groups);
        applyPlaybackPaint(snap.worldTime, walker);
        syncLiveHead(snap.worldTime, groups, walker);
        if (walker) {
            if (forceCamera && state.follow && mapReady) {
                lastFollowPanAt = performance.now();
                map.easeTo({center: [walker.longitude, walker.latitude], duration: 360});
            } else {
                keepWalkerInFrame(walker.longitude, walker.latitude);
            }
        }
    }

    function tickPlay(ts) {
        if (!player || !playSchedule || visible.length < 2) {
            stopPlay(true);
            return;
        }
        const dt = lastFrameAt ? Math.min(80, ts - lastFrameAt) : 16;
        lastFrameAt = ts;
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
        player = -1;
        syncIdleWave();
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
        if (trackerLoadState || e.target.tagName === 'INPUT') return;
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

    for (const id of ['accuracy', 'maxSpeed', 'gap']) {
        $(id).onchange = () => {
            state[id] = id === 'gap' ? Number($(id).value) : $(id).value;
            render({refit: id === 'maxSpeed', keepPage: id !== 'maxSpeed'});
        };
    }
    $('route').onchange = () => { state.route = $('route').checked; drawMap(); save(); };
    $('uncertainty').onchange = () => { state.circle = $('uncertainty').checked; drawMap(); save(); };

    $('timeline').oninput = e => {
        if (player) {
            if (player > 0) cancelAnimationFrame(player);
            player = null;
            lastFrameAt = 0;
            setPlayButton(false);
        }
        if (!visible.length) return;
        state.follow = false;
        syncFollow();
        const fIdx = clamp(Number(e.target.value), 0, Math.max(0, visible.length - 1));
        const lo = Math.floor(fIdx), hi = Math.min(visible.length - 1, lo + 1), frac = fIdx - lo;
        const t = visible.length > 1
            ? visible[lo].time + (visible[hi].time - visible[lo].time) * frac
            : visible[0].time;
        scrubTime = fIdx >= visible.length - 1 - 0.005 ? null : t;
        const prevPage = page;
        selected = Math.round(fIdx);
        if (visible[selected]) state.at = visible[selected].id;
        page = Math.floor((visible.length - 1 - selected) / PAGE);
        selectionDetails({worldTime: t, floatIndex: fIdx, isGap: false, gapMs: 0});
        updateLegendCursor(scrubTime ?? t);
        if (mapReady) syncSelectedPointStyle(visible[selected]?.id || '');
        const groups = groupSightings();
        const walker = computeWalker(scrubTime, groups);
        applyPlaybackPaint(scrubTime, walker);
        syncLiveHead(scrubTime, groups, walker);
        syncIdleWave();
        if (page !== prevPage) renderHistory();
        else syncHistoryActiveRow();
        if (walker && mapReady) map.easeTo({center: [walker.longitude, walker.latitude], duration: 120});
        save();
    };

    $('previous').onclick = () => stepSighting(-1);
    $('next').onclick = () => stepSighting(1);
    $('play').onclick = () => player ? stopPlay(false) : startPlay();
    $('loopPlay').onclick = () => { state.loop = !state.loop; syncLoop(); save(); };
    $('speed').onchange = () => { state.speed = Number($('speed').value); if (player) selectionDetails(); save(); };
    $('fit').onclick = () => fit();

    $('latest').onclick = () => {
        stopPlay(true);
        state.follow = true;
        const latestGlobal = archive.reports.at(-1);
        const latestInVisible = latestGlobal && visible.some(r => r.id === latestGlobal.id);
        if (!latestInVisible && archive.reports.length) {
            state.window = 'all';
            state.lo = 0;
            state.hi = 1000;
            state.from = state.to = '';
            if (latestGlobal && state.accuracy !== 'all' && latestGlobal.accuracy_m > Number(state.accuracy)) {
                state.accuracy = 'all';
            }
            render({newData: true});
        }
        if (visible.length) select(visible.length - 1, true);
    };

    $('follow').onclick = () => {
        if (player) stopPlay(false);
        state.follow = !state.follow;
        syncFollow();
        if (state.follow && visible.length) {
            scrubTime = null;
            select(visible.length - 1, true);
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
        setTimeout(() => copy(location.href, 'Link to this view copied. It holds no access code: whoever opens it signs in first.'), 180);
    };
    $('copyKey').onclick = async () => {
        if (window.GANTU_MIRROR) {
            if ($('accessMessage')) $('accessMessage').textContent = 'Copy the access code from the live Pi dashboard.';
            toast('Copy the access code from the live Pi dashboard');
            return;
        }
        try {
            await navigator.clipboard.writeText(access);
            if ($('accessMessage')) $('accessMessage').textContent = 'Dashboard access code copied.';
            toast('Dashboard access code copied');
        } catch (_) {
            prompt('Copy this private value:', access);
        }
    };

    function download(name, text, type) {
        const u = URL.createObjectURL(new Blob([text], {type}));
        const a = document.createElement('a');
        a.href = u;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(u), 1000);
    }

    function csvCell(value, field) {
        let text = String(value ?? '');
        if (field === 'device_name' && /^[=+@-]/.test(text.trimStart())) text = "'" + text;
        return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
    }

    $('csv').onclick = () => {
        const fields = ['timestamp', 'latitude', 'longitude', 'accuracy_m', 'temp_c'];
        if (inOverview()) fields.push('device_id', 'device_name', 'provider');
        const text = [fields.join(','), ...visible.map(report => fields.map(field => csvCell(report[field], field)).join(','))].join('\n');
        download('gantu-history.csv', text, 'text/csv');
    };

    $('geo').onclick = () => {
        const features = visible.map(report => {
            const properties = {observed_at: report.timestamp, accuracy_m: report.accuracy_m};
            if (report.temp_c != null) properties.temp_c = report.temp_c;
            if (report.device_id) Object.assign(properties, {
                device_id: report.device_id, device_name: report.device_name, provider: report.provider
            });
            return markerFeature(report, properties);
        });
        download('gantu-history.geojson', JSON.stringify(fc(features), null, 2), 'application/geo+json');
    };

    function setStatus(label, tone, tooltip = '') {
        const status = $('status');
        if (status.textContent !== label) status.textContent = label;
        status.className = 'status-pill ' + tone;
        status.title = tooltip;
    }

    function updateStatus() {
        const collector = archive.collector || {};
        const hubble = archive.provider === 'hubble';
        const next = collector.next_poll_at ? fullDate(collector.next_poll_at) : '';
        const interval = $('status').dataset.intervalMinutes;
        let label = 'Waiting';
        let tone = 'neutral';
        let tooltip = '';
        if (collector.state === 'overview') {
            label = archive.device_count + (archive.device_count === 1 ? ' tracker' : ' trackers');
        } else if (collector.state === 'ok') {
            label = hubble ? 'Hubble ready' : 'Checked';
            tone = 'ready';
            tooltip = [!hubble && interval ? 'Polls every ' + interval + ' min' : '', next ? 'Next check ' + next : ''].filter(Boolean).join(' · ');
        } else if (collector.state === 'polling') {
            label = 'Checking…';
        } else if (collector.state === 'needs_login' || collector.state === 'needs_connection') {
            label = hubble ? 'Reconnect Hubble' : 'Sign-in needed';
            tone = 'error';
        } else if (collector.state === 'backoff') {
            label = collector.error === 'ClockUnsynchronized' ? 'Syncing clock…' : 'Retry scheduled';
            tone = 'warn';
            tooltip = [collector.error || '', next ? 'Retry at ' + next : ''].filter(Boolean).join(' · ');
        } else if (collector.state === 'archived') {
            label = 'Collection paused';
        } else if (collector.state === 'cached') {
            label = 'Cached snapshot';
            tone = 'warn';
            tooltip = collector.snapshot_at ? 'Snapshot saved ' + fullDate(collector.snapshot_at) : 'Read-only cached snapshot';
        }
        setStatus(label, tone, tooltip);
        selectionDetails();
        if (collector.state === 'cached' && collector.snapshot_at) {
            $('checked').textContent = 'Snapshot ' + shortClock(collector.snapshot_at);
        } else if (tone === 'error' || tone === 'warn') {
            $('checked').textContent = label;
        }
    }

    function setTrackerLoading(nextState) {
        trackerLoadState = nextState;
        const pending = Boolean(nextState);
        const loading = nextState === 'loading';
        const retryFocused = document.activeElement === $('retryTracker');
        const loadFocused = $('trackerLoad').contains(document.activeElement);
        $('trackerLoad').hidden = !pending;
        $('observationCard').hidden = pending;
        $('status').hidden = pending;
        $('trackerLoadName').textContent = archive.tag;
        $('trackerLoadMessage').textContent = pending
            ? (loading ? 'Loading sightings…' : 'Couldn’t load sightings.') : '';
        $('trackerSpinner').hidden = !loading;
        $('retryTracker').hidden = nextState !== 'error';
        $('retryTracker').disabled = nextState !== 'error';
        document.querySelector('.timeline-card').setAttribute('aria-busy', String(loading));
        document.querySelector('.timeline-card').classList.toggle('awaiting-tracker', pending);
        $('historyList').setAttribute('aria-busy', String(loading));
        $('csv').disabled = $('geo').disabled = pending;
        $('windowStart').disabled = $('windowEnd').disabled = pending;
        if (pending) {
            $('checked').textContent = trackerLoadMessage();
            $('deviceAge').textContent = $('checked').textContent;
        }
        if (!pending && loadFocused) $('observationCard').focus();
        else if (loading && retryFocused) $('trackerLoad').focus();
    }

    function showTracker({id, name, reveal}) {
        if (reveal && smallScreen.matches && sidebar.classList.contains('open')) setSidebar(false, true);
        if (id === trackerId) return;

        trackerId = id;
        historyRequest?.abort();
        historyRequest = null;
        if (backgroundHistory?.id === id) backgroundHistory.controller.abort();
        stopPlay(true);
        scrubTime = null;
        lastFootprintZoom = null;
        lastFootprintKey = '';
        syncWalkerBanner(null);
        showTrackerPins([], null);
        map.stop();
        pendingCamera = null;
        hideTip();
        state.at = '';
        state.lo = 0;
        state.hi = 1000;

        const cached = histories.get(id);
        if (cached) {
            keepHistory(id, cached);
            applyHistory(cached, true);
        } else {
            archive = {device_id: id, tag: name || (id === 'all' ? 'All trackers' : 'Tracker'), reports: []};
            $('deviceName').textContent = archive.tag;
            document.title = archive.tag + ' · Live map';
            setTrackerLoading('loading');
            render();
            showPackets();
        }
        refresh();
    }

    async function readHistory(id, controller) {
        const timeout = setTimeout(() => controller.abort(), 30000);
        try {
            const query = new URLSearchParams({packets: '1'});
            if (id) query.set('device', id);
            const response = await authFetch('/api/history?' + query, {signal: controller.signal});
            if (!response.ok) throw Error('Connection unavailable');
            return await response.json();
        } finally {
            clearTimeout(timeout);
        }
    }

    function showPackets() {
        document.dispatchEvent(new CustomEvent('gantu:tracker-packets', {detail: archive.packets || []}));
    }

    function applyHistory(snapshot, refit = false) {
        const changedView = refit || Boolean(trackerLoadState) || archive.device_id !== snapshot.history.device_id;
        archive = snapshot.history;
        version = snapshot.version;
        $('deviceName').textContent = archive.tag;
        document.title = archive.tag + ' · Live map';
        if (trackerLoadState) setTrackerLoading('');
        if (changedView || snapshot.version !== lastHistogramKey.split('|')[1]) {
            render({newData: true, refit: changedView, keepPage: !changedView && !state.follow});
        }
        showPackets();
        updateStatus();
        reportViewed();
    }

    async function refresh() {
        if (historyRequest) return;
        const id = trackerId;
        const inventoryVersion = inventoryVersions.get(id);
        const controller = new AbortController();
        historyRequest = controller;
        try {
            const data = await readHistory(id, controller);
            if (historyRequest !== controller) return;
            const snapshot = historySnapshot(data);
            const prevVersion = version;
            keepHistory(data.device_id, snapshot);
            if (inventoryVersions.get(id) === inventoryVersion) staleHistories.delete(id);
            const changedView = Boolean(trackerLoadState) || archive.device_id !== snapshot.history.device_id;
            archive = snapshot.history;
            version = snapshot.version;
            $('deviceName').textContent = archive.tag;
            document.title = archive.tag + ' · Live map';
            if (trackerLoadState) setTrackerLoading('');
            if (changedView || snapshot.version !== prevVersion) {
                render({newData: true, refit: changedView, keepPage: !changedView && !state.follow});
            }
            showPackets();
            updateStatus();
            reportViewed();
        } catch (error) {
            if (historyRequest !== controller) return;
            if (trackerLoadState) setTrackerLoading('error');
            else setStatus('Disconnected', 'error');
        } finally {
            if (historyRequest === controller) {
                historyRequest = null;
                if (staleHistories.has(id) && inventoryVersions.get(id) !== inventoryVersion) refresh();
                else refreshCachedHistories();
            }
        }
    }

    async function refreshCachedHistories() {
        if (backgroundHistory || historyRequest || document.hidden) return;
        const id = [...staleHistories].find(id => id !== trackerId);
        if (!id) return;
        staleHistories.delete(id);
        const controller = new AbortController();
        backgroundHistory = {id, controller};
        try {
            const data = await readHistory(id, controller);
            if (!controller.signal.aborted && histories.has(id) && data.device_id === id) {
                histories.set(id, historySnapshot(data));
            }
        } catch (_) {
            if (histories.has(id) && id !== trackerId) staleHistories.add(id);
            return;
        } finally {
            backgroundHistory = null;
        }
        refreshCachedHistories();
    }

    function updateHistoryInventory(devices) {
        const next = new Map(devices.map(device => [device.id, JSON.stringify([
            device.name, device.report_count, device.last_received_at, device.packet_count,
            device.status_format, device.temp_unit, device.key_saved,
        ])]));
        next.set('all', JSON.stringify([...next].sort()));
        for (const id of histories.keys()) {
            if (!next.has(id)) {
                histories.delete(id);
                staleHistories.delete(id);
                if (backgroundHistory?.id === id) backgroundHistory.controller.abort();
            } else if (inventoryVersions.has(id) && next.get(id) !== inventoryVersions.get(id)) {
                staleHistories.add(id);
            }
        }
        inventoryVersions = next;
        if (staleHistories.has(trackerId)) refresh();
        refreshCachedHistories();
    }

    $('retryTracker').onclick = () => {
        setTrackerLoading('loading');
        refresh();
    };
    document.addEventListener('gantu:tracker-select', event => showTracker(event.detail));
    document.addEventListener('gantu:tracker-inventory', event => updateHistoryInventory(event.detail));

    let registration;
    async function preparePush() {
        if (window.GANTU_MIRROR) {
            $('pushstatus').textContent = 'Notifications require the live Pi dashboard.';
            $('pushbutton').disabled = true;
            return;
        }
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
        registration = await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
        const existing = await registration.pushManager.getSubscription();
        if (existing) {
            $('pushstatus').textContent = 'Notifications are enabled on this device.';
            $('testpush').hidden = false;
            ($('pushbutton').querySelector('span') || $('pushbutton')).textContent = 'Notifications enabled';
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
            ($('pushbutton').querySelector('span') || $('pushbutton')).textContent = 'Notifications enabled';
            $('testpush').hidden = false;
        } catch (e) {
            $('pushstatus').textContent = e.message;
        }
    };
    $('testpush').onclick = async () => {
        const r = await authFetch('/api/test-push', {method: 'POST'});
        toast(r.ok ? 'Test notification sent' : 'Could not deliver a test notification');
    };

    const startUi = () => {
        if (initialTracker !== trackerId) {
            showTracker({id: initialTracker});
        } else {
            render();
            updateStatus();
            refresh();
        }
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startUi, {once: true});
    } else {
        startUi();
    }

    preparePush().catch(() => {});
    setInterval(refresh, 10000);
    reducedMotion.addEventListener('change', () => {
        if (mapReady) {
            const rev = activeRevealTime();
            applyPlaybackPaint(rev, rev !== null ? computeWalker(rev) : null);
        }
        syncIdleWave();
    });
    document.addEventListener('visibilitychange', () => {
        syncIdleWave();
        if (!document.hidden) {
            reportViewed();
            refresh();
        }
    });
    window.addEventListener('resize', () => { map.resize(); applyPadding(false); });
    document.addEventListener('gantu:refresh', refresh);
})();
