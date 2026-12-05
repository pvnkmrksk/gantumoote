// Standard D3 Magma table (d3-scale-chromatic 3.1.0, ISC; see D3-COLOR-LICENSE), its reverse, and Marauder trajectory math.
(function(root) {
    'use strict';

    const palettes = {
        magma: [
            "#000004", "#010005", "#010106", "#010108", "#020109", "#02020b", "#02020d", "#03030f",
            "#030312", "#040414", "#050416", "#060518", "#06051a", "#07061c", "#08071e", "#090720",
            "#0a0822", "#0b0924", "#0c0926", "#0d0a29", "#0e0b2b", "#100b2d", "#110c2f", "#120d31",
            "#130d34", "#140e36", "#150e38", "#160f3b", "#180f3d", "#19103f", "#1a1042", "#1c1044",
            "#1d1147", "#1e1149", "#20114b", "#21114e", "#221150", "#241253", "#251255", "#271258",
            "#29115a", "#2a115c", "#2c115f", "#2d1161", "#2f1163", "#311165", "#331067", "#341069",
            "#36106b", "#38106c", "#390f6e", "#3b0f70", "#3d0f71", "#3f0f72", "#400f74", "#420f75",
            "#440f76", "#451077", "#471078", "#491078", "#4a1079", "#4c117a", "#4e117b", "#4f127b",
            "#51127c", "#52137c", "#54137d", "#56147d", "#57157e", "#59157e", "#5a167e", "#5c167f",
            "#5d177f", "#5f187f", "#601880", "#621980", "#641a80", "#651a80", "#671b80", "#681c81",
            "#6a1c81", "#6b1d81", "#6d1d81", "#6e1e81", "#701f81", "#721f81", "#732081", "#752181",
            "#762181", "#782281", "#792282", "#7b2382", "#7c2382", "#7e2482", "#802582", "#812581",
            "#832681", "#842681", "#862781", "#882781", "#892881", "#8b2981", "#8c2981", "#8e2a81",
            "#902a81", "#912b81", "#932b80", "#942c80", "#962c80", "#982d80", "#992d80", "#9b2e7f",
            "#9c2e7f", "#9e2f7f", "#a02f7f", "#a1307e", "#a3307e", "#a5317e", "#a6317d", "#a8327d",
            "#aa337d", "#ab337c", "#ad347c", "#ae347b", "#b0357b", "#b2357b", "#b3367a", "#b5367a",
            "#b73779", "#b83779", "#ba3878", "#bc3978", "#bd3977", "#bf3a77", "#c03a76", "#c23b75",
            "#c43c75", "#c53c74", "#c73d73", "#c83e73", "#ca3e72", "#cc3f71", "#cd4071", "#cf4070",
            "#d0416f", "#d2426f", "#d3436e", "#d5446d", "#d6456c", "#d8456c", "#d9466b", "#db476a",
            "#dc4869", "#de4968", "#df4a68", "#e04c67", "#e24d66", "#e34e65", "#e44f64", "#e55064",
            "#e75263", "#e85362", "#e95462", "#ea5661", "#eb5760", "#ec5860", "#ed5a5f", "#ee5b5e",
            "#ef5d5e", "#f05f5e", "#f1605d", "#f2625d", "#f2645c", "#f3655c", "#f4675c", "#f4695c",
            "#f56b5c", "#f66c5c", "#f66e5c", "#f7705c", "#f7725c", "#f8745c", "#f8765c", "#f9785d",
            "#f9795d", "#f97b5d", "#fa7d5e", "#fa7f5e", "#fa815f", "#fb835f", "#fb8560", "#fb8761",
            "#fc8961", "#fc8a62", "#fc8c63", "#fc8e64", "#fc9065", "#fd9266", "#fd9467", "#fd9668",
            "#fd9869", "#fd9a6a", "#fd9b6b", "#fe9d6c", "#fe9f6d", "#fea16e", "#fea36f", "#fea571",
            "#fea772", "#fea973", "#feaa74", "#feac76", "#feae77", "#feb078", "#feb27a", "#feb47b",
            "#feb67c", "#feb77e", "#feb97f", "#febb81", "#febd82", "#febf84", "#fec185", "#fec287",
            "#fec488", "#fec68a", "#fec88c", "#feca8d", "#fecc8f", "#fecd90", "#fecf92", "#fed194",
            "#fed395", "#fed597", "#fed799", "#fed89a", "#fdda9c", "#fddc9e", "#fddea0", "#fde0a1",
            "#fde2a3", "#fde3a5", "#fde5a7", "#fde7a9", "#fde9aa", "#fdebac", "#fcecae", "#fceeb0",
            "#fcf0b2", "#fcf2b4", "#fcf4b6", "#fcf6b8", "#fcf7b9", "#fcf9bb", "#fcfbbd", "#fcfdbf"
        ]
    };
    palettes.magma_r = [...palettes.magma].reverse();

    const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
    const lerp = (a, b, t) => a + (b - a) * t;

    function color(t, palette = 'magma') {
        return (palettes[palette] || palettes.magma)[Math.min(255, Math.floor(clamp(t, 0, 1) * 256))];
    }

    function progress(time, first, last) {
        return last > first ? clamp((time - first) / (last - first), 0, 1) : 1;
    }

    // Perceptual recency progress: separates multi-day chapters while preserving visible gradient along recent walks.
    function visualProgress(time, first, last) {
        if (!(last > first)) return 1;
        const lin = clamp((time - first) / (last - first), 0, 1);
        const spanHours = (last - first) / 3600000;
        if (spanHours <= 1.25) return lin;
        const k = clamp(spanHours * 1.15, 1.25, 32);
        return clamp(1 - Math.log1p((1 - lin) * k) / Math.log1p(k), 0, 1);
    }

    function median(values) {
        const a = [...values].sort((x, y) => x - y);
        const m = Math.floor(a.length / 2);
        return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
    }

    function segments(reports, gapMinutes = 30) {
        const result = [];
        let current = [];
        for (const r of reports) {
            if (current.length && r.time - current.at(-1).time > gapMinutes * 60000) {
                result.push(current);
                current = [];
            }
            current.push(r);
        }
        if (current.length) result.push(current);
        return result;
    }

    function smooth(points, size = 5) {
        if (![3, 5, 7].includes(size)) size = 5;
        const half = Math.floor(size / 2);
        return points.map((r, i) => {
            const neighbors = [];
            for (let j = -half; j <= half; j++) neighbors.push(points[clamp(i + j, 0, points.length - 1)]);
            return {
                ...r,
                latitude: median(neighbors.map(p => p.latitude)),
                longitude: median(neighbors.map(p => p.longitude)),
            };
        });
    }

    const RAD = Math.PI / 180;
    function wrappedDelta(from, to) {
        return ((to - from + 540) % 360) - 180;
    }

    function distanceMeters(a, b) {
        const lat1 = a.latitude * RAD, lat2 = b.latitude * RAD;
        const dLat = lat2 - lat1;
        const dLon = wrappedDelta(a.longitude, b.longitude) * RAD * Math.cos((lat1 + lat2) * 0.5);
        return 6371008.8 * Math.hypot(dLat, dLon);
    }

    function bearingDegrees(a, b) {
        const dx = wrappedDelta(a.longitude, b.longitude) * Math.cos((a.latitude + b.latitude) * 0.5 * RAD);
        const dy = b.latitude - a.latitude;
        if (Math.abs(dx) < 1e-12 && Math.abs(dy) < 1e-12) return 0;
        return (Math.atan2(dx, dy) / RAD + 360) % 360;
    }

    function blendAngles(aDeg, bDeg, t) {
        const ar = aDeg * RAD, br = bDeg * RAD;
        const x = lerp(Math.sin(ar), Math.sin(br), t);
        const y = lerp(Math.cos(ar), Math.cos(br), t);
        return (Math.atan2(x, y) / RAD + 360) % 360;
    }

    function routeFeatures(reports, options = {}) {
        const features = [];
        const first = options.first ?? reports[0]?.time ?? 0;
        const last = options.last ?? reports.at(-1)?.time ?? 0;
        const useRecency = Boolean(options.recency);
        for (const raw of segments(reports, options.gap || 30)) {
            const line = options.smooth ? smooth(raw, options.median || 5) : raw;
            for (let i = 1; i < line.length; i++) {
                const p = useRecency ? visualProgress(line[i].time, first, last) : progress(line[i].time, first, last);
                const properties = {
                    color: color(p, options.palette),
                    smoothed: !!options.smooth,
                };
                if (useRecency) {
                    properties.progress = Number(p.toFixed(4));
                    properties.t0 = line[i - 1].time - first;
                    properties.t1 = line[i].time - first;
                    properties.weight = Number((1.7 + 1.5 * Math.pow(p, 0.85)).toFixed(2));
                    properties.baseOpacity = Number((0.30 + 0.62 * Math.pow(p, 0.78)).toFixed(3));
                }
                features.push({
                    type: 'Feature',
                    properties,
                    geometry: {
                        type: 'LineString',
                        coordinates: [[line[i - 1].longitude, line[i - 1].latitude], [line[i].longitude, line[i].latitude]],
                    },
                });
            }
        }
        return features;
    }

    function strideForZoom(zoom = 15, latitude = 47) {
        const cosLat = Math.max(0.2, Math.cos(Math.abs(latitude) * RAD));
        const metersPerPx = 40075016.686 * cosLat / (512 * Math.pow(2, clamp(zoom, 1, 20)));
        return clamp(metersPerPx * 22, 3.5, 60000);
    }

    // Optional organic wave matching Watercolor's hand-drawn route curve so footsteps walk right along the painted path.
    function subdivideWavyEdge(from, to) {
        const dx = wrappedDelta(from.longitude, to.longitude);
        const dy = to.latitude - from.latitude;
        const scale = 111320 * Math.max(0.001, Math.cos((from.latitude + dy * 0.5) * RAD));
        const east = dx * scale, north = dy * 111320;
        const length = Math.hypot(east, north);
        if (length < 8 || Math.abs(to.longitude - from.longitude) > 180) return [from, to];
        const amplitude = Math.min(28, length * 0.15);
        const direction = Math.sin(from.longitude * 94 + from.latitude * 52) < 0 ? -1 : 1;
        const pts = [from];
        for (let i = 1; i < 10; i++) {
            const t = i / 10;
            const wave = direction * amplitude * Math.sin(Math.PI * t) *
                (0.76 * Math.sin(2.6 * Math.PI * t) + 0.24 * Math.sin(4.3 * Math.PI * t));
            pts.push({
                id: t < 0.5 ? from.id : to.id,
                longitude: from.longitude + t * dx - north / length * wave / scale,
                latitude: from.latitude + t * dy + east / length * wave / 111320,
                time: lerp(from.endTime ?? from.time, to.startTime ?? to.time, t),
            });
        }
        pts.push({
            ...to,
            time: to.startTime ?? to.time,
        });
        return pts;
    }

    // Generate alternating Left/Right Marauder footsteps along moving segments and resting two-foot stances at dwells.
    function footprintFeatures(reports, options = {}) {
        if (!reports.length) return [];
        const first = options.first ?? reports[0].time;
        const last = options.last ?? reports.at(-1).time;
        const pal = options.palette || 'magma';
        const wavy = Boolean(options.wavy);
        const refLat = reports[Math.floor(reports.length / 2)].latitude || 0;
        let stride = options.strideMeters || strideForZoom(options.zoom ?? 15, refLat);
        const segs = segments(reports, options.gap || 30).map(raw =>
            options.smooth ? smooth(raw, options.median || 5) : raw
        );

        let totalMeters = 0;
        for (const seg of segs) {
            for (let i = 1; i < seg.length; i++) totalMeters += distanceMeters(seg[i - 1], seg[i]);
        }
        const maxSteps = options.maxSteps || 750;
        if (totalMeters / stride > maxSteps) stride = totalMeters / maxSteps;

        const dwellRadius = Math.max(18, stride * 0.55);
        const features = [];
        let footParity = 0;

        function pushStep(lng, lat, time, bearing, icon, sightingId, extra = {}) {
            const p = visualProgress(time, first, last);
            features.push({
                type: 'Feature',
                properties: {
                    icon,
                    bearing: Number((((bearing % 360) + 360) % 360).toFixed(1)),
                    color: color(p, pal),
                    progress: Number(p.toFixed(4)),
                    baseOpacity: Number((0.34 + 0.64 * Math.pow(p, 0.72)).toFixed(3)),
                    t: time - first,
                    time,
                    id: sightingId || '',
                    ...extra,
                },
                geometry: {type: 'Point', coordinates: [lng, lat]},
            });
        }

        for (const seg of segs) {
            if (seg.length === 1) {
                pushStep(seg[0].longitude, seg[0].latitude, seg[0].time, 18, 'walk-step-stance', seg[0].id, {stance: true});
                continue;
            }

            // Collapse stationary jitter clusters (>= 8 min within dwellRadius) into clean resting stances.
            const nodes = [];
            let i = 0;
            while (i < seg.length) {
                let j = i + 1;
                while (j < seg.length && distanceMeters(seg[i], seg[j]) <= dwellRadius) j++;
                const spanMin = (seg[j - 1].time - seg[i].time) / 60000;
                if (j - i >= 2 && spanMin >= 8) {
                    const cluster = seg.slice(i, j);
                    nodes.push({
                        ...seg[j - 1],
                        latitude: median(cluster.map(p => p.latitude)),
                        longitude: median(cluster.map(p => p.longitude)),
                        startTime: seg[i].time,
                        endTime: seg[j - 1].time,
                        dwellMinutes: Math.round(spanMin),
                    });
                    i = j;
                } else {
                    nodes.push({
                        ...seg[i],
                        startTime: seg[i].time,
                        endTime: seg[i].time,
                        dwellMinutes: 0,
                    });
                    i++;
                }
            }

            if (nodes.length === 1) {
                pushStep(nodes[0].longitude, nodes[0].latitude, nodes[0].endTime, 18, 'walk-step-stance', nodes[0].id, {
                    stance: true, dwellMinutes: nodes[0].dwellMinutes,
                });
                continue;
            }

            // Expand along wavy curves when in Watercolor mode so bootprints follow the painted dotted trail.
            const poly = [];
            for (let k = 1; k < nodes.length; k++) {
                const sub = wavy ? subdivideWavyEdge(nodes[k - 1], nodes[k]) : [
                    {...nodes[k - 1], time: nodes[k - 1].endTime},
                    {...nodes[k], time: nodes[k].startTime},
                ];
                for (let s = (k === 1 ? 0 : 1); s < sub.length; s++) poly.push(sub[s]);
            }

            const edges = [];
            let segMeters = 0;
            for (let k = 1; k < poly.length; k++) {
                const d = distanceMeters(poly[k - 1], poly[k]);
                const b = d > 0.3 ? bearingDegrees(poly[k - 1], poly[k]) : (edges.at(-1)?.bearing ?? 18);
                edges.push({from: poly[k - 1], to: poly[k], dist: d, bearing: b, startDist: segMeters});
                segMeters += d;
            }

            if (segMeters < stride * 0.45) {
                const endNode = nodes.at(-1);
                pushStep(endNode.longitude, endNode.latitude, endNode.endTime, edges[0]?.bearing ?? 18, 'walk-step-stance', endNode.id, {
                    stance: true, dwellMinutes: nodes.reduce((s, n) => s + n.dwellMinutes, 0),
                });
                continue;
            }

            for (let k = 0; k < nodes.length; k++) {
                if (nodes[k].dwellMinutes >= 10) {
                    const nextNode = nodes[Math.min(nodes.length - 1, k + 1)];
                    const prevNode = nodes[Math.max(0, k - 1)];
                    const b = k < nodes.length - 1 ? bearingDegrees(nodes[k], nextNode) : bearingDegrees(prevNode, nodes[k]);
                    pushStep(nodes[k].longitude, nodes[k].latitude, nodes[k].endTime, b, 'walk-step-stance', nodes[k].id, {
                        stance: true, dwellMinutes: nodes[k].dwellMinutes,
                    });
                }
            }

            const count = Math.max(2, Math.round(segMeters / stride));
            const actualStride = segMeters / count;
            let edgeIdx = 0;
            for (let step = 0; step < count; step++) {
                const s = (step + 0.5) * actualStride;
                while (edgeIdx < edges.length - 1 && s > edges[edgeIdx].startDist + edges[edgeIdx].dist) edgeIdx++;
                const e = edges[edgeIdx];
                const u = e.dist > 0.01 ? clamp((s - e.startDist) / e.dist, 0, 1) : 1;
                const lng = e.from.longitude + wrappedDelta(e.from.longitude, e.to.longitude) * u;
                const lat = lerp(e.from.latitude, e.to.latitude, u);
                const stepTime = lerp(e.from.time, e.to.time, u);

                let heading = e.bearing;
                if (u < 0.28 && edgeIdx > 0 && edges[edgeIdx - 1].dist > 0.5) {
                    heading = blendAngles(edges[edgeIdx - 1].bearing, e.bearing, 0.5 + u / 0.56);
                } else if (u > 0.72 && edgeIdx < edges.length - 1 && edges[edgeIdx + 1].dist > 0.5) {
                    heading = blendAngles(e.bearing, edges[edgeIdx + 1].bearing, (u - 0.72) / 0.56);
                }

                const nearest = u < 0.5 ? e.from : e.to;
                const icon = footParity % 2 === 0 ? 'walk-step-left' : 'walk-step-right';
                footParity++;
                pushStep(lng, lat, stepTime, heading, icon, nearest.id);
            }
        }
        return features;
    }

    function shortSpan(minutes) {
        if (minutes < 60) return `${Math.max(1, Math.round(minutes))}m`;
        const h = Math.floor(minutes / 60), m = Math.round(minutes % 60);
        return m ? `${h}h ${m}m` : `${h}h`;
    }

    // Build a smooth, gap-compressing playback schedule over visible reports.
    function buildPlaybackSchedule(reports, options = {}) {
        const gapMs = (options.gap || 30) * 60000;
        if (reports.length <= 1) {
            const t = reports[0]?.time || 0;
            return {totalMs: 0, startTime: t, endTime: t, legs: []};
        }
        const rawLegs = [];
        for (let i = 1; i < reports.length; i++) {
            const t0 = reports[i - 1].time;
            const t1 = reports[i].time;
            const dt = Math.max(0, t1 - t0);
            const isGap = dt > gapMs;
            const dist = distanceMeters(reports[i - 1], reports[i]);
            let weight;
            if (isGap) weight = 940;
            else if (dt === 0) weight = 140;
            else {
                const mins = dt / 60000;
                weight = clamp(320 + Math.sqrt(mins) * 240 + Math.min(dist, 600) * 0.35, 320, 1300);
            }
            rawLegs.push({indexFrom: i - 1, indexTo: i, t0, t1, dt, isGap, weight});
        }
        const rawSum = rawLegs.reduce((s, l) => s + l.weight, 0) || 1;
        const targetTotal = clamp(rawSum, 4200, 26000);
        const scale = targetTotal / rawSum;

        let cursor = 0;
        const legs = rawLegs.map(leg => {
            const dur = leg.weight * scale;
            const entry = {...leg, c0: cursor, c1: cursor + dur, dur};
            cursor += dur;
            return entry;
        });
        return {totalMs: cursor, startTime: reports[0].time, endTime: reports.at(-1).time, legs};
    }

    function scheduleCursorForIndex(schedule, floatIndex) {
        if (!schedule.legs.length) return 0;
        const maxIdx = schedule.legs.length;
        const clamped = clamp(floatIndex, 0, maxIdx);
        const idx = Math.min(maxIdx - 1, Math.floor(clamped));
        const frac = clamped - idx;
        const leg = schedule.legs[idx];
        return lerp(leg.c0, leg.c1, frac);
    }

    function playbackAtCursor(schedule, cursorMs) {
        if (!schedule.legs.length) {
            return {worldTime: schedule.endTime, floatIndex: 0, nearestIndex: 0, isGap: false, gapMs: 0, gapProgress: 0};
        }
        const c = clamp(cursorMs, 0, schedule.totalMs);
        let lo = 0, hi = schedule.legs.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (schedule.legs[mid].c1 < c) lo = mid + 1;
            else hi = mid;
        }
        const leg = schedule.legs[lo];
        const u = leg.dur > 0 ? clamp((c - leg.c0) / leg.dur, 0, 1) : 1;
        const eased = leg.isGap ? (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2) : u;
        return {
            worldTime: lerp(leg.t0, leg.t1, eased),
            floatIndex: leg.indexFrom + u,
            nearestIndex: u < 0.5 ? leg.indexFrom : leg.indexTo,
            isGap: leg.isGap,
            gapMs: leg.isGap ? leg.dt : 0,
            gapProgress: leg.isGap ? u : 0,
        };
    }

    // Interpolate the walker's exact position (following wavy Watercolor curves when wavy=true!) at worldTime.
    function walkerAtTime(reports, worldTime, options = {}) {
        if (!reports.length) return null;
        const gapMs = (options.gap || 30) * 60000;
        const pts = options.smooth ? smooth(reports, options.median || 5) : reports;
        if (worldTime <= pts[0].time) {
            const b = pts.length > 1 ? bearingDegrees(pts[0], pts[1]) : 18;
            return {
                longitude: pts[0].longitude, latitude: pts[0].latitude, bearing: b,
                time: pts[0].time, sighting: reports[0], resting: true,
            };
        }
        if (worldTime >= pts.at(-1).time) {
            const b = pts.length > 1 ? bearingDegrees(pts.at(-2), pts.at(-1)) : 18;
            return {
                longitude: pts.at(-1).longitude, latitude: pts.at(-1).latitude, bearing: b,
                time: pts.at(-1).time, sighting: reports.at(-1), resting: true,
            };
        }
        let lo = 0, hi = pts.length - 2;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (pts[mid].time <= worldTime) lo = mid;
            else hi = mid - 1;
        }
        const a = pts[lo], b = pts[lo + 1];
        const dt = b.time - a.time;
        if (dt > gapMs) {
            const u = dt > 0 ? (worldTime - a.time) / dt : 0;
            const pick = u > 0.88 ? b : a;
            const rawPick = u > 0.88 ? reports[lo + 1] : reports[lo];
            const heading = lo + 2 < pts.length && u > 0.88
                ? bearingDegrees(b, pts[lo + 2])
                : (lo > 0 ? bearingDegrees(pts[lo - 1], a) : bearingDegrees(a, b));
            return {
                longitude: pick.longitude, latitude: pick.latitude, bearing: heading,
                time: pick.time, sighting: rawPick, resting: true,
            };
        }
        const u = dt > 0 ? clamp((worldTime - a.time) / dt, 0, 1) : 1;
        const dist = distanceMeters(a, b);
        let lng = a.longitude + wrappedDelta(a.longitude, b.longitude) * u;
        let lat = lerp(a.latitude, b.latitude, u);
        if (options.wavy && dist >= 8 && Math.abs(b.longitude - a.longitude) <= 180) {
            const dx = wrappedDelta(a.longitude, b.longitude);
            const dy = b.latitude - a.latitude;
            const scale = 111320 * Math.max(0.001, Math.cos((a.latitude + dy * 0.5) * RAD));
            const east = dx * scale, north = dy * 111320;
            const length = Math.hypot(east, north) || 1;
            const amplitude = Math.min(28, length * 0.15);
            const direction = Math.sin(a.longitude * 94 + a.latitude * 52) < 0 ? -1 : 1;
            const wave = direction * amplitude * Math.sin(Math.PI * u) *
                (0.76 * Math.sin(2.6 * Math.PI * u) + 0.24 * Math.sin(4.3 * Math.PI * u));
            lng -= north / length * wave / scale;
            lat += east / length * wave / 111320;
        }
        const heading = dist > 0.5 ? bearingDegrees(a, b) : (lo > 0 ? bearingDegrees(pts[lo - 1], a) : 18);
        return {
            longitude: lng, latitude: lat, bearing: heading,
            time: worldTime, sighting: u < 0.5 ? reports[lo] : reports[lo + 1], resting: dist < 12,
        };
    }

    const api = {
        palettes, color, progress, visualProgress, median, segments, smooth,
        distanceMeters, bearingDegrees, routeFeatures, strideForZoom,
        footprintFeatures, buildPlaybackSchedule, scheduleCursorForIndex,
        playbackAtCursor, walkerAtTime, shortSpan,
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.WalkTrajectory = api;
})(typeof window !== 'undefined' ? window : globalThis);
