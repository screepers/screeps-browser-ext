// ==UserScript==
// @name        Screeps wall overlay
// @namespace   https://screeps.com/
// @version     0.2.1
// @author      Etienne Samson
// @description Mark fully walled room edges on the world map. The alpha map must have been opened first; this script only reads the terrain cache it leaves behind.
// @run-at      document-ready
// @grant       none
// @require     https://screepers.github.io/screeps-browser-ext/screeps-browser-core.js?v=1797510031584
// @require     https://screepers.github.io/screeps-browser-ext/screeps-alpha-map.js?v=1797510031584
// @match       https://screeps.com/a/*
// @match       https://screeps.com/ptr/*
// @match       https://screeps.com/season/*
// @include     /^http://[^/]*?\.localhost:[^/]*?/\(.*?\)/.*?$/
// @icon        https://www.google.com/s2/favicons?sz=64&domain=screeps.com
// @updateURL   https://screepers.github.io/screeps-browser-ext/wall-overlay.user.js?v=1797510031584
// @downloadURL https://screepers.github.io/screeps-browser-ext/wall-overlay.user.js?v=1797510031584
// ==/UserScript==



(() => {
    const ROOM = 50;
    const SEALED_LAYER = "sealed-edges";
    /** Bright yellow. Stays light on the dark map when red and green are hard to tell apart. */
    const SEALED_EDGE_COLOR = 0xffd000;
    const SEALED_EDGE_CSS = "#ffd000";
    /** Classic world map room size in CSS pixels, keyed by `WorldMap.zoom`. */
    const CLASSIC_ROOM_PIXELS = { 1: 20, 2: 50, 3: 150 };
    /** Same object store the alpha map writes (`indexed-db.service.ts`). Read-only here. */
    const STORE = "rooms.terrain";

    /**
     * Encoded terrain (`0` plain, `1` wall, `2` swamp, `3` wall+swamp).
     * Missing means the alpha map has not stored that room.
     * @type {Map<string, Map<string, string>>}
     */
    const terrainByShard = new Map();
    /** `${shard}/${room}` already queried in IndexedDB this page. */
    const idbChecked = new Set();
    /** @type {Map<string, string>} */
    const databaseNames = new Map();
    /** @type {Map<string, Promise<IDBDatabase | null>>} */
    const openDatabases = new Map();
    /**
     * Sealed edges, keyed by shard/room. An edge is sealed when every tile on it is wall.
     * @type {Map<string, SealedEdges>}
     */
    const sealedByRoom = new Map();
    /** @type {WeakSet<AlphaMap.RoomsService>} */
    const hookedServices = new WeakSet();

    let idbErrorLogged = false;

    let running = false;
    let dirty = false;
    /** @type {number} */
    let raf = 0;
    /** Covers `SealedEdgesLayer.render`, so terrain saves there do not schedule another pass. */
    let sealedRenderDepth = 0;
    /** @type {number} */
    let sealedRenderRaf = 0;
    let cameraKey = "";

    const canvas = document.createElement("canvas");
    canvas.className = "wall-overlay";

    function wallsEnabled() {
        return ScreepsAdapter.getSetting("wallsEnabled", true);
    }

    /**
     * @param {boolean} enabled
     */
    function setWallsEnabled(enabled) {
        ScreepsAdapter.setSetting("wallsEnabled", enabled);
        const worldMap = ScreepsAdapter.getWorldMap();
        if (worldMap) {
            worldMap.displayOptions.walls = enabled;
        }
        ScreepsAdapter.AlphaMap.toggleLayer(SEALED_LAYER, enabled);
        if (ScreepsAdapter.currentView !== "top.game-world-map") {
            return;
        }
        if (enabled) {
            startOverlay();
        } else {
            stopOverlay();
        }
    }

    /**
     * Same hash the alpha map uses for a private-server database name.
     * @param {string} str
     */
    function hashCode(str) {
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            hash = ((hash << 5) - hash) + str.charCodeAt(i);
            hash |= 0;
        }
        return hash.toString();
    }

    /**
     * Wall bit of an encoded terrain cell. Swamp (`2`) is passable.
     * @param {string} terrain
     * @param {number} index
     */
    function isWall(terrain, index) {
        const code = terrain.charCodeAt(index) - 48;
        return (code & 1) === 1;
    }

    /**
     * @param {string} room
     */
    function isRoomName(room) {
        return /^[WE]\d+[NS]\d+$/.test(room);
    }

    /**
     * @param {string} shard
     * @param {string} room
     */
    function terrainKey(shard, room) {
        return `${shard}/${room}`;
    }

    /**
     * @param {string} shard
     * @param {string} room
     * @param {string} terrain
     */
    function saveTerrainForRoom(shard, room, terrain) {
        let shardCache = terrainByShard.get(shard);
        if (!shardCache) {
            shardCache = new Map();
            terrainByShard.set(shard, shardCache);
        }
        if (shardCache.get(room) === terrain) {
            return;
        }
        sealedByRoom.delete(terrainKey(shard, room));
        shardCache.set(room, terrain);
        dirty = true;
        // The in-progress render draws the cache before it returns. Every other caller
        // shares one animation frame, so a batch of rooms does not redraw per room.
        if (sealedRenderDepth === 0) {
            scheduleSealedRender();
        }
    }

    /**
     * @param {string} shard
     */
    async function databaseName(shard) {
        const cached = databaseNames.get(shard);
        if (cached) {
            return cached;
        }

        const options = ScreepsAdapter.Api.options ?? {};
        let suffix = "";
        if (options.official !== false) {
            try {
                const version = await ScreepsAdapter.Api.get("version");
                suffix = version.databaseVersion || "";
            } catch {
                suffix = "";
            }
        } else {
            suffix = "_" + hashCode(options.apiUrl || "");
        }

        const expected = `screeps_${shard}${suffix}`;
        let name = expected;
        const idb = (typeof unsafeWindow !== "undefined" ? unsafeWindow : window).indexedDB;
        if (typeof idb.databases === "function") {
            const existing = (await idb.databases())
                .map((db) => db.name)
                .filter((dbName) => typeof dbName === "string" && dbName.startsWith(`screeps_${shard}`));
            if (!existing.includes(expected) && !suffix && existing.length === 1) {
                name = /** @type {string} */ (existing[0]);
            }
        }

        databaseNames.set(shard, name);
        return name;
    }

    /**
     * Open the client's database for reading.
     * @param {string} name
     * @returns {Promise<IDBDatabase | null>}
     */
    function openDatabase(name) {
        const pending = openDatabases.get(name);
        if (pending) {
            return pending;
        }

        const opened = (async () => {
            const idb = (typeof unsafeWindow !== "undefined" ? unsafeWindow : window).indexedDB;
            if (typeof idb.databases === "function") {
                const existing = await idb.databases();
                if (!existing.some((db) => db.name === name)) {
                    return null;
                }
            }

            const again = openDatabases.get(name);
            if (again) {
                return again;
            }

            /** @type {Promise<IDBDatabase>} */
            const requestPromise = new Promise((resolve, reject) => {
                const request = idb.open(name);
                request.onupgradeneeded = () => {
                    request.transaction?.abort();
                };
                request.onsuccess = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains(STORE)) {
                        db.close();
                        reject(new Error(`IndexedDB ${name} has no ${STORE} store`));
                        return;
                    }
                    resolve(db);
                };
                request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
            });
            const tracked = requestPromise.catch((err) => {
                openDatabases.delete(name);
                if (!idbErrorLogged) {
                    idbErrorLogged = true;
                    console.warn("wall overlay: IndexedDB unavailable", err);
                }
                return null;
            });
            openDatabases.set(name, tracked);
            return tracked;
        })();

        return opened;
    }

    /**
     * @param {string} shard
     * @param {string[]} rooms
     */
    async function readStoredTerrains(shard, rooms) {
        const pending = rooms.filter((room) => (
            terrainByShard.get(shard)?.get(room) === undefined && !idbChecked.has(terrainKey(shard, room))
        ));
        if (!pending.length) {
            return;
        }

        const db = await openDatabase(await databaseName(shard));
        if (!db) {
            return;
        }
        for (const room of pending) {
            idbChecked.add(terrainKey(shard, room));
        }

        /** @type {RoomTerrainDoc[]} */
        let docs;
        try {
            docs = await new Promise((resolve, reject) => {
                const index = db.transaction(STORE, "readonly").objectStore(STORE).index("room");
                /** @type {RoomTerrainDoc[]} */
                const found = [];
                let left = pending.length;
                for (const room of pending) {
                    const request = index.get(room);
                    request.onsuccess = () => {
                        if (request.result) {
                            found.push(request.result);
                        }
                        if (--left === 0) {
                            resolve(found);
                        }
                    };
                    request.onerror = () => reject(request.error);
                }
            });
        } catch (err) {
            if (!idbErrorLogged) {
                idbErrorLogged = true;
                console.warn("wall overlay: IndexedDB read failed", err);
            }
            return;
        }

        for (const doc of docs) {
            if (doc.room && typeof doc.terrain === "string") {
                saveTerrainForRoom(shard, doc.room, doc.terrain);
            }
        }
    }

    /**
     * Terrain the alpha map has already pulled into `RoomsService`. No request of our own.
     * @param {string} shard
     * @param {string[]} rooms
     */
    function absorbServiceTerrains(shard, rooms) {
        const service = ScreepsAdapter.AlphaMap.getMapContainer()?._roomsSrv;
        if (!service) {
            return;
        }
        for (const room of rooms) {
            if (terrainByShard.get(shard)?.get(room) !== undefined) {
                continue;
            }
            const terrain = service.terrains[room];
            if (typeof terrain === "string") {
                saveTerrainForRoom(shard, room, terrain);
            } else if (typeof terrain?.then === "function") {
                terrain.then((/** @type {string} */ value) => {
                    if (typeof value === "string") {
                        saveTerrainForRoom(shard, room, value);
                    }
                });
            }
        }
    }

    function hookRoomsService() {
        const service = ScreepsAdapter.AlphaMap.getMapContainer()?._roomsSrv;
        if (!service || hookedServices.has(service)) {
            return;
        }
        hookedServices.add(service);
        const original = service.setRoomTerrain.bind(service);
        service.setRoomTerrain = (room, terrain) => {
            original(room, terrain);
            const shard = ScreepsAdapter.AlphaMap.getShard();
            if (shard && typeof terrain === "string") {
                saveTerrainForRoom(shard, room, terrain);
            }
        };
    }

    /**
     * @param {AlphaMap.MapBound} bound
     */
    function roomsInBound(bound) {
        /** @type {string[]} */
        const rooms = [];
        const x1 = Math.floor(bound.x + bound.width);
        const y1 = Math.floor(bound.y + bound.height);
        for (let x = Math.floor(bound.x); x <= x1; x++) {
            for (let y = Math.floor(bound.y); y <= y1; y++) {
                rooms.push(ScreepsAdapter.MapUtils.getRoomNameFromXY(x, y));
            }
        }
        return rooms;
    }

    function classicVisibleRooms() {
        const worldMap = ScreepsAdapter.getWorldMap();
        if (!worldMap) {
            return [];
        }
        /** @type {Set<string>} */
        const rooms = new Set();
        for (const sector of worldMap.sectors) {
            if (!sector.pos) {
                continue;
            }
            if (sector.name && isRoomName(sector.name)) {
                rooms.add(sector.name);
            }
            if (sector.rooms) {
                for (const room of sector.rooms.split(",")) {
                    if (isRoomName(room)) {
                        rooms.add(room);
                    }
                }
            }
        }
        return [...rooms];
    }

    function visibleRooms() {
        if (ScreepsAdapter.currentView === "top.game-world-map") {
            return classicVisibleRooms();
        }
        if (ScreepsAdapter.currentView === "top.map2shard") {
            const bound = ScreepsAdapter.AlphaMap.getMapContainer()?.bound;
            if (!bound || typeof bound.x !== "number") {
                return [];
            }
            return roomsInBound(bound);
        }
        return [];
    }

    function currentShard() {
        if (ScreepsAdapter.currentView === "top.game-world-map") {
            return ScreepsAdapter.getWorldMap()?.shard ?? null;
        }
        if (ScreepsAdapter.currentView === "top.map2shard") {
            return ScreepsAdapter.AlphaMap.getShard() ?? null;
        }
        return null;
    }

    /**
     * True when any tile on the edge is not a wall, so creeps can cross.
     * @param {string} terrain
     * @param {keyof SealedEdges} edge
     */
    function edgeOpen(terrain, edge) {
        for (let i = 0; i < ROOM; i++) {
            let index = i;
            if (edge === "bottom") {
                index = (ROOM - 1) * ROOM + i;
            } else if (edge === "left") {
                index = i * ROOM;
            } else if (edge === "right") {
                index = i * ROOM + (ROOM - 1);
            }
            if (!isWall(terrain, index)) {
                return true;
            }
        }
        return false;
    }

    /**
     * @param {string} shard
     * @param {string} room
     * @param {string} terrain
     * @returns {SealedEdges}
     */
    function sealedEdges(shard, room, terrain) {
        const key = terrainKey(shard, room);
        const cached = sealedByRoom.get(key);
        if (cached) {
            return cached;
        }
        const edges = {
            top: !edgeOpen(terrain, "top"),
            right: !edgeOpen(terrain, "right"),
            bottom: !edgeOpen(terrain, "bottom"),
            left: !edgeOpen(terrain, "left"),
        };
        sealedByRoom.set(key, edges);
        return edges;
    }

    /**
     * @param {number} worldX
     * @param {number} worldY
     * @returns {Point | null}
     */
    function worldToScreen(worldX, worldY) {
        const worldMap = ScreepsAdapter.getWorldMap();
        const container = document.querySelector(".map-container");
        const roomPx = worldMap ? CLASSIC_ROOM_PIXELS[worldMap.zoom] : undefined;
        const pos = ScreepsAdapter.$location.search().pos;
        if (!roomPx || !container || !pos) {
            return null;
        }
        const [centerX, centerY] = pos.split(",").map(Number);
        if (!Number.isFinite(centerX) || !Number.isFinite(centerY)) {
            return null;
        }
        const viewportLeft = centerX * roomPx - container.clientWidth / 2;
        const viewportTop = centerY * roomPx - container.clientHeight / 2;
        return {
            x: worldX * roomPx - viewportLeft,
            y: worldY * roomPx - viewportTop,
        };
    }

    /**
     * @returns {HTMLElement | null}
     */
    function overlayParent() {
        if (ScreepsAdapter.currentView !== "top.game-world-map") {
            return null;
        }
        return document.querySelector(".map-container");
    }

    function ensureCanvas() {
        const parent = overlayParent();
        if (!parent) {
            return false;
        }
        if (canvas.parentElement !== parent) {
            parent.appendChild(canvas);
        }
        return true;
    }

    /**
     * @returns {CanvasRenderingContext2D | null}
     */
    function prepareContext() {
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        if (width < 2 || height < 2) {
            return null;
        }
        const dpr = window.devicePixelRatio || 1;
        const bitmapW = Math.round(width * dpr);
        const bitmapH = Math.round(height * dpr);
        if (canvas.width !== bitmapW || canvas.height !== bitmapH) {
            canvas.width = bitmapW;
            canvas.height = bitmapH;
        }
        const ctx = canvas.getContext("2d");
        if (!ctx) {
            return null;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);
        return ctx;
    }

    /**
     * Red line along each fully walled edge, same rule as map-tool's Show Walls.
     * @param {CanvasRenderingContext2D} ctx
     * @param {Point} nw
     * @param {Point} se
     * @param {SealedEdges} sealed
     */
    function strokeSealed(ctx, nw, se, sealed) {
        if (!sealed.top && !sealed.right && !sealed.bottom && !sealed.left) {
            return;
        }
        const x0 = nw.x;
        const y0 = nw.y;
        const x1 = se.x;
        const y1 = se.y;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx[sealed.top ? "lineTo" : "moveTo"](x1, y0);
        ctx[sealed.right ? "lineTo" : "moveTo"](x1, y1);
        ctx[sealed.bottom ? "lineTo" : "moveTo"](x0, y1);
        ctx[sealed.left ? "lineTo" : "moveTo"](x0, y0);
        ctx.stroke();
    }

    function draw() {
        if (!ensureCanvas()) {
            return;
        }
        const ctx = prepareContext();
        if (!ctx || !wallsEnabled()) {
            return;
        }
        const shard = currentShard();
        if (!shard) {
            return;
        }

        const sampleA = worldToScreen(0, 0);
        const sampleB = worldToScreen(1, 0);
        const roomPx = sampleA && sampleB ? Math.abs(sampleB.x - sampleA.x) : 0;
        ctx.strokeStyle = SEALED_EDGE_CSS;
        ctx.lineWidth = Math.max(1, Math.min(3, roomPx * 0.03));
        ctx.lineJoin = "miter";

        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        for (const room of visibleRooms()) {
            const terrain = terrainByShard.get(shard)?.get(room);
            if (typeof terrain !== "string" || terrain.length < ROOM * ROOM) {
                continue;
            }
            const sealed = sealedEdges(shard, room, terrain);
            if (!sealed.top && !sealed.right && !sealed.bottom && !sealed.left) {
                continue;
            }
            const [rx, ry] = ScreepsAdapter.MapUtils.roomNameToXY(room);
            const nw = worldToScreen(rx, ry);
            const se = worldToScreen(rx + 1, ry + 1);
            if (!nw || !se) {
                continue;
            }
            const left = Math.min(nw.x, se.x);
            const right = Math.max(nw.x, se.x);
            const top = Math.min(nw.y, se.y);
            const bottom = Math.max(nw.y, se.y);
            if (right < 0 || bottom < 0 || left > width || top > height) {
                continue;
            }
            strokeSealed(ctx, nw, se, sealed);
        }
    }

    function readCameraKey() {
        const container = overlayParent();
        const size = container ? `${container.clientWidth}x${container.clientHeight}` : "";
        const worldMap = ScreepsAdapter.getWorldMap();
        if (!worldMap) {
            return "";
        }
        return [worldMap.shard, worldMap.zoom, ScreepsAdapter.$location.search().pos ?? "", size].join("|");
    }

    function scheduleSealedRender() {
        if (sealedRenderRaf || ScreepsAdapter.currentView !== "top.map2shard") {
            return;
        }
        sealedRenderRaf = requestAnimationFrame(() => {
            sealedRenderRaf = 0;
            if (ScreepsAdapter.currentView !== "top.map2shard") {
                return;
            }
            renderSealedEdges();
        });
    }

    function renderSealedEdges() {
        const layer = ScreepsAdapter.AlphaMap.getMap()?.getLayer(SEALED_LAYER);
        if (!layer?.render) {
            return;
        }
        void layer.render(undefined);
        if (layer.renderable) {
            ScreepsAdapter.AlphaMap.markDirty();
        }
    }

    function installSealedEdgesLayer() {
        const { AlphaMap } = ScreepsAdapter;
        hookRoomsService();
        const pixi = AlphaMap.getPixi();
        if (!pixi?.Graphics) {
            console.warn("wall overlay: AlphaMap.MapGraphics unavailable");
            return;
        }
        const Graphics = pixi.Graphics;
        const Layer = AlphaMap.getLayerClass();

        class SealedEdgesLayer extends Layer {
            static renderObservables = [
                () => AlphaMap.getMapContainer()?.bound$,
            ];

            constructor() {
                super(SEALED_LAYER);
                this.graphics = new Graphics();
                this.container.addChild(this.graphics);
                /** Set for the whole render so terrain saves update the cache without a nested redraw. */
                this.rendering = false;
            }

            destroy() {
                this.graphics.clear();
                super.destroy();
            }

            /**
             * World-space strokes. The map's own scale keeps the line a constant screen width.
             * @param {AlphaMap.MapBound | null} [bound]
             */
            render(bound) {
                if (this.rendering) {
                    return;
                }
                this.rendering = true;
                sealedRenderDepth++;
                try {
                    const graphics = this.graphics;
                    graphics.clear();
                    const viewBound = bound && typeof bound.x === "number"
                        ? bound
                        : AlphaMap.getMapContainer()?.bound;
                    const shard = AlphaMap.getShard();
                    const scale = Math.abs(AlphaMap.getMapContainer()?._map.scale.x ?? 0);
                    if (!shard || !viewBound || typeof viewBound.x !== "number" || !scale) {
                        return;
                    }

                    const rooms = roomsInBound(viewBound);
                    absorbServiceTerrains(shard, rooms);
                    void readStoredTerrains(shard, rooms);

                    const roomPx = AlphaMap.TILE_SIZE * scale;
                    graphics.lineStyle(Math.max(1, Math.min(3, roomPx * 0.03)) / scale, SEALED_EDGE_COLOR, 1);
                    const tile = AlphaMap.TILE_SIZE;
                    for (const room of rooms) {
                        const terrain = terrainByShard.get(shard)?.get(room);
                        if (typeof terrain !== "string" || terrain.length < ROOM * ROOM) {
                            continue;
                        }
                        const sealed = sealedEdges(shard, room, terrain);
                        if (!sealed.top && !sealed.right && !sealed.bottom && !sealed.left) {
                            continue;
                        }
                        const [rx, ry] = ScreepsAdapter.MapUtils.roomNameToXY(room);
                        const x0 = rx * tile;
                        const y0 = ry * tile;
                        const x1 = (rx + 1) * tile;
                        const y1 = (ry + 1) * tile;
                        graphics.moveTo(x0, y0);
                        graphics[sealed.top ? "lineTo" : "moveTo"](x1, y0);
                        graphics[sealed.right ? "lineTo" : "moveTo"](x1, y1);
                        graphics[sealed.bottom ? "lineTo" : "moveTo"](x0, y1);
                        graphics[sealed.left ? "lineTo" : "moveTo"](x0, y0);
                    }
                    // The map culls this child while it is still empty. Strokes do not clear that flag.
                    graphics.visible = true;
                } finally {
                    sealedRenderDepth--;
                    this.rendering = false;
                }
            }
        }

        AlphaMap.registerCustomLayer(() => new SealedEdgesLayer(), wallsEnabled());
    }

    function scheduleHydrate() {
        const shard = currentShard();
        const rooms = visibleRooms();
        if (!shard || !rooms.length) {
            return;
        }
        void readStoredTerrains(shard, rooms);
    }

    function frame() {
        if (!running || ScreepsAdapter.currentView !== "top.game-world-map") {
            raf = 0;
            return;
        }
        const nextCamera = readCameraKey();
        if (nextCamera !== cameraKey) {
            cameraKey = nextCamera;
            dirty = true;
            scheduleHydrate();
        }
        if (dirty) {
            dirty = false;
            draw();
        }
        raf = requestAnimationFrame(frame);
    }

    function startOverlay() {
        if (!wallsEnabled() || ScreepsAdapter.currentView !== "top.game-world-map" || running) {
            return;
        }
        running = true;
        dirty = true;
        cameraKey = "";
        raf = requestAnimationFrame(frame);
    }

    function stopOverlay() {
        running = false;
        dirty = false;
        if (raf) {
            cancelAnimationFrame(raf);
            raf = 0;
        }
        canvas.remove();
    }

    function bindClassicToggle() {
        const worldMap = ScreepsAdapter.getWorldMap();
        if (!worldMap) {
            return;
        }
        worldMap.displayOptions.walls = wallsEnabled();
        worldMap.toggleWalls = function () {
            setWallsEnabled(!worldMap.displayOptions.walls);
        };
    }

    ScreepsAdapter.ready(() => {
        DomHelper.addStyle(`
            canvas.wall-overlay {
                position: absolute;
                left: 0;
                top: 0;
                width: 100%;
                height: 100%;
                z-index: 2;
                pointer-events: none;
            }
        `);

        ScreepsAdapter.registerMapButton({
            id: "walls",
            tooltip: "Toggle impassable room edges",
            content: "<i class='fa fa-stop'></i>",
            ngClick: "WorldMap.toggleWalls()",
            ngClass: "'md-primary': WorldMap.displayOptions.walls",
            zoomLevels: [1, 2, 3],
        });

        ScreepsAdapter.AlphaMap.registerPreferenceCheckbox({
            id: "walls",
            label: "Show impassable room edges",
            getValue: wallsEnabled,
            onChange: setWallsEnabled,
        });

        ScreepsAdapter.AlphaMap.ready(() => {
            installSealedEdgesLayer();
        });

        ScreepsAdapter.onViewChange((view) => {
            if (view === "top.game-world-map") {
                ScreepsAdapter.$timeout(() => {
                    bindClassicToggle();
                    startOverlay();
                });
                return;
            }
            if (view.startsWith("top.")) {
                stopOverlay();
            }
        });
    });
})();
