import type {MudletArea, MudletColor, MudletFont, MudletLabel, MudletMap, MudletMapHeader, MudletRoom} from 'mudlet-map-binary-reader';
import {readerExport} from 'mudlet-map-binary-reader';
import {findPath, type ExitWeightFilter, type PathfindResult} from './pathfinding';
import {renderLabelPixmap} from './labelPixmap';
import {mustBeOneOf} from '../utils/mustBeOneOf';
import {
    ENVIRONMENT_KIT_USER_DATA_KEY, guessEnvironmentKit, storeEnvironmentKit, storedEnvironmentKits,
    type EnvironmentKit,
} from './environmentKit';
import {AreaGraph, type AreaGraphLink, type AreaGraphNode, type AreaGraphRoom} from './areaGraph';

export type {ExitWeightFilter, PathfindResult} from './pathfinding';

export type MapRendererData = ReturnType<typeof readerExport>;

/** What an area with no name of its own is called — Mudlet's mUnnamedAreaName,
 *  which its area-name audit substitutes before checking for duplicates. */
export const UNNAMED_AREA_NAME = 'Unnamed Area';
/** Mudlet's mDefaultAreaName — the name of area -1. */
export const DEFAULT_AREA_NAME = 'Default Area';

// Mudlet direction number → field name on MudletRoom
const DIR_FIELD: Record<number, string> = {
    1: 'north', 2: 'northeast', 3: 'northwest', 4: 'east', 5: 'west',
    6: 'south', 7: 'southeast', 8: 'southwest', 9: 'up', 10: 'down',
    11: 'in', 12: 'out',
};

// Mudlet direction number → short name used to key per-exit weights. The binary
// reader stores stock-exit weights under these short names (see pathfinding.ts
// and mudlet-map-binary-reader's json-export), while special-exit weights are
// keyed by the verbatim command string.
const DIR_SHORT: Record<number, string> = {
    1: 'n', 2: 'ne', 3: 'nw', 4: 'e', 5: 'w',
    6: 's', 7: 'se', 8: 'sw', 9: 'up', 10: 'down',
    11: 'in', 12: 'out',
};

/** Short direction name → Mudlet direction number (inverse of DIR_SHORT). */
const DIR_SHORT_TO_INT: Record<string, number> = Object.fromEntries(
    Object.entries(DIR_SHORT).map(([num, short]) => [short, Number(num)]),
);

// Mudlet exit/door APIs accept either an integer 1-12 or a long/short
// direction name. Normalize either form to the canonical 1-12 index, or
// undefined when the value isn't a recognized direction.
const DIR_NAME_TO_INT: Record<string, number> = {
    n: 1, north: 1,
    ne: 2, northeast: 2,
    nw: 3, northwest: 3,
    e: 4, east: 4,
    w: 5, west: 5,
    s: 6, south: 6,
    se: 7, southeast: 7,
    sw: 8, southwest: 8,
    u: 9, up: 9,
    d: 10, down: 10,
    i: 11, in: 11,
    o: 12, out: 12,
};

// Complementary direction for each stock direction (Mudlet's scmReverseDirections):
// n↔s, ne↔sw, nw↔se, e↔w, up↔down, in↔out. Used when connecting exit stubs so
// the reverse stub on the target room is hooked up too.
const REVERSE_DIR: Record<number, number> = {
    1: 6, 2: 8, 3: 7, 4: 5, 5: 4, 6: 1, 7: 3, 8: 2, 9: 10, 10: 9, 11: 12, 12: 11,
};

// Unit displacement vector per stock direction (Mudlet's scmUnitVectors). in/out
// (11/12) have no spatial component: desktop's TMap::connectExitStubByDirection
// gets the zero vector for them, which matches a room at the very same
// coordinates — so the direction-only connectExitStub form joins an in stub to
// an out stub on a room stacked on top of it.
const UNIT_VECTORS: Record<number, [number, number, number]> = {
    1: [0, -1, 0], 2: [1, -1, 0], 3: [-1, -1, 0], 4: [1, 0, 0], 5: [-1, 0, 0],
    6: [0, 1, 0], 7: [1, 1, 0], 8: [-1, 1, 0], 9: [0, 0, 1], 10: [0, 0, -1],
    11: [0, 0, 0], 12: [0, 0, 0],
};

/** True when both values share a sign (Mudlet's compSign). Only meaningful for
 *  non-zero inputs — callers gate the zero case separately. */
function sameSign(a: number, b: number): boolean {
    return (a < 0) === (b < 0);
}

/** A stock direction code (1-12) from a number or a direction name. A number
 *  is read the way desktop's lua_tointeger reads it, truncating toward zero,
 *  so `4.5` is east (4) — the same rule room ids and coordinates follow. */
export function parseDirection(dir: unknown): number | undefined {
    if (typeof dir === 'number') {
        if (!Number.isFinite(dir)) return undefined;
        const n = Math.trunc(dir);
        return DIR_FIELD[n] ? n : undefined;
    }
    if (typeof dir === 'string') {
        return DIR_NAME_TO_INT[dir.toLowerCase()];
    }
    return undefined;
}

// Qt pen-style enum → Mudlet's getCustomLines style strings. Matches the
// mapping used by mudlet-map-binary-reader's reader-export (Qt::SolidLine=1
// through Qt::DashDotDotLine=5).
const PEN_STYLE_NAMES: Record<number, string> = {
    1: 'solid line',
    2: 'dash line',
    3: 'dot line',
    4: 'dash dot line',
    5: 'dash dot dot line',
};

// Round-trip key Mudlet uses to persist the hidden-room flag in pre-v21
// binary maps (TRoom.cpp:894-899). On load we lift it into the hiddenRooms
// side-table and drop the key; on save we write it back for rooms in the
// set so the file stays interoperable with Mudlet v20 readers.
const HIDDEN_FALLBACK_KEY = 'system.fallback_hidden';

// Per-area 2D-map zoom. Persisted in the map file so the view zoom round-trips
// with it (mirroring Mudlet, where zoom is map data, not client config). In
// memory it lives beside the area (MapStore.areaZooms), not in its user data:
// TMap::restore takes the key out on load, so a script iterating area user data
// never sees it, and toMudletMapForSave puts it back for every area.
//
// This is Mudlet's OWN key for the same datum: TArea::mLast2DMapZoom only gets
// a field of its own in map format v21, so a v20 save carries it in area
// userData under `system.fallback_map2DZoom` (TMap::serialize) and a v17-v20
// load reads it straight back out (TMap::restore). We write v20, so using the
// same key means an area's zoom survives a round trip through real Mudlet
// instead of being a Mudlet Web-private annotation.
//
// The value is in MUDLET UNITS — how many map units the shorter viewport edge
// spans (larger = more map on screen = zoomed out) — never the renderer's
// pixels-per-unit multiplier. Anything crossing into the renderer converts at
// that boundary (see MapPanel's toRendererZoom).
const AREA_ZOOM_KEY = 'system.fallback_map2DZoom';

// The other fallback keys a v20 file carries for TRoom/TMapLabel fields the
// format has no slot for (TMap::serialize / TRoom::restore / TMap::restore).
// All of them are TAKEN on load, so scripts never see them, and the border
// keys are refused by setRoomUserData, since a save would replace them.
const SYMBOL_COLOR_FALLBACK_KEY = 'system.fallback_symbol_color';
/** The profile's sixteen mapper colours as a new profile has them — Qt's
 *  colour constants, in environment 1-16 order (Host::mRed_2 … mLightBlack_2),
 *  which is also TMap::restore16ColorSet's 257→272 order. */
/** The highest room id: desktop's ids are a C++ int. */
const MAX_ROOM_ID = 2147483647;

const MAPPER_16_COLORS: ReadonlyArray<[number, number, number]> = [
    [128, 0, 0],       // 1 / 257 dark red
    [0, 128, 0],       // 2 / 258 dark green
    [128, 128, 0],     // 3 / 259 dark yellow
    [0, 0, 128],       // 4 / 260 dark blue
    [128, 0, 128],     // 5 / 261 dark magenta
    [0, 128, 128],     // 6 / 262 dark cyan
    [192, 192, 192],   // 7 / 263 light gray
    [0, 0, 0],         // 8 / 264 black
    [255, 0, 0],       // 9 / 265 red
    [0, 255, 0],       // 10 / 266 green
    [255, 255, 0],     // 11 / 267 yellow
    [0, 0, 255],       // 12 / 268 blue
    [255, 0, 255],     // 13 / 269 magenta
    [0, 255, 255],     // 14 / 270 cyan
    [255, 255, 255],   // 15 / 271 white
    [128, 128, 128],   // 16 / 272 dark gray
];
export const BORDER_COLOR_KEY = 'room.ui_borderColor';
export const BORDER_THICKNESS_KEY = 'room.ui_borderThickness';
const labelFontKey = (labelId: number) => `system.labelFont_${labelId}`;
const labelOutlineKey = (labelId: number) => `system.labelOutlineColor_${labelId}`;

/**
 * TArea::dropFileOnlyUserData: take out of an area's user data the keys a
 * binary save keeps there — the zoom and its labels' fonts and outline
 * colours — which mean nothing in the live map. Only the exact form a save
 * writes counts as a label key, so "_007" or "_+5" stay a script's own.
 */
function dropFileOnlyUserData(userData: Record<string, string>): void {
    const isLabelKey = (key: string, prefix: string) => {
        if (!key.startsWith(prefix)) return false;
        const suffix = key.slice(prefix.length);
        return /^-?\d+$/.test(suffix) && String(Number(suffix)) === suffix && Math.abs(Number(suffix)) <= 0x7fffffff;
    };
    for (const key of Object.keys(userData)) {
        if (key === AREA_ZOOM_KEY || isLabelKey(key, 'system.labelFont_') || isLabelKey(key, 'system.labelOutlineColor_')) {
            delete userData[key];
        }
    }
}
// QFont::Normal under Qt 6 — the weight TMap::createMapLabel's
// `QFont(fontName, fontSize)` reports, and so what desktop writes.
const QFONT_NORMAL_WEIGHT = 400;

/**
 * `QColor(QString)` for the `#…` spellings Mudlet writes (`name()` and
 * `name(QColor::HexArgb)`) plus the other hex forms Qt accepts. Returns null
 * for anything Qt would read as an invalid colour; SVG colour names are not
 * recognised, and nothing Mudlet writes uses them.
 */
function parseQColorName(raw: string | undefined): { r: number; g: number; b: number; a: number } | null {
    if (typeof raw !== 'string' || !/^#[0-9a-fA-F]+$/.test(raw)) return null;
    const hex = raw.slice(1);
    const channel = (s: string) => {
        const max = 16 ** s.length - 1;
        return Math.round(parseInt(s, 16) * 255 / max);
    };
    switch (hex.length) {
        case 3: return { r: channel(hex[0]), g: channel(hex[1]), b: channel(hex[2]), a: 255 };
        case 6: return { r: channel(hex.slice(0, 2)), g: channel(hex.slice(2, 4)), b: channel(hex.slice(4, 6)), a: 255 };
        case 8: return { a: channel(hex.slice(0, 2)), r: channel(hex.slice(2, 4)), g: channel(hex.slice(4, 6)), b: channel(hex.slice(6, 8)) };
        case 9: return { r: channel(hex.slice(0, 3)), g: channel(hex.slice(3, 6)), b: channel(hex.slice(6, 9)), a: 255 };
        case 12: return { r: channel(hex.slice(0, 4)), g: channel(hex.slice(4, 8)), b: channel(hex.slice(8, 12)), a: 255 };
        default: return null;
    }
}

const hexByte = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
/** `QColor::name()` — `#rrggbb`, alpha dropped. */
const qColorName = (c: { r: number; g: number; b: number }) => `#${hexByte(c.r)}${hexByte(c.g)}${hexByte(c.b)}`;
/** `QColor::name(QColor::HexArgb)` — `#aarrggbb`. */
const qColorNameArgb = (c: { r: number; g: number; b: number; a: number }) => `#${hexByte(c.a)}${qColorName(c).slice(1)}`;
/** `QString::number(double)` — `%g` with six significant digits. */
const qNumber = (n: number) => String(Number(n.toPrecision(6)));

export const DEFAULT_FONT: MudletFont = {
    family: 'Bitstream Vera Sans Mono', style: 'Normal',
    pointSize: 8, pixelSize: -1, styleHint: 5, styleStrategy: 1,
    weight: 50, fontBits: 0, stretch: 100, extendedFontBits: 0,
    letterSpacing: 0, wordSpacing: 0, hintingPreference: 0, capital: 0,
    styleSetting: false, underline: false, overline: false, strikeOut: false,
    fixedPitch: false, kerning: true, styleOblique: false,
    ignorePitch: false, letterSpacingIsAbsolute: false,
};

export function makeRoom(areaId: number): MudletRoom {
    return {
        area: areaId, x: 0, y: 0, z: 0,
        north: -1, northeast: -1, northwest: -1, east: -1, west: -1,
        south: -1, southeast: -1, southwest: -1, up: -1, down: -1,
        in: -1, out: -1,
        // Mudlet's TRoom defaults: environment -1 means "no environment set".
        environment: -1, weight: 1, name: '', isLocked: false,
        mSpecialExits: {}, mSpecialExitLocks: [],
        symbol: '', userData: {},
        customLines: {}, customLinesArrow: {}, customLinesColor: {}, customLinesStyle: {},
        exitLocks: [], stubs: [], exitWeights: {}, doors: {},
    };
}

/** Exit/stub direction name → Mudlet direction number (inverse of DIR_FIELD). */
const DIR_NUM_BY_NAME: Record<string, number> = Object.fromEntries(
    Object.entries(DIR_FIELD).map(([num, field]) => [field, Number(num)]),
);

/** Mudlet JSON door state → the numeric encoding setDoor stores. */
const DOOR_VALUE: Record<string, number> = { open: 1, closed: 2, locked: 3 };

/** Mudlet JSON pen-style name → Qt pen enum (inverse of PEN_STYLE_NAMES). */
const PEN_STYLE_NUM: Record<string, number> = Object.fromEntries(
    Object.entries(PEN_STYLE_NAMES).map(([num, name]) => [name, Number(num)]),
);

/** Qt QColor from Mudlet JSON's `color24RGB` triple. */
function colorFromRgb24(rgb: unknown, alpha = 255): MudletColor {
    const t = Array.isArray(rgb) ? rgb : [];
    return {
        spec: 1, alpha,
        r: Number(t[0]) || 0, g: Number(t[1]) || 0, b: Number(t[2]) || 0,
    };
}

/**
 * Convert Mudlet's own `saveJsonMap` export into the binary-reader model.
 *
 * This is a genuinely different shape from {@link toJsonString}'s output (which
 * mirrors the binary model): areas are an *array* carrying their rooms nested
 * inside, there is no top-level `rooms` map, exits are `{exitId, name}` records
 * rather than direction fields, and a room's symbol is an OBJECT
 * (`{color24RGB, text}`) rather than a string. Not handling it meant
 * `loadJsonMap` rejected every map Mudlet actually writes, so packages fell
 * back to rebuilding the map through the Lua API — and passing that symbol
 * object straight to setRoomChar is what rendered rooms as "[LuaTable …]".
 *
 * Returns null when the payload isn't this format, so the caller can fall
 * through to the binary-model path.
 *
 * Room borders and symbol colours have nowhere to live in the binary model, so
 * applyJsonRoomBorders and applyJsonSymbolColors put them on the store once
 * the rooms exist.
 */
export function mudletJsonMapToMudletMap(src: unknown, droppedRoomWarnings: string[] = []): MudletMap | null {
    if (!src || typeof src !== 'object') return null;
    const doc = src as Record<string, unknown>;
    if (!Array.isArray(doc.areas)) return null;

    const areas: Record<number, MudletArea> = {};
    const areaNames: Record<number, string> = {};
    const rooms: Record<number, MudletRoom> = {};
    const hashes: Record<string, number> = {};
    const labels: Record<number, MudletLabel[]> = {};

    for (const rawArea of doc.areas as Record<string, unknown>[]) {
        if (!rawArea || typeof rawArea !== 'object') continue;
        const areaId = Number(rawArea.id);
        if (!Number.isFinite(areaId)) continue;
        // An id listed twice: an entry with no name never replaces the area
        // the file names, wherever in the file it comes.
        const rawName = typeof rawArea.name === 'string' ? rawArea.name : '';
        if (areaId in areas && (!rawName || areaNames[areaId])) continue;

        const area = makeArea();
        area.userData = { ...((rawArea.userData as Record<string, string>) ?? {}) };
        // TArea::writeJsonArea writes the key only for an area in grid mode.
        area.gridMode = rawArea.gridMode === true;
        // TArea::readJsonArea: only the parent is written; isZone follows
        // from it (marked below, once every area is read).
        const parentArea = Number(rawArea.parentArea);
        area.zoneAreaRef = Number.isInteger(parentArea) && parentArea > 0 ? parentArea : 0;
        areas[areaId] = area;
        areaNames[areaId] = typeof rawArea.name === 'string' ? rawArea.name : '';
        // TArea::readJsonArea: an export by an older Mudlet can carry the
        // binary format's fallbacks in the user data. The zoom field wins over
        // the fallback zoom; a label without an outline colour of its own takes
        // the one kept for it; then whatever is left of those keys goes.
        const fallbackZoom = area.userData[AREA_ZOOM_KEY];
        const zoom = typeof rawArea.zoom2D === 'number' ? rawArea.zoom2D
            : fallbackZoom ? Number(fallbackZoom) : undefined;
        const areaLabels = labelsFromJson(rawArea.labels, area.userData);
        if (areaLabels.length > 0) labels[areaId] = areaLabels;
        dropFileOnlyUserData(area.userData);
        // Handed to the load the way a binary file carries it, which lifts it
        // out of the user data again.
        if (zoom !== undefined && Number.isFinite(zoom)) area.userData[AREA_ZOOM_KEY] = String(zoom);

        const zLevels = new Set<number>();
        for (const rawRoom of (Array.isArray(rawArea.rooms) ? rawArea.rooms : []) as Record<string, unknown>[]) {
            if (!rawRoom || typeof rawRoom !== 'object') continue;
            // TRoom::readJsonRoom reads the id with QJsonValue::toInt: a missing
            // or non-integer one is 0, which the audit renumbers. A room whose
            // id is taken is left out, and said so (TArea::readJsonArea).
            const rawId = rawRoom.id;
            const roomId = typeof rawId === 'number' && Number.isInteger(rawId) && Math.abs(rawId) <= 0x7fffffff ? rawId : 0;
            if (roomId in rooms) {
                droppedRoomWarnings.push(roomId !== 0 && rawId === roomId
                    ? `The map file has more than one room with id ${roomId}, so the one in area ${areaId} has been left out.`
                    : `The map file has more than one room without a valid id, so one in area ${areaId} has been left out.`);
                continue;
            }

            const room = makeRoom(areaId);
            room.name = typeof rawRoom.name === 'string' ? rawRoom.name : '';
            const coords = Array.isArray(rawRoom.coordinates) ? rawRoom.coordinates : [];
            room.x = Number(coords[0]) || 0;
            room.y = Number(coords[1]) || 0;
            room.z = Number(coords[2]) || 0;
            room.environment = Number(rawRoom.environment) || 0;
            // TRoom::readJsonRoom: a number only (QJsonValue::toInt, which
            // reads a fraction or an out-of-range value as 0), and never below
            // one — a weight under one breaks the route costs findPath relies on.
            const rawWeight = rawRoom.weight;
            if (typeof rawWeight === 'number') {
                const asInt = Number.isInteger(rawWeight) && Math.abs(rawWeight) <= 0x7fffffff ? rawWeight : 0;
                room.weight = Math.max(1, asInt);
            }
            room.isLocked = !!rawRoom.locked;
            room.userData = { ...((rawRoom.userData as Record<string, string>) ?? {}) };
            // TRoom::readJsonRoom: every exporter that wrote the binary border
            // keys also wrote the "border" object, so keys with no object are
            // left over from a border cleared after the save that wrote them.
            delete room.userData[BORDER_COLOR_KEY];
            delete room.userData[BORDER_THICKNESS_KEY];

            // The symbol object is the whole reason this converter exists —
            // take its text, and keep the colour via the store's side-table.
            const sym = rawRoom.symbol;
            if (typeof sym === 'string') room.symbol = sym;
            else if (sym && typeof sym === 'object') {
                const text = (sym as Record<string, unknown>).text;
                room.symbol = typeof text === 'string' ? text : '';
            }

            for (const rawExit of (Array.isArray(rawRoom.exits) ? rawRoom.exits : []) as Record<string, unknown>[]) {
                const name = String(rawExit?.name ?? '');
                const dest = Number(rawExit?.exitId);
                // Room ids start at 1, so anything below it is not an exit the
                // file should have carried and the reader drops it outright
                // (TRoom::readJsonSpecialExit and readJsonNormalExit both bail
                // on `exitRoomId < 1`). Letting it through instead left the
                // audit to remove it later and write a note about a room that
                // was never missing, only impossible.
                if (!name || !Number.isFinite(dest) || dest < 1) continue;
                const dirNum = DIR_NUM_BY_NAME[name];
                const isStock = dirNum !== undefined;
                if (isStock) {
                    (room as unknown as Record<string, number>)[name] = dest;
                } else {
                    // Anything not one of the twelve stock directions is a
                    // special exit keyed by its verbatim command string.
                    room.mSpecialExits[name] = dest;
                }

                // Doors key off the SHORT name for stock exits and off the
                // verbatim command for special ones — the exact keys Mudlet's
                // TRoom::auditExits writes ("n"/"ne"/…/"up"/"down"/"in"/"out")
                // and the only ones setDoor/getDoors accept.
                const door = DOOR_VALUE[String(rawExit.door ?? '')];
                if (door) room.doors[isStock ? DIR_SHORT[dirNum] : name] = door;

                // Weights key off the SHORT name for stock exits, and off the
                // verbatim command for special ones (setExitWeight's convention).
                const weight = Number(rawExit.weight);
                if (Number.isFinite(weight) && weight > 0) {
                    room.exitWeights[isStock ? DIR_SHORT[dirNum] : name] = weight;
                }

                // Stock locks are direction numbers; special-exit locks are
                // recorded by destination id (see getSpecialExits).
                if (rawExit.locked) {
                    if (isStock) room.exitLocks.push(dirNum);
                    else room.mSpecialExitLocks.push(dest);
                }

                // Keyed the way doors and weights above are — the SHORT name
                // for a stock direction, the verbatim command for a special
                // exit. getCustomLines1 reads by that key, so storing under the
                // long name left every imported line unreachable.
                applyCustomLine(room, isStock ? DIR_SHORT[dirNum] : name, rawExit.customLine);
            }

            for (const rawStub of (Array.isArray(rawRoom.stubExits) ? rawRoom.stubExits : []) as unknown[]) {
                const name = typeof rawStub === 'string'
                    ? rawStub
                    : String((rawStub as Record<string, unknown>)?.name ?? '');
                const dir = DIR_NUM_BY_NAME[name];
                if (!dir) continue;
                room.stubs.push(dir);
                // A stub can carry a door/lock too, on the same keys as a real
                // exit — it just has no destination.
                const stub = typeof rawStub === 'object' ? rawStub as Record<string, unknown> : {};
                const door = DOOR_VALUE[String(stub.door ?? '')];
                if (door) room.doors[DIR_SHORT[dir]] = door;
                if (stub.locked) room.exitLocks.push(dir);
            }

            // Mudlet smuggles the hidden flag through userData on v20 maps;
            // ingestBinaryRoom lifts this key into the hiddenRooms side-table.
            if (rawRoom.hidden) room.userData[HIDDEN_FALLBACK_KEY] = 'true';

            if (typeof rawRoom.hash === 'string' && rawRoom.hash) hashes[rawRoom.hash] = roomId;

            rooms[roomId] = room;
            area.rooms.push(roomId);
            zLevels.add(room.z);
        }
        area.zLevels = [...zLevels].sort((a, b) => a - b);
    }
    // Mark the parents the file names, as a binary file would carry them, so
    // the load's repair (which drops a parent not marked a zone) keeps them.
    for (const area of Object.values(areas)) {
        const parent = areas[area.zoneAreaRef];
        if (area.zoneAreaRef > 0 && parent) parent.isZone = true;
    }

    const mCustomEnvColors: Record<number, MudletColor> = {};
    for (const entry of (Array.isArray(doc.customEnvColors) ? doc.customEnvColors : []) as Record<string, unknown>[]) {
        const id = Number(entry?.id);
        if (Number.isFinite(id)) mCustomEnvColors[id] = readJsonColor(entry) ?? colorFromRgb24(undefined);
    }

    // `playersRoomId` is Mudlet's per-profile saved room map (mRoomIdHash).
    const mRoomIdHash: Record<string, number> = {};
    const players = doc.playersRoomId;
    if (players && typeof players === 'object' && !Array.isArray(players)) {
        for (const [profile, id] of Object.entries(players as Record<string, unknown>)) {
            const n = Number(id);
            if (Number.isFinite(n)) mRoomIdHash[profile] = n;
        }
    }

    // TMap::readJsonMapFile: environment → colour number, keyed by the
    // environment id as a string.
    const envColors: Record<number, number> = {};
    const envMapping = doc.envToColorMapping;
    if (envMapping && typeof envMapping === 'object' && !Array.isArray(envMapping)) {
        for (const [env, color] of Object.entries(envMapping as Record<string, unknown>)) {
            const id = Number(env);
            const n = Number(color);
            if (Number.isInteger(id) && Number.isFinite(n)) envColors[id] = Math.trunc(n);
        }
    }

    return {
        version: 20,
        envColors, areaNames, mCustomEnvColors,
        mpRoomDbHashToRoomId: hashes,
        mUserData: jsonStringMap(doc.userData),
        mapSymbolFont: DEFAULT_FONT,
        mapFontFudgeFactor: Number(doc.mapSymbolFontFudgeFactor) || 1,
        useOnlyMapFont: !!doc.onlyMapSymbolFontToBeUsed,
        areas, mRoomIdHash, labels, rooms,
    };
}

/** A room or area id the binary reader read unsigned, as the signed int the
 *  file holds. */
function asInt32(value: number): number {
    return Number.isFinite(value) ? value | 0 : value;
}

/**
 * The special exits a Mudlet JSON map marks locked, by command — the unit
 * Mudlet locks them in. The room model only keeps locks by destination, which
 * cannot tell two commands to the same room apart.
 */
function jsonSpecialExitLocks(src: unknown): Map<number, Set<string>> {
    const out = new Map<number, Set<string>>();
    const doc = src as Record<string, unknown> | null;
    if (!doc || !Array.isArray(doc.areas)) return out;
    for (const area of doc.areas as Record<string, unknown>[]) {
        for (const room of (Array.isArray(area?.rooms) ? area.rooms : []) as Record<string, unknown>[]) {
            const id = Number(room?.id);
            if (!Number.isFinite(id)) continue;
            const commands = new Set<string>();
            for (const exit of (Array.isArray(room.exits) ? room.exits : []) as Record<string, unknown>[]) {
                const name = String(exit?.name ?? '');
                if (name && exit.locked && !Object.prototype.hasOwnProperty.call(DIR_NUM_BY_NAME, name)) {
                    commands.add(name);
                }
            }
            out.set(id, commands);
        }
    }
    return out;
}

/** A `{key: value}` object of strings from a JSON document, or `{}` when the
 *  value is absent or not an object. Used for the map-wide user data. */
function jsonStringMap(raw: unknown): Record<string, string> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
    }
    return out;
}

/**
 * A colour out of an object in Mudlet's JSON schema (TMap::readJsonColor):
 * `color32RGBA: [r, g, b, a]` for a translucent colour, `color24RGB: [r, g, b]`
 * for an opaque one. Undefined when the object carries neither.
 *
 * Desktop drops the alpha of a `color32RGBA` on the way in (Mudlet issue
 * #10368); it is kept here, since the writer only uses that key to carry it.
 * The `{r, g, b, a}` object Mudlet Web wrote before it spoke Mudlet's format
 * is still read, so an export from an older build opens.
 */
function readJsonColor(raw: unknown, fallbackAlpha = 255): MudletColor | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const o = raw as Record<string, unknown>;
    if (Array.isArray(o.color32RGBA) || Array.isArray(o.color24RGB)) {
        // TMap::readJsonColor: three or four numbers, each rounded once it is
        // known to be in range. A red, green or blue out of range makes no
        // colour at all; an alpha out of range leaves it opaque, as QColor
        // refuses the whole colour for one.
        const hasAlpha = Array.isArray(o.color32RGBA);
        const t = (hasAlpha ? o.color32RGBA : o.color24RGB) as unknown[];
        if ((t.length !== 3 && t.length !== 4) || t.slice(0, 3).some(v => typeof v !== 'number')) return undefined;
        const component = (v: unknown) => (typeof v === 'number' && v > -0.5 && v < 255.5 ? Math.round(v) : -1);
        const [r, g, b] = [component(t[0]), component(t[1]), component(t[2])];
        if (r < 0 || g < 0 || b < 0) return undefined;
        const a = hasAlpha && t.length === 4 ? component(t[3]) : -1;
        return { spec: 1, r, g, b, alpha: a >= 0 ? a : 255 };
    }
    if ('r' in o || 'g' in o || 'b' in o) {
        return {
            spec: 1,
            r: Number(o.r) || 0,
            g: Number(o.g) || 0,
            b: Number(o.b) || 0,
            alpha: o.a === undefined ? fallbackAlpha : Number(o.a) || 0,
        };
    }
    return undefined;
}

/** The inverse of {@link readJsonColor} (TMap::writeJsonColor): the opaque
 *  form unless the colour is translucent. */
function writeJsonColor(c: { r: number; g: number; b: number; alpha?: number; a?: number }): Record<string, number[]> {
    const alpha = c.alpha ?? c.a ?? 255;
    return alpha < 255
        ? { color32RGBA: [c.r, c.g, c.b, alpha] }
        : { color24RGB: [c.r, c.g, c.b] };
}

/** A label image in Mudlet's JSON schema: base64 PNG split into lines of 64
 *  characters (TArea::writeJsonLabel). */
function labelImageToJson(pixMap: string | Uint8Array): string[] {
    let base64 = '';
    if (typeof pixMap === 'string') base64 = pixMap;
    else {
        let bin = '';
        for (let i = 0; i < pixMap.length; i++) bin += String.fromCharCode(pixMap[i]);
        base64 = btoa(bin);
    }
    return base64.match(/.{1,64}/gs) ?? [];
}

/** The inverse of {@link labelImageToJson}. A plain string — what Mudlet Web
 *  wrote before — is taken as it is. */
function labelImageFromJson(raw: unknown): string {
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) return raw.filter(p => typeof p === 'string').join('');
    return '';
}

/**
 * An area's labels out of Mudlet's JSON schema (TArea::readJsonLabel).
 *
 * `scaledels` is the inverse of the store's `noScaling`, and a label the file
 * does not mention it for is scaled — Mudlet reads the key with a default of
 * true.
 */
