/// <reference path="./screeps-alpha-map.d.ts" />

interface ShowDialogOptions {
    /** a plaintext title; if title and icon are omitted, an exclamation point icon is shown */
     title?: string;
     /** an icon/image URL; if title and icon are omitted, an exclamation point icon is shown */
     icon?: string;
     /** a plaintext message to show in the dialog body; if message and innerHTML */
     message?: string;
}

interface MapButtonOptions {
    /** Unique identifier; also used to avoid duplicate registration */
    id: string;
    tooltip: string;
    content: string;
    ngClick: string;
    /** Additional Angular visibility expression */
    ngIf?: string;
    /** Angular ng-class object expression, without outer braces */
    ngClass?: string;
    /** Zoom levels where the button is shown (1–3) */
    zoomLevels?: number[];
    /** Hides the native units button and takes its toolbar slot */
    replacesUnits?: boolean;
}

/** One visible sector on the classic world map. */
interface WorldMapSector {
    id: number;
    /** Room-grid origin `[x, y]`, or null when the slot is unused. */
    pos: [x: number, y: number] | null;
    /** Room name. Set at zoom 3, where a sector is a single room. */
    name?: string;
    /** Comma-separated room names. Set at zoom 1 and 2. */
    rooms?: string;
    firstRoomName?: string;
    left?: number;
    top?: number;
}

/**
 * Per-room stats from `game/map-stats`.
 */
interface WorldMapRoomStats {
    status?: string;
    own?: { user: string; level: number };
    sign?: { user?: string; text?: string; time?: number; datetime?: number };
    hardSign?: { text?: string; time?: number; datetime?: number };
    minerals0?: { type: string; density: number };
    safeMode?: boolean | number;
    novice?: number;
    respawnArea?: number;
    openTime?: number;
    isPowerEnabled?: boolean;
    [stat: string]: unknown;
}

/**
 * Display options for the classic map view.
 */
interface WorldMapDisplayOptions {
    layer: string;
    units: boolean;
    [flag: string]: unknown;
}

/**
 * The classic map controller, aka `Top.WorldMap`.
 */
interface WorldMapController {
    shard: string;
    /** 1 = 20px rooms, 2 = 50px, 3 = 150px. */
    zoom: 1 | 2 | 3;
    /** Absolute tick from `game/map-stats`. Absent until the first stats response. */
    gameTime?: number;

    sectors: WorldMapSector[];
    displayOptions: WorldMapDisplayOptions;
    searchRoom: string;
    /** Room names queued for the next `game/map-stats` request. */
    updateRoomStats: string[];
    roomStats: Record<string, WorldMapRoomStats>;
    roomUsers: Record<string, {
        username: string;
        badge?: unknown;
    }>;
    /** Max value per stats layer, used to scale the owner circles. */
    roomStatsMax: Record<string, number>;
    respawnProhibitedRooms: Record<string, unknown>;
    mapUrl: { base: string; zoom1: string; zoom2: string; query?: string };

    startRoom: string[];
    worldStartRoom: string[];
    worldStatus: string;
    resourceTypeNames: Record<string, string>;
    densityNames: Record<number, string>;

    now(): number;
    zoomChange(delta: number): void;
    toggleUnits(): boolean;
    goToRoom(): void;
    goToNewMap(): void;
    getStatsCircleSize(value: number): number;
    isRoomRespawnProhibited(roomName: string): boolean;

    /** Installed by the adapter while the map button bar is active. */
    getMapExtButtonRight?(id: string): { right?: string };
    getMapExtLayerSelectStyle?(): { right: string };

    [extension: string]: any;
}

/** `GET version`. Private servers often omit `databaseVersion`. */
interface ScreepsApiVersion {
    databaseVersion?: string;
}

/** One console packet delivered to `Connection.onConsoleUpdate`. */
interface ConsoleUpdateEvent {
    userId?: string;
    shard?: string;
    error?: string;
    messages?: {
        log?: string[];
        results?: string[];
    };
}

