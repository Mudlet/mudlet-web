import type { ProfileVFS } from '../scripting/vfs/ProfileVFS';
import { useAppStore } from '../storage/appStore';
import { getBrand } from '../branding';
import { installPackageFromBytes } from './packageInstaller';
import { findBundledGame, gameOwnUi } from '../mud/games/bundledGames';
// `./defaults/` is a vendored mirror of Mudlet's `src/packages/` — every package
// it preinstalls, one directory each, holding the `.mpackage` archive and the
// sources it was built from (see scripts/sync-mudlet-lua.mjs). Vendoring is not
// preinstalling: what a profile actually gets is decided below, and only the
// archives imported here reach a build at all.
//
// These imports stay external in the library build (vite.lib.config.ts matches
// `/import/defaults/`) and ship in dist-lib, so the consumer's Vite emits them as
// real assets — lib mode would otherwise inline each as a base64 data URI, and
// mudlet-mapper.xml alone is ~490 kB. scripts/copy-lib-assets.mjs puts them there.
import runLuaCodeUrl from './defaults/run-lua-code/run-lua-code.mpackage?url';
import genericMapperUrl from './defaults/generic_mapper/generic_mapper.mpackage?url';
// Mudlet's starter interface.
import baseUiUrl from './defaults/mudlet-base-ui/mudlet-base-ui.mpackage?url';
// The IRE mapper: the one preinstalled package Mudlet doesn't keep in
// `src/packages/` — upstream publishes it as a bare `src/mudlet-mapper.xml`, so
// the sync pulls it in from the repo root and drops it here loose. Plain XML,
// not a zip: the installer parses it into tree nodes and writes nothing to the VFS.
import mudletMapperUrl from './defaults/mudlet-mapper.xml?url';
// Mudlet preinstalls gui-drop as `gui-drop.mpackage`, and so do we. Mudlet Web ran
// off the loose `gui-drop.xml` beside it for a while, because a `.mpackage` is a
// zip the sync script round-trips byte-for-byte and the digit-prefix fix it
// needed couldn't be patched inside one; Mudlet/Mudlet#9628 landed that fix
// upstream, so the archive is back.
import guiDropUrl from './defaults/gui-drop/gui-drop.mpackage?url';
// Mudlet's command-line package manager, preinstalled for every game.
import mpkgUrl from './defaults/mpkg/mpkg.mpackage?url';
// Three small alias packages Mudlet preinstalls for every game.
import echoUrl from './defaults/echo/echo.mpackage?url';
import enableAccessibilityUrl from './defaults/enable-accessibility/enable-accessibility.mpackage?url';
import deleteOldProfilesUrl from './defaults/deleteOldProfiles/deleteOldProfiles.mpackage?url';
// The four game loaders Mudlet preinstalls, each for its own game only.
import cfLoaderUrl from './defaults/CF-loader/CF-loader.mpackage?url';
import icesusLoaderUrl from './defaults/icesus-loader/icesus-loader.mpackage?url';
import mgLoaderUrl from './defaults/mg-loader/mg-loader.mpackage?url';
import medBootstrapUrl from './defaults/MedBootstrap/MedBootstrap.mpackage?url';
import retroBootstrapUrl from './defaults/RetroBootstrap/RetroBootstrap.mpackage?url';

interface DefaultPackage {
    /** Must match the manifest name produced by installPackageFromBytes. */
    name: string;
    /** Filename passed to the installer (drives manifest.name + on-disk dir). */
    filename: string;
    /** Vite-resolved URL to the bundled asset. */
    url: string;
    /** When set, an installed copy with a different manifest version is
     *  reinstalled fresh — how brands ship package updates to players. */
    version?: string;
    /** For a loader that fetches a game's interface and then uninstalls itself:
     *  that interface's package name. A profile that already has it is skipped,
     *  so backfilling the loader into an existing profile can't re-download and
     *  reinstall an interface the player set up by hand. Also keeps a second
     *  mapper out of a profile that already has one. */
    replacedBy?: string;
}

const RUN_LUA_CODE: DefaultPackage = {
    name: 'run-lua-code', filename: 'run-lua-code.mpackage', url: runLuaCodeUrl,
};
/** `` `echo ``/`` `cecho ``/`` `decho ``/`` `hecho `` — feed a line through the
 *  local triggers without the game sending it: the standard way to test a trigger. */
