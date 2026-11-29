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

    function street(theme) {
        if (!streetStyles.has(theme)) {
            const url = "https://tiles.openfreemap.org/styles/" + (theme === "dark" ? "dark" : "positron");
            streetStyles.set(theme, fetch(url).then(async response => {
                if (!response.ok) throw Error("Street style unavailable");
                const style = await response.json();
                if (style.version !== 8 || !Array.isArray(style.layers)) throw Error("Invalid street style");
                for (const key of ["center", "zoom", "bearing", "pitch", "roll", "elevation"]) delete style[key];
                return style;
            }).catch(error => {
                streetStyles.delete(theme);
                throw error;
            }));
        }
        return streetStyles.get(theme);
    }

    function remember(mode) {
        document.cookie = COOKIE + "=" + mode + "; Path=/; Max-Age=31536000; SameSite=Lax" +
            (location.protocol === "https:" ? "; Secure" : "");
    }

    function addPalettes(palettes) {
        for (const [name, stops] of Object.entries({
            watercolor: [[216,184,146], [185,110,110], [124,78,120], [55,63,96]],
            streetLight: [[109,139,160], [61,110,138], [21,63,94]],
            streetDark: [[111,140,168], [104,173,207], [213,237,249]],
        })) {
            palettes[name] = Array.from({length: 256}, (_, i) => {
                const n = i / 255 * (stops.length - 1);
                const segment = Math.min(stops.length - 2, Math.floor(n));
                const channels = stops[segment].map((v, k) =>
                    Math.round(v + (stops[segment + 1][k] - v) * (n - segment)));
                return "#" + channels.map(v => v.toString(16).padStart(2, "0")).join("");
            });
        }
    }

    const radians = Math.PI / 180;
    const metersPerDegree = 111320;
    const longitudeScale = latitude => metersPerDegree * Math.max(.001, Math.cos(latitude * radians));

    function circle(sighting, fraction = 1, phase = 0) {
        const {latitude, longitude} = sighting;
        const radius = Math.max(1, sighting.accuracy_m) * fraction;
        const ring = Array.from({length: 64}, (_, i) => {
            const angle = i / 64 * Math.PI * 2;
            const shape = phase ? 1 + .20*Math.sin(angle*3+phase) +
                .10*Math.cos(angle*5-phase) + .07*Math.sin(angle*9+phase) : 1;
            const east = radius * (Math.cos(angle)*shape + (phase ? .12*Math.cos(phase) : 0));
            const north = radius * (Math.sin(angle)*shape + (phase ? .12*Math.sin(phase) : 0));
            return [longitude + east/longitudeScale(latitude), latitude + north/metersPerDegree];
        });
        ring.push(ring[0]);
        return {type:'Feature', properties:{}, geometry:{type:'Polygon', coordinates:[ring]}};
    }

    function accuracy(sighting, color, painted) {
        if (!sighting) return [];
        const phase = 2 + Math.sin(sighting.latitude * 843 + sighting.longitude * 127);
        const rings = painted
            ? [[1,0,0], [.65,.15,phase], [.57,.12,phase+.7], [.43,.14,phase+1.9], [.26,.15,phase+3.2]]
            : [[1,.10,0]];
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
            const distinct = there => there && Math.abs(there.time-here.time) <= gap*60000 &&
                (there.latitude !== here.latitude || there.longitude !== here.longitude);
            const next = reports[i+1], previous = reports[i-1];
            const pair = distinct(next) ? [here,next] : distinct(previous) ? [previous,here] : null;
            const heading = pair ? Math.atan2(
                wrappedDelta(pair[0].longitude,pair[1].longitude) * Math.cos(here.latitude*radians),
                pair[1].latitude-pair[0].latitude) / radians : 0;
            marks.set(here.id, {heading, step:i%2?'walk-step-left':'walk-step-right'});
        }
        return marks;
    }

    function wavyRoutes(features) {
        return features.map(feature => {
            const [start, end] = feature.geometry.coordinates;
            const [lon, lat] = start;
            const dx = wrappedDelta(lon, end[0]), dy = end[1] - lat;
            const scale = longitudeScale(lat + dy/2);
            const east = dx*scale, north = dy*metersPerDegree;
            const length = Math.hypot(east,north);
            if (!length || Math.abs(end[0]-lon) > 180) return feature;
            const amplitude = Math.min(28, length * .15);
            const direction = Math.sin(lon * 94 + lat * 52) < 0 ? -1 : 1;
            const coordinates = [start];
            for (let i=1; i<14; i++) {
                const t = i/14;
                const wave = direction * amplitude * Math.sin(Math.PI*t) *
                    (.76*Math.sin(2.6*Math.PI*t) + .24*Math.sin(4.3*Math.PI*t));
                coordinates.push([lon + t*dx - north/length*wave/scale,
                    lat + t*dy + east/length*wave/metersPerDegree]);
            }
            coordinates.push(end);
            return {...feature, geometry:{...feature.geometry, coordinates}};
        });
    }

    function markerNear(map, point, radius) {
        if (!map.getLayer('walk-dots') || map.getLayoutProperty('walk-dots','visibility') === 'none') return null;
        const {x,y} = point;
        const matches = map.queryRenderedFeatures([[x-radius,y-radius],[x+radius,y+radius]], {layers:['walk-dots']});
        let nearest = null, distance = radius;
        for (const feature of matches) {
            const coordinates = feature.geometry.coordinates.slice();
            coordinates[0] = map.getCenter().lng + wrappedDelta(map.getCenter().lng, coordinates[0]);
            const pixel = map.project(coordinates);
            const away = Math.hypot(pixel.x-x,pixel.y-y);
            if (away <= distance) {
                nearest = feature;
                distance = away;
            }
        }
        return nearest;
    }

    function tapRadius(event) {
        return event.originalEvent?.pointerType === 'touch' ||
            window.matchMedia('(pointer: coarse)').matches ? 22 : 12;
    }

    function trailStamp(side) {
        const canvas = document.createElement("canvas");
        canvas.width = 42;
        canvas.height = 50;
        const ink = canvas.getContext("2d");
        ink.translate(21, 25);
        if (side === 0) {
            ink.lineCap = "round";
            ink.lineJoin = "round";
            ink.rotate(-.13);
            ink.beginPath();
            ink.moveTo(-10, -10);
            ink.lineTo(10, 10);
            ink.moveTo(10, -10);
            ink.lineTo(-10, 10);
            ink.strokeStyle = "#fff2d9";
            ink.lineWidth = 9;
            ink.stroke();
            ink.strokeStyle = "#5e3556";
            ink.lineWidth = 5;
            ink.stroke();
        } else {
            ink.scale(side, 1);
            ink.rotate(-.10);
            ink.fillStyle = "#784b6950";
            ink.beginPath();
            ink.ellipse(0, -1, 12, 18, 0, 0, Math.PI * 2);
            ink.fill();
            ink.fillStyle = "#614258";
            ink.beginPath();
            ink.moveTo(-6, 2);
            ink.bezierCurveTo(-13, -6, -7, -17, -1, -17);
            ink.bezierCurveTo(7, -20, 12, -8, 7, -2);
            ink.quadraticCurveTo(2, 2, -6, 2);
            ink.fill();
            ink.beginPath();
            ink.ellipse(1, 9, 5, 5.8, -.2, 0, Math.PI * 2);
            ink.fill();
        }
        return ink.getImageData(0, 0, canvas.width, canvas.height);
    }

    function installTrailLayers(map, painted) {
        if (map.getSource('walk-points')) return;
        for (const id of ['walk-points', 'walk-route', 'walk-accuracy', 'walk-latest']) {
            map.addSource(id, {type:'geojson', data:{type:'FeatureCollection',features:[]}});
        }
        map.addLayer({id:'walk-accuracy-fill', type:'fill', source:'walk-accuracy',
            paint:{'fill-color':['get','color'], 'fill-opacity':['get','opacity']}});
        map.addLayer({id:'walk-accuracy-line', type:'line', source:'walk-accuracy',
            filter:['==',['get','edge'],true],
            paint:{'line-color':['get','color'], 'line-width':painted ? .8 : 1.2, 'line-opacity':painted ? .35 : .72, ...(painted ? {'line-dasharray':[2,3]} : {})}});
        const routeLayout = {'line-join':'round', 'line-cap':'round'};
        if (painted) {
            map.addLayer({id:'walk-route-wash', type:'line', source:'walk-route', layout:routeLayout,
                paint:{'line-color':'#8f6174', 'line-width':8, 'line-opacity':.10, 'line-blur':3.1}});
        }
        map.addLayer({id:'walk-route-line', type:'line', source:'walk-route', layout:routeLayout,
            paint:{'line-color':painted ? '#69485f' : ['get','color'], 'line-width':painted ? 3.2 : 2.6,
                 'line-opacity':.89, ...(painted ? {'line-dasharray':[.06, 2.25]} : {})}});
        map.addLayer({id:'walk-latest-halo', type:'circle', source:'walk-latest',
            paint:{'circle-radius':painted ? 17 : 11, 'circle-color':['get','color'],
                'circle-opacity':painted ? .25 : .18, 'circle-blur':painted ? .72 : .30}});
        if (painted) {
            map.addLayer({id:'walk-point-wash', type:'circle', source:'walk-points',
                paint:{'circle-radius':9, 'circle-color':['get','color'], 'circle-opacity':.27, 'circle-blur':.78}});
        }
        map.addLayer({id:'walk-dots',type:'circle',source:'walk-points',
            paint:{'circle-radius':4, 'circle-color':['get','color'], 'circle-stroke-color':'#fff', 'circle-stroke-width':1}});
        if (painted) {
            map.addImage('walk-step-left', trailStamp(-1), {pixelRatio:2});
            map.addImage('walk-step-right', trailStamp(1), {pixelRatio:2});
            map.addImage('walk-ink-cross', trailStamp(0), {pixelRatio:2});
            map.addLayer({id:'walk-footprints', type:'symbol', source:'walk-points',
                layout:{'icon-image':['get','step'], 'icon-size':1.34, 'icon-padding':3, 'icon-rotate':['get','heading'], 'icon-rotation-alignment':'map'}});
            map.addLayer({id:'walk-waypoint', type:'symbol', source:'walk-points',
                layout:{'icon-image':'walk-ink-cross', 'icon-allow-overlap':true}});
        }
    }

    window.GantuMapView = {
        modes, watercolor, street, remember, addPalettes, accuracy, trailStamp, trailMarks, wavyRoutes, markerNear, tapRadius, installTrailLayers,
        saved: () => document.cookie.match(/(?:^|;\s*)gantu_appearance=(watercolor|street)(?:;|$)/)?.[1] || "watercolor",
    };
})();
