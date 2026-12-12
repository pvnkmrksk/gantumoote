// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Pavan Kumar Kaushik. Part of gantumoote, https://github.com/pvnkmrksk/gantumoote (see NOTICE).
/* Client-side AES-256-GCM decryption and read-only virtual API for the encrypted GitHub Pages mirror. */
((global) => {
    'use strict';

    const MAGIC = 'GANTUMR1';
    const HEADER_LEN = 40; // 8-byte magic + 4-byte uint32be iterations + 16-byte salt + 12-byte iv
    const MIN_ITERATIONS = 100000;
    const MAX_ITERATIONS = 5000000;
    const WATERCOLOR_TILES = 'https://a.basemaps.cartocdn.com/rastertiles/voyager_nolabels/{z}/{x}/{y}.png';
    const APP_SCRIPTS = [
        './assets/refresh.js',
        './assets/ble-live.js',
        './assets/maplibre.js',
        './assets/trajectory.js',
        './assets/map-view.js',
        './assets/ui.js',
        './assets/devices.js',
    ];

    async function gunzip(bytes) {
        if (typeof DecompressionStream === 'undefined') {
            throw new Error('This browser does not support gzip DecompressionStream.');
        }
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        return new Response(stream).text();
    }

    async function decryptSnapshot(arrayBuffer, passphrase) {
        if (typeof passphrase !== 'string' || !passphrase) {
            throw new Error('Enter your dashboard access code.');
        }
        const bytes = arrayBuffer instanceof Uint8Array
            ? arrayBuffer
            : new Uint8Array(arrayBuffer);
        if (bytes.byteLength <= HEADER_LEN + 16) {
            throw new Error('Encrypted snapshot is truncated.');
        }
        const magic = new TextDecoder().decode(bytes.subarray(0, 8));
        if (magic !== MAGIC) {
            throw new Error('Unrecognized encrypted snapshot header.');
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const iterations = view.getUint32(8, false);
        if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
            throw new Error('Unsupported key derivation parameters.');
        }
        const aad = bytes.subarray(0, HEADER_LEN);
        const salt = bytes.subarray(12, 28);
        const iv = bytes.subarray(28, 40);
        const ciphertext = bytes.subarray(HEADER_LEN);
        const subtle = global.crypto && global.crypto.subtle;
        if (!subtle) {
            throw new Error('Web Crypto API requires HTTPS or localhost.');
        }
        const keyMaterial = await subtle.importKey(
            'raw',
            new TextEncoder().encode(passphrase),
            'PBKDF2',
            false,
            ['deriveKey']
        );
        const aesKey = await subtle.deriveKey(
            {name: 'PBKDF2', hash: 'SHA-256', salt, iterations},
            keyMaterial,
            {name: 'AES-GCM', length: 256},
            false,
            ['decrypt']
        );
        let plainBuffer;
        try {
            plainBuffer = await subtle.decrypt(
                {name: 'AES-GCM', iv, additionalData: aad},
                aesKey,
                ciphertext
            );
        } catch (_) {
            const err = new Error('Access code was not accepted.');
            err.code = 'BAD_KEY';
            throw err;
        }
        const plainView = new DataView(plainBuffer);
        if (plainBuffer.byteLength < 4) {
            throw new Error('Decrypted payload is malformed.');
        }
        const gzipLen = plainView.getUint32(0, false);
        if (gzipLen < 2 || 4 + gzipLen > plainBuffer.byteLength) {
            throw new Error('Decrypted payload length is invalid.');
        }
        const gzipBytes = new Uint8Array(plainBuffer, 4, gzipLen);
        return JSON.parse(await gunzip(gzipBytes));
    }

    function jsonResponse(status, data) {
        return new Response(JSON.stringify(data), {
            status,
            headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store'},
        });
    }

    function buildCombinedHistory(snapshot) {
        const devices = snapshot.inventory?.devices || [];
        const histories = devices
            .map(d => snapshot.histories?.[d.id])
            .filter(Boolean);
        const reports = [];
        for (const h of histories) {
            for (const report of h.reports || []) {
                reports.push({
                    ...report,
                    device_id: h.device_id,
                    device_name: h.tag,
                    provider: h.provider,
                });
            }
        }
        reports.sort((a, b) => (
            a.timestamp < b.timestamp ? -1
            : a.timestamp > b.timestamp ? 1
            : a.device_id < b.device_id ? -1
            : a.device_id > b.device_id ? 1 : 0
        ));
        const checked = histories
            .map(h => h.checked_at)
            .filter(Boolean)
            .sort()
            .at(-1) || null;
        return {
            device_id: 'all',
            tag: 'All trackers',
            provider: null,
            device_count: devices.length,
            reports,
            report_count: reports.length,
            checked_at: checked,
            latest_observation: reports.length ? reports[reports.length - 1].timestamp : null,
            collector: {
                state: 'cached',
                error: null,
                next_poll_at: null,
                snapshot_at: snapshot.generated_at || null,
            },
        };
    }

    function buildHistory(snapshot, requestedId, includePackets) {
        const id = requestedId || snapshot.inventory?.default_device || null;
        if (!id) {
            return {
                device_id: null,
                tag: 'Gantumoote',
                provider: null,
                reports: [],
                report_count: 0,
                checked_at: null,
                latest_observation: null,
                collector: {
                    state: 'cached',
                    error: null,
                    next_poll_at: null,
                    snapshot_at: snapshot.generated_at || null,
                },
            };
        }
        if (id === 'all') {
            return buildCombinedHistory(snapshot);
        }
        const entry = snapshot.histories?.[id];
        if (!entry) return null;
        const result = {
            ...entry,
            collector: {
                ...(entry.collector || {}),
                state: 'cached',
                error: null,
                next_poll_at: null,
                snapshot_at: snapshot.generated_at || null,
            },
        };
        if (includePackets && entry.provider === 'hubble') {
            result.packets = snapshot.packets?.[id] || [];
        }
        return result;
    }

    function createApiHandler(snapshot) {
        const stamp = snapshot.generated_at
            ? new Date(snapshot.generated_at).toLocaleString()
            : 'an earlier sync';
        const readOnlyMsg = 'Read-only cached mirror. Change settings on the live Pi dashboard.';
        const fetchMsg = 'Cached snapshot from ' + stamp + '. Live fetching requires the Pi.';
        const inventory = {
            ...(snapshot.inventory || {devices: [], connections: [], default_device: null, apple_poll_minutes: 20}),
            apple_sign_in_reason: null,
        };
        const bleSnapshot = snapshot.ble_live
            ? {...snapshot.ble_live, active: false}
            : {active: false, tags: []};

        return function handleApi(pathname, search, method) {
            const query = new URLSearchParams(search);
            if (pathname === '/session') {
                return jsonResponse(200, {});
            }
            if (pathname === '/api/devices' && method === 'GET') {
                return jsonResponse(200, inventory);
            }
            if (pathname === '/api/history' && method === 'GET') {
                const history = buildHistory(snapshot, query.get('device'), query.get('packets') === '1');
                return history
                    ? jsonResponse(200, history)
                    : jsonResponse(404, {error: 'Device not found'});
            }
            if (pathname === '/api/packets' && method === 'GET') {
                const id = query.get('device') || inventory.default_device;
                if (!id) return jsonResponse(200, {packets: []});
                if (!snapshot.histories?.[id]) return jsonResponse(404, {error: 'Device not found'});
                return jsonResponse(200, {packets: snapshot.packets?.[id] || []});
            }
            if (pathname === '/api/ble/live' && method === 'GET') {
                return jsonResponse(200, bleSnapshot);
            }
            if (pathname === '/api/connections/apple/fetch') {
                return jsonResponse(400, {error: fetchMsg});
            }
            if (pathname === '/api/push-config' || pathname === '/api/subscribe' || pathname === '/api/test-push') {
                return jsonResponse(400, {error: 'Notifications require the live Pi dashboard.'});
            }
            if (pathname.startsWith('/api/') || pathname.startsWith('/shares')) {
                return jsonResponse(400, {error: readOnlyMsg});
            }
            return null;
        };
    }

    const exportsObj = {
        MAGIC,
        HEADER_LEN,
        decryptSnapshot,
        buildHistory,
        createApiHandler,
    };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = exportsObj;
    }
    global.GantuMirrorCrypto = exportsObj;

    if (typeof document === 'undefined') return;

    // Never keep an access code in the URL hash.
    const viewParams = new URLSearchParams(location.hash.slice(1));
    if (viewParams.has('access')) {
        viewParams.delete('access');
        history.replaceState(null, '', viewParams.toString() ? '#' + viewParams.toString() : location.pathname);
    }

    const form = document.getElementById('mirrorLogin');
    const input = document.getElementById('mirrorCode');
    const button = document.getElementById('mirrorSubmit');
    const status = document.getElementById('mirrorStatus');
    const template = document.getElementById('mirrorAppTemplate');
    if (!form || !input || !button || !status || !template) return;

    const nativeFetch = global.fetch.bind(global);
    let snapshotPromise = null;

    function loadEncryptedSnapshot() {
        if (!snapshotPromise) {
            snapshotPromise = nativeFetch('./snapshot.bin', {cache: 'no-store'}).then(async response => {
                if (!response.ok) throw new Error('Encrypted snapshot unavailable (HTTP ' + response.status + ').');
                return response.arrayBuffer();
            }).catch(error => {
                snapshotPromise = null;
                throw error;
            });
        }
        return snapshotPromise;
    }

    // Pre-fetch the ciphertext while the user types or pastes the access code.
    loadEncryptedSnapshot().catch(() => {});

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src;
            script.onload = resolve;
            script.onerror = () => reject(new Error('Could not load ' + src));
            document.body.appendChild(script);
        });
    }

    function adaptMirrorDom(snapshot) {
        const stamp = snapshot.generated_at ? new Date(snapshot.generated_at).toLocaleString() : '';
        const subtitle = document.querySelector('.brand span');
        if (subtitle) subtitle.textContent = stamp ? 'Cached · ' + stamp : 'Cached mirror';

        // Hide Pi-only routes so no link leads to a dead 404 on GitHub Pages.
        for (const link of document.querySelectorAll('a[href="/flash"], a[href="/shares"]')) {
            link.hidden = true;
        }
        for (const link of document.querySelectorAll('a[href^="/guides/"]')) {
            link.href = 'https://github.com/pvnkmrksk/gantumoote#readme';
        }
        const actions = document.querySelector('.header-actions');
        if (actions) {
            if (typeof snapshot.source_url === 'string' && snapshot.source_url.startsWith('https://')) {
                const live = document.createElement('a');
                live.className = 'icon-button mirror-live-link';
                live.href = snapshot.source_url;
                live.target = '_blank';
                live.rel = 'noopener noreferrer';
                live.textContent = 'Live Pi';
                live.title = 'Open the live Raspberry Pi dashboard';
                actions.insertBefore(live, document.getElementById('settingsButton'));
            }
            const lock = document.createElement('button');
            lock.type = 'button';
            lock.id = 'mirrorLock';
            lock.className = 'icon-button';
            lock.textContent = 'Lock';
            lock.title = 'Clear decrypted history from memory';
            lock.onclick = () => location.reload();
            actions.insertBefore(lock, document.getElementById('settingsButton'));
        }
    }

    async function mountDashboard(snapshot) {
        const handleApi = createApiHandler(snapshot);
        global.GANTU_MIRROR = true;
        global.GANTU_ASSET_BASE = './assets/';
        global.GANTU_WATERCOLOR_TILES = WATERCOLOR_TILES;

        const requested = new URLSearchParams(location.hash.slice(1)).get('device');
        const initialHistory = buildHistory(snapshot, requested, true) || buildHistory(snapshot, null, true);
        // Never keep the real access code in WALK_BOOT or localStorage on github.io.
        global.WALK_BOOT = {access: 'mirror', history: initialHistory};

        global.fetch = (inputArg, init) => {
            const rawUrl = typeof inputArg === 'string' ? inputArg : (inputArg && inputArg.url) || '';
            const method = ((init && init.method) || (inputArg && inputArg.method) || 'GET').toUpperCase();
            try {
                const parsed = new URL(rawUrl, location.href);
                if (parsed.origin === location.origin) {
                    const response = handleApi(parsed.pathname, parsed.search, method);
                    if (response) return Promise.resolve(response);
                }
            } catch (_) {}
            return nativeFetch(inputArg, init);
        };

        document.body.className = 'map-view';
        document.body.replaceChildren(template.content.cloneNode(true));
        adaptMirrorDom(snapshot);

        for (const src of APP_SCRIPTS) {
            await loadScript(src);
        }
    }

    form.onsubmit = async event => {
        event.preventDefault();
        const code = input.value.trim();
        if (!code || button.disabled) return;
        button.disabled = true;
        status.textContent = 'Decrypting cached snapshot…';
        try {
            const encrypted = await loadEncryptedSnapshot();
            const snapshot = await decryptSnapshot(encrypted, code);
            input.value = '';
            await mountDashboard(snapshot);
        } catch (error) {
            status.textContent = error.code === 'BAD_KEY'
                ? 'Access code was not accepted.'
                : (error.message || 'Could not unlock the cached snapshot.');
            input.focus();
            input.select();
            button.disabled = false;
        }
    };
})(typeof window !== 'undefined' ? window : globalThis);
