(() => {
    "use strict";

    const VERSION = "0.2.0";

    /**
     * @param {string} a
     * @param {string} b
     */
    function compareVersion(a, b) {
        const partsA = a.split(".");
        const partsB = b.split(".");
        while (partsA.length < partsB.length) partsA.push("0");
        while (partsB.length < partsA.length) partsB.push("0");
        return partsA.reduce((cmp, current, idx) => {
            if (cmp !== 0) return cmp;
            if (current !== partsB[idx])
                return Math.sign(Number(current) - Number(partsB[idx]));
            return 0;
        }, 0);
    }

    const pageWindow = (typeof unsafeWindow !== "undefined") ? unsafeWindow : window;
    const host = pageWindow.ScreepsAdapter ?? window.ScreepsAdapter;
    if (!host) {
        throw new Error("screeps-alpha-map.js requires screeps-browser-core.js to be loaded first");
    }

    if (host.AlphaMap?.VERSION && compareVersion(host.AlphaMap.VERSION, VERSION) >= 0) {
        return;
    }

    /** @type {AlphaMap.AlphaMapAdapter} */
    const AlphaMap = {};

    AlphaMap.VERSION = VERSION;

    // --- Constants ---

    /** From @screeps/map constants.js. MIN/MAX_SCALE are zoom factors, not the 0–100 slider. */
    AlphaMap.ROOM_SIZE = 50;
    AlphaMap.TILE_SIZE = 64;
    AlphaMap.MIN_SCALE = 0.4;
    AlphaMap.MAX_SCALE = 5;

    /** Built-in @screeps/map layer names. */
    AlphaMap.LAYERS = {
        rooms: "rooms",
        safeMode: "safe-mode",
        units: "units",
        users: "users",
        stats: "stats",
        minerals: "minerals",
        visual: "visual",
        decorations: "decorations",
        claimable: "claimable",
        power: "power",
        novice: "novice",
        respawn: "respawn",
        available: "available",
        terminal: "terminal",
    };

    /**
     * Stock preference defaults (`preferences.component.ts`).
     * `highlight` is a layer name (`none`, `claimable`, `power`).
     * `color` is `badge` or `classic`.
     */
    AlphaMap.DEFAULT_PREFERENCES = {
        units: true,
        color: "badge",
        decor: true,
        claim: true,
        highlight: "none",
        visual: true,
    };

    /**
     * Stock default display layer (`DISPLAY_OPTIONS[1]` before any custom options/sort).
     * Do not use array index after sorting the picker list.
     */
    AlphaMap.DEFAULT_DISPLAY = "owner0";

    /** From Screeps client utils.js — default colors for map object types. */
    AlphaMap.COLORS = {
        "2": [255, 150, 0],
        "3": [255, 150, 0],
        w: [0, 0, 0],
        r: [60, 60, 60],
        pb: [255, 255, 255],
        m: [170, 170, 170],
        p: [0, 200, 255],
        k: [100, 0, 0],
        c: [80, 80, 80],
        s: [255, 242, 70],
    };

    // --- Component accessors ---

    /**
     * Get the map component for the alpha map.
     * @returns {AlphaMap.MapComponent | undefined}
     */
    AlphaMap.getMapComponent = function () {
        // @ts-expect-error ng is injected by the Screeps client
        return ng.probe(document.querySelector("app-world-map-map"))?.componentInstance;
    };

    /**
     * Get the base component for the alpha map.
     * @returns {AlphaMap.BaseComponent | undefined}
     */
    AlphaMap.getBaseComponent = function () {
        // @ts-expect-error ng is injected by the Screeps client
        return ng.probe(document.querySelector("app-world-map-base"))?.componentInstance;
    };

    /**
     * Get the map component for the alpha map.
     * @returns {AlphaMap.Map | undefined}
     */
    AlphaMap.getMap = function () {
        return AlphaMap.getMapComponent()?.screepsMap;
    };

    /**
     * Get the map container for the alpha map.
     * @returns {AlphaMap.MapContainer | undefined}
     */
    AlphaMap.getMapContainer = function () {
        return AlphaMap.getMapComponent()?.screepsMap._mapContainer;
    };

    /**
     * @returns {string | undefined}
     */
    AlphaMap.getShard = function () {
        const base = AlphaMap.getBaseComponent();
        return base?.settingsForm?.value?.shard ?? base?.settingsForm?.controls?.shard?.value;
    };

    /**
     * @returns {string | undefined}
     */
    AlphaMap.getDisplayLayer = function () {
        const base = AlphaMap.getBaseComponent();
        return (
            base?.settingsForm?.value?.display ??
            base?.settingsForm?.controls?.display?.value ??
            base?._displaySbj?.getValue?.()
        );
    };

    /**
     * @returns {AlphaMap.Observable<AlphaMap.DisplayLayerId> | undefined}
     */
    AlphaMap.getDisplayLayer$ = function () {
        const base = AlphaMap.getBaseComponent();
        if (base?._displaySbj) {
            return base._displaySbj.asObservable();
        }
        return base?.settingsForm?.controls?.display?.valueChanges;
    };

    /**
     * Request a map render on the next animation frame.
     */
    AlphaMap.markDirty = function () {
        const mapContainer = AlphaMap.getMapContainer();
        if (mapContainer) {
            mapContainer._dirty = true;
        }
    };

    /**
     * Resolve the PIXI namespace used by @screeps/map (v5.3.12).
     * window.PIXI is the room renderer (v7.4.3) and must not be used on the alpha map.
     * @returns {AlphaMap.Pixi | undefined}
     */
    AlphaMap.getPixi = function () {
        const container = AlphaMap.getMapContainer();
        if (!container) {
            return undefined;
        }

        if (container._pixiCache?.Graphics) {
            return container._pixiCache;
        }

        const Container = container._pixiCache?.Container ?? container._map.constructor;
        let Sprite = container._pixiCache?.Sprite ?? null;
        let Texture = container._pixiCache?.Texture ?? null;

        for (const layer of Object.values(container.layers)) {
            const child = /** @type {AlphaMap.MapSprite | undefined} */ (layer.container.children[0]);
            if (child?.texture) {
                Sprite = child.constructor;
                Texture = child.texture.constructor;
                break;
            }
        }

        if (!Texture) {
            const refLayer = container.layers.rooms ?? Object.values(container.layers)[0];
            const probeRoom = "W0N0";
            const sprite = refLayer.createRoomSprite(probeRoom);
            Texture = sprite.texture.constructor;
            Sprite = sprite.constructor;
            // `true` would destroy Texture.EMPTY, which later layer teardown then trips over.
            refLayer.destroyRoomSprite(probeRoom, false);
        }

        /** @type {AlphaMap.Pixi} */
        const pixi = container._pixiCache ?? {
            Texture,
            Container,
            Sprite,
            BLEND_MODES: {
                NORMAL: 0,
                ADD: 1,
            },
        };
        pixi.Texture = Texture;
        pixi.Container = Container;
        pixi.Sprite = Sprite;
        pixi.Graphics = pixi.Graphics ?? graphicsInTree(container);
        container._pixiCache = pixi;
        if (!pixi.Graphics) {
            startGraphicsProbe(container, pixi);
        }
        return pixi;
    };

    /**
     * `Graphics` comes from an async visual-layer draw. `getPixi()` returns before that finishes.
     * @returns {Promise<AlphaMap.Pixi | undefined>}
     */
    AlphaMap.ensurePixi = async function () {
        try {
            await ScreepsAdapter.waitFor(() => !!AlphaMap.getMapContainer()?.layers?.visual, 50, 5000);
        } catch {
            // The visual layer never appeared; the probe below finds no Graphics.
        }
        const pixi = AlphaMap.getPixi();
        const container = AlphaMap.getMapContainer();
        if (pixi?.Graphics || !container) {
            return pixi;
        }
        await graphicsProbes.get(container);
        return pixi;
    };

    /**
     * @param {unknown} node
     * @returns {node is { lineStyle(): void, drawCircle(): void, constructor: AlphaMap.Pixi['Graphics'] }}
     */
    function isGraphics(node) {
        return !!node
            && typeof /** @type {{ lineStyle?: unknown }} */ (node).lineStyle === "function"
            && typeof /** @type {{ drawCircle?: unknown }} */ (node).drawCircle === "function";
    }

    /**
     * @type {WeakMap<AlphaMap.MapContainer, Promise<AlphaMap.Pixi["Graphics"] | undefined>>}
     */
    const graphicsProbes = new WeakMap();

    /**
     * PIXI.Graphics is not on `window`. Take it from a live display object, or from one circle
     * the visual layer can build and then throw away.
     *
     * `VisualLayer.draw` is async: it builds the graphics, then `@addChild` attaches them on a
     * microtask. Scanning children in the same turn always misses them.
     * @param {AlphaMap.MapContainer} container
     * @param {AlphaMap.Pixi} pixi
     */
    function startGraphicsProbe(container, pixi) {
        if (graphicsProbes.has(container)) {
            return;
        }
        const probe = probeVisualGraphics(container).then((Graphics) => {
            if (Graphics) {
                pixi.Graphics = Graphics;
            } else {
                graphicsProbes.delete(container);
            }
            return Graphics;
        });
        graphicsProbes.set(container, probe);
    }

    /**
     * @param {AlphaMap.MapContainer} container
     * @returns {Promise<AlphaMap.Pixi["Graphics"] | undefined>}
     */
    async function probeVisualGraphics(container) {
        const visual = container.layers.visual;
        if (!visual || typeof visual.draw !== "function") {
            return undefined;
        }
        const children = visual.container.children;
        const before = children.length;
        /** @type {AlphaMap.Pixi["Graphics"] | undefined} */
        let Graphics;
        try {
            await visual.draw([{
                t: "c",
                x: 0,
                y: 0,
                n: "W0N0",
                s: { radius: 1, fill: 0xffffff, opacity: 0, stroke: null, lineStyle: "solid" },
            }]);
            for (let i = before; i < children.length; i++) {
                const found = graphicsIn(children[i], 0);
                if (found) {
                    Graphics = found;
                    break;
                }
            }
        } catch (err) {
            console.warn("AlphaMap: Graphics probe failed", err);
        } finally {
            for (let i = children.length - 1; i >= before; i--) {
                const child = children[i];
                visual.container.removeChild(child);
                child.destroy();
            }
        }
        return Graphics;
    }

    /**
     * @param {AlphaMap.MapContainer} container
     * @returns {AlphaMap.Pixi["Graphics"] | undefined}
     */
    function graphicsInTree(container) {
        for (const layer of Object.values(container.layers)) {
            const found = graphicsIn(layer.container, 0);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    /**
     * @param {any} node
     * @param {number} depth
     * @returns {AlphaMap.Pixi['Graphics'] | undefined}
     */
    function graphicsIn(node, depth) {
        if (isGraphics(node)) {
            return node.constructor;
        }
        const children = node.children;
        if (!children || depth >= 2) {
            return undefined;
        }
        for (const child of children) {
            const found = graphicsIn(child, depth + 1);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    /**
     * `createLayers` deletes every layer, then rebuilds the stock ones. A throwing `destroy()`
     * used to abort that loop after units was already removed.
     * @param {AlphaMap.MapContainer} mapContainer
     */
    function guardLayerDestroy(mapContainer) {
        if (mapContainer._removeLayerPatched) {
            return;
        }
        mapContainer._removeLayerPatched = true;
        const origRemoveLayer = mapContainer.removeLayer.bind(mapContainer);
        mapContainer.removeLayer = function (layer) {
            try {
                origRemoveLayer(layer);
            } catch (err) {
                console.warn("AlphaMap: layer destroy failed", layer?.name, err);
            }
        };
    }

    /**
     * Get the layer class for the alpha map.
     *
     * Used as the base class for custom layers.
     * @returns {new (name: string) => AlphaMap.Layer}
     */
    AlphaMap.getLayerClass = function () {
        const container = AlphaMap.getMapContainer();
        const refLayer = container?.layers.units ?? Object.values(container?.layers ?? {})[0];
        return /** @type {new (name: string) => AlphaMap.Layer} */ (
            Object.getPrototypeOf(Object.getPrototypeOf(refLayer)).constructor
        );
    };

    // --- Settings ---

    /** Client localStorage keys (`base.component.ts`). Same prefix rules as ScreepsAdapter. */
    const CLIENT_DISPLAY = "WORLD_MAP_DISPLAY";
    const CLIENT_SCALE = "WORLD_MAP_SCALE";
    const CLIENT_INTERVAL = "WORLD_MAP_INTERVAL";
    const CLIENT_PREFERENCES = "WORLD_MAP_PREFERENCES";

    /** Preference fields the client stores as one object, not URL params. */
    const PREFERENCE_KEYS = new Set(["units", "color", "decor", "claim", "highlight", "visual"]);

    /**
     * @returns {AlphaMap.MapPreferences}
     */
    AlphaMap.getPreferences = function () {
        const live = AlphaMap.getBaseComponent()?._preferencesSbj?.getValue?.();
        if (live) {
            return { ...AlphaMap.DEFAULT_PREFERENCES, ...live };
        }
        const stored = /** @type {Partial<AlphaMap.MapPreferences> | null} */ (
            ScreepsAdapter.getSetting(CLIENT_PREFERENCES, null)
        );
        if (stored && typeof stored === "object") {
            return { ...AlphaMap.DEFAULT_PREFERENCES, ...stored };
        }
        return { ...AlphaMap.DEFAULT_PREFERENCES };
    };

    /**
     * @returns {string}
     */
    AlphaMap.getInterval = function () {
        const base = AlphaMap.getBaseComponent();
        const live = base?.settingsForm?.value?.interval ?? base?._intervalSbj?.getValue?.();
        if (live) {
            return live;
        }
        return ScreepsAdapter.getSetting(CLIENT_INTERVAL, "180");
    };

    /**
     * Get an alpha map setting.
     *
     * `display`, `scale`, `interval`, and the preference fields (`units`, `visual`,
     * `claim`, `decor`, `color`, `highlight`) read the client's own map settings.
     * Anything else is an overlay key under `screeps.alpha-map.`.
     *
     * Booleans, numbers, objects, and arrays are coerced back automatically.
     * @param {string} setting
     * @param {any} [defaultValue]
     */
    AlphaMap.getSetting = function (setting, defaultValue) {
        if (setting === "display") {
            const base = AlphaMap.getBaseComponent();
            const live = base?.settingsForm?.value?.display ?? base?._displaySbj?.getValue?.();
            if (live) {
                return live;
            }
            return ScreepsAdapter.getSetting(CLIENT_DISPLAY, defaultValue ?? AlphaMap.DEFAULT_DISPLAY);
        }
        if (setting === "scale") {
            const live = AlphaMap.getBaseComponent()?._scaleSbj?.getValue?.();
            if (typeof live === "number") {
                return live;
            }
            return ScreepsAdapter.getSetting(CLIENT_SCALE, defaultValue);
        }
        if (setting === "interval") {
            return AlphaMap.getInterval();
        }
        if (PREFERENCE_KEYS.has(setting)) {
            const prefs = AlphaMap.getPreferences();
            switch (setting) {
            case "units": return prefs.units;
            case "color": return prefs.color;
            case "decor": return prefs.decor;
            case "claim": return prefs.claim;
            case "highlight": return prefs.highlight;
            case "visual": return prefs.visual;
            }
        }
        return ScreepsAdapter.getSetting(`screeps.alpha-map.${setting}`, defaultValue);
    };

    /**
     * Save an alpha map setting. Objects, arrays, and numbers are JSON-serialized automatically.
     *
     * Map view keys are written to the client's settings and applied on the open map.
     * @param {string} setting
     * @param {any} value
     */
    AlphaMap.setSetting = function (setting, value) {
        const base = AlphaMap.getBaseComponent();
        if (setting === "display") {
            ScreepsAdapter.setSetting(CLIENT_DISPLAY, value);
            base?._displaySbj?.next?.(value);
            base?.settingsForm?.patchValue?.({ display: value });
            return;
        }
        if (setting === "scale") {
            ScreepsAdapter.setSetting(CLIENT_SCALE, value);
            base?.onChangeScalePercent?.(Number(value));
            return;
        }
        if (setting === "interval") {
            ScreepsAdapter.setSetting(CLIENT_INTERVAL, value);
            base?._intervalSbj?.next?.(value);
            base?.settingsForm?.patchValue?.({ interval: value });
            return;
        }
        if (PREFERENCE_KEYS.has(setting)) {
            const next = { ...AlphaMap.getPreferences(), [setting]: value };
            ScreepsAdapter.setSetting(CLIENT_PREFERENCES, next);
            base?._preferencesSbj?.next?.(next);
            return;
        }
        ScreepsAdapter.setSetting(`screeps.alpha-map.${setting}`, value);
    };

    // --- Zoom ---

    /**
     * Quarter-circle of the zoom factor in [MIN_SCALE, MAX_SCALE].
     * The slider and `_scaleSbj` are 0–100; pixi scale is `zoom * ROOM_SIZE / TILE_SIZE`.
     */
    AlphaMap.getZoomLevel = function () {
        const container = AlphaMap.getMapContainer();
        const rendered = Math.abs(container?._map?.scale?.x ?? 0);
        const scale = rendered
            ? rendered * AlphaMap.TILE_SIZE / AlphaMap.ROOM_SIZE
            : AlphaMap.MIN_SCALE;
        const span = AlphaMap.MAX_SCALE - AlphaMap.MIN_SCALE;
        const x = Math.min(span, Math.max(0, scale - AlphaMap.MIN_SCALE));
        return AlphaMap.MAX_SCALE - Math.sqrt(span * span - x * x);
    };

    /**
     * @param {number} modifyScaleThreshold
     */
    AlphaMap.isZoomedIn = function (modifyScaleThreshold) {
        return AlphaMap.getZoomLevel() >= modifyScaleThreshold;
    };

    // --- Room rendering ---

    /**
     * Build RGBA pixel buffer with a per-type color resolver (for arbitrary object keys).
     * @param {Record<string, AlphaMap.Coord[] | undefined>} objects
     * @param {(type: string) => RGBColor | false | null | undefined} resolveColor
     * @returns {Uint8Array}
    */
    AlphaMap.drawRoomObjects = function (objects, resolveColor) {
        const BIT_DEPTH = 4;
        const pixels = new Uint8Array(AlphaMap.ROOM_SIZE * AlphaMap.ROOM_SIZE * BIT_DEPTH);
        for (const type in objects) {
            const positions = objects[type];
            if (!positions?.length) {
                continue;
            }
            const color = resolveColor(type);
            if (!color) {
                continue;
            }
            for (const [x, y] of positions) {
                const offset = BIT_DEPTH * x + AlphaMap.ROOM_SIZE * BIT_DEPTH * y;
                pixels[offset] = color[0];
                pixels[offset + 1] = color[1];
                pixels[offset + 2] = color[2];
                pixels[offset + 3] = 255;
            }
        }
        return pixels;
    };

    // --- Display options ---

    /** @type {AlphaMap.DisplayOption[]} */
    const _displayOptionRegistrations = [];

    /**
     * @returns {boolean} Whether options were applied to the active base component.
     */
    function applyDisplayOptions() {
        const base = AlphaMap.getBaseComponent();
        if (!base?.DISPLAY_OPTIONS) {
            return false;
        }

        // The imported DISPLAY_OPTIONS array is also the next component's default
        // (`DISPLAY_OPTIONS[1]` is owner0). Mutate a copy.
        if (!base._displayOptionsOwned) {
            base.DISPLAY_OPTIONS = base.DISPLAY_OPTIONS.slice();
            base._displayOptionsOwned = true;
        }

        for (const option of _displayOptionRegistrations) {
            if (!base.DISPLAY_OPTIONS.some((existing) => existing.value === option.value)) {
                base.DISPLAY_OPTIONS.push({ ...option });
            }
        }

        base.DISPLAY_OPTIONS.sort((a, b) => {
            if (a.value === "none0") {
                return -1;
            }
            if (b.value === "none0") {
                return 1;
            }
            return a.name.localeCompare(b.name);
        });

        const current = base._displaySbj?.getValue?.();
        if (current && _displayOptionRegistrations.some((option) => option.value === current)) {
            base._displaySbj?.next?.(current);
        }

        return true;
    }

    /**
     * Register an extra display layer option for the alpha map picker.
     * @param {AlphaMap.DisplayOption} option
     * @returns {boolean}
     */
    AlphaMap.registerDisplayOption = function (option) {
        if (!_displayOptionRegistrations.some((existing) => existing.value === option.value)) {
            _displayOptionRegistrations.push(option);
        }
        return applyDisplayOptions();
    };

    // --- Layers ---

    /**
     * Toggle the visibility of a layer.
     * @param {string} layerName
     * @param {boolean} renderable
     */
    AlphaMap.toggleLayer = function (layerName, renderable) {
        const mapContainer = AlphaMap.getMapContainer();
        if (!mapContainer?.getLayer(layerName)) {
            return;
        }
        mapContainer.toggleLayer(layerName, renderable);
    };

    /**
     * @param {AlphaMap.MapContainer} mapContainer
     * @param {AlphaMap.Layer} layer
     * @param {string} beforeLayerName
     * @param {boolean} renderable
     */
    function insertLayerBefore(mapContainer, layer, beforeLayerName, renderable) {
        const beforeLayer = mapContainer.getLayer(beforeLayerName);
        layer.renderable = renderable;
        layer.setRenderer(mapContainer._renderer);
        mapContainer.layers[layer.name] = layer;

        if (beforeLayer && beforeLayer.container.parent === mapContainer._map) {
            const beforeIndex = mapContainer._map.getChildIndex(beforeLayer.container);
            mapContainer._map.addChildAt(layer.container, beforeIndex);
        } else {
            mapContainer._map.addChild(layer.container);
        }
    }

    /**
     * Re-fetch map stats and re-emit all wired layer sources.
     */
    AlphaMap.refresh = function () {
        AlphaMap.getBaseComponent()?._updateStatsSbj.next();
    };

    /**
     * @param {AlphaMap.Layer} layer
     * @returns {(() => AlphaMap.Observable<any> | undefined)[]}
     */
    function getRenderObservables(layer) {
        const LayerClass = /** @type {AlphaMap.LayerConstructor} */ (layer.constructor);
        return LayerClass.renderObservables ?? [];
    }

    /**
     * @param {AlphaMap.Layer} layer
     * @returns {number | undefined}
     */
    function getRenderOnScaleThreshold(layer) {
        const LayerClass = /** @type {AlphaMap.LayerConstructor} */ (layer.constructor);
        return LayerClass.renderOnScaleThreshold;
    }

    /**
     * @param {AlphaMap.CustomLayerEntry} entry
     * @param {any} data
     */
    async function invokeEntryRender(entry, data) {
        const map = AlphaMap.getMap();
        const mapContainer = AlphaMap.getMapContainer();
        if (!map || !mapContainer) {
            return;
        }

        entry.lastRenderData = data;

        const layer = map.getLayer(entry.name);
        if (!layer?.render) {
            return;
        }

        await layer.render(data);
        if (layer.renderable) {
            mapContainer._dirty = true;
        }
    }

    /**
     * @param {AlphaMap.CustomLayerEntry} entry
     */
    function wireCustomLayerEntry(entry) {
        if (entry._subscriptionsWired) {
            return;
        }

        const base = AlphaMap.getBaseComponent();
        if (!base) {
            return;
        }

        const probe = entry.create();
        const observables = getRenderObservables(probe);
        if (!observables.length || !probe.render) {
            return;
        }

        entry._subscriptionsWired = true;
        entry._subscriptions = [];

        for (const getObservable of observables) {
            const observable = getObservable();
            if (!observable) {
                continue;
            }

            const subscription = observable.subscribe((/** @type {any} */ data) => {
                void invokeEntryRender(entry, data);
            });
            entry._subscriptions.push(subscription);
        }

        const destroySubscription = subscribeUntilDestroy(base, () => {
            for (const subscription of entry._subscriptions ?? []) {
                subscription.unsubscribe();
            }
            entry._subscriptions = [];
            entry._subscriptionsWired = false;
            destroySubscription.unsubscribe();
        });
    }

    /**
     * Re-render custom layers from cached observable data when zoom changes.
     */
    function ensureScaleRerender() {
        const mapContainer = AlphaMap.getMapContainer();
        const base = AlphaMap.getBaseComponent();
        if (!mapContainer || !base || mapContainer._scaleRerenderWired || !mapContainer.scale$) {
            return;
        }
        mapContainer._scaleRerenderWired = true;

        let scaleRedrawScheduled = false;
        const scaleSubscription = mapContainer.scale$.subscribe(() => {
            if (scaleRedrawScheduled) {
                return;
            }
            scaleRedrawScheduled = true;
            ScreepsAdapter.$timeout(() => {
                scaleRedrawScheduled = false;

                for (const entry of mapContainer._customLayerEntries ?? []) {
                    if (entry.lastRenderData === undefined) {
                        continue;
                    }

                    const map = AlphaMap.getMap();
                    const layer = map?.getLayer(entry.name);
                    if (!layer?.renderable || !layer.render) {
                        continue;
                    }

                    if (entry.renderOnScaleThreshold !== undefined) {
                        const zoomedIn = AlphaMap.isZoomedIn(entry.renderOnScaleThreshold);
                        if (zoomedIn === entry._scaleZoomedIn) {
                            continue;
                        }
                        entry._scaleZoomedIn = zoomedIn;
                    }

                    void invokeEntryRender(entry, entry.lastRenderData);
                }
            });
        });

        subscribeUntilDestroy(base, () => {
            scaleSubscription.unsubscribe();
            mapContainer._scaleRerenderWired = false;
        });
    }

    /**
     * Register a custom layer with the alpha map.
     *
     * This handles recreating the layer when the map is reloaded on a view change.
     * Layers may declare renderObservables and render(data) for observable-driven rendering.
     *
     * @param {() => AlphaMap.Layer} createLayer
     * @param {boolean} [renderable=true]
     * @param {{ insertBefore?: string }} [options]
     * @returns {AlphaMap.Layer}
     */
    AlphaMap.registerCustomLayer = function (createLayer, renderable = true, options = {}) {
        const mapContainer = AlphaMap.getMapContainer();
        if (!mapContainer) {
            throw new Error("AlphaMap.getMapContainer() unavailable");
        }
        mapContainer._customLayerEntries ??= [];
        guardLayerDestroy(mapContainer);

        if (!mapContainer._createLayersPatched) {
            mapContainer._createLayersPatched = true;
            const origCreateLayers = mapContainer.createLayers.bind(mapContainer);
            mapContainer.createLayers = function (settings = {}) {
                origCreateLayers(settings);
                for (const entry of this._customLayerEntries ?? []) {
                    if (entry.insertBefore) {
                        insertLayerBefore(this, entry.create(), entry.insertBefore, entry.renderable);
                    } else {
                        this.addLayer(entry.create(), entry.renderable);
                    }
                }
            };
        }

        const layer = createLayer();
        const renderOnScaleThreshold = getRenderOnScaleThreshold(layer);
        let entry = mapContainer._customLayerEntries.find((candidate) => candidate.name === layer.name);
        if (!entry) {
            entry = {
                name: layer.name,
                create: createLayer,
                renderable,
                renderOnScaleThreshold,
                insertBefore: options.insertBefore,
            };
            if (entry.renderOnScaleThreshold !== undefined) {
                entry._scaleZoomedIn = AlphaMap.isZoomedIn(entry.renderOnScaleThreshold);
            }
            mapContainer._customLayerEntries.push(entry);
            if (entry.insertBefore) {
                insertLayerBefore(mapContainer, layer, entry.insertBefore, renderable);
            } else {
                mapContainer.addLayer(layer, renderable);
            }
        } else {
            entry.renderable = renderable;
            entry.insertBefore = options.insertBefore ?? entry.insertBefore;
            mapContainer.toggleLayer(layer.name, renderable);
        }

        wireCustomLayerEntry(entry);
        ensureScaleRerender();

        return layer;
    };

    /**
     * Patch the map container's toggleLayer method to refresh the map when a custom layer is toggled.
     */
    function ensureWiredLayerToggle() {
        const mapContainer = AlphaMap.getMapContainer();
        if (!mapContainer || mapContainer._alphaMapToggleLayerPatched) {
            return;
        }
        mapContainer._alphaMapToggleLayerPatched = true;

        const origToggleLayer = mapContainer.toggleLayer.bind(mapContainer);
        mapContainer.toggleLayer = function (layerName, renderable) {
            const layer = mapContainer.getLayer(layerName);
            const wasRenderable = layer?.renderable;

            origToggleLayer(layerName, renderable);

            const entry = mapContainer._customLayerEntries?.find((candidate) => candidate.name === layerName);
            if (entry) {
                entry.renderable = renderable;
            }
            if (renderable && !wasRenderable && entry?._subscriptionsWired) {
                AlphaMap.refresh();
            }
        };
    }

    // The client stores units/visual/claim/decor/color/highlight, plus display,
    // scale, and interval. Writing those from toggleLayer treated claim as the
    // stats layer, and zoom-driven units toggles re-entered `_unitsSbj`.

    // --- Preferences ---

    /** @type {AlphaMap.PreferenceCheckboxOptions[]} */
    const _preferenceCheckboxes = [];

    /**
     * @param {AlphaMap.PreferenceCheckboxOptions} options
     */
    AlphaMap.registerPreferenceCheckbox = function (options) {
        if (_preferenceCheckboxes.some((pref) => pref.id === options.id)) {
            return;
        }
        _preferenceCheckboxes.push(options);
        injectPreferenceCheckboxes();
    };

    /**
     * @param {HTMLFormElement} form
     * @returns {string | undefined}
     */
    function getPreferencesNgContentAttr(form) {
        const fieldset = form.querySelector("fieldset");
        if (!fieldset) {
            return undefined;
        }
        return [...fieldset.attributes].find((attr) => attr.name.startsWith("_ngcontent-"))?.name;
    }

    function injectPreferenceCheckboxes() {
        const form = /** @type {HTMLFormElement | null} */ (
            document.querySelector("app-world-preferences form")
        );
        if (!form) {
            return;
        }

        const ngContentAttr = getPreferencesNgContentAttr(form);

        for (const pref of _preferenceCheckboxes) {
            if (form.querySelector(`[data-alpha-pref="${pref.id}"]`)) {
                continue;
            }

            const fieldset = document.createElement("fieldset");
            fieldset.className = "--flex --column";
            fieldset.dataset.alphaPref = pref.id;
            if (ngContentAttr) {
                fieldset.setAttribute(ngContentAttr, "");
            }

            fieldset.innerHTML = `
                <label class="__props-display">\
                    <input type="checkbox">\
                    <span class="--color-text">${pref.label}</span>\
                </label>`;

            const checkbox = /** @type {HTMLInputElement | null} */ (fieldset.querySelector("input"));
            if (!checkbox) {
                continue;
            }

            checkbox.checked = pref.getValue();
            checkbox.addEventListener("change", () => {
                pref.onChange(checkbox.checked);
            });

            form.appendChild(fieldset);
        }
    }

    /**
     * @param {Node} node
     * @returns {boolean}
     */
    function isPreferencesNode(node) {
        if (node.nodeType !== Node.ELEMENT_NODE) {
            return false;
        }
        const el = /** @type {Element} */ (node);
        return el.matches("app-world-preferences, app-world-preferences *")
            || !!el.querySelector("app-world-preferences");
    }

    let preferenceDialogWatchInstalled = false;

    /**
     * The settings gear opens a MatDialog (`app-world-preferences`). The dialog
     * content is not in the map template, so watch for it instead of relying on
     * a wrap of `showWorldPreferences` being the function the click calls.
     */
    function watchPreferenceDialog() {
        if (preferenceDialogWatchInstalled || !document.body) {
            return;
        }
        preferenceDialogWatchInstalled = true;

        const observer = new MutationObserver((records) => {
            for (const record of records) {
                for (const node of record.addedNodes) {
                    if (isPreferencesNode(node)) {
                        injectPreferenceCheckboxes();
                        return;
                    }
                }
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    let showWorldPreferencesPatched = false;

    /**
     * Patch the shared prototype. An own-property wrap on one instance is skipped
     * when the map component is created again without a route-segment change.
     */
    function patchShowWorldPreferences() {
        const base = AlphaMap.getBaseComponent();
        const proto = base && Object.getPrototypeOf(base);
        if (showWorldPreferencesPatched || typeof proto?.showWorldPreferences !== "function") {
            return;
        }
        showWorldPreferencesPatched = true;
        const origShowWorldPreferences = proto.showWorldPreferences;
        proto.showWorldPreferences = function () {
            const result = origShowWorldPreferences.apply(this, arguments);
            injectPreferenceCheckboxes();
            return result;
        };
    }

    // --- Lifecycle ---

    /**
     * Install core alpha-map patches each time the view is active.
     */
    function installCorePatches() {
        const base = AlphaMap.getBaseComponent();
        // Overlays still unsubscribe on `_destroySbj`. The client renamed it to `destroy$`.
        if (base && !base._destroySbj && base.destroy$) {
            base._destroySbj = base.destroy$;
        }
        ScreepsAdapter.runInNgZone(() => {
            applyDisplayOptions();
        });
        ensureWiredLayerToggle();
        patchShowWorldPreferences();
    }

    /**
     * @param {AlphaMap.BaseComponent} base
     * @param {() => void} fn
     * @returns {{ unsubscribe(): void }}
     */
    function subscribeUntilDestroy(base, fn) {
        const destroy$ = base.destroy$ ?? base._destroySbj;
        if (!destroy$?.subscribe) {
            return { unsubscribe() {} };
        }
        return destroy$.subscribe(fn);
    }

    /**
     * `top.map2shard` is the name overlays already use. The client now registers
     * that map as `top.game-world-map`, or `top.game-world-map2` when the legacy
     * map occupies `/map`.
     * @param {string} name
     * @returns {string}
     */
    function aliasSegmentName(name) {
        const legacy = !!localStorage.getItem("USE_LEGACY_WORLD_MAP");
        if (name === "top.map2shard") {
            return legacy ? "top.game-world-map2" : "top.game-world-map";
        }
        if (name === "top.map2") {
            return legacy ? "top.game-world-map2-no-shard" : "top.game-world-map-no-shard";
        }
        return name;
    }

    function installSegmentAlias() {
        const segment = ScreepsAdapter.$routeSegment;
        if (!segment || segment._alphaMapUrlPatched) {
            return;
        }
        const orig = segment.getSegmentUrl.bind(segment);
        segment.getSegmentUrl = function (name, params) {
            const mapped = aliasSegmentName(name);
            if (mapped !== name) {
                try {
                    return orig(mapped, params);
                } catch {
                    // Older clients still register top.map2shard directly.
                }
            }
            return orig(name, params);
        };
        segment._alphaMapUrlPatched = true;
    }

    /**
     * Run callback each time the alpha map view is active, after `Graphics` has been probed.
     * Do not retain map handles from the callback — use AlphaMap getters at point of use instead.
     * @param {() => void | Promise<void>} callback
     */
    AlphaMap.ready = function (callback) {
        ScreepsAdapter.ready(() => {
            ScreepsAdapter.onViewChange(async (triggerName) => {
                if (triggerName !== "top.map2shard") {
                    return;
                }
                await ScreepsAdapter.waitFor(() => !!AlphaMap.getMapComponent());
                await AlphaMap.ensurePixi();
                await callback();
            });
        });
    };

    ScreepsAdapter.ready(() => {
        installSegmentAlias();
        watchPreferenceDialog();
    });

    AlphaMap.ready(() => {
        installCorePatches();
    });

    host.AlphaMap = AlphaMap;
})();
