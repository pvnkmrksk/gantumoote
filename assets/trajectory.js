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

    const r1 = x => Math.round(x * 10) / 10;
    const r2 = x => Math.round(x * 100) / 100;
    const r3 = x => Math.round(x * 1000) / 1000;
    const r4 = x => Math.round(x * 10000) / 10000;

    function median(values) {
        const n = values.length;
        if (!n) return 0;
        const a = Float64Array.from(values);
        a.sort();
        const m = n >> 1;
        return n & 1 ? a[m] : (a[m - 1] + a[m]) * 0.5;
    }

    const smoothLatBuf = new Float64Array(7);
    const smoothLonBuf = new Float64Array(7);

    function oddMedianBuf(buf, len) {
        for (let k = 1; k < len; k++) {
            const v = buf[k];
            let j = k - 1;
            while (j >= 0 && buf[j] > v) {
                buf[j + 1] = buf[j];
                j--;
            }
            buf[j + 1] = v;
        }
        const m = len >> 1;
        return len & 1 ? buf[m] : (buf[m - 1] + buf[m]) * 0.5;
    }

    function smooth(points, size = 5) {
        if (size !== 3 && size !== 5 && size !== 7) size = 5;
        const n = points.length;
        if (!n) return [];
        const half = size >> 1;
        const lastIdx = n - 1;
        const out = new Array(n);
        for (let i = 0; i < n; i++) {
            for (let j = -half, k = 0; j <= half; j++, k++) {
                const idx = i + j < 0 ? 0 : (i + j > lastIdx ? lastIdx : i + j);
                const p = points[idx];
                smoothLatBuf[k] = p.latitude;
                smoothLonBuf[k] = p.longitude;
            }
            out[i] = {
                ...points[i],
                latitude: oddMedianBuf(smoothLatBuf, size),
                longitude: oddMedianBuf(smoothLonBuf, size),
            };
        }
        return out;
    }

    function segments(reports, gapMinutes = 30) {
        const result = [];
        let current = [];
        const gapMs = gapMinutes * 60000;
        for (let i = 0; i < reports.length; i++) {
            const r = reports[i];
            if (current.length && r.time - current[current.length - 1].time > gapMs) {
                result.push(current);
                current = [];
            }
            current.push(r);
        }
        if (current.length) result.push(current);
        return result;
    }

    const RAD = Math.PI / 180;
    const EARTH_M_PER_DEG = 6371008.8 * RAD;
    function wrappedDelta(from, to) {
        return ((to - from + 540) % 360) - 180;
    }

    function distCoords(lat1Deg, lon1Deg, lat2Deg, lon2Deg) {
        const dLat = (lat2Deg - lat1Deg) * RAD;
        const dLon = wrappedDelta(lon1Deg, lon2Deg) * RAD * Math.cos((lat1Deg + lat2Deg) * 0.5 * RAD);
        return 6371008.8 * Math.hypot(dLat, dLon);
    }

    function distanceMeters(a, b) {
        return distCoords(a.latitude, a.longitude, b.latitude, b.longitude);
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

    function plausibleTransition(a, b, maxMps) {
        const dtSec = Math.max(12, Math.abs(b.time - a.time) / 1000);
        const slack = Math.min(350, Math.max(90, (a.accuracy_m || 30) + (b.accuracy_m || 30)));
        const effDist = Math.max(0, distanceMeters(a, b) - slack);
        return (effDist / dtSec) <= maxMps;
    }

    // Reject impossible finder-location teleport spikes (e.g. > 150 km/h) while handling bad initial anchors
    // and legitimate multi-point chapters after long transit gaps. Never mutates input reports.
    function filterSpeedOutliers(reports, maxKmh = 150) {
        if (!Number.isFinite(maxKmh) || maxKmh <= 0 || reports.length <= 1) return reports.slice();
        const maxMps = maxKmh / 3.6;
        const kept = [reports[0]];

        for (let i = 1; i < reports.length; i++) {
            const candidate = reports[i];
            const last = kept.at(-1);
            if (plausibleTransition(last, candidate, maxMps)) {
                kept.push(candidate);
                continue;
            }

            // Look ahead up to 5 sightings to distinguish a transient spike from a bad initial anchor or post-flight chapter.
            const lookEnd = Math.min(reports.length - 1, i + 5);
            let lastSupport = 0;
            let candSupport = 0;
            let prevCand = candidate;
            for (let j = i + 1; j <= lookEnd; j++) {
                if (plausibleTransition(last, reports[j], maxMps)) lastSupport++;
                if (plausibleTransition(prevCand, reports[j], maxMps)) {
                    candSupport++;
                    prevCand = reports[j];
                }
            }

            if (kept.length === 1 && lastSupport === 0 && candSupport >= 1) {
                // First point itself was an isolated teleport outlier; replace it with the real trajectory start.
                kept[0] = candidate;
            } else if (lastSupport === 0 && candSupport >= 2 && (candidate.time - last.time) >= 15 * 60000) {
                // Legitimate new chapter after >= 15 min offline transit (e.g. flight) with consistent destination fixes.
                kept.push(candidate);
            }
            // Otherwise candidate is an impossible-speed spike; skip it and keep `last` as anchor.
        }
        return kept;
    }

    // Centripetal Catmull-Rom (alpha=0.5) evaluation on leg [pts[idx], pts[idx+1]] with optional Watercolor wave.
    // Guarantees exact pass-through at sightings and zero cusps/overshoots across uneven leg lengths.
    function evalCatmullLeg(pts, idx, u, wavy = false) {
        const p1 = pts[idx];
        const p2 = pts[idx + 1];
        const scale = 111320 * Math.max(0.001, Math.cos(((p1.latitude + p2.latitude) * 0.5) * RAD));
        const x2 = wrappedDelta(p1.longitude, p2.longitude) * scale;
        const y2 = (p2.latitude - p1.latitude) * 111320;
        const chord = Math.hypot(x2, y2);
        if (chord < 3 || Math.abs(p2.longitude - p1.longitude) > 180) {
            return {
                longitude: p1.longitude + wrappedDelta(p1.longitude, p2.longitude) * u,
                latitude: lerp(p1.latitude, p2.latitude, u),
                east: x2 * u,
                north: y2 * u,
                chord,
            };
        }

        let x0, y0, x3, y3;
        if (idx > 0) {
            x0 = wrappedDelta(p1.longitude, pts[idx - 1].longitude) * scale;
            y0 = (pts[idx - 1].latitude - p1.latitude) * 111320;
        } else {
            x0 = -x2;
            y0 = -y2;
        }
        if (idx + 2 < pts.length) {
            x3 = wrappedDelta(p1.longitude, pts[idx + 2].longitude) * scale;
            y3 = (pts[idx + 2].latitude - p1.latitude) * 111320;
        } else {
            x3 = 2 * x2;
            y3 = 2 * y2;
        }

        const d01 = Math.max(1.0, Math.sqrt(Math.hypot(x0, y0)));
        const d12 = Math.max(1.0, Math.sqrt(chord));
        const d23 = Math.max(1.0, Math.sqrt(Math.hypot(x3 - x2, y3 - y2)));
        const t1 = d01;
        const t2 = t1 + d12;
        const t3 = t2 + d23;
        const t = t1 + clamp(u, 0, 1) * d12;

        const a1x = (t1 - t) / d01 * x0;
        const a1y = (t1 - t) / d01 * y0;
        const a2x = (t - t1) / d12 * x2;
        const a2y = (t - t1) / d12 * y2;
        const a3x = (t3 - t) / d23 * x2 + (t - t2) / d23 * x3;
        const a3y = (t3 - t) / d23 * y2 + (t - t2) / d23 * y3;

        const b1x = (t2 - t) / (d01 + d12) * a1x + t / (d01 + d12) * a2x;
        const b1y = (t2 - t) / (d01 + d12) * a1y + t / (d01 + d12) * a2y;
        const b2x = (t3 - t) / (d12 + d23) * a2x + (t - t1) / (d12 + d23) * a3x;
        const b2y = (t3 - t) / (d12 + d23) * a2y + (t - t1) / (d12 + d23) * a3y;

        let cx = (t2 - t) / d12 * b1x + (t - t1) / d12 * b2x;
        let cy = (t2 - t) / d12 * b1y + (t - t1) / d12 * b2y;

        if (wavy && chord >= 8) {
            const amp = Math.min(4.0, chord * 0.03);
            const seed = p1.longitude * 94 + p1.latitude * 52;
            const dir = Math.sin(seed) < 0 ? -1 : 1;
            const wave = dir * amp * Math.sin(Math.PI * u) *
                (0.70 * Math.sin(2.4 * Math.PI * u + 0.35 * Math.cos(seed)) + 0.30 * Math.sin(4.6 * Math.PI * u));
            cx -= (y2 / chord) * wave;
            cy += (x2 / chord) * wave;
        }

        return {
            longitude: p1.longitude + cx / scale,
            latitude: p1.latitude + cy / 111320,
            east: cx,
            north: cy,
            chord,
        };
    }

    function catmullLegSample(pts, idx, u, wavy = false) {
        const here = evalCatmullLeg(pts, idx, u, wavy);
        if (here.chord < 1) {
            const fallback = idx > 0 ? bearingDegrees(pts[idx - 1], pts[idx]) : 18;
            return {longitude: here.longitude, latitude: here.latitude, bearing: fallback};
        }
        const eps = 0.025;
        const uA = Math.max(0, u - eps), uB = Math.min(1, u + eps);
        const pA = uA === u ? here : evalCatmullLeg(pts, idx, uA, wavy);
        const pB = uB === u ? here : evalCatmullLeg(pts, idx, uB, wavy);
        const dx = pB.east - pA.east, dy = pB.north - pA.north;
        const bearing = (Math.abs(dx) > 1e-6 || Math.abs(dy) > 1e-6)
            ? (Math.atan2(dx, dy) / RAD + 360) % 360
            : bearingDegrees(pts[idx], pts[idx + 1]);
        return {longitude: here.longitude, latitude: here.latitude, bearing};
    }

    function expandCurvedPolyline(nodes, wavy = false, maxSubSteps = 8) {
        if (nodes.length <= 1) {
            return nodes.map(n => ({
                id: n.id,
                longitude: n.longitude,
                latitude: n.latitude,
                time: n.endTime ?? n.time,
            }));
        }
        const n0 = nodes[0];
        const poly = [{
            id: n0.id,
            longitude: n0.longitude,
            latitude: n0.latitude,
            time: n0.endTime ?? n0.time,
        }];
        for (let k = 0; k < nodes.length - 1; k++) {
            const from = nodes[k], to = nodes[k + 1];
            const dist = distanceMeters(from, to);
            const steps = dist < 8 || maxSubSteps <= 1 ? 1 : clamp(Math.ceil(dist / 36), 3, maxSubSteps);
            const tStart = from.endTime ?? from.time;
            const tEnd = to.startTime ?? to.time;
            for (let s = 1; s <= steps; s++) {
                const u = s / steps;
                const pt = s === steps
                    ? to
                    : evalCatmullLeg(nodes, k, u, wavy);
                poly.push({
                    id: u < 0.5 ? from.id : to.id,
                    longitude: pt.longitude,
                    latitude: pt.latitude,
                    time: lerp(tStart, tEnd, u),
                });
            }
        }
        return poly;
    }

    function expandLinearPolyline(nodes, maxSubSteps = 6) {
        if (nodes.length <= 1 || maxSubSteps <= 1) return nodes;
        const poly = [nodes[0]];
        for (let k = 0; k < nodes.length - 1; k++) {
            const from = nodes[k], to = nodes[k + 1];
            const dist = distanceMeters(from, to);
            const steps = dist < 12 ? 1 : clamp(Math.ceil(dist / 60), 2, maxSubSteps);
            for (let s = 1; s <= steps; s++) {
                const u = s / steps;
                poly.push({
                    id: u < 0.5 ? from.id : to.id,
                    longitude: from.longitude + wrappedDelta(from.longitude, to.longitude) * u,
                    latitude: lerp(from.latitude, to.latitude, u),
                    time: lerp(from.time, to.time, u),
                });
            }
        }
        return poly;
    }

    function pushRouteFeature(features, fromPt, toPt, first, last, useRecency, pal, smoothed) {
        const p = useRecency ? visualProgress(toPt.time, first, last) : progress(toPt.time, first, last);
        const properties = {
            color: color(p, pal),
            smoothed,
        };
        if (useRecency) {
            properties.progress = r4(p);
            properties.t0 = fromPt.time - first;
            properties.t1 = toPt.time - first;
            properties.weight = r2(2.8 + 1.6 * Math.pow(p, 0.80));
            properties.baseOpacity = r3(0.76 + 0.22 * Math.pow(p, 0.72));
        }
        features.push({
            type: 'Feature',
            properties,
            geometry: {
                type: 'LineString',
                coordinates: [[fromPt.longitude, fromPt.latitude], [toPt.longitude, toPt.latitude]],
            },
        });
    }

    function routeFeatures(reports, options = {}) {
        const features = [];
        if (!reports.length) return features;
        const first = options.first ?? reports[0]?.time ?? 0;
        const last = options.last ?? reports.at(-1)?.time ?? 0;
        const useRecency = Boolean(options.recency);
        const curved = Boolean(options.curve);
        const linearSub = Boolean(options.subdivide);
        const wavy = Boolean(options.wavy);
        const smoothed = !!options.smooth;
        const maxSubSteps = reports.length > 600 ? 2 : reports.length > 250 ? 4 : 8;

        if (!curved && !wavy) {
            for (const raw of segments(reports, options.gap || 30)) {
                const base = options.smooth ? smooth(raw, options.median || 5) : raw;
                const line = base.length < 2 ? base
                    : linearSub ? expandLinearPolyline(base, Math.min(6, maxSubSteps))
                    : base;
                for (let i = 1; i < line.length; i++) {
                    pushRouteFeature(features, line[i - 1], line[i], first, last, useRecency, options.palette, smoothed);
                }
            }
            return features;
        }

        // Curved / Watercolor mode: collapse stationary/jitter hairballs, simplify sub-stride chatter,
        // and thin older overlapping repeated-pass sub-segments (|dt| > 90s within 18m) newest-first.
        const routeStride = options.strideMeters || 20;
        const subFrom = [];
        const subTo = [];
        for (const raw of segments(reports, options.gap || 30)) {
            const base = options.smooth ? smooth(raw, options.median || 5) : raw;
            const cleanNodes = simplifySegmentNodes(collapseDwells(base, routeStride), routeStride);
            if (cleanNodes.length < 2) continue;
            const line = expandCurvedPolyline(cleanNodes, wavy, maxSubSteps);
            for (let i = 1; i < line.length; i++) {
                subFrom.push(line[i - 1]);
                subTo.push(line[i]);
            }
        }

        const nSub = subFrom.length;
        if (!nSub) return features;
        if (nSub === 1) {
            pushRouteFeature(features, subFrom[0], subTo[0], first, last, useRecency, options.palette, smoothed);
            return features;
        }

        const originLat = subFrom[0].latitude;
        const originLon = subFrom[0].longitude;
        const refCos = Math.max(0.01, Math.cos(Math.min(89.5, Math.abs(subFrom[nSub >> 1].latitude)) * RAD));
        const xScale = EARTH_M_PER_DEG * refCos;
        const segX0 = new Float64Array(nSub);
        const segY0 = new Float64Array(nSub);
        const segX1 = new Float64Array(nSub);
        const segY1 = new Float64Array(nSub);
        const segDX = new Float64Array(nSub);
        const segDY = new Float64Array(nSub);
        const segInvLenSq = new Float64Array(nSub);
        const segMidTime = new Float64Array(nSub);

        for (let i = 0; i < nSub; i++) {
            const a = subFrom[i], b = subTo[i];
            const x0 = wrappedDelta(originLon, a.longitude) * xScale;
            const y0 = (a.latitude - originLat) * EARTH_M_PER_DEG;
            const x1 = wrappedDelta(originLon, b.longitude) * xScale;
            const y1 = (b.latitude - originLat) * EARTH_M_PER_DEG;
            const dx = x1 - x0, dy = y1 - y0;
            const lenSq = dx * dx + dy * dy;
            segX0[i] = x0;
            segY0[i] = y0;
            segX1[i] = x1;
            segY1[i] = y1;
            segDX[i] = dx;
            segDY[i] = dy;
            segInvLenSq[i] = lenSq > 1e-6 ? 1 / lenSq : 0;
            segMidTime[i] = (a.time + b.time) * 0.5;
        }

        const invCell = 1 / 26.0; // >= 18m clearance + 7m max half-stamp spacing
        const CLEARANCE_SQ = 18 * 18;
        const HASH_MASK = 4095;
        const head = new Int32Array(4096).fill(-1);
        let poolCap = Math.max(128, nSub * 3);
        let poolNext = new Int32Array(poolCap);
        let poolSeg = new Int32Array(poolCap);
        let poolCX = new Int32Array(poolCap);
        let poolCY = new Int32Array(poolCap);
        let poolLen = 0;
        const keepSub = new Uint8Array(nSub);

        function insertCell(cx, cy, segIdx) {
            if (poolLen === poolCap) {
                poolCap *= 2;
                const nNext = new Int32Array(poolCap); nNext.set(poolNext); poolNext = nNext;
                const nSeg = new Int32Array(poolCap); nSeg.set(poolSeg); poolSeg = nSeg;
                const nCX = new Int32Array(poolCap); nCX.set(poolCX); poolCX = nCX;
                const nCY = new Int32Array(poolCap); nCY.set(poolCY); poolCY = nCY;
            }
            const h = (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663)) & HASH_MASK;
            const slot = poolLen++;
            poolCX[slot] = cx;
            poolCY[slot] = cy;
            poolSeg[slot] = segIdx;
            poolNext[slot] = head[h];
            head[h] = slot;
        }

        function isNearNewer(px, py, candTime) {
            const cx = Math.floor(px * invCell);
            const cy = Math.floor(py * invCell);
            for (let dxCell = -1; dxCell <= 1; dxCell++) {
                const tx = cx + dxCell;
                const hx = Math.imul(tx, 73856093);
                for (let dyCell = -1; dyCell <= 1; dyCell++) {
                    const ty = cy + dyCell;
                    let slot = head[(hx ^ Math.imul(ty, 19349663)) & HASH_MASK];
                    while (slot !== -1) {
                        if (poolCX[slot] === tx && poolCY[slot] === ty) {
                            const j = poolSeg[slot];
                            const dt = segMidTime[j] - candTime;
                            if (dt > 90000 || dt < -90000) {
                                const ax = segX0[j], ay = segY0[j];
                                const dx = segDX[j], dy = segDY[j];
                                const invL2 = segInvLenSq[j];
                                let qx = px - ax, qy = py - ay;
                                if (invL2 > 0) {
                                    let t = (qx * dx + qy * dy) * invL2;
                                    if (t < 0) t = 0;
                                    else if (t > 1) t = 1;
                                    qx -= dx * t;
                                    qy -= dy * t;
                                }
                                if (qx * qx + qy * qy <= CLEARANCE_SQ) return true;
                            }
                        }
                        slot = poolNext[slot];
                    }
                }
            }
            return false;
        }

        for (let i = nSub - 1; i >= 0; i--) {
            const gx0 = segX0[i], gy0 = segY0[i];
            const gx1 = segX1[i], gy1 = segY1[i];
            const tMid = segMidTime[i];
            const mx = (gx0 + gx1) * 0.5;
            const my = (gy0 + gy1) * 0.5;

            if (
                isNearNewer(mx, my, tMid) &&
                isNearNewer(gx0, gy0, tMid) &&
                isNearNewer(gx1, gy1, tMid)
            ) {
                continue;
            }

            keepSub[i] = 1;
            const dx = segDX[i], dy = segDY[i];
            const gLen = Math.hypot(dx, dy);
            const stamps = Math.min(32, Math.max(1, Math.ceil(gLen / 14)));
            let prevCx = 2147483647, prevCy = 2147483647;
            for (let s = 0; s <= stamps; s++) {
                const u = s / stamps;
                const cx = Math.floor((gx0 + dx * u) * invCell);
                const cy = Math.floor((gy0 + dy * u) * invCell);
                if (cx !== prevCx || cy !== prevCy) {
                    insertCell(cx, cy, i);
                    prevCx = cx;
                    prevCy = cy;
                }
            }
        }

        for (let i = 0; i < nSub; i++) {
            if (keepSub[i]) {
                pushRouteFeature(features, subFrom[i], subTo[i], first, last, useRecency, options.palette, smoothed);
            }
        }
        return features;
    }

    // Tight ~20px Marauder walking cadence so Left/Right boots pace smoothly with clean ~6px parchment breathing room.
    function strideForZoom(zoom = 15, latitude = 47) {
        const cosLat = Math.max(0.2, Math.cos(Math.abs(latitude) * RAD));
        const metersPerPx = 40075016.686 * cosLat / (512 * Math.pow(2, clamp(zoom, 1, 20)));
        return clamp(metersPerPx * 20.0, 3.2, 45000);
    }

    function localMeters(origin, p) {
        const midLat = (origin.latitude + p.latitude) * 0.5 * RAD;
        return {
            x: wrappedDelta(origin.longitude, p.longitude) * EARTH_M_PER_DEG * Math.cos(midLat),
            y: (p.latitude - origin.latitude) * EARTH_M_PER_DEG,
        };
    }

    // Collapse stationary dwell clusters (>= 8 min) and high-tortuosity indoor jitter clouds into clean anchor nodes.
    function collapseDwells(seg, stride) {
        if (seg.length <= 1) {
            return seg.map(p => ({
                id: p.id,
                latitude: p.latitude,
                longitude: p.longitude,
                time: p.time,
                startTime: p.time,
                endTime: p.time,
                dwellMinutes: 0,
            }));
        }
        const dwellRadius = Math.max(24, stride * 0.85);
        const maxDiag = Math.max(54, dwellRadius * 1.85);
        const nodes = [];
        let i = 0;
        while (i < seg.length) {
            const anchor = seg[i];
            const anchorLon = anchor.longitude;
            let sumLat = anchor.latitude;
            let sumDLon = 0;
            let minLat = anchor.latitude, maxLat = anchor.latitude;
            let minDLon = 0, maxDLon = 0;
            let pathMeters = 0;
            let j = i + 1;

            while (j < seg.length) {
                const cand = seg[j];
                const dLon = wrappedDelta(anchorLon, cand.longitude);
                const nCount = j - i + 1;
                const meanLat = (sumLat + cand.latitude) / nCount;
                const meanLon = anchorLon + (sumDLon + dLon) / nCount;
                if (distCoords(meanLat, meanLon, cand.latitude, cand.longitude) > dwellRadius) break;
                const nextMinLat = cand.latitude < minLat ? cand.latitude : minLat;
                const nextMaxLat = cand.latitude > maxLat ? cand.latitude : maxLat;
                const nextMinDLon = dLon < minDLon ? dLon : minDLon;
                const nextMaxDLon = dLon > maxDLon ? dLon : maxDLon;
                if (distCoords(nextMinLat, anchorLon + nextMinDLon, nextMaxLat, anchorLon + nextMaxDLon) > maxDiag) break;
                const prev = seg[j - 1];
                pathMeters += distCoords(prev.latitude, prev.longitude, cand.latitude, cand.longitude);
                sumLat += cand.latitude;
                sumDLon += dLon;
                minLat = nextMinLat;
                maxLat = nextMaxLat;
                minDLon = nextMinDLon;
                maxDLon = nextMaxDLon;
                j++;
            }

            const count = j - i;
            const endPt = seg[j - 1];
            const spanMin = (endPt.time - anchor.time) / 60000;
            const netDisp = count > 1 ? distCoords(anchor.latitude, anchorLon, endPt.latitude, endPt.longitude) : 0;
            const isLongDwell = count >= 2 && spanMin >= 8;
            const isJitterCloud = count >= 4 && pathMeters > Math.max(12, netDisp * 2.2);

            if (isLongDwell || isJitterCloud) {
                const lats = new Float64Array(count);
                const dLons = new Float64Array(count);
                for (let k = 0; k < count; k++) {
                    const p = seg[i + k];
                    lats[k] = p.latitude;
                    dLons[k] = wrappedDelta(anchorLon, p.longitude);
                }
                lats.sort();
                dLons.sort();
                const mid = count >> 1;
                const medLat = count & 1 ? lats[mid] : (lats[mid - 1] + lats[mid]) * 0.5;
                const medDLon = count & 1 ? dLons[mid] : (dLons[mid - 1] + dLons[mid]) * 0.5;
                nodes.push({
                    id: endPt.id,
                    latitude: medLat,
                    longitude: anchorLon + medDLon,
                    time: endPt.time,
                    startTime: anchor.time,
                    endTime: endPt.time,
                    dwellMinutes: spanMin >= 8 ? Math.round(spanMin) : 0,
                });
                i = j;
            } else {
                nodes.push({
                    id: anchor.id,
                    latitude: anchor.latitude,
                    longitude: anchorLon,
                    time: anchor.time,
                    startTime: anchor.time,
                    endTime: anchor.time,
                    dwellMinutes: 0,
                });
                i++;
            }
        }
        return nodes;
    }

    // Radial / turn-preserving polyline simplification (~0.85 * stride): strips sub-stride GPS micro-zigzags
    // while preserving monotonic time, exact segment endpoints, real street corners, and corridor turnarounds.
    function simplifySegmentNodes(nodes, stride) {
        if (nodes.length <= 2) return nodes;
        const radialTol = stride * 0.85;
        const kept = [nodes[0]];
        let anchorIdx = 0;

        while (anchorIdx < nodes.length - 1) {
            const anchor = kept.at(-1);
            let nextIdx = anchorIdx + 1;
            let subPathLen = 0;
            while (
                nextIdx < nodes.length - 1 &&
                nodes[nextIdx].dwellMinutes < 8 &&
                distanceMeters(anchor, nodes[nextIdx]) < radialTol
            ) {
                subPathLen += distanceMeters(nodes[nextIdx - 1], nodes[nextIdx]);
                nextIdx++;
            }
            subPathLen += distanceMeters(nodes[nextIdx - 1], nodes[nextIdx]);
            const target = nodes[nextIdx];

            if (nextIdx - anchorIdx > 1) {
                const vTarget = localMeters(anchor, target);
                const chord = Math.hypot(vTarget.x, vTarget.y);
                let bestCornerIdx = -1;
                let bestPerp = 0;
                let furthestIdx = -1;
                let furthestDist = 0;
                let pathToFurthest = 0;
                let runningPath = 0;

                for (let m = anchorIdx + 1; m < nextIdx; m++) {
                    runningPath += distanceMeters(nodes[m - 1], nodes[m]);
                    const vm = localMeters(anchor, nodes[m]);
                    const dm = Math.hypot(vm.x, vm.y);
                    if (dm > furthestDist) {
                        furthestDist = dm;
                        furthestIdx = m;
                        pathToFurthest = runningPath;
                    }
                    if (chord >= radialTol * 0.70) {
                        const tProj = clamp((vm.x * vTarget.x + vm.y * vTarget.y) / (chord * chord), 0, 1);
                        const perp = Math.hypot(vm.x - vTarget.x * tProj, vm.y - vTarget.y * tProj);
                        if (perp > bestPerp) {
                            bestPerp = perp;
                            bestCornerIdx = m;
                        }
                    }
                }

                let splitIdx = -1;
                if (bestCornerIdx !== -1 && bestPerp >= Math.max(6, stride * 0.32)) {
                    const leg1 = distanceMeters(anchor, nodes[bestCornerIdx]);
                    const leg2 = distanceMeters(nodes[bestCornerIdx], target);
                    if (leg1 >= stride * 0.35 && leg2 >= stride * 0.35 && subPathLen <= (leg1 + leg2) * 1.35) {
                        splitIdx = bestCornerIdx;
                    }
                }
                if (splitIdx === -1 && furthestIdx !== -1 && furthestDist >= stride * 0.50) {
                    const vm = localMeters(anchor, nodes[furthestIdx]);
                    const vBack = localMeters(nodes[furthestIdx], target);
                    const backDist = Math.hypot(vBack.x, vBack.y);
                    const cosTurn = (vm.x * vBack.x + vm.y * vBack.y) / Math.max(1e-6, furthestDist * backDist);
                    if (backDist >= stride * 0.50 && cosTurn < -0.35 && pathToFurthest <= furthestDist * 1.35) {
                        splitIdx = furthestIdx;
                    }
                }

                if (splitIdx !== -1) {
                    kept.push(nodes[splitIdx]);
                    anchorIdx = splitIdx;
                    continue;
                }
            }

            if (
                nextIdx === nodes.length - 1 &&
                kept.length >= 2 &&
                target.dwellMinutes < 8 &&
                anchor.dwellMinutes < 8 &&
                distanceMeters(anchor, target) < stride * 0.45
            ) {
                kept[kept.length - 1] = target;
            } else {
                kept.push(target);
            }
            anchorIdx = nextIdx;
        }
        return kept;
    }

    // Generate alternating Left/Right Marauder footsteps along curved paths and resting two-foot stances at dwells,
    // discretized in 2D meter space newest-first so dense multi-pass corridors stay crisp and open.
    function footprintFeatures(reports, options = {}) {
        if (!reports.length) return [];
        const first = options.first ?? reports[0].time;
        const last = options.last ?? reports.at(-1).time;
        const pal = options.palette || 'magma';
        const wavy = Boolean(options.wavy);
        const skipOccupancy = options.skipOccupancy === true;
        const refLat = reports[Math.floor(reports.length / 2)].latitude || 0;
        let stride = options.strideMeters || strideForZoom(options.zoom ?? 15, refLat);
        const rawSegs = segments(reports, options.gap || 30).map(raw =>
            options.smooth ? smooth(raw, options.median || 5) : raw
        );

        const simplifiedSegs = rawSegs.map(seg => simplifySegmentNodes(collapseDwells(seg, stride), stride));

        let totalMeters = 0;
        for (const nodes of simplifiedSegs) {
            for (let i = 1; i < nodes.length; i++) totalMeters += distanceMeters(nodes[i - 1], nodes[i]) * 1.08;
        }
        const maxSteps = options.maxSteps || 1600;
        if (totalMeters / stride > maxSteps) stride = totalMeters / maxSteps;

        const maxSubSteps = reports.length > 800 ? 4 : 8;
        const candidates = [];

        for (const nodes of simplifiedSegs) {
            if (nodes.length === 1) {
                const n = nodes[0];
                const dm = n.dwellMinutes || 0;
                candidates.push({
                    longitude: n.longitude,
                    latitude: n.latitude,
                    time: n.endTime ?? n.time,
                    bearing: 18,
                    id: n.id,
                    stance: true,
                    dwellMinutes: dm,
                    extra: dm ? {stance: true, dwellMinutes: dm} : {stance: true},
                });
                continue;
            }

            const poly = expandCurvedPolyline(nodes, wavy, maxSubSteps);
            const edges = [];
            let segMeters = 0;
            for (let k = 1; k < poly.length; k++) {
                const d = distanceMeters(poly[k - 1], poly[k]);
                const b = d > 0.2 ? bearingDegrees(poly[k - 1], poly[k]) : (edges.at(-1)?.bearing ?? 18);
                edges.push({from: poly[k - 1], to: poly[k], dist: d, bearing: b, startDist: segMeters});
                segMeters += d;
            }

            if (segMeters < stride * 0.55) {
                const endNode = nodes.at(-1);
                const dm = nodes.reduce((s, n) => s + (n.dwellMinutes || 0), 0);
                candidates.push({
                    longitude: endNode.longitude,
                    latitude: endNode.latitude,
                    time: endNode.endTime ?? endNode.time,
                    bearing: edges[0]?.bearing ?? 18,
                    id: endNode.id,
                    stance: true,
                    dwellMinutes: dm,
                    extra: {stance: true, dwellMinutes: dm},
                });
                continue;
            }

            const segCandidates = [];
            for (let k = 0; k < nodes.length; k++) {
                if (nodes[k].dwellMinutes >= 8) {
                    const nextNode = nodes[Math.min(nodes.length - 1, k + 1)];
                    const prevNode = nodes[Math.max(0, k - 1)];
                    const b = k < nodes.length - 1 ? bearingDegrees(nodes[k], nextNode) : bearingDegrees(prevNode, nodes[k]);
                    segCandidates.push({
                        longitude: nodes[k].longitude,
                        latitude: nodes[k].latitude,
                        time: nodes[k].endTime ?? nodes[k].time,
                        bearing: b,
                        id: nodes[k].id,
                        stance: true,
                        dwellMinutes: nodes[k].dwellMinutes,
                        extra: {stance: true, dwellMinutes: nodes[k].dwellMinutes},
                    });
                }
            }

            let count = Math.max(1, Math.round(segMeters / stride));
            if (count > 1 && segMeters / count < stride * 0.94) count--;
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
                if (u < 0.3 && edgeIdx > 0 && edges[edgeIdx - 1].dist > 0.3) {
                    heading = blendAngles(edges[edgeIdx - 1].bearing, e.bearing, 0.5 + u / 0.6);
                } else if (u > 0.7 && edgeIdx < edges.length - 1 && edges[edgeIdx + 1].dist > 0.3) {
                    heading = blendAngles(e.bearing, edges[edgeIdx + 1].bearing, (u - 0.7) / 0.6);
                }

                const nearest = u < 0.5 ? e.from : e.to;
                segCandidates.push({
                    longitude: lng,
                    latitude: lat,
                    time: stepTime,
                    bearing: heading,
                    id: nearest.id,
                    stance: false,
                    extra: null,
                });
            }

            if (segCandidates.length > 1) segCandidates.sort((a, b) => a.time - b.time);
            for (const c of segCandidates) candidates.push(c);
        }

        if (!candidates.length) return [];
        candidates.sort((a, b) => a.time - b.time);

        let accepted = candidates;
        if (!skipOccupancy && candidates.length > 1) {
            const nCand = candidates.length;
            const samePassSep = stride * 0.82;
            const crossPassSep = Math.max(stride * 1.45, 20);
            const stanceSep = Math.max(stride * 1.55, 22);
            const cellSize = Math.max(stanceSep, crossPassSep);
            const invCell = 1 / cellSize;
            const originLat = candidates[0].latitude;
            const originLon = candidates[0].longitude;
            let maxAbsLat = 0;
            for (let i = 0; i < nCand; i++) {
                const aLat = Math.abs(candidates[i].latitude);
                if (aLat > maxAbsLat) maxAbsLat = aLat;
            }
            const minCos = Math.max(0.01, Math.cos(Math.min(89.5, maxAbsLat) * RAD));
            const HASH_MASK = 4095;
            const head = new Int32Array(4096).fill(-1);
            const next = new Int32Array(nCand);
            const cellX = new Int32Array(nCand);
            const cellY = new Int32Array(nCand);
            const keep = new Uint8Array(nCand);

            function tryInsertCandidate(i) {
                const cand = candidates[i];
                const gx = wrappedDelta(originLon, cand.longitude) * EARTH_M_PER_DEG * minCos;
                const gy = (cand.latitude - originLat) * EARTH_M_PER_DEG;
                const cx = Math.floor(gx * invCell);
                const cy = Math.floor(gy * invCell);

                for (let dx = -1; dx <= 1; dx++) {
                    const tx = cx + dx;
                    const hx = Math.imul(tx, 73856093);
                    for (let dy = -1; dy <= 1; dy++) {
                        const ty = cy + dy;
                        const h = (hx ^ Math.imul(ty, 19349663)) & HASH_MASK;
                        let idx = head[h];
                        while (idx !== -1) {
                            if (cellX[idx] === tx && cellY[idx] === ty) {
                                const other = candidates[idx];
                                const reqSep = (cand.stance || other.stance)
                                    ? stanceSep
                                    : (Math.abs(cand.time - other.time) <= 90000 ? samePassSep : crossPassSep);
                                if (distCoords(cand.latitude, cand.longitude, other.latitude, other.longitude) < reqSep) {
                                    return;
                                }
                            }
                            idx = next[idx];
                        }
                    }
                }

                keep[i] = 1;
                cellX[i] = cx;
                cellY[i] = cy;
                const h = (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663)) & HASH_MASK;
                next[i] = head[h];
                head[h] = i;
            }

            // Pass 1: Insert true dwell stances (dwellMinutes >= 8) newest-first so newer exit steps never delete them.
            for (let i = nCand - 1; i >= 0; i--) {
                if (candidates[i].stance && (candidates[i].dwellMinutes || 0) >= 8) {
                    tryInsertCandidate(i);
                }
            }
            // Pass 2: Insert remaining candidates newest-first so the freshest pass gets an unbroken stride sequence
            // while older repeated passes (> 90s) collapse cleanly into a single trail.
            for (let i = nCand - 1; i >= 0; i--) {
                if (!(candidates[i].stance && (candidates[i].dwellMinutes || 0) >= 8)) {
                    tryInsertCandidate(i);
                }
            }

            accepted = [];
            for (let i = 0; i < nCand; i++) {
                if (keep[i]) accepted.push(candidates[i]);
            }
        }

        const features = new Array(accepted.length);
        let footParity = 0;
        for (let idx = 0; idx < accepted.length; idx++) {
            const c = accepted[idx];
            const p = visualProgress(c.time, first, last);
            const icon = c.stance
                ? 'walk-step-stance'
                : ((footParity++ % 2 === 0) ? 'walk-step-left' : 'walk-step-right');
            const props = {
                icon,
                bearing: r1(((c.bearing % 360) + 360) % 360),
                color: color(p, pal),
                progress: r4(p),
                baseOpacity: r3(0.78 + 0.21 * Math.pow(p, 0.70)),
                t: c.time - first,
                time: c.time,
                stepIndex: idx,
                stepPhase: c.stance ? -1 : idx % 8,
                stepMod: c.stance ? -1 : idx % 14,
                id: c.id || '',
            };
            if (c.extra) Object.assign(props, c.extra);
            features[idx] = {
                type: 'Feature',
                properties: props,
                geometry: {type: 'Point', coordinates: [c.longitude, c.latitude]},
            };
        }
        return features;
    }

    function shortSpan(minutes) {
        if (minutes < 60) return `${Math.max(1, Math.round(minutes))}m`;
        const h = Math.floor(minutes / 60), m = Math.round(minutes % 60);
        return m ? `${h}h ${m}m` : `${h}h`;
    }

    // Motion-weighted playback schedule: fast-forwards parked/indoor dwells & overnight gaps so a whole day plays in ~28-34s at 1x (and ~7-15s at 2x/4x).
    function buildPlaybackSchedule(reports, options = {}) {
        const gapMs = (options.gap || 30) * 60000;
        if (reports.length <= 1) {
            const t = reports[0]?.time || 0;
            return {totalMs: 0, startTime: t, endTime: t, legs: []};
        }
        const nLegs = reports.length - 1;
        const legs = new Array(nLegs);
        let movingCount = 0;
        let rawSum = 0;
        for (let i = 1; i < reports.length; i++) {
            const prev = reports[i - 1], curr = reports[i];
            const t0 = prev.time;
            const t1 = curr.time;
            const dt = t1 > t0 ? t1 - t0 : 0;
            const isGap = dt > gapMs;
            const dist = distCoords(prev.latitude, prev.longitude, curr.latitude, curr.longitude);
            let weight;
            if (isGap) {
                weight = 440;
            } else if (dist < 20) {
                // Stationary / indoor jitter: skim quickly instead of boring real-time waiting.
                weight = dt === 0 ? 35 : 55;
            } else {
                movingCount++;
                weight = clamp(220 + Math.pow(Math.min(dist, 2500), 0.62) * 8.5, 240, 1250);
            }
            rawSum += weight;
            legs[i - 1] = {indexFrom: i - 1, indexTo: i, t0, t1, dt, dist, isGap, weight, c0: 0, c1: 0, dur: 0};
        }
        rawSum = rawSum || 1;
        const minTarget = Math.min(4800, Math.max(2400, nLegs * 700));
        const maxTarget = clamp(7500 + movingCount * 520, 9000, 34000);
        const targetTotal = clamp(rawSum, minTarget, maxTarget);
        const scale = targetTotal / rawSum;

        let cursor = 0;
        for (let i = 0; i < nLegs; i++) {
            const leg = legs[i];
            const dur = leg.weight * scale;
            leg.c0 = cursor;
            leg.c1 = cursor + dur;
            leg.dur = dur;
            cursor += dur;
        }
        return {totalMs: cursor, startTime: reports[0].time, endTime: reports[nLegs].time, legs};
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

    // Interpolate the walker's exact position and curve tangent along the Catmull-Rom path at worldTime.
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
            const pick = u > 0.96 ? b : a;
            const rawPick = u > 0.96 ? reports[lo + 1] : reports[lo];
            const heading = lo + 2 < pts.length && u > 0.96
                ? bearingDegrees(b, pts[lo + 2])
                : (lo > 0 ? bearingDegrees(pts[lo - 1], a) : bearingDegrees(a, b));
            return {
                longitude: pick.longitude, latitude: pick.latitude, bearing: heading,
                time: pick.time, sighting: rawPick, resting: true,
            };
        }
        const u = dt > 0 ? clamp((worldTime - a.time) / dt, 0, 1) : 1;
        const dist = distanceMeters(a, b);
        const dtSec = Math.max(0.001, dt / 1000);
        let isResting = dist < 12 && (dtSec >= 45 || dist / dtSec < 0.28);

        // Detect stationary indoor/courtyard jitter clouds so the walker banner stays calm above the resting stance.
        let w0 = lo, w1 = lo + 1;
        while (w0 > 0 && lo - w0 < 3 && (pts[w0].time - pts[w0 - 1].time) <= gapMs) w0--;
        while (w1 < pts.length - 1 && w1 - lo < 4 && (pts[w1 + 1].time - pts[w1].time) <= gapMs) w1++;
        const winCount = w1 - w0 + 1;
        if (winCount >= 4) {
            const refLon = pts[w0].longitude;
            let minLat = pts[w0].latitude, maxLat = minLat;
            let minDLon = 0, maxDLon = 0, winPath = 0;
            for (let m = w0 + 1; m <= w1; m++) {
                const pm = pts[m];
                const dLon = wrappedDelta(refLon, pm.longitude);
                if (pm.latitude < minLat) minLat = pm.latitude;
                if (pm.latitude > maxLat) maxLat = pm.latitude;
                if (dLon < minDLon) minDLon = dLon;
                if (dLon > maxDLon) maxDLon = dLon;
                winPath += distCoords(pts[m - 1].latitude, pts[m - 1].longitude, pm.latitude, pm.longitude);
            }
            const diag = distCoords(minLat, refLon + minDLon, maxLat, refLon + maxDLon);
            const winNet = distCoords(pts[w0].latitude, refLon, pts[w1].latitude, pts[w1].longitude);
            const winMin = (pts[w1].time - pts[w0].time) / 60000;
            if (diag <= 60 && (winMin >= 8 || winPath > Math.max(16, winNet * 2.2))) {
                isResting = true;
                if (!options.smooth) {
                    const mA0 = Math.max(w0, lo - 2), mA1 = Math.min(w1, lo + 2);
                    const lenA = mA1 - mA0 + 1;
                    for (let k = 0; k < lenA; k++) {
                        smoothLatBuf[k] = pts[mA0 + k].latitude;
                        smoothLonBuf[k] = wrappedDelta(refLon, pts[mA0 + k].longitude);
                    }
                    const aLat = oddMedianBuf(smoothLatBuf, lenA);
                    const aLon = refLon + oddMedianBuf(smoothLonBuf, lenA);

                    const mB0 = Math.max(w0, lo - 1), mB1 = Math.min(w1, lo + 3);
                    const lenB = mB1 - mB0 + 1;
                    for (let k = 0; k < lenB; k++) {
                        smoothLatBuf[k] = pts[mB0 + k].latitude;
                        smoothLonBuf[k] = wrappedDelta(refLon, pts[mB0 + k].longitude);
                    }
                    const bLat = oddMedianBuf(smoothLatBuf, lenB);
                    const bLon = refLon + oddMedianBuf(smoothLonBuf, lenB);

                    const heading = w1 + 1 < pts.length
                        ? bearingDegrees({latitude: bLat, longitude: bLon}, pts[w1 + 1])
                        : (w0 > 0 ? bearingDegrees(pts[w0 - 1], {latitude: aLat, longitude: aLon}) : 18);
                    return {
                        longitude: aLon + wrappedDelta(aLon, bLon) * u,
                        latitude: lerp(aLat, bLat, u),
                        bearing: heading,
                        time: worldTime,
                        sighting: u < 0.5 ? reports[lo] : reports[lo + 1],
                        resting: true,
                    };
                }
            }
        }

        if (options.curve === false && !options.wavy) {
            const heading = dist > 0.5 ? bearingDegrees(a, b) : (lo > 0 ? bearingDegrees(pts[lo - 1], a) : 18);
            return {
                longitude: a.longitude + wrappedDelta(a.longitude, b.longitude) * u,
                latitude: lerp(a.latitude, b.latitude, u),
                bearing: heading,
                time: worldTime,
                sighting: u < 0.5 ? reports[lo] : reports[lo + 1],
                resting: isResting,
            };
        }
        const sample = catmullLegSample(pts, lo, u, Boolean(options.wavy));
        return {
            longitude: sample.longitude,
            latitude: sample.latitude,
            bearing: sample.bearing,
            time: worldTime,
            sighting: u < 0.5 ? reports[lo] : reports[lo + 1],
            resting: isResting,
        };
    }

    // Small LRU cache of active segment arc-length tables so 60fps playback queries run in O(log M) (~2us/frame).
    const strideArcCache = [];

    function getSegmentArcTable(rawSeg, segPts, stride, curved, wavy) {
        const firstRef = rawSeg[0];
        const lastRef = rawSeg.at(-1);
        const key = `${rawSeg.length}|${ stride.toFixed(3) }|${ curved ? 1 : 0 }|${ wavy ? 1 : 0 }|${ segPts[0].latitude.toFixed(6) }`;
        for (let i = 0; i < strideArcCache.length; i++) {
            const hit = strideArcCache[i];
            if (hit.firstRef === firstRef && hit.lastRef === lastRef && hit.key === key) {
                return hit;
            }
        }

        const nodes = simplifySegmentNodes(collapseDwells(segPts, stride), stride);
        const samples = [];
        const legStartSampleIdx = new Int32Array(Math.max(0, nodes.length - 1));
        const legSubSteps = new Int32Array(Math.max(0, nodes.length - 1));
        const nodeCumDist = new Float64Array(nodes.length);

        let cumDist = 0;
        if (nodes.length >= 1) {
            samples.push({
                longitude: nodes[0].longitude,
                latitude: nodes[0].latitude,
                time: nodes[0].endTime ?? nodes[0].time,
                cumDist: 0,
                legIdx: 0,
                legU: 0,
            });
        }

        for (let k = 0; k < nodes.length - 1; k++) {
            legStartSampleIdx[k] = samples.length - 1;
            const from = nodes[k], to = nodes[k + 1];
            const tStart = from.endTime ?? from.time;
            const tEnd = to.startTime ?? to.time;
            const chord = distanceMeters(from, to);
            const steps = chord < 3 ? 1 : clamp(Math.ceil(chord / 6), 4, 24);
            legSubSteps[k] = steps;
            for (let s = 1; s <= steps; s++) {
                const u = s / steps;
                let pt;
                if (s === steps) {
                    pt = {longitude: to.longitude, latitude: to.latitude};
                } else if (curved || wavy) {
                    pt = evalCatmullLeg(nodes, k, u, wavy);
                } else {
                    pt = {
                        longitude: from.longitude + wrappedDelta(from.longitude, to.longitude) * u,
                        latitude: lerp(from.latitude, to.latitude, u),
                    };
                }
                const prev = samples.at(-1);
                cumDist += distanceMeters(prev, pt);
                samples.push({
                    longitude: pt.longitude,
                    latitude: pt.latitude,
                    time: lerp(tStart, tEnd, u),
                    cumDist,
                    legIdx: k,
                    legU: u,
                });
            }
            nodeCumDist[k + 1] = cumDist;
        }

        const entry = {
            firstRef,
            lastRef,
            key,
            nodes,
            samples,
            legStartSampleIdx,
            legSubSteps,
            nodeCumDist,
            totalDist: cumDist,
            curved,
            wavy,
        };
        if (strideArcCache.length >= 6) strideArcCache.shift();
        strideArcCache.push(entry);
        return entry;
    }

    function evalArcTableAtDist(table, s) {
        const {nodes, samples, totalDist, curved, wavy} = table;
        if (nodes.length <= 1 || totalDist <= 0.01) {
            const t0 = nodes[0] ? (nodes[0].endTime ?? nodes[0].time) : 0;
            return {longitude: nodes[0].longitude, latitude: nodes[0].latitude, bearing: 18, time: t0};
        }
        const target = clamp(s, 0, totalDist);
        let lo = 0, hi = samples.length - 2;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (samples[mid].cumDist <= target) lo = mid;
            else hi = mid - 1;
        }
        const s0 = samples[lo], s1 = samples[lo + 1];
        const segLen = s1.cumDist - s0.cumDist;
        const alpha = segLen > 1e-6 ? clamp((target - s0.cumDist) / segLen, 0, 1) : 0;
        const legIdx = s1.legIdx;
        const u0 = s0.legIdx === legIdx ? s0.legU : 0;
        const legU = lerp(u0, s1.legU, alpha);
        const t0Sample = s0.legIdx === legIdx ? s0.time : (nodes[legIdx].endTime ?? nodes[legIdx].time);
        const sampleTime = lerp(t0Sample, s1.time, alpha);
        if (curved || wavy) {
            const cSample = catmullLegSample(nodes, legIdx, legU, wavy);
            return {
                longitude: cSample.longitude,
                latitude: cSample.latitude,
                bearing: cSample.bearing,
                time: sampleTime,
            };
        }
        const a = nodes[legIdx], b = nodes[legIdx + 1];
        const d = distanceMeters(a, b);
        const heading = d > 0.5 ? bearingDegrees(a, b) : (legIdx > 0 ? bearingDegrees(nodes[legIdx - 1], a) : 18);
        return {
            longitude: a.longitude + wrappedDelta(a.longitude, b.longitude) * legU,
            latitude: lerp(a.latitude, b.latitude, legU),
            bearing: heading,
            time: sampleTime,
        };
    }

    // Ground-locked active Marauder stepping boots at exact arc-length multiples (stepK * stride, (stepK - 1) * stride)
    // along the Catmull-Rom curve so each boot plants firmly on a fixed street coordinate with zero foot-skating.
    function activeStridePair(reports, worldTime, options = {}) {
        if (!reports || !reports.length) {
            return {resting: true, stride: 0, distAlong: 0, stepK: 0, stepFrac: 0, trailTime: 0, walker: null, feet: []};
        }
        const first = options.first ?? reports[0].time;
        const last = options.last ?? reports.at(-1).time;
        const pal = options.palette || 'magma';
        const wavy = Boolean(options.wavy);
        const curved = options.curve !== false;
        const gapMs = (options.gap || 30) * 60000;
        const pts = options.smooth ? smooth(reports, options.median || 5) : reports;
        const refLat = reports[Math.floor(reports.length / 2)].latitude || 0;
        const stride = options.strideMeters || strideForZoom(options.zoom ?? 15, refLat);

        function walkerColor(t) {
            const p = visualProgress(t, first, last);
            return {
                progress: r4(p),
                color: pal === 'watercolor' ? color(Math.max(0.72, p), pal) : color(p, pal),
            };
        }

        function stanceResult(lng, lat, bearing, time, sighting, distAlong = 0) {
            const {progress: prog, color: ink} = walkerColor(time);
            const cleanBearing = r1(((bearing % 360) + 360) % 360);
            const walker = {
                longitude: lng,
                latitude: lat,
                bearing: cleanBearing,
                time,
                sighting,
                resting: true,
                progress: prog,
                color: ink,
            };
            const stepK = Math.floor(distAlong / stride);
            return {
                resting: true,
                stride,
                distAlong,
                stepK,
                stepFrac: 0,
                trailTime: time,
                walker,
                feet: [{
                    type: 'Feature',
                    properties: {
                        icon: 'walk-step-stance',
                        bearing: cleanBearing,
                        color: ink,
                        footOpacity: 0.96,
                        resting: true,
                    },
                    geometry: {type: 'Point', coordinates: [lng, lat]},
                }],
            };
        }

        if (worldTime == null || worldTime >= pts.at(-1).time) {
            const endPt = pts.at(-1);
            const b = pts.length > 1 ? bearingDegrees(pts.at(-2), endPt) : 18;
            return stanceResult(endPt.longitude, endPt.latitude, b, endPt.time, reports.at(-1), 0);
        }
        if (worldTime <= pts[0].time) {
            const startPt = pts[0];
            const b = pts.length > 1 ? bearingDegrees(startPt, pts[1]) : 18;
            return stanceResult(startPt.longitude, startPt.latitude, b, startPt.time, reports[0], 0);
        }

        let lo = 0, hi = pts.length - 2;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (pts[mid].time <= worldTime) lo = mid;
            else hi = mid - 1;
        }
        const a = pts[lo], b = pts[lo + 1];
        const legDt = b.time - a.time;
        if (legDt > gapMs) {
            const uGap = legDt > 0 ? (worldTime - a.time) / legDt : 0;
            const pick = uGap > 0.96 ? b : a;
            const rawPick = uGap > 0.96 ? reports[lo + 1] : reports[lo];
            const heading = lo + 2 < pts.length && uGap > 0.96
                ? bearingDegrees(b, pts[lo + 2])
                : (lo > 0 ? bearingDegrees(pts[lo - 1], a) : bearingDegrees(a, b));
            return stanceResult(pick.longitude, pick.latitude, heading, pick.time, rawPick, 0);
        }

        // Isolate the active continuous segment around `lo`
        let segStart = lo;
        while (segStart > 0 && (pts[segStart].time - pts[segStart - 1].time) <= gapMs) segStart--;
        let segEnd = lo + 1;
        while (segEnd < pts.length - 1 && (pts[segEnd + 1].time - pts[segEnd].time) <= gapMs) segEnd++;

        const rawSeg = reports.slice(segStart, segEnd + 1);
        const segPts = pts.slice(segStart, segEnd + 1);
        const table = getSegmentArcTable(rawSeg, segPts, stride, curved, wavy);
        const {nodes, samples, legStartSampleIdx, legSubSteps, nodeCumDist, totalDist} = table;
        const nearestSighting = (legDt > 0 && (worldTime - a.time) / legDt >= 0.5) ? reports[lo + 1] : reports[lo];

        if (nodes.length <= 1 || totalDist < stride * 0.55) {
            const n = nodes.at(-1);
            const heading = segPts.length > 1 ? bearingDegrees(segPts[0], segPts.at(-1)) : 18;
            return stanceResult(n.longitude, n.latitude, heading, worldTime, nearestSighting, 0);
        }

        // Check whether worldTime sits inside a collapsed dwell/jitter node [startTime, endTime]
        for (let k = 0; k < nodes.length; k++) {
            const n = nodes[k];
            if (n.endTime > n.startTime && worldTime >= n.startTime && worldTime <= n.endTime) {
                const nextNode = nodes[Math.min(nodes.length - 1, k + 1)];
                const prevNode = nodes[Math.max(0, k - 1)];
                const heading = k < nodes.length - 1
                    ? bearingDegrees(n, nextNode)
                    : bearingDegrees(prevNode, n);
                return stanceResult(n.longitude, n.latitude, heading, worldTime, nearestSighting, nodeCumDist[k]);
            }
        }

        // Locate active simplified leg k where nodes[k].endTime <= worldTime <= nodes[k + 1].startTime
        let k = 0;
        while (k < nodes.length - 2 && (nodes[k + 1].startTime ?? nodes[k + 1].time) < worldTime) k++;
        const nFrom = nodes[k], nTo = nodes[k + 1];
        const t0 = nFrom.endTime ?? nFrom.time;
        const t1 = nTo.startTime ?? nTo.time;
        const uLeg = t1 > t0 ? clamp((worldTime - t0) / (t1 - t0), 0, 1) : 1;
        const legChord = distanceMeters(nFrom, nTo);
        const legSec = Math.max(0.001, (t1 - t0) / 1000);

        const subS = legSubSteps[k];
        const fSample = uLeg * subS;
        const jSample = Math.min(subS - 1, Math.floor(fSample));
        const jFrac = fSample - jSample;
        const baseIdx = legStartSampleIdx[k] + jSample;
        const distAlong = lerp(samples[baseIdx].cumDist, samples[baseIdx + 1].cumDist, jFrac);

        const walkerSample = (curved || wavy)
            ? catmullLegSample(nodes, k, uLeg, wavy)
            : {
                longitude: nFrom.longitude + wrappedDelta(nFrom.longitude, nTo.longitude) * uLeg,
                latitude: lerp(nFrom.latitude, nTo.latitude, uLeg),
                bearing: legChord > 0.5 ? bearingDegrees(nFrom, nTo) : 18,
            };

        if ((legChord < 12 && legSec >= 45) || (legChord < Math.max(28, stride) && legChord / legSec < 0.25)) {
            return stanceResult(walkerSample.longitude, walkerSample.latitude, walkerSample.bearing, worldTime, nearestSighting, distAlong);
        }

        const stepK = Math.floor(distAlong / stride);
        const stepFrac = clamp((distAlong / stride) - stepK, 0, 1);
        const sLead = stepK * stride;
        const sTrail = Math.max(0, (stepK - 1) * stride);

        const leadPt = evalArcTableAtDist(table, sLead);
        // C0-continuous walker gliding smoothly across [sTrail .. sLead] (centered on midpoint(feet) at mid-stride,
        // 0 on stepK === 0, and 0.00m jump across every stepK -> stepK + 1 boundary).
        const walkerMidPt = evalArcTableAtDist(table, clamp(distAlong - stride, 0, totalDist));

        // Seamless C0-continuous wet-ink bloom & lift-off across stride handoffs (stepK -> stepK + 1):
        // At stepFrac = 1, leadOpacity settles to 0.96, which matches trailOpacity(0) = 0.96 on the next stride.
        let leadOpacity;
        if (stepK === 0) {
            leadOpacity = 0.96;
        } else if (stepFrac < 0.28) {
            const bloom = 0.5 - 0.5 * Math.cos(Math.PI * (stepFrac / 0.28));
            leadOpacity = 0.38 + 0.61 * bloom;
        } else {
            leadOpacity = 0.99 - 0.03 * ((stepFrac - 0.28) / 0.72);
        }
        const trailOpacity = 0.38 + 0.58 * (0.5 + 0.5 * Math.cos(Math.PI * stepFrac));

        const leadIsLeft = (stepK % 2) === 0;
        const leadIcon = leadIsLeft ? 'walk-step-left' : 'walk-step-right';
        const trailIcon = leadIsLeft ? 'walk-step-right' : 'walk-step-left';
        const {progress: prog, color: ink} = walkerColor(worldTime);
        const cleanWalkerBearing = r1(((walkerMidPt.bearing % 360) + 360) % 360);

        const walker = {
            longitude: walkerMidPt.longitude,
            latitude: walkerMidPt.latitude,
            bearing: cleanWalkerBearing,
            time: worldTime,
            sighting: nearestSighting,
            resting: false,
            progress: prog,
            color: ink,
        };

        const leadFeature = {
            type: 'Feature',
            properties: {
                icon: leadIcon,
                bearing: r1(((leadPt.bearing % 360) + 360) % 360),
                color: ink,
                footOpacity: r3(leadOpacity),
                stepK,
                role: 'lead',
            },
            geometry: {type: 'Point', coordinates: [leadPt.longitude, leadPt.latitude]},
        };

        if (stepK === 0) {
            return {
                resting: false,
                stride,
                distAlong,
                stepK,
                stepFrac,
                trailTime: leadPt.time,
                walker,
                feet: [leadFeature],
            };
        }

        const trailPt = evalArcTableAtDist(table, sTrail);
        return {
            resting: false,
            stride,
            distAlong,
            stepK,
            stepFrac,
            trailTime: trailPt.time,
            walker,
            feet: [
                {
                    type: 'Feature',
                    properties: {
                        icon: trailIcon,
                        bearing: r1(((trailPt.bearing % 360) + 360) % 360),
                        color: ink,
                        footOpacity: r3(trailOpacity),
                        stepK: stepK - 1,
                        role: 'trail',
                    },
                    geometry: {type: 'Point', coordinates: [trailPt.longitude, trailPt.latitude]},
                },
                leadFeature,
            ],
        };
    }

    const api = {
        palettes, color, progress, visualProgress, median, segments, smooth,
        distanceMeters, bearingDegrees, filterSpeedOutliers, routeFeatures, strideForZoom,
        footprintFeatures, buildPlaybackSchedule, scheduleCursorForIndex,
        playbackAtCursor, walkerAtTime, activeStridePair, shortSpan,
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.WalkTrajectory = api;
})(typeof window !== 'undefined' ? window : globalThis);
