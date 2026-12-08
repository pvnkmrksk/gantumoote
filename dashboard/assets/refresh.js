(() => {
    'use strict';

    const endpoint = '/api/connections/apple/fetch';
    const headers = {Authorization: 'Bearer ' + window.WALK_BOOT.access};
    const toolbar = document.querySelector('.dashboard-header');
    const indicator = document.getElementById('pullRefresh');
    const indicatorLabel = indicator.querySelector('span');
    const dialog = document.getElementById('deviceDialog');
    const buttons = ['refreshDashboard', 'fetchAppleNow'].map(id => document.getElementById(id));
    const afterSignIn = history.state?.gantuViewReload;
    if (afterSignIn) {
        const {gantuViewReload, ...viewState} = history.state;
        history.replaceState(viewState, '');
    }

    let pending = false;
    let messageTimeout;
    function announce(message) {
        if (dialog.open) {
            document.getElementById('dialogRefreshStatus').textContent = message;
        } else {
            const status = document.getElementById('refreshStatus');
            clearTimeout(messageTimeout);
            status.hidden = false;
            status.textContent = message;
            messageTimeout = setTimeout(() => {
                status.hidden = true;
                status.textContent = '';
            }, 5500);
        }
    }

    async function fetchStatus(options) {
        const response = await fetch(endpoint, {cache: 'no-store', headers, ...options});
        const data = await response.json();
        if (!response.ok) throw Error(data.error || 'Could not refresh the dashboard.');
        return data;
    }

    function resultMessage(result) {
        if (result.state === 'ok') {
            if (!result.added) return 'Apple check complete. No new sightings.';
            return result.added === 1 ? '1 new sighting saved.' : result.added + ' new sightings saved.';
        }
        if (result.state === 'recent') return 'Apple was checked recently. Showing saved sightings.';
        if (result.state === 'needs_login') return 'Apple sign-in is needed to fetch sightings.';
        if (result.state === 'backoff') {
            if (result.error === 'ClockUnsynchronized') {
                return 'Waiting for system clock (NTP) sync before checking Apple.';
            }
            const time = new Date(result.retry_at).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'});
            return 'Apple check paused' + (result.error ? ' (' + result.error + ')' : '') + '. Retrying at ' + time + '.';
        }
        return 'Dashboard refreshed.';
    }

    async function refreshNow(source) {
        if (pending) return;
        pending = true;
        for (const button of buttons) {
            button.setAttribute('aria-disabled', 'true');
            button.dataset.busy = 'true';
        }
        announce('Refreshing sightings…');
        try {
            let result = await fetchStatus({
                method: 'POST',
                headers: {...headers, 'Content-Type': 'application/json'},
                body: JSON.stringify(source ? {source} : {}),
            });
            const id = result.id;
            const deadline = Date.now() + 120000;
            while (result.state === 'queued' || result.state === 'polling') {
                if (Date.now() >= deadline) {
                    announce('Apple check is still pending. Sightings update when it finishes.');
                    return;
                }
                await new Promise(resolve => setTimeout(resolve, 1200));
                result = await fetchStatus();
                if (result.id !== id) {
                    announce('Dashboard refreshed.');
                    return;
                }
            }
            announce(resultMessage(result));
        } catch (error) {
            announce(error.message);
        } finally {
            pending = false;
            for (const button of buttons) {
                button.removeAttribute('aria-disabled');
                delete button.dataset.busy;
            }
            document.dispatchEvent(new Event('gantu:refresh'));
        }
    }

    for (const button of buttons) button.addEventListener('click', () => refreshNow());

    const nav = performance.getEntriesByType('navigation')[0];
    if (!window.GANTU_MIRROR && !afterSignIn && nav?.type === 'reload') {
        document.addEventListener('DOMContentLoaded', () => refreshNow('reload'), {once: true});
    }

    // The top toolbar is the pull surface so a downward drag on the map still pans it.
    const pullThreshold = 64;
    let gesture;
    toolbar.addEventListener('pointerdown', event => {
        if (event.pointerType !== 'touch' || !event.isPrimary || pending ||
            event.target.closest('button, a')) return;
        gesture = {id: event.pointerId, x: event.clientX, y: event.clientY, distance: 0};
        toolbar.setPointerCapture(event.pointerId);
    });
    toolbar.addEventListener('pointermove', event => {
        if (gesture?.id !== event.pointerId) return;
        const distance = event.clientY - gesture.y;
        if (Math.abs(event.clientX - gesture.x) > Math.max(30, distance)) {
            gesture = undefined;
            indicator.hidden = true;
            return;
        }
        gesture.distance = distance;
        indicator.hidden = distance < 14;
        indicatorLabel.textContent = distance >= pullThreshold ? 'Release to refresh' : 'Pull to refresh';
    });
    function endPull(event) {
        if (gesture?.id !== event.pointerId) return;
        const shouldRefresh = event.type === 'pointerup' && gesture.distance >= pullThreshold;
        gesture = undefined;
        indicator.hidden = true;
        if (shouldRefresh) refreshNow();
    }
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        toolbar.addEventListener(name, endPull);
    }
})();