const ECHO: DefaultPackage = {
    name: 'echo', filename: 'echo.mpackage', url: echoUrl,
};
/** `mudlet accessibility on` — sets the screen-reader-friendly preferences. */
const ENABLE_ACCESSIBILITY: DefaultPackage = {
    name: 'enable-accessibility', filename: 'enable-accessibility.mpackage', url: enableAccessibilityUrl,
};
/** `delete old profiles|maps|modules [days]` — prunes the autosave backups a
 *  profile accumulates under its home dir. Mudlet Web writes those into the
 *  profile VFS the same way, and the package only needs `lfs`/`os.remove`. */
const DELETE_OLD_PROFILES: DefaultPackage = {
    name: 'deleteOldProfiles', filename: 'deleteOldProfiles.mpackage', url: deleteOldProfilesUrl,
};
/** Mudlet's IRE/`mmp` mapper. Drives the map from `gmcp.Room.Info` with no setup. */
const MUDLET_MAPPER: DefaultPackage = {
    name: 'mudlet-mapper', filename: 'mudlet-mapper.xml', url: mudletMapperUrl, replacedBy: 'generic_mapper',
};
/** Mudlet's fallback mapper: works anywhere, but needs `map basics` configuring.
 *  `version` is declared so bumping the vendored archive reinstalls it into
 *  profiles that already have the old one — safe because the mapper keeps its
 *  state in `<profile>/map downloads/`, outside the package dir a reinstall wipes. */
const GENERIC_MAPPER: DefaultPackage = {
    name: 'generic_mapper', filename: 'generic_mapper.mpackage', url: genericMapperUrl, version: '2.1.34',
};

/** Mudlet's starter interface: an adjustable dock with the map, tabbed chat and
 *  gauges, built only from what the game actually sends (GMCP/MSDP/prompt
 *  scraping) — nothing appears until there's something to show. `baseui hide`
 *  removes it and is remembered, and it stands aside on its own when a game
 *  pushes a GUI via `Client.GUI`. `version` is declared for the same reason the
 *  mapper's is: so a bumped archive reaches profiles that have the old one. */
const BASE_UI: DefaultPackage = {
    name: 'mudlet-base-ui', filename: 'mudlet-base-ui.mpackage', url: baseUiUrl, version: '1.9.17',
};

/** Drop an image file onto a console and it becomes a Geyser label inside an
 *  Adjustable.Container, positioned where it landed; the package then writes a
 *  `GUIDropManager` script node that recreates it on the next profile open.
 *  Inert until something is actually dropped. `version` is declared for the same
 *  reason the mapper's is — and here it also carries the fixed archive to
 *  profiles still holding the versionless loose-XML install. */
const GUI_DROP: DefaultPackage = {
    name: 'gui-drop', filename: 'gui-drop.mpackage', url: guiDropUrl, version: '1.6',
};

/** Mudlet's package manager: `mpkg install/remove/search/show/list/update`
 *  against the official package repository. It downloads the repository catalog
 *  on load (and every 12h) and installs from it through the normal
 *  `installPackage(url)` path, so everything it does runs on APIs we already
 *  have — the one browser wrinkle is its github.com/raw repository url, which
 *  {@link githubRawUrl} redirects for it.
 *
 *  Deliberately declares no `version`: mpkg upgrades *itself* out of the
 *  repository the moment the published version outruns the installed one. A
 *  declared version would make every profile open see the newer self-installed
 *  copy as a mismatch and reinstall the older vendored archive over it, which
 *  mpkg would then upgrade again — a downgrade loop, once per session, forever. */
const MPKG: DefaultPackage = {
    name: 'mpkg', filename: 'mpkg.mpackage', url: mpkgUrl,
};

/*
 * Game loaders: what a profile gets in place of the starter UI on the games whose
 * catalogue entry says `ownUi: 'bundledLoader'`. The three that download an
 * interface install it on the first connection and then uninstall themselves —
 * which tombstones the loader's name, so it isn't put back on the next open —
 * leaving the game's own package (CFGUI, Icesus, MorgenGrauen) in the list.
 * Downloads go through `downloadFile`, which falls back to the proxy when the
 * host answers no CORS. MedBootstrap stays installed: it installs MedUI through
 * mpkg and upgrades it on later opens. RetroBootstrap stays installed too: on
 * every open it installs retromud-mapper and retromud-gui from the package
 * repository if either is missing.
 */
