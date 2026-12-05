// SPDX-License-Identifier: AGPL-3.0-or-later
(() => {
    "use strict";
    const COOKIE = "gantu_appearance";
    const modes = ["watercolor", "street"];
    const watercolor = {
        version: 8,
        sources: {watercolor: {
            type: "raster",
            tiles: [location.origin + "/map/watercolor/{z}/{x}/{y}.jpg"],
            tileSize: 256,
            maxzoom: 16,
            attribution: 'Map tiles by <a href="https://stamen.com/">Stamen Design</a> ' +
                '(<a href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</a>), ' +
                'archived by <a href="https://watercolormaps.collection.cooperhewitt.org/">Cooper Hewitt</a>. ' +
                'Data by <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> ' +
                '(<a href="https://creativecommons.org/licenses/by-sa/2.0/">CC BY-SA</a>).',
        }},
        layers: [
            {id: "watercolor-paper", type: "background", paint: {"background-color": "#f1eddf"}},
            {id: "watercolor", type: "raster", source: "watercolor"},
        ],
    };
    const streetStyles = new Map();

    function street(theme = "light") {
        const key = theme === "dark" ? "dark" : "light";
        if (!streetStyles.has(key)) {
            const url = "https://tiles.openfreemap.org/styles/" + (key === "dark" ? "dark" : "positron");
            streetStyles.set(key, fetch(url).then(async response => {
                if (!response.ok) throw Error("Street style unavailable");
                const style = await response.json();
                if (style.version !== 8 || !Array.isArray(style.layers)) throw Error("Invalid street style");
                for (const prop of ["center", "zoom", "bearing", "pitch", "roll", "elevation"]) delete style[prop];
                return style;
            }).catch(error => {
                streetStyles.delete(key);
                throw error;
            }));
        }
        return streetStyles.get(key);
    }

    function remember(mode) {
        document.cookie = COOKIE + "=" + mode + "; Path=/; Max-Age=31536000; SameSite=Lax" +
            (location.protocol === "https:" ? "; Secure" : "");
    }

    function addPalettes(palettes) {
        // Academic scientific colormaps derived directly from perceptually-uniform D3 Magma:
        // streetLight trims the pale yellow tail [0..69] of magma_r so even the oldest points pop clearly on white Positron tiles.
        if (palettes.magma_r && palettes.magma) {
            palettes.streetLight = Array.from({length: 256}, (_, i) =>
                palettes.magma_r[Math.min(255, Math.round(70 + (i / 255) * 185))]
            );
            palettes.streetDark = Array.from({length: 256}, (_, i) =>
                palettes.magma[Math.min(255, Math.round(42 + (i / 255) * 213))]
            );
        }
        // High-contrast Prisoner of Azkaban Marauder's Map ink:
        // every stop stays dark & legible against warm ochre/peach Stamen Watercolor paper,
        // shifting hue from weathered Prussian ledger-indigo (old) -> damson-mulberry -> Venetian oxblood -> jet iron-gall (new).
        const azkabanStops = [[58, 79, 118], [108, 42, 74], [116, 26, 20], [22, 12, 8]];
        palettes.watercolor = Array.from({length: 256}, (_, i) => {
            const n = i / 255 * (azkabanStops.length - 1);
            const segment = Math.min(azkabanStops.length - 2, Math.floor(n));
            const channels = azkabanStops[segment].map((v, k) =>
                Math.round(v + (azkabanStops[segment + 1][k] - v) * (n - segment)));
            return "#" + channels.map(v => v.toString(16).padStart(2, "0")).join("");
        });
    }

    const radians = Math.PI / 180;
    const metersPerDegree = 111320;
    const longitudeScale = latitude => metersPerDegree * Math.max(.001, Math.cos(latitude * radians));
    const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

    function circle(sighting, fraction = 1, phase = 0) {
        const {latitude, longitude} = sighting;
        const radius = Math.max(1, sighting.accuracy_m) * fraction;
        const ring = Array.from({length: 64}, (_, i) => {
            const angle = i / 64 * Math.PI * 2;
            const shape = phase ? 1 + .20 * Math.sin(angle * 3 + phase) +
                .10 * Math.cos(angle * 5 - phase) + .07 * Math.sin(angle * 9 + phase) : 1;
            const east = radius * (Math.cos(angle) * shape + (phase ? .12 * Math.cos(phase) : 0));
            const north = radius * (Math.sin(angle) * shape + (phase ? .12 * Math.sin(phase) : 0));
            return [longitude + east / longitudeScale(latitude), latitude + north / metersPerDegree];
        });
        ring.push(ring[0]);
        return {type: 'Feature', properties: {}, geometry: {type: 'Polygon', coordinates: [ring]}};
    }

    function accuracy(sighting, color, painted) {
        if (!sighting) return [];
        const phase = 2 + Math.sin(sighting.latitude * 843 + sighting.longitude * 127);
        const rings = painted
            ? [[1, 0, 0], [.65, .15, phase], [.57, .12, phase + .7], [.43, .14, phase + 1.9], [.26, .15, phase + 3.2]]
            : [[1, .10, 0]];
        return rings.map(([fraction, opacity, ripple]) => {
            const fill = circle(sighting, fraction, ripple);
            fill.properties = {color, opacity, edge: fraction === 1};
            return fill;
        });
    }

    function wrappedDelta(from, to) {
        return ((to - from + 540) % 360) - 180;
    }

    function trailMarks(reports, gap) {
        const marks = new Map();
        for (let i = 0; i < reports.length; i++) {
            const here = reports[i];
            const distinct = there => there && Math.abs(there.time - here.time) <= gap * 60000 &&
                (there.latitude !== here.latitude || there.longitude !== here.longitude);
            const next = reports[i + 1], previous = reports[i - 1];
            const pair = distinct(next) ? [here, next] : distinct(previous) ? [previous, here] : null;
            const heading = pair ? Math.atan2(
                wrappedDelta(pair[0].longitude, pair[1].longitude) * Math.cos(here.latitude * radians),
                pair[1].latitude - pair[0].latitude) / radians : 0;
            marks.set(here.id, {heading, step: i % 2 ? 'walk-step-left' : 'walk-step-right'});
        }
        return marks;
    }

    function wavyRoutes(features) {
        return features.map(feature => {
            const [start, end] = feature.geometry.coordinates;
            const [lon, lat] = start;
            const dx = wrappedDelta(lon, end[0]), dy = end[1] - lat;
            const scale = longitudeScale(lat + dy / 2);
            const east = dx * scale, north = dy * metersPerDegree;
            const length = Math.hypot(east, north);
            if (!length || Math.abs(end[0] - lon) > 180) return feature;
            const amplitude = Math.min(28, length * .15);
            const direction = Math.sin(lon * 94 + lat * 52) < 0 ? -1 : 1;
            const coordinates = [start];
            for (let i = 1; i < 14; i++) {
                const t = i / 14;
                const wave = direction * amplitude * Math.sin(Math.PI * t) *
                    (.76 * Math.sin(2.6 * Math.PI * t) + .24 * Math.sin(4.3 * Math.PI * t));
                coordinates.push([lon + t * dx - north / length * wave / scale,
                    lat + t * dy + east / length * wave / metersPerDegree]);
            }
            coordinates.push(end);
            return {...feature, geometry: {...feature.geometry, coordinates}};
        });
    }

    function markerNear(map, point, radius) {
        const layers = ['walk-dots', 'walk-footprints'].filter(id =>
            map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none'
        );
        if (!layers.length) return null;
        const {x, y} = point;
        const matches = map.queryRenderedFeatures([[x - radius, y - radius], [x + radius, y + radius]], {layers});
        let nearest = null, bestScore = radius + 4;
        for (const feature of matches) {
            if (!feature.properties?.id) continue;
            const coordinates = feature.geometry.coordinates.slice();
            coordinates[0] = map.getCenter().lng + wrappedDelta(map.getCenter().lng, coordinates[0]);
            const pixel = map.project(coordinates);
            const away = Math.hypot(pixel.x - x, pixel.y - y);
            // Slightly prefer exact raw sighting hits over interpolated footsteps at equal distance.
            const score = away + (feature.layer?.id === 'walk-footprints' ? 2.5 : 0);
            if (away <= radius && score <= bestScore) {
                nearest = feature;
                bestScore = score;
            }
        }
        return nearest;
    }

    function tapRadius(event) {
        return event.originalEvent?.pointerType === 'touch' ||
            window.matchMedia('(pointer: coarse)').matches ? 22 : 14;
    }

    // 2D Euclidean Signed Distance Field generator for crisp, dynamically colored Marauder shoeprints at any zoom/angle.
    let cachedFootSDF = null;
    function edt1d(grid, offset, stride, length, f, v, z) {
        v[0] = 0;
        z[0] = -1e20;
        z[1] = 1e20;
        for (let q = 0; q < length; q++) f[q] = grid[offset + q * stride];
        let k = 0;
        for (let q = 1; q < length; q++) {
            let s;
            do {
                const r = v[k];
                s = (f[q] - f[r] + q * q - r * r) / (2 * q - 2 * r);
            } while (s <= z[k] && --k > -1);
            k++;
            v[k] = q;
            z[k] = s;
            z[k + 1] = 1e20;
        }
        k = 0;
        for (let q = 0; q < length; q++) {
            while (z[k + 1] < q) k++;
            const r = v[k];
            const dx = q - r;
            grid[offset + q * stride] = f[r] + dx * dx;
        }
    }

    function edt2d(data, width, height) {
        const len = Math.max(width, height);
        const f = new Float64Array(len);
        const v = new Int32Array(len);
        const z = new Float64Array(len + 1);
        for (let y = 0; y < height; y++) edt1d(data, y * width, 1, width, f, v, z);
        for (let x = 0; x < width; x++) edt1d(data, x, width, height, f, v, z);
    }

    function drawShoeprint(ctx) {
        // Bolder Azkaban leather boot print: wider asymmetric ball, pointed-round toe (-Y),
        // clear 7.5px arch waist gap, and chunky D-shaped stacked heel (+Y) so prints read effortlessly at every zoom.
        ctx.beginPath();
        ctx.moveTo(0.6, -27.2);
        ctx.bezierCurveTo(-6.6, -27.0, -12.0, -18.8, -11.6, -9.8);
        ctx.bezierCurveTo(-11.2, -3.2, -8.4, 0.8, -7.0, 2.6);
        ctx.quadraticCurveTo(-0.2, 1.1, 6.8, 0.9);
        ctx.bezierCurveTo(6.3, -2.6, 11.4, -6.5, 11.4, -12.2);
        ctx.bezierCurveTo(11.4, -19.6, 6.4, -27.2, 0.6, -27.2);
        ctx.closePath();
        ctx.fill();

        // Stacked leather heel with curved breast across a bold arch gap.
        ctx.beginPath();
        ctx.moveTo(-7.2, 9.2);
        ctx.quadraticCurveTo(-0.1, 10.8, 6.8, 8.9);
        ctx.bezierCurveTo(7.3, 13.6, 7.4, 18.6, 6.3, 21.8);
        ctx.bezierCurveTo(4.8, 25.4, -5.1, 25.5, -6.8, 21.8);
        ctx.bezierCurveTo(-7.6, 18.8, -7.5, 13.8, -7.2, 9.2);
        ctx.closePath();
        ctx.fill();
    }

    function drawDirectionNib(ctx, c) {
        // Calligraphy ink chevron pointing +X (along MapLibre symbol-placement: 'line' forward direction).
        ctx.save();
        ctx.translate(c, c);
        ctx.beginPath();
        ctx.moveTo(-11, -13);
        ctx.quadraticCurveTo(2, -4, 15, 0);
        ctx.quadraticCurveTo(2, 4, -11, 13);
        ctx.quadraticCurveTo(-4, 2.5, -4, 0);
        ctx.quadraticCurveTo(-4, -2.5, -11, -13);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
    }

    function buildSDF(drawFn) {
        const size = 96, radius = 12, cutoff = 0.25;
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext("2d");
        ctx.clearRect(0, 0, size, size);
        ctx.fillStyle = "#fff";
        drawFn(ctx, size / 2);
        const raw = ctx.getImageData(0, 0, size, size).data;
        const n = size * size;
        const outer = new Float64Array(n);
        const inner = new Float64Array(n);
        for (let i = 0; i < n; i++) {
            const a = raw[i * 4 + 3] / 255;
            if (a === 1) { outer[i] = 0; inner[i] = 1e20; }
            else if (a === 0) { outer[i] = 1e20; inner[i] = 0; }
            else {
                const d = 0.5 - a;
                outer[i] = d > 0 ? d * d : 0;
                inner[i] = d < 0 ? d * d : 0;
            }
        }
        edt2d(outer, size, size);
        edt2d(inner, size, size);
        const out = new Uint8Array(n * 4);
        for (let i = 0; i < n; i++) {
            const d = Math.sqrt(outer[i]) - Math.sqrt(inner[i]);
            const alpha = clamp(Math.round(255 - 255 * (d / radius + cutoff)), 0, 255);
            out[i * 4] = 255;
            out[i * 4 + 1] = 255;
            out[i * 4 + 2] = 255;
            out[i * 4 + 3] = alpha;
        }
        return {width: size, height: size, data: out};
    }

    function ensureFootSDF() {
        if (cachedFootSDF) return cachedFootSDF;
        cachedFootSDF = {
            "walk-step-left": buildSDF((ctx, c) => {
                ctx.save();
                ctx.translate(c - 11.4, c);
                ctx.rotate(-7 * radians);
                drawShoeprint(ctx);
                ctx.restore();
            }),
            "walk-step-right": buildSDF((ctx, c) => {
                ctx.save();
                ctx.translate(c + 11.4, c);
                ctx.rotate(7 * radians);
                ctx.scale(-1, 1);
                drawShoeprint(ctx);
                ctx.restore();
            }),
            "walk-step-stance": buildSDF((ctx, c) => {
                ctx.save();
                ctx.translate(c - 12.4, c + 1);
                ctx.rotate(-9 * radians);
                ctx.scale(0.90, 0.90);
                drawShoeprint(ctx);
                ctx.restore();
                ctx.save();
                ctx.translate(c + 12.4, c + 1);
                ctx.rotate(9 * radians);
                ctx.scale(-0.90, 0.90);
                drawShoeprint(ctx);
                ctx.restore();
            }),
            "walk-direction-nib": buildSDF(drawDirectionNib),
        };
        return cachedFootSDF;
    }

    function trailStamp(side) {
        if (side === 0) {
            const canvas = document.createElement("canvas");
            canvas.width = 42;
            canvas.height = 50;
            const ink = canvas.getContext("2d");
            ink.translate(21, 25);
            ink.lineCap = "round";
            ink.lineJoin = "round";
            ink.rotate(-.13);
            ink.beginPath();
            ink.moveTo(-9, -9);
            ink.lineTo(9, 9);
            ink.moveTo(9, -9);
            ink.lineTo(-9, 9);
            ink.strokeStyle = "#fbf5e9";
            ink.lineWidth = 8.5;
            ink.stroke();
            ink.strokeStyle = "#3c2848";
            ink.lineWidth = 4.5;
            ink.stroke();
            return ink.getImageData(0, 0, canvas.width, canvas.height);
        }
        const sprites = ensureFootSDF();
        return sprites[side < 0 ? "walk-step-left" : "walk-step-right"];
    }

    function installFootprintSprites(map) {
        const sprites = ensureFootSDF();
        for (const [name, img] of Object.entries(sprites)) {
            if (!map.hasImage(name)) {
                map.addImage(name, {width: img.width, height: img.height, data: new Uint8Array(img.data)}, {
                    sdf: true, pixelRatio: 2,
                });
            }
        }
        if (!map.hasImage("walk-ink-cross")) {
            map.addImage("walk-ink-cross", trailStamp(0), {pixelRatio: 2});
        }
    }

    function installTrailLayers(map, painted, options = {}) {
        if (map.getSource('walk-points')) return;
        installFootprintSprites(map);
        const darkStreet = !painted && options.theme === 'dark';

        for (const id of ['walk-points', 'walk-steps', 'walk-route', 'walk-accuracy', 'walk-latest', 'walk-walker']) {
            map.addSource(id, {type: 'geojson', data: {type: 'FeatureCollection', features: []}});
        }

        map.addLayer({
            id: 'walk-accuracy-fill', type: 'fill', source: 'walk-accuracy',
            paint: {'fill-color': ['get', 'color'], 'fill-opacity': ['get', 'opacity']}
        });
        map.addLayer({
            id: 'walk-accuracy-line', type: 'line', source: 'walk-accuracy',
            filter: ['==', ['get', 'edge'], true],
            paint: {
                'line-color': ['get', 'color'],
                'line-width': painted ? .95 : 1.2,
                'line-opacity': painted ? .42 : .72,
                ...(painted ? {'line-dasharray': [2, 3]} : {}),
            }
        });

        const routeLayout = {'line-join': 'round', 'line-cap': 'round'};
        if (painted) {
            map.addLayer({
                id: 'walk-route-wash', type: 'line', source: 'walk-route', layout: routeLayout,
                paint: {
                    'line-color': ['get', 'color'],
                    'line-width': 9.0,
                    'line-opacity': 0.18,
                    'line-blur': 2.8,
                }
            });
        }

        // Crisp high-contrast parchment/white casing under route lines so trails never vanish into busy streets.
        map.addLayer({
            id: 'walk-route-casing', type: 'line', source: 'walk-route', layout: routeLayout,
            paint: {
                'line-color': painted ? '#fbf5e6' : (darkStreet ? '#141920' : '#ffffff'),
                'line-width': painted ? 5.6 : 6.2,
                'line-opacity': painted ? 0.72 : 0.88,
            }
        });

        map.addLayer({
            id: 'walk-route-line', type: 'line', source: 'walk-route', layout: routeLayout,
            paint: {
                'line-color': ['get', 'color'],
                'line-width': painted ? 2.8 : ['coalesce', ['get', 'weight'], 3.4],
                'line-opacity': ['coalesce', ['get', 'baseOpacity'], 0.90],
                ...(painted ? {'line-dasharray': [1.3, 1.8]} : {}),
            }
        });

        map.addLayer({
            id: 'walk-route-arrows', type: 'symbol', source: 'walk-route',
            layout: {
                'symbol-placement': 'line',
                'symbol-spacing': 90,
                'icon-image': 'walk-direction-nib',
                'icon-size': [
                    'interpolate', ['linear'], ['zoom'],
                    9, 0.42,
                    14, 0.52,
                    18, 0.62
                ],
                'icon-rotation-alignment': 'map',
                'icon-keep-upright': false,
                'icon-allow-overlap': false,
                'icon-padding': 6,
            },
            paint: {
                'icon-color': ['get', 'color'],
                'icon-opacity': painted ? 0.78 : 0.85,
                'icon-halo-color': painted ? '#fbf5e6' : (darkStreet ? '#1b232c' : '#ffffff'),
                'icon-halo-width': 1.25,
            }
        });

        map.addLayer({
            id: 'walk-footprints', type: 'symbol', source: 'walk-steps',
            layout: {
                'icon-image': ['get', 'icon'],
                'icon-rotate': ['get', 'bearing'],
                'icon-rotation-alignment': 'map',
                'icon-pitch-alignment': 'map',
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
                'symbol-z-order': 'source',
                'icon-size': [
                    'interpolate', ['linear'], ['zoom'],
                    9, painted ? 0.52 : 0.46,
                    13, painted ? 0.68 : 0.60,
                    16, painted ? 0.84 : 0.74,
                    18, painted ? 0.98 : 0.86
                ],
            },
            paint: {
                'icon-color': ['get', 'color'],
                'icon-opacity': ['coalesce', ['get', 'baseOpacity'], .92],
                'icon-halo-color': painted ? '#fbf6ea' : (darkStreet ? '#1b232c' : '#ffffff'),
                'icon-halo-width': painted ? 1.85 : 1.35,
                'icon-halo-blur': 0.22,
            }
        });

        map.addLayer({
            id: 'walk-latest-halo', type: 'circle', source: 'walk-latest',
            paint: {
                'circle-radius': painted ? 18 : 13,
                'circle-color': ['get', 'color'],
                'circle-opacity': painted ? .24 : .18,
                'circle-blur': painted ? .72 : .35,
            }
        });

        if (painted) {
            map.addLayer({
                id: 'walk-point-wash', type: 'circle', source: 'walk-points',
                paint: {'circle-radius': 7.5, 'circle-color': ['get', 'color'], 'circle-opacity': .20, 'circle-blur': .78}
            });
        }

        map.addLayer({
            id: 'walk-dots', type: 'circle', source: 'walk-points',
            paint: {
                'circle-radius': 3.2,
                'circle-color': ['get', 'color'],
                'circle-stroke-color': painted ? '#fbf4e7' : '#ffffff',
                'circle-stroke-width': 1,
            }
        });

        if (painted) {
            map.addLayer({
                id: 'walk-waypoint', type: 'symbol', source: 'walk-points',
                layout: {'icon-image': 'walk-ink-cross', 'icon-size': 0.92, 'icon-allow-overlap': true}
            });
        }

        // Active walker's live Left & Right Marauder stepping boots on top of the trail.
        map.addLayer({
            id: 'walk-walker-feet', type: 'symbol', source: 'walk-walker',
            layout: {
                'icon-image': ['get', 'icon'],
                'icon-rotate': ['get', 'bearing'],
                'icon-rotation-alignment': 'map',
                'icon-pitch-alignment': 'map',
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
                'icon-size': [
                    'interpolate', ['linear'], ['zoom'],
                    9, painted ? 0.68 : 0.62,
                    14, painted ? 0.88 : 0.78,
                    18, painted ? 1.08 : 0.96
                ],
            },
            paint: {
                'icon-color': ['get', 'color'],
                'icon-opacity': ['coalesce', ['get', 'footOpacity'], 0.99],
                'icon-halo-color': painted ? '#fbf6ea' : (darkStreet ? '#1b232c' : '#ffffff'),
                'icon-halo-width': painted ? 2.1 : 1.6,
                'icon-halo-blur': 0.22,
            }
        });

        // Academic precision beacon for Street mode playback/latest position.
        map.addLayer({
            id: 'walk-academic-head', type: 'circle', source: 'walk-latest',
            layout: {visibility: painted ? 'none' : 'visible'},
            paint: {
                'circle-radius': 5.8,
                'circle-color': ['get', 'color'],
                'circle-stroke-color': darkStreet ? '#141920' : '#ffffff',
                'circle-stroke-width': 2.2,
            }
        });
    }

    window.GantuMapView = {
        modes, watercolor, street, remember, addPalettes, accuracy, trailStamp, trailMarks,
        wavyRoutes, markerNear, tapRadius, installFootprintSprites, installTrailLayers,
        saved: () => document.cookie.match(/(?:^|;\s*)gantu_appearance=(watercolor|street)(?:;|$)/)?.[1] || "watercolor",
    };
})();
