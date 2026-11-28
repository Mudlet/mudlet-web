import { strFromU8 } from 'fflate';
import { useAppStore } from '../storage/appStore';
import { ProfileVFS } from '../scripting/vfs/ProfileVFS';
import { saveProfileData } from '../storage/profileVfsData';
import { saveMap } from '../storage/mapStorage';
import { saveFolderHandle } from '../scripting/vfs/folderHandleStore';
import { parseMudletProfile, type MudletProfileIdentity } from './mudletHost';
import { buildMudletProfileBundle, type MudletProfileBundle } from './mudletProfileImport';
import { CONNECTION_SIDECAR_PATH, LEGACY_CONNECTION_SIDECAR_PATH, RETAINED_HOST_PATH, SIDECAR_FLAGS, SIDECAR_TEXTS, type ConnectionSidecar } from './mudletProfileExport';
import type { MudConnection } from '../storage/schema';
import { describeThrown } from '../utils/describeThrown';

// Apply a parsed Mudlet profile bundle (see mudletProfileImport.ts) as a NEW
// native Mudlet Web profile: create the connection, provision its VFS (copy map +
// loose files), and seed its store slices (settings, automation, variables).
// This is a one-time copy — Mudlet Web owns the result; the original Mudlet folder is
// never touched and there is no write-back. (Live "link" mode, where the Mudlet
// XML stays the source of truth, is a separate feature.)

/** The per-connection store slices a bundle maps to. Pure — no side effects, so
 *  it's unit-testable; `importMudletProfile` applies it. Automation is imported
 *  profile-owned (as authored in Mudlet), not package-tagged. */