const CF_LOADER: DefaultPackage = {
    name: 'CF_Loader', filename: 'CF-loader.mpackage', url: cfLoaderUrl, replacedBy: 'CFGUI',
};
const ICESUS_LOADER: DefaultPackage = {
    name: 'icesus-loader', filename: 'icesus-loader.mpackage', url: icesusLoaderUrl, replacedBy: 'Icesus',
};
const MG_LOADER: DefaultPackage = {
    name: 'mg-loader', filename: 'mg-loader.mpackage', url: mgLoaderUrl, replacedBy: 'MorgenGrauen',
};
const MED_BOOTSTRAP: DefaultPackage = {
    name: 'MedBootstrap', filename: 'MedBootstrap.mpackage', url: medBootstrapUrl,
};
const RETRO_BOOTSTRAP: DefaultPackage = {
    name: 'RetroBootstrap', filename: 'RetroBootstrap.mpackage', url: retroBootstrapUrl,
};

/**
 * Each game's loader and the hosts it is installed for — verbatim from the loader
 * rows of `defaultScripts` in mudlet.cpp, MorgenGrauen by every name. Matched
 * exactly (`QStringList::contains` on the lowercased url), not by suffix.
 */
const GAME_LOADERS: { pkg: DefaultPackage; hosts: string[]; bringsMapper?: boolean }[] = [
    { pkg: CF_LOADER, hosts: ['carrionfields.net'] },
    { pkg: ICESUS_LOADER, hosts: ['icesus.org'] },
    { pkg: MG_LOADER, hosts: ['mg.mud.de', 'mud.morgengrauen.info', 'mg.morgengrauen.info', 'morgengrauen.info'] },
    { pkg: MED_BOOTSTRAP, hosts: ['medievia.com'] },
    // HostManager::defaultPackages gives RetroMUD no generic_mapper: the
    // retromud-mapper RetroBootstrap installs would remove it, but only after
    // it had greeted the player.
    { pkg: RETRO_BOOTSTRAP, hosts: ['retromud.org'], bringsMapper: true },
];

/** Whether the game at `host` has a loader that brings its own mapper, so it gets no generic_mapper. */
function loaderBringsMapper(host: string | undefined): boolean {
    if (!host) return false;
    return !!GAME_LOADERS.find(l => l.hosts.includes(host.toLowerCase()))?.bringsMapper;
}

/** The loader Mudlet preinstalls for the game at `host`, if it has one. */
export function gameLoader(host: string | undefined): DefaultPackage | undefined {
    if (!host) return undefined;
    return GAME_LOADERS.find(l => l.hosts.includes(host.toLowerCase()))?.pkg;
}

/**
 * Whether this build is the one that carries Mudlet's spec corpus — Mudlet Web's
 * MUDLET_TEST_MODE, the same `VITE_BUSTED` flag LuaRuntime gates the busted
 * bridge (and its `os.getenv('MUDLET_TEST_MODE')` answer) on.
 *
 * It exists here for one package. Mudlet leaves mpkg off the preinstall list for
 * a profile built under MUDLET_TEST_MODE, and Package_spec asserts that a test
 * profile really does come up without it: mpkg downloads the repository listing
 * on load and, whenever the published version is ahead of the bundled copy,
 * removes and reinstalls *itself* — clearing the editor's tree widgets and
 * writing to the main console partway through whatever is running. A suite that
 * pumps timers to wait on events (waitForEvent) is exactly what that lands in
 * the middle of. Nothing else in this file is conditional on the build.
 */
const TEST_BUILD = !!(import.meta.env as Record<string, unknown>).VITE_BUSTED;

/**
 * Games that get the IRE mapper instead of the generic one — verbatim from the
 * `mudlet-mapper.xml` row of `defaultScripts` in mudlet.cpp.
 */
export const IRE_MAPPER_GAMES = [
    'aetolia.com', 'achaea.com', 'lusternia.com',
    'imperian.com', 'starmourn.com', 'stickmud.com',
];

/**
 * Games whose new profiles start with "fix unnecessary linebreaks" on — verbatim
 * from `Host::setupIreDriverBugfix`. The IRE mapper's list minus stickmud.com:
 * IRE servers start every reply after a GA prompt with a stray newline, and other
 * GA games (StickMUD included) don't.
 */
export const IRE_DRIVER_BUGFIX_GAMES = [
    'achaea.com', 'lusternia.com', 'imperian.com', 'aetolia.com', 'starmourn.com',
];

