/** Tampermonkey page window reference when the userscript runs in a sandbox. */
declare const unsafeWindow: Window & typeof globalThis;

declare var _: import('lodash').LoDashStatic;
declare var angular: import('angular').angular.IAngularStatic;
declare var PIXI: any;
declare var GM: typeof import('greasemonkey').GM;
// ace is also there, but we're seeing the latest version, which I'm not sure is what's actually used (the markers API is different)

/** Angular `NgZone` from `ng.coreTokens.NgZone`. */
interface NgZone {
    run<T>(fn: () => T): T;
}

type RGBColor = [r: number, g: number, b: number];
type HSLColor = [h: number, s: number, l: number];

// alliance-overlay's lift from LOAN
declare function randomColor(opts: {
    hue: "random";
    luminosity: "light";
    seed: string;
    format: "hslArray";
}): HSLColor;

interface WorldMapDisplayOptions {
    // Room Claim Assistant
    ignoreSigns: boolean;
    // Alliance Overlay
    alliances: boolean;
}
