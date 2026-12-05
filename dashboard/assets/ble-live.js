// SPDX-License-Identifier: AGPL-3.0-or-later
(() => {
    const status = document.getElementById('piBleStatus');
    const latest = document.getElementById('piBleLatest');
    const tags = document.getElementById('piBleTags');
    const panel = status.closest('details');
    let pending = false;

    function reception(tag, now) {
        const age = Math.max(0, Math.floor((now - Date.parse(tag.last_seen)) / 1000));
        const when = age < 5 ? 'just now'
            : age < 60 ? `${age}s ago`
            : age < 3600 ? `${Math.floor(age / 60)}m ago`
            : new Date(tag.last_seen).toLocaleString();
        return [tag.tag, Number.isFinite(tag.rssi) ? `${tag.rssi} dBm` : '', when]
            .filter(Boolean).join(' · ');
    }

    async function refresh() {
        if (document.hidden || pending) return;
        pending = true;
        try {
            const response = await fetch('/api/ble/live', {signal: AbortSignal.timeout(8000)});
            if (!response.ok) throw new Error('BLE snapshot unavailable');
            const snapshot = await response.json();
            const now = Date.now();
            const rows = snapshot.tags.map(tag => {
                const row = document.createElement('li');
                row.textContent = reception(tag, now);
                return row;
            });
            panel.dataset.active = snapshot.active;
            status.textContent = snapshot.active ? 'Receiver online' : 'Receiver offline';
            latest.textContent = rows[0]?.textContent || (snapshot.active
                ? 'Waiting for a local reception' : 'No receptions available');
            latest.dataset.empty = !rows.length;
            tags.replaceChildren(...rows);
            tags.hidden = !rows.length;
        } catch {
            panel.dataset.active = false;
            status.textContent = 'Feed unavailable';
        } finally {
            pending = false;
        }
    }

    refresh();
    setInterval(refresh, 10000);
    document.addEventListener('visibilitychange', refresh);
})();
