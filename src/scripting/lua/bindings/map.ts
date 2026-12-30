import type { BindingContext } from './context';
import { parseXmlMapResult } from '../../../map/xmlMapImport';
import { imageLabelPixmap } from '../../../map/labelPixmap';
import { MapStore } from '../../../map/MapStore';
import {
    ENVIRONMENT_KITS, ENVIRONMENT_KIT_USER_DATA_KEY, isEnvironmentKit, type EnvironmentKit,
} from '../../../map/environmentKit';
import { AREA_GRAPH_MAX_COORDINATE } from '../../../map/areaGraph';

/**
 * Mudlet's map API: the 2D view, room and area CRUD, exits, doors, custom
 * lines, labels, highlights, selection, per-room styling, user data, and the
 * mapInfo / context-menu extension points.
 *
 * This is by far the widest binding surface in the runtime — it mirrors
 * Mudlet's map Lua API essentially one-for-one — so it lives in its own
 * module. The heavy lifting is all in MapStore behind `api.map`; the code
 * here is argument coercion and Mudlet's return-shape conventions (notably
 * alse where Mudlet returns nil, which Bridge.lua unpacks into the
 * documented (nil, errMsg) multi-returns).
 */
/** The Mudlet binary map format versions Mudlet Web's reader/writer covers. Outside
 *  this range a save is refused rather than written in a shape nothing reads. */
/** Coerce an optional numeric arg: nil stays nil so the store's own Mudlet
 *  default applies, rather than collapsing to 0 the way `Number(nil)` would. */
function opt(v: unknown): number | undefined {
    if (v == null) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
}

/**
 * A number the way Mudlet's getVerifiedInt reads it: `lua_tointeger`, which
 * truncates toward zero. Room and area ids, coordinates, weights and door
 * types are all ints on desktop, so `roomExists(25.5)` asks about room 25 and
 * `setRoomCoordinates(id, 2.5, 3.9, -0.5)` stores 2, 3, 0 — and GMCP room
 * numbers decoded from JSON often arrive as such floats. A value that is not a
 * number at all stays NaN, so the callers' own refusals still apply.
 */
function int(v: unknown): number {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : n;
}

/** An argument that takes an area id or an area name. Mudlet tests
 *  `lua_isnumber` first, which is true for a numeric string, so `"1"` names
 *  area 1 — not an area called "1". */
function idOrName(v: unknown): number | string {
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        if (Number.isFinite(n)) return Math.trunc(n);
    }
    if (typeof v === 'number') return int(v);
    return v as number | string;
}

/** A value as desktop's lua_tostring reads it into a QString: a number
 *  becomes its Lua string form (`42` → `"42"`, `1.5` → `"1.5"`) and anything
 *  lua_tostring can't convert — a boolean, nil, a table — becomes the empty
 *  string. Map event arguments (collected into a QStringList), room names and
 *  symbols, and room hashes all go through it on desktop. */
function luaToString(v: unknown): string {
    if (typeof v === 'string') return v;
    if (typeof v === 'number') {
        if (Number.isInteger(v)) return String(v);
        if (!Number.isFinite(v)) return Number.isNaN(v) ? 'nan' : v > 0 ? 'inf' : '-inf';
        // Lua 5.1's LUAI_NUMFFORMAT is "%.14g".
        return String(Number(v.toPrecision(14)));
    }
    return '';
}

/** Whether `bytes` start like an image format Qt's QPixmap loads: PNG, JPEG,
 *  GIF, BMP, WEBP or XPM. */
function isReadableImage(bytes: Uint8Array): boolean {
    const starts = (sig: string, at = 0) =>
        bytes.length >= at + sig.length && [...sig].every((c, i) => bytes[at + i] === c.charCodeAt(0));
    return starts('\x89PNG') || starts('\xff\xd8\xff') || starts('GIF8') || starts('BM')
        || (starts('RIFF') && starts('WEBP', 8)) || starts('/* XPM */');
}

const MIN_MAP_FORMAT = 17;
const MAX_MAP_FORMAT = 21;

