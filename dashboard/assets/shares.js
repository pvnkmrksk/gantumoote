// SPDX-License-Identifier: AGPL-3.0-or-later
(() => {
    const byId = id => document.getElementById(id);
    const status = text => { byId("message").textContent = text; };
    async function request(path, body) {
        const options = body ? {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)} : {};
        const response = await fetch("/shares/" + path, options);
        const data = await response.json();
        if (!response.ok) throw Error(data.error);
        return data;
    }

    async function list() {
        const {devices, shares, today} = await request("inventory");
        const tracker = byId("tracker"), previous = tracker.value;
        if (!byId("start").value) byId("start").value = today;
        tracker.replaceChildren(...devices.map(d => new Option(d.name,d.id)));
        if (devices.some(d => d.id === previous)) tracker.value = previous;
        const requested = new URLSearchParams(location.search).get("device");
        if (!previous && devices.some(d => d.id === requested)) tracker.value = requested;
        byId("create").disabled = !devices.length;
        const names = new Map(devices.map(d => [d.id,d.name]));
        byId("active").replaceChildren(...shares.map(share => {
            const row = document.createElement("li"), label = document.createElement("span");
            label.textContent = (names.get(share.device_id) || "Removed tracker") + " · From " + share.start_day;
            const revoke = document.createElement("button");
            revoke.type = "button";
            revoke.textContent = "Revoke";
            revoke.setAttribute("aria-label", "Revoke " + label.textContent);
            revoke.onclick = async () => {
                revoke.disabled = true;
                try {
                    await request("revoke", {id:share.id});
                    if (byId("link").dataset.id === share.id) {
                        byId("new-link").hidden = true;
                        byId("link").value = "";
                    }
                    status("Link revoked.");
                    await list();
                } catch (error) {
                    status(error.message);
                    revoke.disabled = false;
                }
            };
            row.append(label,revoke);
            return row;
        }));
        if (!shares.length) {
            const item = document.createElement("li");
            item.textContent = "No active share links.";
            byId("active").append(item);
        }
    }

    byId("share-form").onsubmit = async event => {
        event.preventDefault();
        const button = byId("create");
        button.disabled = true;
        try {
            const share = await request("issue", {device_id:byId("tracker").value, start_day:byId("start").value});
            byId("link").value = new URL("/shared#key=" + share.key,location.origin).href;
            byId("link").dataset.id = share.id;
            byId("new-link").hidden = false;
            status("Link created.");
            await list();
        } catch (error) {
            status(error.message);
        } finally {
            button.disabled = !byId("tracker").options.length;
        }
    };
    byId("copy").onclick = async () => {
        const link = byId("link");
        try {
            await navigator.clipboard.writeText(link.value);
            status("Link copied.");
        } catch (_) {
            link.focus();
            link.select();
        }
    };
    list().catch(error => status(error.message));
})();
