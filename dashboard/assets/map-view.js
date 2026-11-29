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
        const rings = painted ? [[1, .12], [.79, .11], [.52, .09]] : [[1, .10]];
        return rings.map(([fraction, opacity]) => {
            const fill = circle(sighting, fraction);
            fill.properties = {color, opacity, edge: fraction === 1};
            return fill;
        });
    }

    function footprint() {
        const canvas = document.createElement("canvas");
        canvas.width = 32;
        canvas.height = 40;
        const ink = canvas.getContext("2d");
        ink.translate(16, 20);
        ink.rotate(-.28);
        // A soft impression around a toe and heel, centered on the received position.
        ink.fillStyle = "#80577545";
        ink.beginPath();
        ink.ellipse(0, -2, 9, 15, 0, 0, Math.PI * 2);
        ink.fill();
        ink.fillStyle = "#674a69";
        ink.beginPath();
        ink.ellipse(0, -5, 5.3, 7, .12, 0, Math.PI * 2);
        ink.ellipse(0, 6, 3.5, 4.5, -.15, 0, Math.PI * 2);
        ink.fill();
        return ink.getImageData(0, 0, canvas.width, canvas.height);
    }

    window.GantuMapView = {
        modes, watercolor, street, remember, addPalettes, accuracy, footprint,
        saved: () => document.cookie.match(/(?:^|;\s*)gantu_appearance=(watercolor|street)(?:;|$)/)?.[1] || "watercolor",
    };
})();