export function installMapBindings({
    lua,
    api,
    vfs,
    readBuiltinBytes,
    channel,
    emitEvent,
    unregisterCb,
    pushJsValue,
    registerRawGlobal,
    evaluateMapInfo,
    evaluateExitWeightFilter,
}: BindingContext): void {
    // Mudlet's profile always has its map folder — TMap makes it at load, long
    // before anything saves — and scripts write into it by name on that
    // assumption. Make it here for the same reason, so a save that names a file
    // inside it isn't also the call that has to create it.
    if (vfs) {
        try { vfs.mkdir(`${vfs.profilePath}/map`); } catch { /* already there */ }
    }

    // A bare or relative map name resolves against the profile directory, not
    // against whatever the process's working directory happens to be — a spec
    // run's is the source tree, and a map saved there is a map nobody finds
    // again. Absolute paths are left alone.
    const resolveMapPath = (location: string): string =>
        location.startsWith('/') ? location : `${vfs?.profilePath ?? ''}/${location}`;

    /** Whether a save can land at `target`. The VFS creates missing parents on
     *  write, which is convenient everywhere else and wrong here: Mudlet opens
     *  the file with QFile and a save into a directory that does not exist
     *  fails, so `saveMap("/nosuchdirectory/x.dat")` has to answer false rather
     *  than quietly conjure the directory. */
    const parentExists = (target: string): boolean => {
        const dir = target.slice(0, target.lastIndexOf('/'));
        if (!vfs || dir === '') return true;   // writing into the VFS root
        return vfs.stat(dir)?.type === 'dir';
    };

    /** `<profile>/map/<yyyy-MM-dd#hh-mm-ss>map.dat`, the name Mudlet gives a
     *  save that was not told where to go. */
    const defaultMapPath = (suffix = 'map.dat'): string | null => {
        if (!vfs) return null;
        const d = new Date();
        const p = (n: number) => String(n).padStart(2, '0');
        const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
            + `#${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
        try { vfs.mkdir(`${vfs.profilePath}/map`); } catch { /* already there */ }
        return `${vfs.profilePath}/map/${stamp}${suffix}`;
    };

    /** The map files in the profile's map folder, newest first — what a
     *  `loadMap()` with no path tries, in order (TMap::restore lists `*.dat`
     *  and `*.json` by QDir::Time). Picked by modification time, not by name:
     *  a save that was told where to go lands here under a name of the
     *  caller's choosing, and sorting those alphabetically against the
     *  timestamp names the no-path saves use picks the wrong file. */
    const mapFilesNewestFirst = (): string[] => {
        if (!vfs) return [];
        const dir = `${vfs.profilePath}/map`;
        let names: string[];
        try { names = vfs.readdir(dir).filter(n => /\.(dat|json)$/i.test(n)); }
        catch { return []; }
        return names
            .map(name => {
                const path = `${dir}/${name}`;
                const stat = vfs.stat(path);
                return { path, file: stat?.type === 'file', at: stat?.mtime?.getTime() ?? 0 };
            })
            .filter(f => f.file)
            .sort((a, b) => b.at - a.at)
            .map(f => f.path);
    };

    /** A JSON map import or export is running — TMap::mMapProgressStandalone.
     *  An export gives the event loop a turn part way (see __saveJsonMap), and
     *  another JSON read or write started from there is refused. */
    let jsonMapOperationInProgress = false;

    // ── Map view ──────────────────────────────────────────────────────────
    // Returns a bool; the Bridge.lua `centerview` wrapper turns false into
    // Mudlet's (nil, errMsg) multi-return for an unknown room id.
    // A second argument aims a secondary map window: that view centres on the
    // room and the player is left where they are. Answers with the refusal
    // message when the view id names nothing.
    lua.global.set('__centerview', (id: unknown, viewId?: unknown) =>
        api.centerView(int(id), viewId == null || viewId === '' ? undefined : Number(viewId)));
    // Mudlet getMapZoom([areaID]) / setMapZoom(zoom[, areaID]) / updateMap().
    // Mudlet Web has a single shared 2D view, so areaID is accepted for compat but
    // applies to the current view. getMapZoom returns false (→ nil) with no
    // map panel open. The zoom value is Mudlet-compatible: the number of map
    // units across the viewport's shorter edge (must be >= 3.0 to set).
    // Both report their refusal to Bridge.lua: getMapZoom via null (unknown
    // areaID), setMapZoom via the message string (null = success).
    // A trailing viewID aims both at a secondary map window instead, which
    // answers for the area IT shows and ignores the areaID it was handed.
    lua.global.set('__getMapZoom', (areaID?: unknown, viewId?: unknown) =>
        api.getMapZoom(
            areaID == null || areaID === '' ? undefined : int(areaID),
            viewId == null || viewId === '' ? undefined : Number(viewId),
        ) ?? null);
    lua.global.set('__setMapZoom', (zoom: unknown, areaID?: unknown, viewId?: unknown) =>
        api.setMapZoom(
            Number(zoom),
            areaID == null || areaID === '' ? undefined : int(areaID),
            viewId == null || viewId === '' ? undefined : Number(viewId),
        ));
    lua.global.set('updateMap',        ()                         => { api.updateMap(); });
    // ── Secondary map views ───────────────────────────────────────────────
    // createMapView hands back the new id, or the refusal message as a string;
    // getMapViewInfo hands back the info table or null. Bridge.lua shapes both
    // into Mudlet's (nil, errMsg) pairs and 1-indexes the id list.
    lua.global.set('__createMapView', (areaId?: unknown) =>
        api.createMapView(areaId == null || areaId === '' ? 0 : int(areaId)));
    lua.global.set('closeMapView', (viewId: unknown) => api.closeMapView(Number(viewId)));
    lua.global.set('closeAllMapViews', () => api.closeAllMapViews());
    lua.global.set('__getMapViewIds', () => api.getMapViewIds());
    lua.global.set('__getMapViewInfo', (viewId: unknown) =>
        api.getMapViewInfo(Number(viewId)) ?? null);
    // Mudlet getPlayerRoom: the room id, or (nil, errMsg) when there is no map
    // or no valid player room. Returns the id or the message; Bridge.lua makes
    // the pair. Mudlet's "no map" test is that the mapper was never created
    // (`!mpMap->mpMapper`), checked before the player room — so a map loaded
    // but never shown still answers "you haven't opened a map yet".
    lua.global.set('__getPlayerRoom', () => {
        if (!api.windows.hasMapper()) return "you haven't opened a map yet";
        return api.map.getPlayerRoomId() ?? 'the player does not have a valid roomID set';
    });
    // The same "is there a mapper" test on its own — setMapPerspective /
    // shiftMapPerspective (Bridge.lua) refuse with it before anything else.
    lua.global.set('__mudlet_mapper_open', () => api.windows.hasMapper());
    // The player room with no mapper check — what gotoRoom reads (Mudlet's
    // TMap::gotoRoom goes to mRoomIdHash directly, not through getPlayerRoom).
    lua.global.set('__getPlayerRoomId', () => api.map.getPlayerRoomId());
    // Mudlet getRoomIDbyHash: returns -1 when no room has the given hash.
    // The hash is a string on desktop whatever the script passed — GMCP's
    // Room.Info.num is a number, so `getRoomIDbyHash(gmcp.Room.Info.num)` has
    // to find the room `setRoomIDbyHash(id, "777")` filed.
    lua.global.set('getRoomIDbyHash', (hash: unknown)           => api.getRoomIDbyHash(luaToString(hash)) ?? -1);
    // Mudlet setRoomIDbyHash(roomID, hash) → true, or (nil, errMsg) for a room
    // that does not exist. Hands back that refusal or null; Bridge.lua shapes it.
    lua.global.set('__setRoomIDbyHash', (id: unknown, hash: unknown) => {
        const rid = int(id);
        return api.map.setRoomIDbyHash(rid, luaToString(hash)) ? null : `number ${rid} is not a valid roomID`;
    });
    // Mudlet getRoomHashByID: returns the hash string, or (false, errMsg) on
    // miss / when the room has no hash. JS hands back the string or null;
    // Bridge.lua unpacks the multi-return.
    lua.global.set('__getRoomHashByID', (id: unknown)           => api.map.getRoomHashByID(int(id)) ?? null);

    // Mudlet loadMap([location]). With a path, reads the map from VFS —
    // an `.xml` path goes through the IRE-style XML importer (Mudlet
    // TConsole::importMap), anything else through the binary `.dat`
    // reader — and hands it over for re-render and IDB persistence.
    // Without a path the panel reloads from already-stored bytes. Returns
    // true on success, false if the file is missing, unreadable, or fails
    // to parse.
    // Returns true / false for the binary path and, for XML, either true or a
    // string explaining what went wrong — Bridge.lua turns that string into
    // Mudlet's (nil, message) pair. XML says more than binary because Mudlet's
    // XML importer does: a parse failure there is worth a reason.
    /** TMap::pushErrorMessagesToFile: what the load just finished found goes
     *  to the profile's log/errors.txt, and the console names the report. */
    function writeMapReport(): void {
        const report = api.windows.takeMapReport();
        if (!report || !vfs) return;
        try {
            vfs.mkdir(`${vfs.profilePath}/log`);
            vfs.appendFile(`${vfs.profilePath}/log/errors.txt`, report);
        } catch { /* the console line still names it */ }
    }
    lua.global.set('__loadMap', (location?: unknown, xml?: unknown) => {
        if (typeof location === 'string' && location.length > 0) {
            const path = resolveMapPath(location);
            if (!vfs) return false;
            if (path.toLowerCase().endsWith('.xml')) {
                // Bridge.lua reads the text and passes it as the second
                // argument: an XML map can live outside the profile filesystem
                // — the busted corpus keeps its fixture in the read-only /lua/
                // namespace — and only Lua's io layer sees both.
                const text = String(xml ?? '');
                try {
                    if (api.loadMapXml(text)) return true;
                } catch { /* reported below */ }
                // Only the failure path re-parses, and it says which of Mudlet's
                // three failures this was (TMap::readXmlMapFile): a document
                // rooted anywhere but <map> is somebody else's — a game with no
                // map to offer answering a download with an error page — while
                // one rooted at <map> that will not parse is the player's own
                // map, damaged, and neither is a file that is not XML at all.
                // Telling them apart is the point: a player whose map broke must
                // not be told it was never a map. In every case the loaded map is
                // untouched, since nothing is cleared before the parse.
                const parsed = parseXmlMapResult(text);
                const reason = parsed.ok ? 'import-failed' : parsed.reason;
                if (reason === 'not-a-map') {
                    return `loadMap: the file:\n"${location}"\ndoes not contain a map, so the current map has been left as it was.`;
                }
                if (reason === 'damaged') {
                    return `loadMap: the file:\n"${location}"\nis damaged or unreadable, so the current map has been left as it was.`;
                }
                return `loadMap: failure to import XML map file "${location}"`;
            }
            // The read-only /lua/ namespace first, where the busted corpus
            // keeps its binary map fixtures; Lua's io sees both.
            let bytes = readBuiltinBytes(location);
            if (!bytes) {
                try { bytes = vfs.readBinaryFile(path); }
                catch { return false; }
            }
            const loaded = api.loadMap(bytes, location);
            if (loaded) writeMapReport();
            return loaded;
        }
        // No path: TMap::restore(""). The newest file is not always one that
        // loads — it can have been cut short or damaged outside Mudlet, or
        // written by a newer Mudlet — so the next newest that does is the one
        // to fall back on, each older one announced on the main console.
        const files = mapFilesNewestFirst();
        // A profile whose map lives only in what Mudlet Web stored for it,
        // with no file in its map folder, reloads that instead.
        if (files.length === 0) return api.loadMap();
        for (const [index, file] of files.entries()) {
            if (index > 0) api.postSystemMessage(`[ INFO ]  - Trying the next newest map file instead:\n"${file}".`);
            if (!/\.json$/i.test(file)) {
                let bytes: Uint8Array | null = null;
                try { bytes = vfs!.readBinaryFile(file); } catch { /* tried as unreadable */ }
                if (bytes && api.loadMap(bytes, file)) {
                    writeMapReport();
                    return true;
                }
                continue;
            }
            // readJsonMapFile refuses to start while another JSON import or
            // export is running; nothing is wrong with the file then, so an
            // older one is no better, and none is tried.
            const busy = jsonMapOperationInProgress;
            const why = readJsonMapFile(file);
            if (why === undefined) return true;
            api.postSystemMessage(`[ ALERT ] - Failed to load a Mudlet JSON Map file, reason:\n${why}; the file is:\n"${file}".`);
            if (busy) {
                api.postSystemMessage('[ INFO ]  - No older map file will be tried instead.');
                return false;
            }
            api.postSystemMessage('[ INFO ]  - Ignoring this map file.');
        }
        return false;
    });

    // Mudlet saveMap([location]). Serialises the current MapStore to the
    // Mudlet binary `.dat` format and persists it to this connection's
    // IndexedDB slot. With a path, the same bytes are also written to the
    // VFS so external tools (or a future loadMap(path)) can read them
    // back. Returns true on success, false if serialisation fails or the
    // VFS write throws.
    lua.global.set('__saveMap', (location?: unknown, formatVersion?: unknown) => {
        // The argument is Mudlet's, and so are the bounds (TMap::mMinVersion 17
        // to mMaxVersion 20, plus the experimental 21): a version outside them
        // is refused flatly, as desktop refuses it.
        //
        // Inside them it is accepted and then ignored — the file is always
        // written as v20, because `mudlet-map-binary-reader` writes only v20
        // and is not going to write the older formats it can read. Keeping the
        // signature means a Mudlet package that passes a version still works
        // rather than erroring; what it does not get is a v17 file. Desktop's
        // "Map format version" preference is absent for the same reason (see
        // docs/settings-divergence.md), and saving for an older Mudlet is a job
        // for desktop Mudlet, which still writes those formats.
        // Zero is not a version but "the one the map is saved in by default"
        // (TMap::serialize), which is what a spec passing 0 means.
        if (formatVersion !== undefined && formatVersion !== null) {
            const v = Number(formatVersion);
            if (!Number.isFinite(v) || v > MAX_MAP_FORMAT || (v !== 0 && v < MIN_MAP_FORMAT)) return false;
        }
        const bytes = api.saveMap();
        if (!bytes) return false;
        // No location: the profile's own map folder, named for the time of the
        // save, exactly as Mudlet does it. A script that calls saveMap() with
        // no arguments expects a file to appear, not just an IndexedDB write.
        const target = typeof location === 'string' && location.length > 0
            ? resolveMapPath(location)
            : defaultMapPath();
        if (!vfs || !target) return false;
        if (!parentExists(target)) return false;
        try { vfs.writeBinaryFile(target, bytes); }
        catch { return false; }
        return true;
    });

    // Mudlet `saveJsonMap(path)` — write the current MapStore to a JSON
    // file. The on-disk format is the same shape as the in-memory
    // MudletMap so `loadJsonMap` can round-trip it. Returns false when
    // serialisation fails or the VFS write throws.
    // Null on success, or the reason it did not happen — Bridge.lua turns the
    // second into Mudlet's (nil, why). The destination's TYPE is checked there
    // too, because Mudlet reads it with getVerifiedString, which raises.
    lua.global.set('__saveJsonMap', (location?: unknown): string | undefined => {
        if (!vfs) return 'saveJsonMap: no profile filesystem to write to';
        // No destination at all saves into the profile's map folder under a
        // timestamped name, making the folder if it is not there (#5955) —
        // unlike a destination the player named, below.
        if (location == null) location = defaultMapPath('map.json');
        if (typeof location !== 'string' || location.length === 0) {
            return 'saveJsonMap: a non-empty path and file name is needed to save the map to';
        }
        // Mudlet appends the suffix itself rather than writing a file the
        // loader will not recognise later.
        const path = /\.json$/i.test(location) ? location : `${location}.json`;
        // The VFS makes a write's parent directory on demand, which is right for
        // a script keeping its own data and wrong for a destination the player
        // named: saving a map into a folder that is not there is a typo, and
        // Mudlet reports it rather than inventing the folder.
        const parent = path.slice(0, path.lastIndexOf('/'));
        if (parent && !vfs.exists(parent)) {
            return `saveJsonMap: could not open file "${path}" for writing, "${parent}" is not a directory`;
        }
        if (jsonMapOperationInProgress) return 'saveJsonMap: import or export already in progress';
        jsonMapOperationInProgress = true;
        try {
            let json: string;
            try { json = api.saveJsonMap(); }
            catch (e) { return `saveJsonMap: could not serialise the map (${String(e)})`; }
            // Desktop's export keeps its progress dialog painted by running the
            // event loop as it goes (TMap::writeJsonMapFile), so the timers that
            // have come due run part way through it — and whatever they do, a
            // map load among it, meets an export in progress. A browser cannot
            // re-enter its own event loop; the due timers are what it can run.
            api.timers.pumpDue();
            try { vfs.writeFile(path, json); }
            catch { return `saveJsonMap: could not open file "${path}" for writing`; }
            return undefined;
        } finally {
            jsonMapOperationInProgress = false;
        }
    });
    // Mudlet `loadJsonMap(path)` — read a JSON map previously produced by
    // saveJsonMap and replace the in-memory map. Returns false on missing file / bad JSON / wrong shape.
    // Each refusal names what it actually found, in Mudlet's words: a package
    // that hands a user's file to this needs to say which of "not there", "not
    // JSON", "not a map" and "not a map this build reads" happened.
    lua.global.set('__loadJsonMap', (location?: unknown): string | undefined => {
        if (typeof location !== 'string' || location.length === 0) {
            return 'loadJsonMap: a non-empty path and file name is needed to read the map from';
        }
        if (!vfs) return 'loadJsonMap: no profile filesystem to read from';
        const why = readJsonMapFile(location);
        return why === undefined ? undefined : `loadJsonMap: ${why}`;
    });
    /** TMap::readJsonMapFile: read a JSON map into the store, answering
     *  undefined, or why it did not — as its untranslated messages put it, the
     *  file named. Desktop refuses to start one while another JSON import or
     *  export is running, which is what jsonMapOperationInProgress tracks. */
    function readJsonMapFile(location: string): string | undefined {
        if (!vfs) return 'no profile filesystem to read from';
        if (jsonMapOperationInProgress) return 'import or export already in progress';
        let json: string;
        try { json = vfs.readFile(location); }
        catch { return `could not open file "${location}" for reading`; }
        let parsed: unknown;
        try { parsed = JSON.parse(json); }
        catch { return `could not parse file "${location}" as JSON`; }
        const doc = (parsed ?? {}) as { formatVersion?: unknown; areas?: unknown };
        if (typeof doc.formatVersion !== 'number') {
            return `no format version detected in file "${location}"`;
        }
        // Quoted to three decimals as Mudlet prints it — the version is a
        // number there and the message shows it the way a version reads.
        if (doc.formatVersion !== 1) {
            return `invalid format version "${doc.formatVersion.toFixed(3)}" detected`
                + ` in file "${location}"`;
        }
        if (!Array.isArray(doc.areas) || doc.areas.length === 0) {
            return `no areas detected in file "${location}"`;
        }
        if (!api.loadJsonMap(json, location)) return `could not read the map in file "${location}"`;
        writeMapReport();
        // The map-level settings ride in the same document, and are applied
        // after the rooms so a failed load cannot leave the profile wearing an
        // imported map's appearance without its map.
        api.applyJsonMapSettings(doc as Record<string, unknown>);
        return undefined;
    }

    // ── Room CRUD ─────────────────────────────────────────────────────────
    // Mudlet `createRoomID([minimum])` — smallest unused room id at or above
    // `minimum`, counting from 1 when none is given. A minimum below one is
    // refused rather than ignored: room ids start at 1, so asking for the first
    // free id at or above zero is a question about a range that does not exist,
    // and silently answering it hides the mistake. Returns the id, or the
    // message string that Bridge.lua turns into Mudlet's (nil, errMsg) — also
    // when no id is free at or above the minimum (ids stop at 2147483647).
    lua.global.set('createRoomID', (minimum?: unknown) => {
        if (minimum === undefined || minimum === null) return api.map.createRoomID();
        const m = Number(minimum);
        if (!Number.isFinite(m) || Math.trunc(m) < 1) {
            return `createRoomID: minimum roomID ${Math.trunc(m) || 0} is an optional value`
                + ' but if provided it must be greater than zero';
        }
        const id = api.map.createRoomID(Math.trunc(m));
        return id > 0 ? id : `no free room ID at or above ${Math.trunc(m)}`;
    });
    // Mudlet addRoom(roomID [, areaID]) — when an areaID is given the new room
    // is placed in that area, which must already exist. Without one the room
    // lives in the default area until a later setRoomArea call. Returns the
    // boolean "was it created", or the message string when it was created but
    // the requested area didn't exist (Bridge.lua makes that Mudlet's
    // `(nil, errMsg)`, with the room left in areaID -1).
    lua.global.set('__addRoom', (id: unknown, areaId?: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return false;
        const aid = areaId != null && areaId !== '' ? int(areaId) : undefined;
        const r = api.map.addRoom(rid, Number.isFinite(aid as number) ? aid : undefined);
        return typeof r === 'object' ? r.err : r;
    });
    // Room ids are coerced with Number() throughout: Mudlet's getVerifiedInt
    // takes a numeric string ("9201"), and ids from GMCP or a regex capture
    // usually arrive as one. The store keys rooms by number, so a raw string
    // would miss every lookup.
    lua.global.set('deleteRoom',   (id: unknown)   => api.map.deleteRoom(int(id)));
    lua.global.set('roomExists',   (id: unknown)   => api.map.roomExists(int(id)));

    // ── Room properties ───────────────────────────────────────────────────
    // Mudlet getRoomName: returns the name string, or (false, errMsg) on
    // miss. JS hands back the string or null; Bridge.lua unpacks the
    // multi-return.
    lua.global.set('__getRoomName', (id: unknown)             => api.map.getRoomName(int(id)) ?? null);
    // Desktop stores the name as a QString, so `setRoomName(id, 404)` keeps
    // "404" — a raw number here broke every substring searchRoom.
    lua.global.set('setRoomName',  (id: unknown, n: unknown) => api.map.setRoomName(int(id), luaToString(n)));
    // Mudlet `getRoomArea(id)` — area id, or -1 when the room is missing.
    lua.global.set('getRoomArea',  (id: number)              => api.map.getRoomArea(int(id)) ?? null);
    // Mudlet setRoomArea(roomID|{ids}, areaID|areaName). Bridge.lua flattens the
    // table form into a comma-separated id list — wasmoon's table proxy can't be
    // iterated reliably from JS (the object form threw outright) — and shapes
    // the returned refusal message into Mudlet's (nil, errMsg).
    lua.global.set('__setRoomArea', (ids: unknown, a: unknown) => {
        const rooms = String(ids ?? '').split(',').filter(Boolean).map(int);
        const area = typeof a === 'number' ? int(a) : String(a ?? '');
        return api.map.setRoomArea(rooms, area);
    });
    // getRoomCoordinates returns [x,y,z] as a 0-indexed table; a Lua wrapper
    // below unpacks to three values. Raw-marshalled (issue #2) — undefined
    // (room miss) lands as nil, which Bridge.lua turns into the `false` miss.
    registerRawGlobal('__getRoomCoordinates', (L) => {
        const id = lua.global.luaApi.lua_tointeger(L, 1);
        pushJsValue(L, api.map.getRoomCoordinates(id));
        return 1;
    });
    lua.global.set('setRoomCoordinates',   (id: unknown, x: unknown, y: unknown, z: unknown) =>
        api.map.setRoomCoordinates(int(id), int(x), int(y), int(z)));
    lua.global.set('__getRoomsByPosition', (areaId: unknown, x: unknown, y: unknown, z: unknown) =>
        api.map.getRoomsByPosition(int(areaId), int(x), int(y), int(z)) ?? null);
    lua.global.set('getRoomEnv',   (id: unknown)             => api.map.getRoomEnv(int(id)));
    lua.global.set('setRoomEnv',   (id: unknown, e: unknown) => api.map.setRoomEnv(int(id), int(e)));
    // Mudlet getRoomChar(id) → symbol string, or (nil, errMsg) when the
    // room doesn't exist. The raw entry point returns the empty string for
    // an unset symbol and `null` for the miss case; Bridge.lua re-shapes.
    lua.global.set('__getRoomChar', (id: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid) || !api.map.roomExists(rid)) return null;
        return api.map.getRoomChar(rid);
    });
    lua.global.set('setRoomChar',  (id: unknown, c: unknown) => api.map.setRoomChar(int(id), luaToString(c)));
    // Mudlet lockRoom(roomID, lockIfTrue) → true on success. roomLocked
    // returns the lock state, or nil when the room doesn't exist (Mudlet
    // distinguishes the miss from an unlocked room).
    lua.global.set('lockRoom',     (id: unknown, b: unknown)  => api.map.lockRoom(int(id), !!b));
    // An unknown room reads as unlocked (Mudlet pushes false, not nil).
    lua.global.set('roomLocked',   (id: unknown) => api.map.roomLocked(int(id)));
    // Mudlet setRoomHidden(roomID, hidden) → true on success, false when
    // the room is missing. getRoomHidden(roomID) → bool, or (false, errMsg)
    // when the room is missing — Bridge.lua re-shapes the null we return
    // here into Mudlet's tuple form.
    lua.global.set('setRoomHidden', (id: unknown, hidden: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return false;
        return api.map.setRoomHidden(Math.trunc(rid), !!hidden);
    });
    lua.global.set('__getRoomHidden', (id: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid) || !api.map.roomExists(rid)) return null;
        return api.map.getRoomHidden(Math.trunc(rid));
    });
    // Mudlet getHiddenRooms(areaID) → 1-indexed Lua table of room ids in
    // that area whose hidden flag is set. JS hands back an array (which
    // lands 0-indexed in wasmoon) or null when the area is missing;
    // Bridge.lua re-indexes to 1-based and shapes the miss into Mudlet's
    // (false, errMsg) tuple.
    lua.global.set('__getHiddenRooms', (areaId: unknown) => {
        if (areaId == null || areaId === '') return api.map.getHiddenRooms() ?? null;
        const aid = int(areaId);
        if (!Number.isFinite(aid)) return null;
        return api.map.getHiddenRooms(Math.trunc(aid)) ?? null;
    });
    // Mudlet getRoomWeight(roomID) → the room's pathfinding weight, or no
    // value when the room is missing (we hand back false). setRoomWeight
    // returns true on success.
    lua.global.set('getRoomWeight', (id: unknown) => {
        const w = api.map.getRoomWeight(int(id));
        return w === undefined ? false : w;
    });
    lua.global.set('setRoomWeight', (id: unknown, w: unknown) => api.map.setRoomWeight(int(id), int(w)));
    // Mudlet `getRoomUserData(id, key [, fullErr])`. Default behaviour
    // returns the string value, or "" if either the room or key is missing.
    // With `fullErr=true` Mudlet differentiates the miss cases: returns
    // (false, errMsg). The raw entry point reports which case applied so
    // the Bridge.lua wrapper can shape the multi-return.
    // Raw-marshalled (issue #2): this is the hottest per-room query in the
    // map-iteration trace. The {miss}/{value} shape is unchanged, so the
    // Bridge.lua getRoomUserData wrapper consumes it exactly as before.
    registerRawGlobal('__getRoomUserData', (L) => {
        const luaApi = lua.global.luaApi;
        const rid = luaApi.lua_tointeger(L, 1);
        const key = luaApi.lua_tolstring(L, 2, null) ?? '';
        let result: unknown;
        if (!api.map.roomExists(rid)) {
            result = { miss: 'room', id: rid };
        } else {
            const v = api.map.getRoomUserData(rid, key);
            result = v === undefined ? { miss: 'key', key } : { value: v };
        }
        pushJsValue(L, result);
        return 1;
    });
    // The value is stored as a STRING, whatever Lua passed: Mudlet reads it
    // with lua_tostring, so `setRoomUserData(id, k, 5)` and a later
    // getRoomUserData both see "5". Storing the number instead made the pair
    // asymmetric — bundled Lua writes a bare number here (setRoomNameOffset's
    // one-value branch) and every reader expects a string back.
    lua.global.set('setRoomUserData', (id: unknown, k: string, v: unknown) =>
        api.map.setRoomUserData(int(id), k, v == null ? '' : String(v)));
    // Mudlet `getRoomUserDataKeys(id)` → sequential table of keys, or nil
    // when the room doesn't exist. JS hands back an array (wasmoon 0-indexed
    // on the Lua side) or `null` for the miss; Bridge.lua re-indexes to a
    // 1-indexed Lua table.
    lua.global.set('__getRoomUserDataKeys', (id: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return null;
        return api.map.getRoomUserDataKeys(rid) ?? null;
    });
    // Mudlet getAllRoomUserData(id) → { key = value }, or (false, errMsg)
    // when the room is missing. JS hands back the dict (string keys cross
    // the bridge as-is) or `null`; Bridge.lua shapes the miss.
    lua.global.set('__getAllRoomUserData', (id: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return null;
        return api.map.getAllRoomUserData(rid) ?? null;
    });
    // Mudlet clearRoomUserData(id) / clearRoomUserDataItem(id, key) →
    // bool, or (false, errMsg) when the room is missing. JS returns
    // `null` for the missing-room case so Bridge.lua can distinguish it
    // from the "nothing to clear" false.
    lua.global.set('__clearRoomUserData', (id: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return null;
        return api.map.clearRoomUserData(rid) ?? null;
    });
    lua.global.set('__clearRoomUserDataItem', (id: unknown, k: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return null;
        return api.map.clearRoomUserDataItem(rid, String(k ?? '')) ?? null;
    });
    // Mudlet resetRoomArea(id) — move the room to the void area (-1).
    // (false, errMsg) when the room is missing; Bridge.lua shapes it.
    lua.global.set('__resetRoomArea', (id: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return null;
        return api.map.resetRoomArea(rid) ?? null;
    });

    // ── Map-level user data ───────────────────────────────────────────────
    // Mudlet getMapUserData(key) / setMapUserData(key, value) /
    // clearMapUserData() / clearMapUserDataItem(key) operate on
    // MapStore.mapUserData and serialize into MudletMap.mUserData when
    // toMudletMap() runs; loaded maps push their mUserData in via
    // MapPanel.loadFromBuffer → MapStore.loadMapUserData.
    // Mudlet getMapUserData(key) → value on success, (false, errMsg) when
    // the key is not present. The raw entry point hands JS `null` for the
    // miss case; Bridge.lua re-shapes it into the documented multi-return.
    lua.global.set('__getMapUserData', (k: unknown) => {
        const v = api.map.getMapUserData(String(k ?? ''));
        return v === undefined ? null : v;
    });
    lua.global.set('setMapUserData',    (k: unknown, v: unknown) => {
        api.map.setMapUserData(String(k ?? ''), String(v ?? ''));
        return true;
    });
    // Mudlet split: clearMapUserData() wipes the whole dict;
    // clearMapUserDataItem(key) drops a single key.
    lua.global.set('clearMapUserData',     ()              => api.map.clearMapUserData());
    lua.global.set('clearMapUserDataItem', (k: unknown)    => api.map.clearMapUserDataItem(String(k ?? '')));
    lua.global.set('getAllMapUserData', () => api.map.getAllMapUserData());

    // ── Area graph (desktop's TAreaGraph) ─────────────────────────────────
    // getAreaGraph() → { areas = {[id] = {name, x, y, rooms, radius, pinned}},
    // links = {{from, to, exits}, …} }. Both halves go over as arrays, which
    // Bridge.lua re-keys: areas by id, links from 1.
    lua.global.set('__getAreaGraph', () => {
        const graph = api.map.getAreaGraph();
        return {
            areas: graph.areas.map(n => ({
                id: n.areaId, name: n.name, x: n.position[0], y: n.position[1],
                rooms: n.roomCount, radius: n.radius, pinned: n.pinned,
            })),
            links: graph.links.map(l => ({ from: l.fromArea, to: l.toArea, exits: l.exitCount })),
        };
    });
    // setAreaGraphPosition(areaID, x, y) → true, or the refusal's message.
    lua.global.set('__setAreaGraphPosition', (id: unknown, x: unknown, y: unknown) => {
        const areaId = int(id);
        const px = Number(x), py = Number(y);
        // Inverted, so that NaN is refused with the infinities.
        if (!(Math.abs(px) <= AREA_GRAPH_MAX_COORDINATE) || !(Math.abs(py) <= AREA_GRAPH_MAX_COORDINATE)) {
            return `x and y must be numbers between -${AREA_GRAPH_MAX_COORDINATE.toFixed(0)} and ${AREA_GRAPH_MAX_COORDINATE.toFixed(0)}`;
        }
        if (!api.map.setAreaGraphPosition(areaId, px, py)) return `number ${areaId} is not a valid area id`;
        return true;
    });
    lua.global.set('__resetAreaGraphLayout', (keepPinned: unknown) => {
        api.map.resetAreaGraphLayout(keepPinned === true);
        return true;
    });

    // ── Environment kits (the ground the 3D styles draw an environment as) ──
    // getMapEnvironmentKit(envID) → kit, named. The pair goes over as an array
    // for Bridge.lua to unpack.
    lua.global.set('__getMapEnvironmentKit', (id: unknown) => api.map.getEnvironmentKit(int(id)));
    // getMapEnvironmentKits() → { [envID] = kit }. Object keys cross as
    // strings; Bridge.lua turns them back into the numbers desktop keys by.
    lua.global.set('__getMapEnvironmentKits', () => Object.fromEntries(api.map.getEnvironmentKits()));
    // setMapEnvironmentKit(envID [, kit]) → true, or the refusal's message.
    // Desktop trims and lower-cases the name before matching it, and a nil or
    // empty one clears.
    lua.global.set('__setMapEnvironmentKit', (id: unknown, kitName: unknown) => {
        const name = kitName == null ? '' : String(kitName).trim().toLowerCase();
        if (name !== '' && !isEnvironmentKit(name)) {
            return `kit name '${name}' is not one of: ${ENVIRONMENT_KITS.join(', ')}`;
        }
        if (!api.map.setEnvironmentKit(int(id), name === '' ? null : name as EnvironmentKit)) {
            return `the map user data '${ENVIRONMENT_KIT_USER_DATA_KEY}' is not a JSON object, so is left alone; fix or remove it first`;
        }
        return true;
    });

    // ── Exits ─────────────────────────────────────────────────────────────
    // Mudlet's setExit/setExitStub accept the direction either as the
    // numeric 1-12 index or as a name ("north"/"n"/etc.); MapStore's
    // parseDirection normalizes both forms.
    // Raw-marshalled (issue #2): returns a {dir = roomId} table (string keys,
    // integer values), identical to the generic path. Empty table for a miss.
    registerRawGlobal('getRoomExits', (L) => {
        const id = lua.global.luaApi.lua_tointeger(L, 1);
        pushJsValue(L, api.map.getRoomExits(id));
        return 1;
    });
    // Mudlet getPath(from, to). Returns a string error message (validation
    // failure or no-path) or the PathfindResult object. The Bridge.lua
    // wrapper resets the speedWalkPath/Dir/Weight globals on every call,
    // populates them 1-indexed on success, and unpacks the JS shape into
    // Mudlet's (true, totalWeight) / (false, -1, errMsg) multi-return.
    lua.global.set('__getPath', (from: unknown, to: unknown) => {
        const fromId = int(from), toId = int(to);
        if (!Number.isFinite(fromId)) {
            return `getPath: bad argument #1 type (number expected, got ${typeof from}!)`;
        }
        if (!Number.isFinite(toId)) {
            return `getPath: bad argument #2 type (number expected, got ${typeof to}!)`;
        }
        if (!api.map.roomExists(fromId)) {
            return `getPath: number ${fromId} is not a valid source roomID`;
        }
        if (!api.map.roomExists(toId)) {
            return `getPath: number ${toId} is not a valid target roomID`;
        }
        // TLuaInterpreter::getPath's csmPathfindingInExitWeightFilter.
        if (api.map.graphBuildInProgress()) {
            return 'a path cannot be found from inside an exit weight filter';
        }
        return api.map.findPath(fromId, toId);
    });
    // TMap::scriptCallbackInProgress / graphBuildInProgress, for the Bridge.lua
    // guards on deleteRoom, deleteArea, deleteMap, loadMap, loadJsonMap and
    // gotoRoom, which desktop checks in each of those Lua functions.
    lua.global.set('__mudlet_map_callback_busy', () => api.map.scriptCallbackInProgress());
    lua.global.set('__mudlet_map_graph_building', () => api.map.graphBuildInProgress());
    // Mudlet getCollisionLocationsInArea(areaID). JS returns a 0-indexed array
    // of [x,y,z] arrays (or null for an unknown area); the Bridge.lua wrapper
    // rebases both levels to 1-indexed and makes the (nil, errMsg) pair.
    lua.global.set('__getCollisionLocationsInArea', (areaId: unknown) =>
        api.map.getCollisionLocationsInArea(int(areaId)));
    // Mudlet setExitWeightFilter(fn|nil) — Bridge.lua registers the callback
    // and passes its id here (0 clears). The stored filter is consulted by
    // findPath for every candidate exit, re-entering Lua each time; releasing
    // the previous registry slot on replace keeps repeated installs from
    // leaking callbacks.
    let exitWeightFilterCbId = 0;
    lua.global.set('__setExitWeightFilter', (cbId: unknown) => {
        const id = Number(cbId) | 0;
        if (exitWeightFilterCbId && exitWeightFilterCbId !== id) {
            unregisterCb(exitWeightFilterCbId);
        }
        exitWeightFilterCbId = id;
        api.map.setExitWeightFilter(
            id ? (roomId, exitCommand) => evaluateExitWeightFilter(id, roomId, exitCommand) : null,
        );
    });
    lua.global.set('setExit', (from: unknown, to: unknown, dir: unknown) =>
        api.map.setExit(int(from), int(to), dir as number | string));
    lua.global.set('__getExitStubs',    (id: unknown)                         => api.map.getExitStubs(int(id)) ?? null);
    lua.global.set('setExitStub', (id: unknown, dir: unknown, set: unknown) =>
        api.map.setExitStub(int(id), dir as number | string, !!set));
    // Mudlet lockExit(roomID, direction, lockIfTrue) — mutates the room's
    // exitLocks array directly so pathfinding (which reads room.exitLocks)
    // honours the lock. Direction accepts 1-12 ints or names ("north"/"n"/
    // …) — parseDirection normalises both.
    lua.global.set('lockExit', (id: unknown, dir: unknown, lock: unknown) =>
        api.map.lockExit(int(id), dir as number | string, !!lock));
    // Mudlet hasExitLock(roomID, direction). Lua-side wrapper rejects unknown
    // string directions before calling in (matches the parity check in
    // Other.lua); JS returns false for unknown rooms/dirs as well.
    lua.global.set('hasExitLock', (id: unknown, dir: unknown) =>
        api.map.hasExitLock(int(id), dir as number | string));
    // addSpecialExit/removeSpecialExit/setExitWeight/setDoor hand back the
    // refusal message (or null on success); Bridge.lua shapes Mudlet's
    // (nil, errMsg) pair from it.
    lua.global.set('__addSpecialExit',    (from: unknown, to: unknown, cmd: unknown) =>
        api.map.addSpecialExit(int(from), int(to), typeof cmd === 'string' ? cmd : String(cmd ?? '')));
    lua.global.set('__removeSpecialExit', (from: unknown, cmd: unknown) =>
        api.map.removeSpecialExit(int(from), typeof cmd === 'string' ? cmd : String(cmd ?? '')));
    lua.global.set('getSpecialExitsSwap',(id: unknown)                        => api.map.getSpecialExitsSwap(int(id)));
    // Mudlet getSpecialExits(roomID [, listAllExits]) → { [exitRoomID] =
    // { [command] = "0"|"1" } }. The outer keys are room ids, which wasmoon
    // hands to Lua as stringified keys; Bridge.lua re-keys them to integers.
    lua.global.set('__getSpecialExits', (id: unknown, listAll?: unknown) =>
        api.map.getSpecialExits(int(id), !!listAll) ?? null);
    // Mudlet getExitWeights(roomID) → { [exit] = weight }; keys are short
    // direction names or special-exit commands (already strings, so no
    // re-keying needed).
    lua.global.set('getExitWeights', (id: unknown) => api.map.getExitWeights(int(id)));
    // Mudlet setExitWeight(roomID, exitCommand, weight). exitCommand is a
    // stock direction (1-12 or name) or a special-exit command; a numeric
    // direction arriving as a regex-capture string is coerced back to a
    // number so parseDirection recognizes it.
    lua.global.set('__setExitWeight', (id: unknown, cmd: unknown, w: unknown) => {
        let dir: number | string;
        if (typeof cmd === 'number') dir = cmd;
        else { const s = String(cmd ?? ''); dir = /^\d+$/.test(s) ? Number(s) : s; }
        return api.map.setExitWeight(int(id), dir, int(w));
    });
    // Mudlet `getCustomLines(roomID)` → { [dir] = { attributes={color,style,arrow}, points=[{x,y},...] } }.
    // Returns nil when the room doesn't exist (Bridge.lua adds desktop's
    // message); wasmoon converts the JS arrays/objects directly — the
    // `points` array lands 0-indexed on the Lua side, matching Mudlet's documented shape. A point is x and y only:
    // desktop pushes no z here (getCustomLines1's triples carry the room's).
    lua.global.set('__getCustomLines', (id: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return null;
        return api.map.getCustomLines(rid) ?? null;
    });
    // Mudlet removeCustomLine(roomID, direction). A numeric-string direction
    // (e.g. a regex capture "4") is coerced back to a number so MapStore's
    // parseDirection recognizes it; arbitrary special-exit commands pass through.
    // Hands back the refusal message or null; Bridge.lua shapes true / (nil, errMsg).
    lua.global.set('__removeCustomLine', (id: unknown, dir: unknown) => {
        let d: number | string;
        if (typeof dir === 'number') d = dir;
        else { const s = String(dir ?? ''); d = /^-?\d+$/.test(s.trim()) ? Number(s) : s; }
        return api.map.removeCustomLine(int(id), d);
    });
    // Mudlet addCustomLine(roomID, id_to, direction, style, color, arrow).
    // Bridge.lua flattens the table args (the {points} list and {r,g,b}
    // color) since wasmoon's table proxy doesn't iterate reliably from JS:
    //   target = "R:<toId>"  OR  "P:x,y,z;x,y,z;..."  (P: with no points → "")
    // direction arrives as a string; a numeric direction is coerced back so
    // MapStore's parseDirection recognizes it.
    lua.global.set('__mudlet_addCustomLine', (
        id: unknown, targetStr: unknown, direction: unknown, style: unknown,
        r: unknown, g: unknown, b: unknown, arrow: unknown,
    ) => {
        const ts = String(targetStr ?? '');
        let target: number | Array<[number, number, number]>;
        if (ts.startsWith('R:')) {
            target = Number(ts.slice(2));
        } else {
            const body = ts.startsWith('P:') ? ts.slice(2) : ts;
            target = body.split(';').filter(Boolean).map(seg => {
                const [x, y, z] = seg.split(',').map(Number);
                return [x, y, z ?? 0] as [number, number, number];
            });
        }
        const ds = String(direction ?? '');
        const dir: number | string = /^-?\d+$/.test(ds.trim()) ? Number(ds) : ds;
        return api.map.addCustomLine(
            int(id), target, dir, String(style ?? ''),
            { r: Number(r), g: Number(g), b: Number(b) }, !!arrow,
        );
    });
    // Mudlet getExitStubsNames(roomID) → 1-indexed direction-name list (or
    // (false, errMsg) when the room is missing). Bridge.lua re-indexes.
    lua.global.set('__getExitStubsNames', (id: unknown) => api.map.getExitStubsNames(int(id)) ?? null);
    // Mudlet getAllRoomEntrances(roomID) → sorted id list of rooms with an
    // exit into this one; nil/(false,errMsg) when the room is missing.
    lua.global.set('__getAllRoomEntrances', (id: unknown) => api.map.getAllRoomEntrances(int(id)) ?? null);
    // Mudlet getAreaExits(areaID[, fullData]). Without full data → id array;
    // with → { [fromRoomID] = { [exit] = toRoomID } }. Bridge.lua re-keys the
    // outer ids (wasmoon stringifies them) / 1-indexes the array form.
    lua.global.set('__getAreaExits', (areaId: unknown, full?: unknown) => {
        const r = api.map.getAreaExits(int(areaId), !!full);
        return r === undefined ? null : r;
    });
    // Mudlet clearSpecialExits(roomID) — remove all special exits. We return a
    // bool (Mudlet Web extension; Mudlet returns nothing) so scripts can detect a
    // bad roomID.
    lua.global.set('clearSpecialExits', (id: unknown) => api.map.clearSpecialExits(int(id)));
    // Mudlet lockSpecialExit / hasSpecialExitLock take (from, to, command) —
    // the `to` argument is ignored (Bridge.lua drops it). The JS side returns
    // true / boolean on success or an error string; Bridge.lua re-shapes the
    // string into Mudlet's (false, errMsg) / (nil, errMsg).
    lua.global.set('__lockSpecialExit', (from: unknown, cmd: unknown, lock: unknown) =>
        api.map.lockSpecialExit(int(from), String(cmd ?? ''), !!lock));
    lua.global.set('__hasSpecialExitLock', (from: unknown, cmd: unknown) =>
        api.map.hasSpecialExitLock(int(from), String(cmd ?? '')));
    // Mudlet connectExitStub(fromID, direction) | (fromID, toID[, direction]).
    // Returns true on success or an error string Bridge.lua turns into
    // (false, errMsg). A numeric-string second/third arg is coerced so a
    // direction code survives the wasmoon string round-trip.
    lua.global.set('__connectExitStub', (from: unknown, a2: unknown, a3?: unknown) => {
        const coerce = (v: unknown): number | string => {
            if (typeof v === 'number') return v;
            const s = String(v ?? '');
            return /^-?\d+$/.test(s.trim()) ? Number(s) : s;
        };
        // wasmoon hands a trailing Lua nil over as null, not undefined.
        return api.map.connectExitStub(int(from), coerce(a2), a3 == null ? undefined : coerce(a3));
    });
    // Mudlet deleteMap() — wipe the map back to a single empty default area.
    lua.global.set('deleteMap', () => api.map.deleteMap());
    // Mudlet searchRoom(roomID|name[, caseSensitive[, exactMatch]]). By id →
    // name string; by name → { [roomID] = name }. Bridge.lua re-keys the
    // table form's ids back to integers.
    lua.global.set('__searchRoom', (arg: unknown, cs?: unknown, em?: unknown) => {
        // Mudlet branches on lua_isnumber, which in Lua 5.1 accepts a numeric
        // STRING too — so searchRoom("1234") is a roomID lookup, not a name
        // search. A miss returns null for Bridge.lua to report as (nil, errMsg).
        const s = String(arg ?? '');
        const id = typeof arg === 'number' ? arg : (/^\s*-?\d+\s*$/.test(s) ? Number(s) : null);
        if (id !== null) return api.map.searchRoom(Math.trunc(id)) ?? null;
        return api.map.searchRoom(s, !!cs, !!em);
    });
    // Mudlet searchRoomUserData / searchAreaUserData ([key[, value]]) →
    // 0-indexed JS arrays; Bridge.lua re-indexes to 1-based Lua sequences.
    const optStr = (v: unknown): string | undefined => (v == null ? undefined : String(v));
    lua.global.set('__searchRoomUserData', (key?: unknown, value?: unknown) =>
        api.map.searchRoomUserData(optStr(key), optStr(value)));
    lua.global.set('__searchAreaUserData', (key?: unknown, value?: unknown) =>
        api.map.searchAreaUserData(optStr(key), optStr(value)));

    // ── Doors ─────────────────────────────────────────────────────────────
    // setDoor's command is a stock short name ("n".."out") or a special-exit
    // command string.
    lua.global.set('__getDoors', (id: unknown)                    => api.map.getDoors(int(id)) ?? null);
    // The door command is a string by now (Bridge.lua turns a number into its
    // Lua string form, as desktop's lua_tostring does) and is matched verbatim:
    // only "n".."out" name a stock exit, so "4" or "east" is a special exit.
    lua.global.set('__setDoor', (id: unknown, dir: unknown, val: unknown) =>
        api.map.setDoor(int(id), String(dir ?? ''), int(val)));

    // ── Map context-menu events ───────────────────────────────────────────
    // Mudlet addMapEvent(uniqueName, eventName [, parent [, displayName [, ...args]]]).
    // Right-click on a room → context menu of registered entries; clicking one
    // fires raiseEvent(eventName, uniqueName, roomId) — matching Mudlet's
    // T2DMap::slot_userAction selection branch. Mudlet Web treats the right-clicked
    // room as the selection (we don't have multi-select); the extra args
    // registered with addMapEvent are dropped, same as Mudlet does here.
    api.map.setMapEventDispatcher((event, args) => emitEvent(event, args));
    // Mudlet add/removeMapEvent both push a plain  (the spec asserts it),
    // and register even before the map widget exists.
    lua.global.set('addMapEvent', (
        uniqueName: unknown, eventName: unknown,
        parent?: unknown, displayName?: unknown, ...args: unknown[]
    ) => {
        api.map.addMapEvent(
            String(uniqueName ?? ''),
            String(eventName ?? ''),
            parent == null ? null : String(parent),
            displayName == null ? null : String(displayName),
            ...args.map(luaToString),
        );
        return true;
    });
    // Hands back desktop's refusal for a name never added, or null; Bridge.lua
    // shapes that into true / (nil, errMsg).
    lua.global.set('__removeMapEvent', (uniqueName: unknown) => {
        const name = luaToString(uniqueName);
        return api.map.removeMapEvent(name) ? null : `map event '${name}' does not exist`;
    });
    // Mudlet hide/showMapMenuItem(name): only desktop's built-in item names, so
    // a script's own map event is refused like any other unknown name. Hands
    // back warnArgumentChoice's refusal, listing every name it would take, or
    // null; Bridge.lua shapes that into true / (nil, errMsg).
    const setMenuItemHidden = (name: unknown, hidden: boolean) => {
        const itemName = luaToString(name);
        if (api.map.setMenuItemHidden(itemName, hidden)) return null;
        const quoted = MapStore.BUILTIN_MENU_ITEMS.map(n => `"${n}"`);
        const last = quoted.pop();
        return `item name must be ${quoted.join(', ')} or ${last}, got "${itemName}"`;
    };
    lua.global.set('__hideMapMenuItem', (name: unknown) => setMenuItemHidden(name, true));
    lua.global.set('__showMapMenuItem', (name: unknown) => setMenuItemHidden(name, false));
    // A 0-indexed array; Bridge.lua rebuilds it as a Lua list.
    lua.global.set('__getHiddenMapMenuItems', () => api.map.getHiddenMenuItems());
    // Mudlet shape:
    //   { [uniqueName] = {
    //         ["event name"]   = "...",
    //         ["parent"]       = "...",
    //         ["display name"] = "...",
    //         ["arguments"]    = { ... },  -- 1-indexed extra args
    //   } }
    // Build the per-entry table on the Lua side via doString so the keys
    // land as proper Lua strings and the args table is 1-indexed (wasmoon
    // would otherwise key a JS array 0..n-1).
    lua.global.set('__getMapEvents', () => api.map.getMapEvents());

    // ── Map context-menu submenus (Mudlet addMapMenu) ─────────────────────
    // addMapMenu(menuName [, parent [, displayName]]) registers a submenu
    // that addMapEvent entries nest under via their parent. Both push a plain
    // , even with no map widget open.
    lua.global.set('addMapMenu', (
        name: unknown, parent?: unknown, displayName?: unknown,
    ) => {
        api.map.addMapMenu(
            String(name ?? ''),
            parent == null ? null : String(parent),
            displayName == null ? null : String(displayName),
        );
        return true;
    });
    // Answers with desktop's refusal for an empty name, null otherwise;
    // Bridge.lua shapes that into true / (nil, errMsg).
    lua.global.set('__removeMapMenu', (name: unknown) => {
        const menu = String(name ?? '');
        if (!menu) return 'the menu name cannot be empty';
        // Refused only when there was nothing at all to remove: a parent that
        // was never added can still have children filed under it.
        return api.map.removeMapMenu(menu) ? null : `map menu '${menu}' does not exist`;
    });
    // Mudlet shape: { [menuName] = { ["parent"]=..., ["display name"]=... } }.
    // JS hands back an array of entries (0-indexed); Bridge.lua rebuilds the
    // keyed Lua table.
    lua.global.set('__getMapMenus', () => api.map.getMapMenus());

    // ── Per-room border colour / thickness ────────────────────────────────
    // Mudlet setRoomBorderColor(id, r, g, b [, a]) / setRoomBorderThickness
    // (id, t) → true, or (nil, errMsg) for bad channel/range or a missing
    // room. These __-prefixed bindings return true on success or an error
    // STRING; the Bridge.lua wrappers reshape the string into (nil, errMsg).
    const channel255 = (v: unknown): number | null => {
        const n = Number(v);
        return Number.isInteger(n) && n >= 0 && n <= 255 ? n : null;
    };
    lua.global.set('__setRoomBorderColor', (id: unknown, r: unknown, g: unknown, b: unknown, a?: unknown) => {
        const rr = channel255(r), gg = channel255(g), bb = channel255(b);
        // wasmoon hands a missing Lua arg over as `null` (not `undefined`),
        // so use `== null` to default the optional alpha to fully opaque.
        const aa = a == null ? 255 : channel255(a);
        if (rr === null || gg === null || bb === null || aa === null) {
            return 'setRoomBorderColor: colour channels must be integers between 0 and 255';
        }
        if (!api.map.setRoomBorderColor(int(id), rr, gg, bb, aa)) {
            return `setRoomBorderColor: room ${int(id)} does not exist`;
        }
        return true;
    });
    // getRoomBorderColor(id) → r, g, b, a (or nil). JS returns a 0-indexed
    // array or null; Bridge.lua unpacks it.
    lua.global.set('__getRoomBorderColor', (id: unknown) => {
        const c = api.map.getRoomBorderColor(int(id));
        return c ? [c.r, c.g, c.b, c.a] : null;
    });
    lua.global.set('clearRoomBorderColor', (id: unknown) => api.map.clearRoomBorderColor(int(id)));
    lua.global.set('__setRoomBorderThickness', (id: unknown, t: unknown) => {
        const n = Number(t);
        if (!Number.isInteger(n) || n < 1 || n > 10) {
            return 'setRoomBorderThickness: thickness must be an integer between 1 and 10';
        }
        if (!api.map.setRoomBorderThickness(int(id), n)) {
            return `setRoomBorderThickness: room ${int(id)} does not exist`;
        }
        return true;
    });
    // getRoomBorderThickness(id) → number, or nil when the room uses the map
    // default. Returns null (→ Lua nil) directly, so no Bridge wrapper needed.
    lua.global.set('getRoomBorderThickness', (id: unknown) => api.map.getRoomBorderThickness(int(id)));
    lua.global.set('clearRoomBorderThickness', (id: unknown) => api.map.clearRoomBorderThickness(int(id)));


    // ── Map info contributors (Mudlet registerMapInfo) ────────────────────
    // Bridge.lua compiles the callback into the `__mudlet_cb` registry and
    // hands JS only the numeric id (same pattern as label/timer callbacks).
    // Re-registering an existing label frees the prior cb slot to avoid
    // leaks. The evaluator is invoked from MapPanel via evaluateMapInfos
    // — see __mudlet_dispatch_mapinfo in Bridge.lua for the multi-return
    // unpacking dance.
    api.map.setMapInfoEvaluator((cbId, roomId, selectionSize, areaId, displayedAreaId) =>
        evaluateMapInfo(cbId, roomId, selectionSize, areaId, displayedAreaId));
    lua.global.set('__mudlet_registerMapInfo', (label: unknown, cbId: unknown) => {
        const id = Number(cbId);
        if (typeof label !== 'string' || !label || !Number.isFinite(id)) return false;
        const { prevCallbackId } = api.map.registerMapInfo(label, id);
        if (prevCallbackId && prevCallbackId !== id) unregisterCb(prevCallbackId);
        return true;
    });
    lua.global.set('__killMapInfo', (label: unknown) => {
        if (typeof label !== 'string' || !label) return false;
        const { callbackId, removed } = api.map.killMapInfo(label);
        if (callbackId) unregisterCb(callbackId);
        return removed;
    });
    lua.global.set('__enableMapInfo', (label: unknown) => {
        if (typeof label !== 'string' || !label) return false;
        return api.map.enableMapInfo(label);
    });
    lua.global.set('__disableMapInfo', (label: unknown) => {
        if (typeof label !== 'string' || !label) return false;
        return api.map.disableMapInfo(label);
    });
    // Mudlet getMapInfo() → { [label] = enabledBool }. JS returns the
    // contributor array ({ label, enabled, ... }); Bridge.lua keys it by label.
    lua.global.set('__getMapInfo', () => api.map.getMapInfoContributors());

    // ── Map selection (Mudlet getMapSelection / clearMapSelection) ────────
    // Selection is paint-only — driven by clicks in MapPanel — but Mudlet
    // surfaces it to Lua. Bridge.lua rebuilds `rooms` as a 1-indexed
    // table; we hand the JS object straight over.
    // Desktop answers (nil, msg) when no mapper widget was ever created, before
    // it looks for a selection; Bridge.lua makes the pair from the string.
    lua.global.set('__getMapSelection', () => {
        if (!api.windows.hasMapper()) return 'no map present or loaded';
        const sel = api.map.getMapSelection();
        return { rooms: sel.rooms, center: sel.center };
    });
    lua.global.set('__clearMapSelection', () => {
        if (!api.windows.hasMapper()) return 'no map present or loaded';
        return api.map.clearMapSelection();
    });

    // Mudlet unsetRoomCharColor(roomID) — drop a per-room char-colour
    // override so the renderer falls back to the default. Pairs with
    // setRoomCharColor; returns false when the room is missing or there
    // was no override to clear.
    lua.global.set('unsetRoomCharColor', (roomId: unknown) => {
        const id = int(roomId);
        if (!Number.isFinite(id)) return false;
        return api.map.unsetRoomCharColor(Math.trunc(id));
    });

    // ── Custom env colors ─────────────────────────────────────────────────
    // Mudlet setCustomEnvColor(envID, r, g, b, a). Updates mCustomEnvColors
    // on the active map; the renderer reads this when painting rooms whose
    // environment matches envID. A component outside 0-255 is a (nil, errMsg)
    // return naming the offending channel, so the message is handed back for
    // Bridge.lua to shape (null = success).
    lua.global.set('__setCustomEnvColor', (envId: unknown, r: unknown, g: unknown, b: unknown, a?: unknown) => {
        const eid = int(envId);
        if (!Number.isFinite(eid)) return 'setCustomEnvColor: environmentID must be a number';
        const named: Array<[string, unknown]> = [['red', r], ['green', g], ['blue', b]];
        if (a !== undefined && a !== null) named.push(['alpha', a]);
        const parsed: number[] = [];
        for (const [name, raw] of named) {
            const v = channel(raw);
            if (v === null) return `${name} color component ${String(raw)} out of range {0 to 255}`;
            parsed.push(v);
        }
        api.map.setCustomEnvColor(Math.trunc(eid), parsed[0], parsed[1], parsed[2], parsed[3] ?? 255);
        return null;
    });
    // getCustomEnvColor(envID) → r, g, b, a (4 return values), or nil if
    // the envID has no override. The Lua wrapper unpacks the JS array.
    lua.global.set('__getCustomEnvColor', (envId: unknown) => {
        const c = api.map.getCustomEnvColor(int(envId));
        return c ? [c.r, c.g, c.b, c.a] : null;
    });
    // Mudlet getCustomEnvColorTable() → { [envID] = {r, g, b, a} } with
    // 1-indexed inner arrays. The raw JS bridge returns plain objects; the
    // Bridge.lua wrapper rebuilds the inner tables 1-indexed and re-keys by
    // numeric envID.
    lua.global.set('__getCustomEnvColorTable',
        () => api.map.getCustomEnvColorTable());
    // Mudlet removeCustomEnvColor(envID). Drops the override; the renderer
    // falls back to the built-in env palette.
    lua.global.set('removeCustomEnvColor', (envId: unknown) => {
        const id = int(envId);
        if (!Number.isFinite(id)) return false;
        return api.map.removeCustomEnvColor(Math.trunc(id));
    });
    // Mudlet unsetCustomEnvColor(envID) → true, or the refusal's message for
    // Bridge.lua to return as (nil, msg): one of the 16 default colours, no
    // custom colour, or a colour a room is still drawn in.
    lua.global.set('__unsetCustomEnvColor', (envId: unknown) =>
        api.map.unsetCustomEnvColor(Math.trunc(int(envId))) ?? true);
    // Mudlet getMapEnvColor(envID) → r, g, b, a, defined — the colour the
    // mapper draws the environment's rooms in. Bridge.lua unpacks the array.
    lua.global.set('__getMapEnvColor', (envId: unknown) =>
        api.map.getMapEnvColor(Math.trunc(int(envId))));
    // Mudlet setRoomCharColor(roomID, r, g, b [, a]). Sets the per-room
    // colour for the symbol painted by the renderer. (false, errMsg) when
    // the room is missing.
    lua.global.set('setRoomCharColor', (roomId: unknown, r: unknown, g: unknown, b: unknown, a?: unknown) => {
        const id = int(roomId);
        if (!Number.isFinite(id)) return false;
        const rr = Math.max(0, Math.min(255, Number(r) || 0));
        const gg = Math.max(0, Math.min(255, Number(g) || 0));
        const bb = Math.max(0, Math.min(255, Number(b) || 0));
        const aa = a == null ? 255 : Math.max(0, Math.min(255, Number(a) || 0));
        return api.map.setRoomCharColor(Math.trunc(id), rr, gg, bb, aa);
    });
    // Mudlet getRoomCharColor(roomID) → r, g, b. Three channels, not four: a
    // symbol colour has no alpha in Mudlet, unlike the border colour beside
    // it, which does return one. A room with no colour of its own still
    // answers — 0,0,0 when none was ever set, 255,255,255 once
    // unsetRoomCharColor dropped one — so `local r, g, b = …` followed by
    // arithmetic works. A missing room hands back the refusal message, which
    // Bridge.lua makes (nil, errMsg).
    lua.global.set('__getRoomCharColor', (roomId: unknown) => {
        const id = Math.trunc(int(roomId));
        if (!Number.isFinite(id) || !api.map.roomExists(id)) {
            return `getRoomCharColor: number ${String(roomId)} is not a valid roomID`;
        }
        const c = api.map.getRoomCharColor(id);
        if (c) return [c.r, c.g, c.b];
        return api.map.isRoomCharColorUnset(id) ? [255, 255, 255] : [0, 0, 0];
    });
    // Mudlet setMapBackgroundColor(r, g, b [, a]) / setMapRoomExitsColor(r, g, b).
    // Stored on the profile mapper settings — MapPanel reads from there each
    // render. Each returns the out-of-range message (or nil), which Bridge.lua
    // shapes into Mudlet's (nil, errMsg); the argument TYPE checks are up there
    // too, so what arrives here is already three or four whole numbers.
    lua.global.set('setMapBackgroundColor', (r: number, g: number, b: number, a?: number) =>
        api.setMapBackgroundColor(r, g, b, a ?? 255));
    lua.global.set('__getMapBackgroundColor', () => api.getMapBackgroundColor());
    lua.global.set('setMapRoomExitsColor', (r: number, g: number, b: number) =>
        api.setMapRoomExitsColor(r, g, b));
    lua.global.set('__getMapRoomExitsColor', () => api.getMapRoomExitsColor());
    // Mudlet setDefaultAreaVisible(visible) — TMap::mShowDefaultArea.
    // Desktop changes the default area's visibility only once a mapper shows the
    // map (Host::mapOpen), answering false until then.
    lua.global.set('setDefaultAreaVisible', (visible: boolean) =>
        api.windows.hasMapper() ? api.setDefaultAreaVisible(visible) : false);
    // Mudlet setMapRoomSize(roomSize). The renderer reads this from
    // settings.roomSize (units = map cells; ~0.6 default).
    lua.global.set('setMapRoomSize', (size: unknown) => api.setMapRoomSize(Number(size)));
    // Mudlet getMapRoomSize() — returns the active room-size value.
    lua.global.set('getMapRoomSize', () => api.getMapRoomSize());
    // Mudlet setMapMode("viewing"|"editing") / getMapMode(). Round-trips the
    // mode on MapStore; transitions raise mapModeChangeEvent.
    lua.global.set('setMapMode', (mode: unknown) => {
        const m = String(mode ?? '');
        if (m !== 'viewing' && m !== 'editing') return false;
        return api.map.setMapMode(m);
    });
    lua.global.set('getMapMode', () => api.map.getMapMode());
    api.map.setMapModeListener((mode) => emitEvent('mapModeChangeEvent', [mode]));

    // ── Room highlights ──────────────────────────────────────────────────
    // Mudlet highlightRoom(id, c1R, c1G, c1B, c2R, c2G, c2B, radius, c1A, c2A).
    // Two-color radial gradient with alpha — rendered Mudlet-style by
    // MudletHighlightOverlay. Wasmoon hands regex captures as strings, so
    // every channel goes through channel() for 0..255 validation.
    lua.global.set('highlightRoom', (
        id: unknown,
        r1: unknown, g1: unknown, b1: unknown,
        r2: unknown, g2: unknown, b2: unknown,
        radius: unknown,
        a1?: unknown, a2?: unknown,
    ) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return false;
        const c1r = channel(r1), c1g = channel(g1), c1b = channel(b1);
        const c2r = channel(r2), c2g = channel(g2), c2b = channel(b2);
        if (c1r === null || c1g === null || c1b === null) return false;
        if (c2r === null || c2g === null || c2b === null) return false;
        const rad = Number(radius);
        if (!Number.isFinite(rad)) return false;
        const c1a = a1 === undefined ? 255 : channel(a1);
        const c2a = a2 === undefined ? 255 : channel(a2);
        if (c1a === null || c2a === null) return false;
        return api.map.highlightRoom(
            Math.trunc(rid),
            c1r, c1g, c1b, c2r, c2g, c2b,
            rad, c1a, c2a,
        );
    });
    lua.global.set('unHighlightRoom', (id: unknown) => {
        const rid = int(id);
        if (!Number.isFinite(rid)) return false;
        return api.map.unHighlightRoom(Math.trunc(rid));
    });

    // ── Areas ─────────────────────────────────────────────────────────────
    // Mudlet addAreaName / setAreaName return (false, errMsg) on duplicate
    // or empty inputs; MapStore packs failures as { ok:false, err } and a
    // Bridge.lua wrapper turns those into a Lua multi-return.
    lua.global.set('__addAreaName', (name: unknown) => {
        const r = api.map.addAreaName(String(name ?? ''));
        if (typeof r === 'number') return r;
        return { ok: false, err: r.err };
    });
    // deleteArea(areaID|areaName) — accept either form; the refusal message
    // (or null on success) is shaped into (nil, errMsg) by Bridge.lua.
    lua.global.set('__deleteArea', (a: unknown) =>
        api.map.deleteArea(idOrName(a)));

    // ── Nested areas (Bridge.lua checks the arguments and raises the events) ──
    // setAreaParent answers a result code; Bridge.lua words the refusals as
    // TLuaInterpreter::setAreaParent does and raises sysAreaParentChanged.
    lua.global.set('__setAreaParent', (areaId: unknown, parentId: unknown) => {
        const r = api.map.setAreaParent(int(areaId), parentId == null ? null : int(parentId));
        return r.result === 'changed' ? { result: r.result, oldParent: r.oldParent ?? undefined } : { result: r.result };
    });
    lua.global.set('__getAreaParent', (areaId: unknown) => {
        const id = int(areaId);
        if (!api.map.hasAreaName(id)) return false;
        return api.map.getAreaParent(id) ?? undefined;
    });
    lua.global.set('__areaExists', (areaId: unknown) => api.map.hasAreaName(int(areaId)));
    lua.global.set('__getAreaChildren', (areaId: unknown, recursive: unknown) =>
        api.map.getAreaChildren(areaId == null ? null : int(areaId), recursive === true));
    lua.global.set('__takeAreaReparent', () => {
        const r = api.map.takeAreaReparent();
        if (!r) return undefined;
        return { areaId: r.areaId, parentId: r.parentId ?? undefined, children: r.children, generation: r.generation };
    });
    lua.global.set('__mapGeneration', () => api.map.mapGeneration);
    lua.global.set('getAreaTable',   ()                        => api.map.getAreaTable());
    // Mudlet getAreaTableSwap() → { [areaID] = name }. JS hands back an
    // object whose numeric ids cross the bridge as stringified keys;
    // Bridge.lua re-keys them to integers (same dance as getMapLabels).
    lua.global.set('__getAreaTableSwap', ()                    => api.map.getAreaTableSwap());
    // ── Area user data ────────────────────────────────────────────────────
    // Mudlet getAreaUserData distinguishes a missing area from a missing
    // key; the raw entry point reports which case applied so Bridge.lua can
    // shape Mudlet's (false, errMsg) multi-return.
    lua.global.set('__getAreaUserData', (id: unknown, k: unknown) => {
        const aid = int(id);
        const key = String(k ?? '');
        if (!Number.isFinite(aid) || !api.map.hasArea(aid)) {
            return { miss: 'area', id: aid };
        }
        const v = api.map.getAreaUserData(aid, key);
        return v === undefined ? { miss: 'key', key } : { value: v };
    });
    lua.global.set('setAreaUserData', (id: unknown, k: unknown, v: unknown) =>
        api.map.setAreaUserData(int(id), String(k ?? ''), String(v ?? '')));
    // getAllAreaUserData(id) → { key = value }, or (false, errMsg) when the
    // area is missing (JS hands back `null` for the miss).
    lua.global.set('__getAllAreaUserData', (id: unknown) => {
        const aid = int(id);
        if (!Number.isFinite(aid)) return null;
        return api.map.getAllAreaUserData(aid) ?? null;
    });
    // clearAreaUserData(id) / clearAreaUserDataItem(id, key) → bool, or
    // (false, errMsg) when the area is missing (JS `null`).
    lua.global.set('__clearAreaUserData', (id: unknown) => {
        const aid = int(id);
        if (!Number.isFinite(aid)) return null;
        return api.map.clearAreaUserData(aid) ?? null;
    });
    lua.global.set('__clearAreaUserDataItem', (id: unknown, k: unknown) => {
        const aid = int(id);
        if (!Number.isFinite(aid)) return null;
        return api.map.clearAreaUserDataItem(aid, String(k ?? '')) ?? null;
    });
    // ── Grid mode ─────────────────────────────────────────────────────────
    // getGridMode(id) → bool, or (false, errMsg) when the area is missing
    // (JS `null`). setGridMode(id, bool) → bool (false when area missing).
    lua.global.set('__getGridMode', (id: unknown) => {
        const aid = int(id);
        if (!Number.isFinite(aid)) return null;
        return api.map.getGridMode(aid) ?? null;
    });
    lua.global.set('setGridMode', (id: unknown, b: unknown) =>
        api.map.setGridMode(int(id), !!b));
    // Existence probe for the Bridge.lua argument guards, which only need to
    // know whether an areaID resolves before calling through.
    lua.global.set('__areaExists', (id: unknown) => {
        const aid = int(id);
        return Number.isFinite(aid) && api.map.hasArea(Math.trunc(aid));
    });
    // getRoomAreaName is bidirectional: number → name string, name → number.
    // Returns false when the input cannot be resolved (matches the
    // existing convention; Mudlet returns nil/false on miss).
    lua.global.set('getRoomAreaName', (a: unknown) => {
        const v = api.map.getRoomAreaName(idOrName(a));
        return v ?? false;
    });
    lua.global.set('__setAreaName', (a: unknown, n: unknown) => {
        const r = api.map.setAreaName(idOrName(a), String(n ?? ''));
        if (r === true) return true;
        return { ok: false, err: typeof r === 'object' ? r.err : 'setAreaName: failed' };
    });
    // Raw-marshalled (issue #2): getAreaRooms → 0-indexed array of room ids
    // (getAreaRooms1 reindexes to 1-based); getRooms → { [roomId] = name }
    // with string keys, both identical to the generic path.
    registerRawGlobal('getAreaRooms', (L) => {
        const areaId = lua.global.luaApi.lua_tointeger(L, 1);
        pushJsValue(L, api.map.getAreaRooms(areaId));
        return 1;
    });
    // getRooms → { [roomId] = name }. Mudlet keys this by INTEGER room id
    // (its map is a QMap<int,...>); the generic pushValue path stringified
    // the keys, so build the table with integer keys directly here to match
    // real Mudlet (room ids are genuine integers — unlike GMCP/MSDP object
    // keys, which Mudlet's parseJSON keeps as strings).
    //
    // The table starts empty and takes its rooms one at a time, in the order
    // the room map is walked, as desktop's does: `#` on a table with holes
    // depends on how Lua split it between its array and hash parts, and
    // scripts test a map for rooms with it. Sizing the hash up front put every
    // id there, so `#getRooms()` was 0 on any map without a room 1.
    registerRawGlobal('getRooms', (L) => {
        const luaApi = lua.global.luaApi;
        luaApi.lua_checkstack(L, 4);
        luaApi.lua_createtable(L, 0, 0);
        for (const [id, name] of api.map.getRoomNamesInOrder()) {
            luaApi.lua_pushstring(L, name);
            luaApi.lua_rawseti(L, -2, id);
        }
        return 1;
    });
    // Mudlet getMapLabels(areaID) → { [labelID] = labelText }. Bridge.lua
    // re-keys via tonumber since wasmoon hands object keys across as
    // numeric strings; Mudlet scripts expect to index by integer label id.
    lua.global.set('__getMapLabels', (areaId: unknown) =>
        api.map.getMapLabels(int(areaId)));
    // Mudlet getMapLabel(areaID, labelID|labelText) — overloaded by arg-2
    // type. JS returns a discriminated result ({ok:false,err}/{ok:true,single|multi});
    // Bridge.lua rebuilds the final shape — flat properties for the by-id
    // form, {[id]=props,...} for by-text — and translates errors into
    // Mudlet's (false, errMsg) multi-return.
    lua.global.set('__getMapLabel', (areaId: unknown, key: unknown) =>
        api.map.getMapLabel(int(areaId), typeof key === 'number' ? key : String(key ?? '')));
    // Mudlet createMapLabel(areaID, text, x, y, z, fgR,fgG,fgB, bgR,bgG,bgB,
    // zoom, fontSize, showOnTop, noScaling, fontName, fgTransparency,
    // bgTransparency, temporary, outlineR,outlineG,outlineB). Bridge.lua has
    // already applied Mudlet's arg-count gating and type checks, so anything
    // still nil here is genuinely "not supplied" and MapStore fills the default.
    // → new labelID, or -1 for a missing area / empty text.
    lua.global.set('__createMapLabel', (
        areaId: unknown, text: unknown,
        x: unknown, y: unknown, z: unknown,
        fgR: unknown, fgG: unknown, fgB: unknown,
        bgR: unknown, bgG: unknown, bgB: unknown,
        zoom?: unknown, fontSize?: unknown, showOnTop?: unknown, noScaling?: unknown,
        fontName?: unknown, fgAlpha?: unknown, bgAlpha?: unknown, temporary?: unknown,
        olR?: unknown, olG?: unknown, olB?: unknown,
    ) => api.map.createMapLabel(
        int(areaId), String(text ?? ''),
        Number(x) || 0, Number(y) || 0, Number(z) || 0,
        Number(fgR) || 0, Number(fgG) || 0, Number(fgB) || 0,
        Number(bgR) || 0, Number(bgG) || 0, Number(bgB) || 0,
        {
            zoom: opt(zoom), fontSize: opt(fontSize),
            showOnTop: showOnTop == null ? undefined : !!showOnTop,
            noScaling: noScaling == null ? undefined : !!noScaling,
            fontName: fontName == null ? undefined : String(fontName),
            fgAlpha: opt(fgAlpha), bgAlpha: opt(bgAlpha),
            temporary: temporary == null ? undefined : !!temporary,
            // All three arrive together or not at all (Mudlet requires the
            // triple), so one being present is enough to build the colour.
            outline: olR == null ? undefined
                : { r: Number(olR) || 0, g: Number(olG) || 0, b: Number(olB) || 0 },
        },
    ));
    // Mudlet createMapImageLabel(areaID, imagePath, x, y, z, w, h, zoom,
    // showOnTop [, temporary]). → new labelID or -1.
    //
    // Desktop reads the image when the label is made and keeps the picture,
    // not the path (TMap::createMapImageLabel paints it into the label's
    // pixmap), so getMapLabel, saveMap and saveJsonMap all carry image data.
    // See imageLabelPixmap for which images are ready at once and which the
    // browser finishes decoding a moment later.
    lua.global.set('__createMapImageLabel', (
        areaId: unknown, imagePath: unknown,
        x: unknown, y: unknown, z: unknown,
        w: unknown, h: unknown, zoom?: unknown,
        showOnTop?: unknown, temporary?: unknown,
    ) => {
        const area = int(areaId);
        const path = String(imagePath ?? '');
        const width = Number(w) || 0;
        const height = Number(h) || 0;
        // An unknown area is -1 whatever the image (TMap::createMapImageLabel
        // looks for the area first).
        if (!api.map.hasArea(area)) return -1;
        // A /lua/ path (the spec corpus's image fixtures) is read-only builtin
        // data, not a profile file — loadMap reads it the same way.
        let bytes: Uint8Array | null = path !== '' ? readBuiltinBytes(path) : null;
        if (!bytes && vfs && path !== '') {
            try { bytes = vfs.readBinaryFile(path); } catch { bytes = null; }
        }
        // Desktop refuses an image its QPixmap cannot load — missing, empty or
        // not an image at all. Decoding is asynchronous here, so the file's
        // signature stands in for that test.
        if (!bytes || !isReadableImage(bytes)) return `image file '${path}' could not be read`;
        const { pixmap, pending } = imageLabelPixmap(bytes, width, height, Number(zoom) || 0);
        const id = api.map.createMapImageLabel(
            area, pixmap,
            Number(x) || 0, Number(y) || 0, Number(z) || 0,
            width, height,
            !!showOnTop,
            !!temporary,
        );
        if (id >= 0 && pending) {
            void pending.then(drawn => {
                if (drawn) api.map.replaceLabelPixmap(area, id, pixmap, drawn);
            });
        }
        return id;
    });
    // Mudlet deleteMapLabel(areaID, labelID) → true, or (nil, errMsg) naming
    // what it could not find. Hands back that refusal or null; Bridge.lua
    // shapes it.
    lua.global.set('__deleteMapLabel', (areaId: unknown, labelId: unknown) => {
        const area = int(areaId), label = int(labelId);
        if (label < 0) return `labelID ${label} is invalid, it must be zero or greater`;
        if (!api.map.hasArea(area)) return `areaID ${area} does not exist`;
        if (!api.map.deleteMapLabel(area, label)) return `labelID ${label} does not exist in area with areaID ${area}`;
        return null;
    });
    // Mudlet auditAreas() — repair area/room membership consistency. Returns
    // a summary; Bridge.lua 1-indexes the orphanRooms/danglingRefs arrays.
    lua.global.set('__auditAreas', () => api.map.auditAreas());
}