function labelsFromJson(raw: unknown, areaUserData: Record<string, string>): MudletLabel[] {
    if (!Array.isArray(raw)) return [];
    const out: MudletLabel[] = [];
    for (const entry of raw as Record<string, unknown>[]) {
        if (!entry || typeof entry !== 'object') continue;
        const id = Number(entry.id);
        if (!Number.isFinite(id)) continue;
        const pos = Array.isArray(entry.coordinates) ? entry.coordinates : [];
        const size = Array.isArray(entry.size) ? entry.size : [];
        const colors = Array.isArray(entry.colors) ? entry.colors : [];
        const font = (entry.font && typeof entry.font === 'object' ? entry.font : {}) as Record<string, unknown>;
        const label: MapLabel = {
            id,
            pos: [Number(pos[0]) || 0, Number(pos[1]) || 0, Number(pos[2]) || 0],
            size: [Number(size[0]) || 0, Number(size[1]) || 0],
            text: typeof entry.text === 'string' ? entry.text : '',
            fgColor: readJsonColor(colors[0], 255) ?? colorFromRgb24(undefined, 255),
            bgColor: readJsonColor(colors[1], 50) ?? colorFromRgb24(undefined, 50),
            pixMap: labelImageFromJson(entry.image),
            showOnTop: !!entry.showOnTop,
            noScaling: entry.scaledels === undefined ? false : !entry.scaledels,
        };
        if (typeof font.family === 'string' && font.family) {
            label.fontName = font.family;
            const points = Number(font.pointSize);
            if (Number.isFinite(points) && points > 0) label.fontSize = points;
            if (typeof font.weight === 'number' && Number.isFinite(font.weight)) label.fontWeight = Math.trunc(font.weight);
            if (font.italic === true) label.fontItalic = true;
        }
        // The export writes no outline colour (TArea::writeJsonLabel), so a
        // label takes the copy a binary save kept in the area's user data. A
        // newer desktop writes the field, which is read when it is there.
        const outline = readJsonColor(entry.outlineColor);
        if (outline) label.outlineColor = outline;
        else restoreLabelOutline(label, areaUserData);
        out.push(label);
    }
    return out;
}

/**
 * Attach one exit's `customLine` to the room's four parallel line records.
 * Keyed like setCustomLine: canonical long name for a stock direction, the
 * verbatim command for a special exit — which is exactly the JSON's `name`.
 */
function applyCustomLine(room: MudletRoom, key: string, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const line = raw as Record<string, unknown>;
    const coords = Array.isArray(line.coordinates) ? line.coordinates : [];
    const points = coords
        .filter((p): p is unknown[] => Array.isArray(p))
        .map(p => [Number(p[0]) || 0, Number(p[1]) || 0] as [number, number]);
    if (points.length === 0) return;
    room.customLines[key] = points;
    room.customLinesColor[key] = readJsonColor(line) ?? colorFromRgb24(undefined);
    room.customLinesArrow[key] = !!line.endsInArrow;
    // Mudlet omits `style` for the default solid line.
    room.customLinesStyle[key] = PEN_STYLE_NUM[String(line.style ?? 'solid line')] ?? 1;
}

/**
 * Apply `symbol.color24RGB` from a Mudlet JSON map onto the store's per-room
 * char-colour side table. Separate from the conversion above because
 * MudletRoom carries no charColor field, so this can only run once
 * loadFromBinary has created the rooms.
 */
function applyJsonSymbolColors(src: unknown, store: MapStore): void {
    const doc = src as Record<string, unknown> | null;
    if (!doc || !Array.isArray(doc.areas)) return;
    for (const area of doc.areas as Record<string, unknown>[]) {
        for (const room of (Array.isArray(area?.rooms) ? area.rooms : []) as Record<string, unknown>[]) {
            const sym = room?.symbol;
            if (!sym || typeof sym !== 'object') continue;
            const c = readJsonColor(sym);
            if (!c) continue;
            const id = Number(room.id);
            if (!Number.isFinite(id)) continue;
            store.setRoomCharColor(id, c.r, c.g, c.b, c.alpha);
        }
    }
}

/**
 * Apply a Mudlet JSON map's per-room border colour and width onto the store's
 * side tables. Border was the one documented field the converter above dropped,
 * for the same reason the symbol colour needs this treatment: MudletRoom has
 * nowhere to carry it, so it can only be applied once loadFromBinary has made
 * the rooms.
 */
function applyJsonRoomBorders(src: unknown, store: MapStore): void {
    const doc = src as Record<string, unknown> | null;
    if (!doc || !Array.isArray(doc.areas)) return;
    for (const area of doc.areas as Record<string, unknown>[]) {
        for (const room of (Array.isArray(area?.rooms) ? area.rooms : []) as Record<string, unknown>[]) {
            const id = Number(room?.id);
            if (!Number.isFinite(id)) continue;
            // Mudlet writes `border: {color24RGB|color32RGBA, thickness}`.
            // The flat borderColor24RGB/borderWidth pair is what Mudlet Web
            // wrote before, still read so its older exports open.
            const border = room.border && typeof room.border === 'object'
                ? room.border as Record<string, unknown>
                : undefined;
            const colour = border
                ? readJsonColor(border)
                : Array.isArray(room.borderColor24RGB) ? colorFromRgb24(room.borderColor24RGB) : undefined;
            if (colour) store.setRoomBorderColor(id, colour.r, colour.g, colour.b, colour.alpha);
            const width = Number(border ? border.thickness : room.borderWidth);
            if (Number.isFinite(width)) store.setRoomBorderThickness(id, width);
        }
    }
}

export function makeArea(): MudletArea {
    return {
        rooms: [], zLevels: [], mAreaExits: {}, gridMode: false,
        max_x: 0, max_y: 0, max_z: 0, min_x: 0, min_y: 0, min_z: 0,
        span: [0, 0, 0], xmaxForZ: {}, ymaxForZ: {}, xminForZ: {}, yminForZ: {},
        pos: [0, 0, 0], isZone: false, zoneAreaRef: 0, userData: {},
    };
}

/**
 * A map label as Mudlet Web stores it: the binary-map reader's shape plus the fields
 * Mudlet's `TMapLabel` carries that the label record in its map file does not —
 * the font and outline colour (which a v20 file keeps in the area's user data,
 * see restoreLabelFallbacks / labelFallbackEntries) and the `temporary` flag
 * (never saved). All optional, so a label read back without them stays valid.
 */
export interface MapLabel extends MudletLabel {
    fontName?: string;
    fontSize?: number;
    /** QFont weight and italic flag, carried only so a label read from a
     *  desktop file writes its `system.labelFont_N` back unchanged. */
    fontWeight?: number;
    fontItalic?: boolean;
    temporary?: boolean;
    outlineColor?: MudletColor;
}

/**
 * The optional tail of Mudlet's `createMapLabel` — everything after the two
 * colours. Defaults here are Mudlet's own (TLuaInterpreter::createMapLabel),
 * not zero values: omitting them has to produce the label Mudlet would.
 */
export interface MapLabelOptions {
    /** Map units per rendered pixel; divides the measured text box. Default 30. */
    zoom?: number;
    /** Point size the text is measured at. Default 50. */
    fontSize?: number;
    /** Paint above rooms rather than below them. Default true. */
    showOnTop?: boolean;
    /** Keep a fixed on-screen size instead of scaling with the map. Default true. */
    noScaling?: boolean;
    /** Font family; empty/absent means the default face. */
    fontName?: string;
    /** Foreground (and outline) alpha, 0-255. Default 255. */
    fgAlpha?: number;
    /** Background alpha, 0-255. Default 50 — Mudlet's labels are mostly see-through. */
    bgAlpha?: number;
    /** Excluded from the map save. Default false. */
    temporary?: boolean;
    /** Text outline colour. Defaults to the foreground colour, which is Mudlet's
     *  way of saying "no outline" — it only draws one when the two differ. */
    outline?: { r: number; g: number; b: number };
}

/** The pixel size of a label's image — a PNG, as a base64 string or bytes —
 *  read from its IHDR header, or null when it is not one. */
