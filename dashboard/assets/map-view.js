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

    function accuracy(sighting, color, circle, painted) {
        if (!sighting) return [];
        const rings = painted ? [[1, .10, 0], [.78, .15, 1.45], [.52, .11, 2.28], [.34, .12, 3.2]] : [[1, .10, 0]];
        return rings.map(([fraction, opacity, ripple]) => {
            const fill = circle(sighting, fraction, ripple);
            fill.properties = {color, opacity, edge: fraction === 1};
            return fill;
        });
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
            ink.rotate(-.30);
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

    window.GantuMapView = {
        modes, watercolor, street, remember, addPalettes, accuracy, trailStamp,
        saved: () => document.cookie.match(/(?:^|;\s*)gantu_appearance=(watercolor|street)(?:;|$)/)?.[1] || "watercolor",
    };
})();
