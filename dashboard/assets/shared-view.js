// SPDX-License-Identifier: AGPL-3.0-or-later
(() => {
    "use strict";
    if (window.gantuOpeningShare) return;
    const byId = id => document.getElementById(id);
    const mapView = window.GantuMapView;
    const trajectory = window.WalkTrajectory;
    mapView.addPalettes(trajectory.palettes);
    const watercolor = structuredClone(mapView.watercolor);
    watercolor.sources.watercolor.tiles[0] = location.origin + "/shared/map/watercolor/{z}/{x}/{y}.jpg";
    const map = new maplibregl.Map({container: "map", style: watercolor, center: [0, 0], zoom: 1});
    map.addControl(new maplibregl.NavigationControl({showCompass: false}), "top-right");
    let reports = [], selected, mode = "watercolor", fitted = false, lastZoom = null, mapReady = false;
    let waveCursor = 0, idleWaveRaf = null, lastWaveAt = 0, lastWavePaintAt = 0;
    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    let requestedMode = mode;
    const gap = 30;
    const WAVE_PERIOD = 14;
    const WAVE_RISE = 2.0;
    const WAVE_TAIL = 4.8;
    const collection = features => ({type: "FeatureCollection", features});
    const point = (report, properties) => ({
        type: "Feature", properties,
        geometry: {type: "Point", coordinates: [report.longitude, report.latitude]}
    });

    function marauderWaveOpacityExpr(cursor) {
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
            "match",
            ["coalesce", ["get", "stepMod"], ["get", "stepPhase"], -1],
            -1, 0.94,
        ];
        for (let k = 0; k < WAVE_PERIOD * 2; k++) {
            matchExpr.push(k, weights[k % WAVE_PERIOD]);
        }
        matchExpr.push(0.84);
        const stepWave = [
            "case",
            ["==", ["get", "icon"], "walk-step-stance"], 0.94,
            matchExpr,
        ];
        return [
            "min", 1.0,
            ["max", 0.72, [
                "*",
                stepWave,
                ["+", 0.84, ["*", 0.18, ["coalesce", ["get", "baseOpacity"], 0.90]]],
            ]],
        ];
    }

    function shouldAnimateWave() {
        return document.visibilityState === "visible"
            && !reducedMotion.matches
            && mapReady
            && mode === "watercolor"
            && reports.length >= 2
            && Boolean(map.getLayer("walk-footprints"));
    }

    function tickWave(ts) {
        idleWaveRaf = null;
        if (!shouldAnimateWave()) {
            lastWaveAt = 0;
            lastWavePaintAt = 0;
            return;
        }
        const dt = lastWaveAt ? Math.min(64, Math.max(0, ts - lastWaveAt)) : 16.67;
        lastWaveAt = ts;
        waveCursor = (waveCursor + dt * 0.0036) % WAVE_PERIOD;
        if (!map.isMoving() && (!lastWavePaintAt || ts - lastWavePaintAt >= 15)) {
            lastWavePaintAt = ts;
            map.setPaintProperty("walk-footprints", "icon-opacity", marauderWaveOpacityExpr(waveCursor));
        }
        idleWaveRaf = requestAnimationFrame(tickWave);
    }

    function syncWave() {
        if (shouldAnimateWave()) {
            if (!idleWaveRaf) {
                lastWaveAt = 0;
                lastWavePaintAt = 0;
                idleWaveRaf = requestAnimationFrame(tickWave);
            }
        } else if (idleWaveRaf) {
            cancelAnimationFrame(idleWaveRaf);
            idleWaveRaf = null;
            lastWaveAt = 0;
            lastWavePaintAt = 0;
        }
    }

    function notice(message) {
        byId("share-entry").textContent = message;
        byId("share-entry").hidden = !message;
        map.resize();
    }

    function details() {
        byId("seen").textContent = selected ?
            new Date(selected.time).toLocaleString(undefined, {dateStyle: "medium", timeStyle: "medium"}) :
            "No sightings since this link’s start date.";
        byId("temperature").textContent = selected?.temp_c == null ? "" : selected.temp_c.toFixed(1) + " °C";
        byId("accuracy").textContent = selected ? "Reported accuracy ±" + selected.accuracy_m + " m" : "";
    }

    function drawFootprints() {
        if (!map.getSource("walk-steps")) return;
        const painted = mode === "watercolor";
        if (!painted) {
            map.getSource("walk-steps").setData(collection([]));
            return;
        }
        lastZoom = map.getZoom();
        const steps = reports.length ? trajectory.footprintFeatures(reports, {
            zoom: lastZoom, gap, palette: "watercolor", wavy: true,
            first: reports[0].time, last: reports.at(-1).time,
        }) : [];
        map.getSource("walk-steps").setData(collection(steps));
    }

    function draw() {
        if (!map.getSource("walk-points")) return;
        const painted = mode === "watercolor", palette = painted ? "watercolor" : "streetLight";
        const first = reports[0]?.time ?? 0, last = reports.at(-1)?.time ?? 0;
        const paint = r => trajectory.color(trajectory.visualProgress(r.time, first, last), palette);
        const marks = mapView.trailMarks(reports, gap);
        const route = trajectory.routeFeatures(reports, {
            gap, palette, recency: true, curve: painted, subdivide: !painted, wavy: painted, first, last,
        });
        map.getSource("walk-points").setData(collection(reports.map(report =>
            point(report, {id: report.id, color: paint(report), ...marks.get(report.id)}))));
        map.getSource("walk-route").setData(collection(route));
        drawFootprints();
        map.getSource("walk-accuracy").setData(collection(selected ? mapView.accuracy(selected, paint(selected), painted) : []));
        map.getSource("walk-latest").setData(collection(reports.length ?
            [point(reports.at(-1), {color: paint(reports.at(-1))})] : []));
        if (map.getSource("walk-walker")) {
            const lastReport = painted ? reports.at(-1) : null;
            let walkerFeatures = [];
            if (lastReport) {
                if (reports.length >= 2 && typeof trajectory.activeStridePair === "function") {
                    const pair = trajectory.activeStridePair(reports, last, {
                        zoom: lastZoom ?? map.getZoom(), gap, wavy: true, palette: "watercolor", first, last,
                    });
                    if (pair?.walker && Number.isFinite(pair.walker.longitude) && Number.isFinite(pair.walker.latitude)) {
                        walkerFeatures = [{
                            type: "Feature",
                            properties: {
                                icon: "walk-step-stance",
                                bearing: Number((((pair.walker.bearing ?? 18) % 360 + 360) % 360).toFixed(1)),
                                color: pair.walker.color || trajectory.color(1, "watercolor"),
                                footOpacity: 0.96,
                            },
                            geometry: {type: "Point", coordinates: [pair.walker.longitude, pair.walker.latitude]},
                        }];
                    }
                }
                if (!walkerFeatures.length) {
                    const heading = reports.length > 1 ? trajectory.bearingDegrees(reports.at(-2), lastReport) : 18;
                    walkerFeatures = [point(lastReport, {
                        icon: "walk-step-stance", bearing: Number(heading.toFixed(1)),
                        color: trajectory.color(1, "watercolor"), footOpacity: 0.96,
                    })];
                }
            }
            map.getSource("walk-walker").setData(collection(walkerFeatures));
        }
        if (map.getLayer("walk-footprints")) {
            map.setLayoutProperty("walk-footprints", "visibility", painted ? "visible" : "none");
            map.setPaintProperty("walk-footprints", "icon-halo-width", painted ? 1.1 : 1.35);
            map.setPaintProperty("walk-footprints", "icon-opacity",
                painted && !reducedMotion.matches && reports.length >= 2
                    ? marauderWaveOpacityExpr(waveCursor)
                    : ["coalesce", ["get", "baseOpacity"], 0.90]
            );
        }
        if (map.getLayer("walk-walker-feet")) {
            map.setLayoutProperty("walk-walker-feet", "visibility", painted ? "visible" : "none");
        }
        if (map.getLayer("walk-academic-head")) {
            map.setLayoutProperty("walk-academic-head", "visibility", !painted ? "visible" : "none");
        }
        if (map.getLayer("walk-route-wash")) {
            map.setLayoutProperty("walk-route-wash", "visibility", "none");
        }
        if (map.getLayer("walk-route-casing")) {
            map.setLayoutProperty("walk-route-casing", "visibility", painted ? "none" : "visible");
            if (!painted) map.setPaintProperty("walk-route-casing", "line-opacity", 0.88);
        }
        map.setPaintProperty("walk-route-line", "line-opacity",
            painted ? 0.18 : ["coalesce", ["get", "baseOpacity"], 0.94]
        );
        if (map.getLayer("walk-route-arrows")) {
            map.setLayoutProperty("walk-route-arrows", "visibility", painted ? "none" : "visible");
            if (!painted) map.setPaintProperty("walk-route-arrows", "icon-opacity", 0.85);
        }
        if (map.getLayer("walk-point-wash")) {
            map.setLayoutProperty("walk-point-wash", "visibility", "none");
        }
        const isSelected = ["==", ["get", "id"], selected?.id || ""];
        map.setLayoutProperty("walk-dots", "visibility", painted ? "none" : "visible");
        if (!painted) {
            map.setPaintProperty("walk-dots", "circle-opacity", 0.98);
            map.setPaintProperty("walk-dots", "circle-stroke-opacity", 0.96);
            map.setPaintProperty("walk-dots", "circle-radius", ["case", isSelected, 7.0, 4.5]);
            map.setPaintProperty("walk-dots", "circle-stroke-color", ["case", isSelected, "#182230", "#ffffff"]);
            map.setPaintProperty("walk-dots", "circle-stroke-width", ["case", isSelected, 2.3, 1.35]);
        }
        if (map.getLayer("walk-waypoint")) {
            map.setLayoutProperty("walk-waypoint", "visibility", "none");
        }
        syncWave();
        if (!fitted && reports.length) {
            const bounds = new maplibregl.LngLatBounds();
            for (const report of reports) bounds.extend([report.longitude, report.latitude]);
            map.fitBounds(bounds, {padding: 52, maxZoom: painted ? 16.5 : 17.5, duration: 0});
            fitted = true;
        }
    }

    map.on("style.load", () => {
        mapReady = true;
        mapView.installTrailLayers(map, mode === "watercolor");
        draw();
    });
    map.on("zoomend", () => {
        if (reports.length && (lastZoom === null || Math.abs(map.getZoom() - lastZoom) >= 0.45)) {
            drawFootprints();
        }
    });
    map.on("click", event => {
        const hit = mapView.markerNear(map, event.point, mapView.tapRadius(event));
        if (!hit) return;
        selected = reports.find(report => report.id === hit.properties.id);
        details();
        draw();
    });
    map.on("mousemove", event => {
        map.getCanvas().style.cursor = mapView.markerNear(map, event.point, 14) ? "pointer" : "";
    });
    for (const button of document.querySelectorAll("button[data-mode]")) {
        button.onclick = async () => {
            const target = button.dataset.mode;
            requestedMode = target;
            if (target === mode) return;
            try {
                const style = target === "watercolor" ? watercolor : await mapView.street("light");
                if (requestedMode !== target) return;
                mode = target;
                mapReady = false;
                syncWave();
                map.setStyle(style, {diff: false});
                document.body.dataset.mode = mode;
                for (const control of document.querySelectorAll("button[data-mode]")) {
                    control.setAttribute("aria-pressed", String(control.dataset.mode === mode));
                }
            } catch (_) {
                notice("The street map is unavailable.");
            }
        };
    }

    async function refresh() {
        const response = await fetch("/shared/history", {cache: "no-store"});
        if (response.status === 401) {
            location.replace("/shared");
            return;
        }
        if (!response.ok) throw Error("Could not load sightings. Retrying…");
        const {tag, start_day, reports: history} = await response.json();
        byId("tag").textContent = tag;
        const day = new Date(start_day + "T12:00:00");
        byId("scope").textContent = "From " + day.toLocaleDateString(undefined, {dateStyle: "medium"});
        const follow = !selected || selected.id === reports.at(-1)?.id;
        const rawReports = history.map(report => ({
            ...report, time: Date.parse(report.timestamp),
            id: [report.timestamp, report.latitude, report.longitude, report.accuracy_m].join("|")
        })).sort((a, b) => a.time - b.time);
        reports = trajectory.filterSpeedOutliers(rawReports, 150);
        selected = (follow ? null : reports.find(report => report.id === selected?.id)) || reports.at(-1);
        notice("");
        details();
        draw();
    }

    function update() {
        refresh().catch(error => notice(error.message));
    }
    update();
    setInterval(update, 60000);
    document.addEventListener("visibilitychange", syncWave);
    reducedMotion.addEventListener("change", () => {
        if (mapReady && map.getLayer("walk-footprints")) {
            map.setPaintProperty("walk-footprints", "icon-opacity",
                mode === "watercolor" && !reducedMotion.matches && reports.length >= 2
                    ? marauderWaveOpacityExpr(waveCursor)
                    : ["coalesce", ["get", "baseOpacity"], 0.90]
            );
        }
        syncWave();
    });
})();
