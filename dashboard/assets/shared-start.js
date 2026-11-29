// SPDX-License-Identifier: AGPL-3.0-or-later
(() => {
    const key = new URLSearchParams(location.hash.slice(1)).get("key");
    window.gantuOpeningShare = Boolean(key);
    if (!key) return;
    history.replaceState(null, "", "/shared");
    const status = document.getElementById("share-entry");
    status.hidden = false;
    status.textContent = "Opening tracker…";
    fetch("/shared/session", {
        method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({key}),
    }).then(response => {
        if (!response.ok) throw Error("This tracker link is invalid or was revoked.");
        location.replace("/shared");
    }).catch(error => { status.textContent = error.message; });
})();
