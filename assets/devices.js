(() => {
    'use strict';

    const $ = id => document.getElementById(id);
    const boot = window.WALK_BOOT;
    const ASSET_BASE = window.GANTU_ASSET_BASE || '/assets/';
    const selected = () => new URLSearchParams(location.hash.slice(1)).get('device') ||
        new URLSearchParams(location.search).get('device');

    async function request(path, data) {
        const headers = {Authorization: 'Bearer ' + boot.access};
        const options = {cache: 'no-store', headers};
        if (data) {
            headers['Content-Type'] = 'application/json';
            options.method = 'POST';
            options.body = JSON.stringify(data);
        }
        const response = await fetch(path, options);
        const body = await response.json();
        if (!response.ok) throw Error(body.error || 'Request failed');
        return body;
    }

    function node(tag, text) {
        const element = document.createElement(tag);
        element.textContent = text;
        return element;
    }

    function action(icon, text, onClick) {
        const button = node('button', '');
        button.type = 'button';
        const glyph = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        glyph.setAttribute('class', 'icon');
        glyph.setAttribute('aria-hidden', 'true');
        glyph.setAttribute('focusable', 'false');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', ASSET_BASE + 'icons.svg#' + icon);
        glyph.append(use);
        button.append(glyph, node('span', text));
        if (icon === 'trash') button.classList.add('danger-action');
        button.onclick = onClick;
        return button;
    }

    function switchDevice(id, tracker = trackerData.find(device => device.id === id), reveal = true) {
        setPickerOpen(false, reveal && !pickerOptions.hidden);
        if (reveal && dialog.open) dialog.close();
        if (id === selected()) {
            if (reveal) showSelectedTracker(id, tracker, true);
            return;
        }
        const params = new URLSearchParams(location.hash.slice(1));
        const url = new URL(location.href);
        if (id) {
            params.set('device', id);
            url.searchParams.set('device', id);
        } else {
            params.delete('device');
            url.searchParams.delete('device');
        }
        params.delete('at');
        params.delete('c');
        params.delete('z');
        params.set('lo', '0');
        params.set('hi', '1000');
        url.hash = params.toString();
        history.replaceState(null, '', url);
        showSelectedTracker(id, tracker, reveal);
    }

    function showKeyForm(device) {
        const form = $('hubbleKeyForm');
        form.reset();
        form.elements.device_id.value = device.id;
        $('hubbleKeyName').textContent = device.name + ' encryption key';
        $('hubbleKeyMessage').textContent = '';
        form.hidden = false;
        form.elements.private_key.focus();
    }

    async function updateTracker(path, data, message) {
        const feedback = $('inventoryMessage');
        try {
            await request(path, data);
            feedback.textContent = message;
            if (loading) await loading;
            await load();
        } catch (error) {
            feedback.textContent = error.message;
        }
    }

    function deviceCommands(device) {
        const {id, name, provider, active, key_saved} = device;
        const buttons = [];
        const add = (icon, label, run) => {
            const button = action(icon, label, () => {
                closeDeviceMenu(true);
                run();
            });
            button.setAttribute('role', 'menuitem');
            button.tabIndex = -1;
            buttons.push(button);
        };
        if (provider === 'openhaystack') {
            add('edit', 'Rename tracker', () => {
                const entered = prompt('New name for ' + name, name);
                if (entered === null || entered.trim() === name) return;
                const next = entered.trim();
                updateTracker('/api/devices/rename', {id, name: next}, 'Tracker renamed to ' + next + '.');
            });
            add(active ? 'poll-off' : 'poll', active ? 'Pause polling' : 'Resume polling', () =>
                updateTracker('/api/devices/update', {id, active: !active},
                    (active ? 'Polling paused for ' : 'Polling resumed for ') + name + '.'));
            const tempOn = device.status_format === 'temp_half_c';
            add('thermometer', tempOn ? 'Turn off temperature readings' : 'Read temperature', () =>
                updateTracker('/api/devices/status-format', {id, status_format: tempOn ? null : 'temp_half_c'},
                    tempOn ? 'Temperature readings turned off for ' + name + '.' : 'Temperature readings enabled for ' + name + '.'));
        } else {
            add('key', key_saved ? 'Replace encryption key' : 'Add encryption key', () => showKeyForm(device));
            const step = device.temp_unit === 0.5 ? 0.01 : 0.5;
            add('thermometer', 'Use ' + step + ' °C temperature steps', () =>
                updateTracker('/api/devices/temp-unit', {id, temp_unit: step},
                    name + ' now uses ' + step + ' °C temperature steps.'));
        }
        add('trash', 'Remove tracker', async () => {
            if (!confirm('Remove ' + name + ' from the dashboard? Its history and keys stay on this host.')) return;
            if ($('hubbleKeyForm').elements.device_id.value === id) hideKeyForm();
            await updateTracker('/api/devices/delete', {id}, name + ' was removed from the dashboard.');
        });
        return buttons;
    }

    function renderDevice(device) {
        const {id, name, provider, active, state, report_count, packet_count} = device;
        const row = node('div', '');
        row.className = 'inventory-row';
        row.dataset.device = id;
        const apple = provider === 'openhaystack';
        const providerName = apple ? 'OpenHaystack' : 'Hubble';
        const status = !active ? 'Paused' : {
            ok: apple ? 'Polling on' : 'Connected',
            polling: 'Checking…',
            waiting: report_count ? 'Check scheduled' : 'Awaiting first check',
            needs_login: 'Apple sign-in needed',
            needs_connection: 'Reconnect Hubble',
            backoff: device.error === 'ClockUnsynchronized' ? 'Syncing clock' : 'Retry scheduled',
        }[state] || state.replaceAll('_', ' ');
        const countLabel = report_count + (report_count === 1 ? ' sighting' : ' sightings');
        const details = node('div', '');
        details.className = 'inventory-details';
        details.append(node('strong', name));
        const meta = node('div', '');
        meta.className = 'inventory-meta';
        const statusLabel = node('span', status);
        statusLabel.className = 'inventory-status';
        statusLabel.dataset.state = active ? state : 'paused';
        meta.append(node('small', providerName + ' · ' + countLabel + (apple ? '' : ' · ' + packet_count + ' packets')), statusLabel);
        details.append(meta);
        const actions = node('div', '');
        actions.className = 'inventory-actions';
        actions.setAttribute('role', 'group');
        actions.setAttribute('aria-label', 'Actions for ' + name);
        const view = action('target', 'View map', () => switchDevice(id));
        view.dataset.action = 'map';
        view.dataset.tooltip = 'Show ' + name + ' on the map';
        const manage = action('down', 'Manage', event => openDeviceMenu(event.currentTarget, device));
        manage.dataset.action = 'manage';
        manage.dataset.tooltip = 'Settings for ' + name;
        manage.setAttribute('aria-haspopup', 'menu');
        manage.setAttribute('aria-controls', 'deviceActionMenu');
        manage.setAttribute('aria-expanded', 'false');
        actions.append(view, manage);
        row.append(details, actions);
        return row;
    }

    function sensorText(sensors) {
        return `${sensors.vcc_v.toFixed(3)} V · ${sensors.temp_c.toFixed(2)} °C · ${sensors.adv_count.toLocaleString()} adverts`;
    }

    let packetSignature;
    function renderPackets(packets) {
        const signature = JSON.stringify(packets);
        if (signature === packetSignature) return;
        packetSignature = signature;
        const latest = packets.find(packet => packet.sensors);
        $('latestSensors').hidden = !latest;
        if (latest) {
            $('sensorValues').textContent = sensorText(latest.sensors);
            $('sensorTime').textContent = new Date(latest.timestamp).toLocaleString();
        }
        $('packetList').replaceChildren(...packets.slice(0, 10).map(packet => {
            const row = document.createElement('details');
            const date = new Date(packet.timestamp).toLocaleString();
            const summary = node('summary', packet.sensors ? date + ' · ' + sensorText(packet.sensors) : date);
            row.append(summary, node('pre', JSON.stringify(packet.packet, null, 2)));
            return row;
        }));
        $('packetSection').hidden = !packets.length;
    }

    const signInEndpoint = '/api/connections/apple/sign-in';
    const signInPanel = $('appleSignIn');
    const signInReason = $('appleSignInReason');
    const signInMessage = $('appleSignInMessage');
    const openSignIn = $('openAppleSignIn');
    const signInNeeded = $('appleSignInNeeded');
    const credentials = $('appleCredentials');
    const verification = $('appleVerification');
    let appleAttempt;
    let appleNeedsSetup = false;
    let appleSignInReason;
    let appleSignInBusy = false;

    function showAppleReason(reason, provider) {
        appleSignInReason = reason;
        const messages = {
            AppleSetupRequired: 'Apple setup is missing on the host. See the OpenHaystack setup guide.',
            AppleSessionMissing: 'The host has no saved Apple session. Sign in to start Find My collection.',
            AppleIdentityMismatch: 'The saved Apple session belongs to a different machine identity. Sign in again on this host.',
        };
        signInReason.textContent = reason ? (messages[reason] ||
            'Apple rejected the saved Find My session. Sign in again to resume automatic fetching.') : '';
        signInReason.hidden = !reason;
        signInNeeded.hidden = !reason || provider === 'hubble';
        appleNeedsSetup = reason === 'AppleSetupRequired';
        openSignIn.textContent = appleNeedsSetup ? 'OpenHaystack setup' : 'Sign in to Apple';
    }

    function showAppleSignIn() {
        openDevices('collectionPanel');
        if (appleNeedsSetup) {
            location.assign('/guides/openhaystack');
            return;
        }
        signInPanel.hidden = false;
        openSignIn.setAttribute('aria-expanded', 'true');
        if (!appleAttempt && !appleSignInBusy) {
            credentials.hidden = false;
            signInMessage.textContent = '';
        }
        const field = !verification.hidden ? verification.elements.code : credentials.elements.email;
        field.focus();
    }

    function renderAppleAttempt(result) {
        credentials.hidden = ['working', 'verification', 'signed_in'].includes(result.state);
        verification.hidden = result.state !== 'verification';
        if (result.state === 'working') {
            signInMessage.textContent = 'Signing in to Apple…';
            setTimeout(pollAppleAttempt, 800);
            return;
        }
        if (result.state === 'verification') {
            signInMessage.textContent = result.prompt_sent
                ? 'Approve the request on your trusted Apple device, then enter its six-digit code.'
                : 'Use Get Verification Code on your trusted Apple device, then enter the six-digit code.';
            if (dialog.open && !$('collectionPanel').hidden) verification.elements.code.focus();
            return;
        }
        appleAttempt = undefined;
        if (result.state === 'signed_in') {
            credentials.reset();
            showAppleReason(null);
            signInMessage.textContent = 'Signed in to Apple. Find My collection will resume automatically.';
            document.dispatchEvent(new Event('gantu:refresh'));
        } else {
            signInMessage.textContent = result.error || 'Apple sign-in cancelled.';
        }
    }

    async function pollAppleAttempt() {
        try {
            renderAppleAttempt(await request(signInEndpoint, {action: 'status', id: appleAttempt}));
        } catch (error) {
            renderAppleAttempt({state: 'failed', error: error.message});
        }
    }

    async function sendAppleSignIn(data) {
        if (appleSignInBusy) return;
        appleSignInBusy = true;
        const buttons = signInPanel.querySelectorAll('button');
        buttons.forEach(button => { button.disabled = true; });
        signInMessage.textContent = 'Contacting Gantumoote…';
        try {
            const result = await request(signInEndpoint, data);
            appleAttempt = result.id;
            renderAppleAttempt(result);
        } catch (error) {
            signInMessage.textContent = error.message;
            if (data.id && data.action !== 'start') {
                try {
                    const state = await request(signInEndpoint, {action: 'status', id: data.id});
                    if (state.state !== 'verification') renderAppleAttempt(state);
                } catch {
                    renderAppleAttempt({state: 'failed', error: error.message});
                }
            }
        } finally {
            appleSignInBusy = false;
            buttons.forEach(button => { button.disabled = false; });
        }
    }

    openSignIn.onclick = showAppleSignIn;
    signInNeeded.onclick = showAppleSignIn;
    credentials.onsubmit = event => {
        event.preventDefault();
        const password = credentials.elements.password;
        const data = {action: 'start', email: credentials.elements.email.value, password: password.value};
        password.value = '';
        sendAppleSignIn(data);
    };
    verification.onsubmit = event => {
        event.preventDefault();
        const code = verification.elements.code;
        const data = {action: 'verify', id: appleAttempt, code: code.value};
        code.value = '';
        sendAppleSignIn(data);
    };
    $('cancelAppleSignIn').onclick = () => {
        verification.reset();
        sendAppleSignIn({action: 'cancel', id: appleAttempt});
    };
    if (boot.history.collector?.state === 'needs_login') showAppleReason(boot.history.collector.error);

    const pollForm = $('applePollForm');
    const pollMinutes = pollForm.elements.minutes;
    const pollMessage = $('applePollMessage');
    const pollWarning = $('applePollWarning');

    function updatePollWarning() {
        pollWarning.hidden = pollMinutes.value === pollMinutes.defaultValue;
    }

    pollMinutes.addEventListener('input', updatePollWarning);

    const status = $('status');
    const picker = $('trackerPicker');
    const pickerButton = $('trackerPickerButton');
    const pickerOptions = $('trackerOptions');
    const seenPrefix = 'gantumoote-seen:';
    const viewed = new Map();
    const relative = new Intl.RelativeTimeFormat(undefined, {numeric: 'always'});
    const nameOrder = new Intl.Collator(undefined, {numeric: true});
    let trackerData = [];
    let pickerSignature;
    let typeahead = '';
    let typedAt = 0;
    let updatingOptions = false;

    function receiptKey(id) {
        return seenPrefix + id;
    }

    function lastViewed(id) {
        try {
            return localStorage.getItem(receiptKey(id)) || viewed.get(id) || '';
        } catch (error) {
            return viewed.get(id) || '';
        }
    }

    function recordViewed({deviceId, receivedAt}) {
        if (document.visibilityState !== 'visible' || $('deviceDialog').open || !deviceId || deviceId === 'all' ||
            selected() !== deviceId || !receivedAt || receivedAt <= lastViewed(deviceId)) return;
        viewed.set(deviceId, receivedAt);
        try { localStorage.setItem(receiptKey(deviceId), receivedAt); } catch (error) {}
        drawTrackerPicker();
    }

    function hasUnseenReports(device) {
        return Boolean(device.last_received_at && device.last_received_at > lastViewed(device.id));
    }

    function ago(value) {
        if (!value) return 'No reports';
        const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60000));
        if (minutes === 0) return 'Just now';
        if (minutes < 60) return relative.format(-minutes, 'minute');
        if (minutes < 1440) return relative.format(-Math.floor(minutes / 60), 'hour');
        return relative.format(-Math.floor(minutes / 1440), 'day');
    }

    function recency(value) {
        if (!value) return 'none';
        const hours = (Date.now() - Date.parse(value)) / 3600000;
        if (hours < 1) return 'fresh';
        if (hours < 24) return 'recent';
        if (hours < 168) return 'older';
        return 'stale';
    }

    function createTrackerOption({id, name, provider, latest, unread}) {
        const option = node('button', '');
        option.type = 'button';
        option.className = 'tracker-option';
        option.tabIndex = -1;
        option.dataset.tracker = id;
        option.dataset.recency = recency(latest);
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(selected() === id));
        const body = node('span', '');
        body.className = 'tracker-option-name';
        const heading = node('strong', name);
        const marker = node('span', unread ? 'Unseen reports' : '');
        marker.className = 'tracker-option-dot';
        marker.dataset.unseen = String(unread);
        const sub = node('small', provider);
        body.append(heading, sub);
        const age = id === 'all' ? '' : ago(latest);
        const when = node(latest ? 'time' : 'span', age);
        when.className = 'tracker-option-age';
        if (latest) {
            when.dateTime = latest;
            when.setAttribute('aria-label', 'Last reported ' + age);
        }
        option.append(marker, body, when);
        option.onclick = () => {
            if (selected() === id) setPickerOpen(false, true);
            else switchDevice(id);
        };
        return option;
    }

    function drawTrackerPicker() {
        const current = selected();
        const devices = [...trackerData].sort((a, b) => {
            const recentFirst = (b.latest_report_at || '').localeCompare(a.latest_report_at || '');
            return recentFirst || nameOrder.compare(a.name, b.name);
        }).map(device => ({
            id: device.id,
            name: device.name,
            provider: device.provider === 'hubble' ? 'Hubble' : 'OpenHaystack',
            latest: device.latest_report_at,
            unread: hasUnseenReports(device),
        }));
        const all = {id: 'all', name: 'All trackers', provider: devices.length + (devices.length === 1 ? ' tracker' : ' trackers')};
        const unread = devices.some(device => device.unread);
        const selection = devices.find(device => device.id === current);
        $('trackerPickerValue').textContent = current === 'all' ? all.name : selection?.name || 'No trackers';
        const badge = $('trackerUnreadLabel');
        badge.hidden = !unread;
        if (unread) badge.setAttribute('aria-label', 'Unseen reports');
        else badge.removeAttribute('aria-label');
        pickerButton.disabled = !devices.length;
        const signature = JSON.stringify([current, devices.map(device => [device, ago(device.latest), recency(device.latest)])]);
        if (signature === pickerSignature) return;
        pickerSignature = signature;
        const focused = pickerOptions.contains(document.activeElement) && document.activeElement.dataset.tracker;
        const options = devices.length ? [all, ...devices].map(createTrackerOption) : [];
        updatingOptions = true;
        pickerOptions.replaceChildren(...options);
        if (focused && !pickerOptions.hidden) {
            (options.find(option => option.dataset.tracker === focused) || options[0] || pickerButton).focus();
        }
        updatingOptions = false;
    }

    function setPickerOpen(open, focus = false) {
        pickerOptions.hidden = !open;
        pickerButton.setAttribute('aria-expanded', String(open));
        if (open) {
            const option = pickerOptions.querySelector('[aria-selected=true]') || pickerOptions.firstElementChild;
            option?.focus();
        } else if (focus) {
            pickerButton.focus();
        }
    }

    pickerButton.onclick = () => setPickerOpen(pickerOptions.hidden);
    pickerButton.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setPickerOpen(true);
        }
    });
    pickerOptions.addEventListener('keydown', event => {
        const options = [...pickerOptions.querySelectorAll('[role=option]')];
        if (event.key === 'Escape') {
            event.stopPropagation();
            setPickerOpen(false, true);
            return;
        }
        const index = options.indexOf(document.activeElement);
        const offset = {ArrowDown: 1, ArrowUp: -1}[event.key];
        if (offset || event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            const next = offset ? (index + offset + options.length) % options.length : event.key === 'Home' ? 0 : options.length - 1;
            options[next]?.focus();
        } else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
            typeahead = (Date.now() - typedAt < 650 ? typeahead : '') + event.key.toLocaleLowerCase();
            typedAt = Date.now();
            options.find(option => option.querySelector('strong').textContent.toLocaleLowerCase().startsWith(typeahead))?.focus();
        }
    });
    picker.addEventListener('focusout', event => {
        if (!updatingOptions && !picker.contains(event.relatedTarget)) setPickerOpen(false);
    });
    document.addEventListener('pointerdown', event => {
        if (!picker.contains(event.target)) setPickerOpen(false);
    });
    window.addEventListener('storage', event => {
        if (!event.key || event.key.startsWith(seenPrefix)) drawTrackerPicker();
    });
    document.addEventListener('gantu:viewed-tracker', event => recordViewed(event.detail));
    document.addEventListener('gantu:open-tracker', event => switchDevice(event.detail));
    document.addEventListener('gantu:tracker-packets', event => renderPackets(event.detail));

    let shownTracker = selected();

    function showSelectedTracker(id, tracker, reveal = false) {
        shownTracker = id;
        showAppleReason(appleSignInReason, tracker?.provider);
        drawTrackerPicker();
        document.dispatchEvent(new CustomEvent('gantu:tracker-select', {
            detail: {id, name: tracker?.name, reveal}
        }));
    }

    function showTrackerFromUrl() {
        const id = selected();
        if (id !== shownTracker) showSelectedTracker(id, trackerData.find(device => device.id === id));
    }

    window.addEventListener('hashchange', showTrackerFromUrl);
    window.addEventListener('popstate', showTrackerFromUrl);

    const inventory = $('deviceInventory');
    let inventorySignature;
    let loading;
    async function load({fresh = false} = {}) {
        if (loading) {
            if (!fresh) return loading;
            await loading;
            return load();
        }
        loading = (async () => {
            try {
                const requestedTracker = selected();
                const data = await request('/api/devices');
                const current = selected();
                trackerData = data.devices;
                showAppleReason(data.apple_sign_in_reason, data.devices.find(device => device.id === current)?.provider);
                const minutes = String(data.apple_poll_minutes);
                if (!pollMinutes.defaultValue || pollMinutes.value === pollMinutes.defaultValue) {
                    pollMinutes.value = minutes;
                }
                pollMinutes.defaultValue = minutes;
                updatePollWarning();
                status.dataset.intervalMinutes = minutes;
                if (current === requestedTracker && current !== 'all' && current !== data.default_device
                    && !data.devices.some(d => d.id === current)) {
                    switchDevice(data.default_device, undefined, false);
                } else {
                    drawTrackerPicker();
                }
                const signature = JSON.stringify(data.devices);
                if (signature !== inventorySignature) {
                    const active = menuAnchor || document.activeElement;
                    const focusedRow = inventory.contains(active) && active.closest('.inventory-row');
                    closeDeviceMenu();
                    clearDeviceTooltip();
                    const controlIndex = focusedRow && [...focusedRow.querySelectorAll('button')].indexOf(active);
                    const rows = data.devices.map(renderDevice);
                    inventory.replaceChildren(...(rows.length ? rows : [node('p', 'No devices yet. Use Add device to get started.')]));
                    if (focusedRow) {
                        const row = rows.find(row => row.dataset.device === focusedRow.dataset.device);
                        (row?.querySelectorAll('button')[controlIndex] || $('showDevices')).focus();
                    }
                    inventorySignature = signature;
                }
                const savedKeyDevice = $('hubbleKeyForm').elements.device_id.value;
                if (savedKeyDevice && !data.devices.some(d => d.id === savedKeyDevice)) hideKeyForm();
                $('connectionStatus').textContent = data.connections.length
                    ? data.connections.map(c => `Hubble ${c.org_id}: ${c.state.replaceAll('_', ' ')}${c.error ? ' (' + c.error + ')' : ''}`).join('\n')
                    : 'Enter your organization ID and a read-only API token to connect Hubble.';
                $('deviceMessage').textContent = '';
                document.dispatchEvent(new CustomEvent('gantu:tracker-inventory', {detail: data.devices}));
            } catch (error) {
                $('deviceMessage').textContent = error.message;
            }
        })();
        try {
            return await loading;
        } finally {
            loading = null;
        }
    }

    function hideKeyForm() {
        const form = $('hubbleKeyForm');
        form.reset();
        form.hidden = true;
    }

    const dialog = $('deviceDialog');
    const menu = $('deviceActionMenu');
    const tooltip = $('deviceActionTooltip');
    let menuAnchor;
    let tooltipAnchor;

    function positionFloating(element, anchor) {
        const panel = dialog.getBoundingClientRect();
        const target = anchor.getBoundingClientRect();
        const {width, height} = element.getBoundingClientRect();
        const edge = 8;
        const left = Math.max(panel.left + edge, Math.min(target.right - width, panel.right - width - edge));
        const below = target.bottom + edge;
        const above = target.top - height - edge;
        const top = below + height <= panel.bottom - edge ? below : Math.max(panel.top + edge, above);
        element.style.left = left + 'px';
        element.style.top = top + 'px';
    }

    function clearDeviceTooltip() {
        tooltipAnchor?.removeAttribute('aria-describedby');
        tooltipAnchor = undefined;
        tooltip.hidden = true;
    }

    function showDeviceTooltip(anchor) {
        if (!menu.hidden || tooltipAnchor === anchor) return;
        clearDeviceTooltip();
        tooltipAnchor = anchor;
        tooltip.textContent = anchor.dataset.tooltip;
        tooltip.hidden = false;
        anchor.setAttribute('aria-describedby', tooltip.id);
        positionFloating(tooltip, anchor);
    }

    function closeDeviceMenu(restoreFocus = false) {
        if (menu.hidden) return;
        const anchor = menuAnchor;
        menuAnchor = undefined;
        menu.hidden = true;
        anchor.setAttribute('aria-expanded', 'false');
        if (restoreFocus) anchor.focus({preventScroll: true});
    }

    function openDeviceMenu(anchor, device) {
        clearDeviceTooltip();
        const wasOpen = menuAnchor === anchor;
        closeDeviceMenu();
        if (wasOpen) return;
        menuAnchor = anchor;
        menu.setAttribute('aria-label', 'Manage ' + device.name);
        menu.replaceChildren(...deviceCommands(device));
        menu.hidden = false;
        anchor.setAttribute('aria-expanded', 'true');
        positionFloating(menu, anchor);
        menu.firstElementChild.focus({preventScroll: true});
    }

    dialog.addEventListener('pointerover', event => {
        const anchor = event.target.closest('[data-tooltip]');
        if (anchor && event.pointerType === 'mouse') showDeviceTooltip(anchor);
    });
    dialog.addEventListener('pointerout', event => {
        if (tooltipAnchor && !tooltipAnchor.contains(event.relatedTarget)) clearDeviceTooltip();
    });
    dialog.addEventListener('focusin', event => {
        if (event.target.matches('[data-tooltip]:focus-visible')) showDeviceTooltip(event.target);
    });
    dialog.addEventListener('focusout', event => {
        if (tooltipAnchor === event.target) clearDeviceTooltip();
    });
    dialog.addEventListener('pointerdown', event => {
        if (menuAnchor && !menu.contains(event.target) && !menuAnchor.contains(event.target)) closeDeviceMenu();
    });
    dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape' && (!menu.hidden || !tooltip.hidden)) {
            event.preventDefault();
            event.stopPropagation();
            closeDeviceMenu(true);
            clearDeviceTooltip();
        } else if (event.key === 'Tab' && !menu.hidden) {
            closeDeviceMenu(true);
        }
    });
    menu.addEventListener('keydown', event => {
        const options = [...menu.querySelectorAll('button')];
        const focused = options.indexOf(document.activeElement);
        const offsets = {ArrowDown: 1, ArrowUp: -1};
        if (event.key === 'Home') options[0].focus();
        else if (event.key === 'End') options.at(-1).focus();
        else if (offsets[event.key]) options[(focused + offsets[event.key] + options.length) % options.length].focus();
        else return;
        event.preventDefault();
    });
    function updateFloatingPositions() {
        clearDeviceTooltip();
        if (menuAnchor) positionFloating(menu, menuAnchor);
    }
    dialog.addEventListener('scroll', updateFloatingPositions);
    window.addEventListener('resize', updateFloatingPositions);

    const panelButtons = [...dialog.querySelectorAll('[data-device-panel]')];
    function showPanel(id) {
        closeDeviceMenu();
        clearDeviceTooltip();
        for (const button of panelButtons) {
            const panel = button.dataset.devicePanel;
            const selected = panel === id;
            button.setAttribute('aria-pressed', String(selected));
            $(panel).hidden = !selected;
        }
        dialog.scrollTop = 0;
    }
    function openDevices(panel) {
        showPanel(panel);
        if (!dialog.open) dialog.showModal();
        panelButtons.find(button => button.dataset.devicePanel === panel).focus();
    }
    for (const button of panelButtons) {
        button.onclick = () => showPanel(button.dataset.devicePanel);
    }
    $('addDeviceButton').onclick = () => openDevices('inventoryPanel');
    $('closeDeviceDialog').onclick = () => dialog.close();
    dialog.addEventListener('close', () => {
        if (dialog.open) return;
        closeDeviceMenu();
        clearDeviceTooltip();
        hideKeyForm();
        credentials.elements.password.value = '';
        verification.elements.code.value = '';
    });
    document.addEventListener('gantu:add-device', () => openDevices('addPanel'));
    $('cancelHubbleKey').onclick = hideKeyForm;

    pollForm.onsubmit = async event => {
        event.preventDefault();
        const button = event.submitter || pollForm.querySelector('button[type="submit"]');
        button.disabled = true;
        try {
            const result = await request('/api/connections/apple/poll', {
                minutes: pollMinutes.valueAsNumber
            });
            pollMinutes.defaultValue = pollMinutes.value = String(result.minutes);
            updatePollWarning();
            status.dataset.intervalMinutes = String(result.minutes);
            document.dispatchEvent(new Event('gantu:refresh'));
            pollMessage.textContent = 'Poll interval saved.';
        } catch (error) {
            pollMessage.textContent = error.message;
        } finally {
            button.disabled = false;
        }
    };

    $('hubbleKeyForm').onsubmit = async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const msg = $('hubbleKeyMessage');
        msg.textContent = 'Saving…';
        try {
            await request('/api/devices/hubble-key', {
                id: form.elements.device_id.value,
                private_key: form.elements.private_key.value
            });
            hideKeyForm();
            $('inventoryMessage').textContent = 'Hubble device key saved on the host.';
            await load();
        } catch (error) {
            msg.textContent = error.message;
        }
    };

    $('addOpenHaystack').onsubmit = async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const msg = $('deviceFormMessage');
        msg.textContent = 'Saving…';
        const name = form.elements.name.value.trim();
        try {
            const result = await request('/api/devices', {
                name,
                private_key: form.elements.private_key.value
            });
            form.reset();
            switchDevice(result.id, {name, provider: 'openhaystack'});
            load({fresh: true});
        } catch (error) {
            msg.textContent = error.message;
        }
    };

    $('connectHubble').onsubmit = async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const msg = $('hubbleFormMessage');
        msg.textContent = 'Saving…';
        try {
            await request('/api/connections/hubble', {
                org_id: form.elements.org_id.value,
                token: form.elements.token.value
            });
            form.elements.token.value = '';
            msg.textContent = 'Saved on the host. Check the connection status below.';
            await load();
        } catch (error) {
            msg.textContent = error.message;
        }
    };

    recordViewed({deviceId: boot.history.device_id, receivedAt: boot.history.last_received_at});
    load();
    setInterval(load, 15000);
    document.addEventListener('gantu:refresh', load);
})();
