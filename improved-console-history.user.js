// ==UserScript==
// @name        Screeps improved console history
// @namespace   https://screeps.com/
// @grant       none
// @version     1.7.0
// @author      -
// @description Gives super-powers to the Console; history that survives across tabs and view changes, a couple @-variables linked to the viewer's state, shard-colored logs with a shard filter, etc.
// @run-at      document-ready
// @require     https://screepers.github.io/screeps-browser-ext/screeps-browser-core.js?v=1798771367914
// @match       https://screeps.com/a/*
// @match       https://screeps.com/ptr/*
// @match       https://screeps.com/season/*
// @include     /^http://[^/]*?\.localhost:[^/]*?/\(.*?\)/.*?$/
// @icon        https://www.google.com/s2/favicons?sz=64&domain=screeps.com
// @updateURL   https://screepers.github.io/screeps-browser-ext/improved-console-history.user.js?v=1798771367914
// @downloadURL https://screepers.github.io/screeps-browser-ext/improved-console-history.user.js?v=1798771367914
// ==/UserScript==



/**
 * Changelog:
 * - 1.0: initial release
 * - 1.1: added a `@history [num]` command that will list the command history or execute the given one
 * - 1.2:
 *   - added `@replay` to switch to the history view.
 *   - added `@map` to switch to the map view.
 *   - added `@navigate dir`/`@n dir` to move around the viewer. Takes left/right/top/bottom and a bunch of others.
 * - 1.3:
 *   - added `@navigate $room` to move directly to another room
 *   - added `@navigate $num $num` to move around based on an offset
 * - 1.4:
 *   - support for PTR.
 *   - made the history size configurable through setting `screeps.history-size` in localStorage
 *   - added `/history size [num]` to get and set the history size
 *   - disabled snippet expansion in the console since those have a tendency of firing randomly
 *   - changed commands to use a `/`-prefix
 *   - added a `/help` command
 * - 1.5:
 *   - added a room navigation history tracking
 * - 1.5.6:
 *   - scrolling through history leaves the caret at the end of the line
 * - 1.6:
 *   - up/down history is filtered by the line you had started typing
 * - 1.7.0:
 *   - merged shard coloring from Console Shard Coloring
 *   - up-arrow recalls history again after a command is executed
 *   - down-arrow never clears the line you were typing
 *   - up/down at either end of history flashes the console input
 *   - added a shard output filter
 *   - last command output or error stays pinned above the console input,
 *     can be dismissed by hovering the pin chevron
 *   - console keeps more than the official 100 messages
 */

const SICH_VERSION = "1.7.0";

/**
 * Polls every 50 milliseconds for a given condition
 * @param {() => boolean} condition
 * @param {number} [pollInterval=50]
 * @param {number} [timeoutAfter]
 */
async function waitFor(condition, pollInterval = 50, timeoutAfter) {
    // Track the start time for timeout purposes
    const startTime = Date.now();

    while (true) {
        // Check for timeout, bail if too much time passed
        if(typeof(timeoutAfter) === "number" && Date.now() > startTime + timeoutAfter) {
            throw "Condition not met before timeout";
        }

        // Check for conditon immediately
        const result = await condition();

        // If the condition is met...
        if(result) {
            // Return the result....
            return result;
        }

        // Otherwise wait and check after pollInterval
        await new Promise(r => setTimeout(r, pollInterval));
    }
}

/**
 *
 * @param {string} roomName
 * @returns
 */
function goToRoomName(roomName) {
    try {
        ScreepsAdapter.MapUtils.roomNameToXY(roomName); // throws in case of garbage
        const router = ScreepsAdapter.$routeSegment;
        const roomURL = router.getSegmentUrl(router.name, { room: roomName.toUpperCase() });
        ScreepsAdapter.$location.url(roomURL);
        return true;
    } catch {}
    return false;
}

/**
 *
 * @param {RoomHistoryEntry} room
 * @returns
 */
function goToRoom(room) {
    try {
        ScreepsAdapter.MapUtils.roomNameToXY(room.room); // throws in case of garbage
        const router = ScreepsAdapter.$routeSegment;
        const roomURL = router.getSegmentUrl(router.name, { room: room.room.toUpperCase(), shard: room.shard });
        ScreepsAdapter.$location.url(roomURL);
        return true;
    } catch {}
    return false;
}

/**
 * Like `Number.parseInt` but works better with optional chaining
 *
 * @param {string | number} str
 * @param {number} radix
 * @returns
 */
function parseInt(str, radix = 10) {
    const val = typeof str === "string" ? Number.parseInt(str, radix) : str;
    if (isNaN(val)) return null;
    return val;
}

