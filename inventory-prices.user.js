// ==UserScript==
// @name        Screeps inventory prices
// @namespace   https://screeps.com/
// @version     0.1.0
// @author      Alexander Scherer
// @description Show Steam Community Market prices on the items in your inventory
// @run-at      document-ready
// @grant       GM.getValue
// @grant       GM.setValue
// @grant       GM.xmlHttpRequest
// @require     https://screepers.github.io/screeps-browser-ext/screeps-browser-core.js?v=1798771367915
// @connect     steamcommunity.com
// @match       https://screeps.com/a/*
// @match       https://screeps.com/ptr/*
// @match       https://screeps.com/season/*
// @include     /^http://[^/]*?\.localhost:[^/]*?/\(.*?\)/.*?$/
// @icon        https://www.google.com/s2/favicons?sz=64&domain=screeps.com
// @updateURL   https://screepers.github.io/screeps-browser-ext/inventory-prices.user.js?v=1798771367915
// @downloadURL https://screepers.github.io/screeps-browser-ext/inventory-prices.user.js?v=1798771367915
// ==/UserScript==



(() => {
    "use strict";

    /**
     * Amounts are in 1/100 of the currency, as Steam reports them.
     *
     * @typedef {{ cents: number, currency: string }} Price
     * @typedef {Price & { at: number, count: number }} Sale
     * @typedef {{ bid: Price | null, offer: Price | null, sale: Sale | null }} MarketData
     * @typedef {MarketData & { checked: number }} Entry
     */

    const APP_ID = 464350;

    /** Steam currency ids. Which one a page uses depends on your country. */
    const CURRENCIES = /** @type {Record<string, string>} */ ({
        1: "USD", 2: "GBP", 3: "EUR", 4: "CHF", 5: "RUB", 6: "PLN", 7: "BRL", 8: "JPY", 9: "NOK",
        10: "IDR", 11: "MYR", 12: "PHP", 13: "SGD", 14: "THB", 15: "VND", 16: "KRW", 18: "UAH",
        19: "MXN", 20: "CAD", 21: "AUD", 22: "NZD", 23: "CNY", 24: "INR", 25: "CLP", 26: "PEN",
        27: "COP", 28: "ZAR", 29: "HKD", 30: "TWD", 31: "SAR", 32: "AED", 34: "ARS", 35: "ILS",
        37: "KZT", 38: "KWD", 39: "QAR", 40: "CRC", 41: "UYU",
    });

    const FRESH_MS = 60 * 60 * 1000; // older cached prices are still shown, then refreshed
    const PARALLEL = 3;
    // Steam publishes no limit. About 100 requests within a minute got refused, and the refusal
    // lasted longer than 8 minutes, so stay well below that.
    const WINDOW_MS = 5 * 60 * 1000;
    const WINDOW_MAX = 70;
    const STALE_MAX = 50; // refreshes stop here, the rest is for items with nothing cached
    const BLOCK_MS = 10 * 60 * 1000; // pause after a refusal, doubled while it continues
    const BLOCK_MAX_MS = 60 * 60 * 1000;
    const MAX_FAILURES = 10; // this many bad answers in a row also pause fetching
    const MAX_TRIES = 3; // Steam sometimes leaves the data out of a page
    const RETRY_MS = 5 * 60 * 1000;
    const TIMEOUT_MS = 20 * 1000;
    const SYNC_MS = 200;
    const ITEM_NAME = /^[A-Z]-\d{5}(:[A-Z]{2}:[A-Z])?$/;

    /** @type {Map<string, Entry | null>} what we know from storage */
    const entries = new Map();
    /** @type {Set<string>} */
    const reading = new Set();
    /** @type {string[]} items with nothing cached, fetched first */
    const missing = [];
    /** @type {string[]} items shown from cache, refreshed afterwards */
    const stale = [];
    /** @type {Set<string>} */
    const pending = new Set();
    /** @type {Map<string, number>} */
    const tries = new Map();
    /** @type {Map<string, number>} */
    const failed = new Map();
    let active = 0;
    let failures = 0;
    let blockedUntil = 0;
    let pumping = false;
    let scheduled = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {ReturnType<typeof setTimeout> | undefined} next retry or cache expiry */
    let wakeTimer;

    /** The inventory and its sub pages, e.g. `#!/inventory?type=wallGraffiti` */
    function onInventory() {
        return /^#!\/inventory([/?]|$)/.test(window.location.hash);
    }

    /**
     * Values are stored as JSON strings, which every userscript manager supports.
     *
     * @param {string} key
     * @param {any} fallback
     * @returns {Promise<any>}
     */
    async function read(key, fallback) {
        const raw = await GM.getValue(key);
        return typeof raw === "string" ? JSON.parse(raw) : fallback;
    }

    /**
     * @param {string} key
     * @param {unknown} value
     */
    function write(key, value) {
        return GM.setValue(key, JSON.stringify(value));
    }

    /**
     * Steam takes 5% and the game 10%, each rounded down and at least 0.01.
     *
     * @param {number} net what the seller gets
     */
    function fees(net) {
        return Math.max(1, Math.floor(net * 0.05)) + Math.max(1, Math.floor(net * 0.10));
    }

    /**
     * The largest seller amount that still fits, with fees, into what the buyer pays.
     *
     * @param {number} buyerCents
     */
    function receive(buyerCents) {
        let net = Math.floor(buyerCents / 1.15) + 2;
        while (net > 0 && net + fees(net) > buyerCents) net--;
        return net;
    }

    /**
     * @param {number} cents
     * @param {string} currency a Steam currency id
     */
    function money(cents, currency) {
        return new Intl.NumberFormat(undefined, { style: "currency", currency: CURRENCIES[currency] }).format(cents / 100);
    }

    /**
     * The listing page embeds its data as escaped JSON. Returns null when the data is incomplete,
     * so a half rendered page never turns into "never sold".
     *
     * @param {string} html
     * @param {string} name
     * @returns {MarketData | null}
     */
    function parseListing(html, name) {
        const text = html.replace(/\\+"/g, "\"");
        const history = text.match(/"ecurrency":(\d+),"prices":(\[[^\]]*\])/);
        const orders = text.match(/"amtMaxBuyOrder":(\d+|null),"amtMinSellOrder":(\d+|null),"eCurrency":(\d+)/);
        const listed = ["description", "pricehistory", "orderbook"]
            .some(query => text.includes(`["market","${query}",${APP_ID},"${name}"]`));
        if (history || orders || listed) {
            if (!history || !orders) return null;
        } else if (!text.includes(`"market_item_search",{"appid":${APP_ID},"strItemName":"${name}"`)) {
            return null;
        }

        /** @type {{ time: number, price_median: number, purchases: number | string }[]} */
        const prices = history ? JSON.parse(history[2]) : [];
        const last = prices[prices.length - 1];
        if (orders && !CURRENCIES[orders[3]]) return null;
        if (history && last && !CURRENCIES[history[1]]) return null;

        /** @param {string | undefined} cents */
        const price = cents => (orders && cents && cents !== "null" ? { cents: Number(cents), currency: orders[3] } : null);

        return {
            bid: price(orders?.[1]),
            offer: price(orders?.[2]),
            sale: history && last ? {
                cents: Math.round(last.price_median * 100),
                currency: history[1],
                at: last.time * 1000,
                count: prices.reduce((sum, p) => sum + Number(p.purchases), 0),
            } : null,
        };
    }

    /**
     * @param {string} name
     * @returns {Promise<{ status: number, text: string }>}
     */
    function request(name) {
        return new Promise((resolve) => {
            let done = false;
            /**
             * @param {number} status
             * @param {string} [text]
             */
            const finish = (status, text = "") => {
                if (done) return;
                done = true;
                clearTimeout(watchdog);
                resolve({ status, text });
            };
            const fail = () => finish(0);
            // Own watchdog: `timeout` isn't reliable for anonymous requests. Abort before the slot
            // is freed, so a slow request doesn't keep running next to its replacement.
            const watchdog = setTimeout(() => {
                handle?.abort?.();
                fail();
            }, TIMEOUT_MS);
            const details = {
                method: /** @type {"GET"} */ ("GET"),
                url: `https://steamcommunity.com/market/listings/${APP_ID}/${encodeURIComponent(name)}`,
                headers: { "Accept-Language": "en" },
                anonymous: true, // don't send your Steam cookies
                onload: (/** @type {GM.Response<unknown>} */ response) => finish(response.status, response.responseText),
                onerror: fail,
                onabort: fail,
            };
            // Tampermonkey and Violentmonkey return a promise with `abort()`, the typings say `void`.
            const handle = /** @type {{ abort?: () => void, catch?: (f: () => void) => void } | undefined} */ (
                /** @type {unknown} */ (GM.xmlHttpRequest(details)));
            handle?.catch?.(() => {}); // the callbacks above already deal with failures
        });
    }

    /** Several parallel requests can fail at once, which counts as one refusal. */
    async function pause() {
        if (blockedUntil > Date.now()) return;
        blockedUntil = Date.now() + BLOCK_MS;
        const ms = Math.min(await read("pause", BLOCK_MS / 2) * 2, BLOCK_MAX_MS);
        blockedUntil = Date.now() + ms;
        await write("pause", ms);
        await write("blockedUntil", blockedUntil);
    }

    /**
     * A refused or failed request never touches the cache.
     *
     * @param {string} name
     */
    async function fetchItem(name) {
        active++;
        const { status, text } = await request(name);
        active--;
        const cached = entries.get(name);
        const queue = cached ? stale : missing;
        if (status === 429) {
            await pause();
            queue.unshift(name);
        } else {
            /** @type {MarketData | null} */
            let data = null;
            try {
                if (status === 200) data = parseListing(text, name);
            } catch (e) {
                console.warn(`Inventory prices: can't read the page of ${name}`, e);
            }
            const attempt = (tries.get(name) || 0) + 1;
            if (data) {
                // A sale can't un-happen: keep the known one if this page shows none.
                const entry = { ...data, sale: data.sale || cached?.sale || null, checked: Date.now() };
                entries.set(name, entry);
                await write(`price:${name}`, entry);
                failures = 0;
                if (blockedUntil <= Date.now()) await write("pause", BLOCK_MS / 2);
            } else {
                if (++failures >= MAX_FAILURES) {
                    failures = 0;
                    await pause();
                }
                if (attempt < MAX_TRIES) {
                    tries.set(name, attempt);
                    queue.push(name);
                } else {
                    failed.set(name, Date.now());
                }
            }
            if (data || attempt >= MAX_TRIES) {
                pending.delete(name);
                tries.delete(name);
            }
        }
        scheduleRender();
    }

    /**
     * Take a slot of the request budget. The lock is shared by all tabs, so two of them
     * can't both take the last one.
     *
     * @param {number} max how many requests the window may hold, including this one
     * @returns {Promise<number>} 0 if the slot is taken, else how long to wait
     */
    async function reserve(max) {
        return await navigator.locks.request("inventory-prices", async () => {
            /** @type {number[]} */
            const recent = (await read("requests", [])).filter((/** @type {number} */ t) => Date.now() - t < WINDOW_MS);
            blockedUntil = Math.max(blockedUntil, await read("blockedUntil", 0));
            let wait = blockedUntil - Date.now();
            if (wait <= 0 && recent.length >= max) wait = recent[recent.length - max] + WINDOW_MS - Date.now();
            if (wait > 0) return wait;
            await write("requests", [...recent, Date.now()]);
            // other tabs see the new value a moment later, so keep the lock until then
            await new Promise((done) => setTimeout(done, SYNC_MS));
            return 0;
        });
    }

    /** Start as many requests as the limits allow. */
    async function pump() {
        if (pumping) return;
        pumping = true;
        clearTimeout(timer);
        try {
            while (active < PARALLEL && onInventory()) {
                const queue = missing.length ? missing : stale;
                if (!queue.length) break;
                const name = queue[0];

                /** @type {Entry | null} */
                const stored = await read(`price:${name}`, null);
                if (stored && Date.now() - stored.checked < FRESH_MS) {
                    // another tab fetched it meanwhile
                    queue.splice(queue.indexOf(name), 1);
                    pending.delete(name);
                    entries.set(name, stored);
                    scheduleRender();
                    continue;
                }

                const wait = await reserve(queue === stale ? STALE_MAX : WINDOW_MAX);
                if (wait > 0) {
                    timer = setTimeout(scheduleRender, wait + 100);
                    break;
                }

                queue.splice(queue.indexOf(name), 1);
                void fetchItem(name);
            }
        } finally {
            pumping = false;
        }
    }

    /** @param {string} name */
    async function readEntry(name) {
        if (reading.has(name)) return;
        reading.add(name);
        entries.set(name, await read(`price:${name}`, null));
        reading.delete(name);
        scheduleRender();
    }

    /**
     * Queue the item if needed and return what its tag should show.
     *
     * @param {string} name
     * @param {Entry | null} entry
     * @returns {{ lines: [text: string, kind: string, date?: string][], title: string }}
     */
    function describe(name, entry) {
        const outdated = !entry || Date.now() - entry.checked >= FRESH_MS;
        if (outdated && !pending.has(name) && Date.now() - (failed.get(name) || 0) >= RETRY_MS) {
            pending.add(name);
            (entry ? stale : missing).push(name);
        }

        const limited = blockedUntil > Date.now() ?
            `Paused: Steam is refusing or failing requests. Next try at ${new Date(blockedUntil).toLocaleTimeString()}` : "";
        if (!entry) {
            if (limited) return { lines: [["Steam limit", "none"]], title: limited };
            if (!pending.has(name)) return { lines: [["?", "none"]], title: "Could not read a price from Steam" };
            return { lines: [["…", "none"]], title: "Waiting for Steam" };
        }

        const { offer, bid, sale } = entry;
        /** @type {[string, string, string?][]} */
        const lines = [];
        lines.push(offer ? [`now ${money(receive(offer.cents), offer.currency)}`, "offer"] : ["no offer", "nooffer"]);
        // most items have no buy order, so only show it when there is one
        if (bid) lines.push([`bid ${money(receive(bid.cents), bid.currency)}`, "bid"]);
        lines.push(sale ? [
            `sold ${money(receive(sale.cents), sale.currency)}`,
            "sold",
            new Date(sale.at).toLocaleDateString(undefined, { month: "2-digit", year: "2-digit" }),
        ] : ["never sold", "none"]);

        const title = [
            "Amounts are what you'd receive after fees.",
            offer ? `Lowest offer: buyer pays ${money(offer.cents, offer.currency)}` : "Nobody is selling it right now.",
            bid ? `Highest buy order (sells immediately): buyer pays ${money(bid.cents, bid.currency)}` : "No buy orders.",
            sale ? `Last sale ${new Date(sale.at).toLocaleDateString()}: median ${money(sale.cents, sale.currency)} ` +
                `(${sale.count} sold in total)` : "No recorded sale.",
            `Checked ${new Date(entry.checked).toLocaleString()}`,
            limited,
        ].filter(Boolean).join("\n");
        return { lines, title };
    }

    function render() {
        if (!onInventory()) return;

        let due = Infinity;
        for (const tile of document.querySelectorAll("app-decoration-tile")) {
            const name = tile.querySelector(".__name")?.textContent?.trim();
            let tag = /** @type {HTMLElement | null} */ (tile.querySelector(":scope > .inventory-price"));
            if (!name || !ITEM_NAME.test(name)) {
                tag?.remove();
                continue;
            }
            const entry = entries.get(name);
            if (entry === undefined) {
                void readEntry(name);
                continue;
            }
            if (!tag) {
                tag = document.createElement("div");
                tag.className = "inventory-price";
                tile.classList.add("inventory-price-tile");
                tile.append(tag);
            }
            const { lines, title } = describe(name, entry);
            // only write on changes, otherwise the observer would loop
            const key = JSON.stringify(lines);
            if (tag.dataset.key !== key) {
                tag.dataset.key = key;
                tag.replaceChildren(...lines.map(([text, kind, date]) => {
                    const line = document.createElement("span");
                    line.textContent = text;
                    line.dataset.kind = kind;
                    if (date) {
                        const suffix = document.createElement("small");
                        suffix.textContent = ` · ${date}`;
                        line.append(suffix);
                    }
                    return line;
                }));
            }
            if (tag.title !== title) tag.title = title;
            if (!pending.has(name)) {
                due = Math.min(due, Math.max(entry ? entry.checked + FRESH_MS : 0, (failed.get(name) || 0) + RETRY_MS));
            }
        }
        // an idle page sees no DOM changes, so schedule the next retry or refresh ourselves
        clearTimeout(wakeTimer);
        if (due !== Infinity) wakeTimer = setTimeout(scheduleRender, Math.max(due - Date.now(), 0) + 100);
        void pump();
    }

    function scheduleRender() {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            render();
        });
    }

    ScreepsAdapter.ready(async () => {
        DomHelper.addStyle(`
            .inventory-price-tile { position: relative; container-type: inline-size; }
            .inventory-price {
                position: absolute; top: 6px; right: 6px; z-index: 2;
                display: flex; flex-direction: column; align-items: flex-end; gap: 3px;
            }
            .inventory-price span {
                padding: 0 7px; border-radius: 9px; background: #1b2838e6; border: 1px solid;
                font-size: 11px; font-weight: 600; line-height: 16px; white-space: nowrap;
            }
            .inventory-price small { font-size: inherit; }
            .inventory-price [data-kind="offer"] { color: #66c0f4; border-color: #66c0f466; }
            .inventory-price [data-kind="bid"] { color: #a4d007; border-color: #a4d00766; }
            .inventory-price [data-kind="sold"] { color: #d9b36c; border-color: #d9b36c66; }
            .inventory-price [data-kind="none"], .inventory-price [data-kind="nooffer"] {
                color: #8f98a0; border-color: #8f98a044; font-weight: 400;
            }
            /* compact grid: keep the artwork visible */
            @container (max-width: 200px) {
                .inventory-price { top: 3px; right: 3px; }
                .inventory-price [data-kind="nooffer"], .inventory-price small { display: none; }
            }
        `);

        blockedUntil = await read("blockedUntil", 0);
        // Userscript headers can't match on the part after the #, so only watch the page while it shows the inventory.
        const observer = new MutationObserver(scheduleRender);
        const watchPage = () => {
            if (onInventory()) {
                observer.observe(document.body, { childList: true, subtree: true, characterData: true });
                scheduleRender();
            } else {
                observer.disconnect();
                clearTimeout(timer);
                clearTimeout(wakeTimer);
            }
        };
        // onHashChange only reports later changes if another script registered first, so check once now.
        ScreepsAdapter.onHashChange(watchPage);
        watchPage();
    });
})();