declare var ScreepsAdapter: {
    VERSION: string;
    loadId: string;

    /**
     * Polls every 50 milliseconds for a given condition
     */
    waitFor(condition: () => boolean, pollInterval = 50, timeoutAfter?: number): void;

    /** Execute a callback once Angular's ready */
    ready(cb: () => void): void;

    /** The current view */
    currentView: string | null;

    /**
     * Listen for changes to the main screeps view.
     * Examples: top.game-room, top.game-world-map, top.map2shard, etc.
     *
     * Both maps use the segment name `top.game-world-map`. The new map is
     * reported as `top.map2shard` from the hash path (`/map`, or `/map2` while
     * `USE_LEGACY_WORLD_MAP` is set). `top.game-world-map` is the legacy map.
     *
     * For backward-compatibility purposes, the previous names used as view names are still
     * supported, but not recommended: roomEntered, scriptClick, consoleClick, worldMapEntered, gameLobby
     *
     * Those were actually tutorial events, and in some cases were meaningless or ambiguous.
     */
    onViewChange(callback: (newView: string, oldView: string) => void): void;


    /**
     * Trigger a callback when the hash component of the browser's URI changes (`window.location.hash`).
     * In the Screeps client, the hash is used to discriminate between different views.
     *
     * Examples:
     * - `#!/room/shard0/N12W34`: view for Room N12W34 on shard0
     * - `#!/map/shard3?pos=-18.5,-33.5`: view for WorldMap on shard3,
     *     centered at X/Y room coordinates; these coordinates can be converted to
     *     a room name using an algorithm in the Screeps engine source code
     * - `#!/market/history`: current player's market transaction history
     * - `#!/market/my`: current player's open market orders
     * - `#!/market/all`: all market active orders / prices for all tradeable resources
     * - `#!/inventory`: manage intershard resource inventory and decorations
     * - `#!/profile/PlayerName`: public profile page for PlayerName
     * - `#!/overview`: current player's overview page
     * - `#!/overview/power`: power creep management view
     */
    onHashChange(callback: (hash: string) => void): void

    /**
     * Trigger a callback when entering a room or switching from one view to another.
     */
    onRoomChange(callback: (roomName: string) => void): void;

    /**
     * Execute a callback when the selected object changes in a room.
     * By default waits until the inspector panel DOM is ready; pass
     * `{ immediate: true }` to run during the selection digest instead.
     */
    onSelectionChange(
        callback: (param: { object: unknown | null }) => void,
        options?: { immediate?: boolean }
    ): void;

    /**
     * Display a popup dialog
     */
    showDialog(data: ShowDialogOptions): void;

    registerMapButton(options: MapButtonOptions): void;

    /**
     * Classic world map controller (`WorldMap`). Undefined when `.map-container` is not in the DOM.
     */
    getWorldMap(): WorldMapController | undefined;

    getMapScope(): angular.IScope | undefined;

    /**
     * Read a persisted setting. Booleans, numbers, objects, and arrays are coerced
     * back from their stored string form automatically.
     */
    getSetting<T = string>(name: string, defaultValue?: T): T;

    /**
     * Persist a setting. Objects, arrays, and numbers are JSON-serialized automatically.
     */
    setSetting(name: string, value: unknown): void;

    $location: {
        get $$absUrl(): string;
        url(url: string): void;
        search(): { [key: string]: string | undefined };
    };
    $routeSegment: {
        name: string;
        $routeParams: Record<string, string>;
        getSegmentUrl(route: string, param?: any): string;
        /** @internal set when alpha-map aliases `top.map2shard` onto the current map route */
        _alphaMapUrlPatched?: boolean;
    };
    $timeout(callback: () => void, timeout: number = undefined);

    /**
     * Run `fn` inside the client's Angular zone.
     */
    runInNgZone(fn: () => void): void;

    Api: {
        /** Connection target copied from the page `Api` service. */
        options?: {
            official?: boolean;
            apiUrl?: string;
        };
        get(route: "version"): Promise<ScreepsApiVersion>;
        get(route: string, params?: Record<string, unknown>): Promise<any>;
        post(route: string, body: any): Promise<void>;
    };
    Connection: {
        sendConsoleCommand(line: string, userId: string): void;
        /**
         * Listen for console websocket/API packets. The official Console factory
         * registers first and slices its buffer to 100; later listeners see the
         * same packet after that trim.
         */
        onConsoleUpdate(callback: (data: ConsoleUpdateEvent) => void): () => void;
        getMemoryByPath(userId: string | null, path: string): Promise<any>;
        setMemoryByPath(userId: string | null, path: string, value: any): Promise<void>;
        getRoomTerrain(): Promise<any>;
    };
    Console: {
        enabled: boolean;
        messages: { [userId: string]: { text?: string, error: boolean, out?: boolean, in?: boolean }[] };
    };
    MapUtils: {
        roomNameToXY(roomName: string): [x: number, y: number];
        getRoomNameFromXY(x: number, y: number): string;
    };
    Socket: {
        bindEventToScope(
            scope: angular.IScope,
            channel: string,
            callback: (data: any, event?: unknown) => void,
            onError?: (data: any, event?: unknown) => void,
        ): { remove(): void };
    };
    User: {
        _id: string;
    };
    AlphaMap: AlphaMap.AlphaMapAdapter;
    GameTime: GameTime.GameTimeAdapter;
};

declare var DomHelper: {
    addStyle(style: string): void;
    generateCompiledElement(parent: any, content: string): any;
};

type ExposedWindowKey = "ScreepsAdapter" | "DomHelper";

interface Window {
    ScreepsAdapter: typeof ScreepsAdapter;
    DomHelper: typeof DomHelper;
}