(() => {
    const NAVIGATION_SIZE_KEY = "screeps.room-history-size";
    const HISTORY_STORAGE_KEY = "screeps.console-history";
    const HISTORY_SIZE_KEY = "screeps.history-size";
    const CONSOLE_SIZE_KEY = "screeps.console-size";
    const VARIABLE_SIGIL = "@";
    const COMMAND_SIGIL = "/";

    /** The line we're at in the history */
    let historyIdx = -1;
    /** The thing we were currently typing */
    let buffer = "";
    /** Draft text used to filter history while scrolling. Empty matches every entry. */
    let historyPrefix = "";

    /**
     * @param {string[]} history
     * @param {number} from
     * @param {number} delta
     * @param {string} prefix
     * @returns {number | null}
     */
    function nextHistoryIndex(history, from, delta, prefix) {
        for (let i = from + delta; i >= 0 && i < history.length; i += delta) {
            if (!prefix || history[i].startsWith(prefix)) return i;
        }
        return null;
    }

    /**
     * List of single-letter "variables" that can be substituted on the fly into a command
     * @type {Record<string, { desc: string, get: () => string }>}
     */
    const CLI_VARS = {
        r: {
            desc: "Current room name",
            get: () => `"${getCurrentRoom().roomName}"`,
        },
        s: {
            desc: "Current shard name",
            get: () => `"${getCurrentRoom().shardName}"`,
        },
        i: {
            desc: "Selected object id",
            get: () => `"${selectedObject()._id}"`,
        },
        o: {
            desc: "Selected object",
            get: () => `Game.getObjectById(${selectedObject()._id})`,
        },
        p: {
            desc: "Selected object position as x, y, \"room\"",
            get: () => {
                const obj = selectedObject();
                return `${obj.x}, ${obj.y}, "${obj.room}"`;
            },
        },
    };

    /**
     * List of extended commands that can be executed
     * @type {CommandDefinition[]}
     */
    const CLI_CMDS = [
        {
            name: "help",
            desc: "Show this help",
            run: () => {
                /**
                 * @param {string} sigil
                 * @param {string} name
                 * @param {string} desc
                 */
                const fmtLine = (sigil, name, desc) => {
                    return escapeHtml(`  ${sigil}${name} - ${desc}`);
                };
                /**
                 * @param {[cmd: string, desc: string]} str
                 */
                const fmtCmd = (str) => fmtLine(COMMAND_SIGIL, str[0], str[1]);
                const cmds = CLI_CMDS.map(c => {
                    if ("alias" in c) {
                        const alias = Array.isArray(c.alias) ? c.alias.join(" ") : c.alias;
                        return fmtCmd([c.name, `An alias for ${COMMAND_SIGIL}${alias}`]);
                    }
                    if (!c.desc) return;

                    /** @type {[string, string][]} */
                    const strs = (typeof c.desc === "string" ? [[c.name, c.desc]] : c.desc);
                    return strs.map(str => fmtCmd(str)).join("\n");
                }).filter(c => !!c).join("\n");
                const vars = Object.entries(CLI_VARS).map(([name, v]) => {
                    return fmtLine(VARIABLE_SIGIL, name, v.desc);
                }).join("\n");
                const msg = `Screeps improved console history: version ${SICH_VERSION}\n` +
                    `Available commands:\n${cmds}\n` +
                    `Available variables (substituted into game console commands):\n${vars}\n` +
                    `Shard logs are colored; use the funnel button on the console toolbar to hide shards.`;
                appendConsoleMessage(msg);
            }
        },
        {
            name: "history",
            desc: [
                ["history", "Show the saved history"],
                ["history [cmdId]", "Execute a previous entry from it"],
                ["history clear", "Clear the history"],
                ["history size [num]", "Set the size of the saved history"],
            ],
            run: (args) => {
                const history = loadHistory();
                if (!args.length) {
                    const msg = `Command history (${history.length} entries):\n` +
                        history.map((h, idx) => ` - ${idx}: ${h}`).join("\n");
                    appendConsoleMessage(msg);
                    return;
                }
                if (args[0] === "clear") {
                    clearHistory();
                    appendConsoleMessage(`History cleared`, true);
                    return;
                }
                if (args[0] === "size") {
                    if (args[1] === undefined) {
                        appendConsoleMessage(`Current history size is ${getHistorySize()}`);
                        return;
                    }
                    const size = parseInt(args[1]);
                    if (size === null) {
                        appendConsoleMessage(`Invalid size argument!`, true);
                        return;
                    }
                    ScreepsAdapter.setSetting(HISTORY_SIZE_KEY, size);
                    appendConsoleMessage(`Set history size to ${size}`);
                    saveHistory(loadHistory()); // Roundabout way of enforcing the new size
                    return;
                }
                const cmdIdx = parseInt(args[0]) ?? -1;
                if (cmdIdx < 0 || cmdIdx >= history.length) {
                    appendConsoleMessage(`Command index ${cmdIdx} is out of bounds!`, true);
                    return;
                }
                const cmd = history[cmdIdx];
                appendConsoleMessage(`Executing "${cmd}"`);
                executeCommand(cmd);
            },
        },
        {
            name: "console",
            desc: [
                ["console size [num]", "Set how many console messages to keep"],
            ],
            run: (args) => {
                if (!args.length || args[0] === "size") {
                    if (args[0] === "size" && args[1] !== undefined) {
                        const size = parseInt(args[1]);
                        if (size === null || size < 1) {
                            appendConsoleMessage(`Invalid size argument!`, true);
                            return;
                        }
                        ScreepsAdapter.setSetting(CONSOLE_SIZE_KEY, size);
                        applyConsoleSize();
                        appendConsoleMessage(`Set console size to ${size}`);
                        return;
                    }
                    appendConsoleMessage(`Current console size is ${getConsoleSize()}`);
                    return;
                }
                appendConsoleMessage(`Unknown console command: ${COMMAND_SIGIL}console ${args[0]}`, true);
            },
        },
        {
            name: "map",
            desc: "Change the view to the map",
            run: () => {
                getCurrentRoom().goToMap();
            },
        },
        {
            name: "navigate",
            desc: [
                ["navigate left|right|bottom|top", "Navigate in the given direction"],
                ["navigate <roomName>", "Navigate to the given room name"],
                ["navigate <x>,<y>", "Navigate from the current room based on an offset"],
                ["navigate back", "Navigate back to the previous room"],
            ],
            run: (args) => {
                const dirArg = args[0];
                if (!dirArg) {
                    appendConsoleMessage(`Missing argument for direction!`, true);
                    return;
                }

                // @navigate offX, offY
                if (args.length === 2) {
                    const [offX, offY] = [Number.parseInt(args[0], 10), Number.parseInt(args[1], 10)];
                    if (isNaN(offX) || isNaN(offY)) {
                        appendConsoleMessage(`Invalid offset ${args}; both must be integers!`, true);
                        return;
                    }
                    const [roomX, roomY] = ScreepsAdapter.MapUtils.roomNameToXY(getCurrentRoom().roomName);
                    const newRoom = ScreepsAdapter.MapUtils.getRoomNameFromXY(roomX + offX, roomY + offY);
                    if (!goToRoomName(newRoom)) {
                        appendConsoleMessage(`Invalid room name ${newRoom} from offsets!`, true);
                        return;
                    }
                    return;
                }

                if (dirArg === "back") {
                    const roomHistory = loadRoomHistory();
                    const targetRoom = roomHistory.pop();
                    console.warn("Navigating back to", targetRoom);
                    if (!targetRoom) {
                        appendConsoleMessage(`No room saved in room history!`, true);
                        return;
                    }
                    saveRoomHistory(roomHistory);
                    if (!goToRoom(targetRoom)) {
                        appendConsoleMessage(`Invalid room ${JSON.stringify(targetRoom)} from history!`, true);
                        return;
                    }
                    return;
                }

                // @navigate E5N5
                if (goToRoomName(dirArg)) return;

                // @navigate $dir
                /** @type {Record<string, string[]>} */
                const dirs = {
                    left:   ["left",   "west"],
                    right:  ["right",  "east"],
                    bottom: ["bottom", "south", "down"],
                    top:    ["top",    "north", "up"  ],
                }
                let dir;
                for (const keyDir in dirs) {
                    const alias = dirs[keyDir].find(aliasDir => dirArg === aliasDir || dirArg[0] === aliasDir[0]);
                    if (alias) {
                        dir = keyDir;
                        break;
                    }
                }
                console.warn(`navigate: arg: "${dirArg}", dir: ${dir}`);
                if (!dir) {
                    appendConsoleMessage(`Unknown direction "${args[0]}"!`, true);
                    return;
                }
                getCurrentRoom().switchRoom(dir);
            },
        },
        {
            name: "n",
            alias: "navigate",
        },
        {
            name: "b",
            alias: ["navigate", "back"],
        },
        {
            name: "replay",
            desc: "Open the replay view",
            run: () => {
                getCurrentRoom().goToHistory();
            }
        },
    ];

    function loadHistory() {
        const history = /** @type {string[]} */ (ScreepsAdapter.getSetting(HISTORY_STORAGE_KEY, []));
        console.warn(`History loaded, ${history.length} entries found`);
        return history;
    }
    window.loadHistory = loadHistory;

    /**
     * @param {string[]} history
     */
    function saveHistory(history) {
        console.warn(`Saving history`, history);
        ScreepsAdapter.setSetting(HISTORY_STORAGE_KEY, history);
    }

    function clearHistory() {
        historyIdx = -1;
        buffer = "";
        historyPrefix = "";
        saveHistory([]);
        console.warn(`History cleared`);
    }
    window.clearHistory = clearHistory;

    const DEFAULT_HISTORY_SIZE = 100.
    function getHistorySize() {
        const size = ScreepsAdapter.getSetting(HISTORY_SIZE_KEY);
        if (size === null || size === undefined) return DEFAULT_HISTORY_SIZE;
        return parseInt(size) ?? DEFAULT_HISTORY_SIZE;
    }

    function getCurrentRoom() {
        return angular.element(".room.ng-scope").scope().Room;
    }

    function selectedObject() {
        const obj = getCurrentRoom().selectedObject;
        if (!obj) throw new Error("No object selected!");
        return obj;
    }

    /** @type {RoomHistoryEntry[]} */
    const roomHistory = [];
    function loadRoomHistory() {
        return roomHistory;
    }
    window.loadRoomHistory = loadRoomHistory;

    /**
     * @param {RoomHistoryEntry[]} history
     */
    function saveRoomHistory(history) {
        console.warn(`Saving room history`, history);
        // roomHistory.splice(0, roomHistory.length, ...history);
    }

    function clearRoomHistory() {
        roomHistory.splice(0, roomHistory.length);
        console.warn(`Room history cleared`);
    }
    window.clearRoomHistory = clearRoomHistory;

    const DEFAULT_ROOM_HISTORY_SIZE = 100;
    function getRoomHistorySize() {
        const size = ScreepsAdapter.getSetting(NAVIGATION_SIZE_KEY);
        if (size === null || size === undefined) return DEFAULT_ROOM_HISTORY_SIZE;
        return parseInt(size) ?? DEFAULT_ROOM_HISTORY_SIZE;
    }

    function trackRoomNavigation() {
        const currentRoom = /** @type {RoomHistoryEntry} */ (angular.element(document.body).injector().get("$routeParams"));
        console.warn(currentRoom);
        if (!currentRoom.shard || !currentRoom.room) return;

        currentRoom.server = window.location.host;

        const roomHistory = loadRoomHistory();
        const dup = roomHistory.findIndex(h => h.server === currentRoom.server && h.room === currentRoom.room && h.shard === currentRoom.shard);
        if (dup !== -1) {
            roomHistory.splice(dup, 1);
        }
        roomHistory.push({ ...currentRoom });
        while (roomHistory.length > getRoomHistorySize())
            roomHistory.pop();
        console.warn(`Navigated to room ${JSON.stringify(currentRoom)}, navigation stack: ${JSON.stringify(roomHistory)}`);
        saveRoomHistory(roomHistory);
    }

    const DEFAULT_CONSOLE_SIZE = 250;
    let consoleCapStarted = false;
    /** @type {Record<string, ConsoleLogMessage[]>} */
    const consoleShadow = {};

    function getConsoleSize() {
        const size = ScreepsAdapter.getSetting(CONSOLE_SIZE_KEY);
        if (size === null || size === undefined) return DEFAULT_CONSOLE_SIZE;
        const parsed = parseInt(size);
        if (parsed === null || parsed < 1) return DEFAULT_CONSOLE_SIZE;
        return parsed;
    }

    /**
     * @param {string} userId
     * @returns {ConsoleLogMessage[]}
     */
    function shadowFor(userId) {
        if (!consoleShadow[userId]) {
            consoleShadow[userId] = (ScreepsAdapter.Console.messages[userId] ?? []).slice();
        }
        return consoleShadow[userId];
    }

    /**
     * @param {string} userId
     */
    function publishShadow(userId) {
        const cap = getConsoleSize();
        let shadow = shadowFor(userId);
        if (shadow.length > cap) {
            shadow = shadow.slice(-cap);
            consoleShadow[userId] = shadow;
        }
        ScreepsAdapter.Console.messages[userId] = shadow.slice();
    }

    function applyConsoleSize() {
        const userId = ScreepsAdapter.User?._id;
        if (!userId) return;
        publishShadow(userId);
    }

    /**
     * @param {ConsoleLogMessage} message
     * @param {string} userId
     */
    function pushShadowMessage(message, userId) {
        shadowFor(userId).push(message);
        publishShadow(userId);
    }

    /**
     * Rebuild the same message objects the official Console factory would add.
     * @param {ConsoleUpdateEvent} update
     * @returns {ConsoleLogMessage[]}
     */
    function messagesFromConsoleUpdate(update) {
        if (update.error) {
            return [{
                date: new Date(),
                shard: update.shard,
                text: update.error.replace(/\n/g, "<br>"),
                error: true,
            }];
        }
        const logs = (update.messages?.log ?? []).map((text) => ({
            date: new Date(),
            shard: update.shard,
            text: text.replace(/\n/g, "<br>"),
            error: false,
        }));
        const results = (update.messages?.results ?? []).map((text) => ({
            date: new Date(),
            shard: update.shard,
            text: text.replace(/\n/g, "<br>"),
            error: false,
            in: true,
        }));
        return logs.concat(results);
    }

    /**
     * The official factory slices to 100 after every packet. Keep a longer
     * shadow buffer and write it back so the pane can show more than that.
     * @param {ConsoleUpdateEvent} update
     */
    function onConsoleCapUpdate(update) {
        const gameConsole = ScreepsAdapter.Console;
        if (!gameConsole.enabled) return;
        const userId = update.userId || ScreepsAdapter.User?._id;
        if (!userId) return;
        // The client factory already applied this packet. If we have not seen
        // this user yet, take that buffer instead of appending the packet twice.
        if (!consoleShadow[userId]) {
            consoleShadow[userId] = (gameConsole.messages[userId] ?? []).slice();
            publishShadow(userId);
            return;
        }
        for (const message of messagesFromConsoleUpdate(update)) {
            shadowFor(userId).push(message);
        }
        publishShadow(userId);
    }

    function startConsoleCap() {
        if (consoleCapStarted) return;
        consoleCapStarted = true;
        const userId = ScreepsAdapter.User?._id;
        if (userId) {
            consoleShadow[userId] = (ScreepsAdapter.Console.messages[userId] ?? []).slice();
        }
        hookConsoleClear();
        ScreepsAdapter.Connection.onConsoleUpdate(onConsoleCapUpdate);
    }

    /**
     * Escape text so it can be shown in the console's trusted-HTML renderer.
     * @param {string} str
     */
    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
    }

    /**
     * @param {string} msg
     * @param {boolean} [error=false]
     * @returns
     */
    function appendConsoleMessage(msg, error = false) {
        const console = ScreepsAdapter.Console;
        const userId = ScreepsAdapter.User._id;
        console.messages[userId] ??= [];
        if (!console.enabled) return;
        pushShadowMessage({
            // date: new Date(),
            // shard: getCurrentRoom().shardName,
            text: msg.replace(/\n/g, "<br>"),
            error,
        }, userId);
    }

    /**
     * Official sendCommand pushes `{ out: true }` before sending. The history
     * override skipped that, so typed commands never appeared in the log.
     * @param {string} line
     */
    function appendOutgoingCommand(line) {
        const console = ScreepsAdapter.Console;
        const userId = ScreepsAdapter.User._id;
        console.messages[userId] ??= [];
        pushShadowMessage({
            text: escapeHtml(line),
            out: true,
            error: false,
        }, userId);
    }

    const Range = ace.require("ace/range").Range;

    /**
     * @param {number} start
     * @param {number} end
     */
    function addMarker(start, end) {
        console.warn(`addMarker: ${start}-${end}`);
        const aceEditor = ace.edit(/** @type {HTMLElement} */ (angular.element(".ace_editor")[1]))
        aceEditor.getSession().addMarker(new Range(1, start, 1, end), "subst-error-highlight", "text", true);
    }

    function clearMarkers() {
        const aceEditor = ace.edit(/** @type {HTMLElement} */ (angular.element(".ace_editor")[1]))
        const session = aceEditor.getSession();
        const markers = session.getMarkers(true);
        for (const markerId in markers) {
            if (markers[markerId].clazz === "subst-error-highlight") {
                session.removeMarker(Number(markerId));
            }
        }
        console.warn(`clearMarkers`);
    }

    /**
     * @param {string} line
     * @returns
     */
    function substituteVariables(line) {
        let hasError = false;
        for (const v in CLI_VARS) {
            const regex = new RegExp(`(?<![\w\"'])${VARIABLE_SIGIL}${v}(?![\w\"])`, "g")
            try {
                let replacement = CLI_VARS[v].get();
                line = line.replaceAll(regex, replacement);
            } catch {
                for (const match of [...line.matchAll(regex)]) {
                    addMarker(match.index, match.index + match[0].length);
                    hasError = true
                }
            }
        }
        if (hasError) {
            throw new Error("Substitution error");
        }
        console.warn(`final line: ${line}`);
        return line;
    }

    /**
     * @param {string} name
     * @param {string[]} args
     */
    function getCommand(name, args) {
        const cmd = CLI_CMDS.find(c => c.name === name);
        if (!cmd) return null;
        if ("alias" in cmd) {
            if (Array.isArray(cmd.alias)) {
                args.unshift(cmd.alias[1]);
                return getCommand(cmd.alias[0], []);
            }
            return getCommand(cmd.alias, []);

        }
        return cmd;
    }

    /**
     * @param {string} line
     */
    function parseCommand(line) {
        let [cmdName, ...args] = line.split(" ");
        if (!cmdName.startsWith(COMMAND_SIGIL)) return false;
        cmdName = cmdName.slice(1);
        const cmd = getCommand(cmdName, args);
        if (!cmd) {
            appendConsoleMessage(`Unknown console command: ${COMMAND_SIGIL}${cmdName}`, true);
            return true;
        }
        cmd.run(args);
        return true;
    }

    /**
     * @param {string} line
     */
    function executeCommand(line) {
        line = line.replace(/\r?\n/g, " ").trim();
        if (!line.length) return;
        console.warn(`Executing "${line}"`);
        const beforeLast = consoleMessages().at(-1) ?? null;
        if (parseCommand(line)) {
            rememberLocalCommandResult(beforeLast);
            return;
        }

        // Is an actual console command for the game
        // We substitute first then add to the history so we don't add an erroring command to the history
        const realLine = substituteVariables(line);
        appendCommand(line);
        const userId = ScreepsAdapter.User._id;
        ScreepsAdapter.runInNgZone(() => {
            appendOutgoingCommand(line);
        });
        ScreepsAdapter.Connection.sendConsoleCommand(realLine, userId);
    }

    /**
     * @param {string} line
     */
    function appendCommand(line) {
        console.warn(`appending command: ${line}`);
        const history = loadHistory();

        // If same as a saved line, yank it so it moves to the top of the stack
        const dupIdx = history.findIndex(l => l === line);
        if (dupIdx !== -1) {
            console.warn(`Found dup at #${dupIdx}, removing…`);
            history.splice(dupIdx, 1);
        }

        console.warn(`Adding "${line}" to the history`);
        history.unshift(line);
        if (history.length > getHistorySize()) console.warn(`Too many entries ${history.length - getHistorySize()}, pruning…`);
        while (history.length > getHistorySize())
            history.pop();

        saveHistory(history);
        historyIdx = -1; // Put us back down at the top of the stack
        historyPrefix = "";
        buffer = "";
    }

    /** @type {NodeJS.Timeout} */
    let timer;
    const setupConsoleHistory = () => {
        const consoleEl = document.querySelector(".console.ng-scope"); // "Top.Game.Console"
        if (!consoleEl) {
            timer = setTimeout(setupConsoleHistory, 500);
            return
        }
        const consoleScope = angular.element(consoleEl).scope();
        const gameConsole = consoleScope.Console;

        // Stop us from overriding multiple times
        if (gameConsole.extendedHistory) {
            return;
        }
        gameConsole.extendedHistory = true;

        // Room/view changes recreate the console, but this browse state lives
        // across those setups. Start from the draft line again.
        historyIdx = -1;
        buffer = "";
        historyPrefix = "";

        const aceEditor = ace.edit(/** @type {HTMLElement} */ (angular.element(".ace_editor")[1]))

        // Snippets have a tendency to activate in the middle of other things
        // @ts-expect-error
        aceEditor.$enableSnippets = false;

        /**
         * Move the caret to the end of the console input.
         * ui-ace reapplies the ng-model with `session.setValue`, which forces
         * the selection back to column 0 after the change event.
         */
        function placeCaretAtEnd() {
            aceEditor.navigateFileEnd();
            aceEditor.renderer.scrollCursorIntoView();
        }

        /** Non-zero while a history recall is writing the editor, so that write is not treated as an edit. */
        let historyApply = 0;
        /** @type {string | null} Line last loaded from history or the draft. */
        let shownEntry = null;

        aceEditor.session.on("change", () => {
            if (historyApply !== 0 || historyIdx === -1) return;
            // ui-ace may set the same text again after our write; that is not an edit.
            if (aceEditor.getValue() === shownEntry) return;
            historyIdx = -1;
            historyPrefix = "";
            shownEntry = null;
        });

        /**
         * @param {string} text
         */
        function setConsoleLine(text) {
            const apply = ++historyApply;
            shownEntry = text;
            gameConsole.command = text;
            aceEditor.setValue(text, 1);
            placeCaretAtEnd();
            setTimeout(() => {
                placeCaretAtEnd();
                if (historyApply === apply) historyApply = 0;
            }, 0);
        }

        /**
         * Keep the Ace input and Console.command in sync. ui-ace reapplies the
         * ng-model after a digest; a stale command would restore the line that
         * was just executed and make the next Up look like a no-op.
         * @param {string} text
         */
        function writeConsoleInput(text) {
            gameConsole.command = text;
            setConsoleLine(text);
        }

        /**
         * If the editor is no longer showing the history entry we think we are
         * on, treat the current text as a fresh draft.
         * @param {string[]} history
         * @param {string} value
         */
        function syncHistoryCursor(history, value) {
            if (historyIdx === -1) return;
            if (value === history[historyIdx]) return;
            historyIdx = -1;
            historyPrefix = "";
            shownEntry = null;
        }

        /** Brief flash when Up/Down cannot move further through history, like a shell bell. */
        function flashConsoleBell() {
            const el = /** @type {HTMLElement} */ (aceEditor.container.closest("form.console-input") || aceEditor.container);
            el.classList.remove("sich-history-bell");
            void el.offsetWidth;
            el.classList.add("sich-history-bell");
        }

        gameConsole.sendCommand = function() {
            let line = aceEditor.getValue();
            executeCommand(line);
            historyIdx = -1;
            historyPrefix = "";
            buffer = "";
            writeConsoleInput("");
        }

        const _keydown = gameConsole.keydown;
        /** @param {KeyboardEvent} e */
        gameConsole.keydown = function(e) {
            console.warn(`keydown:`, e);
            if (e.keyCode === 38 || e.keyCode === 40) {
                clearMarkers();
                const isPrev = e.keyCode === 38;
                const history = loadHistory();
                if (!history.length) {
                    flashConsoleBell();
                    return;
                }

                const value = aceEditor.getValue();
                syncHistoryCursor(history, value);
                const lastIdx = historyIdx;
                if (isPrev && lastIdx === -1) {
                    // We're leaving the "editing" entry; save that
                    console.warn("saving buffer");
                    buffer = value;
                    // A leftover Enter newline is not a real draft; trim so it
                    // does not become a prefix that matches nothing.
                    historyPrefix = buffer.trim();
                    if (!historyPrefix) buffer = "";
                }

                const next = nextHistoryIndex(history, historyIdx, isPrev ? 1 : -1, historyPrefix);
                if (next === null) {
                    if (!isPrev && historyIdx !== -1) {
                        // We're entering the "editing" entry; load it
                        console.warn("restoring buffer");
                        historyIdx = -1;
                        setConsoleLine(buffer);
                    } else {
                        flashConsoleBell();
                        console.warn(`no history match for "${historyPrefix}"`);
                    }
                    return;
                }

                historyIdx = next;
                const entry = history[historyIdx];
                console.warn(`history entry #${historyIdx}: ${entry ?? "<typing>"}`);
                if (entry !== undefined) setConsoleLine(entry);
                return;
            } else if (e.keyCode === 13) {
                this.sendCommand();
                aceEditor.setValue("");
                clearMarkers();
                return;
            }
            _keydown.call(this, e); // Let the game do its thing
        }
        clearTimeout(timer);
    };

    const FILTER_SETTING = "console.shardFilter";
    const HIDDEN_CLASS = "console-shard-hidden";
    const FILTER_ROOT_CLASS = "console-shard-filter";

    /** @type {Map<string, string>} */
    const colorCache = new Map();
    /** @type {Set<string>} */
    const knownShards = new Set();
    /** @type {Set<string>} */
    let disabledShards = new Set();

    let looping = false;
    let pendingLoop = false;
    let menuOpen = false;
    let shardConsoleStarted = false;
    /** @type {HTMLElement | null} */
    let observedList = null;
    /** @type {MutationObserver | null} */
    let listObserver = null;

    /**
     * Takes a string of the form #rgb or #rrggbb and splits it into its components
     * @param {string} h
     * @returns {RGBColor}
     */
    function convertHexToRGB(h) {
        let r = 0, g = 0, b = 0;

        if (h.length === 4) {
            r = Number.parseInt(h[1] + h[1], 16);
            g = Number.parseInt(h[2] + h[2], 16);
            b = Number.parseInt(h[3] + h[3], 16);
        } else if (h.length === 7) {
            r = Number.parseInt(h[1] + h[2], 16);
            g = Number.parseInt(h[3] + h[4], 16);
            b = Number.parseInt(h[5] + h[6], 16);
        }
        return [+r, +g, +b];
    }

    /**
     * @param {number} r
     * @param {number} g
     * @param {number} b
     * @returns
     */
    function convertRGBToHex(r, g, b) {
        return "#"
            + (+r).toString(16).padStart(2, "0")
            + (+g).toString(16).padStart(2, "0")
            + (+b).toString(16).padStart(2, "0");
    }

    /**
     * @param {number} r
     * @param {number} g
     * @param {number} b
     * @returns {HSLColor}
     */
    function convertRGBToHSL(r,g,b) {
        // Make r, g, and b fractions of 1
        r /= 255;
        g /= 255;
        b /= 255;

        // Find greatest and smallest channel values
        let cmin = Math.min(r,g,b),
            cmax = Math.max(r,g,b),
            delta = cmax - cmin,
            h = 0,
            s = 0,
            l = 0;

        // Calculate hue
        if (delta === 0) {
            // No difference
            h = 0;
        } else if (cmax === r) {
            // Red is max
            h = ((g - b) / delta) % 6;
        } else if (cmax === g) {
            // Green is max
            h = (b - r) / delta + 2;
        } else {
            // Blue is max
            h = (r - g) / delta + 4;
        }

        h = Math.round(h * 60);

        // Make negative hues positive behind 360°
        if (h < 0) {
            h += 360;
        }
        // Calculate lightness
        l = (cmax + cmin) / 2;

        // Calculate saturation
        s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));

        // Multiply l and s by 100
        s = +(s * 100).toFixed(1);
        l = +(l * 100).toFixed(1);

        return [h, s, l];
    }

    /**
     * @param {number} h
     * @param {number} s
     * @param {number} l
     * @returns {RGBColor}
     */
    function convertHSLToRGB(h,s,l) {
        // Must be fractions of 1
        s /= 100;
        l /= 100;

        // Must be within [0..360[
        h = Math.abs(h % 360);

        let c = (1 - Math.abs(2 * l - 1)) * s,
            x = c * (1 - Math.abs((h / 60) % 2 - 1)),
            m = l - c / 2,
            r = 0,
            g = 0,
            b = 0;

        if (0 <= h && h < 60) {
            r = c; g = x; b = 0;
        } else if (60 <= h && h < 120) {
            r = x; g = c; b = 0;
        } else if (120 <= h && h < 180) {
            r = 0; g = c; b = x;
        } else if (180 <= h && h < 240) {
            r = 0; g = x; b = c;
        } else if (240 <= h && h < 300) {
            r = x; g = 0; b = c;
        } else if (300 <= h && h < 360) {
            r = c; g = 0; b = x;
        }
        r = Math.round((r + m) * 255);
        g = Math.round((g + m) * 255);
        b = Math.round((b + m) * 255);

        return [r, g, b];
    }

    /**
     * @param {string} message
     * @returns
     */
    async function digestMessage(message) {
        const msgUint8 = new TextEncoder().encode(message); // encode as (utf-8) Uint8Array
        const hashBuffer = await crypto.subtle.digest("SHA-256", msgUint8); // hash the message
        const hashArray = Array.from(new Uint8Array(hashBuffer)); // convert buffer to byte array
        const hashHex = hashArray
            .map((b) => b.toString(16).padStart(2, "0"))
            .join(""); // convert bytes to hex string
        return hashHex;
    }

    /**
     * Returns a hash code for a string.
     * (Compatible to Java's String.hashCode())
     *
     * The hash code for a string object is computed as
     *     s[0]*31^(n-1) + s[1]*31^(n-2) + ... + s[n-1]
     * using number arithmetic, where s[i] is the i th character
     * of the given string, n is the length of the string,
     * and ^ indicates exponentiation.
     * (The hash value of the empty string is zero.)
     *
     * @param {string} s a string
     * @return {number} a hash code value for the given string.
     */
    function hashCode(s) {
        let h = 0, l = s.length, i = 0;
        if (l > 0) {
            while (i < l) {
                h = (h << 5) - h + s.charCodeAt(i++) | 0;
            }
        }
        return h;
    }

    /**
     * Get a color from a shard name
     * @param {string} shardName
     */
    async function colorForShard(shardName) {
        const cached = colorCache.get(shardName);
        if (cached) {
            return cached;
        }

        // Default background color
        const baseColor = "#2b2b2b";

        // Get an unique random hash from the shard name
        const digest = await digestMessage(shardName);
        const hash = hashCode(digest);

        // Rotate the base color around the color space
        let rgb = convertHexToRGB(baseColor);
        let hsl = convertRGBToHSL(...rgb);
        hsl[0] += hash;
        hsl[1] = 7;
        rgb = convertHSLToRGB(...hsl);
        const color = convertRGBToHex(...rgb);

        colorCache.set(shardName, color);
        return color;//colors[shardName] ?? baseColor;
    }

    /**
     * Brighten a shard color so it stays readable as menu text.
     * @param {string} shardName
     */
    async function accentForShard(shardName) {
        const hsl = convertRGBToHSL(...convertHexToRGB(await colorForShard(shardName)));
        hsl[1] = 45;
        hsl[2] = 72;
        return convertRGBToHex(...convertHSLToRGB(...hsl));
    }

    function loadDisabledShards() {
        const stored = ScreepsAdapter.getSetting(FILTER_SETTING, /** @type {ConsoleShardFilterSetting} */ ({ disabled: [] }));
        const disabled = Array.isArray(stored?.disabled) ? stored.disabled : [];
        disabledShards = new Set(disabled.filter((name) => typeof name === "string"));
    }

    function saveDisabledShards() {
        ScreepsAdapter.setSetting(FILTER_SETTING, { disabled: [...disabledShards].sort(compareShardNames) });
    }

    /**
     * @param {string} a
     * @param {string} b
     */
    function compareShardNames(a, b) {
        const na = /^shard(\d+)$/.exec(a);
        const nb = /^shard(\d+)$/.exec(b);
        if (na && nb) {
            return Number(na[1]) - Number(nb[1]);
        }
        return a.localeCompare(b);
    }

    /**
     * @param {HTMLElement} msg
     * @returns {string | undefined}
     */
    function shardNameFromMessage(msg) {
        const shardElm = /** @type {HTMLElement | undefined} */ (msg.getElementsByClassName("shard")[0]);
        return shardElm?.innerText.match(/^\[(.*)\]$/)?.[1];
    }

    function collectAssignedShards() {
        try {
            const scope = angular.element(document.body).scope();
            const me = scope?.Me?.();
            const cpuShard = me?.cpuShard;
            if (!cpuShard || typeof cpuShard !== "object") {
                return;
            }
            for (const name of Object.keys(cpuShard)) {
                knownShards.add(name);
            }
        } catch {
            // Angular is not ready yet.
        }
    }

    /**
     * @param {string} shardName
     */
    function shardEnabled(shardName) {
        return !disabledShards.has(shardName);
    }

    function filterIsActive() {
        for (const name of knownShards) {
            if (disabledShards.has(name)) {
                return true;
            }
        }
        return disabledShards.size > 0;
    }

    function allShardsEnabled() {
        for (const name of knownShards) {
            if (disabledShards.has(name)) {
                return false;
            }
        }
        return true;
    }

    /**
     * @param {boolean} enabled
     * @param {string} shardName
     */
    function setShardEnabled(shardName, enabled) {
        if (enabled) {
            disabledShards.delete(shardName);
        } else {
            disabledShards.add(shardName);
        }
        saveDisabledShards();
        void loop();
        refreshFilterUi();
    }

    /**
     * Enable only one shard and hide the rest.
     * @param {string} shardName
     */
    function focusShard(shardName) {
        disabledShards = new Set([...knownShards].filter((name) => name !== shardName));
        saveDisabledShards();
        void loop();
        refreshFilterUi();
    }

    /**
     * @param {boolean} enabled
     */
    function setAllShardsEnabled(enabled) {
        if (enabled) {
            disabledShards.clear();
        } else {
            for (const name of knownShards) {
                disabledShards.add(name);
            }
        }
        saveDisabledShards();
        void loop();
        refreshFilterUi();
    }

    function installStyles() {
        if (document.getElementById("console-shard-filter-style")) {
            return;
        }
        const style = document.createElement("style");
        style.id = "console-shard-filter-style";
        style.textContent = `
            section.console .console-message.${HIDDEN_CLASS} {
                display: none !important;
            }
            section.console .console-controls .${FILTER_ROOT_CLASS} {
                position: relative;
            }
            section.console .console-controls .${FILTER_ROOT_CLASS}.is-active i {
                color: #ffc107;
            }
            .console-shard-filter-menu {
                position: fixed;
                z-index: 1000;
                min-width: 140px;
                max-height: calc(100vh - 8px);
                overflow-y: auto;
                padding: 6px 0;
                background: #2b2b2b;
                border: 1px solid #555;
                box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
                color: #ccc;
                font: 12px Monaco, Menlo, "Ubuntu Mono", Consolas, source-code-pro, monospace;
            }
            .console-shard-filter-menu[hidden] {
                display: none;
            }
            .console-shard-filter-menu .console-shard-filter-title {
                padding: 2px 10px 6px;
                color: #999;
                font-size: 10px;
                text-transform: uppercase;
            }
            .console-shard-filter-menu label {
                display: flex;
                align-items: center;
                gap: 6px;
                margin: 0;
                padding: 3px 10px;
                cursor: pointer;
                font-weight: normal;
            }
            .console-shard-filter-menu label:hover {
                background: #3b3e40;
            }
            .console-shard-filter-menu .console-shard-filter-empty {
                padding: 3px 10px 6px;
                color: #777;
            }
            .console-shard-filter-menu .console-shard-filter-all {
                border-bottom: 1px solid #444;
                margin-bottom: 4px;
                padding-bottom: 6px;
            }
        `;
        document.head.append(style);
    }

    function installLastCommandStyles() {
        let style = document.getElementById("sich-last-command-style");
        if (!(style instanceof HTMLStyleElement)) {
            style = document.createElement("style");
            style.id = "sich-last-command-style";
            document.head.append(style);
        }
        style.textContent = `
            section.console .sich-last-command {
                position: absolute;
                left: 35px;
                right: 0;
                z-index: 2;
                display: flex;
                align-items: flex-start;
                gap: 6px;
                width: auto;
                margin: 0;
                padding: 3px 8px 3px 5px;
                border: 0;
                border-top: 1px solid #222;
                background: #323232;
                color: #ccc;
                font: 12px Monaco, Menlo, "Ubuntu Mono", Consolas, source-code-pro, monospace;
                text-align: left;
                cursor: pointer;
            }
            section.console .sich-last-command.is-error {
                color: #e79da7;
            }
            section.console .sich-last-command[hidden] {
                display: none;
            }
            section.console .sich-last-command .fa {
                font-size: 8px;
                color: #777;
            }
            section.console .sich-last-command-dismiss {
                display: flex;
                align-items: center;
                justify-content: center;
                flex: 0 0 auto;
                margin: 2px 0 0;
                padding: 2px 3px;
                border: 0;
                background: transparent;
                color: inherit;
                cursor: pointer;
            }
            section.console .sich-last-command-dismiss:hover .fa {
                color: #ccc;
            }
            section.console .sich-last-command span {
                flex: 1 1 auto;
                min-width: 0;
                max-height: 10em;
                overflow: auto;
                white-space: pre-wrap;
            }
        `;
        document.head.append(style);
    }

    /**
     * @returns {HTMLElement | null}
     */
    function filterButton() {
        return document.querySelector(`.console-controls .${FILTER_ROOT_CLASS}`);
    }

    /**
     * @returns {HTMLElement | null}
     */
    function filterMenu() {
        return document.querySelector(".console-shard-filter-menu");
    }

    function closeMenu() {
        menuOpen = false;
        const menu = filterMenu();
        if (menu) {
            menu.hidden = true;
        }
        filterButton()?.classList.remove("is-open");
    }

    function positionMenu() {
        const button = filterButton();
        const menu = filterMenu();
        if (!button || !menu || menu.hidden) {
            return;
        }
        const rect = button.getBoundingClientRect();
        const margin = 4;
        menu.style.left = `${Math.round(rect.right + margin)}px`;
        const height = menu.getBoundingClientRect().height;
        let top = rect.top;
        if (top + height > window.innerHeight - margin) {
            top = window.innerHeight - margin - height;
        }
        if (top < margin) {
            top = margin;
        }
        menu.style.top = `${Math.round(top)}px`;
    }

    async function refreshFilterUi() {
        const button = filterButton();
        if (button) {
            button.classList.toggle("is-active", filterIsActive());
            button.title = filterIsActive() ? "Filter shards (active)" : "Filter shards";
        }

        const menu = filterMenu();
        if (!menu) {
            return;
        }

        const shards = [...knownShards].sort(compareShardNames);
        const list = menu.querySelector(".console-shard-filter-list");
        if (!list) {
            return;
        }

        const current = [...list.querySelectorAll("input[data-shard]")].map((input) => /** @type {HTMLInputElement} */ (input).dataset.shard).join("\0");
        const next = shards.join("\0");
        if (current !== next) {
            list.replaceChildren();
            if (!shards.length) {
                const empty = document.createElement("div");
                empty.className = "console-shard-filter-empty";
                empty.textContent = "No shards yet";
                list.append(empty);
            }
            for (const shardName of shards) {
                const label = document.createElement("label");
                const checkbox = document.createElement("input");
                checkbox.type = "checkbox";
                checkbox.dataset.shard = shardName;
                let altClick = false;
                checkbox.addEventListener("click", (event) => {
                    altClick = event.altKey;
                });
                checkbox.addEventListener("change", () => {
                    if (altClick) {
                        altClick = false;
                        focusShard(shardName);
                        return;
                    }
                    setShardEnabled(shardName, checkbox.checked);
                });
                const name = document.createElement("span");
                name.className = "console-shard-filter-name";
                name.textContent = shardName;
                label.append(checkbox, name);
                list.append(label);
            }
        }

        for (const input of list.querySelectorAll("input[data-shard]")) {
            const checkbox = /** @type {HTMLInputElement} */ (input);
            const shardName = checkbox.dataset.shard;
            if (!shardName) {
                continue;
            }
            checkbox.checked = shardEnabled(shardName);
            const name = checkbox.parentElement?.querySelector(".console-shard-filter-name");
            if (name instanceof HTMLElement) {
                name.style.color = await accentForShard(shardName);
            }
        }

        const allCheckbox = menu.querySelector(".console-shard-filter-all input");
        if (allCheckbox instanceof HTMLInputElement) {
            allCheckbox.checked = allShardsEnabled();
        }

        positionMenu();
    }

    function ensureFilterUi() {
        const controls = document.querySelector(".console-controls");
        if (!controls) {
            closeMenu();
            return;
        }

        if (!controls.querySelector(`.${FILTER_ROOT_CLASS}`)) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = `md-primary md-hue-1 md-button md-ink-ripple ${FILTER_ROOT_CLASS}`;
            button.title = "Filter shards";
            button.innerHTML = `<i class="fa fa-filter"></i>`;
            button.addEventListener("click", (event) => {
                event.preventDefault();
                event.stopPropagation();
                menuOpen = !menuOpen;
                const menu = filterMenu();
                if (!menu) {
                    return;
                }
                menu.hidden = !menuOpen;
                button.classList.toggle("is-open", menuOpen);
                if (menuOpen) {
                    void refreshFilterUi();
                }
            });
            controls.append(button);
        }

        if (!filterMenu()) {
            const menu = document.createElement("div");
            menu.className = "console-shard-filter-menu";
            menu.hidden = true;
            menu.innerHTML = `
                <div class="console-shard-filter-title">Shards</div>
                <label class="console-shard-filter-all">
                    <input type="checkbox">
                    <span>All</span>
                </label>
                <div class="console-shard-filter-list"></div>
            `;
            menu.addEventListener("click", (event) => {
                event.stopPropagation();
            });
            menu.querySelector(".console-shard-filter-all input")?.addEventListener("change", (event) => {
                const checkbox = /** @type {HTMLInputElement} */ (event.currentTarget);
                setAllShardsEnabled(checkbox.checked);
            });
            document.body.append(menu);
        }

        void refreshFilterUi();
    }

    function observeConsoleList() {
        const list = document.querySelector(".console-messages-list");
        if (!(list instanceof HTMLElement) || list === observedList) {
            return;
        }
        listObserver?.disconnect();
        observedList = list;
        listObserver = new MutationObserver(() => {
            void loop();
        });
        listObserver.observe(list, { childList: true, subtree: true });
    }

    async function loop() {
        if (looping) {
            pendingLoop = true;
            return;
        }
        looping = true;
        try {
            do {
                pendingLoop = false;
                collectAssignedShards();
                ensureFilterUi();
                ensureLastCommandBar();
                observeConsoleList();

                const messages = /** @type {HTMLCollectionOf<HTMLElement>} */ (document.getElementsByClassName("console-message"));
                for (const msg of messages) {
                    const shardName = shardNameFromMessage(msg);
                    if (shardName) {
                        knownShards.add(shardName);
                        const bgColor = await colorForShard(shardName);
                        //log("current:", getCurrentShard(), "msg:", shardName, "color:", bgColor);
                        msg.style.backgroundColor = bgColor;
                        msg.classList.toggle(HIDDEN_CLASS, !shardEnabled(shardName));
                    } else {
                        msg.classList.remove(HIDDEN_CLASS);
                    }
                }

                if (menuOpen) {
                    void refreshFilterUi();
                }
            } while (pendingLoop);
        } finally {
            looping = false;
        }
    }

    const LAST_COMMAND_CLASS = "sich-last-command";
    /** @type {ConsoleLogMessage | null} */
    let lastLocalResult = null;
    let lastResultText = "";
    let lastResultError = false;
    let lastResultIndex = -1;
    /** @type {ConsoleLogMessage | true | null} */
    let dismissedResult = null;

    function consoleMessages() {
        const userId = ScreepsAdapter.User?._id;
        if (!userId) {
            return [];
        }
        return ScreepsAdapter.Console.messages[userId] ?? [];
    }

    /**
     * The console buffer stays at its size cap, so a `/` result cannot be
     * detected by length. Compare the last message object instead.
     * @param {ConsoleLogMessage | null} beforeLast
     */
    function rememberLocalCommandResult(beforeLast) {
        const last = consoleMessages().at(-1) ?? null;
        if (last && last !== beforeLast && !last.out && !last.in) {
            lastLocalResult = last;
        }
    }

    /**
     * Successful game results are marked `in`. A thrown console command never
     * becomes a result: eval aborts first, and the client stores the stack as
     * `{ error: true }`. Tick errors use that same flag, so an error counts
     * only when the stack names the `_console` module (or `at console:` after
     * the private-server rewrite).
     * @param {ConsoleLogMessage} message
     * @returns {boolean}
     */
    function isGameCommandResult(message) {
        if (message.in) {
            return true;
        }
        if (!message.error || message.out) {
            return false;
        }
        return /_console\d+|at console:\d+/.test(message.text ?? "");
    }

    /**
     * Game command results are marked `in` by the official client. Local `/`
     * commands are not, so those are remembered from the last `/` run.
     * Thrown game commands arrive as error lines, not `in` results.
     * @returns {ConsoleLogMessageRef | null}
     */
    function latestCommandResult() {
        const messages = consoleMessages();
        for (let i = messages.length - 1; i >= 0; i--) {
            const message = messages[i];
            if (isGameCommandResult(message) || message === lastLocalResult) {
                return { message, index: i };
            }
        }
        return null;
    }

    /**
     * @param {string} [text]
     * @returns {string}
     */
    function decodeConsoleText(text) {
        const holder = document.createElement("div");
        // A detached node makes innerText drop <br>, so turn those into newlines first.
        holder.innerHTML = (text ?? "").replace(/<br\s*\/?>/gi, "\n");
        return holder.textContent ?? "";
    }

    function scrollToLastCommandLine() {
        const list = document.querySelector(".console-messages-list");
        const lines = document.querySelectorAll(".console-message");
        const line = lastResultIndex >= 0 ? lines[lastResultIndex] : null;
        if (!(list instanceof HTMLElement) || !(line instanceof HTMLElement)) {
            return;
        }
        const listRect = list.getBoundingClientRect();
        const lineRect = line.getBoundingClientRect();
        list.scrollTop += lineRect.top - listRect.top;
    }

    function hookConsoleClear() {
        const consoleEl = document.querySelector(".console.ng-scope");
        const gameConsole = consoleEl && angular.element(consoleEl).scope()?.Console;
        if (!gameConsole || gameConsole.sichClearHooked || typeof gameConsole.clear !== "function") {
            return;
        }
        const originalClear = gameConsole.clear;
        gameConsole.clear = function() {
            lastLocalResult = null;
            lastResultText = "";
            lastResultError = false;
            lastResultIndex = -1;
            dismissedResult = null;
            for (const userId of Object.keys(consoleShadow)) {
                consoleShadow[userId] = [];
            }
            return originalClear.apply(this, arguments);
        };
        gameConsole.sichClearHooked = true;
    }

    /**
     * @param {HTMLElement} section
     * @param {Element | null | undefined} list
     */
    function removeLastCommandBar(section, list) {
        section.querySelector(`.${LAST_COMMAND_CLASS}`)?.remove();
        if (list instanceof HTMLElement) {
            list.style.bottom = "";
        }
    }

    function dismissLastCommandBar() {
        const result = latestCommandResult();
        dismissedResult = result ? result.message : true;
        const section = document.querySelector("section.console");
        if (section instanceof HTMLElement) {
            removeLastCommandBar(section, section.querySelector(".console-messages-list"));
        }
    }

    /**
     * @param {ConsoleLogMessageRef | null} result
     * @returns {boolean}
     */
    function lastCommandBarDismissed(result) {
        if (!dismissedResult) {
            return false;
        }
        if (result && dismissedResult !== result.message) {
            dismissedResult = null;
            return false;
        }
        return true;
    }

    /**
     * @param {HTMLElement} bar
     */
    function fillLastCommandBar(bar) {
        bar.replaceChildren();
        const dismiss = document.createElement("button");
        dismiss.type = "button";
        dismiss.className = "sich-last-command-dismiss";
        dismiss.title = "Dismiss report line";
        const chevron = document.createElement("i");
        chevron.className = "fa fa-chevron-left";
        dismiss.append(chevron);
        dismiss.addEventListener("mouseenter", () => {
            chevron.className = "fa fa-times";
        });
        dismiss.addEventListener("mouseleave", () => {
            chevron.className = "fa fa-chevron-left";
        });
        dismiss.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            dismissLastCommandBar();
        });
        const label = document.createElement("span");
        label.textContent = lastResultText;
        bar.append(dismiss, label);
    }

    function ensureLastCommandBar() {
        installLastCommandStyles();
        hookConsoleClear();
        const section = document.querySelector("section.console");
        const input = section?.querySelector("form.console-input");
        const list = section?.querySelector(".console-messages-list");
        if (!(section instanceof HTMLElement) || !(input instanceof HTMLElement)) {
            return;
        }

        const messages = consoleMessages();
        if (!messages.length) {
            lastLocalResult = null;
            lastResultText = "";
            lastResultError = false;
            lastResultIndex = -1;
            dismissedResult = null;
        } else {
            const result = latestCommandResult();
            if (lastCommandBarDismissed(result)) {
                removeLastCommandBar(section, list);
                return;
            }
            if (result) {
                lastResultText = decodeConsoleText(result.message.text);
                lastResultError = !!result.message.error;
                lastResultIndex = result.index;
            }
            // Keep the last seen result after the buffer drops it.
        }

        const existingBar = section.querySelector(`.${LAST_COMMAND_CLASS}`);
        /** @type {HTMLElement} */
        let bar;
        if (existingBar instanceof HTMLElement && existingBar.querySelector(".sich-last-command-dismiss")) {
            bar = existingBar;
        } else {
            existingBar?.remove();
            bar = document.createElement("div");
            bar.className = LAST_COMMAND_CLASS;
            bar.title = "Scroll to last command result";
            bar.addEventListener("click", (event) => {
                event.preventDefault();
                event.stopPropagation();
                scrollToLastCommandLine();
            });
            input.before(bar);
        }

        const inputHeight = input.getBoundingClientRect().height || 30;
        if (!lastResultText) {
            removeLastCommandBar(section, list);
            lastResultError = false;
            return;
        }

        if (bar.dataset.command !== lastResultText) {
            bar.dataset.command = lastResultText;
            fillLastCommandBar(bar);
        }
        bar.classList.toggle("is-error", lastResultError);
        bar.hidden = false;
        bar.style.bottom = `${inputHeight}px`;
        if (list instanceof HTMLElement) {
            const barHeight = bar.getBoundingClientRect().height || 24;
            list.style.bottom = `${inputHeight + barHeight}px`;
        }
    }

    function startShardConsole() {
        if (shardConsoleStarted) {
            return;
        }
        shardConsoleStarted = true;

        document.addEventListener("click", () => {
            if (menuOpen) {
                closeMenu();
            }
        });
        document.addEventListener("keydown", (event) => {
            if (event.key === "Escape" && menuOpen) {
                closeMenu();
            }
        });
        window.addEventListener("resize", positionMenu);

        loadDisabledShards();
        installStyles();
        setInterval(() => {
            void loop();
        }, 200);
    }

    document.addEventListener("readystatechange", async () => {
        await waitFor(() => angular.element(document.body).scope() !== undefined);
        document.documentElement.setAttribute("data-screeps-improved-console-history", SICH_VERSION);
        DomHelper.addStyle(`.ace_marker-layer .subst-error-highlight {
            position: absolute;
            background-color: rgba(255, 0, 0, 0.2);
            z-index: 20;
        }
        @keyframes sich-history-bell {
            0%, 35% { background-color: rgba(255, 210, 70, 0.55); }
            100% { background-color: transparent; }
        }
        form.console-input.sich-history-bell {
            animation: sich-history-bell 220ms ease-out;
        }
        form.console-input.sich-history-bell .ace_editor,
        form.console-input.sich-history-bell .ace_scroller,
        form.console-input.sich-history-bell .ace_content {
            background-color: transparent !important;
        }`);
        setupConsoleHistory();
        startShardConsole();
        startConsoleCap();
        ScreepsAdapter.onViewChange(() => {
            setupConsoleHistory();
        });

        ScreepsAdapter.onRoomChange((room) => {
            console.warn(`Room changed: ${room}`);
            trackRoomNavigation();
        });
    });
})();
// Add a couple more things to the adapter
["Console", "MapUtils"].forEach((key) => {
    Object.defineProperty(ScreepsAdapter, key, {
        get: function() {
            delete this[key];
            Object.defineProperty(this, key, {
                value: angular.element(document.body).injector().get(key)
            });
            return this[key];
        },
        configurable: true
    });
});

["$routeSegment", "$location"].forEach((key) => {
    Object.defineProperty(ScreepsAdapter, key, {
        get: function() {
            return angular.element(document.body).injector().get(key)
        },
        configurable: true
    });
});