/**
 * Turn `fixUnnecessaryLinebreaks` on for a profile just created for an IRE game —
 * Mudlet's `Host::setupIreDriverBugfix`, which `loadProfile` calls alongside
 * `setupPreInstallPackages` when it sets up a brand-new profile.
 *
 * Called once, where a profile is created (the connection form, the game list,
 * a brand's managed profile) — not on every open, so a player who turns the fix
 * off keeps it off, and an existing profile is never changed under them. Like
 * desktop it only ever turns the fix on, and it leaves an explicit value alone (a
 * brand's `profileDefaults` may set one). Imported and linked Mudlet profiles
 * bring their own setting and are skipped, as they are for the packages.
 */
export function setupIreDriverBugfix(connectionId: string): void {
    const state = useAppStore.getState();
    const conn = state.connections.find(c => c.id === connectionId);
    if (!conn || conn.mudletImported || conn.mudletLinked) return;
    const host = gameHost(conn);
    if (!host || !IRE_DRIVER_BUGFIX_GAMES.includes(host)) return;
    const config = state.connectionProfile[connectionId]?.config;
    if (config?.fixUnnecessaryLinebreaks !== undefined) return;
    state.patchConnectionProfile(connectionId, { config: { ...config, fixUnnecessaryLinebreaks: true } });
}

/** Every bundled default, whatever the host — for tests and tooling. */
export const ALL_DEFAULTS: DefaultPackage[] = [
    RUN_LUA_CODE, ECHO, ENABLE_ACCESSIBILITY, DELETE_OLD_PROFILES, MUDLET_MAPPER, GENERIC_MAPPER, MPKG, GUI_DROP, BASE_UI,
    ...GAME_LOADERS.map(l => l.pkg)];

/**
 * The stock defaults for a profile on `host`.
 *
 * Mudlet ships these as Qt resources in `src/mudlet.qrc` and installs them on
 * profile open. We mirror that (and `setupPreInstallPackages`'s per-game
 * choices): each file is bundled as a static asset and installed once per
 * profile via the normal package pipeline, so it appears in the package list and
 * the user can uninstall it if they want.
 *
 * Exactly one mapper, always. `centerview()` is the only thing that moves the
 * map view and only a mapper calls it, so a profile with no mapper never follows
 * the player — and two mappers would both fire on the same movement. That holds
 * for the loader games too: Mudlet gives them generic_mapper like everyone else,
 * and the Icesus and MorgenGrauen packages their loaders fetch uninstall it
 * themselves, since each brings a mapper of its own. RetroMUD is the exception,
 * as on desktop: its loader installs the game's mapper itself, so it gets no
 * generic_mapper at all.
 *
 * A game with a bundled loader gets it ({@link gameLoader}), as Mudlet does.
 *
 * The starter UI is the one host-conditional pick: Mudlet skips it for players
 * who aren't new (`experiencedMudletPlayer()` — any profile folder older than
 * six months) because "veterans will have their own layouts already", and for
 * games that install a full interface of their own — it would only fight that
 * interface for the same screen space. Mudlet Web has no profile-age signal to
 * mirror the first, so `createdAt` stands in for it — see {@link isNewProfile}.
 * The second reads the game catalogue's `ownUi` the way `setupPreInstallPackages`
 * does: a game with a bundled loader always brings its interface, while one that
 * sends it by Client.GUI only does when the profile lets that in
 * (`serverGuiAccepted` — the profile's `allowMudPackageInstall`).
 *
 * mpkg is the one *build*-conditional pick, and for the reason Mudlet has:
 * see {@link TEST_BUILD}.
 */
export function stockDefaults(
    host?: string,
    conn?: { createdAt?: string },
    serverGuiAccepted = true,
): DefaultPackage[] {
    const isIreMapperGame = !!host && IRE_MAPPER_GAMES.some(g => g.toLowerCase() === host);
    // run-lua-code, echo, enable-accessibility and deleteOldProfiles are `*` in
    // defaultScripts: every game gets them.
    const packages = [RUN_LUA_CODE, ECHO, ENABLE_ACCESSIBILITY, DELETE_OLD_PROFILES];
    if (isIreMapperGame) packages.push(MUDLET_MAPPER);
    else if (!loaderBringsMapper(host)) packages.push(GENERIC_MAPPER);
    // Every host gets the package manager, except under the spec corpus — see TEST_BUILD.
    if (!TEST_BUILD) packages.push(MPKG);
    packages.push(GUI_DROP);
    const loader = gameLoader(host);
    if (loader) packages.push(loader);
    if (isNewProfile(conn) && !ownUiArrives(host, serverGuiAccepted)) packages.push(BASE_UI);
    return packages;
}

