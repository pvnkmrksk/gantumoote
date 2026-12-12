// SPDX-License-Identifier: AGPL-3.0-or-later
(() => {
    "use strict";
    const COOKIE = "gantu_appearance";
    const modes = ["watercolor", "street"];
    const customWatercolor = typeof window.GANTU_WATERCOLOR_TILES === "string" && window.GANTU_WATERCOLOR_TILES;
    const watercolor = {
        version: 8,
        sources: {watercolor: {
            type: "raster",
            tiles: [customWatercolor || (location.origin + "/map/watercolor/{z}/{x}/{y}.jpg")],
            tileSize: 256,
            maxzoom: 16,
            attribution: customWatercolor
                ? 'Map tiles by <a href="https://carto.com/attributions">CARTO</a>. ' +
                  'Data by <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> ' +
                  '(<a href="https://opendatacommons.org/licenses/odbl/">ODbL</a>).'
                : 'Map tiles by <a href="https://stamen.com/">Stamen Design</a> ' +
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
        // streetLight trims the pale yellow tail [0..67] of magma_r so even the oldest points pop clearly on white Positron tiles.
        if (palettes.magma_r && palettes.magma) {
            palettes.streetLight = Array.from({length: 256}, (_, i) =>
                palettes.magma_r[Math.min(255, Math.round(68 + (i / 255) * 187))]
            );
            palettes.streetDark = Array.from({length: 256}, (_, i) =>
                palettes.magma[Math.min(255, Math.round(42 + (i / 255) * 213))]
            );
        }
        // Prisoner-of-Azkaban Marauder's Map ink ramp (high-contrast over warm & purple Stamen Watercolor blocks):
        // rich warm sepia-chestnut -> aged damson-oxblood -> Venetian mahogany -> wet iron-gall lampblack.
        const azkabanStops = [[110, 52, 34], [104, 34, 24], [66, 20, 13], [22, 11, 7]];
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
            ? [[1, 0, 0], [.65, .09, phase], [.57, .07, phase + .7], [.43, .08, phase + 1.9], [.26, .09, phase + 3.2]]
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
        // Refined Victorian leather boot / dress-shoe print (drawn as Left foot; Right mirrors X):
        // graceful tapered almond toe (-Y), natural asymmetric medial (+X) / lateral (-X) ball contour,
        // slender arched waist cut (~7.6px crisp separation), and neat D-shaped stacked heel (+Y).
        ctx.beginPath();
        ctx.moveTo(1.0, -27.5);
        ctx.bezierCurveTo(-3.5, -27.2, -8.2, -18.8, -8.1, -10.3);
        ctx.bezierCurveTo(-8.0, -4.6, -5.8, -1.4, -4.7, 1.1);
        ctx.quadraticCurveTo(-0.3, -0.1, 4.1, 0.5);
        ctx.bezierCurveTo(3.8, -3.4, 8.3, -6.9, 8.3, -13.1);
        ctx.bezierCurveTo(8.3, -19.8, 4.8, -27.3, 1.0, -27.5);
        ctx.closePath();
        ctx.fill();

        // Neat D-shaped stacked leather heel (~75% of ball width) across a ~7.6px arch gap.
        ctx.beginPath();
        ctx.moveTo(-6.2, 8.5);
        ctx.quadraticCurveTo(-0.1, 9.1, 5.9, 8.2);
        ctx.bezierCurveTo(6.3, 12.4, 6.3, 17.3, 5.3, 20.4);
        ctx.bezierCurveTo(3.9, 24.0, -4.3, 24.1, -5.7, 20.4);
        ctx.bezierCurveTo(-6.6, 17.3, -6.5, 12.6, -6.2, 8.5);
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
                ctx.translate(c - 10.2, c);
                ctx.rotate(-6 * radians);
                drawShoeprint(ctx);
                ctx.restore();
            }),
            "walk-step-right": buildSDF((ctx, c) => {
                ctx.save();
                ctx.translate(c + 10.2, c);
                ctx.rotate(6 * radians);
                ctx.scale(-1, 1);
                drawShoeprint(ctx);
                ctx.restore();
            }),
            "walk-step-stance": buildSDF((ctx, c) => {
                ctx.save();
                ctx.translate(c - 11.2, c + 0.5);
                ctx.rotate(-8 * radians);
                ctx.scale(0.92, 0.92);
                drawShoeprint(ctx);
                ctx.restore();
                ctx.save();
                ctx.translate(c + 11.2, c + 0.5);
                ctx.rotate(8 * radians);
                ctx.scale(-0.92, 0.92);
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
            ink.moveTo(-8.5, -8.5);
            ink.lineTo(8.5, 8.5);
            ink.moveTo(8.5, -8.5);
            ink.lineTo(-8.5, 8.5);
            ink.strokeStyle = "#f8f1e0";
            ink.lineWidth = 7.4;
            ink.stroke();
            ink.strokeStyle = "#42140d";
            ink.lineWidth = 3.8;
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
                'line-width': painted ? .85 : 1.2,
                'line-opacity': painted ? .36 : .72,
                ...(painted ? {'line-dasharray': [2, 3]} : {}),
            }
        });

        const routeLayout = {'line-join': 'round', 'line-cap': 'round'};
        map.addLayer({
            id: 'walk-route-wash', type: 'line', source: 'walk-route',
            layout: {...routeLayout, visibility: painted ? 'visible' : 'none'},
            paint: {
                'line-color': ['get', 'color'],
                'line-width': 4.4,
                'line-opacity': painted ? 0.06 : 0,
                'line-blur': 2.2,
            }
        });

        // Subtle vellum thread under Watercolor footsteps vs crisp high-contrast academic casing on Street.
        map.addLayer({
            id: 'walk-route-casing', type: 'line', source: 'walk-route', layout: routeLayout,
            paint: {
                'line-color': painted ? '#f8f1e0' : (darkStreet ? '#141920' : '#ffffff'),
                'line-width': painted ? 3.6 : 6.2,
                'line-opacity': painted ? 0.35 : 0.88,
            }
        });

        map.addLayer({
            id: 'walk-route-line', type: 'line', source: 'walk-route', layout: routeLayout,
            paint: {
                'line-color': ['get', 'color'],
                'line-width': painted ? 1.5 : ['coalesce', ['get', 'weight'], 3.4],
                'line-opacity': painted ? 0.42 : ['coalesce', ['get', 'baseOpacity'], 0.90],
                ...(painted ? {'line-dasharray': [0.6, 2.4]} : {}),
            }
        });

        map.addLayer({
            id: 'walk-route-arrows', type: 'symbol', source: 'walk-route',
            layout: {
                'symbol-placement': 'line',
                'symbol-spacing': painted ? 120 : 90,
                'icon-image': 'walk-direction-nib',
                'icon-size': [
                    'interpolate', ['linear'], ['zoom'],
                    9, painted ? 0.34 : 0.42,
                    14, painted ? 0.42 : 0.52,
                    18, painted ? 0.50 : 0.62
                ],
                'icon-rotation-alignment': 'map',
                'icon-keep-upright': false,
                'icon-allow-overlap': false,
                'icon-padding': 6,
            },
            paint: {
                'icon-color': ['get', 'color'],
                'icon-opacity': painted ? 0.58 : 0.85,
                'icon-halo-color': painted ? '#f8f1e0' : (darkStreet ? '#1b232c' : '#ffffff'),
                'icon-halo-width': painted ? 1.05 : 1.25,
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
                    9, 0.36,
                    13, 0.46,
                    16, 0.56,
                    18, 0.66
                ],
            },
            paint: {
                'icon-color': ['get', 'color'],
                'icon-opacity': ['coalesce', ['get', 'baseOpacity'], .92],
                'icon-halo-color': painted ? '#f8f1e0' : (darkStreet ? '#1b232c' : '#ffffff'),
                'icon-halo-width': painted ? 1.1 : 1.2,
                'icon-halo-blur': painted ? 0.25 : 0.22,
            }
        });

        map.addLayer({
            id: 'walk-latest-halo', type: 'circle', source: 'walk-latest',
            paint: {
                'circle-radius': painted ? 14 : 13,
                'circle-color': ['get', 'color'],
                'circle-opacity': painted ? .16 : .18,
                'circle-blur': painted ? .78 : .35,
            }
        });

        map.addLayer({
            id: 'walk-point-wash', type: 'circle', source: 'walk-points',
            layout: {visibility: painted ? 'visible' : 'none'},
            paint: {'circle-radius': 6.0, 'circle-color': ['get', 'color'], 'circle-opacity': painted ? .12 : 0, 'circle-blur': .78}
        });

        map.addLayer({
            id: 'walk-dots', type: 'circle', source: 'walk-points',
            paint: {
                'circle-radius': painted ? 2.8 : 4.2,
                'circle-color': ['get', 'color'],
                'circle-stroke-color': painted ? '#f8f1e0' : (darkStreet ? '#141920' : '#ffffff'),
                'circle-stroke-width': painted ? 0.9 : 1.25,
            }
        });

        map.addLayer({
            id: 'walk-waypoint', type: 'symbol', source: 'walk-points',
            filter: ['==', ['get', 'id'], ''],
            layout: {
                'icon-image': 'walk-ink-cross',
                'icon-size': 0.82,
                'icon-allow-overlap': true,
                visibility: painted ? 'visible' : 'none',
            }
        });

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
                    9, 0.40,
                    14, 0.54,
                    18, 0.68
                ],
            },
            paint: {
                'icon-color': ['get', 'color'],
                'icon-opacity': ['coalesce', ['get', 'footOpacity'], 0.98],
                'icon-halo-color': painted ? '#f8f1e0' : (darkStreet ? '#1b232c' : '#ffffff'),
                'icon-halo-width': painted ? 1.1 : 1.25,
                'icon-halo-blur': painted ? 0.25 : 0.22,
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