function labelImageSize(pixMap: unknown): { width: number; height: number } | null {
    let bytes: Uint8Array;
    if (typeof pixMap === 'string') {
        try {
            bytes = Uint8Array.from(atob(pixMap.slice(0, 32)), c => c.charCodeAt(0));
        } catch {
            return null;
        }
    } else if (pixMap instanceof Uint8Array) {
        bytes = pixMap;
    } else {
        return null;
    }
    if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

/** `value` when it is a usable positive number, else `fallback`. */
function numOr(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Round and clamp to a 0-255 colour channel / alpha. */
function clampByte(n: number): number {
    return Math.max(0, Math.min(255, Math.round(n)));
}

/**
 * The map-unit size of a text label's box, mirroring TMap::createMapLabel: it
 * renders the text into a pixmap at `fontSize` points, takes the bounding
 * rectangle QPainter measured, and divides both sides by `zoom`.
 *
 * There is no text-metric engine on this side, so the pixel box is estimated
 * from the point size — Qt's default proportional face averages ~0.55em of
 * advance per character and ~1.4em of line height. That approximation is only
 * ever the label's *box*; the renderer sizes the drawn glyphs from it, so being
 * a few percent out shifts the label's scale, it does not misplace it.
 */
function labelBoxSize(text: string, fontSize: number, zoom: number): [number, number] {
    const widthPx = Math.max(1, text.length) * fontSize * 0.55;
    const heightPx = fontSize * 1.4;
    return [widthPx / zoom, heightPx / zoom];
}

export interface MapLabelInfo {
    X: number; Y: number; Z: number;
    Width: number; Height: number;
    Text: string;
    Pixmap: string;
    OnTop: boolean;
    Scaling: boolean;
    Temporary: boolean;
    FgColor: { r: number; g: number; b: number };
    BgColor: { r: number; g: number; b: number };
}

export type MapLabelLookup =
    | { ok: false; err: 'noarea' | 'noid' }
    | { ok: true; single: MapLabelInfo }
    | { ok: true; multi: Record<number, MapLabelInfo> };

/**
 * TMap's restoreLabelFontFromUserData + restoreLabelOutlineColorFromUserData:
 * take the label's `system.labelFont_N` ("family|pointSize|weight|italic") and
 * `system.labelOutlineColor_N` ("r|g|b|a") out of its area's user data. The key
 * goes either way; a value without exactly four parts is dropped, as desktop
 * drops it with a warning.
 */
function restoreLabelFallbacks(label: MapLabel, userData: Record<string, string>): void {
    const fontKey = labelFontKey(label.id);
    if (fontKey in userData) {
        const parts = String(userData[fontKey]).split('|');
        delete userData[fontKey];
        if (parts.length === 4) {
            label.fontName = parts[0] || undefined;
            label.fontSize = Math.trunc(Number(parts[1])) || 0;
            label.fontWeight = Math.trunc(Number(parts[2])) || 0;
            label.fontItalic = Math.trunc(Number(parts[3])) !== 0;
        }
    }
    restoreLabelOutline(label, userData);
}

/** TMap::restoreLabelOutlineColorFromUserData, on its own: the JSON import
 *  reads it only for a label with no outline colour of its own. */
function restoreLabelOutline(label: MapLabel, userData: Record<string, string>): void {
    const outlineKey = labelOutlineKey(label.id);
    if (outlineKey in userData) {
        const parts = String(userData[outlineKey]).split('|');
        delete userData[outlineKey];
        if (parts.length === 4) {
            const [r, g, b, a] = parts.map(p => clampByte(Math.trunc(Number(p)) || 0));
            label.outlineColor = { spec: 1, alpha: a, r, g, b };
        }
    }
}

/**
 * The area user-data entries TMap::serialize writes for a permanent label: the
 * font only when it has a family (a `createMapLabel` with no font name has
 * none), the outline colour always — black when the label never had one,
 * TMapLabel's default.
 */
function labelFallbackEntries(label: MapLabel): Record<string, string> {
    const out: Record<string, string> = {};
    if (label.fontName) {
        out[labelFontKey(label.id)] = [
            label.fontName,
            Math.trunc(label.fontSize ?? 0),
            label.fontWeight ?? QFONT_NORMAL_WEIGHT,
            label.fontItalic ? 1 : 0,
        ].join('|');
    }
    const o = label.outlineColor;
    out[labelOutlineKey(label.id)] = o ? `${o.r}|${o.g}|${o.b}|${o.alpha}` : '0|0|0|255';
    return out;
}

function labelToInfo(l: MapLabel): MapLabelInfo {
    let pixmap = '';
    const pm = l.pixMap as unknown;
    if (typeof pm === 'string') pixmap = pm;
    else if (pm && typeof Buffer !== 'undefined') {
        try { pixmap = Buffer.from(pm as Uint8Array).toString('base64'); }
        catch { pixmap = ''; }
    }
    return {
        X: l.pos[0], Y: l.pos[1], Z: Math.round(l.pos[2]),
        Width: l.size[0], Height: l.size[1],
        Text: l.text,
        Pixmap: pixmap,
        OnTop: l.showOnTop,
        Scaling: !l.noScaling,
        // Mudlet runtime flag; binary maps never carry it, so a label read back
        // from one is never temporary — only the create calls can set it.
        Temporary: l.temporary ?? false,
        FgColor: { r: l.fgColor.r, g: l.fgColor.g, b: l.fgColor.b },
        BgColor: { r: l.bgColor.r, g: l.bgColor.g, b: l.bgColor.b },
    };
}

/** Mudlet room highlight: two-color radial gradient with per-color alpha and
 *  a radius factor. Rendered by MudletHighlightOverlay. Despite the suffix
 *  naming, Mudlet's gradient puts color2 at the *centre* and color1 at the
 *  *outer* ring (T2DMap::drawRoom: setColorAt(0, color2), setColorAt(0.85,
 *  color1)). */
export interface RoomHighlight {
    r1: number; g1: number; b1: number;
    r2: number; g2: number; b2: number;
    a1: number; a2: number;
    radius: number;
}

/** Mudlet registerMapInfo callback result. Returned by the LuaRuntime
 *  evaluator after invoking a registered contributor; `null` when the
 *  callback returned an empty string / nothing, or when the evaluator
 *  itself failed (the Lua error is reported via showHandlerError, not here). */
export interface MapInfoResult {
    label: string;
    text: string;
    isBold: boolean;
    isItalic: boolean;
    color?: { r: number; g: number; b: number };
}

/** A registered Mudlet `registerMapInfo` contributor.
 *
 *  Two kinds exist. Script-registered ones carry a `callbackId` that indexes
 *  into the Lua-side `__mudlet_cb` registry; the LuaRuntime evaluator dispatches
 *  to it, and they start disabled (Mudlet semantics — caller must
 *  `enableMapInfo(label)` to show it). Built-in ones (`builtin: true`,
 *  `callbackId: null`) mirror Mudlet's native "Short"/"Full" contributors —
 *  they're evaluated directly from MapStore data (see `builtinMapInfo`), don't
 *  depend on a live Lua runtime, and can't be removed via `killMapInfo`. */
export interface MapInfoContributor {
    label: string;
    callbackId: number | null;
    enabled: boolean;
    builtin?: boolean;
}

/** Native evaluator for a built-in contributor — same argument shape as the
 *  Lua-backed `mapInfoEvaluator`, but reads MapStore data directly instead of
 *  calling into Lua. */
type NativeMapInfoFn = (
    roomId: number | null,
    selectionSize: number,
    areaId: number,
    displayedAreaId: number,
) => Omit<MapInfoResult, 'label'> | null;

export interface MapEventEntry {
    /** Stable id used by removeMapEvent and as a parent reference. */
    uniqueName: string;
    /** Event name passed to raiseEvent on click. */
    eventName: string;
    /** uniqueName of a parent entry that this is nested under, or null for top-level. */
    parent: string | null;
    /** Label rendered in the context menu. Defaults to uniqueName when unspecified. */
    displayName: string;
    /** Extra arguments captured by addMapEvent. Mudlet's "selection" branch
     *  (the one Mudlet Web mirrors, since the right-clicked room is treated as the
     *  selection) discards these — kept for parity with the registration API. */
    args: unknown[];
}

export interface MapMenuEntry {
    /** Stable id used by removeMapMenu and as a parent reference from
     *  addMapEvent/addMapMenu entries. */
    name: string;
    /** name of a parent menu this is nested under, or null for top-level. */
    parent: string | null;
    /** Label rendered for the submenu. Defaults to name when unspecified. */
    displayName: string;
}

/**
 * One thing wrong with the map, as {@link MapStore.auditExits} found it.
 *
 * Desktop's counterpart is a formatted line appended to three lists keyed by
 * scope (whole map / area / room, `TMap::appendRoomErrorMsg` and friends); the
 * scope is a field here so a caller can group, filter or link to the room
 * rather than only print. `severity` matches the `[ WARN ]` / `[ INFO ]`
 * prefixes Mudlet writes, which its console colours off.
 */
export interface MapIssue {
    /** `warn` for something broken, `info` for something merely surplus. */
    severity: 'warn' | 'info';
    /** The room the issue is about, when it is about one. */
    roomId?: number;
    /** The area the issue is about, when it is about one. */
    areaId?: number;
    /** The sentence to show, without the `[ WARN ]  - ` prefix. */
    message: string;
    /** Desktop writes this one only to the report in log/errors.txt
     *  (`appendRoomErrorMsg` with no `postMessage` twin), never on screen. */
    fileOnly?: boolean;
}

/** TMap::createFileHeaderLine: a title centred in a 78-column rule of `fill`. */
function mapReportHeaderLine(title: string, fill: string): string {
    if (title.length > 76) return `${title}\n`;
    const rule = fill.repeat(Math.floor((78 - title.length) / 2));
    return `${rule} ${title} ${rule}\n`;
}

/** Qt::ISODate for the local time, as desktop's report titles carry it. */
export function mapReportTimestamp(now = new Date()): string {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
        + `T${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
}

export class MapStore {
    private rooms = new Map<number, MudletRoom>();
    private areas = new Map<number, MudletArea>();
    private areaNames = new Map<number, string>();
    private hashToRoom = new Map<string, number>();
    private labels = new Map<number, MapLabel[]>();
    private envColors = new Map<number, number>();
    private nextRoomId = 1;
    private nextAreaId = 1;
    /** Where TRoomDB::createNewAreaID starts looking: just past the last id it
     *  handed out, so a deleted area's number is not handed straight back. */
    private areaIdHint = 1;
    /** Installed by `setExitWeightFilter`; consulted per exit in findPath. */
    private exitWeightFilter: ExitWeightFilter | null = null;
    /** TMap::mScriptCallbackDepth — how many script callbacks the map is
     *  inside (the exit weight filter, a map info contributor). Desktop holds
     *  raw room and area pointers across both, so rooms and areas may not be
     *  deleted, nor the map replaced, while it is above zero; Mudlet Web keeps
     *  the same rule so a script behaves the same on both. */
    private scriptCallbackDepth = 0;
    /** TMap::mGraphBuildInProgress — the exit weight filter is being asked
     *  about the map's exits, and a search started from inside it is refused. */
    private graphBuilding = false;
    // In-flight state for a three-phase binary load (beginBinaryLoad →
    // ingestBinaryRooms* → endBinaryLoad). Empty/false outside a load.
    private pendingBinaryHashIndex: Record<string, number> = {};
    private pendingBinaryHadSelection = false;
    /** Whether the load in flight lifts the v20 `system.*` fallback keys out
     *  of user data. True for a binary file (and the binary-model JSON that
     *  toJsonString writes); false while reading Mudlet's own JSON format,
     *  whose reader leaves user data exactly as the file has it. */
    private liftFileFallbacks = true;
    /** TArea::mLast2DMapZoom — keyed by the area object so it follows an area
     *  the audit renumbers and goes when the area does. Absent means "never
     *  set", which reads back as the default zoom. */
    private areaZooms = new WeakMap<MudletArea, number>();
    /** What the last import's audit found and repaired, for whoever loaded the
     *  map to report. Read through {@link takeAuditIssues}. */
    private lastAuditIssues: MapIssue[] = [];
    private version = 0;
    private subscribers = new Set<() => void>();
    private notifyPending = false;
    // Highlights are a paint-only overlay — they don't affect room/area/exit
    // data, so they go through their own subscription channel. Routing them
    // through the general `notify()` would force MudletMapReader to rebuild
    // its entire snapshot (toMudletMap + readerExport cloneDeep) on every
    // highlightRoom/unHighlightRoom call, which during a speedwalk (where a
    // mapper script updates highlights per move) blocks the main thread for
    // hundreds of ms per step.
    private highlightSubscribers = new Set<() => void>();
    private highlightNotifyPending = false;
    // Map-room selection (Mudlet getMapSelection / clearMapSelection). Selection
    // is paint-only — it never touches room/area/exit data — so it rides its
    // own channel just like highlights to keep MudletMapReader / MapPanel's
    // syncFromStore out of the hot path on every click. `center` is the most
    // recently single-clicked room; Mudlet returns it in the selection table.
    private selectedRooms = new Set<number>();
    private selectionCenter: number | null = null;
    private selectionVersion = 0;
    private selectionSubscribers = new Set<() => void>();
    private selectionNotifyPending = false;
    private mapEvents = new Map<string, MapEventEntry>();
    private mapMenus = new Map<string, MapMenuEntry>();
    private customEnvColors = new Map<number, MudletColor>();
    /** roomID → the special-exit COMMANDS locked on it. See
     *  {@link lockedSpecialCommands}. */
    private specialExitLocks = new Map<number, Set<string>>();
    private roomHighlights = new Map<number, RoomHighlight>();
    private mapUserData: Record<string, string> = {};
    // Player's current room id, mirrors Mudlet's mRoomIdHash[host.getName()].
    // Updated by centerview (matching Mudlet's centerview-sets-player-room
    // behavior). Read by getPlayerRoom; returns null when unset or the room
    // has since been deleted.
    private playerRoomId: number | null = null;
    // Mudlet stores the per-profile player room inside the map file as
    // mRoomIdHash (profileName → roomId), so reopening a map restores the
    // position without any centerview. We keep the whole hash loaded so other
    // profiles' entries survive a save (Mudlet's "don't clobber shared maps"
    // behavior); our own entry is (re)derived from playerRoomId on export.
    private mRoomIdHash: Record<string, number> = {};
    /** Mudlet's mProfileName — the key into mRoomIdHash for this profile's saved
     *  player room. Set by ScriptingEngine to the connection name before the map
     *  loads. Empty string when unknown (then no position is restored/saved). */
    profileName = '';
    // Set by LuaRuntime so dispatchMapEvent can fire raiseEvent into the runtime.
    // Cleared on runtime teardown to avoid firing into a closed lua_State.
    private mapEventDispatcher: ((eventName: string, args: unknown[]) => void) | null = null;
    /** Moves on whenever the whole map is replaced or cleared (TRoomDB's
     *  mMapGeneration), so a deleteArea still reporting the children it moved
     *  up can tell that a handler has thrown that map away. */
    mapGeneration = 0;
    /** The children the last {@link deleteArea} moved up, for the caller to
     *  report as sysAreaParentChanged once the delete is done. */
    private lastAreaReparent: { areaId: number; parentId: number | null; children: number[]; generation: number } | null = null;
    // Mudlet registerMapInfo contributors. Insertion-ordered so the panel renders
    // entries in registration order (Mudlet behaves the same). Seeded in the
    // constructor with the two built-in contributors ("Short", "Full").
    private mapInfoContributors: MapInfoContributor[] = [];
    // Labels that are switched *on* but have no contributor registered under them
    // right now. Mudlet models the enabled set as a plain QSet<QString> of names
    // (Host::mMapInfoContributors) kept entirely separate from the contributor
    // registry, so `setConfig("showMapInfo", label)` may name something that has
    // not been registered yet — and it takes effect the moment it is. Mudlet Web hangs
    // `enabled` off the contributor itself, so this set carries the other half of
    // Mudlet's model: names waiting for a contributor. It also survives Lua
    // teardown (see clearMapInfoContributors), matching the host-level lifetime
    // of Mudlet's set.
    private pendingMapInfoEnabled = new Set<string>();
    // Native evaluators for the built-in contributors, keyed by label. Read by
    // evaluateMapInfos when a contributor is `builtin` — they don't go through
    // the Lua evaluator, so they keep working with no scripts loaded.
    private builtinMapInfo = new Map<string, NativeMapInfoFn>();
    // Set by LuaRuntime so evaluateMapInfos can invoke each contributor's
    // Lua callback and capture its multi-return. Cleared on runtime teardown
    // alongside the contributor list — the cb ids are runtime-scoped.
    private mapInfoEvaluator:
        | ((callbackId: number, roomId: number | null, selectionSize: number, areaId: number, displayedAreaId: number) => Omit<MapInfoResult, 'label'> | null)
        | null = null;

    constructor() {
        this.seedBuiltinMapInfo();
        this.restore16ColorSet();
    }

    subscribe(cb: () => void): () => void {
        this.subscribers.add(cb);
        return () => this.subscribers.delete(cb);
    }

    /** Subscribe to highlight-set changes only (highlightRoom / unHighlightRoom
     *  and bulk clears via newEmptyMap / loadFromBinary). MudletHighlightOverlay
     *  uses this so it re-renders without forcing a full MudletMapReader rebuild. */
    subscribeHighlights(cb: () => void): () => void {
        this.highlightSubscribers.add(cb);
        return () => this.highlightSubscribers.delete(cb);
    }

    /** Subscribe to selection changes (selectMapRoom / toggleMapRoomSelection /
     *  clearMapSelection and the bulk clears in newEmptyMap / loadFromBinary).
     *  MapSelectionOverlay rides this so per-click repaints stay off the main
     *  store-notify channel. */
    subscribeSelection(cb: () => void): () => void {
        this.selectionSubscribers.add(cb);
        return () => this.selectionSubscribers.delete(cb);
    }

    private notify(): void {
        this.version++;
        if (this.notifyPending) return;
        this.notifyPending = true;
        queueMicrotask(() => {
            this.notifyPending = false;
            for (const cb of this.subscribers) cb();
        });
    }

    private notifyHighlights(): void {
        if (this.highlightNotifyPending) return;
        this.highlightNotifyPending = true;
        queueMicrotask(() => {
            this.highlightNotifyPending = false;
            for (const cb of this.highlightSubscribers) cb();
        });
    }

    private notifySelection(): void {
        this.selectionVersion++;
        if (this.selectionNotifyPending) return;
        this.selectionNotifyPending = true;
        queueMicrotask(() => {
            this.selectionNotifyPending = false;
            for (const cb of this.selectionSubscribers) cb();
        });
    }

    /** Monotonic counter incremented on every mutation. Live readers compare
     *  the snapshot they cached against this to decide whether to rebuild. */
    getVersion(): number { return this.version; }

    isEmpty(): boolean { return this.rooms.size === 0; }

    private initialized = false;

    /** True once newEmptyMap() has been called — the store is ready for scripting even with 0 rooms. */
    isInitialized(): boolean { return this.initialized; }

    /** Initialize with a single default area so scripts can start adding rooms immediately. */
    newEmptyMap(): void {
        this.mapGeneration++;
        this.rooms.clear();
        this.areas.clear();
        this.areaNames.clear();
        this.hashToRoom.clear();
        this.labels.clear();
        this.envColors.clear();
        this.customEnvColors.clear();
        this.restore16ColorSet();
        this.roomCharColors.clear();
        this.roomBorderColors.clear();
        this.roomBorderThicknesses.clear();
        // Keyed by room id, so a lock left over from the map being replaced
        // would land on whichever room of the next one has that number.
        this.specialExitLocks.clear();
        this.unsetCharColorRooms.clear();
        if (this.hiddenRooms.size > 0) { this.hiddenRooms.clear(); this.hiddenVersion++; }
        this.roomHighlights.clear();
        const hadSelection = this.selectedRooms.size > 0 || this.selectionCenter != null;
        this.selectedRooms.clear();
        this.selectionCenter = null;
        this.mapUserData = {};
        this.playerRoomId = null;
        this.mRoomIdHash = {};
        // An unread report belongs to the map that is being thrown away.
        this.lastAuditIssues = [];
        this.nextRoomId = 1;
        this.nextAreaId = 2;        // -1 is reserved below
        this.areaIdHint = 1;
        const defaultArea = makeArea();
        defaultArea.zLevels = [0];
        this.areas.set(-1, defaultArea);
        this.areaNames.set(-1, DEFAULT_AREA_NAME);
        this.initialized = true;
        this.notify();
        this.notifyHighlights();
        if (hadSelection) this.notifySelection();
    }

    /**
     * Replace the store's contents with a parsed Mudlet binary map. Loads
     * rooms, areas, area names, hashes, labels, custom env colors, env color
     * palette, and map-level user data. Bumps the id cursors past any binary
     * ids so subsequent {@link createRoomID} / {@link addAreaName} calls don't
     * collide. One notification fires at the end of the batch.
     */
    loadFromBinary(mudletMap: MudletMap, audit = true): void {
        this.beginBinaryLoad(mudletMap);
        for (const [k, room] of Object.entries(mudletMap.rooms ?? {})) {
            this.ingestBinaryRoom(Number(k), room);
        }
        this.endBinaryLoad(audit);
    }

    /**
     * Header phase of a streamed binary load — everything in a Mudlet map
     * except the rooms (see `MudletMapReader.streamRooms`). Wipes the store and
     * applies areas / names / labels / colours / user data, then leaves it open
     * for {@link ingestBinaryRooms} batches. Nothing is notified until
     * {@link endBinaryLoad}, so subscribers never observe a half-loaded map.
     *
     * {@link loadFromBinary} is this same three-phase sequence run eagerly over
     * an already-materialised map.
     */
    beginBinaryLoad(header: MudletMapHeader): void {
        this.mapGeneration++;
        this.rooms.clear();
        this.areas.clear();
        this.areaNames.clear();
        this.hashToRoom.clear();
        this.labels.clear();
        this.envColors.clear();
        this.customEnvColors.clear();
        this.restore16ColorSet();
        this.roomCharColors.clear();
        this.roomBorderColors.clear();
        this.roomBorderThicknesses.clear();
        // Keyed by room id, so a lock left over from the map being replaced
        // would land on whichever room of the next one has that number.
        this.specialExitLocks.clear();
        this.unsetCharColorRooms.clear();
        if (this.hiddenRooms.size > 0) { this.hiddenRooms.clear(); this.hiddenVersion++; }
        this.roomHighlights.clear();
        this.pendingBinaryHadSelection = this.selectedRooms.size > 0 || this.selectionCenter != null;
        this.selectedRooms.clear();
        this.selectionCenter = null;
        // Carry the whole profile→room hash so a later save preserves the
        // positions of profiles other than ours; our player room is restored
        // from it in endBinaryLoad once the rooms exist.
        this.mRoomIdHash = { ...(header.mRoomIdHash ?? {}) };
        this.playerRoomId = null;
        // Applied in endBinaryLoad — the hash→id table is authoritative over
        // whatever the rooms themselves claim, so it can only be folded in
        // after every room has landed.
        this.pendingBinaryHashIndex = header.mpRoomDbHashToRoomId ?? {};

        for (const [k, area] of Object.entries(header.areas ?? {})) {
            const id = Number(k);
            // The reader takes an area's room list as unsigned; a room id
            // below one comes out 2^32 too big, and the audit needs it as the
            // number the file meant.
            area.rooms = (area.rooms ?? []).map(asInt32);
            // TMap::restore (v17-v20) takes the zoom fallback out of the
            // area's user data — scripts never see it — and keeps it only
            // when it is at or above the minimum zoom.
            if (area.userData && AREA_ZOOM_KEY in area.userData) {
                const zoom = Number(area.userData[AREA_ZOOM_KEY]);
                delete area.userData[AREA_ZOOM_KEY];
                if (Number.isFinite(zoom) && zoom >= MapStore.MIN_MAP_ZOOM) this.areaZooms.set(area, zoom);
            }
            this.areas.set(id, area);
            if (id >= this.nextAreaId) this.nextAreaId = id + 1;
        }
        // Mudlet's TRoomDB area-name audit (TRoomDB.cpp:1178-1222). Area names
        // are a key, not a label: getAreaTable() is name -> id and setAreaName
        // refuses a duplicate, so a map that arrives with two areas sharing one
        // name is in a state the API would never let you build — and the second
        // area becomes unreachable by name, which is how the Achaea fixture's
        // 379 areas read back as 373.
        //
        // The repair is Mudlet's: an empty name becomes the unnamed-area name,
        // and a name already taken is suffixed "_001", "_002", … — with any
        // existing three-digit suffix chopped off first, so a second pass over
        // an already-audited map does not stack them.
        //
        // The names a file gives are taken first and the empty ones named after
        // them, so an area with no name never takes one a later area in the file
        // has; the default area keeps its own name when it has none, unless
        // another area has that.
        const takenNames = new Set<string>();
        const claim = (id: number, wanted: string) => {
            let name = wanted;
            if (takenNames.has(name)) {
                if (/_\d{3}$/.test(name)) name = name.slice(0, -4);
                let suffix = 0;
                let candidate: string;
                do {
                    candidate = `${name}_${String(++suffix).padStart(3, '0')}`;
                } while (takenNames.has(candidate));
                name = candidate;
            }
            takenNames.add(name);
            this.areaNames.set(id, name);
        };
        const entries = Object.entries(header.areaNames ?? {});
        for (const [k, rawName] of entries) if (rawName) claim(Number(k), rawName);
        for (const [k, rawName] of entries) {
            if (rawName) continue;
            const id = Number(k);
            claim(id, id === -1 && !takenNames.has(DEFAULT_AREA_NAME) ? DEFAULT_AREA_NAME : UNNAMED_AREA_NAME);
        }
        for (const [k, labels] of Object.entries(header.labels ?? {})) {
            // Normalize pixmaps to base64 strings up-front. Heavy Buffer
            // payloads here would later get walked by lodash.cloneDeep inside
            // readerExport on every renderer refresh — see MudletMapReader for
            // the strip/patch dance that depends on this normalization.
            const normalized = labels.map(l => {
                const pm = l.pixMap as unknown;
                if (typeof pm === 'string') return l;
                if (!pm) return l;
                try { return { ...l, pixMap: Buffer.from(pm as Uint8Array).toString('base64') }; }
                catch { return { ...l, pixMap: '' }; }
            });
            // The label font and outline colour ride in the area's user data
            // (restoreLabelFontFromUserData / restoreLabelOutlineColorFromUserData),
            // taken out as each label of an existing area is read.
            const areaUserData = this.liftFileFallbacks ? this.areas.get(Number(k))?.userData : undefined;
            if (areaUserData) {
                for (const label of normalized as MapLabel[]) restoreLabelFallbacks(label, areaUserData);
            }
            this.labels.set(Number(k), normalized);
        }
        // Whatever the labels did not take is for labels that no longer exist.
        if (this.liftFileFallbacks) {
            for (const area of this.areas.values()) if (area.userData) dropFileOnlyUserData(area.userData);
        }
        for (const [k, c] of Object.entries(header.mCustomEnvColors ?? {})) {
            this.customEnvColors.set(Number(k), c);
        }
        // 257-272 are the profile's sixteen map colours, not the file's: both
        // of desktop's loaders call restore16ColorSet once the file's colours
        // are in, putting the profile's back over whatever the file held.
        this.restore16ColorSet();
        for (const [k, v] of Object.entries(header.envColors ?? {})) {
            this.envColors.set(Number(k), v);
        }
        this.mapUserData = { ...(header.mUserData ?? {}) };
    }

    /**
     * Room phase of a streamed binary load. Call any number of times between
     * {@link beginBinaryLoad} and {@link endBinaryLoad}; each batch is folded
     * into the store as it arrives, so the worker never has to hold (nor the
     * structured clone carry) the whole room graph at once.
     */
    ingestBinaryRooms(rooms: Iterable<readonly [number, MudletRoom]>): void {
        for (const [id, room] of rooms) this.ingestBinaryRoom(id, room);
    }

    private ingestBinaryRoom(id: number, room: MudletRoom): void {
        // v20 maps (and older) have no dedicated isHidden field on TRoom;
        // Mudlet smuggles it through userData["system.fallback_hidden"]
        // (TRoom.cpp:894-899). Take the key out and lift it to our
        // side-table so the rest of the codebase only deals with the
        // in-memory hiddenRooms set. The key is removed regardless of
        // value, matching Mudlet's QMap::take semantics.
        const fallback = room.userData?.[HIDDEN_FALLBACK_KEY];
        if (fallback !== undefined) {
            delete room.userData[HIDDEN_FALLBACK_KEY];
            if (fallback === 'true') this.hiddenRooms.add(id);
        }
        if (this.liftFileFallbacks && room.userData) {
            // TRoom::restore, version < 21: the symbol colour is taken out of
            // the user data (QColor(name) — "#rrggbb", so always opaque).
            if (SYMBOL_COLOR_FALLBACK_KEY in room.userData) {
                const c = parseQColorName(room.userData[SYMBOL_COLOR_FALLBACK_KEY]);
                delete room.userData[SYMBOL_COLOR_FALLBACK_KEY];
                if (c) this.roomCharColors.set(id, { spec: 1, alpha: c.a, r: c.r, g: c.g, b: c.b });
            }
            // The border is taken out (TRoom::restore), so a script never sees
            // the keys a save writes it under.
            const border = parseQColorName(room.userData[BORDER_COLOR_KEY]);
            if (border) this.roomBorderColors.set(id, border);
            delete room.userData[BORDER_COLOR_KEY];
            if (BORDER_THICKNESS_KEY in room.userData) {
                // QString::toInt: a whole decimal number or nothing.
                const raw = String(room.userData[BORDER_THICKNESS_KEY]).trim();
                delete room.userData[BORDER_THICKNESS_KEY];
                const t = /^[+-]?\d+$/.test(raw) ? Number(raw) : 0;
                if (t > 0 && t <= 10) this.roomBorderThicknesses.set(id, t);
            }
        }
        // Special exit destinations are read unsigned, like area room lists.
        for (const [command, dest] of Object.entries(room.mSpecialExits ?? {})) {
            room.mSpecialExits[command] = asInt32(dest);
        }
        if (room.mSpecialExitLocks) room.mSpecialExitLocks = room.mSpecialExitLocks.map(asInt32);
        this.rooms.set(id, room);
        if (room.hash) this.hashToRoom.set(room.hash, id);
        if (id >= this.nextRoomId) this.nextRoomId = id + 1;
    }

    /**
     * Finalize a streamed binary load: fold in the authoritative hash index,
     * resolve the player room, and fire the single notification the whole load
     * is worth.
     */
    endBinaryLoad(audit = true): void {
        // Trust the explicit hash→id table as authoritative when it disagrees.
        // Streamed rooms arrive with no `hash` field at all (it lives only in
        // this index), so this is also where they get one — matching what
        // readMapFromBuffer does eagerly. A file from a build whose
        // setRoomIDbyHash took any id and an empty hash can hold entries for a
        // room that is not in it, or with no hash at all: TMap::audit drops
        // both, so they are never indexed.
        for (const [hash, rawId] of Object.entries(this.pendingBinaryHashIndex)) {
            const id = asInt32(rawId);
            const room = this.rooms.get(id);
            if (!hash || !room) continue;
            this.hashToRoom.set(hash, id);
            if (!room.hash) room.hash = hash;
        }
        this.pendingBinaryHashIndex = {};
        // TMap::readMap / readJsonMapFile: a parent the file names is only kept
        // when that parent is marked a zone (the JSON reader marks the parents
        // it reads, so this only bites a binary file), parents that are gone,
        // given to the default area, or that close a loop are cut, and isZone is
        // worked out again from what is left.
        this.repairAreaParents();
        // Mudlet restores the player room from mRoomIdHash[mProfileName] on load
        // (no fallback: a missing key means no position). Only accept an id that
        // actually resolves to a loaded room — or 0, desktop's "in no room",
        // which is kept as stored.
        const savedPlayer = this.profileName ? this.mRoomIdHash[this.profileName] : undefined;
        this.playerRoomId = savedPlayer != null && (savedPlayer === 0 || this.rooms.has(savedPlayer)) ? savedPlayer : null;
        // TMap::audit runs after every load, and repairs what it finds; its
        // report waits for whoever loaded the map (takeAuditIssues).
        this.lastAuditIssues = audit ? this.auditMap() : [];
        if (this.hiddenRooms.size > 0) this.hiddenVersion++;
        this.initialized = true;
        this.notify();
        this.notifyHighlights();
        if (this.pendingBinaryHadSelection) this.notifySelection();
        this.pendingBinaryHadSelection = false;
    }

    /**
     * Mudlet `deleteMap()` — wipe every room, area, label and associated datum,
     * leaving a fresh empty map with a single default area (so scripts can keep
     * adding rooms). Returns true.
     */
    deleteMap(): boolean {
        this.newEmptyMap();
        return true;
    }

    /**
     * Mudlet `T2DMap::slot_newMap` — the mapper's "Create new map" action,
     * offered when the profile has no map at all. Wipes to a fresh empty map
     * and seeds it with a single room at the origin of the default area (-1),
     * marked as the player's position so the marker and the opening view both
     * land on it. Returns the new room's id.
     */
    createNewMap(): number {
        this.newEmptyMap();
        const id = this.createRoomID();
        this.addRoom(id);
        // Mudlet parks the seed room in the default area. setRoomArea refuses
        // any areaID below 1, so resetRoomArea is the way there (it is the same
        // TRoom::setArea call Mudlet's `setRoomArea(roomID, -1, false)` makes).
        this.resetRoomArea(id);
        this.setRoomCoordinates(id, 0, 0, 0);
        this.setPlayerRoom(id);
        this.notify();
        return id;
    }

    toRendererData(): MapRendererData | null {
        if (this.rooms.size === 0) return null;
        try { return readerExport(this.toMudletMap()); } catch { return null; }
    }

    /**
     * Mudlet `saveJsonMap(path)` backbone — serialise the entire MapStore as a
     * JSON string with the same shape as the in-memory `MudletMap` (so a later
     * `loadJsonMap` can hand it straight to `loadFromBinary`). Pixmaps are
     * already normalised to base64 by `loadFromBinary`, so the result
     * round-trips cleanly through `JSON.stringify`.
     */
    toJsonString(): string { return JSON.stringify(this.toMudletMapForSave()); }

    /**
     * The map in Mudlet's OWN `saveJsonMap` schema — the exact shape
     * {@link mudletJsonMapToMudletMap} reads, and the mirror of it field for
     * field.
     *
     * Not the same thing as {@link toJsonString}, which writes the binary
     * model. That was what saveJsonMap used to emit, and it round-tripped
     * through this client perfectly while being unreadable to Mudlet and to
     * anything reading the file itself — which the corpus does, and which is
     * the point of a documented interchange format. A map exported here has to
     * open in Mudlet, and one exported by Mudlet has to open here.
     */
    toMudletJsonString(extras: Record<string, unknown> = {}): string {
        const areas = [...this.areaNames.keys()].map(areaId => {
            const rooms = (this.areas.get(areaId)?.rooms ?? []).map(id => this.roomToJson(id));
            return {
                id: areaId,
                name: this.areaNames.get(areaId) ?? '',
                ...(this.areas.get(areaId)?.gridMode ? { gridMode: true } : {}),
                // TArea::writeJsonArea writes the area's 2D zoom (mLast2DMapZoom)
                // only when it is not the default.
                ...((z => (z !== undefined && z !== MapStore.DEFAULT_MAP_ZOOM ? { zoom2D: z } : {}))(
                    this.areaZooms.get(this.areas.get(areaId)!))),
                // Only the parent: isZone follows from it on reading.
                ...((this.areas.get(areaId)?.zoneAreaRef ?? 0) > 0
                    ? { parentArea: this.areas.get(areaId)!.zoneAreaRef } : {}),
                // TArea::writeJsonArea counts what it writes.
                roomCount: rooms.length,
                // TArea::writeJsonUserData: a binary save replaces a script's
                // value under the file-only keys, so they are not written; and
                // an area with none left gets no userData member at all.
                ...(() => {
                    const userData = { ...(this.areas.get(areaId)?.userData ?? {}) };
                    dropFileOnlyUserData(userData);
                    return Object.keys(userData).length > 0 ? { userData } : {};
                })(),
                labels: this.labelsToJson(areaId),
                rooms,
            };
        });
        const doc = {
            formatVersion: 1,
            // TMap::writeJsonMapFile's totals and the two area names it writes
            // beside them. Desktop reads every one back on import, and a file
            // without the names hands a desktop that loads it empty ones — which
            // its next export then writes out as ''.
            areaCount: areas.length,
            roomCount: areas.reduce((n, a) => n + a.roomCount, 0),
            labelCount: areas.reduce((n, a) => n + a.labels.length, 0),
            defaultAreaName: DEFAULT_AREA_NAME,
            anonymousAreaName: UNNAMED_AREA_NAME,
            // Map-level settings that live in the profile rather than in the
            // store — the symbol font and its scaling, the player-room marker —
            // are passed in by the caller that owns them, so a saved file
            // carries the whole map the way Mudlet's does without this layer
            // having to reach for config.
            ...extras,
            areas,
            // Written only when there is a mapping, as desktop does.
            ...(this.envColors.size > 0
                ? { envToColorMapping: Object.fromEntries([...this.envColors].map(([id, c]) => [String(id), c])) }
                : {}),
            customEnvColors: [...this.customEnvColors].map(([id, c]) => ({
                id, ...writeJsonColor(c),
            })),
            // TMap::writeJsonMapFile writes mRoomIdHash as `playersRoomId`,
            // which is how loadJsonMap puts the player back where they were.
            playersRoomId: this.playerRoomHash(),
            // Map-wide user data, as TMap::writeJsonUserData writes it. Omitted
            // when there is none, so an export from a map nobody has annotated
            // reads the same as it always did.
            ...(Object.keys(this.mapUserData).length > 0 ? { userData: { ...this.mapUserData } } : {}),
        };
        // Laid out as TMap::writeJsonMapFile writes it (QJsonDocument::Indented:
        // four spaces, `"key": value`), so a file read or edited by hand —
        // a player's text editor, or a script searching it — finds what it
        // would in desktop's export.
        return JSON.stringify(doc, null, 4);
    }

    /**
     * An area's labels in Mudlet's JSON schema (TArea::writeJsonLabels).
     *
     * A TEMPORARY label is left out: it belongs to the session that drew it, not
     * to the map, and writing it would resurrect it on every later load.
     */
    private labelsToJson(areaId: number): Record<string, unknown>[] {
        const out: Record<string, unknown>[] = [];
        for (const label of this.labels.get(areaId) ?? []) {
            if (label.temporary) continue;
            const entry: Record<string, unknown> = {
                id: label.id,
                coordinates: [...label.pos],
                size: [...label.size],
                showOnTop: !!label.showOnTop,
                // `scaledels` is the INVERSE of noScaling, which is how Mudlet
                // spells it in the file — a label that does not scale is one
                // the file says is not scaled with the map.
                scaledels: !label.noScaling,
                colors: [
                    writeJsonColor(label.fgColor ?? colorFromRgb24(undefined)),
                    writeJsonColor(label.bgColor ?? colorFromRgb24(undefined)),
                ],
            };
            if (label.text) entry.text = label.text;
            if (label.pixMap) entry.image = labelImageToJson(label.pixMap);
            // TArea::writeJsonLabel writes every label's outline colour — black,
            // TMapLabel's default, for one that never had one — and a font only
            // for a label with a family, whole: weight and slant with the size.
            entry.outlineColor = writeJsonColor(label.outlineColor ?? { r: 0, g: 0, b: 0, alpha: 255 });
            if (label.fontName) {
                entry.font = {
                    family: label.fontName,
                    pointSize: label.fontSize ?? 0,
                    weight: label.fontWeight ?? QFONT_NORMAL_WEIGHT,
                    italic: !!label.fontItalic,
                };
            }
            out.push(entry);
        }
        return out;
    }

    /** One room in Mudlet's JSON schema. Fields it has no value for are left
     *  out rather than written empty, which is what Mudlet does and what keeps
     *  a hand-read export legible. */
    private roomToJson(id: number): Record<string, unknown> {
        const room = this.rooms.get(id);
        if (!room) return { id };
        const out: Record<string, unknown> = {
            id,
            name: room.name ?? '',
            coordinates: [room.x, room.y, room.z],
            environment: room.environment ?? 0,
            weight: room.weight ?? 1,
            locked: !!room.isLocked,
        };
        // The v20 fallback key is an artefact of the binary format, not part of
        // the JSON one — the flag rides in its own field here.
        const userData: Record<string, string> = { ...room.userData };
        delete userData[HIDDEN_FALLBACK_KEY];
        if (Object.keys(userData).length) out.userData = userData;
        if (this.hiddenRooms.has(id)) out.hidden = true;

        const hash = [...this.hashToRoom].find(([, rid]) => rid === id)?.[0];
        if (hash) out.hash = hash;

        // The symbol is an object here — the whole reason the reader exists —
        // so its colour travels with it rather than in a side table.
        if (room.symbol) {
            const colour = this.roomCharColors.get(id);
            out.symbol = colour
                ? { text: room.symbol, ...writeJsonColor(colour) }
                : { text: room.symbol };
        }
        const borderColour = this.roomBorderColors.get(id);
        const thickness = this.roomBorderThicknesses.get(id);
        if (borderColour || thickness != null) {
            out.border = {
                ...(borderColour ? writeJsonColor(borderColour) : {}),
                ...(thickness != null ? { thickness } : {}),
            };
        }

        const exits: Record<string, unknown>[] = [];
        const doorName = (v: number) => (v === 1 ? 'open' : v === 2 ? 'closed' : v === 3 ? 'locked' : undefined);
        for (const [num, field] of Object.entries(DIR_FIELD)) {
            const dest = (room as unknown as Record<string, number>)[field];
            if (!Number.isFinite(dest) || dest <= 0) continue;
            const dirNum = Number(num);
            const short = DIR_SHORT[dirNum];
            exits.push(this.exitToJson(room, field, short, dest, room.exitLocks.includes(dirNum), doorName));
        }
        for (const [command, dest] of Object.entries(room.mSpecialExits ?? {})) {
            exits.push(this.exitToJson(
                room, command, command, dest,
                (room.mSpecialExitLocks ?? []).includes(dest), doorName,
            ));
        }
        if (exits.length) out.exits = exits;

        const stubs = (room.stubs ?? []).map(dirNum => {
            const short = DIR_SHORT[dirNum];
            const stub: Record<string, unknown> = { name: DIR_FIELD[dirNum] };
            const door = doorName(room.doors?.[short] ?? 0);
            if (door) stub.door = door;
            if (room.exitLocks.includes(dirNum)) stub.locked = true;
            return stub;
        });
        if (stubs.length) out.stubExits = stubs;
        return out;
    }

    /** One exit in Mudlet's JSON schema. `key` is what the door and weight
     *  tables are keyed on — the SHORT name for a stock direction, the verbatim
     *  command for a special exit. */
    private exitToJson(
        room: MudletRoom, name: string, key: string, dest: number, locked: boolean,
        doorName: (v: number) => string | undefined,
    ): Record<string, unknown> {
        const exit: Record<string, unknown> = { name, exitId: dest };
        const door = doorName(room.doors?.[key] ?? 0);
        if (door) exit.door = door;
        const weight = room.exitWeights?.[key];
        if (Number.isFinite(weight) && weight > 0) exit.weight = weight;
        if (locked) exit.locked = true;
        const points = room.customLines?.[key];
        if (points?.length) {
            const colour = room.customLinesColor?.[key];
            exit.customLine = {
                coordinates: points.map(p => [p[0], p[1]]),
                ...writeJsonColor(colour ?? colorFromRgb24([255, 255, 255])),
                endsInArrow: !!room.customLinesArrow?.[key],
                style: PEN_STYLE_NAMES[room.customLinesStyle?.[key] ?? 1] ?? 'solid line',
            };
        }
        return exit;
    }

    /**
     * Save-side variant of {@link toMudletMap}: writes what TMap::serialize
     * puts into user data for a v20 file, for the fields the format has no
     * slot for, so the file round-trips back through `loadFromBinary` and
     * through desktop Mudlet:
     *
     * - room `system.fallback_hidden` for rooms in the hidden side-table;
     * - room `system.fallback_symbol_color` (`QColor::name()`) for a room with
     *   a symbol colour;
     * - room `room.ui_borderColor` (`name(HexArgb)`) / `room.ui_borderThickness`
     *   from the border side-tables — set when there is one, removed when not;
     * - area `system.fallback_map2DZoom` for every area (the default zoom when
     *   none was ever set — TArea always has one);
     * - area `system.labelFont_N` / `system.labelOutlineColor_N` for each
     *   permanent label.
     *
     * Temporary labels are left out, as TMap::serialize leaves them out.
     * Nothing in the store is mutated: desktop leaves these keys behind in its
     * in-memory user data after a save, which is not worth copying. Render paths
     * still call the plain {@link toMudletMap} — none of this is any use to the
     * renderer.
     */
    toMudletMapForSave(): MudletMap {
        const m = this.toMudletMap();
        const rooms: Record<number, MudletRoom> = {};
        for (const [k, r] of Object.entries(m.rooms)) {
            const id = Number(k);
            const charColor = this.roomCharColors.get(id);
            const border = this.roomBorderColors.get(id);
            const thickness = this.roomBorderThicknesses.get(id);
            const hidden = this.hiddenRooms.has(id);
            const ud = r.userData ?? {};
            if (!charColor && !border && thickness == null && !hidden
                && !(BORDER_COLOR_KEY in ud) && !(BORDER_THICKNESS_KEY in ud)) {
                rooms[id] = r;
                continue;
            }
            const userData: Record<string, string> = { ...ud };
            if (hidden) userData[HIDDEN_FALLBACK_KEY] = 'true';
            if (charColor) userData[SYMBOL_COLOR_FALLBACK_KEY] = qColorName(charColor);
            if (border) userData[BORDER_COLOR_KEY] = qColorNameArgb(border);
            else delete userData[BORDER_COLOR_KEY];
            if (thickness != null && thickness > 0) userData[BORDER_THICKNESS_KEY] = String(thickness);
            else delete userData[BORDER_THICKNESS_KEY];
            rooms[id] = { ...r, userData };
        }
        const areas: Record<number, MudletArea> = {};
        const labels: Record<number, MapLabel[]> = {};
        for (const [k, a] of Object.entries(m.areas)) {
            const id = Number(k);
            const permanent = ((m.labels[id] ?? []) as MapLabel[]).filter(l => !l.temporary);
            if (permanent.length > 0) labels[id] = permanent;
            const userData: Record<string, string> = {
                ...(a.userData ?? {}),
                [AREA_ZOOM_KEY]: qNumber(this.areaZooms.get(a) ?? MapStore.DEFAULT_MAP_ZOOM),
            };
            for (const label of permanent) Object.assign(userData, labelFallbackEntries(label));
            areas[id] = { ...a, userData };
        }
        return { ...m, rooms, areas, labels };
    }

    /**
     * Mudlet `loadJsonMap(path)` backbone — parse a JSON payload previously
     * produced by `toJsonString` and replace the store's contents. Returns
     * true on success, false when the JSON is malformed or doesn't carry the
     * expected MudletMap shape (no `rooms` / `areas` records).
     */
    loadFromJsonString(json: string): boolean {
        let parsed: unknown;
        try { parsed = JSON.parse(json); }
        catch { return false; }
        if (!parsed || typeof parsed !== 'object') return false;
        const map = parsed as Partial<MudletMap>;
        // Mudlet's own saveJsonMap output has no top-level `rooms` and keeps
        // them nested inside an `areas` array — convert that shape first, and
        // only then fall through to the binary-model shape toJsonString emits.
        const droppedRoomWarnings: string[] = [];
        const source = (!map.rooms || Array.isArray(map.areas))
            ? mudletJsonMapToMudletMap(parsed, droppedRoomWarnings)
            : (map.areas ? map as MudletMap : null);
        if (!source) return false;
        // The locks by command, read before the load hands the rooms to the
        // audit, which drops the lock of any exit it removes.
        const locks = source === map ? null : jsonSpecialExitLocks(parsed);
        // Mudlet's own JSON format has no fallback keys — its border and symbol
        // colours were converted to fields above and are applied below — so
        // any `system.*` entry in it is user data and stays put.
        this.liftFileFallbacks = source === map;
        try {
            this.beginBinaryLoad(source);
            for (const [k, room] of Object.entries(source.rooms ?? {})) this.ingestBinaryRoom(Number(k), room);
            // only for the exits the reader kept
            for (const [roomId, commands] of locks ?? []) {
                const kept = source.rooms?.[roomId]?.mSpecialExits ?? {};
                this.specialExitLocks.set(roomId, new Set([...commands].filter(c => Object.prototype.hasOwnProperty.call(kept, c))));
            }
            this.endBinaryLoad();
            // Said ahead of what the audit found, as the reader says them first.
            this.lastAuditIssues.unshift(...droppedRoomWarnings.map(message => ({ severity: 'warn' as const, message })));
        } catch { return false; }
        finally { this.liftFileFallbacks = true; }
        // Symbol colours live in a side-table (MudletRoom has no charColor
        // field), so they can only be applied once the rooms exist.
        applyJsonSymbolColors(parsed, this);
        applyJsonRoomBorders(parsed, this);
        return true;
    }

    /**
     * TMap::pushErrorMessagesToFile: what an audit found, as desktop writes it
     * to the profile's log/errors.txt — under `title`, in sections for the
     * whole map, each area and each room (by id, named where it has a name).
     * Empty when there is nothing to report, as a cleanup push writes nothing.
     */
    formatAuditReport(title: string, issues: readonly MapIssue[]): string {
        if (issues.length === 0) return '';
        const line = (i: MapIssue) => `[ ${i.severity === 'warn' ? 'WARN' : 'INFO'} ]  - ${i.message}\n`;
        const mapLines: string[] = [];
        const byArea = new Map<number, string[]>();
        const byRoom = new Map<number, string[]>();
        const section = (into: Map<number, string[]>, id: number): string[] => {
            let list = into.get(id);
            if (!list) into.set(id, list = []);
            return list;
        };
        for (const issue of issues) {
            const into = issue.roomId !== undefined ? section(byRoom, issue.roomId)
                : issue.areaId !== undefined ? section(byArea, issue.areaId)
                    : mapLines;
            into.push(line(issue));
        }
        let out = mapReportHeaderLine(title, '#');
        out += mapReportHeaderLine('Map issues', '=') + mapLines.join('');
        out += mapReportHeaderLine('Area issues', '=');
        for (const id of [...byArea.keys()].sort((a, b) => a - b)) {
            const name = this.areaNames.get(id);
            out += mapReportHeaderLine(name ? `Area id: ${id} "${name}"` : `Area id: ${id}`, '-') + byArea.get(id)!.join('');
        }
        out += mapReportHeaderLine('Room issues', '=');
        for (const id of [...byRoom.keys()].sort((a, b) => a - b)) {
            const name = this.rooms.get(id)?.name;
            out += mapReportHeaderLine(name ? `Room id: ${id} "${name}"` : `Room id: ${id}`, '-') + byRoom.get(id)!.join('');
        }
        out += mapReportHeaderLine('End of report', '#');
        return out;
    }

    /** What the last repairing audit found, cleared as it is read — a report is
     *  owed to the load that caused it, and to no later one. */
    takeAuditIssues(): MapIssue[] {
        const issues = this.lastAuditIssues;
        this.lastAuditIssues = [];
        return issues;
    }

    /**
     * Mudlet's `TMap::audit` — what runs after every map load, and what the
     * Lua `auditAreas()` asks for: `TRoomDB::auditRooms` followed by
     * `TRoom::audit` for every room.
     *
     * A map file is a document, and a document can say things the mapper API
     * never could: a room or an area numbered below one, a room filed under an
     * area that does not exist, an area listing rooms that are elsewhere, an
     * exit to a room the file does not contain, a door on a direction with no
     * way out. Every one of them is repaired the way Mudlet repairs it, and what
     * was done is written into the room's (or area's) user data under the same
     * `audit.*` keys, so a map that quietly changed shape can still be explained
     * afterwards. The report is kept for {@link takeAuditIssues}.
     */
    auditMap(): MapIssue[] {
        const issues: MapIssue[] = [];
        // 1) Room ids below one are renumbered, and remembered so the exits
        // that led to them can follow.
        const validRoomIds = new Set<number>();
        const roomRemap = new Map<number, number>();
        const roomsByArea = new Map<number, number[]>();
        for (const [id, room] of this.rooms) {
            if (id >= 1) validRoomIds.add(id);
            else roomRemap.set(id, id);
            const list = roomsByArea.get(room.area);
            if (list) list.push(id);
            else roomsByArea.set(room.area, [id]);
        }

        // 2) Every area the rooms or the area names call for has to exist.
        // -1 is the default area; zero and anything below -1 are faulty.
        const faultyArea = (id: number) => id < -1 || id === 0;
        const areaRemap = new Map<number, number>();
        const wantedAreas = new Set<number>([...roomsByArea.keys(), ...this.areaNames.keys()]);
        const missingAreas: number[] = [];
        for (const areaId of wantedAreas) {
            if (faultyArea(areaId)) areaRemap.set(areaId, areaId);
            if (!this.areas.has(areaId)) missingAreas.push(areaId);
        }
        for (const areaId of this.areas.keys()) {
            if (faultyArea(areaId)) areaRemap.set(areaId, areaId);
        }
        for (const areaId of missingAreas.sort((a, b) => a - b)) {
            issues.push({
                severity: 'warn', areaId,
                message: `Area with ID: ${areaId} is expected but was not found, it has been created.`,
            });
            this.areas.set(areaId, makeArea());
            if (!this.areaNames.has(areaId)) this.areaNames.set(areaId, this.freeUnnamedAreaName());
        }

        // 3) Faulty area ids take the lowest free id, name and all.
        for (const faulty of [...areaRemap.keys()].sort((a, b) => a - b)) {
            let replacement = 0;
            while (this.areas.has(++replacement)) { /* the increment is the search */ }
            areaRemap.set(faulty, replacement);
            const area = this.areas.get(faulty) ?? makeArea();
            this.areas.delete(faulty);
            const name = this.areaNames.get(faulty);
            this.areaNames.delete(faulty);
            this.areaNames.set(replacement, name ?? this.freeUnnamedAreaName());
            area.userData = { ...(area.userData ?? {}), 'audit.remapped_id': String(faulty) };
            this.areas.set(replacement, area);
            const members = roomsByArea.get(faulty) ?? [];
            roomsByArea.delete(faulty);
            roomsByArea.set(replacement, [...(roomsByArea.get(replacement) ?? []), ...members]);
            issues.push({
                severity: 'info', areaId: replacement,
                message: `Area with ID: ${faulty} has an invalid ID and has been renumbered to: ${replacement}.`,
            });
        }

        // 4) Faulty room ids take the lowest free id; the hash comes along.
        if (roomRemap.size > 0) {
            const moved: [number, MudletRoom][] = [];
            for (const faulty of [...roomRemap.keys()].sort((a, b) => a - b)) {
                let replacement = 0;
                while (validRoomIds.has(++replacement)) { /* the increment is the search */ }
                roomRemap.set(faulty, replacement);
                validRoomIds.add(replacement);
                const room = this.rooms.get(faulty)!;
                this.rooms.delete(faulty);
                room.userData = { ...(room.userData ?? {}), 'audit.remapped_id': String(faulty) };
                if (room.hash) this.hashToRoom.set(room.hash, replacement);
                if (this.hiddenRooms.delete(faulty)) this.hiddenRooms.add(replacement);
                const locks = this.specialExitLocks.get(faulty);
                if (locks) {
                    this.specialExitLocks.delete(faulty);
                    this.specialExitLocks.set(replacement, locks);
                }
                moved.push([replacement, room]);
                issues.push({
                    severity: 'info', roomId: replacement,
                    message: `Room with ID: ${faulty} has an invalid ID and has been renumbered to: ${replacement}.`,
                });
            }
            for (const [id, room] of moved) this.rooms.set(id, room);
            // A player room of 0 is desktop's "no room" (what deleting the
            // player's room leaves), not the room 0 being renumbered here.
            if (this.playerRoomId != null && this.playerRoomId !== 0 && roomRemap.has(this.playerRoomId)) {
                this.playerRoomId = roomRemap.get(this.playerRoomId)!;
            }
        }

        // 5) Each room: its area follows a renumbering, and its exits are
        // audited against the (renumbered) room ids.
        for (const [id, room] of this.rooms) {
            const remappedArea = areaRemap.get(room.area);
            if (remappedArea !== undefined) {
                room.userData['audit.remapped_area'] = String(room.area);
                room.area = remappedArea;
            }
            this.auditRoomExits(id, room, roomRemap, true, issues);
        }

        // 6) An area holds exactly the rooms that name it, whatever it listed.
        for (const [areaId, area] of this.areas) {
            const found = [...new Set((roomsByArea.get(areaId) ?? []).map(id => roomRemap.get(id) ?? id))]
                .sort((a, b) => a - b);
            const have = new Set(area.rooms);
            const missing = found.filter(id => !have.has(id));
            const extra = area.rooms.filter(id => !found.includes(id));
            // TRoomDB::auditRooms' wording, in the en_US translation's
            // singular and plural, with the room-by-room notes it files too.
            if (missing.length > 0) {
                const one = missing.length === 1;
                issues.push({
                    severity: 'info', areaId,
                    message: (one
                        ? 'In this area there was 1 room missing from those it should be recorded as possessing.'
                            + `  It is: ${missing[0]}.  It has been added.`
                        : `In this area there were ${missing.length} rooms missing from those it should be recorded as possessing.`
                            + `  They are: ${missing.join(', ')}.  They have been added.`),
                });
                for (const roomId of missing) {
                    issues.push({
                        severity: 'info', roomId, fileOnly: true,
                        message: `This room claims to be in area id: ${areaId}, but that did not have a record of it.`
                            + '  The area has been updated to include this room.',
                    });
                }
            }
            if (extra.length > 0) {
                const sorted = [...extra].sort((a, b) => a - b);
                const one = sorted.length === 1;
                issues.push({
                    severity: 'info', areaId,
                    message: (one
                        ? 'In this area there was 1 extra room that it should not be recorded as possessing.'
                            + `  It was: ${sorted[0]}.  It has been removed.`
                        : `In this area there were ${sorted.length} extra rooms that it should not be recorded as possessing.`
                            + `  They were: ${sorted.join(', ')}.  They have been removed.`),
                });
                for (const roomId of sorted) {
                    issues.push({
                        severity: 'info', roomId, fileOnly: true,
                        message: `This room was claimed by area id: ${areaId}, but it does not belong there.`
                            + '  The area has been updated to not include this room.',
                    });
                }
            }
            if (missing.length > 0 || extra.length > 0 || area.rooms.length !== found.length) {
                area.rooms = found;
                const zs = new Set<number>(area.zLevels ?? []);
                for (const rid of found) zs.add(this.rooms.get(rid)!.z);
                area.zLevels = [...zs].sort((a, b) => a - b);
                this.updateAreaBounds(areaId);
            }
        }
        // A label's size is rounded to pixels to paint it, which a NaN or an
        // infinity cannot be: such a label takes the size of its own image.
        for (const [areaId, labels] of this.labels) {
            for (const label of labels) {
                const size = label.size;
                if (!size || (Number.isFinite(size[0]) && Number.isFinite(size[1]))) continue;
                const image = labelImageSize(label.pixMap as unknown);
                label.size = image ? [image.width, image.height] : [0, 0];
                issues.push({
                    severity: 'info', areaId,
                    message: `In area with ID: ${areaId} the label with ID: ${label.id} had a size that is not a`
                        + ` finite number, it has been given the size of its image.`,
                });
            }
        }
        for (const id of this.rooms.keys()) {
            if (id >= this.nextRoomId) this.nextRoomId = id + 1;
        }
        for (const id of this.areas.keys()) {
            if (id >= this.nextAreaId) this.nextAreaId = id + 1;
        }
        return issues;
    }

    /** Mudlet's mUnnamedAreaName, numbered "_001", "_002"… when it is taken. */
    private freeUnnamedAreaName(): string {
        const taken = new Set(this.areaNames.values());
        if (!taken.has(UNNAMED_AREA_NAME)) return UNNAMED_AREA_NAME;
        let suffix = 0;
        let name: string;
        do {
            name = `${UNNAMED_AREA_NAME}_${String(++suffix).padStart(3, '0')}`;
        } while (taken.has(name));
        return name;
    }

    /**
     * Mudlet's `TRoom::auditExits`, run over every room — the exit half of the
     * audit alone, with no renumbering, plus a report on area membership.
     *
     * Without `repair` nothing is touched and only the report is made; with it,
     * each room is repaired exactly as {@link auditMap} repairs it.
     */
    auditExits(repair = false): MapIssue[] {
        const issues: MapIssue[] = [];
        const noRemap = new Map<number, number>();
        for (const [id, room] of this.rooms) {
            this.auditRoomExits(id, repair ? room : structuredClone(room), noRemap, repair, issues);
        }
        this.auditAreaMembership(issues);
        return issues;
    }

    /**
     * One room's `TRoom::auditExits`. Each normal exit is checked in turn — an
     * exit to a renumbered room follows it, one to a room that is not there
     * becomes a stub, one to an id that can never exist becomes a stub too and
     * sheds what a stub cannot carry — then each special exit, and finally
     * whatever doors, weights, locks and custom lines are left keyed to no exit
     * at all are dropped.
     *
     * The order matters: an exit that loses its destination BECOMES a stub, and
     * only then can stub-versus-exit be judged — otherwise the stub just
     * created would be dropped again by the very exit it replaced.
     */
    private auditRoomExits(
        id: number, room: MudletRoom, roomRemap: ReadonlyMap<number, number>, repair: boolean, issues: MapIssue[],
    ): void {
        const exits = room as unknown as Record<string, number>;
        room.stubs = [...new Set(room.stubs ?? [])];
        // Only a corrupt file can hold a stub whose direction is not one of the
        // twelve (TRoom::audit); nothing else can handle one, nor can the JSON
        // export name it.
        const strayStubs = room.stubs.filter(d => !(Number.isInteger(d) && d >= 1 && d <= 12));
        if (strayStubs.length > 0) {
            if (repair) room.stubs = room.stubs.filter(d => !strayStubs.includes(d));
            issues.push({
                severity: 'info', roomId: id,
                message: `In room with ID: ${id} found one or more surplus exit stub items`
                    + `${repair ? ' that were removed' : ''}: ${strayStubs.join(', ')}.`,
            });
        }
        room.exitLocks = [...new Set(room.exitLocks ?? [])];
        room.doors ??= {};
        room.exitWeights ??= {};
        room.customLines ??= {};
        room.customLinesColor ??= {};
        room.customLinesStyle ??= {};
        room.customLinesArrow ??= {};
        room.userData ??= {};
        room.mSpecialExits ??= {};
        const dropLine = (key: string) => {
            delete room.customLines[key];
            delete room.customLinesColor[key];
            delete room.customLinesStyle[key];
            delete room.customLinesArrow[key];
        };
        // A point past the int range of room coordinates overflows the 2D
        // map's arithmetic to infinity, so its whole line goes (TRoom::audit)
        const inRange = (v: number) => v >= -2147483648 && v <= 2147483647;
        const outOfRange = Object.keys(room.customLines)
            .filter(key => !(room.customLines[key] ?? []).every(([x, y]) => inRange(x) && inRange(y)));
        if (outOfRange.length > 0) {
            if (repair) outOfRange.forEach(dropLine);
            issues.push({
                severity: 'info', roomId: id,
                message: `In room with ID: ${id} found one or more custom lines with a point outside the range of`
                    + ` room coordinates${repair ? ', which were removed' : ''}: ${outOfRange.join(', ')}.`,
            });
        }
        // The pools: what has not yet been matched to an exit. Whatever is
        // left once every exit has been looked at is keyed to nothing.
        const weightsPool = new Set(Object.keys(room.exitWeights));
        const locksPool = new Set(room.exitLocks);
        const doorsPool = new Set(Object.keys(room.doors));
        const linesPool = new Set([
            ...Object.keys(room.customLines), ...Object.keys(room.customLinesColor),
            ...Object.keys(room.customLinesStyle), ...Object.keys(room.customLinesArrow),
        ]);
        const surplusStubs: number[] = [];
        const surplusDoors: string[] = [];
        const surplusWeights: string[] = [];
        const surplusLocks: number[] = [];
        const settle = (dir: number, key: string) => {
            locksPool.delete(dir);
            weightsPool.delete(key);
            doorsPool.delete(key);
            linesPool.delete(key);
        };

        for (const [num, field] of Object.entries(DIR_FIELD)) {
            const dir = Number(num);
            const key = DIR_SHORT[dir];
            let dest = Number.isFinite(exits[field]) ? exits[field] : -1;
            if (dest !== -1 && roomRemap.has(dest)) {
                room.userData[`audit.remapped_exit.${dir}`] = String(dest);
                dest = roomRemap.get(dest)!;
                exits[field] = dest;
            }
            if (dest > 0) {
                if (!this.rooms.has(dest)) {
                    issues.push({
                        severity: 'warn', roomId: id,
                        message: `Room with ID: ${id} has an exit "${field}" to: ${dest} but that room does not exist.`
                            + (repair ? ' The exit has been turned into a stub, and the destination stored in the'
                                + ` room's user data under "audit.made_stub_of_valid_but_missing_exit.${dir}".` : ''),
                    });
                    room.userData[`audit.made_stub_of_valid_but_missing_exit.${dir}`] = String(dest);
                    if (!room.stubs.includes(dir)) room.stubs.push(dir);
                    exits[field] = -1;
                    // a stub can keep a door and a lock, but not a weight or a line
                    delete room.exitWeights[key];
                    dropLine(key);
                } else if (room.stubs.includes(dir)) {
                    surplusStubs.push(dir);
                    room.stubs = room.stubs.filter(d => d !== dir);
                }
                settle(dir, key);
            } else if (dest === -1) {
                // No exit: a stub may carry a door and a lock, nothing else may.
                if (!room.stubs.includes(dir)) {
                    if (key in room.doors) { surplusDoors.push(key); delete room.doors[key]; }
                    if (room.exitLocks.includes(dir)) {
                        surplusLocks.push(dir);
                        room.exitLocks = room.exitLocks.filter(d => d !== dir);
                    }
                }
                if (key in room.exitWeights) { surplusWeights.push(key); delete room.exitWeights[key]; }
                dropLine(key);
                settle(dir, key);
            } else {
                // Zero or below -1, and not a room that was renumbered: an id no
                // room can have. The direction survives as a stub.
                issues.push({
                    severity: 'info', roomId: id,
                    message: `In room with ID: ${id} exit "${field}" that was to room with an invalid ID: ${dest}`
                        + ' that does not exist. The exit has been turned into a stub, and the bad destination'
                        + ` stored in the room's user data under "audit.made_stub_of_invalid_exit.${dir}".`,
                });
                room.userData[`audit.made_stub_of_invalid_exit.${dir}`] = String(dest);
                exits[field] = -1;
                if (!room.stubs.includes(dir)) room.stubs.push(dir);
                if (key in room.exitWeights) {
                    room.userData[`audit.invalid_exit.${dir}.weight`] = String(room.exitWeights[key]);
                    delete room.exitWeights[key];
                }
                dropLine(key);
                settle(dir, key);
            }
        }
        if (surplusStubs.length > 0) {
            issues.push({
                severity: 'info', roomId: id,
                message: `In room with ID: ${id} found one or more surplus exit stubs in directions that already`
                    + ` have an exit${repair ? ', which were removed' : ''}:`
                    + ` ${surplusStubs.map(d => DIR_FIELD[d]).join(', ')}.`,
            });
        }

        // Special exits: one with no command is not an exit at all, and one to
        // a renumbered room follows it.
        const removedCommands: string[] = [];
        const removeSpecial = (command: string) => {
            delete room.mSpecialExits[command];
            delete room.exitWeights[command];
            delete room.doors[command];
            dropLine(command);
            weightsPool.delete(command);
            doorsPool.delete(command);
            linesPool.delete(command);
            removedCommands.push(command);
        };
        for (const [command, dest] of Object.entries(room.mSpecialExits)) {
            if (command === '') {
                issues.push({
                    severity: 'warn', roomId: id,
                    message: `In room ID: ${id} there is an invalid (special) exit to ${dest} (with no name!).`,
                });
                delete room.mSpecialExits[command];
                removedCommands.push(command);
                continue;
            }
            if (roomRemap.has(dest)) {
                room.userData[`audit.remapped_special_exit.${command}`] = String(dest);
                room.mSpecialExits[command] = roomRemap.get(dest)!;
            }
        }
        for (const [command, dest] of Object.entries(room.mSpecialExits)) {
            if (dest > 0) {
                if (this.rooms.has(dest)) {
                    weightsPool.delete(command);
                    doorsPool.delete(command);
                    linesPool.delete(command);
                    continue;
                }
                issues.push({
                    severity: 'warn', roomId: id,
                    message: `Room with ID: ${id} has a special exit "${command}" to: ${dest} but that room does not exist.`
                        + (repair ? ' The exit has been removed, and the destination stored in the room\'s'
                            + ` user data under "audit.removed_valid_but_missing_special_exit.${command}".` : ''),
                });
                room.userData[`audit.removed_valid_but_missing_special_exit.${command}`] = String(dest);
            } else {
                issues.push({
                    severity: 'info', roomId: id,
                    message: `In room with ID: ${id} special exit "${command}" that was to room with an invalid ID:`
                        + ` ${dest} that does not exist. The exit has been removed, and the bad destination stored`
                        + ` in the room's user data under "audit.removed_invalid_special_exit.${command}".`,
                });
                room.userData[`audit.removed_invalid_special_exit.${command}`] = String(dest);
            }
            removeSpecial(command);
        }
        if (removedCommands.length > 0) {
            // The lock goes with the exit: a later exit reusing the command
            // starts out unlocked.
            const locked = repair ? this.specialExitLocks.get(id) : undefined;
            if (locked) {
                for (const command of removedCommands) locked.delete(command);
                this.syncSpecialExitLockMirror(id);
            } else {
                const dests = new Set(Object.values(room.mSpecialExits));
                room.mSpecialExitLocks = (room.mSpecialExitLocks ?? []).filter(d => dests.has(d));
            }
        }

        // Whatever is left in the pools names no exit.
        for (const key of doorsPool) { surplusDoors.push(key); delete room.doors[key]; }
        for (const key of weightsPool) { surplusWeights.push(key); delete room.exitWeights[key]; }
        for (const dir of locksPool) {
            surplusLocks.push(dir);
            room.exitLocks = room.exitLocks.filter(d => d !== dir);
        }
        for (const key of linesPool) dropLine(key);
        if (surplusDoors.length > 0) {
            issues.push({
                severity: 'info', roomId: id,
                message: `In room with ID: ${id} found one or more surplus door items`
                    + ` on directions with no exit: ${surplusDoors.join(', ')}.`,
            });
        }
        if (surplusWeights.length > 0) {
            issues.push({
                severity: 'info', roomId: id,
                message: `In room with ID: ${id} found one or more surplus weight items`
                    + ` on directions with no exit: ${surplusWeights.join(', ')}.`,
            });
        }
        if (surplusLocks.length > 0) {
            issues.push({
                severity: 'info', roomId: id,
                message: `In room with ID: ${id} found one or more surplus exit lock items`
                    + ` on directions with no exit: ${surplusLocks.map(d => DIR_FIELD[d] ?? String(d)).join(', ')}.`,
            });
        }
        if (linesPool.size > 0) {
            issues.push({
                severity: 'info', roomId: id,
                message: `In room with ID: ${id} found one or more surplus custom line items`
                    + ` on exits the room does not have: ${[...linesPool].map(k => k || '<empty string>').join(', ')}.`,
            });
        }
    }

    /**
     * The area half of the report: a room filed under an area that is not
     * there, and an area whose room list names a room that is not there. The
     * repair is {@link auditMap}, which every load runs.
     */
    private auditAreaMembership(issues: MapIssue[]): void {
        for (const [id, room] of this.rooms) {
            if (this.areas.has(room.area)) continue;
            issues.push({
                severity: 'warn',
                roomId: id,
                message: `Room with ID: ${id} is in area ${room.area}, but that area does not exist.`,
            });
        }
        for (const [areaId, area] of this.areas) {
            const dangling = area.rooms.filter(rid => !this.rooms.has(rid));
            if (dangling.length === 0) continue;
            issues.push({
                severity: 'warn',
                areaId,
                message: `Area with ID: ${areaId} lists ${dangling.length} room(s) that do not exist`
                    + `: ${dangling.slice(0, 16).join(', ')}${dangling.length > 16 ? ', …' : ''}.`
                    + ' auditAreas() rebuilds an area\'s room list from the rooms themselves.',
            });
        }
    }

    /**
     * Every profile's saved player room, ours stamped from the live
     * playerRoomId so reopening the map restores the position (Mudlet's
     * mRoomIdHash[mProfileName] round-trip), other profiles' preserved.
     */
    private playerRoomHash(): Record<string, number> {
        const hash = { ...this.mRoomIdHash };
        if (this.profileName) {
            // 0 is what deleting the player's room leaves, and desktop saves it.
            if (this.playerRoomId != null && (this.playerRoomId === 0 || this.rooms.has(this.playerRoomId))) {
                hash[this.profileName] = this.playerRoomId;
            } else {
                delete hash[this.profileName];
            }
        }
        return hash;
    }

    toMudletMap(): MudletMap {
        const areas: Record<number, MudletArea> = {};
        for (const [id, a] of this.areas) areas[id] = a;
        const rooms: Record<number, MudletRoom> = {};
        for (const [id, r] of this.rooms) rooms[id] = r;
        const areaNames: Record<number, string> = {};
        for (const [id, n] of this.areaNames) areaNames[id] = n;
        const hashes: Record<string, number> = {};
        for (const [h, id] of this.hashToRoom) hashes[h] = id;
        const mCustomEnvColors: Record<number, MudletColor> = {};
        for (const [id, c] of this.customEnvColors) mCustomEnvColors[id] = c;
        const envColors: Record<number, number> = {};
        for (const [id, v] of this.envColors) envColors[id] = v;
        const labels: Record<number, MapLabel[]> = {};
        for (const [id, ls] of this.labels) labels[id] = ls;
        const mRoomIdHash = this.playerRoomHash();
        return {
            // Mudlet binary map *format* version — the leading int that selects
            // the reader/writer model. Always 20: mudlet-map-binary-reader
            // registers models for 16-20 but only 20 can be written — every
            // legacy model's `write` throws — and it is not going to gain the
            // others, so this is the only version there is to stamp. (Older
            // reader versions silently ignored this field, which is how a `1`
            // survived here undetected.) Desktop's "Map format version" picker
            // has no counterpart here for the same reason; see
            // docs/settings-divergence.md.
            version: 20, envColors, areaNames, mCustomEnvColors,
            mpRoomDbHashToRoomId: hashes, mUserData: { ...this.mapUserData },
            mapSymbolFont: DEFAULT_FONT, mapFontFudgeFactor: 1, useOnlyMapFont: false,
            areas, mRoomIdHash, labels, rooms,
        };
    }

    // ── Room IDs ──────────────────────────────────────────────────────────────

    /**
     * Mudlet `createRoomID([minimum])` — returns the smallest unused room id
     * at or above `minimum` (or above the running cursor if not given). The
     * id isn't reserved; a follow-up `addRoom(id)` is what actually claims it.
     * 0 when every id from the minimum up to 2147483647 is taken.
     */
    createRoomID(minimum?: number): number {
        // The first free id AT OR ABOVE the minimum, counting up from 1 when
        // none is given — TMap::createNewRoomID scans from the bottom every
        // time. A running cursor was used here instead, which never went back,
        // so the number of a deleted room was gone for the rest of the session
        // and an import that deleted as it went climbed away from the ids it
        // had just freed.
        let id = minimum != null && Number.isFinite(minimum) && minimum > 0
            ? Math.trunc(minimum)
            : 1;
        // Room ids are int32 on desktop: TRoomDB::lowestFreeRoomId gives up
        // (0) when the search reaches INT_MAX taken, rather than overflowing.
        while (this.rooms.has(id)) {
            if (id >= MAX_ROOM_ID) return 0;
            id++;
        }
        if (id >= this.nextRoomId) this.nextRoomId = id + 1;
        return id;
    }

    // ── Room CRUD ─────────────────────────────────────────────────────────────

    /**
     * Mudlet `addRoom(roomID [, areaID])`. The room is always created; the
     * areaID is a placement *request*. An areaID naming an area that doesn't
     * exist is not created on demand (Mudlet's TLuaInterpreter::addRoom parks
     * the room in the default area -1 and reports the failed placement as
     * `(nil, errMsg)` instead), so this returns the message for the binding to
     * shape and leaves the room in -1.
     *
     * Returns false only when the roomID is already taken.
     */
    addRoom(id: number, areaId?: number): boolean | { err: string } {
        // Room ids start at 1. Zero and below are refused rather than created:
        // Mudlet uses them as sentinels — getRoomArea and friends answer -1 for
        // "no such room" — so a room that IS one of them can never be told from
        // the answer meaning it does not exist.
        if (!Number.isFinite(id) || id < 1) return false;
        if (this.rooms.has(id)) return false;
        const requested = areaId != null && Number.isFinite(areaId) ? Number(areaId) : undefined;
        const known = requested !== undefined && this.areas.has(requested);
        // Mudlet's TRoom starts in area -1 and addRoom files it there (in the
        // default area's own room list, like resetRoomArea) whenever no known
        // area was asked for. Area 0 isn't an area: a room left in it would be
        // orphaned from getAreaTable/getAreaRooms and written into the map file.
        const placedIn = known ? requested : -1;
        const room = makeRoom(placedIn);
        this.rooms.set(id, room);
        let area = this.areas.get(placedIn);
        if (!area) {
            area = makeArea();
            this.areas.set(-1, area);
            if (!this.areaNames.has(-1)) this.areaNames.set(-1, DEFAULT_AREA_NAME);
        }
        area.rooms.push(id);
        this.notify();
        if (requested !== undefined && !known) {
            return { err: `addRoom: created roomID ${id} but failed to place it in areaID ${requested},`
                + ' does that area actually exist? (Room has been placed in areaID -1 instead.)' };
        }
        return true;
    }

    deleteRoom(id: number): boolean {
        const room = this.rooms.get(id);
        if (!room) return false;
        const area = this.areas.get(room.area);
        if (area) {
            area.rooms = area.rooms.filter(r => r !== id);
            this.updateAreaBounds(room.area);
        }
        if (room.hash) this.hashToRoom.delete(room.hash);
        this.rooms.delete(id);
        this.severExitsTo(new Set([id]));
        this.forgetPlayerRoomIn(new Set([id]));
        // Selection is paint-only but it tracks room ids — drop the deleted
        // one so getMapSelection doesn't dangle.
        if (this.selectedRooms.delete(id)) {
            if (this.selectionCenter === id) {
                let next: number | null = null;
                for (const r of this.selectedRooms) {
                    if (next == null || r < next) next = r;
                }
                this.selectionCenter = next;
            }
            this.notifySelection();
        }
        this.notify();
        return true;
    }

    /**
     * Clear every exit — stock and special — that pointed at a room in `gone`.
     *
     * A deleted room does not take its entrances with it: the exits live on the
     * rooms that lead INTO it, so removing the room alone leaves them pointing
     * at a number that no longer resolves. Mudlet walks its entrance map for
     * exactly this (TRoomDB::__removeRoom, then TRoom::removeAllSpecialExitsToRoom
     * for the named ones), and Mudlet Web left them dangling: getRoomExits went on
     * reporting a north exit to a room that had been deleted, and the mapper
     * would happily route a player through it.
     *
     * There is no entrance index here, so this is a scan of the remaining rooms.
     * Deletions are rare and the map is in memory; an index would have to be
     * kept correct through every exit write to save a walk nobody waits on.
     */
    private severExitsTo(gone: ReadonlySet<number>): void {
        for (const [roomId, room] of this.rooms) {
            const fields = room as unknown as Record<string, number>;
            for (const [dir, field] of Object.entries(DIR_FIELD)) {
                if (!gone.has(fields[field])) continue;
                fields[field] = -1;
                this.clearStockExitAttributes(room, Number(dir));
            }
            for (const [cmd, dest] of Object.entries(room.mSpecialExits ?? {})) {
                if (!gone.has(dest)) continue;
                delete room.mSpecialExits[cmd];
                this.clearSpecialExitAttributes(roomId, cmd);
            }
        }
    }

    /**
     * TRoomDB::removeRoom resets the player's room to 0 when it removes the
     * room the player is in (deleteArea goes through it room by room). Keeping
     * the old id instead put the player silently back "in" whatever unrelated
     * room was later created with that number (mudlet-web#343).
     */
    private forgetPlayerRoomIn(gone: ReadonlySet<number>): void {
        if (this.playerRoomId != null && gone.has(this.playerRoomId)) this.playerRoomId = 0;
    }

    roomExists(id: number): boolean { return this.rooms.has(id); }

    // ── Player position ───────────────────────────────────────────────────────

    /** Mudlet `getPlayerRoom()` — id of the player's current room, or null
     *  when unset or the room no longer exists. Strict: no fallback room (Mudlet
     *  keeps the data-layer value empty until centerview/movement sets it). The
     *  view's "no known location" fallback lives in {@link getFallbackRoomId}. */
    getPlayerRoom(): number | null {
        if (this.playerRoomId == null) return null;
        return this.rooms.has(this.playerRoomId) ? this.playerRoomId : null;
    }

    /** The player room as stored — Mudlet's `mRoomIdHash` entry, which is what
     *  the Lua getPlayerRoom()/gotoRoom read. Unlike {@link getPlayerRoom} it is
     *  not checked against the map: after the player's room is deleted it is 0,
     *  as on desktop, rather than unset. null only when it was never set. */
    getPlayerRoomId(): number | null {
        return this.playerRoomId;
    }

    /** Display-only fallback room for the map view when there is no real player
     *  position (getPlayerRoom() is null). Mudlet's T2DMap paints the marker on
     *  getRoomIDList().constFirst() — hash-arbitrary, hence its `randomRoom`
     *  name. We prefer room 1 (stable and what users expect), then the lowest
     *  existing id so the marker still lands somewhere on odd maps. null only
     *  when the map is empty. Never feeds getPlayerRoom — it's purely for
     *  centering + the marker. */
    getFallbackRoomId(): number | null {
        if (this.rooms.has(1)) return 1;
        let min: number | null = null;
        for (const id of this.rooms.keys()) if (min == null || id < min) min = id;
        return min;
    }

    /** Mirror of Mudlet's `mRoomIdHash[host.getName()] = roomId` from centerview.
     *  centerView validates the id exists before calling this (Mudlet rejects
     *  unknown ids), so the stored id is normally live; getPlayerRoom still does
     *  an existence check on read in case the room is deleted afterwards. */
    setPlayerRoom(id: number): void {
        this.playerRoomId = id;
    }

    // ── Room properties ───────────────────────────────────────────────────────

    getRoomName(id: number): string | undefined { return this.rooms.get(id)?.name; }

    setRoomName(id: number, name: string): boolean {
        const r = this.rooms.get(id);
        if (!r) return false;
        r.name = name;
        this.notify();
        return true;
    }

    /** Mudlet `getRoomArea(id)` — area id of the room, or -1 if the room is missing. */
    /** Mudlet `getRoomArea(roomID)` — the area the room belongs to (-1 is the
     *  default area), or undefined when the room itself doesn't exist. */
    getRoomArea(id: number): number | undefined { return this.rooms.get(id)?.area; }

    /**
     * Mudlet `setRoomArea(roomID|{ids}, areaID|areaName)`. Accepts either a
     * single room ID or an array of room IDs, and either a numeric area ID or
     * an area-name string.
     *
     * The area must already exist — Mudlet does not create one on demand, and
     * an areaID below 1 is refused outright (resetRoomArea is the documented
     * way to park a room in the default area -1). Every refusal is a
     * `(nil, errMsg)` return there, so the message is handed back here and null
     * means success (see {@link setDoor}).
     */
    setRoomArea(id: number | number[], areaIdOrName: number | string): string | null {
        const ids = Array.isArray(id) ? id.map(n => Number(n)) : [Number(id)];
        for (const rid of ids) {
            if (!Number.isFinite(rid) || !this.rooms.has(rid)) {
                return `setRoomArea: number ${rid} is not a valid roomID`;
            }
        }
        let aid: number;
        if (typeof areaIdOrName === 'string' && !/^-?\d+$/.test(areaIdOrName.trim())) {
            if (areaIdOrName.length === 0) return 'setRoomArea: area name cannot be empty';
            const resolved = this.resolveAreaId(areaIdOrName);
            if (resolved == null) return `setRoomArea: area name '${areaIdOrName}' does not exist`;
            aid = resolved;
        } else {
            aid = Number(areaIdOrName);
            if (!Number.isFinite(aid) || aid < 1) {
                return `setRoomArea: number ${areaIdOrName} is not a valid areaID greater than zero.`
                    + " To remove a room's area, use resetRoomArea(roomID)";
            }
            if (!this.areaNames.has(aid)) {
                return `setRoomArea: number ${aid} is not a valid areaID`;
            }
        }
        for (const rid of ids) {
            const room = this.rooms.get(rid)!;
            const oldArea = this.areas.get(room.area);
            if (oldArea) {
                oldArea.rooms = oldArea.rooms.filter(r => r !== rid);
                this.updateAreaBounds(room.area);
            }
            if (!this.areas.has(aid)) this.areas.set(aid, makeArea());
            this.areas.get(aid)!.rooms.push(rid);
            room.area = aid;
            this.updateAreaBounds(aid);
        }
        this.notify();
        return null;
    }

    /** Resolve area-id-or-name → numeric id, or undefined if unknown. */
    private resolveAreaId(idOrName: number | string): number | undefined {
        if (typeof idOrName === 'number') {
            return Number.isFinite(idOrName) ? idOrName : undefined;
        }
        if (typeof idOrName === 'string') {
            const n = Number(idOrName);
            if (Number.isFinite(n) && /^-?\d+$/.test(idOrName.trim())) return n;
            for (const [aid, name] of this.areaNames) if (name === idOrName) return aid;
            return undefined;
        }
        return undefined;
    }

    getRoomCoordinates(id: number): [number, number, number] | undefined {
        const r = this.rooms.get(id);
        return r ? [r.x, r.y, r.z] : undefined;
    }

    /**
     * Mudlet `searchRoom(roomID | roomName[, caseSensitive[, exactMatch]])` —
     * by id returns the room's name (or `undefined` for a miss); by name returns
     * `{ [roomID] = roomName }` for every room whose name matches. Matching is a
     * case-insensitive substring search by default; `caseSensitive`/`exactMatch`
     * tighten it. The binding re-keys the wasmoon-stringified ids back to ints.
     */
    searchRoom(arg: number | string, caseSensitive = false, exactMatch = false): string | undefined | Record<number, string> {
        if (typeof arg === 'number') {
            return this.rooms.get(arg)?.name;
        }
        const needle = caseSensitive ? arg : arg.toLowerCase();
        const out: Record<number, string> = {};
        for (const [id, r] of this.rooms) {
            const name = r.name ?? '';
            const hay = caseSensitive ? name : name.toLowerCase();
            const hit = exactMatch ? hay === needle : hay.includes(needle);
            if (hit) out[id] = name;
        }
        return out;
    }

    /**
     * Mudlet `searchRoomUserData([key[, value]])`:
     *   • no args → sorted list of every user-data key used by any room;
     *   • key only → sorted list of every distinct value stored under that key;
     *   • key + value → sorted list of room ids where that key equals value.
     */
    searchRoomUserData(key?: string, value?: string): string[] | number[] {
        if (key == null) {
            const keys = new Set<string>();
            for (const r of this.rooms.values()) for (const k of Object.keys(r.userData)) keys.add(k);
            return [...keys].sort();
        }
        if (value == null) {
            const values = new Set<string>();
            for (const r of this.rooms.values()) {
                if (Object.prototype.hasOwnProperty.call(r.userData, key)) values.add(r.userData[key]);
            }
            return [...values].sort();
        }
        const ids: number[] = [];
        for (const [id, r] of this.rooms) {
            if (r.userData[key] === value) ids.push(id);
        }
        return ids.sort((a, b) => a - b);
    }

    setRoomCoordinates(id: number, x: number, y: number, z: number): boolean {
        const room = this.rooms.get(id);
        if (!room) return false;
        room.x = x; room.y = y; room.z = z;
        this.updateAreaBounds(room.area);
        const area = this.areas.get(room.area);
        if (area && !area.zLevels.includes(z)) {
            area.zLevels.push(z);
            area.zLevels.sort((a, b) => a - b);
        }
        this.notify();
        return true;
    }

    /**
     * Mudlet `getRoomEnv(id)` — environment color id, or -1 if the room is
     * missing. (Rooms without an env override still report their stored value.)
     */
    getRoomEnv(id: number): number {
        return this.rooms.get(id)?.environment ?? -1;
    }

    setRoomEnv(id: number, env: number): boolean {
        const r = this.rooms.get(id);
        if (!r) return false;
        r.environment = env;
        this.notify();
        return true;
    }

    getRoomChar(id: number): string { return this.rooms.get(id)?.symbol ?? ''; }

    /** Every distinct room symbol on the map — what a font has to be able to
     *  draw before it is worth choosing. */
    roomSymbols(): string[] {
        const seen = new Set<string>();
        for (const room of this.rooms.values()) if (room.symbol) seen.add(room.symbol);
        return [...seen];
    }

    /**
     * Mudlet's "Show symbol usage…" report (`TMap::roomSymbolsHash`, consumed by
     * `dlgProfilePreferences::generateMapGlyphDisplay`): every distinct room
     * symbol with the rooms that carry it, commonest first.
     *
     * The room ids come back in full and sorted; desktop's cap of thirty-two
     * per symbol is a property of its table cell, not of the data, so it is
     * applied where the table is drawn.
     */
    roomSymbolUsage(): { symbol: string; rooms: number[] }[] {
        const bySymbol = new Map<string, number[]>();
        for (const [id, room] of this.rooms) {
            if (!room.symbol) continue;
            const list = bySymbol.get(room.symbol);
            if (list) list.push(id);
            else bySymbol.set(room.symbol, [id]);
        }
        return [...bySymbol]
            .map(([symbol, rooms]) => ({ symbol, rooms: rooms.sort((a, b) => a - b) }))
            // Commonest first, as desktop's table opens sorted by its count
            // column descending; ties by symbol so the order is stable between
            // two runs over the same map.
            .sort((a, b) => b.rooms.length - a.rooms.length || a.symbol.localeCompare(b.symbol));
    }

    setRoomChar(id: number, char: string): boolean {
        const r = this.rooms.get(id);
        if (!r) return false;
        r.symbol = char;
        this.notify();
        return true;
    }

    /**
     * Mudlet `lockRoom(roomID, lockIfTrue)` — mark a room as locked so
     * pathfinding routes around it (see {@link findPath}). Returns true on
     * success, false when the room doesn't exist.
     */
    lockRoom(id: number, lock: boolean): boolean {
        const r = this.rooms.get(id);
        if (!r) return false;
        r.isLocked = lock;
        this.notify();
        return true;
    }

    /**
     * Mudlet `roomLocked(roomID)` — true when the room is locked, false when
     * unlocked or the room doesn't exist (Mudlet returns nil for a missing
     * room; the Lua binding re-shapes that case).
     */
    roomLocked(id: number): boolean {
        return this.rooms.get(id)?.isLocked ?? false;
    }

    /**
     * Mudlet `getRoomWeight(roomID)` — the room's pathfinding weight (cost to
     * enter). Returns `undefined` when the room doesn't exist; the Lua binding
     * turns that into Mudlet's "no return value" miss.
     */
    getRoomWeight(id: number): number | undefined {
        return this.rooms.get(id)?.weight;
    }

    /**
     * Mudlet `setRoomWeight(roomID, weight)` — set the room's pathfinding
     * weight. Mudlet rejects negative weights (0 is allowed). Returns true on
     * success, false when the room doesn't exist or the weight is invalid.
     */
    setRoomWeight(id: number, weight: number): boolean {
        const r = this.rooms.get(id);
        if (!r) return false;
        if (!Number.isFinite(weight)) return false;
        // TRoom::setWeight clamps anything below one up to one rather than
        // refusing it. A weight of zero would make the room free to pass
        // through, which is not a thing the pathfinder can represent — every
        // room costs at least one step.
        r.weight = weight < 1 ? 1 : weight;
        this.notify();
        return true;
    }

    // ── Coordinates / position ────────────────────────────────────────────────

    /** Mudlet `getRoomsByPosition(areaID, x, y, z)` — undefined for an unknown
     *  area, matching {@link getAreaRooms}. Ids come back ascending, as
     *  desktop's TArea::getRoomsByPosition sorts them, not in the order the
     *  rooms joined the area. */
    getRoomsByPosition(areaId: number, x: number, y: number, z: number): number[] | undefined {
        const area = this.areas.get(areaId);
        if (!area) return undefined;
        return area.rooms.filter(id => {
            const r = this.rooms.get(id);
            return r && r.x === x && r.y === y && r.z === z;
        }).sort((a, b) => a - b);
    }

    // ── Hash management ───────────────────────────────────────────────────────

    getRoomIDbyHash(hash: string): number | undefined { return this.hashToRoom.get(hash); }

    /**
     * Mudlet `setRoomIDbyHash(roomID, hash)`: false for a room that does not
     * exist (desktop refuses it, as it does the -1 or 0 a failed lookup gives).
     * An empty hash clears the room's hash rather than binding "" to it.
     */
    setRoomIDbyHash(id: number, hash: string): boolean {
        const room = this.rooms.get(id);
        if (!room) return false;
        if (!room.hash && !hash) return true;
        if (room.hash === hash && this.hashToRoom.get(hash) === id) return true;
        if (room.hash) this.hashToRoom.delete(room.hash);
        delete room.hash;
        if (hash) {
            // A hash names one room. Take it off the room that had it, or that
            // room still reports it (getRoomHashByID) and, since a load rebuilds
            // the index from the rooms, can win the hash back on the next loadMap.
            const prev = this.hashToRoom.get(hash);
            if (prev !== undefined && prev !== id) {
                const old = this.rooms.get(prev);
                if (old && old.hash === hash) delete old.hash;
            }
            room.hash = hash;
            this.hashToRoom.set(hash, id);
        }
        this.notify();
        return true;
    }

    getRoomHashByID(id: number): string | undefined {
        return this.rooms.get(id)?.hash || undefined;
    }

    // ── Exits ─────────────────────────────────────────────────────────────────

    /** Mudlet `getRoomExits(roomID)` — `{ direction = toRoomID }`. Undefined
     *  for an unknown room (Mudlet pushes nothing at all in that case). */
    getRoomExits(id: number): Record<string, number> | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        const exits: Record<string, number> = {};
        for (const field of Object.values(DIR_FIELD)) {
            const val = (room as unknown as Record<string, number>)[field];
            if (val !== -1) exits[field] = val;
        }
        return exits;
    }

    /**
     * Mudlet `setExit(from, to, dir)` — `dir` is either a 1-12 integer or a
     * direction name ("north"/"n"/etc.). Returns true on success.
     */
    setExit(from: number, to: number, dir: number | string): boolean {
        const room = this.rooms.get(from);
        if (!room) return false;
        const dirInt = parseDirection(dir);
        if (dirInt == null) return false;
        // A destination that does not exist is refused rather than written:
        // TMap::setExit bails on `!pR_to && to > 0`, so an exit can never point
        // at a room that is not there. Anything below 1 is the documented way
        // to CLEAR the exit and is normalised to -1.
        if (to > 0 && !this.rooms.has(to)) return false;
        const dest = to < 1 ? -1 : to;
        const field = DIR_FIELD[dirInt];
        (room as unknown as Record<string, number>)[field] = dest;
        if (dest >= 0) room.stubs = room.stubs.filter(s => s !== dirInt);
        else this.clearStockExitAttributes(room, dirInt);
        this.notify();
        return true;
    }

    /** Mudlet `getExitStubs(roomID)` — the room's stub direction codes, or
     *  undefined for an unknown room (reported as `(nil, errMsg)` in Lua). */
    getExitStubs(id: number): number[] | undefined {
        const room = this.rooms.get(id);
        return room ? [...room.stubs] : undefined;
    }

    /**
     * Mudlet `getExitStubsNames(roomID)` — the room's exit stubs as direction
     * names ("north"/"northeast"/…, or "other" for the special-exit code 13)
     * rather than the numeric codes `getExitStubs` returns. Returns `undefined`
     * when the room doesn't exist so the binding can hand back Mudlet's
     * `(false, errMsg)`.
     */
    getExitStubsNames(id: number): string[] | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        return room.stubs.map(n => DIR_FIELD[n] ?? 'other');
    }

    /** Mudlet `findPath(from, to)` — see {@link findPath} in `./pathfinding`
     *  for the algorithm (A* with Mudlet's Euclidean-or-1 heuristic). */
    findPath(from: number, to: number): PathfindResult | null {
        // TMap::findPath: no search from inside the filter, which would ask
        // the filter about every exit again from inside itself.
        if (this.graphBuilding) return null;
        const filter = this.exitWeightFilter;
        const isSpecialExitLocked = (roomId: number, command: string) => this.isSpecialExitLocked(roomId, command);
        if (!filter) return findPath(this.rooms, from, to, null, isSpecialExitLocked);
        // The filter only runs while findPath builds its verdicts, before the
        // search starts, so holding the scope over the whole call is the same
        // as desktop holding it over initGraph (ScriptCallbackScope).
        this.graphBuilding = true;
        this.scriptCallbackDepth++;
        try {
            return findPath(this.rooms, from, to, filter, isSpecialExitLocked);
        } finally {
            this.scriptCallbackDepth--;
            this.graphBuilding = false;
        }
    }

    /** TMap::scriptCallbackInProgress — inside the exit weight filter or a map
     *  info contributor, where rooms and areas may not be deleted nor the map
     *  replaced (see {@link scriptCallbackDepth}). */
    scriptCallbackInProgress(): boolean {
        return this.scriptCallbackDepth > 0;
    }

    /** TMap::graphBuildInProgress — inside the exit weight filter, where no
     *  path may be searched for. */
    graphBuildInProgress(): boolean {
        return this.graphBuilding;
    }

    /** Mudlet `setExitWeightFilter(fn|nil)` — the callback consulted for every
     *  candidate exit during pathfinding, or null when none is installed. Set
     *  by the Lua binding; read only by {@link findPath}. */
    setExitWeightFilter(filter: ExitWeightFilter | null): void {
        this.exitWeightFilter = filter;
    }

    setExitStub(id: number, dir: number | string, set: boolean): boolean {
        const room = this.rooms.get(id);
        if (!room) return false;
        const dirInt = parseDirection(dir);
        if (dirInt == null) return false;
        if (set) {
            // A stub is a place an exit COULD go, so a direction that already
            // has one takes no stub (TRoom::setExitStub logs "There is already
            // an exit there!" and leaves the list alone). Without this the room
            // held a stub and an exit in the same direction, and
            // connectExitStub would offer to connect a direction that was
            // already connected.
            const field = DIR_FIELD[dirInt];
            const existing = (room as unknown as Record<string, number>)[field];
            if (existing !== undefined && existing !== -1) return true;
            if (!room.stubs.includes(dirInt)) room.stubs.push(dirInt);
        } else {
            room.stubs = room.stubs.filter(s => s !== dirInt);
        }
        this.notify();
        return true;
    }

    /**
     * Mudlet `lockExit(roomID, direction, lockIfTrue)` — toggle a stock-direction
     * exit lock so pathfinding (see `pathfinding.ts`) routes around it. `dir`
     * accepts the 1-12 integer code or a direction name ("north"/"n"/etc.).
     * Returns true on success, false when the room is missing or `dir` doesn't
     * resolve.
     */
    lockExit(id: number, dir: number | string, lock: boolean): boolean {
        const room = this.rooms.get(id);
        if (!room) return false;
        const dirInt = parseDirection(dir);
        if (dirInt == null) return false;
        const locks = room.exitLocks ?? (room.exitLocks = []);
        if (lock) { if (!locks.includes(dirInt)) locks.push(dirInt); }
        else room.exitLocks = locks.filter(d => d !== dirInt);
        this.notify();
        return true;
    }

    /**
     * Mudlet `hasExitLock(roomID, direction)` — whether the stock-direction exit
     * is currently locked. Returns false for an unlocked exit or when the room
     * doesn't exist (Lua binding maps the latter to `(false, errMsg)`).
     */
    hasExitLock(id: number, dir: number | string): boolean {
        const room = this.rooms.get(id);
        if (!room) return false;
        const dirInt = parseDirection(dir);
        if (dirInt == null) return false;
        return (room.exitLocks ?? []).includes(dirInt);
    }

    /**
     * Mudlet `addSpecialExit(exitRoomID, entranceRoomID, command)`. Both rooms
     * must exist and the command must be non-empty; each failure is a
     * `(nil, errMsg)` return in Mudlet, so the message is handed back here and
     * null means success (same shape as {@link setDoor}).
     */
    addSpecialExit(from: number, to: number, cmd: string): string | null {
        const r = this.rooms.get(from);
        if (!r) return `addSpecialExit: number ${from} is not a valid exit roomID`;
        if (!this.rooms.has(to)) return `addSpecialExit: number ${to} is not a valid entrance roomID`;
        if (typeof cmd !== 'string' || cmd.length === 0) {
            return 'addSpecialExit: the special exit name/command cannot be empty';
        }
        r.mSpecialExits[cmd] = to;
        this.notify();
        return null;
    }

    /** Mudlet `removeSpecialExit(exitRoomID, command)` — see {@link addSpecialExit}
     *  for the message/null return shape. */
    removeSpecialExit(from: number, cmd: string): string | null {
        const r = this.rooms.get(from);
        if (!r) return `removeSpecialExit: number ${from} is not a valid exit roomID`;
        if (typeof cmd !== 'string' || cmd.length === 0) {
            return 'removeSpecialExit: the exit command cannot be empty';
        }
        if (!(cmd in r.mSpecialExits)) {
            return `removeSpecialExit: the special exit name/command '${cmd}' does not exist in exit roomID ${from}`;
        }
        delete r.mSpecialExits[cmd];
        this.clearSpecialExitAttributes(from, cmd);
        this.notify();
        return null;
    }

    /**
     * Drop everything keyed by a special exit's command once the exit itself is
     * gone: its door, its lock, its weight, its custom line. Mudlet does this
     * in every path that removes one (TRoom::setSpecialExit(-1, cmd) drops the
     * custom line; removeAllSpecialExitsToRoom cleans up "related elements
     * first"), and leaving them behind is not inert — the command name is the
     * key, so re-adding the same exit later found a door, a lock and a line it
     * never asked for, and the room stayed unwalkable for reasons nothing showed.
     */
    private clearSpecialExitAttributes(roomId: number, cmd: string): void {
        const room = this.rooms.get(roomId);
        if (!room) return;
        // The per-command set is the authority; the destination-keyed list on
        // the room is the mirror the binary writer repacks, so it is rebuilt
        // rather than edited (two commands can share a destination, and only
        // one of them is going).
        if (this.specialExitLocks.get(roomId)?.delete(cmd)) this.syncSpecialExitLockMirror(roomId);
        this.clearSpecialExitDecorations(room, cmd);
    }

    /**
     * TRoom::removeSpecialExitExtras, less the lock: a special exit named like
     * a normal one ("n", "up"…) SHARES that exit's door, weight and custom
     * line, so while the normal exit (or another special exit of that name)
     * is still there nothing goes; and a stub in that direction keeps its door,
     * which is all a stub can carry.
     */
    private clearSpecialExitDecorations(room: MudletRoom, cmd: string): void {
        if (this.hasExitOrSpecialExitNamed(room, cmd)) return;
        delete room.exitWeights?.[cmd];
        delete room.customLines?.[cmd];
        delete room.customLinesColor?.[cmd];
        delete room.customLinesStyle?.[cmd];
        delete room.customLinesArrow?.[cmd];
        const dirInt = Object.prototype.hasOwnProperty.call(DIR_SHORT_TO_INT, cmd) ? DIR_SHORT_TO_INT[cmd] : undefined;
        const stubHoldsDoor = dirInt !== undefined && (room.stubs ?? []).includes(dirInt);
        if (!stubHoldsDoor) delete room.doors?.[cmd];
    }

    /**
     * The stock-exit twin of {@link clearSpecialExitAttributes}: an exit that
     * is cleared (setExit to a room below one, or the room it led to deleted)
     * takes its door, lock, weight and custom line with it, as TRoom::setExit
     * and TRoomDB::__removeRoom do — otherwise an exit made there again starts
     * out locked behind a door with a weight nothing shows.
     */
    private clearStockExitAttributes(room: MudletRoom, dirInt: number): void {
        const key = DIR_SHORT[dirInt];
        if (!key) return;
        delete room.doors?.[key];
        delete room.customLines?.[key];
        delete room.customLinesColor?.[key];
        delete room.customLinesStyle?.[key];
        delete room.customLinesArrow?.[key];
        if (!this.hasExitOrSpecialExitNamed(room, key)) delete room.exitWeights?.[key];
        if (room.exitLocks?.includes(dirInt)) room.exitLocks = room.exitLocks.filter(d => d !== dirInt);
    }

    /**
     * Mudlet's TRoom::hasExitOrSpecialExit(QString): whether `key` still names
     * an exit of the room — a normal one by its short direction ("n", "up"…),
     * or a special one by its command. A special exit named like a normal one
     * shares that exit's weight, so removing the special exit must leave the
     * weight while the normal exit is still there.
     */
    private hasExitOrSpecialExitNamed(room: MudletRoom, key: string): boolean {
        if (Object.prototype.hasOwnProperty.call(DIR_SHORT_TO_INT, key)) {
            const dirInt = DIR_SHORT_TO_INT[key];
            const dest = (room as unknown as Record<string, number>)[DIR_FIELD[dirInt]];
            return Number.isFinite(dest) && dest > 0;
        }
        return Object.prototype.hasOwnProperty.call(room.mSpecialExits ?? {}, key);
    }

    getSpecialExitsSwap(id: number): Record<string, number> {
        return { ...(this.rooms.get(id)?.mSpecialExits ?? {}) };
    }

    /**
     * Mudlet `getSpecialExits(roomID [, listAllExits])` — special exits keyed by
     * destination room id: `{ [exitRoomID] = { [command] = "0"|"1" } }`, where
     * "1" marks a locked exit. When several commands lead to the same room and
     * `listAllExits` is false (the default), only the lowest-weight command is
     * reported — among equally weighted ones the alphabetically LAST, since
     * desktop walks them in QMap (key) order and keeps a later tie (`<=`); pass
     * `true` to list every command. Returns `{}` for a missing
     * room. The lock flag follows this client's data model (special-exit locks
     * are tracked by destination room id, see pathfinding.ts).
     */
    getSpecialExits(id: number, listAllExits = false): Record<number, Record<string, string>> | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        const weights = room.exitWeights ?? {};
        // Group the commands leading to each destination room.
        const byDest = new Map<number, string[]>();
        for (const [cmd, dest] of Object.entries(room.mSpecialExits ?? {})) {
            const list = byDest.get(dest);
            if (list) list.push(cmd);
            else byDest.set(dest, [cmd]);
        }
        const lockFlag = (cmd: string) => (this.isSpecialExitLocked(id, cmd) ? '1' : '0');
        const out: Record<number, Record<string, string>> = {};
        for (const [dest, cmds] of byDest) {
            const inner: Record<string, string> = {};
            if (listAllExits || cmds.length === 1) {
                for (const cmd of cmds) inner[cmd] = lockFlag(cmd);
            } else {
                // Mudlet's rule: the cheapest UNLOCKED command wins, and only if
                // every command to this room is locked does the cheapest locked
                // one get reported. Commands are visited in QString order (UTF-16
                // code units, as Array#sort compares) and a tie goes to the later.
                let bestUnlocked: string | null = null, bestUnlockedWeight = Infinity;
                let bestLocked: string | null = null, bestLockedWeight = Infinity;
                for (const cmd of [...cmds].sort()) {
                    const w = weights[cmd] ?? 1;
                    if (this.isSpecialExitLocked(id, cmd)) {
                        if (w <= bestLockedWeight) { bestLockedWeight = w; bestLocked = cmd; }
                    } else if (w <= bestUnlockedWeight) {
                        bestUnlockedWeight = w; bestUnlocked = cmd;
                    }
                }
                const best = bestUnlocked ?? bestLocked;
                if (best != null) inner[best] = lockFlag(best);
            }
            out[dest] = inner;
        }
        return out;
    }

    /**
     * Mudlet `getExitWeights(roomID)` — per-exit weight overrides as
     * `{ [exit] = weight }`. Stock exits are keyed by their short direction name
     * ("n"/"ne"/"up"/…), special exits by the verbatim command. Returns `{}`
     * when the room has no overrides or doesn't exist.
     */
    getExitWeights(id: number): Record<string, number> {
        return { ...(this.rooms.get(id)?.exitWeights ?? {}) };
    }

    /**
     * Mudlet `setExitWeight(roomID, exitCommand, weight)` — override the weight
     * of a single exit. `exitCommand` is a stock direction (1-12 or a name) or a
     * special-exit command. A weight of 0 resets the override (pathfinding falls
     * back to the destination room's weight); negative weights are rejected.
     * Each refusal is a `(nil, errMsg)` return in Mudlet, so the message is
     * handed back here and null means success (see {@link setDoor}).
     */
    setExitWeight(id: number, exitCommand: number | string, weight: number): string | null {
        const room = this.rooms.get(id);
        if (!room) return `setExitWeight: number ${id} is not a valid roomID`;
        const dirInt = parseDirection(exitCommand);
        const key = dirInt != null ? DIR_SHORT[dirInt] : String(exitCommand ?? '');
        // Mudlet checks the exit before the weight, so a bad direction on a
        // negative weight reports the direction.
        if (!this.hasExitOrSpecialExit(room, dirInt, key)) {
            return `setExitWeight: roomID ${id} does not have an exit that can be identified from '${String(exitCommand)}'`;
        }
        if (!Number.isFinite(weight) || weight < 0) {
            return `setExitWeight: weight ${weight} is outside of the usable range of 0`
                + ' (which resets the weight back to that of the destination room) to 2147483647';
        }
        if (weight === 0) delete room.exitWeights[key];
        else room.exitWeights[key] = weight;
        this.notify();
        return null;
    }

    /**
     * Mudlet `clearSpecialExits(roomID)` — remove every special exit from the
     * room, along with the locks, and the doors, weights and custom lines
     * keyed by those commands that no normal exit shares (Mudlet's
     * TRoom::clearSpecialExits does the same cleanup).
     * Returns true on success, false when the room doesn't exist.
     */
    clearSpecialExits(id: number): boolean {
        const room = this.rooms.get(id);
        if (!room) return false;
        const commands = Object.keys(room.mSpecialExits);
        room.mSpecialExits = {};
        for (const cmd of commands) this.clearSpecialExitDecorations(room, cmd);
        room.mSpecialExitLocks = [];
        this.specialExitLocks.delete(id);
        this.notify();
        return true;
    }

    /**
     * Mudlet `lockSpecialExit(fromRoomID, toRoomID, command, lockIfTrue)` — lock
     * or unlock a special exit so pathfinding skips it. Mudlet ignores the
     * `toRoomID` argument (kept for signature compatibility); the lock is keyed
     * by the COMMAND (TRoom::mSpecialExitLocks is a `QSet<QString>`), so two
     * commands leading to the same room lock independently. Returns true on
     * success or an error string (room missing / no such command) the binding
     * turns into `(nil, errMsg)`.
     */
    lockSpecialExit(fromId: number, command: string, lock: boolean): true | string {
        const room = this.rooms.get(fromId);
        if (!room) return `lockSpecialExit: roomID ${fromId} does not exist`;
        if (!Object.prototype.hasOwnProperty.call(room.mSpecialExits, command)) {
            return `lockSpecialExit: the special exit name/command '${command}' does not exist in roomID ${fromId}`;
        }
        const locked = this.lockedSpecialCommands(fromId);
        if (lock) locked.add(command);
        else locked.delete(command);
        // Keep the destination-keyed mirror in step: it is what the binary
        // writer repacks into the on-disk "1"+command form, and what
        // pathfinding's per-destination check reads.
        this.syncSpecialExitLockMirror(fromId);
        this.notify();
        return true;
    }

    /**
     * Per-command special-exit locks for a room, created on first use. Seeded
     * from the destination-keyed list a loaded map arrives with, since the
     * binary reader collapses Mudlet's per-command locks down to the rooms they
     * lead to (`MudletRoom.mSpecialExitLocks` is `number[]`) — so an imported
     * map starts out with every command to a locked destination locked, exactly
     * as it renders today, and diverges only as scripts lock individual
     * commands.
     */
    private lockedSpecialCommands(roomId: number): Set<string> {
        let set = this.specialExitLocks.get(roomId);
        if (!set) {
            set = new Set();
            const room = this.rooms.get(roomId);
            for (const [cmd, dest] of Object.entries(room?.mSpecialExits ?? {})) {
                if ((room?.mSpecialExitLocks ?? []).includes(dest)) set.add(cmd);
            }
            this.specialExitLocks.set(roomId, set);
        }
        return set;
    }

    /** Rebuild a room's destination-keyed `mSpecialExitLocks` from the
     *  authoritative per-command set. */
    private syncSpecialExitLockMirror(roomId: number): void {
        const room = this.rooms.get(roomId);
        if (!room) return;
        const dests = new Set<number>();
        for (const cmd of this.specialExitLocks.get(roomId) ?? []) {
            const dest = room.mSpecialExits[cmd];
            if (dest !== undefined) dests.add(dest);
        }
        room.mSpecialExitLocks = [...dests];
    }

    /**
     * Mudlet `hasSpecialExitLock(fromRoomID, toRoomID, command)` — whether the
     * special exit is locked. As with `lockSpecialExit`, the `toRoomID` argument
     * is ignored and the lock is resolved via the command's destination room.
     * Returns the boolean lock state, or an error string (room missing / no such
     * command) the binding turns into `(false, errMsg)`.
     */
    hasSpecialExitLock(fromId: number, command: string): boolean | string {
        const room = this.rooms.get(fromId);
        if (!room) return `hasSpecialExitLock: roomID ${fromId} does not exist`;
        if (!Object.prototype.hasOwnProperty.call(room.mSpecialExits, command)) {
            return `hasSpecialExitLock: the special exit name/command '${command}' does not exist in roomID ${fromId}`;
        }
        return this.isSpecialExitLocked(fromId, command);
    }

    /** Whether one special-exit COMMAND is locked. */
    isSpecialExitLocked(roomId: number, command: string): boolean {
        return this.lockedSpecialCommands(roomId).has(command);
    }

    /**
     * Mudlet `getAllRoomEntrances(roomID)` — every room that has an exit (stock
     * or special) leading into this room, as a sorted, de-duplicated id list.
     * A room with an exit back into itself lists itself, as on desktop.
     * Returns `undefined` when the room doesn't exist.
     */
    getAllRoomEntrances(id: number): number[] | undefined {
        if (!this.rooms.has(id)) return undefined;
        const entrances = new Set<number>();
        for (const [otherId, r] of this.rooms) {
            let found = false;
            for (const field of Object.values(DIR_FIELD)) {
                if ((r as unknown as Record<string, number>)[field] === id) { found = true; break; }
            }
            if (!found) {
                for (const dest of Object.values(r.mSpecialExits)) {
                    if (dest === id) { found = true; break; }
                }
            }
            if (found) entrances.add(otherId);
        }
        return [...entrances].sort((a, b) => a - b);
    }

    /**
     * Mudlet `connectExitStub(fromID, direction)` / `(fromID, toID[, direction])`
     * — hook up an existing exit stub to another room, wiring the reverse stub
     * back too. Dispatches the three Mudlet call forms:
     *   • explicit `(fromID, toID, direction)` — connect the stub in `direction`.
     *   • direction only — find the nearest in-area room sitting in that
     *     direction that has a matching reverse stub.
     *   • toID only — connect when exactly one pair of reverse stubs exists.
     * A bare numeric second argument is resolved to a direction or a toID by
     * checking what actually exists (a stub in that direction vs. a room with
     * that id); genuinely ambiguous cases return an error asking for a string
     * direction. Returns true on success or an error string.
     */
    connectExitStub(fromId: number, arg2: number | string, arg3?: number | string): true | string {
        const from = this.rooms.get(fromId);
        if (!from) return `connectExitStub: fromID (${fromId}) does not exist`;

        if (arg3 !== undefined) {
            const dir = parseDirection(arg3);
            if (dir == null) return `connectExitStub: argument '${arg3}' cannot be parsed as a valid direction`;
            return this.connectStubByDirAndTo(fromId, dir, Math.trunc(Number(arg2)));
        }

        // A string second argument is always a direction name (the binding has
        // already coerced numeric-string captures to numbers).
        if (typeof arg2 === 'string') {
            const dir = parseDirection(arg2);
            if (dir == null) return `connectExitStub: argument '${arg2}' cannot be parsed as a valid direction`;
            return this.connectStubByDir(fromId, dir);
        }

        // A number is a toID or a direction code, both truncated as desktop's
        // lua_tointeger reads them.
        const value = Math.trunc(Number(arg2));
        if (!Number.isFinite(value)) {
            return `connectExitStub: argument '${String(arg2)}' cannot be parsed as a toID or direction`;
        }
        // Outside DIR_NORTH..DIR_OUT (1..12) a number can only be a toID (zero
        // and negatives too, so they fail as one). Inside it, desktop's
        // TLuaInterpreter::connectExitStub weighs the code against what exists
        // — a room with that id vs. a stub in that direction — and refuses only
        // when both are there.
        if (value < 1 || value > 12) {
            return this.connectStubByTo(fromId, value);
        }
        const isStubDir = from.stubs.includes(value);
        const isRoomId = this.rooms.has(value);
        if (isRoomId) {
            if (isStubDir) {
                return `connectExitStub: ${value} is too ambiguous a number to parse into a toID or a direction code`
                    + ' as both are valid in this case. If this is a direction, try providing it as a string';
            }
            return this.connectStubByTo(fromId, value);
        }
        if (isStubDir) return this.connectStubByDir(fromId, value);
        return `connectExitStub: ${value} is not valid as a toID nor a direction code`;
    }

    /** connectExitStub direction-only form (Mudlet connectExitStubByDirection). */
    private connectStubByDir(fromId: number, dir: number): true | string {
        const from = this.rooms.get(fromId)!;
        const uv = UNIT_VECTORS[dir];
        if (!uv) return `connectExitStub: direction ${dir} is not a stock direction`;
        if (!from.stubs.includes(dir)) return `connectExitStub: fromID (${fromId}) does not have an exit stub in the given direction`;
        const reverse = REVERSE_DIR[dir];
        const area = this.areas.get(from.area);
        if (!area) return `connectExitStub: fromID (${fromId}) room does not have an area`;
        const [ux, uy, uz] = uv;
        let minDistance = -1;
        let minRoom = 0;
        for (const toId of area.rooms) {
            if (toId === fromId) continue;
            const to = this.rooms.get(toId);
            if (!to || !to.stubs.includes(reverse)) continue;
            let dx = 0, dy = 0, dz = 0;
            if (uz) { dz = to.z - from.z; if (!sameSign(dz, uz) || dz === 0) continue; }
            else if (to.z !== from.z) continue;
            if (ux) { dx = to.x - from.x; if (!sameSign(dx, ux) || dx === 0) continue; }
            else if (to.x !== from.x) continue;
            // Y is screen-flipped relative to the unit vector, so the matching
            // room sits in the OPPOSITE y sign (Mudlet does the same).
            if (uy) { dy = to.y - from.y; if (sameSign(dy, uy) || dy === 0) continue; }
            else if (to.y !== from.y) continue;
            const msd = dx * dx + dy * dy + dz * dz;
            if (minDistance === -1 || msd < minDistance) { minRoom = toId; minDistance = msd; }
        }
        if (!minRoom) return `connectExitStub: fromID (${fromId}) does not have another room in the indicated direction with an exit stub in the reverse direction to connect to in its area`;
        this.setExit(fromId, minRoom, dir);
        this.setExit(minRoom, fromId, reverse);
        return true;
    }

    /** connectExitStub toID-only form (Mudlet connectExitStubByToId). */
    private connectStubByTo(fromId: number, toId: number): true | string {
        const from = this.rooms.get(fromId)!;
        if (toId === fromId) return `connectExitStub: fromID and toID are the same (${fromId})`;
        const to = this.rooms.get(toId);
        if (!to) return `connectExitStub: toID (${toId}) room does not exist`;
        if (from.stubs.length === 0) return `connectExitStub: fromID (${fromId}) does not have any stub exits`;
        if (to.stubs.length === 0) return `connectExitStub: toID (${toId}) does not have any stub exits`;
        const toReverse = new Set(to.stubs.map(d => REVERSE_DIR[d]).filter((d): d is number => d != null));
        const usable = [...new Set(from.stubs)].filter(d => toReverse.has(d));
        if (usable.length === 0) return `connectExitStub: no pairs of reverse stubs found between rooms ${fromId} and ${toId}`;
        if (usable.length > 1) {
            // Naming the directions is the whole point of this refusal: the
            // caller is being sent away to pick one, so the message has to say
            // which there are to pick from.
            const choices = usable.map(d => `'${DIR_FIELD[d] ?? d}' (${d})`).join(', ');
            return `connectExitStub: multiple pairs of reverse stubs found between rooms ${fromId}`
                + ` and ${toId}, please try again with the three argument function and one of the`
                + ` follow directions: ${choices}`;
        }
        const dir = usable[0];
        this.setExit(fromId, toId, dir);
        this.setExit(toId, fromId, REVERSE_DIR[dir]);
        return true;
    }

    /** connectExitStub explicit form (Mudlet connectExitStubByDirectionAndToId). */
    private connectStubByDirAndTo(fromId: number, dir: number, toId: number): true | string {
        const from = this.rooms.get(fromId)!;
        if (toId === fromId) return `connectExitStub: fromID and toID are the same (${fromId})`;
        if (!from.stubs.includes(dir)) return `connectExitStub: fromID (${fromId}) does not have an exit stub in the given direction`;
        const to = this.rooms.get(toId);
        if (!to) return `connectExitStub: toID (${toId}) room does not exist`;
        const reverse = REVERSE_DIR[dir];
        if (!to.stubs.includes(reverse)) return `connectExitStub: toID (${toId}) does not have an exit stub in the reverse direction`;
        this.setExit(fromId, toId, dir);
        this.setExit(toId, fromId, reverse);
        return true;
    }

    // ── Custom exit lines ─────────────────────────────────────────────────────

    /**
     * Mudlet `getCustomLines(roomID)` — per-direction custom exit lines drawn
     * on the map. Returns `undefined` when the room doesn't exist so the Lua
     * wrapper can hand back `nil`; otherwise a `{ dir = { attributes, points } }`
     * table (empty when the room has no custom lines). Points are X/Y only, as
     * Mudlet stores and reports them — a line lies on its owning room's Z.
     */
    getCustomLines(id: number): Record<string, {
        attributes: { color: { r: number; g: number; b: number }; style: string; arrow: boolean };
        points: Array<{ x: number; y: number }>;
    }> | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        const out: Record<string, {
            attributes: { color: { r: number; g: number; b: number }; style: string; arrow: boolean };
            points: Array<{ x: number; y: number }>;
        }> = {};
        for (const key of Object.keys(room.customLines ?? {})) {
            const color = room.customLinesColor?.[key];
            const styleNum = room.customLinesStyle?.[key] ?? 1;
            out[key] = {
                attributes: {
                    color: color ? { r: color.r, g: color.g, b: color.b } : { r: 255, g: 255, b: 255 },
                    style: PEN_STYLE_NAMES[styleNum] ?? 'solid line',
                    arrow: !!room.customLinesArrow?.[key],
                },
                points: (room.customLines[key] ?? []).map(([x, y]) => ({ x, y })),
            };
        }
        return out;
    }

    /**
     * Mudlet `removeCustomLine(roomID, direction)` — drop the custom exit line
     * for a direction (stock direction number/name or a special-exit command).
     * The key form stored varies by map source, so we try the raw command, the
     * canonical long name and the short name. Like desktop, every refusal — no
     * such room, no exit in that direction, no line on it — is a message (the
     * Lua side's `nil, errMsg`); null means the line was removed.
     */
    removeCustomLine(id: number, dir: number | string): string | null {
        const room = this.rooms.get(id);
        if (!room) return `removeCustomLine: number ${id} is not a valid roomID`;
        const dirInt = parseDirection(dir);
        const label = String(dir);
        const exitKey = dirInt != null ? DIR_SHORT[dirInt] : label;
        if (!this.hasExitOrSpecialExit(room, dirInt, exitKey)) {
            return `removeCustomLine: roomID ${id} does not have an exit in a direction that can be identified from '${label}'`;
        }
        const candidates: string[] = [];
        if (typeof dir === 'string') candidates.push(dir);
        if (dirInt != null) { candidates.push(DIR_FIELD[dirInt], DIR_SHORT[dirInt]); }
        const key = candidates.find(k => k != null && Object.prototype.hasOwnProperty.call(room.customLines, k));
        if (key == null) {
            return `removeCustomLine: roomID ${id} does not have a custom line for the exit '${label}'`;
        }
        delete room.customLines[key];
        delete room.customLinesColor[key];
        delete room.customLinesStyle[key];
        delete room.customLinesArrow[key];
        this.notify();
        return null;
    }

    /**
     * Mudlet `addCustomLine(roomID, id_to, direction, style, color, arrow)`.
     * `target` is either a destination room id (line drawn to that room's
     * position, which must be in the same area) or an explicit list of
     * `[x, y, z]` points. `style` is one of Mudlet's pen-style names
     * ("solid line", "dot line", "dash line", "dash dot line",
     * "dash dot dot line"). Returns false when the room/target is invalid, the
     * areas differ, no points are supplied, or the style name is unknown.
     */
    addCustomLine(
        id: number,
        target: number | Array<[number, number, number]>,
        direction: number | string,
        style: string,
        color: { r: number; g: number; b: number },
        arrow: boolean,
    ): string | null {
        const room = this.rooms.get(id);
        if (!room) return `number ${id} is not a valid roomID`;

        let points: Array<[number, number]>;
        if (typeof target === 'number') {
            const to = this.rooms.get(target);
            if (!to) return `number ${target} is not a valid target roomID`;
            if (to.area !== room.area) {
                return `target room is in area ID ${to.area}, which is not the one (ID: ${room.area})`
                    + ' in which this custom line is to be drawn';
            }
            points = [[to.x, to.y]];
        } else {
            if (!Array.isArray(target) || target.length === 0) {
                return 'the coordinate list is empty, at least one {x, y, z} point is needed';
            }
            // Mudlet's #5272 crash guard: an entry like `{}` carries no
            // coordinates and must be rejected rather than stored as NaN.
            if (target.some(p => !Number.isFinite(Number(p?.[0])) || !Number.isFinite(Number(p?.[1])))) {
                return 'every coordinate must be a {x, y, z} triple of numbers';
            }
            points = target.map(p => [Number(p[0]), Number(p[1])] as [number, number]);
        }

        // Desktop reads each channel with lua_tointeger, so a fractional colour
        // is truncated before the range check and stored as the integer.
        color = { r: Math.trunc(Number(color.r)), g: Math.trunc(Number(color.g)), b: Math.trunc(Number(color.b)) };
        for (const [channel, value] of [['red', color.r], ['green', color.g], ['blue', color.b]] as const) {
            if (!Number.isFinite(value) || value < 0 || value > 255) {
                return `${channel} value ${value} needs to be between 0-255`;
            }
        }

        const styleNum = Number(
            Object.keys(PEN_STYLE_NAMES).find(k => PEN_STYLE_NAMES[Number(k)] === style),
        );
        if (!styleNum) return mustBeOneOf('line style', ['solid line', 'dot line', 'dash line', 'dash dot line', 'dash dot dot line'], style);

        // Key by the SHORT direction name ("e", "up", …), which is what Mudlet
        // normalises to via dirToString and what its saved maps carry — keying
        // by the long name made getCustomLines unable to read back a line this
        // very function had just written. Anything unrecognised (a special-exit
        // command) is stored verbatim, as Mudlet does.
        const dirInt = parseDirection(direction);
        const key = dirInt != null ? DIR_SHORT[dirInt] : String(direction);
        if (!key) return `"${direction}" is not a direction this room has an exit for`;
        if (!this.hasExitOrSpecialExit(room, dirInt, key)) {
            return `roomID ${id} does not have an exit in a direction that can be identified from '${direction}'`;
        }

        room.customLines[key] = points;
        room.customLinesColor[key] = { spec: 1, alpha: 255, r: color.r, g: color.g, b: color.b };
        room.customLinesStyle[key] = styleNum;
        room.customLinesArrow[key] = arrow;
        this.notify();
        return null;
    }

    /**
     * Whether a room has a stock exit in `dirInt`, or a special exit whose
     * command is `key`. Mirrors Mudlet's TRoom::hasExitOrSpecialExit, which
     * addCustomLine consults before drawing — a custom line is a decoration for
     * an existing exit, not a way to invent one.
     */
    private hasExitOrSpecialExit(room: MudletRoom, dirInt: number | null | undefined, key: string): boolean {
        if (dirInt != null) {
            const field = DIR_FIELD[dirInt];
            const target = field ? (room as unknown as Record<string, number>)[field] : 0;
            // A stub alone is not an exit here: TRoom::hasExitOrSpecialExit
            // looks at the exit itself, so desktop refuses a line for a
            // direction that only has a stub.
            return !!target && target > 0;
        }
        return Object.prototype.hasOwnProperty.call(room.mSpecialExits ?? {}, key);
    }

    // ── Doors ─────────────────────────────────────────────────────────────────

    /** Mudlet `getDoors(roomID)` — `{ exitCmd = doorType }`. Undefined for an
     *  unknown room, which the Lua binding reports as `(nil, errMsg)`. */
    getDoors(id: number): Record<string, number> | undefined {
        const room = this.rooms.get(id);
        return room ? { ...room.doors } : undefined;
    }

    /**
     * Mudlet `setDoor(roomID, exitCmd, status)`. exitCmd is either a stock
     * direction — spelled exactly as Mudlet keys its door map ("n"/"ne"/…/
     * "up"/"down"/"in"/"out"), which is also what a saved map carries — or an
     * arbitrary special-exit command string, used as-is.
     *
     * Only those twelve exact, lower-case spellings name a stock exit: desktop
     * compares the command against them verbatim (TLuaInterpreter::setDoor),
     * so "east", "E" or "4" are special-exit names and are refused unless the
     * room has a special exit called that — they never touch the stock door.
     *
     * Mudlet refuses a direction the room has no exit *or stub* for, and a
     * status outside 0-3; both are `(nil, errMsg)` returns rather than a bare
     * false, so the failure is reported here as the message string. Otherwise
     * the answer is TRoom::setDoor's: true when the door changed, false when it
     * already had that status.
     */
    setDoor(id: number, cmd: string, val: number): string | boolean {
        const room = this.rooms.get(id);
        if (!room) return `setDoor: number ${id} is not a valid roomID`;
        const key = String(cmd ?? '');
        const dirInt = Object.prototype.hasOwnProperty.call(DIR_SHORT_TO_INT, key)
            ? DIR_SHORT_TO_INT[key]
            : null;
        if (dirInt != null) {
            const target = (room as unknown as Record<string, number>)[DIR_FIELD[dirInt]];
            if (!(target > 0) && !(room.stubs ?? []).includes(dirInt)) {
                return `setDoor: roomID ${id} does not have a normal exit or a stub exit in direction '${key}'`;
            }
        } else if (!Object.prototype.hasOwnProperty.call(room.mSpecialExits ?? {}, key)) {
            return `setDoor: roomID ${id} does not have a special exit in direction '${key}'`;
        }
        if (!Number.isFinite(val) || val < 0 || val > 3) {
            return `setDoor: door type ${val} is not one of 0='none', 1='open', 2='closed' or 3='locked'`;
        }
        const had = Object.prototype.hasOwnProperty.call(room.doors, key) ? room.doors[key] : 0;
        if (had === val) return false;
        if (val <= 0) delete room.doors[key];
        else room.doors[key] = val;
        this.notify();
        return true;
    }

    // ── User data ─────────────────────────────────────────────────────────────

    /**
     * Mudlet `getRoomUserData(id, key)` — returns the stored value, or
     * `undefined` when either the room or the key is missing. The Lua binding
     * differentiates the two cases when the script asks for the full-error
     * shape (`fullErr=true`).
     */
    getRoomUserData(id: number, key: string): string | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        return Object.prototype.hasOwnProperty.call(room.userData, key)
            ? room.userData[key]
            : undefined;
    }

    setRoomUserData(id: number, key: string, value: string): boolean {
        const r = this.rooms.get(id);
        if (!r) return false;
        r.userData[key] = value;
        this.notify();
        return true;
    }

    /**
     * Mudlet `getRoomUserDataKeys(id)` — returns the user-data keys for the
     * room (possibly empty) or `undefined` when the room itself does not
     * exist. The Bridge.lua wrapper converts the JS array to a 1-indexed Lua
     * table and the `undefined` miss to `nil`.
     */
    getRoomUserDataKeys(id: number): string[] | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        // Desktop's userData is a QMap, so its keys come back sorted
        // (case-sensitive, by UTF-16 code unit — a plain sort()), not in the
        // order they were set.
        return Object.keys(room.userData).sort();
    }

    /**
     * Mudlet `getAllRoomUserData(roomID)` — every key/value pair stored on the
     * room as `{ key = value }`. Returns `undefined` when the room itself does
     * not exist (the Lua binding turns that into Mudlet's `(false, errMsg)`).
     */
    getAllRoomUserData(id: number): Record<string, string> | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        return { ...room.userData };
    }

    /**
     * Mudlet `clearRoomUserData(roomID)` — wipe every user-data entry on the
     * room. Returns `true` when something was cleared, `false` when it was
     * already empty, and `undefined` when the room doesn't exist.
     */
    clearRoomUserData(id: number): boolean | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        if (Object.keys(room.userData).length === 0) return false;
        room.userData = {};
        this.notify();
        return true;
    }

    /**
     * Mudlet `clearRoomUserDataItem(roomID, key)` — drop a single user-data
     * key. Returns `true` when the key existed, `false` when it didn't, and
     * `undefined` when the room doesn't exist.
     */
    clearRoomUserDataItem(id: number, key: string): boolean | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        if (!Object.prototype.hasOwnProperty.call(room.userData, key)) return false;
        delete room.userData[key];
        this.notify();
        return true;
    }

    /**
     * Mudlet `resetRoomArea(roomID)` — move the room back to the default "void"
     * area (-1). Returns `true` on success, `undefined` when the room doesn't
     * exist (Lua → `(nil, errMsg)`). Doesn't go through {@link setRoomArea},
     * which refuses an areaID below 1 — resetRoomArea is Mudlet's documented
     * way to reach the default area.
     */
    resetRoomArea(id: number): boolean | undefined {
        const room = this.rooms.get(id);
        if (!room) return undefined;
        const oldArea = this.areas.get(room.area);
        if (oldArea) {
            oldArea.rooms = oldArea.rooms.filter(r => r !== id);
            this.updateAreaBounds(room.area);
        }
        // Mudlet's TRoom::setArea(-1) also files the room under the default
        // area's own room list (creating the TArea when it is missing). That
        // list is what the renderer and every area-scoped query read, so a room
        // reachable only through `room.area` would vanish off the map.
        let target = this.areas.get(-1);
        if (!target) {
            target = makeArea();
            this.areas.set(-1, target);
            if (!this.areaNames.has(-1)) this.areaNames.set(-1, DEFAULT_AREA_NAME);
        }
        room.area = -1;
        if (!target.rooms.includes(id)) target.rooms.push(id);
        this.updateAreaBounds(-1);
        this.notify();
        return true;
    }

    // ── Map-level user data ───────────────────────────────────────────────────
    // Mudlet getMapUserData/setMapUserData/clearMapUserData operate on the
    // map's mUserData dict. Loaded binary maps populate this via
    // loadMapUserData(); scripts use it as free-form key/value storage that
    // survives serialization back to .dat.

    /**
     * Mudlet `getMapUserData(key)` — returns the stored value, or `undefined`
     * when the key has never been set. The Lua binding turns the missing case
     * into Mudlet's `(false, errMsg)` 2-tuple.
     */
    getMapUserData(key: string): string | undefined {
        return Object.prototype.hasOwnProperty.call(this.mapUserData, key)
            ? this.mapUserData[key]
            : undefined;
    }

    setMapUserData(key: string, value: string): void {
        this.mapUserData[key] = value;
        this.notify();
    }

    /**
     * Mudlet `clearMapUserData()` (no args) wipes the entire map-level user
     * data dict — used by scripts that want a clean slate when re-importing
     * data. The single-key form is exposed under `clearMapUserDataItem` to
     * match Mudlet's split.
     */
    clearMapUserData(): boolean {
        if (Object.keys(this.mapUserData).length === 0) return false;
        this.mapUserData = {};
        this.notify();
        return true;
    }

    clearMapUserDataItem(key: string): boolean {
        if (!(key in this.mapUserData)) return false;
        delete this.mapUserData[key];
        this.notify();
        return true;
    }

    getAllMapUserData(): Record<string, string> {
        return { ...this.mapUserData };
    }

    /** Replace the entire map-level user-data dict (e.g. after loading a .dat). */
    // ── Area graph (desktop's TAreaGraph) ─────────────────────────────────────

    /** The areas as a graph with a world layout — see map/areaGraph.ts. It
     *  reads the map through this source, and keeps its layout in the map's
     *  user data, so a map replaced under it is noticed on the next read. */
    private readonly areaGraph = new AreaGraph({
        areaNames: () => this.areaNames,
        areaRooms: () => {
            const out = new Map<number, readonly number[]>();
            for (const [id, area] of this.areas) out.set(id, area.rooms);
            return out;
        },
        room: id => this.areaGraphRoom(this.rooms.get(id)),
        rooms: () => [...this.rooms.values()].map(r => this.areaGraphRoom(r)!),
        getUserData: key => this.getMapUserData(key),
        // Written without a notify: reading the graph lays it out, and a read
        // is no change anyone has to redraw for.
        setUserData: (key, value) => {
            if (value === undefined) delete this.mapUserData[key];
            else this.mapUserData[key] = value;
        },
    });

    private areaGraphRoom(room: MudletRoom | undefined): AreaGraphRoom | undefined {
        if (!room) return undefined;
        return {
            area: room.area, x: room.x, y: room.y,
            exits: () => [
                room.north, room.northeast, room.east, room.southeast, room.south, room.southwest,
                room.west, room.northwest, room.up, room.down, room.in, room.out,
                ...Object.values(room.mSpecialExits ?? {}),
            ],
        };
    }

    /** Mudlet getAreaGraph(): the areas, by id in ascending order, and the
     *  links between them sorted by (from, to). */
    getAreaGraph(): { areas: AreaGraphNode[]; links: AreaGraphLink[] } {
        this.areaGraph.refresh();
        return { areas: this.areaGraph.getNodes(), links: this.areaGraph.getLinks() };
    }

    /** Mudlet setAreaGraphPosition(areaID, x, y): pins the area there. False
     *  for an area the graph does not have, or a coordinate out of range. */
    setAreaGraphPosition(areaId: number, x: number, y: number): boolean {
        if (!this.areaGraph.setPosition(areaId, [x, y])) return false;
        this.notify();
        return true;
    }

    /** Mudlet resetAreaGraphLayout([keepPinned]). */
    resetAreaGraphLayout(keepPinned: boolean): void {
        this.areaGraph.resetLayout(keepPinned);
        this.notify();
    }

    loadMapUserData(data: Record<string, string> | undefined | null): void {
        this.mapUserData = data ? { ...data } : {};
        this.notify();
    }

    // ── Areas ─────────────────────────────────────────────────────────────────

    /**
     * Mudlet `addAreaName(name)` returns a numeric area ID on success or
     * `(false, errMsg)` when the name is empty or already in use.
     */
    addAreaName(rawName: string): number | { ok: false; err: string } {
        // Mudlet trims the name before validating and stores the trimmed form.
        const name = typeof rawName === 'string' ? rawName.trim() : '';
        if (name.length === 0) {
            return { ok: false, err: 'addAreaName: area names may not be empty strings (and spaces are trimmed from the ends)' };
        }
        for (const [aid, n] of this.areaNames) {
            if (n === name) {
                return { ok: false, err: `addAreaName: area names may not be duplicated and areaID ${aid} already has the name '${name}'` };
            }
        }
        // The first free id from the hint on, as TRoomDB::createNewAreaID
        // counts it, and the hint moves past what it returns. Rescanning from
        // 1 every time reused a deleted area's number — which anything still
        // holding that id would then read as the new area — and made bulk
        // area creation quadratic in the area count.
        let id = Math.max(1, this.areaIdHint);
        while (this.areas.has(id) || this.areaNames.has(id)) id++;
        this.areaIdHint = id + 1;
        if (id >= this.nextAreaId) this.nextAreaId = id + 1;
        this.areas.set(id, makeArea());
        this.areaNames.set(id, name);
        this.notify();
        return id;
    }

    /**
     * Mudlet `deleteArea(areaID|areaName)` — deletes the area record and the
     * rooms it contained. The default area cannot be deleted and an areaID
     * below 1 names it, so every refusal (unknown id/name, empty name, the
     * default area) is a `(nil, errMsg)` return there: the message is handed
     * back here and null means success (see {@link setDoor}).
     */
    deleteArea(idOrName: number | string): string | null {
        let id: number;
        if (typeof idOrName === 'string' && !/^-?\d+$/.test(idOrName.trim())) {
            if (idOrName.length === 0) return 'deleteArea: an empty string is not a valid area name';
            const resolved = this.resolveAreaId(idOrName);
            if (resolved == null) return `deleteArea: string '${idOrName}' is not a valid area name`;
            // Reached by name, the default area is still off limits.
            if (resolved < 1) return "deleteArea: you can't delete the default area";
            id = resolved;
        } else {
            id = Number(idOrName);
            if (!Number.isFinite(id) || id < 1) {
                // Area 0/-1 is the default area, which Mudlet refuses to delete.
                return `deleteArea: number ${idOrName} is not a valid areaID greater than zero`;
            }
            if (!this.areaNames.has(id)) return `deleteArea: number ${id} is not a valid areaID`;
        }
        // A name with no area behind it is a real state, not a miss: setAreaName
        // on an unused id registers the name, and the area itself only comes
        // into being when a room is moved into it. Deleting one is deleting the
        // name — there is nothing else to take away, and refusing would leave
        // the name unremovable.
        const area = this.areas.get(id);
        // TRoomDB::removeArea: the children move up to this area's own parent
        // before it goes; reporting them waits until it is gone
        // (takeAreaReparent).
        const parentId = this.getAreaParent(id);
        const movedChildren: number[] = [];
        for (const [childId, child] of this.areas) {
            if (child.zoneAreaRef === id) {
                child.zoneAreaRef = parentId ?? 0;
                movedChildren.push(childId);
            }
        }
        movedChildren.sort((a, b) => a - b);
        const removed = new Set<number>();
        for (const roomId of area?.rooms ?? []) {
            const r = this.rooms.get(roomId);
            if (r?.hash) this.hashToRoom.delete(r.hash);
            this.rooms.delete(roomId);
            removed.add(roomId);
        }
        // One sweep for the whole area rather than one per room: the rooms
        // still standing are walked once, and an exit between two rooms that
        // are both going is never looked at.
        if (removed.size > 0) this.severExitsTo(removed);
        this.forgetPlayerRoomIn(removed);
        this.areas.delete(id);
        this.areaNames.delete(id);
        // The area's labels go with it (TMap::deleteArea deletes the TArea that
        // holds them). Left behind, they came back on the next area given this
        // id, and a save carried them into the file.
        this.labels.delete(id);
        // TRoomDB::removeArea drops its place in the world layout too, which
        // an area given this id later would otherwise inherit.
        this.areaGraph.forgetArea(id);
        if (parentId != null) this.updateIsZone(parentId);
        this.lastAreaReparent = { areaId: id, parentId, children: movedChildren, generation: this.mapGeneration };
        this.notify();
        return null;
    }

    /** The children the last deleteArea moved up, handed over once. */
    takeAreaReparent(): { areaId: number; parentId: number | null; children: number[]; generation: number } | null {
        const r = this.lastAreaReparent;
        this.lastAreaReparent = null;
        return r;
    }

    // ── Nested areas ────────────────────────────────────────────────────────
    // Mudlet keeps the nesting in two fields every map file has carried unused
    // (TArea::isZone and zoneAreaRef), so older readers keep it intact and see
    // a flat list: zoneAreaRef is the parent (0 at the top level), isZone marks
    // an area with others nested in it. Only setAreaParent changes them.

    /** TRoomDB::getAreaParent: null at the top level, or for a parent that is gone. */
    getAreaParent(areaId: number): number | null {
        const ref = this.areas.get(areaId)?.zoneAreaRef ?? 0;
        return ref >= 1 && this.areaNames.has(ref) ? ref : null;
    }

    /** Whether an area of this id exists, a name-only one included. */
    hasAreaName(areaId: number): boolean { return this.areaNames.has(areaId); }

    /**
     * TRoomDB::setAreaParent. Answers what happened, as the Lua binding needs
     * the refusals told apart; a change is announced by the caller.
     */
    setAreaParent(areaId: number, parentId: number | null):
        | { result: 'changed'; oldParent: number | null }
        | { result: 'unchanged' | 'noSuchArea' | 'noSuchParent' | 'ownParent' | 'defaultAreaAsParent' | 'defaultAreaNested' | 'parentInside' } {
        if (!this.areaNames.has(areaId)) return { result: 'noSuchArea' };
        if (parentId != null) {
            if (areaId < 1) return { result: 'defaultAreaNested' };
            if (!this.areaNames.has(parentId)) return { result: 'noSuchParent' };
            if (parentId < 1) return { result: 'defaultAreaAsParent' };
            if (parentId === areaId) return { result: 'ownParent' };
            const seen = new Set<number>();
            for (let a: number | null = parentId; a != null && !seen.has(a); a = this.getAreaParent(a)) {
                if (a === areaId) return { result: 'parentInside' };
                seen.add(a);
            }
        }
        const oldParent = this.getAreaParent(areaId);
        if (oldParent === parentId) return { result: 'unchanged' };
        // A name-only area has nowhere to keep its parent until it gets a record.
        for (const id of [areaId, parentId]) {
            if (id != null && !this.areas.has(id)) this.areas.set(id, makeArea());
        }
        this.areas.get(areaId)!.zoneAreaRef = parentId ?? 0;
        for (const id of [oldParent, parentId]) if (id != null) this.updateIsZone(id);
        this.notify();
        return { result: 'changed', oldParent };
    }

    /**
     * TRoomDB::getAreaChildren: the areas directly in `areaId` (null for the
     * top level), by id; recursive lists the whole subtree depth first, each
     * child followed by its own subtree.
     */
    getAreaChildren(areaId: number | null, recursive = false): number[] {
        const ids = [...this.areaNames.keys()].sort((a, b) => a - b);
        const children = ids.filter(id => this.getAreaParent(id) === areaId);
        if (!recursive) return children;
        const childrenOf = new Map<number, number[]>();
        for (const id of ids) {
            const p = this.getAreaParent(id);
            if (p != null) {
                const list = childrenOf.get(p);
                if (list) list.push(id); else childrenOf.set(p, [id]);
            }
        }
        const subtree: number[] = [];
        const listed = new Set<number>(areaId != null ? [areaId] : []);
        for (const child of children) {
            const pending = [child];
            while (pending.length > 0) {
                const id = pending.pop()!;
                if (listed.has(id)) continue;
                listed.add(id);
                subtree.push(id);
                const kids = childrenOf.get(id) ?? [];
                for (let i = kids.length - 1; i >= 0; i--) pending.push(kids[i]);
            }
        }
        return subtree;
    }

    private updateIsZone(areaId: number): void {
        const area = this.areas.get(areaId);
        if (!area) return;
        let zone = false;
        for (const other of this.areas.values()) if (other.zoneAreaRef === areaId) { zone = true; break; }
        area.isZone = zone;
    }

    /** TRoomDB::dropParentsThatAreNoZone + repairAreaParents + updateAllIsZone. */
    private repairAreaParents(): void {
        for (const area of this.areas.values()) {
            if (area.zoneAreaRef > 0 && !this.areas.get(area.zoneAreaRef)?.isZone) area.zoneAreaRef = 0;
        }
        for (const [id, area] of this.areas) {
            if (area.zoneAreaRef > 0 && (id < 1 || !this.areaNames.has(area.zoneAreaRef))) area.zoneAreaRef = 0;
        }
        const byId = [...this.areas.keys()].sort((a, b) => a - b);
        for (const id of byId) {
            const seen = new Set<number>([id]);
            for (let a = this.getAreaParent(id); a != null; a = this.getAreaParent(a)) {
                if (a === id) { this.areas.get(id)!.zoneAreaRef = 0; break; }
                if (seen.has(a)) break;
                seen.add(a);
            }
        }
        for (const area of this.areas.values()) area.isZone = false;
        for (const area of this.areas.values()) {
            if (area.zoneAreaRef > 0) {
                const parent = this.areas.get(area.zoneAreaRef);
                if (parent) parent.isZone = true;
            }
        }
    }

    getAreaTable(): Record<string, number> {
        const out: Record<string, number> = {};
        for (const [id, name] of this.areaNames) out[name] = id;
        return out;
    }

    /**
     * Mudlet `getAreaTableSwap()` — the inverse of {@link getAreaTable}: every
     * area keyed by id → name (`{ [areaID] = name }`). The Lua wrapper re-keys
     * the wasmoon-stringified ids back to integers.
     */
    getAreaTableSwap(): Record<number, string> {
        const out: Record<number, string> = {};
        for (const [id, name] of this.areaNames) out[id] = name;
        return out;
    }

    /** True when an area with this id exists. */
    hasArea(id: number): boolean { return this.areas.has(id); }

    // Mudlet keeps the 2D zoom on the area itself (TArea::mLast2DMapZoom,
    // reached through TRoomDB::get2DMapZoom) rather than on the widget, so
    // getMapZoom/setMapZoom answer even with no mapper mounted and each area
    // remembers its own. Mudlet Web already stores it per area — see
    // {@link getAreaZoom} / {@link setAreaZoom} further down, whose value
    // round-trips with the map file.
    /** Mudlet's T2DMap::csmDefaultXYZoom / csmMinXYZoom. */
    static readonly DEFAULT_MAP_ZOOM = 20;
    static readonly MIN_MAP_ZOOM = 3;

    // ── Area user data ────────────────────────────────────────────────────────
    // Mudlet getAreaUserData/setAreaUserData/getAllAreaUserData/clearAreaUserData
    // operate on the per-area userData dict (MudletArea.userData), which loaded
    // binary maps populate and which serializes back out via toMudletMap().

    /**
     * Mudlet `getAreaUserData(areaID, key)` — the stored value, or `undefined`
     * when the key is absent. Area existence is checked by the binding via
     * {@link hasArea} so it can distinguish the two miss cases.
     */
    getAreaUserData(id: number, key: string): string | undefined {
        const area = this.areas.get(id);
        if (!area) return undefined;
        return Object.prototype.hasOwnProperty.call(area.userData, key)
            ? area.userData[key]
            : undefined;
    }

    /**
     * Mudlet `setAreaUserData(areaID, key, value)` — store a string value on
     * the area. Returns `false` when the area doesn't exist.
     */
    setAreaUserData(id: number, key: string, value: string): boolean {
        const area = this.areas.get(id);
        if (!area) return false;
        area.userData[key] = value;
        this.notify();
        return true;
    }

    /**
     * Mudlet `getAllAreaUserData(areaID)` — every key/value pair on the area.
     * Returns `undefined` when the area doesn't exist.
     */
    getAllAreaUserData(id: number): Record<string, string> | undefined {
        const area = this.areas.get(id);
        if (!area) return undefined;
        return { ...area.userData };
    }

    /**
     * Mudlet `clearAreaUserData(areaID)` — wipe every entry. Returns `true`
     * when something was cleared, `false` when already empty, `undefined` when
     * the area doesn't exist.
     */
    clearAreaUserData(id: number): boolean | undefined {
        const area = this.areas.get(id);
        if (!area) return undefined;
        if (Object.keys(area.userData).length === 0) return false;
        area.userData = {};
        this.notify();
        return true;
    }

    /**
     * Mudlet `clearAreaUserDataItem(areaID, key)` — drop a single key. Returns
     * `true` when it existed, `false` when it didn't, `undefined` when the area
     * doesn't exist.
     */
    clearAreaUserDataItem(id: number, key: string): boolean | undefined {
        const area = this.areas.get(id);
        if (!area) return undefined;
        if (!Object.prototype.hasOwnProperty.call(area.userData, key)) return false;
        delete area.userData[key];
        this.notify();
        return true;
    }

    /**
     * Mudlet `searchAreaUserData([key[, value]])` — the area-level analogue of
     * {@link searchRoomUserData}: no args → all keys; key only → all distinct
     * values for that key; key + value → sorted area ids where key equals value.
     */
    searchAreaUserData(key?: string, value?: string): string[] | number[] {
        if (key == null) {
            const keys = new Set<string>();
            for (const a of this.areas.values()) for (const k of Object.keys(a.userData)) keys.add(k);
            return [...keys].sort();
        }
        if (value == null) {
            const values = new Set<string>();
            for (const a of this.areas.values()) {
                if (Object.prototype.hasOwnProperty.call(a.userData, key)) values.add(a.userData[key]);
            }
            return [...values].sort();
        }
        const ids: number[] = [];
        for (const [id, a] of this.areas) {
            if (a.userData[key] === value) ids.push(id);
        }
        return ids.sort((x, y) => x - y);
    }

    // ── Area view (zoom) ───────────────────────────────────────────────────────

    /**
     * Per-area 2D-map zoom (TArea::mLast2DMapZoom), in Mudlet units — written
     * to the file under {@link AREA_ZOOM_KEY} and lifted back out of the area's
     * user data on load, so scripts never see the key. Returns `undefined` when the area
     * is missing or has no usable saved zoom, in which case the caller opens at
     * {@link DEFAULT_MAP_ZOOM}. Mirrors Mudlet's treatment of zoom as map data
     * rather than client config.
     *
     * A value below {@link MIN_MAP_ZOOM} is treated as absent, exactly as
     * TMap::restore does with the same key — it can only come from a corrupt or
     * foreign write, and honouring it would open the area zoomed in past the
     * limit the wheel itself enforces.
     */
    getAreaZoom(id: number): number | undefined {
        const area = this.areas.get(id);
        return area ? this.areaZooms.get(area) : undefined;
    }

    /**
     * Set the per-area zoom; it round-trips with the map file (see
     * {@link getAreaZoom}). Deliberately does NOT call {@link notify} — zoom is a view-only
     * datum that no renderer reads from the store snapshot, and the camera-move
     * handler calls this on every wheel tick; notifying would rebuild the whole
     * scene on each one. The value persists to IndexedDB the next time the map is
     * serialised (saveMap → toMudletMapForSave). Returns false when the area is
     * missing or the zoom is below {@link MIN_MAP_ZOOM} — TArea::set2DMapZoom
     * silently ignores those too, and the floor is what stops a bad reading (a
     * fit computed against a not-yet-laid-out 0×0 panel, say) from being written
     * out and then restored on every subsequent open.
     */
    setAreaZoom(id: number, zoom: number): boolean {
        const area = this.areas.get(id);
        if (!area || !Number.isFinite(zoom) || zoom < MapStore.MIN_MAP_ZOOM) return false;
        this.areaZooms.set(area, zoom);
        return true;
    }

    // ── Grid mode ───────────────────────────────────────────────────────────--

    /**
     * Mudlet `getGridMode(areaID)` — whether the area is drawn on a fixed grid
     * (rooms snapped to integer coordinates, no custom exit lines). Returns
     * `undefined` when the area doesn't exist.
     */
    getGridMode(id: number): boolean | undefined {
        const area = this.areas.get(id);
        if (!area) return undefined;
        return area.gridMode;
    }

    /**
     * Mudlet `setGridMode(areaID, true/false)` — toggle the area's grid layout.
     * Returns `false` when the area doesn't exist.
     */
    setGridMode(id: number, gridMode: boolean): boolean {
        const area = this.areas.get(id);
        if (!area) return false;
        area.gridMode = gridMode;
        this.notify();
        return true;
    }

    /**
     * Mudlet `getRoomAreaName(areaID|areaName)` — bidirectional. Given an ID
     * returns the name; given a name returns the ID. Returns undefined when
     * the input cannot be resolved.
     */
    getRoomAreaName(idOrName: number | string): string | number | undefined {
        if (typeof idOrName === 'number') {
            return this.areaNames.get(idOrName);
        }
        if (typeof idOrName === 'string') {
            for (const [aid, name] of this.areaNames) if (name === idOrName) return aid;
            return undefined;
        }
        return undefined;
    }

    /**
     * Mudlet `setAreaName(areaID|areaName, newName) → true | false, errMsg`.
     * Rejects empty new names and names that conflict with another area.
     */
    setAreaName(idOrName: number | string, newName: string): boolean | { ok: false; err: string } {
        // Which area is asked for first, and each way of getting that wrong has
        // its own answer: an empty NAME in the id's place, an id below one, and
        // the default area — which is named, and whose name is reserved.
        if (typeof idOrName === 'string' && idOrName.trim().length === 0) {
            return { ok: false, err: 'setAreaName: area name cannot be empty' };
        }
        if (typeof idOrName === 'number' && idOrName < 1) {
            return { ok: false, err: `setAreaName: number ${idOrName} is not a valid areaID greater than zero` };
        }
        if (typeof idOrName === 'string') {
            // Keyed off area -1's own name rather than a literal, since the
            // default area can be renamed in the profile.
            const defaultName = this.areaNames.get(-1);
            if (defaultName && idOrName === defaultName) {
                return {
                    ok: false,
                    err: `setAreaName: area name '${defaultName}' is reserved and protected - it cannot be changed`,
                };
            }
        }
        // Mudlet trims before validating and stores the trimmed form, as
        // addAreaName does.
        newName = typeof newName === 'string' ? newName.trim() : '';
        if (newName.length === 0) {
            return {
                ok: false,
                err: 'setAreaName: area names may not be empty strings (and spaces are trimmed from the ends)',
            };
        }
        let id = this.resolveAreaId(idOrName);
        if (id == null || !this.areaNames.has(id)) {
            // A NUMERIC id nothing has claimed yet registers the name without
            // instantiating the area — Mudlet's areas come into being when a
            // room is moved into one, and from Lua this is the only way to reach
            // a name with nothing behind it. A name that resolves to nothing is
            // still a miss: renaming an area that does not exist is a mistake,
            // where naming an id is a declaration.
            const numeric = typeof idOrName === 'number' ? idOrName : Number(idOrName);
            if (typeof idOrName !== 'number' || !Number.isFinite(numeric) || numeric < 1) {
                return { ok: false, err: 'setAreaName: area not found' };
            }
            id = numeric;
        }
        for (const [aid, n] of this.areaNames) {
            if (aid !== id && n === newName) {
                return { ok: false, err: `setAreaName: an area called "${newName}" already exists` };
            }
        }
        this.areaNames.set(id, newName);
        this.notify();
        return true;
    }

    /** Mudlet `getAreaRooms(areaID)` — the area's room ids, or undefined for an
     *  unknown area (Mudlet pushes nil, with no message). */
    getAreaRooms(areaId: number): number[] | undefined {
        const area = this.areas.get(areaId);
        return area ? [...area.rooms] : undefined;
    }

    /**
     * Mudlet `getCollisionLocationsInArea(areaID)` — the (x, y, z) coordinates
     * in an area occupied by more than one room, which render on top of each
     * other on the 2D map. Mirrors TArea::getCollisionNodes (TArea.cpp).
     * Returns null for an unknown area so the Lua wrapper can produce Mudlet's
     * (nil, errMsg) pair; an area with no overlaps yields an empty list.
     */
    getCollisionLocationsInArea(areaId: number): Array<[number, number, number]> | null {
        const area = this.areas.get(areaId);
        if (!area) return null;
        const seen = new Set<string>();
        const collisions: Array<[number, number, number]> = [];
        for (const roomId of area.rooms ?? []) {
            const room = this.rooms.get(roomId);
            if (!room) continue;
            const key = `${room.x},${room.y},${room.z}`;
            if (seen.has(key)) {
                // Only report each shared coordinate once, however many rooms
                // pile up on it.
                if (!collisions.some(([x, y, z]) => x === room.x && y === room.y && z === room.z)) {
                    collisions.push([room.x, room.y, room.z]);
                }
            } else {
                seen.add(key);
            }
        }
        // Ordered by z, then y, then x, as desktop lists them — not in the
        // order the rooms joined the area.
        return collisions.sort((a, b) => a[2] - b[2] || a[1] - b[1] || a[0] - b[0]);
    }

    /**
     * Room to center the 2D view on when an area is opened with no player room
     * in it, mirroring Mudlet's T2DMap::switchArea (T2DMap.cpp). Mudlet does NOT
     * center on the bounding-box midpoint (which can land on empty space for
     * sparse / L-shaped areas) — it:
     *   1. picks a z-level: `preferredZ` if the area has rooms there, otherwise
     *      the level carrying the most rooms (lowest z wins ties),
     *   2. takes the geometric centroid (mean x/y) of that level's rooms,
     *   3. returns the room nearest that centroid.
     * So the view always lands on an actual room. null when the area has no
     * rooms (Mudlet falls back to 0,0,0 in that case).
     */
    getAreaCenterRoomId(areaId: number, preferredZ?: number): number | null {
        const area = this.areas.get(areaId);
        if (!area || area.rooms.length === 0) return null;

        // Bucket the area's rooms by z-level.
        const byLevel = new Map<number, number[]>();
        for (const rid of area.rooms) {
            const r = this.rooms.get(rid);
            if (!r) continue;
            const bucket = byLevel.get(r.z);
            if (bucket) bucket.push(rid); else byLevel.set(r.z, [rid]);
        }
        if (byLevel.size === 0) return null;

        // Choose the level: the requested one if it has rooms, else the most
        // populated (lowest z on a tie — Mudlet's "lowest level with the highest
        // number of rooms").
        let level: number;
        if (preferredZ != null && byLevel.has(preferredZ)) {
            level = preferredZ;
        } else {
            level = [...byLevel.keys()][0];
            for (const [z, ids] of byLevel) {
                const best = byLevel.get(level)!.length;
                if (ids.length > best || (ids.length === best && z < level)) level = z;
            }
        }

        const ids = byLevel.get(level)!;
        // Centroid of the level's rooms.
        let meanX = 0, meanY = 0, n = 0;
        for (const rid of ids) {
            const r = this.rooms.get(rid)!;
            n++;
            meanX += (r.x - meanX) / n;
            meanY += (r.y - meanY) / n;
        }
        // Nearest room to the centroid.
        let bestId: number | null = null;
        let bestDist = Infinity;
        for (const rid of ids) {
            const r = this.rooms.get(rid)!;
            const dx = r.x - meanX, dy = r.y - meanY;
            const d = dx * dx + dy * dy;
            if (d < bestDist) { bestDist = d; bestId = rid; }
        }
        return bestId;
    }

    /**
     * Mudlet `getAreaExits(areaID[, fullData])` — exits crossing out of the area.
     * Without full data, a sorted list of the area's rooms that have any exit to
     * another area. With full data, `{ [fromRoomID] = { [exitName] = toRoomID } }`,
     * where `exitName` is the long direction name for stock exits or the verbatim
     * command for special exits. Returns `undefined` when the area is unknown.
     */
    getAreaExits(areaId: number, fullData = false): number[] | Record<number, Record<string, number>> | undefined {
        const area = this.areas.get(areaId);
        if (!area) return undefined;
        const full: Record<number, Record<string, number>> = {};
        const fromIds = new Set<number>();
        for (const rid of area.rooms) {
            const r = this.rooms.get(rid);
            if (!r) continue;
            const exits: Record<string, number> = {};
            for (const [dirNum, field] of Object.entries(DIR_FIELD)) {
                const dest = (r as unknown as Record<string, number>)[field];
                if (dest >= 0 && this.rooms.get(dest) && this.rooms.get(dest)!.area !== areaId) {
                    exits[DIR_FIELD[Number(dirNum)]] = dest;
                }
            }
            for (const [cmd, dest] of Object.entries(r.mSpecialExits)) {
                const destRoom = this.rooms.get(dest);
                if (destRoom && destRoom.area !== areaId) exits[cmd] = dest;
            }
            if (Object.keys(exits).length > 0) { fromIds.add(rid); full[rid] = exits; }
        }
        if (fullData) return full;
        return [...fromIds].sort((a, b) => a - b);
    }

    getRooms(): Record<number, string> {
        const out: Record<number, string> = {};
        for (const [id, r] of this.rooms) out[id] = r.name;
        return out;
    }

    /**
     * Every room's id and name in the order the room map is walked — the order
     * {@link getHiddenRooms} lists them in too. `getRooms()` builds its Lua
     * table in this order rather than from an object, whose integer keys come
     * back sorted: what `#` makes of a table with holes depends on the order
     * its keys went in.
     */
    getRoomNamesInOrder(): Array<[number, string]> {
        const out: Array<[number, string]> = [];
        for (const [id, r] of this.rooms) out.push([id, r.name]);
        return out;
    }

    /**
     * Mudlet `getMapLabels(areaID)` — returns `{ [labelID] = labelText }` for
     * every label in the area, or an empty object if the area has none / is
     * unknown. Each `MudletLabel.id` is the QMap key Mudlet uses internally,
     * which is also what `deleteMapLabel` expects.
     */
    getMapLabels(areaId: number): Record<number, string> {
        const out: Record<number, string> = {};
        for (const l of this.labels.get(areaId) ?? []) out[l.id] = l.text;
        return out;
    }

    /**
     * Mudlet `getMapLabel(areaID, labelID|labelText)`:
     *  - by ID (number): single flat properties record, or "noid" sentinel if the
     *    area has labels but not that ID
     *  - by text (string): `{[labelID]: properties}` for every label whose text
     *    matches exactly (possibly empty)
     *  - if the area has no labels at all: empty `multi: {}` regardless of key form
     *    (matches Mudlet's early-return)
     *  - if the area is missing: "noarea" sentinel
     *
     * Bridge.lua dispatches the sentinels into Mudlet's `(false, errMsg)` shape.
     */
    getMapLabel(areaId: number, key: number | string): MapLabelLookup {
        if (!this.areas.has(areaId)) return { ok: false, err: 'noarea' };
        const labels = this.labels.get(areaId) ?? [];
        if (labels.length === 0) return { ok: true, multi: {} };
        if (typeof key === 'number') {
            const hit = labels.find(l => l.id === key);
            if (!hit) return { ok: false, err: 'noid' };
            return { ok: true, single: labelToInfo(hit) };
        }
        const multi: Record<number, MapLabelInfo> = {};
        for (const l of labels) {
            if (l.text === key) multi[l.id] = labelToInfo(l);
        }
        return { ok: true, multi };
    }

    /** Lowest free label id within an area — Mudlet keys labels by an integer
     *  that is unique per area, and TArea::createLabelId counts up from 0 to the
     *  first one not taken, so a deleted label's id is handed out again. */
    private nextLabelId(areaId: number): number {
        const labels = this.labels.get(areaId);
        if (!labels || labels.length === 0) return 0;
        const used = new Set(labels.map(l => l.id));
        let id = 0;
        while (used.has(id)) id++;
        return id;
    }

    /**
     * Mudlet `createMapLabel(areaID, text, posx, posy, posz, fgRed, fgGreen,
     * fgBlue, bgRed, bgGreen, bgBlue [, zoom [, fontSize [, showOnTop [,
     * noScaling [, fontName [, foregroundTransparency [, backgroundTransparency
     * [, temporary [, outlineRed, outlineGreen, outlineBlue]]]]]]]]])`. Adds a
     * text label to the area and returns its new id, or -1 if the area does not
     * exist or the text is empty (both are Mudlet's own refusals).
     *
     * `fontName`, `temporary` and the outline colour are extra fields on the
     * stored label (see `MapLabel`); of the three only `temporary` is visible
     * from Lua, because Mudlet's getMapLabel doesn't publish the other two
     * either. The label's image is rendered here, as desktop renders it, so a
     * saved map carries it (see renderLabelPixmap).
     */
    createMapLabel(
        areaId: number, text: string,
        x: number, y: number, z: number,
        fgR: number, fgG: number, fgB: number,
        bgR: number, bgG: number, bgB: number,
        opts: MapLabelOptions = {},
    ): number {
        if (!this.areas.has(areaId)) return -1;
        const str = text ?? '';
        // TMap::createMapLabel bails on an empty string before it allocates an
        // id, so an invisible label can never take one up.
        if (str === '') return -1;
        const id = this.nextLabelId(areaId);
        const fontSize = numOr(opts.fontSize, 50);
        const zoom = numOr(opts.zoom, 30);
        // Mudlet paints the outline in the *foreground* alpha, not its own.
        const fgAlpha = clampByte(numOr(opts.fgAlpha, 255));
        const bgAlpha = clampByte(numOr(opts.bgAlpha, 50));
        const outline = opts.outline ?? { r: fgR, g: fgG, b: fgB };
        // Desktop draws the label into a pixmap here and sizes the label from
        // what it drew; the pixmap is what a map file carries and what
        // desktop's mapper paints. Without a canvas the box is estimated.
        const pixmap = renderLabelPixmap({
            text: str, fontSize, fontName: opts.fontName || undefined,
            fg: { r: fgR, g: fgG, b: fgB, a: fgAlpha },
            bg: { r: bgR, g: bgG, b: bgB, a: bgAlpha },
            outline: { ...outline, a: fgAlpha },
        });
        const [width, height] = pixmap
            ? [pixmap.width / zoom, pixmap.height / zoom]
            : labelBoxSize(str, fontSize, zoom);
        const label: MapLabel = {
            id,
            pos: [x, y, z],
            size: [width, height],
            text: str,
            fgColor: { spec: 1, alpha: fgAlpha, r: fgR, g: fgG, b: fgB },
            bgColor: { spec: 1, alpha: bgAlpha, r: bgR, g: bgG, b: bgB },
            pixMap: pixmap?.base64 ?? '',
            noScaling: opts.noScaling ?? true,
            showOnTop: opts.showOnTop ?? true,
            fontName: opts.fontName || undefined,
            fontSize,
            temporary: opts.temporary ?? false,
            outlineColor: { spec: 1, alpha: fgAlpha, r: outline.r, g: outline.g, b: outline.b },
        };
        const arr = this.labels.get(areaId);
        if (arr) arr.push(label);
        else this.labels.set(areaId, [label]);
        this.notify();
        return id;
    }

    /**
     * Mudlet `createMapImageLabel(areaID, imagePathFileName, posx, posy, posz,
     * width, height, zoom, showOnTop [, temporary])`. Adds an image label and
     * returns its new id, or -1 if the area is missing. `pixmap` is the image
     * itself as a base64 PNG — desktop reads the file at creation and keeps only
     * the picture, so getMapLabel's `Pixmap`, the map file and saveJsonMap all
     * carry image data, never the path (the Lua binding reads the file). Like
     * TMap::createMapImageLabel, the colours are TMapLabel's untouched opaque
     * black and the label always scales with the map.
     */
    createMapImageLabel(
        areaId: number, pixmap: string,
        x: number, y: number, z: number,
        width: number, height: number,
        showOnTop = false, temporary = false,
    ): number {
        if (!this.areas.has(areaId)) return -1;
        const id = this.nextLabelId(areaId);
        const label: MapLabel = {
            id,
            pos: [x, y, z],
            size: [width, height],
            text: '',
            fgColor: { spec: 1, alpha: 255, r: 0, g: 0, b: 0 },
            bgColor: { spec: 1, alpha: 255, r: 0, g: 0, b: 0 },
            pixMap: pixmap ?? '',
            noScaling: false,
            showOnTop,
            temporary,
        };
        const arr = this.labels.get(areaId);
        if (arr) arr.push(label);
        else this.labels.set(areaId, [label]);
        this.notify();
        return id;
    }

    /**
     * Replace a label's pixmap, but only while it still holds `expected` — the
     * swap an image label's asynchronously drawn pixmap makes, which must not
     * land on a label deleted, recreated or reloaded in the meantime. Returns
     * whether it replaced anything.
     */
    replaceLabelPixmap(areaId: number, labelId: number, expected: string, pixmap: string): boolean {
        const label = this.labels.get(areaId)?.find(l => l.id === labelId);
        if (!label || label.pixMap !== expected) return false;
        label.pixMap = pixmap;
        this.notify();
        return true;
    }

    /** Mudlet `deleteMapLabel(areaID, labelID)`. Removes the label; returns
     *  false when the area or label id does not exist. */
    deleteMapLabel(areaId: number, labelId: number): boolean {
        const arr = this.labels.get(areaId);
        if (!arr) return false;
        const idx = arr.findIndex(l => l.id === labelId);
        if (idx < 0) return false;
        arr.splice(idx, 1);
        this.notify();
        return true;
    }

    /**
     * Mudlet `auditAreas()` — which is `TMap::audit`, the same audit every map
     * load runs (see {@link auditMap}): room and area ids below one renumbered,
     * areas the rooms or the area names call for created, every area's room
     * list rebuilt from the rooms' own `area`, and every room's exits checked.
     * Mudlet returns nothing; Mudlet Web also returns a summary of what the area
     * half found, taken before the repair, so a script can act on it.
     */
    auditAreas(): {
        checkedAreas: number; checkedRooms: number; fixedAreas: number;
        orphanRooms: number[]; danglingRefs: number[];
    } {
        const orphanRooms: number[] = [];
        for (const [id, room] of this.rooms) {
            if (!this.areas.has(room.area)) orphanRooms.push(id);
        }
        const danglingSet = new Set<number>();
        const before = new Map<number, string>();
        for (const [areaId, area] of this.areas) {
            for (const rid of area.rooms) {
                if (!this.rooms.has(rid)) danglingSet.add(rid);
            }
            before.set(areaId, [...area.rooms].sort((a, b) => a - b).join(','));
        }
        this.auditMap();
        let fixedAreas = 0;
        for (const [areaId, area] of this.areas) {
            if (before.get(areaId) !== [...area.rooms].sort((a, b) => a - b).join(',')) fixedAreas++;
        }
        this.notify();
        return {
            checkedAreas: this.areas.size,
            checkedRooms: this.rooms.size,
            fixedAreas,
            orphanRooms: orphanRooms.sort((a, b) => a - b),
            danglingRefs: [...danglingSet].sort((a, b) => a - b),
        };
    }

    // ── Map context-menu events (Mudlet addMapEvent) ──────────────────────────

    setMapEventDispatcher(fn: ((eventName: string, args: unknown[]) => void) | null): void {
        this.mapEventDispatcher = fn;
    }

    addMapEvent(
        uniqueName: string,
        eventName: string,
        parent: string | null = null,
        displayName: string | null = null,
        ...args: unknown[]
    ): boolean {
        if (!uniqueName || !eventName) return false;
        this.mapEvents.set(uniqueName, {
            uniqueName,
            eventName,
            parent: parent && parent.length > 0 ? parent : null,
            displayName: displayName && displayName.length > 0 ? displayName : uniqueName,
            args,
        });
        return true;
    }

    removeMapEvent(uniqueName: string): boolean {
        return this.mapEvents.delete(uniqueName);
    }

    getMapEvents(): MapEventEntry[] {
        return [...this.mapEvents.values()];
    }

    // ── Hidden built-in context-menu items (Mudlet hideMapMenuItem) ───────────

    /** The built-in context-menu items hideMapMenuItem() takes, by desktop's
     *  names (TMap::builtInMenuItemNames). They are API, so never rename one —
     *  most have no counterpart in this client's menu, but scripts still pass
     *  them, and desktop accepts every one. */
    static readonly BUILTIN_MENU_ITEMS: readonly string[] = [
        'downloadMap', 'loadMap', 'createMap', 'createRoom', 'moveRoom', 'configureRoom',
        'setExits', 'createExitLine', 'spreadRooms', 'shrinkRooms', 'deleteRoom',
        'moveToPosition', 'moveToArea', 'configureAreas', 'createLabel', 'exportAreaImage',
        'setPlayerLocation', 'switchMapMode',
    ];

    private hiddenMenuItems = new Set<string>();

    /** Hide (or show again) a built-in item. False for a name that is not one. */
    setMenuItemHidden(name: string, hidden: boolean): boolean {
        if (!MapStore.BUILTIN_MENU_ITEMS.includes(name)) return false;
        if (hidden) this.hiddenMenuItems.add(name);
        else this.hiddenMenuItems.delete(name);
        this.notify();
        return true;
    }

    menuItemShown(name: string): boolean {
        return !this.hiddenMenuItems.has(name);
    }

    /** The hidden items, sorted as desktop lists them. */
    getHiddenMenuItems(): string[] {
        return [...this.hiddenMenuItems].sort();
    }

    // ── Map context-menu submenus (Mudlet addMapMenu) ─────────────────────────

    /** Mudlet `addMapMenu(menuName [, parent [, displayName]])`. Registers a
     *  submenu in the map's right-click context menu that addMapEvent entries
     *  can nest under via their `parent`. Re-registering the same name replaces
     *  the prior entry. */
    addMapMenu(name: string, parent: string | null = null, displayName: string | null = null): boolean {
        if (!name) return false;
        this.mapMenus.set(name, {
            name,
            parent: parent && parent.length > 0 ? parent : null,
            displayName: displayName && displayName.length > 0 ? displayName : name,
        });
        return true;
    }

    /** True when anything went: the menu itself, or a submenu or event filed
     *  under it (desktop sweeps those even for a parent never added). */
    removeMapMenu(name: string): boolean {
        let removed = this.mapMenus.delete(name);
        // Mudlet removes a menu *and its children* — cascade to any submenus
        // nested under it (recursively, so grandchildren go too), and to the
        // events filed under each removed menu, which desktop drops with it
        // rather than leaving behind pointing at a parent that is gone.
        for (const [childName, menu] of [...this.mapMenus]) {
            if (menu.parent === name) { this.removeMapMenu(childName); removed = true; }
        }
        for (const [eventName, event] of [...this.mapEvents]) {
            if (event.parent === name) { this.mapEvents.delete(eventName); removed = true; }
        }
        return removed;
    }

    getMapMenus(): MapMenuEntry[] {
        return [...this.mapMenus.values()];
    }

    // ── Per-room border colour / thickness (Mudlet) ───────────────────────────
    // Custom per-room overrides of the map's default room border. Stored in side
    // maps keyed by room id (like roomHighlights); a missing entry means "use the
    // map default". Channel/range validation lives in the Lua bindings. (The
    // binary map renderer doesn't consume these yet — this is the data model the
    // get/set/clear API round-trips on.)
    private roomBorderColors = new Map<number, { r: number; g: number; b: number; a: number }>();
    private roomBorderThicknesses = new Map<number, number>();

    setRoomBorderColor(id: number, r: number, g: number, b: number, a: number): boolean {
        if (!this.rooms.has(id)) return false;
        this.roomBorderColors.set(id, { r, g, b, a });
        return true;
    }
    getRoomBorderColor(id: number): { r: number; g: number; b: number; a: number } | null {
        return this.roomBorderColors.get(id) ?? null;
    }
    clearRoomBorderColor(id: number): boolean {
        return this.roomBorderColors.delete(id);
    }

    setRoomBorderThickness(id: number, thickness: number): boolean {
        if (!this.rooms.has(id)) return false;
        this.roomBorderThicknesses.set(id, thickness);
        return true;
    }
    getRoomBorderThickness(id: number): number | null {
        return this.roomBorderThicknesses.get(id) ?? null;
    }
    clearRoomBorderThickness(id: number): boolean {
        return this.roomBorderThicknesses.delete(id);
    }

    /** Fire the registered event for a context-menu entry. Matches Mudlet's
     *  T2DMap::slot_userAction selection branch: raiseEvent(eventName,
     *  uniqueName, roomId). The right-clicked room stands in for Mudlet's
     *  multi-room selection; the entry's stored extra args are discarded
     *  (Mudlet does the same in this branch). */
    dispatchMapEvent(uniqueName: string, roomId: number): void {
        const entry = this.mapEvents.get(uniqueName);
        if (!entry) return;
        this.mapEventDispatcher?.(entry.eventName, [uniqueName, roomId]);
    }

    // ── Map info contributors (Mudlet registerMapInfo) ────────────────────────

    setMapInfoEvaluator(fn: MapStore['mapInfoEvaluator']): void {
        this.mapInfoEvaluator = fn;
    }

    /** Add or replace a contributor. Re-registering the same label keeps the
     *  current enabled state and returns the prior callbackId so the runtime
     *  can free the leaked Lua-registry slot. Registering over a built-in label
     *  ("Short"/"Full") overrides it with the script callback — Mudlet's
     *  registerMapInfo replaces same-named contributors the same way; the native
     *  evaluator is dropped so the script's version wins. */
    registerMapInfo(label: string, callbackId: number): { prevCallbackId: number | null } {
        const idx = this.mapInfoContributors.findIndex(c => c.label === label);
        let prev: number | null = null;
        if (idx >= 0) {
            prev = this.mapInfoContributors[idx].callbackId;
            this.builtinMapInfo.delete(label);
            this.mapInfoContributors[idx] = { label, callbackId, enabled: this.mapInfoContributors[idx].enabled };
        } else {
            // A label switched on before anything claimed it (showMapInfo, or an
            // enabled contributor that a Lua teardown swept away) starts enabled.
            // Set.delete reports whether it was pending, and consumes it.
            this.mapInfoContributors.push({ label, callbackId, enabled: this.pendingMapInfoEnabled.delete(label) });
        }
        this.notify();
        return { prevCallbackId: prev };
    }

    /** Remove a contributor entirely. Returns the freed callbackId (so the
     *  runtime can release the Lua-registry slot) or null when the label
     *  wasn't registered. Built-in contributors can't be removed (Mudlet's
     *  native "Short"/"Full" are likewise permanent — only enable/disable
     *  applies); the call is a no-op reporting removed:false. */
    killMapInfo(label: string): { callbackId: number | null; removed: boolean } {
        const idx = this.mapInfoContributors.findIndex(c => c.label === label);
        if (idx < 0) return { callbackId: null, removed: false };
        if (this.mapInfoContributors[idx].builtin) return { callbackId: null, removed: false };
        const cb = this.mapInfoContributors[idx].callbackId;
        this.mapInfoContributors.splice(idx, 1);
        // Mudlet's removeContributor drops the name from the enabled set too, so
        // killing a contributor forgets that it was on rather than re-enabling a
        // later registration under the same label.
        this.pendingMapInfoEnabled.delete(label);
        this.notify();
        return { callbackId: cb, removed: true };
    }

    enableMapInfo(label: string): boolean {
        const c = this.mapInfoContributors.find(c => c.label === label);
        if (!c) return false;
        if (c.enabled) return true;
        c.enabled = true;
        this.notify();
        return true;
    }

    disableMapInfo(label: string): boolean {
        const c = this.mapInfoContributors.find(c => c.label === label);
        if (!c) return false;
        if (!c.enabled) return true;
        c.enabled = false;
        this.notify();
        return true;
    }

    /** Mudlet `setConfig("showMapInfo", label)` — switch a map-info overlay on.
     *  Unlike `enableMapInfo`, an unknown label is *not* an error: Mudlet inserts
     *  the name straight into `mMapInfoContributors` without consulting the
     *  registry, so the overlay lights up if and when something registers under
     *  that label. Always succeeds, matching setConfig's unconditional success. */
    showMapInfo(label: string): void {
        if (this.enableMapInfo(label)) return;
        if (this.pendingMapInfoEnabled.has(label)) return;
        this.pendingMapInfoEnabled.add(label);
    }

    /** Mudlet `setConfig("hideMapInfo", label)` — switch a map-info overlay off.
     *  Clears a pending enable as well, so hiding a label that was turned on
     *  before its contributor existed actually cancels it. */
    hideMapInfo(label: string): void {
        this.pendingMapInfoEnabled.delete(label);
        this.disableMapInfo(label);
    }

    /** Snapshot for tests / debug. The panel goes through evaluateMapInfos. */
    getMapInfoContributors(): MapInfoContributor[] {
        return this.mapInfoContributors.map(c => ({ ...c }));
    }

    /** Run every enabled contributor and collect their (text, style, color)
     *  results. Built-in contributors are evaluated natively from MapStore data;
     *  script ones go through the LuaRuntime evaluator (skipped when it's
     *  unhooked). Empty when no enabled contributor returned a non-empty text. */
    evaluateMapInfos(
        roomId: number | null,
        selectionSize: number,
        areaId: number,
        displayedAreaId: number,
    ): MapInfoResult[] {
        if (this.mapInfoContributors.length === 0) return [];
        const evaluator = this.mapInfoEvaluator;
        const out: MapInfoResult[] = [];
        // dlgMapper::paintMapInfo: a contributor is a script, which may
        // register or kill contributors (itself included), so walk a copy of
        // the labels and look each one up again as it comes, skipping any that
        // went away or were switched off. And it runs inside the map's script
        // callback scope, which refuses deleting rooms and areas.
        const labels = this.mapInfoContributors.map(c => c.label);
        this.scriptCallbackDepth++;
        try {
            for (const label of labels) {
                const c = this.mapInfoContributors.find(x => x.label === label);
                if (!c || !c.enabled) continue;
                let r: Omit<MapInfoResult, 'label'> | null = null;
                if (c.builtin) {
                    const native = this.builtinMapInfo.get(c.label);
                    if (native) r = native(roomId, selectionSize, areaId, displayedAreaId);
                } else if (c.callbackId != null && evaluator) {
                    r = evaluator(c.callbackId, roomId, selectionSize, areaId, displayedAreaId);
                }
                if (r && r.text) out.push({ label: c.label, ...r });
            }
        } finally {
            this.scriptCallbackDepth--;
        }
        return out;
    }

    /** Drop every script-registered contributor. Called on LuaRuntime teardown
     *  — the callback IDs index into the dying runtime's __mudlet_cb registry.
     *  Built-in contributors are native (no Lua dependency) so they survive,
     *  keeping the default "Short"/"Full" overlays available across reconnects
     *  and script reloads. */
    clearMapInfoContributors(): void {
        const before = this.mapInfoContributors.length;
        // Mudlet's enabled set is host-level and untouched by script teardown, so
        // a contributor that was on comes back on when the reloaded script
        // re-registers it. Parking the label in the pending set reproduces that.
        for (const c of this.mapInfoContributors) {
            if (!c.builtin && c.enabled) this.pendingMapInfoEnabled.add(c.label);
        }
        this.mapInfoContributors = this.mapInfoContributors.filter(c => c.builtin);
        if (this.mapInfoContributors.length !== before) this.notify();
    }

    // ── Built-in map info contributors (Mudlet's native "Short" / "Full") ─────

    /** Seed the two built-in contributors. Mudlet registers "Short" then "Full"
     *  and enables "Full" by default (XMLimport seeds {"Full"} for a profile
     *  with no saved set); we mirror both the order and the default. */
    private seedBuiltinMapInfo(): void {
        this.builtinMapInfo.set('Short', (roomId, _selectionSize, areaId) =>
            this.shortMapInfo(roomId, areaId));
        this.builtinMapInfo.set('Full', (roomId, selectionSize, areaId, displayedAreaId) =>
            this.fullMapInfo(roomId, selectionSize, areaId, displayedAreaId));
        this.mapInfoContributors.push({ label: 'Short', callbackId: null, enabled: false, builtin: true });
        this.mapInfoContributors.push({ label: 'Full', callbackId: null, enabled: true, builtin: true });
    }

    /** Mudlet's "Short" contributor: `<room name> / <id> (<area name>)`,
     *  collapsing to just `<id> (<area name>)` when the room is unnamed or its
     *  name is exactly its id. Plain (no bold/italic), default colour. */
    private shortMapInfo(roomId: number | null, areaId: number): Omit<MapInfoResult, 'label'> | null {
        if (roomId == null) return null;
        const room = this.rooms.get(roomId);
        if (!room) return null;
        const areaName = this.areaNames.get(areaId) ?? '';
        const idStr = String(roomId);
        const name = room.name ?? '';
        const roomFragment = name && name !== idStr ? `${name} / ${idStr}` : idStr;
        return { text: `${roomFragment} (${areaName})`, isBold: false, isItalic: false };
    }

    /** Mudlet's "Full" contributor: area name/id + extent, optional room name,
     *  and the room id + position line whose suffix and styling depend on the
     *  selection (none → "Current player location"; 1 → "Selected room";
     *  many → "Center of N selected rooms"). Non-breaking spaces (U+00A0) and
     *  hyphens (U+2011) match Mudlet so the lines wrap the same way. Selections
     *  tint the block orange and bold it; with nothing selected the text is
     *  italic when the room's area isn't the one currently displayed, else bold.
     *  Mudlet keys the orange shade off the configured info-text lightness — we
     *  don't surface that, so we use its dark-background variant. */
    private fullMapInfo(
        roomId: number | null,
        selectionSize: number,
        areaId: number,
        displayedAreaId: number,
    ): Omit<MapInfoResult, 'label'> | null {
        if (roomId == null) return null;
        const room = this.rooms.get(roomId);
        if (!room) return null;
        const NBSP = ' '; // non-breaking space (matches Mudlet line-wrap control)
        const NBHY = '‑'; // non-breaking hyphen
        const area = this.areas.get(areaId);
        const areaName = this.areaNames.get(areaId) ?? '';
        const lines: string[] = [];
        if (area) {
            lines.push(
                `Area:${NBSP}${areaName} ID:${NBSP}${areaId} ` +
                `x:${NBSP}${area.min_x}${NBSP}<${NBHY}>${NBSP}${area.max_x} ` +
                `y:${NBSP}${area.min_y}${NBSP}<${NBHY}>${NBSP}${area.max_y} ` +
                `z:${NBSP}${area.min_z}${NBSP}<${NBHY}>${NBSP}${area.max_z}`,
            );
        }
        if (room.name) lines.push(`Room Name: ${room.name}`);

        let isBold = false;
        let isItalic = false;
        let color: { r: number; g: number; b: number } | undefined;
        let desc: string;
        if (selectionSize <= 0) {
            desc = 'Current player location';
            if (areaId !== displayedAreaId) isItalic = true;
            else isBold = true;
        } else {
            desc = selectionSize === 1 ? 'Selected room' : `Center of ${selectionSize} selected rooms`;
            isBold = true;
            color = { r: 255, g: 223, b: 191 }; // Mudlet's "slightly orange white"
        }
        lines.push(
            `Room${NBSP}ID:${NBSP}${roomId} Position${NBSP}on${NBSP}Map: ` +
            `(${room.x},${room.y},${room.z}) ${NBHY}${NBSP}${desc}`,
        );
        return { text: lines.join('\n'), isBold, isItalic, color };
    }

    // ── Custom env colors (Mudlet setCustomEnvColor) ──────────────────────────

    /** Mudlet setCustomEnvColor(envID, r, g, b, a). envID identifies the user
     *  environment used by setRoomEnv; the renderer reads mCustomEnvColors and
     *  paints rooms with that env using these RGB values. spec=1 (RGB) is the
     *  Qt QColor::Rgb spec, matching what the binary reader emits. */
    setCustomEnvColor(envId: number, r: number, g: number, b: number, a = 255): void {
        this.customEnvColors.set(envId, { spec: 1, alpha: a, r, g, b });
        // 257-272 are not map data. They are the profile's own sixteen mapper
        // colours, which the map merely carries a copy of — Mudlet mirrors a
        // write into Host::mRed_2 and friends, and mapClear() refills the slots
        // from there rather than from Qt's defaults. So the write is kept
        // somewhere the map wipe cannot reach.
        if (envId >= 257 && envId <= 272) {
            this.profileEnvColors.set(envId, { spec: 1, alpha: a, r, g, b });
        }
        this.notify();
    }

    /**
     * The sixteen mapper colours as the profile holds them, outliving any map
     * loaded into this store.
     *
     * They outlive the SESSION in Mudlet, being profile data; here they do not
     * yet — nothing writes them to the profile bag, so reopening a profile
     * brings back the Qt defaults. Closing that needs a settings field of its
     * own, which is a change to the stored schema rather than to the map.
     */
    private readonly profileEnvColors = new Map<number, MudletColor>();

    /**
     * Seed env IDs 257-272 with the profile's 16 mapper colours, mirroring
     * TMap::restore16ColorSet. Mudlet keeps that block permanently present in
     * mCustomEnvColors — `setCustomEnvColor(257, …)` is documented as *also*
     * changing the profile's dark-red, and `getCustomEnvColorTable()[257]`
     * reads back even on a brand-new map — so it is re-applied whenever the
     * map is wiped rather than treated as user data.
     */
    private restore16ColorSet(): void {
        MAPPER_16_COLORS.forEach(([r, g, b], i) => {
            const envId = 257 + i;
            // Whatever the profile was last told to hold for this slot wins:
            // that is the point of the block, and of TMap::restore16ColorSet
            // reading Host::mRed_2 rather than a constant.
            this.customEnvColors.set(envId, this.profileEnvColors.get(envId)
                ?? { spec: 1, alpha: 255, r, g, b });
        });
    }

    getCustomEnvColor(envId: number): { r: number; g: number; b: number; a: number } | undefined {
        const c = this.customEnvColors.get(envId);
        return c ? { r: c.r, g: c.g, b: c.b, a: c.alpha } : undefined;
    }

    getCustomEnvColorTable(): Record<number, { r: number; g: number; b: number; a: number }> {
        const out: Record<number, { r: number; g: number; b: number; a: number }> = {};
        for (const [id, c] of this.customEnvColors) {
            out[id] = { r: c.r, g: c.g, b: c.b, a: c.alpha };
        }
        return out;
    }

    /** Mudlet removeCustomEnvColor(envID). Drops the override so the renderer
     *  falls back to the built-in env palette. Returns true if an entry was
     *  removed. */
    removeCustomEnvColor(envId: number): boolean {
        if (!this.customEnvColors.has(envId)) return false;
        this.customEnvColors.delete(envId);
        this.notify();
        return true;
    }

    /**
     * RoomAppearance's colorEnvironment(): the environment whose colour a room
     * of `environmentId` is drawn in — mEnvColors remaps the id first, and an
     * id the map does not define (or one remapped onto nothing) is undefined.
     */
    private colorEnvironment(environmentId: number): number | undefined {
        let env = environmentId;
        if (this.envColors.has(env)) env = this.envColors.get(env)!;
        else if (!this.customEnvColors.has(env)) return undefined;
        if ((env >= 1 && env < 256) || this.customEnvColors.has(env)) return env;
        return undefined;
    }

    /**
     * The colour desktop draws an environment's rooms in, with its alpha
     * (RoomAppearance::environmentColor): mEnvColors remaps the id first; 1-16
     * are the profile's sixteen mapper colours; a custom colour wins over the
     * xterm cube and grey ramp for 17-255; and anything left — an environment
     * the map does not define, or one remapped onto nothing — is dark red, the
     * colour of environment 1, so that no room is drawn invisible.
     */
    environmentColorRgba(environmentId: number): [number, number, number, number] {
        const env = this.colorEnvironment(environmentId) ?? 1;
        const profileRed = (): [number, number, number, number] => {
            const red = this.profileEnvColors.get(257);
            return red ? [red.r, red.g, red.b, red.alpha] : [...MAPPER_16_COLORS[0], 255];
        };
        if (env >= 1 && env <= 16) {
            const c = this.profileEnvColors.get(256 + env);
            return c ? [c.r, c.g, c.b, c.alpha] : [...MAPPER_16_COLORS[env - 1], 255];
        }
        const custom = this.customEnvColors.get(env);
        if (custom) return [custom.r, custom.g, custom.b, custom.alpha];
        if (env > 16 && env < 232) {
            const base = env - 16;
            const r = Math.floor(base / 36);
            const g = Math.floor((base - r * 36) / 6);
            const b = base - r * 36 - g * 6;
            const step = (v: number) => (v === 0 ? 0 : (v - 1) * 40 + 95);
            return [step(r), step(g), step(b), 255];
        }
        if (env > 231 && env < 256) {
            const k = (env - 232) * 10 + 8;
            return [k, k, k, 255];
        }
        return profileRed();
    }

    /** {@link environmentColorRgba} without the alpha. */
    environmentColor(environmentId: number): [number, number, number] {
        const [r, g, b] = this.environmentColorRgba(environmentId);
        return [r, g, b];
    }

    /** Mudlet getMapEnvColor(envID) → r, g, b, a and whether the map gives the
     *  environment a colour (RoomAppearance::environmentDefined) rather than
     *  it falling back to the mapper's red. */
    getMapEnvColor(environmentId: number): [number, number, number, number, boolean] {
        return [...this.environmentColorRgba(environmentId), this.colorEnvironment(environmentId) !== undefined];
    }

    /**
     * Mudlet unsetCustomEnvColor(envID) → null on success, else the refusal.
     * The sixteen profile colours (257-272) are refused — restore16ColorSet
     * would only put them back — as is an environment with no custom colour,
     * and one whose colour a room is still drawn in, the room found through
     * the map's mEnvColors remap as the mapper finds it (lowest id named).
     */
    unsetCustomEnvColor(envId: number): string | null {
        if (envId >= 257 && envId <= 272) {
            return `environment ID ${envId} is one of the 16 default colors {257 to 272}, which cannot be removed`;
        }
        if (!this.customEnvColors.has(envId)) {
            return `environment ID ${envId} does not have a custom color`;
        }
        let user: number | undefined;
        for (const [id, room] of this.rooms) {
            const env = room.environment;
            const drawnAs = this.envColors.has(env) ? this.envColors.get(env)! : env;
            if (drawnAs === envId && (user === undefined || id < user)) user = id;
        }
        if (user !== undefined) return `environment ID ${envId} is still used by room ID ${user}`;
        this.customEnvColors.delete(envId);
        this.notify();
        return null;
    }

    /** Mudlet getMapEnvironmentKit(envID) → the kit, and whether the map names
     *  it rather than it being guessed from the environment's colour — which is
     *  read afresh each time, so the guess follows the colour. */
    getEnvironmentKit(environmentId: number): [EnvironmentKit, boolean] {
        const named = storedEnvironmentKits(this.getMapUserData(ENVIRONMENT_KIT_USER_DATA_KEY)).get(environmentId);
        if (named) return [named, true];
        return [guessEnvironmentKit(this.environmentColor(environmentId)), false];
    }

    /** Mudlet getMapEnvironmentKits() → the kits the map names, by environment. */
    getEnvironmentKits(): Map<number, EnvironmentKit> {
        return storedEnvironmentKits(this.getMapUserData(ENVIRONMENT_KIT_USER_DATA_KEY));
    }

    /** Mudlet setMapEnvironmentKit(envID, kit) — null clears. False when the
     *  saved kits are not a JSON object, which is then left alone. */
    setEnvironmentKit(environmentId: number, kit: EnvironmentKit | null): boolean {
        const stored = storeEnvironmentKit(this.getMapUserData(ENVIRONMENT_KIT_USER_DATA_KEY), environmentId, kit);
        if (!stored) return false;
        if (stored.value === undefined) this.clearMapUserDataItem(ENVIRONMENT_KIT_USER_DATA_KEY);
        else this.setMapUserData(ENVIRONMENT_KIT_USER_DATA_KEY, stored.value);
        return true;
    }

    // ── Map mode (Mudlet view/edit toggle, fires mapModeChangeEvent) ──────────
    // Mudlet's 2D map widget supports a "viewing" and "editing" mode. Mudlet Web has
    // a single render path right now; the mode is stored here so scripts can
    // toggle it and listen for the change event, even though no chrome wires
    // visible behaviour to the value yet.
    private mapMode: 'viewing' | 'editing' = 'viewing';
    private mapModeListener: ((mode: 'viewing' | 'editing') => void) | null = null;

    setMapModeListener(fn: ((mode: 'viewing' | 'editing') => void) | null): void {
        this.mapModeListener = fn;
    }

    getMapMode(): 'viewing' | 'editing' { return this.mapMode; }

    setMapMode(mode: 'viewing' | 'editing'): boolean {
        if (mode !== 'viewing' && mode !== 'editing') return false;
        if (this.mapMode === mode) return true;
        this.mapMode = mode;
        // The hidden-room lens reports a different isVisible() output for the
        // same room across viewing↔editing (editing shows hidden rooms). Bump
        // the lens version so the renderer rebuilds even when no hidden-set
        // mutation accompanied the mode flip.
        this.hiddenVersion++;
        this.mapModeListener?.(mode);
        this.notify();
        return true;
    }

    // ── Room char colour (Mudlet setRoomCharColor / getRoomCharColor) ─────────
    // The MudletRoom shape from mudlet-map-binary-reader has no charColor field
    // (Mudlet stores it on the C++ TRoom side-by-side with the symbol). Mirror
    // that with a separate Map keyed by room id; the renderer's
    // MudletMapReader can read this back when painting room symbols.
    private roomCharColors = new Map<number, MudletColor>();
    // Rooms whose colour unsetRoomCharColor dropped. Only getRoomCharColor
    // tells them apart: desktop reads a never-set colour back as 0,0,0 and an
    // unset one as 255,255,255, while both paint with the default colour.
    private unsetCharColorRooms = new Set<number>();
    // ── Hidden rooms (Mudlet setRoomHidden / getRoomHidden / getHiddenRooms) ──
    // Mudlet stores `isHidden` on the C++ TRoom; the binary reader's MudletRoom
    // shape doesn't surface it. Mirror with a Set keyed by room id and let the
    // renderer's RoomLens (installed in MapPanel) consult this to skip painting.
    // The dedicated `hiddenVersion` counter is what the lens reports via
    // getVersion() and what MapPanel uses to decide when to force a rebuild —
    // the main `version` counter bumps on every store mutation, which would
    // defeat the renderer's lens-output cache.
    private hiddenRooms = new Set<number>();
    private hiddenVersion = 0;

    setRoomCharColor(id: number, r: number, g: number, b: number, a = 255): boolean {
        if (!this.rooms.has(id)) return false;
        this.roomCharColors.set(id, { spec: 1, alpha: a, r, g, b });
        this.unsetCharColorRooms.delete(id);
        this.notify();
        return true;
    }

    getRoomCharColor(id: number): { r: number; g: number; b: number; a: number } | undefined {
        const c = this.roomCharColors.get(id);
        return c ? { r: c.r, g: c.g, b: c.b, a: c.alpha } : undefined;
    }

    /**
     * Mudlet `unsetRoomCharColor(roomID)` — drop the per-room char colour
     * override so the renderer falls back to the default text colour. Returns
     * false when the room is missing or had no override to drop (Mudlet's
     * own semantics).
     */
    unsetRoomCharColor(id: number): boolean {
        if (!this.rooms.has(id)) return false;
        if (!this.roomCharColors.delete(id)) return false;
        this.unsetCharColorRooms.add(id);
        this.notify();
        return true;
    }

    /** Whether unsetRoomCharColor cleared this room's colour (and nothing has
     *  set one since). */
    isRoomCharColorUnset(id: number): boolean { return this.unsetCharColorRooms.has(id); }

    // ── Hidden rooms ──────────────────────────────────────────────────────────

    /**
     * Mudlet `setRoomHidden(roomID, hidden)`. Toggles the hidden flag; the
     * RoomLens installed on the renderer consults {@link isRoomHidden} when
     * deciding whether to paint a room, so hidden rooms (and exits whose
     * other endpoint is hidden) disappear from the view. Returns false when
     * the room doesn't exist; no-ops without a notify when the state is
     * already the requested one.
     */
    setRoomHidden(id: number, hidden: boolean): boolean {
        if (!this.rooms.has(id)) return false;
        const already = this.hiddenRooms.has(id);
        if (hidden === already) return true;
        if (hidden) this.hiddenRooms.add(id);
        else this.hiddenRooms.delete(id);
        this.hiddenVersion++;
        this.notify();
        return true;
    }

    /**
     * Mudlet `getRoomHidden(roomID)`. Returns the hidden flag (false by
     * default). The Lua binding re-shapes the missing-room case into
     * Mudlet's (false, errMsg) tuple.
     */
    getRoomHidden(id: number): boolean {
        return this.hiddenRooms.has(id);
    }

    /** True iff the room exists in the side-table. Used by the RoomLens. */
    isRoomHidden(id: number): boolean {
        return this.hiddenRooms.has(id);
    }

    /** Monotonic counter bumped only when the hidden-rooms set actually
     *  changes. Surfaced via the RoomLens's getVersion() so the renderer can
     *  cache lens output, and read by MapPanel to decide when a force-refresh
     *  is needed after store mutations that left area/level unchanged. */
    getHiddenVersion(): number { return this.hiddenVersion; }

    /**
     * Mudlet `getHiddenRooms()` — the hidden rooms of the whole map. Mudlet
     * takes no argument at all (TLuaInterpreter::getHiddenRooms walks the
     * entire room map); Mudlet Web additionally accepts an areaID to scope the
     * answer, in which case `undefined` distinguishes "no such area" from "no
     * hidden rooms here".
     */
    getHiddenRooms(areaId?: number): number[] | undefined {
        // The whole map is listed in the order the room map is walked, as
        // desktop does and as getRooms() builds its table.
        if (areaId === undefined) {
            if (this.hiddenRooms.size === 0) return [];
            const out: number[] = [];
            for (const id of this.rooms.keys()) {
                if (this.hiddenRooms.has(id)) out.push(id);
            }
            return out;
        }
        const area = this.areas.get(areaId);
        if (!area) return undefined;
        const out: number[] = [];
        for (const id of area.rooms) {
            if (this.hiddenRooms.has(id)) out.push(id);
        }
        return out;
    }

    // ── Room highlights (Mudlet highlightRoom / unHighlightRoom) ──────────────

    /**
     * Mudlet highlightRoom(roomID, r1, g1, b1, r2, g2, b2, radius, a1, a2).
     * Painted by MudletHighlightOverlay as a radial gradient: color1 (with
     * a1 alpha) at the center, color2 (with a2 alpha) at the outer edge,
     * with the circle radius = settings.roomSize × `radius`. Returns false
     * if the room does not exist.
     */
    highlightRoom(
        id: number,
        r1: number, g1: number, b1: number,
        r2: number, g2: number, b2: number,
        radius: number,
        a1 = 255, a2 = 255,
    ): boolean {
        if (!this.rooms.has(id)) return false;
        this.roomHighlights.set(id, { r1, g1, b1, r2, g2, b2, a1, a2, radius });
        this.notifyHighlights();
        return true;
    }

    /** Mudlet unHighlightRoom(roomID). False only for a room that doesn't
     *  exist; a room with no highlight to remove is still true, as on desktop. */
    unHighlightRoom(id: number): boolean {
        if (!this.rooms.has(id)) return false;
        if (this.roomHighlights.delete(id)) this.notifyHighlights();
        return true;
    }

    /** Snapshot of all active room highlights. MapPanel reads this each store
     *  notify to reconcile the renderer's overlay shapes against the store. */
    getRoomHighlights(): Map<number, RoomHighlight> {
        return this.roomHighlights;
    }

    // ── Map-room selection (Mudlet getMapSelection / clearMapSelection) ───────

    /** Monotonic counter bumped on every selection mutation. The
     *  MapSelectionOverlay reads this through its lens-style version channel so
     *  the renderer's overlay-output cache invalidates only when the set
     *  actually changes. */
    getSelectionVersion(): number { return this.selectionVersion; }

    /** True when the room is in the current selection — read by
     *  MapSelectionOverlay when emitting per-room shapes. */
    isRoomSelected(id: number): boolean { return this.selectedRooms.has(id); }

    /** The most recently single-clicked room (Mudlet's selection "center"), or
     *  null when nothing is selected. Used by MapSelectionOverlay to draw a
     *  distinct marker on the center. */
    getSelectionCenter(): number | null { return this.selectionCenter; }

    /** Size of the current selection — fed to registerMapInfo callbacks as
     *  Mudlet's `selectionSize` argument. */
    getMapSelectionSize(): number { return this.selectedRooms.size; }

    /**
     * Mudlet `getMapSelection()` → `{ rooms = {roomIDs}, center = roomID }`.
     * `rooms` is a list of selected room ids (sorted for deterministic
     * Lua-side iteration); `center` is the room marked as the selection's
     * focal point (Mudlet uses the last-clicked / right-clicked room). Both
     * are empty / null when nothing is selected.
     */
    getMapSelection(): { rooms: number[]; center: number | null } {
        return {
            rooms: [...this.selectedRooms].sort((a, b) => a - b),
            center: this.selectionCenter,
        };
    }

    /**
     * Replace the selection with a single room and mark it as the center.
     * Mudlet's plain left-click on a room does the same. Returns false when
     * the room doesn't exist (silently — the caller is usually a UI handler).
     */
    selectMapRoom(id: number): boolean {
        if (!this.rooms.has(id)) return false;
        if (this.selectedRooms.size === 1 && this.selectedRooms.has(id) && this.selectionCenter === id) {
            return true;
        }
        this.selectedRooms.clear();
        this.selectedRooms.add(id);
        this.selectionCenter = id;
        this.notifySelection();
        return true;
    }

    /**
     * Toggle a room in/out of the selection (Mudlet ctrl-click). Adding a
     * room makes it the new center; removing the current center promotes the
     * lowest remaining id as the new center (and nulls the center when the
     * selection ends up empty).
     */
    toggleMapRoomSelection(id: number): boolean {
        if (!this.rooms.has(id)) return false;
        if (this.selectedRooms.has(id)) {
            this.selectedRooms.delete(id);
            if (this.selectionCenter === id) {
                let next: number | null = null;
                for (const r of this.selectedRooms) {
                    if (next == null || r < next) next = r;
                }
                this.selectionCenter = next;
            }
        } else {
            this.selectedRooms.add(id);
            this.selectionCenter = id;
        }
        this.notifySelection();
        return true;
    }

    /**
     * Mudlet `clearMapSelection()` — wipe the selection set and the center.
     * Returns true when something was cleared, false when the selection was
     * already empty (so callers don't spin on a no-op notify).
     */
    clearMapSelection(): boolean {
        if (this.selectedRooms.size === 0 && this.selectionCenter == null) return false;
        this.selectedRooms.clear();
        this.selectionCenter = null;
        this.notifySelection();
        return true;
    }

    // ── Private helpers ───────────────────────────────────────────────────────

    private updateAreaBounds(areaId: number): void {
        const area = this.areas.get(areaId);
        if (!area || area.rooms.length === 0) return;
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const id of area.rooms) {
            const r = this.rooms.get(id);
            if (!r) continue;
            if (r.x < minX) minX = r.x; if (r.x > maxX) maxX = r.x;
            if (r.y < minY) minY = r.y; if (r.y > maxY) maxY = r.y;
            if (r.z < minZ) minZ = r.z; if (r.z > maxZ) maxZ = r.z;
        }
        area.min_x = minX === Infinity ? 0 : minX;
        area.min_y = minY === Infinity ? 0 : minY;
        area.min_z = minZ === Infinity ? 0 : minZ;
        area.max_x = maxX === -Infinity ? 0 : maxX;
        area.max_y = maxY === -Infinity ? 0 : maxY;
        area.max_z = maxZ === -Infinity ? 0 : maxZ;
    }
}