/**
 * Whether the game at `host` will install a full interface of its own — Mudlet's
 * `ownUiArrives` in `setupPreInstallPackages`. A bundled loader always does; a
 * Client.GUI package only arrives if the profile accepts one.
 */
export function ownUiArrives(host: string | undefined, serverGuiAccepted: boolean): boolean {
    if (!host) return false;
    const ownUi = gameOwnUi(host);
    return ownUi === 'bundledLoader' || (ownUi === 'clientGui' && serverGuiAccepted);
}

/**
 * Whether a profile is new enough to be offered the starter UI.
 *
 * `addConnection` stamps `createdAt` on every profile it creates, so a profile
 * without one was made before the field existed — i.e. someone has already been
 * using it, quite possibly with a layout of their own. That's Mudlet Web's stand-in
 * for Mudlet's "no profile folder older than six months" check: it errs the safe
 * way, since dropping a dock, gauges and a chat window onto an established
 * profile is far more disruptive than withholding them from a new one.
 *
 * No profile at all (tooling, a preview, `stockDefaults()` with no argument)
 * counts as new — nothing established is at risk.
 */
export function isNewProfile(conn?: { createdAt?: string }): boolean {
    return !conn || conn.createdAt !== undefined;
}

/** A default or brand package as the install loop sees it. */
export type InstallablePackage = DefaultPackage & { removable?: boolean };

/** A brand `packages` function's input: a fresh array of fresh entries, so a
 *  function that edits what it is handed (`stock.push(...)`, `p.removable = false`)
 *  changes only its own copy — never `ALL_DEFAULTS` or the package constants,
 *  which every later call (one per package row on each render of the package
 *  list, via {@link isPackageRemovable}) would otherwise see. */
function brandInput(stock: readonly DefaultPackage[]): InstallablePackage[] {
    return stock.map(p => ({ ...p }));
}

/** Whether the user may uninstall the named package. Only brand packages
 *  marked `removable: false` are locked; everything else — stock defaults
 *  included — is removable. A brand `packages` function is handed every bundled
 *  default, not one game's pick, so a stock package it locks is caught
 *  whichever host the profile is on. */
export function isPackageRemovable(name: string): boolean {
    const brandPackages = getBrand().packages;
    const packages = typeof brandPackages === 'function' ? brandPackages(brandInput(ALL_DEFAULTS)) : brandPackages;
    return packages?.find(p => p.name === name)?.removable !== false;
}

/**
 * The packages to preinstall into a profile.
 *
 * A brand's list is exact and replaces the stock defaults rather than adding to
 * them — `[]` preinstalls nothing, and a brand shipping its own mapper simply
 * doesn't list ours. A brand function is handed this game's stock defaults and
 * returns the exact list. Unset means no opinion: the stock defaults for this
 * game.
 */
export function resolveDefaultPackages(
    brandPackages: InstallablePackage[] | ((stock: InstallablePackage[]) => InstallablePackage[]) | undefined,
    host?: string,
    conn?: { createdAt?: string },
    serverGuiAccepted = true,
): InstallablePackage[] {
    if (typeof brandPackages === 'function') return brandPackages(brandInput(stockDefaults(host, conn, serverGuiAccepted)));
    return brandPackages ?? stockDefaults(host, conn, serverGuiAccepted);
}

/** The host a connection dials, as the game lists spell it: lowercased, and for a
 *  websocket URL without a leading `www.`, since that address is on the game's web
 *  server (`wss://www.stickmud.com/ws`). A telnet host is matched as it is, as
 *  desktop does. */
export function connectionHost(conn: { mode?: string; host?: string; url?: string } | undefined): string | undefined {
    if (!conn) return undefined;
    // 'mud' mode stores host/port directly; 'websocket' mode only has a URL, so
    // pull the hostname out of it (a malformed URL simply doesn't match).
    if (conn.host) return conn.host.trim().toLowerCase() || undefined;
    if (!conn.url) return undefined;
    try {
        return new URL(conn.url).hostname.toLowerCase().replace(/^www\./, '') || undefined;
    } catch {
        return undefined;
    }
}