export function bundleToConnectionData(bundle: MudletProfileBundle, installedAt: string, profilePath?: string) {
    const a = bundle.profile.automation;
    const vars = bundle.profile.variables.variables;
    return {
        scripts: a.scripts,
        aliases: a.aliases,
        triggers: a.triggers,
        timers: a.timers,
        keybindings: a.keys,
        buttons: a.buttons,
        // Register the profile's installed packages so package managers (mpkg)
        // and getPackageInfo see them as installed. Stamp the install time here
        // (the bundle leaves it empty to stay pure/deterministic).
        // A folded-in module's paths are relative to the profile root until
        // here, where the new profile's VFS location is known.
        packages: bundle.packages.map(p => {
            const out = p.installedAt ? { ...p } : { ...p, installedAt };
            if (profilePath && out.xmlVfsPath && !out.xmlVfsPath.startsWith('/')) out.xmlVfsPath = `${profilePath}/${out.xmlVfsPath}`;
            if (profilePath && out.sourcePath && !out.sourcePath.startsWith('/')) out.sourcePath = `${profilePath}/${out.sourcePath}`;
            return out;
        }),
        profile: bundle.profile.settings,
        // Every saved variable in the imported <VariablePackage> seeds the
        // save-list; its current value is restored into _G on first open.
        variables: { saveList: vars.map(v => v.name), values: vars, hidden: bundle.profile.variables.hidden },
    };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Read one of the single-value files desktop keeps beside `current/`.
 * `MudletApp::writeProfileData` streams a QString through QDataStream: a
 * big-endian byte count (0xFFFFFFFF for a null string), then UTF-16BE. Anything
 * not shaped like that is taken as plain text, as a hand-made file would be.
 */
export function decodeProfileDataItem(raw: Uint8Array): string {
    if (raw.length >= 4) {
        const size = ((raw[0] << 24) | (raw[1] << 16) | (raw[2] << 8) | raw[3]) >>> 0;
        if (size === 0xffffffff && raw.length === 4) return '';
        if (size % 2 === 0 && raw.length === 4 + size) {
            let out = '';
            for (let i = 4; i < raw.length; i += 2) out += String.fromCharCode((raw[i] << 8) | raw[i + 1]);
            return out;
        }
    }
    return strFromU8(raw);
}

/** A profile data item's text, trimmed; undefined when the file is absent. */
function profileDataFile(bundle: MudletProfileBundle, item: string): string | undefined {
    const raw = bundle.files[item];
    return raw ? decodeProfileDataItem(raw).trim() : undefined;
}

/** Desktop stores its connection checkboxes as `Qt::CheckState` numbers. */
const QT_CHECKED = '2';

/** An `ssl_tsl` file as on/off, or undefined when it holds no check state. */
function sslTslState(text: string | undefined): boolean | undefined {
    return text && /^\d+$/.test(text) ? text === QT_CHECKED : undefined;
}

/** The TLS half of a desktop connection, set fields only. The connection
 *  dialog writes `ssl_tsl` the moment its box changes and desktop dials with
 *  it, so it is newer than the save's attribute, which only fills in for it. */
function tlsFromIdentity(identity: MudletProfileIdentity, sslTslFile?: string): Partial<MudConnection> {
    const out: Partial<MudConnection> = {};
    if (sslTslState(sslTslFile) ?? identity.tls) out.tls = true;
    if (identity.sslIgnoreExpired) out.sslIgnoreExpired = true;
    if (identity.sslIgnoreSelfSigned) out.sslIgnoreSelfSigned = true;
    if (identity.sslIgnoreAll) out.sslIgnoreAll = true;
    return out;
}

/** Which desktop file, or `<Host>` attribute, holds each setting a sidecar may
 *  also carry. */
const SIDECAR_FLAG_SOURCE: Record<typeof SIDECAR_FLAGS[number], string> = {
    autoReconnect: 'autologin',
    reconnectOnDrop: 'autoreconnect',
    tls: 'ssl_tsl',
    sslIgnoreExpired: 'sslIgnoreExpired',
    sslIgnoreSelfSigned: 'sslIgnoreSelfSigned',
    sslIgnoreAll: 'sslIgnoreAll',
};
const SIDECAR_TEXT_SOURCE: Record<typeof SIDECAR_TEXTS[number], string> = {
    charLoginAccount: 'login',
    description: 'description',
};

/**
 * The connection record for an imported bundle.
 *
 * Desktop's Connect dialog keeps each field in a file of its own beside
 * `current/` (see {@link decodeProfileDataItem}), and dials what they hold: the
 * address (`url`, `port`), the character name (`login`), the profile's
 * `description`, TLS (`ssl_tsl`) and the two checkboxes — `autologin` (open
 * connected) and `autoreconnect` (redial a dropped connection). The save's
 * `<Host>` fills in where a file is missing. The password is not among them:
 * desktop keeps it in the system keychain. Mudlet for Android edits the same
 * files.
 *
 * A profile exported from Mudlet Web also carries `.mudlet/connection.json`,
 * for what desktop's folder can't express — websocket mode and its ws(s):// URL,
 * the per-profile proxy override. The profile may have been changed on desktop
 * or Android since, so the sidecar only fills what the files and the save leave
 * unsaid: websocket mode holds while the `url` file is empty. An earlier
 * export's sidecar holds the rest too, and outranks any file not changed since
 * it was written. Unknown/aliased sidecar values are ignored field by field,
 * so a hand-edited file can't produce a broken profile.
 */
export function bundleToConnectionRecord(bundle: MudletProfileBundle): Omit<MudConnection, 'id'> {
    const identity = bundle.profile.connection;
    const file = (item: string) => profileDataFile(bundle, item);
    const url = file('url');
    const port = Number(file('port') || NaN);
    const base: Omit<MudConnection, 'id'> = {
        name: bundle.name,
        mode: 'mud',
        host: url || bundle.host || '',
        port: Number.isInteger(port) && port > 0 && port < 65536 ? port : bundle.port ?? 23,
        // The imported profile's package set is authoritative — see
        // ensureDefaultPackages: no stock defaults are added to a Mudlet-imported
        // profile that doesn't already carry them.
        mudletImported: true,
    };
    const sslTsl = file('ssl_tsl');
    Object.assign(base, tlsFromIdentity(identity, sslTsl));
    const login = file('login');
    if (login) base.charLoginAccount = login;
    const description = file('description');
    if (description) base.description = description;
    if (file('autologin') === QT_CHECKED) base.autoReconnect = true;
    if (file('autoreconnect') === QT_CHECKED) base.reconnectOnDrop = true;
    const sidecarPath = bundle.files[CONNECTION_SIDECAR_PATH] ? CONNECTION_SIDECAR_PATH : LEGACY_CONNECTION_SIDECAR_PATH;
    const raw = bundle.files[sidecarPath];
    if (!raw) return base;
    let side: ConnectionSidecar;
    try {
        side = JSON.parse(strFromU8(raw)) as ConnectionSidecar;
    } catch {
        return base;
    }
    if (!side || typeof side !== 'object') return base;
    // An earlier export wrote this sidecar from the live settings, but copied
    // the connection files out of the VFS as a desktop import had left them, so
    // a file outranks it only once desktop or Android has changed it since
    const legacy = (['host', 'port', ...SIDECAR_FLAGS, ...SIDECAR_TEXTS] as string[]).some(key => key in side);
    const sidecarTime = bundle.fileMtimes?.[sidecarPath];
    const current = (item: string) => {
        if (!legacy) return file(item);
        const time = bundle.fileMtimes?.[item];
        return time !== undefined && sidecarTime !== undefined && time > sidecarTime ? file(item) : undefined;
    };
    const said = (source: string) => {
        if (source === 'ssl_tsl') return sslTslState(current('ssl_tsl')) !== undefined || identity.tls !== undefined;
        if (source in identity) return identity[source as keyof MudletProfileIdentity] !== undefined;
        return current(source) !== undefined;
    };
    const out = { ...base };
    if (side.mode === 'websocket' && !current('url')) out.mode = 'websocket';
    if (typeof side.url === 'string') out.url = side.url;
    if (typeof side.host === 'string' && current('url') === undefined) out.host = side.host;
    if (typeof side.port === 'number' && Number.isFinite(side.port) && current('port') === undefined) out.port = side.port;
    if (typeof side.proxyUrl === 'string') out.proxyUrl = side.proxyUrl;
    for (const flag of SIDECAR_FLAGS) {
        if (said(SIDECAR_FLAG_SOURCE[flag])) continue;
        if (side[flag] === true) out[flag] = true;
        else if (side[flag] === false) delete out[flag];
    }
    for (const text of SIDECAR_TEXTS) {
        if (typeof side[text] !== 'string' || said(SIDECAR_TEXT_SOURCE[text])) continue;
        if (side[text]) out[text] = side[text];
        else delete out[text];
    }
    // A websocket profile's address lives in `url`; <Host><url> held it only so
    // the XML stayed valid, and as `host` it would read as a telnet hostname.
    if (out.mode === 'websocket') {
        if (!out.url && base.host) out.url = base.host;
        delete out.host;
    }
    return out;
}

/**
 * Create a new Mudlet Web profile from a Mudlet profile bundle. Returns the new
 * connection id. The profile opens offline like any other; its data is durable
 * in the new VFS (`.mudlet/profile.json`) and map store before this resolves.
 *
 * Anything that could not be carried over is appended to `bundle.warnings` for
 * the caller to show — a copy that quietly loses a package's files or the map
 * still "succeeds", so the console warnings below are not a surface any user
 * ever looks at (issue #45).
 */
export async function importMudletProfile(bundle: MudletProfileBundle): Promise<string> {
    const connectionId = useAppStore.getState().addConnection(bundleToConnectionRecord(bundle));

    const vfs = await ProfileVFS.mount(connectionId);
    try {
        // Copy the profile-root files (packages, fonts, sounds, …) verbatim.
        for (const [rel, bytes] of Object.entries(bundle.files)) {
            try {
                vfs.writeBinaryFile(rel, bytes);
            } catch (err) {
                console.warn('[importMudletProfile] failed to write', rel, err);
                bundle.warnings.push(`Could not copy "${rel}" into the profile: ${describeThrown(err)}`);
            }
        }
        // Retain the original <Host>. ProfileSettings models about a third of
        // it; without this the rest is gone the moment the import finishes, and
        // an export would rebuild the profile's <Host> from a bare skeleton.
        // Written after the loose files so a stale copy inside an imported tree
        // can't win over the save we actually parsed.
        if (bundle.hostPackageXml) {
            try {
                vfs.writeFile(RETAINED_HOST_PATH, bundle.hostPackageXml);
            } catch (err) {
                console.warn('[importMudletProfile] failed to retain <Host>', err);
            }
        }
        // Seed the store, then flush it to the profile's .mudlet/profile.json so
        // it's durable for when the user opens the profile (which re-hydrates
        // from that file). Hydrating a non-active connection doesn't disturb any
        // open session — its subscription keys on its own connection id.
        useAppStore.getState().hydrateConnectionData(connectionId, bundleToConnectionData(bundle, new Date().toISOString(), vfs.profilePath));
        saveProfileData(vfs, connectionId);
        await vfs.flush();
    } finally {
        vfs.unmount();
    }

    if (bundle.mapBytes) {
        try {
            await saveMap(connectionId, toArrayBuffer(bundle.mapBytes));
        } catch (err) {
            console.warn('[importMudletProfile] map save failed', err);
            bundle.warnings.push(`The profile's map could not be saved: ${describeThrown(err)}`);
        }
    }

    return connectionId;
}

/** Recursively read a picked directory into {path -> bytes} + {path -> mtime}
 *  maps for buildMudletProfileBundle. The directory's own name isn't included in
 *  the keys, so a picked profile folder yields `current/…`, `map/…` at the root.
 *  The mtimes let the bundle pick the most-recently-saved XML the way Mudlet does. */
export async function readDirectoryHandle(
    root: FileSystemDirectoryHandle,
): Promise<{ files: Record<string, Uint8Array>; mtimes: Record<string, number> }> {
    const files: Record<string, Uint8Array> = {};
    const mtimes: Record<string, number> = {};
    interface DirEntries { entries(): AsyncIterable<[string, FileSystemHandle]>; }
    async function recurse(dir: FileSystemDirectoryHandle, prefix: string): Promise<void> {
        for await (const [name, handle] of (dir as unknown as DirEntries).entries()) {
            const rel = prefix ? `${prefix}/${name}` : name;
            if (handle.kind === 'directory') {
                await recurse(handle as FileSystemDirectoryHandle, rel);
            } else {
                const file = await (handle as FileSystemFileHandle).getFile();
                files[rel] = new Uint8Array(await file.arrayBuffer());
                mtimes[rel] = file.lastModified;
            }
        }
    }
    await recurse(root, '');
    return { files, mtimes };
}

/** Build a bundle from a picked directory handle (mtime-aware newest-save pick). */
export async function bundleFromDirectory(dir: FileSystemDirectoryHandle): Promise<MudletProfileBundle> {
    const { files, mtimes } = await readDirectoryHandle(dir);
    return buildMudletProfileBundle(files, dir.name || 'Imported profile', mtimes);
}

/** Import a Mudlet profile from a picked directory handle (no unresolved-module
 *  handling — callers that need the upload/remove flow should use bundleFromDirectory
 *  + resolveModulesFromTree first). */
export async function importMudletProfileFromDirectory(dir: FileSystemDirectoryHandle): Promise<string> {
    return importMudletProfile(await bundleFromDirectory(dir));
}

// ── link mode ────────────────────────────────────────────────────────────────

/** The newest file (by lastModified) in a subdirectory of `dir` matching `pred`. */
async function newestFileIn(
    dir: FileSystemDirectoryHandle,
    sub: string,
    pred: (name: string) => boolean,
): Promise<File | null> {
    let handle: FileSystemDirectoryHandle;
    try {
        handle = await dir.getDirectoryHandle(sub);
    } catch {
        return null;
    }
    interface DirEntries { entries(): AsyncIterable<[string, FileSystemHandle]>; }
    let newest: File | null = null;
    for await (const [name, h] of (handle as unknown as DirEntries).entries()) {
        if (h.kind !== 'file' || !pred(name)) continue;
        const file = await (h as FileSystemFileHandle).getFile();
        if (!newest || file.lastModified > newest.lastModified) newest = file;
    }
    return newest;
}

/**
 * Link a Mudlet profile *directory* as a new Mudlet Web profile (Link mode): the
 * folder stays the source of truth — its `current/*.xml` is re-read on every
 * open — rather than being copied in. Reads the connection identity from the
 * newest save, registers the connection, persists the folder handle so the VFS
 * mounts it, and copies the current map. Returns the new connection id.
 */
export async function linkMudletFolder(dir: FileSystemDirectoryHandle): Promise<string> {
    const xmlFile = await newestFileIn(dir, 'current', n => n.toLowerCase().endsWith('.xml'));
    if (!xmlFile) throw new Error('Not a Mudlet profile: no current/*.xml found in the selected folder');
    const profile = parseMudletProfile(await xmlFile.text());

    const connectionId = useAppStore.getState().addConnection({
        name: profile.connection.name || dir.name || 'Linked profile',
        mode: 'mud',
        host: profile.connection.host ?? '',
        port: profile.connection.port ?? 23,
        ...tlsFromIdentity(profile.connection),
        mudletLinked: true,
    });

    // Persist the handle so ProfileVFS mounts the folder on open (the page already
    // holds readwrite permission from the picker gesture).
    await saveFolderHandle(connectionId, dir);

    const mapFile = await newestFileIn(dir, 'map', () => true);
    if (mapFile) {
        try {
            await saveMap(connectionId, await mapFile.arrayBuffer());
        } catch (err) {
            console.warn('[linkMudletFolder] map copy failed', err);
        }
    }

    return connectionId;
}
