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
    let reports = [], selected, mode = "watercolor", fitted = false, lastZoom = null, stepPhase = 0;
    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    let requestedMode = mode;
    const gap = 30;
    const collection = features => ({type: "FeatureCollection", features});
    const point = (report, properties) => ({
        type: "Feature", properties,
        geometry: {type: "Point", coordinates: [report.longitude, report.latitude]}
    });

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
            const heading = reports.length > 1 ? trajectory.bearingDegrees(reports.at(-2), lastReport) : 18;
            map.getSource("walk-walker").setData(collection(lastReport ? [point(lastReport, {
                icon: "walk-step-stance", bearing: Number(heading.toFixed(1)),
                color: trajectory.color(1, "watercolor"), footOpacity: 0.96,
            })] : []));
        }
        if (map.getLayer("walk-academic-head")) {
            map.setLayoutProperty("walk-academic-head", "visibility", !painted ? "visible" : "none");
        }
        const isSelected = ["==", ["get", "id"], selected?.id || ""];
        map.setPaintProperty("walk-dots", "circle-opacity", painted ? .16 : .95);
        map.setPaintProperty("walk-dots", "circle-stroke-opacity", painted ? .22 : .96);
        map.setPaintProperty("walk-dots", "circle-radius", ["case", isSelected, painted ? 6.2 : 7.0, painted ? 2.6 : 4.5]);
        if (painted && map.getLayer("walk-waypoint")) {
            map.setFilter("walk-waypoint", isSelected);
        }
        if (!fitted && reports.length) {
            const bounds = new maplibregl.LngLatBounds();
            for (const report of reports) bounds.extend([report.longitude, report.latitude]);
            map.fitBounds(bounds, {padding: 52, maxZoom: painted ? 16.5 : 17.5, duration: 0});
            fitted = true;
        }
    }

    map.on("style.load", () => {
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
    setInterval(() => {
        if (document.hidden || reducedMotion.matches || mode !== "watercolor" || reports.length < 2 || !map.getLayer("walk-footprints")) return;
        stepPhase = (stepPhase + 0.36) % 18;
        const expr = ["match", ["get", "stepMod"], -1, 0.94];
        for (let m = 0; m < 18; m++) {
            const behind = (stepPhase - m + 18) % 18;
            const mult = behind < 0.85 ? (0.82 + 0.42 * (behind / 0.85))
                : behind <= 6.6 ? (1.24 - 0.22 * ((behind - 0.85) / 5.75))
                : behind <= 11.2 ? (1.02 - 0.22 * ((behind - 6.6) / 4.6))
                : 0.80;
            expr.push(m, Number(mult.toFixed(3)));
        }
        expr.push(0.90);
        map.setPaintProperty("walk-footprints", "icon-opacity", [
            "min", 1.0,
            ["max", 0.70, ["*", ["coalesce", ["get", "baseOpacity"], .90], expr]]
        ]);
    }, 95);
})();