/** Hostname `stockDefaults` matches its game lists against. A profile named after a
 *  catalogue game is that game whatever address it dials, as in desktop's
 *  `HostManager::defaultPackages`; any other goes by its address. */
export function gameHost(conn: { name?: string; mode?: string; host?: string; url?: string } | undefined): string | undefined {
    const game = conn?.name ? findBundledGame(conn.name) : null;
    return game ? game.hostUrl.toLowerCase() : connectionHost(conn);
}

/**
 * Install any default packages the profile doesn't already have. Idempotent:
 * a package is skipped if its manifest name is already in `connectionPackages`
 * — so existing profiles also pick up newly-added defaults on next open.
 *
 * Which packages those are: `brand.packages` when a brand declares one (an
 * exact list — `[]` installs nothing), otherwise `stockDefaults(host)`.
 *
 * Profiles imported or linked from Mudlet are exempt entirely — their own
 * package set is authoritative, so nothing is added (returns `[]`).
 *
 * A default the user explicitly uninstalled stays uninstalled: the store's
 * `uninstallPackage` tombstones the name in the profile's
 * `uninstalledPackages` (Mudlet's `deletedDefaultMuds` equivalent), and this
 * skips tombstoned names — except brand packages marked `removable: false`,
 * which always come back.
 *
 * Failures are logged and swallowed: a broken default must never block the
 * profile from opening.
 *
 * Returns the manifest names that were actually (re)installed this call — a
 * fresh install into a profile that never had the package, or a version-bump
 * reinstall. The caller raises sysInstallPackage for each of these once the
 * runtime has loaded far enough for the package's own handlers to be
 * registered; a package whose scripts gate one-time setup on that event
 * (rather than the every-open sysLoadEvent) needs it fired here, since these
 * installs never go through the normal installPackageFromVfsPath path.
 */
export async function ensureDefaultPackages(connectionId: string, vfs: ProfileVFS): Promise<string[]> {
    const state = useAppStore.getState();
    const conn = state.connections.find(c => c.id === connectionId);
    // A profile imported or linked from Mudlet brings its own package set, which
    // is authoritative: Mudlet only preinstalls the stock defaults into brand-new
    // profiles (setupPreInstallPackages), so their absence here is a deliberate
    // state to preserve, not a gap to backfill. Adding a mapper or run-lua-code
    // the source profile never had would diverge from Mudlet and, for a second
    // mapper, fight the profile's own over centerview(). Install nothing.
    if (conn?.mudletImported || conn?.mudletLinked) return [];
    const installedPackages = state.connectionPackages[connectionId] ?? [];
    const removedByUser = new Set(state.connectionProfile[connectionId]?.uninstalledPackages ?? []);
    // BrandPackage is shape-compatible with DefaultPackage, plus `removable`.
    const host = gameHost(conn);
    // Same undefined-means-true as the Client.GUI handler that reads it.
    const serverGuiAccepted = state.connectionProfile[connectionId]?.allowMudPackageInstall !== false;
    const defaults = resolveDefaultPackages(getBrand().packages, host, conn, serverGuiAccepted);
    const installed: string[] = [];
    for (const def of defaults) {
        const current = installedPackages.find(p => p.name === def.name);
        // Installed and current (no declared version, or versions match) —
        // leave it alone. A version mismatch falls through to a clean
        // reinstall: how brands ship package updates to players.
        if (current && (!def.version || current.version === def.version)) continue;
        if (def.replacedBy && installedPackages.some(p => p.name === def.replacedBy)) continue;
        if (!current && def.removable !== false && removedByUser.has(def.name)) continue;
        // A player who uninstalled the generic mapper may use one of their own.
        // Not for every `replacedBy`: a loader's names the game's interface.
        if (!current && def.removable !== false && def.name === MUDLET_MAPPER.name && removedByUser.has(GENERIC_MAPPER.name)) continue;
        try {
            const res = await fetch(def.url);
            if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${def.url}`);
            const buf = new Uint8Array(await res.arrayBuffer());
            const { manifest, data } = installPackageFromBytes(def.filename, buf, vfs);
            useAppStore.getState().installPackage(connectionId, manifest, data);
            installed.push(manifest.name);
        } catch (err) {
            console.warn(`[default-packages] failed to install ${def.name}:`, err);
        }
    }
    if (installed.length) await vfs.flush();
    return installed;
}
