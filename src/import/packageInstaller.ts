import { unzipSync, strFromU8 } from 'fflate';
import { zipEntryComponents } from './zipEntries';
import type { ProfileVFS } from '../scripting/vfs/ProfileVFS';
import type { PackageKind, PackageManifest, ProfileSettings } from '../storage/schema';
import { parseMudletXml, type MudletImportResult } from './mudletXmlImport';
import { parseMudletHost } from './mudletHost';

export interface InstallResult {
    manifest: PackageManifest;
    data: MudletImportResult;
    /**
     * Why the archive's `config.lua` gave up nothing, when it did. The install
     * still goes ahead — under the archive's own name, with no details filed —
     * and the caller says so, because the silence is what costs: a name-based
     * uninstall, a repository update and anything depending on the package all
     * stop matching, with nothing to go on.
     */
    configProblem?: string;
    /**
     * The name config.lua asked for, when a folder is already sitting at it.
     *
     * Reported rather than refused here because the ORDER matters: a name that
     * is already installed is refused for that first, and only a folder standing
     * on its own is this. The caller knows what is installed; this module only
     * knows what is on disk.
     */
    occupiedFolder?: string;
    /**
     * Set when the archive cannot be moved into a folder of its name that is
     * already in the profile: one of its files would land where that folder
     * has a folder, or one of its folders where it has a file. Desktop moves
     * an archive into such a folder entry by entry, keeping everything else
     * in it, and is refused by a clash; the reason is this.
     */
    moveClash?: string;
    /**
     * The profile settings a package XML's `<HostPackage>` carries. Desktop's
     * XMLimport reads a package's HostPackage into the profile as it reads a
     * profile's own, so a package exported from a profile brings its settings.
     */
    hostSettings?: Partial<ProfileSettings>;
}

/** The settings the first `<Host>` among `documents` carries, if any. */
function packageHostSettings(documents: string[]): Partial<ProfileSettings> | undefined {
    for (const xml of documents) {
        if (!xml.includes('<HostPackage')) continue;
        const host = new DOMParser().parseFromString(xml, 'text/xml').getElementsByTagName('Host')[0];
        if (host) return parseMudletHost(host);
    }
    return undefined;
}

/**
 * An install that has been validated and unpacked in memory but has not touched
 * the profile's files yet: `commit()` is the only step that writes. A caller
 * that decides to refuse — the name is already installed, the user cancelled —
 * drops the prepared install and the profile is left exactly as it was.
 *
 * Desktop Mudlet takes the same order (`Host::installPackage` refuses an
 * already-installed name before it unpacks anything). Wiping first meant every
 * later refusal destroyed the files of the very install it declined to replace,
 * leaving a package that was listed, had items in the store, and had nothing
 * behind it on disk.
 */
export interface PreparedInstall extends InstallResult {
    /** Write the package's files into the VFS. Nothing on disk changes before this. */
    commit(): void;
}

export interface InstallOptions {
    /**
     * 'package' (default) — plain XML imports skip VFS storage; only zips are kept on disk.
     * 'module'            — XML on disk is the source of truth: even plain XML is written to the
     *                       VFS so it can be re-parsed on the next profile open and synced to.
     */
    kind?: PackageKind;
    /**
     * Absolute VFS path the bytes were read from, when known. If it lives inside the
     * derived pkgDir, the install skips the pkgDir wipe — otherwise an installer-style
     * "unzip into <pkgDir>/ then installPackage(<pkgDir>/foo.xml)" pattern would delete
     * the resources the script just staged.
     */
    sourcePath?: string;
    /**
     * Runs a package's `config.lua` and reports what it set, or why it never
     * finished. Supplied by the caller that owns a Lua runtime — this module
     * stays free of one — and when it is absent the manifest is read by pattern
     * instead, which is enough for a well-formed config.lua and cannot tell a
     * manifest that would RAISE from one that would not.
     */
    readConfig?: (source: string) => { ok: true; info: Record<string, string> } | { ok: false; reason: string };
}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // "PK\x03\x04" — local file header

/** Mudlet accepts both, and treats the name — not the content — as the claim
 *  about what the file is. */
export const archiveExtension = /\.(mpackage|zip)$/i;

export function looksLikeZip(buf: Uint8Array): boolean {
    if (buf.length < 4) return false;
    return ZIP_MAGIC.every((b, i) => buf[i] === b);
}

/** The endings `Host::sanitizePackageName` takes off a name, in its order. */
const PACKAGE_FILE_ENDINGS = ['.trigger', '.xml', '.zip', '.mpackage'];

/**
 * Mudlet `Host::sanitizePackageName` — the name a package file is called,
 * reduced to the name the package installs under.
 *
 * Not a suffix strip: each ending is removed wherever it appears, and the whole
 * thing repeats until a pass changes nothing. That matters because taking one
 * ending off can leave another that was not there to begin with — `.x.zipml`
 * gives up its `.zip` to become `.xml`, which the next pass takes as well. One
 * pass is a different answer from two, and the trimming is asked for at more
 * than one level of an install: the name a package is installed UNDER and the
 * name its details are FILED under both come out of this, so a single pass
 * leaves a package unable to describe itself, and its details stranded under a
 * name no uninstall knows to remove. Each pass can only shorten, so it stops.
 */
function trimPackageFileEndings(name: string): string {
    let current = name;
    let previous = '';
    while (current !== previous) {
        previous = current;
        // Only the last path segment is a name; the rest is where it came from.
        current = current.slice(current.lastIndexOf('/') + 1);
        for (const ending of PACKAGE_FILE_ENDINGS) {
            current = current.replace(new RegExp(ending.replace('.', '\\.'), 'gi'), '');
        }
        current = current.replaceAll('\\', '');
    }
    return current;
}

/** Trim as Mudlet does, then replace what is left that a VFS directory name
 *  cannot carry — a step Mudlet Web needs and desktop does not. */
function sanitizePackageName(name: string): string {
    return trimPackageFileEndings(name).replace(/[:*?"<>|]/g, '_').trim();
}

/** Sanitize a package file's name for use as a directory name. */
export function packageNameFromFile(filename: string): string {
    return sanitizePackageName(filename) || 'package';
}

/**
 * Refuse a name that cannot be a folder INSIDE the profile.
 *
 * This is not hypothetical tidiness. An ending is taken out wherever it
 * appears, so an archive called `...mpackage` gives up the `.mpackage` sitting
 * in its middle and what is left is `..` — and that name becomes the directory
 * the archive unpacks into, which is the folder holding every profile. Mudlet
 * refuses it (Package_spec pins that the profiles directory is untouched
 * afterwards), and so must this: the name arrives from the archive's filename or
 * from a config.lua inside it, neither of which the player wrote.
 */
function assertPackageNameStaysInProfile(name: string, source: string): void {
    if (!name || /^\.+$/.test(name) || name.includes('/') || name.includes('\\')) {
        throw new Error(`could not install '${source}': "${name}" is not a usable package name`);
    }
}

/**
 * The profile folders that hold the profile's own data (Host.cpp's
 * `theProfileKeepsItsOwnDataIn`) — its maps, logs, current save and downloaded
 * media. A package folder is named after the package, so a package by one of
 * these names would put itself in among the profile's own files, and an
 * uninstall would take them with it. The VFS tells case apart, as desktop's
 * Linux build does.
 */
const PROFILE_OWN_FOLDERS = new Set(['map', 'log', 'current', 'media']);

export function profileKeepsItsOwnDataIn(name: string): boolean {
    return PROFILE_OWN_FOLDERS.has(name);
}

function isXmlEntry(path: string): boolean {
    return /\.xml$/i.test(path);
}

/** The XML files an archive's package is read from: those at its root, by name
 *  ignoring case (QDir's default listing order), else the first at any depth. */
export function archiveXmlEntries(paths: string[]): string[] {
    const xml = paths.filter(isXmlEntry);
    const root = xml.filter(p => !p.includes('/'));
    if (root.length === 0) return xml.slice(0, 1);
    return root.sort((a, b) => {
        const la = a.toLowerCase(), lb = b.toLowerCase();
        return la < lb ? -1 : la > lb ? 1 : a < b ? -1 : a > b ? 1 : 0;
    });
}

/** Several XML imports as one package's worth of items, each document's in the
 *  order it was read — desktop imports them one after another into the same
 *  package, each under its own package folder. */
function mergeImportResults(results: MudletImportResult[]): MudletImportResult {
    if (results.length === 1) return results[0];
    const merged: MudletImportResult = {
        scripts: [], aliases: [], triggers: [], timers: [], keys: [], buttons: [], warnings: [],
    };
    const errors: string[] = [];
    for (const r of results) {
        merged.scripts.push(...r.scripts);
        merged.aliases.push(...r.aliases);
        merged.triggers.push(...r.triggers);
        merged.timers.push(...r.timers);
        merged.keys.push(...r.keys);
        merged.buttons.push(...r.buttons);
        merged.warnings.push(...r.warnings);
        if (r.variables) (merged.variables ??= []).push(...r.variables);
        if (r.parseError) errors.push(r.parseError);
    }
    if (errors.length > 0) merged.parseError = errors.join('; ');
    // Nothing read only when no document gave anything: a stray unreadable
    // file beside the package's own does not turn the package away, whichever
    // of the two is read first.
    if (results.every(r => r.nothingRead)) {
        merged.nothingRead = results.some(r => r.nothingRead === 'newer') ? 'newer' : 'unreadable';
    }
    return merged;
}

/** Whether unpacking `paths` into `folder` would put a file where the folder
 *  has a folder, or a folder (or the way to one) where it has a file. */
function archiveClashesWithFolder(paths: readonly string[], folder: string, vfs: ProfileVFS): boolean {
    const typeOf = (rel: string): 'file' | 'dir' | null => {
        const st = vfs.stat(`${folder}/${rel}`);
        return st ? (st.type === 'dir' ? 'dir' : 'file') : null;
    };
    for (const path of paths) {
        const isDir = path.endsWith('/');
        const parts = path.split('/').filter(Boolean);
        for (let i = 1; i < parts.length; i++) {
            if (typeOf(parts.slice(0, i).join('/')) === 'file') return true;
        }
        const own = typeOf(parts.join('/'));
        if (own && (own === 'dir') !== isDir) return true;
    }
    return false;
}

/** "<package>[/<file>]: <error>" for each document that could not be read
 *  whole, as Host::installPackage lists them for the caller and the install
 *  events. An empty label is a bare XML, named by the package alone. */
function loadErrorsOf(packageName: string, results: readonly MudletImportResult[], labels: readonly string[]): string[] {
    const out: string[] = [];
    results.forEach((r, i) => {
        if (!r.xmlError) return;
        out.push(`${labels[i] ? `${packageName}/${labels[i]}` : packageName}: ${r.xmlError}`);
    });
    return out;
}

const TEXT_EXT = /\.(xml|lua|txt|json|md|css|html|htm|js|csv|ini|cfg|conf|yml|yaml)$/i;
function isTextEntry(path: string): boolean {
    return TEXT_EXT.test(path);
}

/**
 * Validate and unpack a Mudlet package from in-memory bytes without writing
 * anything — the returned `commit()` performs every filesystem change.
 * Synchronous: the caller is expected to flush the VFS afterwards (or let the
 * next idle flush handle it).
 *
 * Behaviour by kind:
 * - .mpackage / .zip : always unzipped into <profilePath>/<packageName>/. The full payload
 *                      is preserved so resources (images, sounds, lua modules) remain
 *                      available to scripts via the VFS, regardless of `kind`.
 * - .xml as 'package': parse only — no files written. Nodes live in the app store.
 * - .xml as 'module' : the XML is also written to <profilePath>/<packageName>/<filename>;
 *                      the on-disk file is treated as the source of truth, so it must exist
 *                      to be re-parsed on profile open.
 *
 * The XML is parsed in package-mode, which wraps each category in a top-level
 * group and tags every node with the package name, making uninstall a tag-based cascade.
 */
export function preparePackageInstall(
    filename: string,
    buf: Uint8Array,
    vfs: ProfileVFS,
    opts: InstallOptions = {},
): PreparedInstall {
    const kind: PackageKind = opts.kind ?? 'package';
    // Provisional: an archive's config.lua may rename the package out from under
    // us, exactly as it does in Mudlet — see the rename below.
    let packageName = packageNameFromFile(filename);
    assertPackageNameStaysInProfile(packageName, filename);
    let pkgDir = `${vfs.profilePath}/${packageName}`;
    let sourcePath = opts.sourcePath;

    // Where a staging caller put the package's contents: always the filename's
    // directory, because that is the only name it could know before config.lua
    // is read. A config.lua rename retargets `pkgDir` below, and the commit
    // moves the staged directory to match.
    const stagedDir = pkgDir;
    // Whether the commit may wipe a previous install of the same name. It may
    // not when the source file is staged inside that directory — the caller
    // pre-positioned the package's contents there, and the wipe would destroy
    // what we're about to install.
    const sourceInsidePkgDir = !!sourcePath
        && (sourcePath === stagedDir || sourcePath.startsWith(`${stagedDir}/`));

    /** One document per XML the package is read from — an archive may hold
     *  several, each imported in turn. */
    let xmlContent: string[];
    /** What each of {@link xmlContent} is called in a load error: the
     *  package and the file for an archive's, the package alone for a bare
     *  XML (Host::installPackage's two loadErrors forms). */
    let xmlLabels: string[];
    let xmlRelPath: string | undefined;
    let manifestExtras: Partial<PackageManifest> & { configProblem?: string } = {};
    /** Set when config.lua gave up nothing; see InstallResult.configProblem. */
    let configProblem: string | undefined;
    /** Set when the name config.lua asks for already has a folder in the
     *  profile; see InstallResult.occupiedFolder. */
    let occupiedFolder: string | undefined;
    /** The unpacked archive, held in memory until commit. Null for a plain XML. */
    let entries: Record<string, Uint8Array> | null = null;
    /** An archive with no package XML in it, refused once its name is settled. */
    let noPackageFound = false;

    // The extension decides, as it does in Mudlet: a .mpackage/.zip is unpacked,
    // and anything else is read as a plain package XML. Sniffing the bytes
    // instead meant a .mpackage that was not a zip quietly fell through to the
    // XML reader and failed with a parse error about markup the caller never
    // wrote — where Mudlet says the one thing that is actually true of it.
    if (archiveExtension.test(filename)) {
        if (!looksLikeZip(buf)) throw new Error('could not unzip package');

        try { entries = unzipSync(buf); }
        catch { throw new Error('could not unzip package'); }
        // An entry whose name climbs out of the package's folder is refused with
        // the whole archive, as mudlet::unzip refuses it, before anything is
        // written — rather than unpacked wherever the name points.
        if (Object.keys(entries).some(name => !zipEntryComponents(name))) {
            throw new Error('could not unzip package');
        }
        // Every .xml at the archive's root, as Host::installPackage imports them
        // (a QDir listing of the unpacked folder, sorted by name ignoring case).
        // Taking only the first left everything in the others silently missing.
        // An archive with none at its root falls back to the first at any depth,
        // which is lenient where desktop would install nothing.
        const xmlEntries = archiveXmlEntries(Object.keys(entries));
        // Mudlet's wording: an archive that unpacked fine but held nothing it could
        // install is a different complaint from one that would not unpack.
        // ...but only once its name has been found to be one it may have: an
        // archive named after one of the profile's own folders is turned away
        // for that before anything is read out of it (below).
        noPackageFound = xmlEntries.length === 0;
        xmlContent = xmlEntries.map(e => strFromU8(entries![e]));
        xmlLabels = xmlEntries.map(e => e.substring(e.lastIndexOf('/') + 1));
        xmlRelPath = xmlEntries[0];

        manifestExtras = readConfigLua(entries, opts.readConfig);
        // A manifest that will not run leaves NOTHING behind — not the name, not
        // the author, not the version above the line that raised. The install
        // carries on under the archive's own name and says so, rather than
        // filing details no uninstall or repository update could match.
        configProblem = manifestExtras.configProblem;

        // A config.lua may declare a name of its own ("mpackage"), and that name —
        // not the archive's filename — is what the package is installed as. This is
        // how something published as `mypkg-2.1.3.mpackage` presents itself as
        // `mypkg`. Mudlet unpacks under the filename, reads config.lua, then
        // physically renames the folder before importing the XML, so the folder,
        // the node tags and the installed-package list all agree
        // (src/Host.cpp:2130-2150 `Host::installPackage`).
        //
        // We used to only put the declared name in the manifest and leave the
        // directory and every node's packageName tag on the filename. Uninstall
        // looks both of those up by manifest.name, so it stripped nothing at all
        // and the package kept running; a reinstall from a differently named file
        // left the first copy live alongside the second.
        //
        // Nothing is on disk yet at this point, so unlike desktop there is no
        // folder to rename in the ordinary case — the commit simply writes under
        // the declared name. Only a *staged* install has files already sitting
        // under the filename's directory, and the commit moves those.
        const declared = sanitizePackageName(manifestExtras.name ?? '');
        // A name that asks for something and leaves nothing once trimmed —
        // "MyPackage/" and ".mpackage" both do — is the same loss as a manifest
        // that would not run: there is no name to install under and none to file
        // the details beneath, so it is SAID and the archive's own name is used,
        // rather than refused outright or quietly passed over.
        if (manifestExtras.name && !declared) {
            configProblem = `the name "${manifestExtras.name}" its config.lua asks for has nothing`
                + ' left in it once the endings a package file is named by are taken off';
        }
        // Checked as well as the filename above: a config.lua inside the archive
        // is no more trustworthy than the archive's own name. A name that merely
        // trims AWAY is handled just above; this is the one that would climb out
        // of the profile.
        if (declared) assertPackageNameStaysInProfile(declared, filename);
        if (configProblem) {
            // Nothing the manifest said is kept, so the details are not filed
            // either: getPackageInfo answers with what config.lua declared, and
            // it declared nothing that survived.
            manifestExtras = {};
        }
        if (declared && !configProblem && declared !== packageName) {
            // The archive unpacks under its own file name and is only renamed to
            // the name its config.lua gives once the checks have passed. A
            // folder already sitting at that name makes the rename fail, and
            // what that has to come to is a refusal: the folder that was there
            // is left exactly as it was found, and nothing in it is taken for
            // the package. Installing over it wiped whatever a player or an
            // earlier install had put there, and reading it registered the
            // contents of a folder this archive never unpacked.
            // Reported rather than thrown, because the ORDER matters: a name
            // that is already installed is refused for that first, and only a
            // folder standing on its own is this. The caller knows what is
            // installed; this module only knows what is on disk.
            const destination = `${vfs.profilePath}/${declared}`;
            if (!sourceInsidePkgDir && vfs.exists(destination)) occupiedFolder = declared;
            packageName = declared;
            pkgDir = `${vfs.profilePath}/${declared}`;
            // A staged source file moves with its directory; the manifest must
            // record where it will actually be once the commit has run.
            if (sourceInsidePkgDir && sourcePath) sourcePath = pkgDir + sourcePath.slice(stagedDir.length);
        }
        // An archive unpacks into the folder of its name, so one of the
        // profile's own is refused — whether that folder is there yet or not:
        // map, current and media are only made when first needed, and a
        // package let in first would share the folder from then on. A bare XML
        // has no folder, so any name is let in for it. Renaming the archive
        // only helps when the name did not come from its config.lua.
        if (profileKeepsItsOwnDataIn(packageName)) {
            throw new Error(declared && !configProblem
                ? `The config.lua of this package asks to be installed as "${packageName}",`
                    + ' but the profile keeps its own files in the folder of that name.'
                : `A package cannot be installed as "${packageName}", as the profile keeps its own files`
                    + ' in the folder of that name. Please rename it and try again.');
        }
        if (noPackageFound) throw new Error(`no package found in ${filename}`);
    } else {
        xmlContent = [strFromU8(buf)];
        xmlLabels = [''];
        // Modules need an on-disk XML to reload from on profile open; plain XML
        // packages keep nothing on disk.
        if (kind === 'module') xmlRelPath = filename;
    }

    // Parsed here, not after the files land: an XML that will not parse is
    // refused with the profile untouched rather than unpacked and then rejected.
    const results = xmlContent.map(xml => parseMudletXml(xml, { packageName, reportParseError: true }));
    const data = mergeImportResults(results);
    data.loadErrors = loadErrorsOf(packageName, results, xmlLabels);

    const manifest: PackageManifest = {
        ...manifestExtras,
        // Last word, deliberately: `packageName` already *is* the config.lua name
        // when there was one, sanitized for use as a directory, and it is what the
        // directory and every node tag now carry. Letting the raw declared value
        // through here is what let the manifest disagree with both.
        name: packageName,
        ...(xmlRelPath ? { xmlPath: xmlRelPath } : {}),
        sourceFile: filename,
        ...(sourcePath ? { sourcePath } : {}),
        installedAt: new Date().toISOString(),
        ...(kind === 'module' ? { kind: 'module' as const, sync: false } : {}),
    };

    // A folder of the package's name already in the profile - one an
    // uninstall could not empty, one a crash left before the profile was
    // saved, or the module's own on a reload - is moved into, not replaced:
    // what else is in it (a file, a link, an empty folder) stays as it was.
    // Only a clash between a file and a folder of the same path stops that.
    const moveClash = entries && !sourceInsidePkgDir && vfs.exists(pkgDir)
        && archiveClashesWithFolder(Object.keys(entries), pkgDir, vfs)
        ? `could not move the files of package "${packageName}" into the folder of that name already in the profile`
        : undefined;

    const commit = (): void => {
        if (sourceInsidePkgDir && pkgDir !== stagedDir) {
            // A staged install that config.lua renamed: the contents are under
            // the filename's directory and belong under the declared one. The
            // destination is cleared first, or the rename would fail (or merge)
            // against a previous install's directory.
            if (vfs.exists(pkgDir)) vfs.rmdir(pkgDir);
            vfs.rename(stagedDir, pkgDir);
        }

        if (!entries) {
            if (kind === 'module') {
                vfs.mkdir(pkgDir);
                vfs.writeFile(`${pkgDir}/${filename}`, xmlContent[0]);
            }
            return;
        }

        // Only a folder this commit made may be taken away again below.
        const folderWasThere = vfs.exists(pkgDir);
        vfs.mkdir(pkgDir);
        try {
            // Write every entry to VFS preserving the archive's directory layout.
            for (const [path, bytes] of Object.entries(entries)) {
                // Skip the directory placeholders that some zippers emit.
                if (path.endsWith('/')) {
                    vfs.mkdir(`${pkgDir}/${path}`);
                    continue;
                }
                const dest = `${pkgDir}/${path}`;
                // The archive being installed from may sit in the very folder
                // it unpacks into - a module's reload does - and an entry of
                // the same name must not write over the file being read.
                if (dest === sourcePath) continue;
                const parent = dest.substring(0, dest.lastIndexOf('/'));
                if (parent && !vfs.exists(parent)) vfs.mkdir(parent);
                if (isTextEntry(path)) vfs.writeFile(dest, strFromU8(bytes));
                else                   vfs.writeBinaryFile(dest, bytes);
            }
        } catch (err) {
            // A write that fails partway — quota, a backend that went away —
            // would otherwise leave a half-unpacked directory standing in for a
            // package that never installed, and `getMudletHomeDir()/<name>`
            // existing is how scripts (and the uninstaller) decide a package
            // has files.
            if (!sourceInsidePkgDir && !folderWasThere) { try { vfs.rmdir(pkgDir); } catch { /* nothing to undo */ } }
            throw err;
        }
    };

    return { manifest, data, configProblem, occupiedFolder, moveClash, hostSettings: packageHostSettings(xmlContent), commit };
}

/**
 * Prepare and immediately commit — equivalent to `preparePackageInstall(...)`
 * followed by `commit()`, for callers with nothing to decide in between.
 */
export function installPackageFromBytes(
    filename: string,
    buf: Uint8Array,
    vfs: ProfileVFS,
    opts: InstallOptions = {},
): InstallResult {
    const { manifest, data, commit } = preparePackageInstall(filename, buf, vfs, opts);
    commit();
    return { manifest, data };
}

/** Async wrapper that reads from a File and flushes the VFS to disk on success. */
export async function installPackageFromFile(file: File, vfs: ProfileVFS, opts: InstallOptions = {}): Promise<InstallResult> {
    const buf = new Uint8Array(await file.arrayBuffer());
    const result = installPackageFromBytes(file.name, buf, vfs, opts);
    await vfs.flush();
    return result;
}

/**
 * {@link preparePackageInstall} over a `File`, for a caller that has to decide
 * whether to go through with the install *after* seeing the name it would land
 * under — which `config.lua` can rename to anything, so the file's own name
 * settles nothing. Nothing is written until `commit()`; flushing the VFS
 * afterwards is the caller's, as with every other prepare.
 */
export async function preparePackageInstallFromFile(
    file: File,
    vfs: ProfileVFS,
    opts: InstallOptions = {},
): Promise<PreparedInstall> {
    return preparePackageInstall(file.name, new Uint8Array(await file.arrayBuffer()), vfs, opts);
}

/**
 * Parse a Lua string literal beginning at `start` in `text`. Supports:
 *   - "..." / '...'   with simple backslash escapes
 *   - [[ ... ]] and [=*[ ... ]=*]  long-bracket strings (multi-line)
 *
 * Returns the unquoted value and the index just past the closing delimiter,
 * or null if the position doesn't begin a recognizable string literal.
 */
function parseLuaString(text: string, start: number): { value: string; end: number } | null {
    let i = start;
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i >= text.length) return null;

    const ch = text[i];
    if (ch === '"' || ch === "'") {
        let j = i + 1;
        let out = '';
        while (j < text.length && text[j] !== ch) {
            if (text[j] === '\\' && j + 1 < text.length) {
                const esc = text[j + 1];
                out += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r' : esc;
                j += 2;
            } else {
                out += text[j];
                j++;
            }
        }
        return { value: out, end: j + 1 };
    }

    if (ch === '[') {
        // [=*[ … ]=*]
        let j = i + 1;
        let level = 0;
        while (text[j] === '=') { level++; j++; }
        if (text[j] !== '[') return null;
        j++;
        // Lua spec: a leading newline immediately after the opener is stripped.
        if (text[j] === '\r' && text[j + 1] === '\n') j += 2;
        else if (text[j] === '\n' || text[j] === '\r') j++;
        const closer = ']' + '='.repeat(level) + ']';
        const end = text.indexOf(closer, j);
        if (end < 0) return null;
        return { value: text.slice(j, end), end: end + closer.length };
    }

    return null;
}

/**
 * Mudlet's config.lua, read for the manifest it declares.
 *
 * Given a `run` (the caller's Lua runtime) the chunk is EXECUTED, which is what
 * Mudlet does and the only way to tell a manifest that would raise from one that
 * would not — the fixtures turn on exactly that, a `stamp = os.date(...)` line
 * in a sandbox where `os` does not exist. Without one, the pattern pass below is
 * a decent reading of a well-formed manifest and knows nothing of what would
 * run.
 */
function readConfigLua(
    entries: Record<string, Uint8Array>,
    run?: InstallOptions['readConfig'],
): Partial<PackageManifest> & { configProblem?: string } {
    const cfgKey = Object.keys(entries).find(k => /(?:^|\/)config\.lua$/i.test(k));
    if (!cfgKey) return {};
    const out: Partial<PackageManifest> = {};
    // Kept verbatim alongside the mapped fields, because getPackageInfo answers
    // with what config.lua declared and nothing else — not the name we derived,
    // not when we installed it. A package without a config.lua therefore has no
    // info at all, which is exactly what Mudlet reports for one.
    const declared: Record<string, string> = {};
    const text = strFromU8(entries[cfgKey]);

    if (run) {
        const result = run(text);
        if (!result.ok) return { configProblem: result.reason };
        for (const [key, value] of Object.entries(result.info)) {
            declared[key] = value;
            const k = key.toLowerCase();
            if      (k === 'mpackage' || k === 'name' || k === 'package') out.name = value || out.name;
            else if (k === 'version')     out.version = value;
            else if (k === 'author')      out.author = value;
            else if (k === 'title')       out.title = value;
            else if (k === 'description') out.description = value;
            else if (k === 'icon')        out.icon = value;
            else if (k === 'created')     out.created = value;
        }
        if (Object.keys(declared).length) out.declaredInfo = declared;
        return out;
    }

    return parseConfigLuaText(text);
}

/**
 * The pattern pass over a config.lua's text: every `key = <string literal>`
 * assignment, mapped onto the manifest's own fields and kept verbatim (keys
 * lower-cased) as `declaredInfo`, which is what getPackageInfo answers with.
 * Not a Lua eval — see {@link readConfigLua} for when one is used instead.
 *
 * Shared with the Mudlet profile import, which registers the packages a
 * profile already has from the config.lua files left in its folder: a
 * manifest built there without `declaredInfo` reported no info at all.
 */
export function parseConfigLuaText(text: string): Partial<PackageManifest> {
    const out: Partial<PackageManifest> = {};
    const declared: Record<string, string> = {};
    const keyRe = /^[ \t]*(\w+)[ \t]*=[ \t]*/gm;
    let m: RegExpExecArray | null;
    while ((m = keyRe.exec(text)) !== null) {
        const parsed = parseLuaString(text, keyRe.lastIndex);
        if (!parsed) continue;
        keyRe.lastIndex = parsed.end;

        const key = m[1].toLowerCase();
        const val = parsed.value;
        declared[key] = val;
        if      (key === 'mpackage' || key === 'name' || key === 'package') out.name = val || out.name;
        else if (key === 'version')                                         out.version = val;
        else if (key === 'author')                                          out.author = val;
        else if (key === 'title')                                           out.title = val;
        else if (key === 'description')                                     out.description = val;
        else if (key === 'icon')                                            out.icon = val;
        else if (key === 'created')                                         out.created = val;
    }
    if (Object.keys(declared).length) out.declaredInfo = declared;
    return out;
}

const LUA_KEYWORDS = new Set([
    'and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'if', 'in',
    'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while',
]);

/** `s` as a Lua string literal that reads back as exactly `s`. */
function luaQuoted(s: string): string {
    return '"' + s.replace(/[\\"\x00-\x1f\x7f]/g, c => {
        switch (c) {
            case '\\': return '\\\\';
            case '"': return '\\"';
            case '\n': return '\\n';
            case '\r': return '\\r';
            case '\t': return '\\t';
            default: return '\\' + String(c.charCodeAt(0)).padStart(3, '0');
        }
    }) + '"';
}

/**
 * A config.lua holding `details`, as setPackageInfo saves them: one global
 * per detail, read back the way every config.lua is — by running it and
 * collecting the strings it set. A name that is not a Lua identifier is set
 * through `_G`, and a detail called `_G` comes last, so that setting it cannot
 * take the table away from the lines that need it.
 */
export function packageConfigSource(name: string, details: Record<string, string>): string {
    const lines = [`-- The details of package ${name.replace(/[\r\n]/g, ' ')}, as setPackageInfo saved them`];
    const keys = Object.keys(details).sort().filter(k => k !== '_G');
    if ('_G' in details) keys.push('_G');
    for (const key of keys) {
        const plain = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !LUA_KEYWORDS.has(key);
        lines.push(`${plain ? key : `_G[${luaQuoted(key)}]`} = ${luaQuoted(details[key])}`);
    }
    return lines.join('\n') + '\n';
}

/**
 * Remove a package's on-disk files. The store handles tag-based node removal
 * separately. Modules are exempt: they unlink only — the underlying XML (and any
 * unzipped resources) survive uninstall so the user's source files aren't
 * silently destroyed when they remove the module from the app.
 */
export async function uninstallPackageFiles(manifest: PackageManifest, vfs: ProfileVFS): Promise<void> {
    // A module installed from a file the user chose keeps that file: `xmlVfsPath`
    // means it is referenced where it lies, and deleting it would destroy the
    // user's own source because they removed the module from the app. A module
    // installed from an archive is different — the directory is ours, unpacked
    // by the install, and Mudlet takes it away again. Blanket-exempting every
    // module (as this did) left those directories behind for good: nothing else
    // ever removes them, and a later install of the same name then found a
    // folder for a module that was not installed.
    if (manifest.kind === 'module' && manifest.xmlVfsPath) return;
    // A bare XML package may carry one of the profile's own folder names, and
    // the folder of that name is the profile's data, not the package's.
    if (profileKeepsItsOwnDataIn(manifest.name)) return;
    const pkgDir = `${vfs.profilePath}/${manifest.name}`;
    if (vfs.exists(pkgDir)) vfs.rmdir(pkgDir);
    await vfs.flush();
}

/**
 * Resolve the absolute VFS path of a module's XML file. Honors `xmlVfsPath` (in-place
 * modules) first, then falls back to the managed `<profilePath>/<name>/<xmlPath>` layout.
 * Returns null if neither is set.
 */
export function moduleXmlAbsolutePath(manifest: PackageManifest, vfs: ProfileVFS): string | null {
    if (manifest.xmlVfsPath) return manifest.xmlVfsPath;
    if (manifest.xmlPath)    return `${vfs.profilePath}/${manifest.name}/${manifest.xmlPath}`;
    return null;
}

/**
 * Re-read a module's XML from the VFS and return the parsed result.
 * Throws if the on-disk file is missing — modules require their XML to be present.
 */
export function reloadModuleFromVfs(
    manifest: PackageManifest,
    vfs: ProfileVFS,
    readConfig?: InstallOptions['readConfig'],
    /** Filled in with the manifest an archive's config.lua now gives, which
     *  may name the module differently than it was installed as. */
    out?: { manifest?: PackageManifest },
): MudletImportResult {
    // A module installed FROM AN ARCHIVE is reloaded from that archive, not from
    // the XML the last install left behind. Writing a different archive over
    // that file is what updating a module looks like from here, and re-reading
    // the unpacked XML instead put back exactly what the module already held —
    // the update was invisible.
    const source = manifest.sourcePath;
    if (source && archiveExtension.test(source) && vfs.exists(source)) {
        const buf = vfs.readBinaryFile(source);
        // An archive that no longer unzips is a failed reload, as on desktop
        // (Host::reloadModule installs the file again and is refused), not a
        // cue to read back the XML the last install left behind - that put
        // back what the module already held and called it reloaded.
        if (!looksLikeZip(buf)) throw new Error('could not unzip package');
        const filename = source.substring(source.lastIndexOf('/') + 1);
        const prepared = preparePackageInstall(filename, buf, vfs, {
            kind: 'module', sourcePath: source, readConfig,
        });
        // The archive may be named otherwise than the module - a versioned
        // `ui-1.2.mpackage` kept in `ui/`, which is how desktop's export lays it
        // out - and the install names it from config.lua, as desktop does. What
        // it unpacks is written into the module's folder over what is there,
        // never staged and renamed over it, so the archive and the files the
        // module wrote for itself stay. Only an archive kept in the folder of
        // its own file name is moved, and then that folder is the one moved,
        // archive and all, to wherever its config.lua names it. That is also
        // why a sync's uninstall leaves the module's folder alone: this is the
        // write it was left standing for.
        prepared.commit();
        if (out) out.manifest = prepared.manifest;
        return prepared.data;
    }
    const path = moduleXmlAbsolutePath(manifest, vfs);
    if (!path) throw new Error(`Module "${manifest.name}" has no xmlPath; cannot reload from disk`);
    if (!vfs.exists(path)) throw new Error(`Module "${manifest.name}" XML not found at ${path}`);
    const xmlContent = vfs.readFile(path);
    // Read as an install reads it: what comes before a break is kept, and the
    // break is reported rather than thrown (Host::reloadModule is an install).
    const data = parseMudletXml(xmlContent, { packageName: manifest.name, reportParseError: true });
    data.loadErrors = loadErrorsOf(manifest.name, [data], ['']);
    return data;
}

/**
 * Prepare a module install from a path that already lives inside the profile's
 * VFS. Nothing is written until the returned `commit()` runs.
 *
 * - Plain XML : referenced in place. The manifest stores `xmlVfsPath` and no pkgDir is
 *               created. Reload and sync read/write the user-chosen path verbatim, so
 *               external tools (a synced folder, an editor) can keep editing it.
 * - .mpackage / .zip : same flow as a normal module install — extracted into a fresh
 *               pkgDir so resources are accessible. The original archive on disk is
 *               left untouched but is no longer referenced by the module.
 *
 * Throws on read/parse failures.
 */
export function prepareModuleInstallFromVfsPath(
    absolutePath: string,
    vfs: ProfileVFS,
    /** Consulted first, so a module under the read-only /lua/ namespace installs
     *  as readily as one in the profile — see LuaRuntime.readBuiltinBytes. */
    readBuiltin: (path: string) => Uint8Array | null = () => null,
    /** The same manifest reader the package path takes; see InstallOptions. */
    readConfig?: InstallOptions['readConfig'],
): PreparedInstall {
    if (!absolutePath) throw new Error('no package file was actually given');
    const builtin = readBuiltin(absolutePath);
    // Mudlet's wording (Host::installPackage), which verboseModuleInstall prints
    // verbatim — ours said "File not found", which is the same fact in a shape
    // no script matching on Mudlet's text would recognise.
    // The closing quote matters: without it the reason runs straight into
    // whatever a caller appends to it, and Package_spec checks for it.
    if (!builtin && !vfs.exists(absolutePath)) throw new Error(`could not open file '${absolutePath}'`);
    const filename = absolutePath.substring(absolutePath.lastIndexOf('/') + 1) || 'module';
    const buf = builtin ?? vfs.readBinaryFile(absolutePath);

    if (archiveExtension.test(filename)) {
        if (!looksLikeZip(buf)) throw new Error('could not unzip package');
        // Zips always go through the unzip-into-pkgDir flow; the user's source archive
        // stays where it was but isn't part of the module's reload path.
        return preparePackageInstall(filename, buf, vfs, {
            kind: 'module', sourcePath: absolutePath, readConfig,
        });
    }

    // Plain XML: reference in place, no pkgDir.
    const xmlContent = strFromU8(buf);
    const packageName = packageNameFromFile(filename);
    const data = parseMudletXml(xmlContent, { packageName, reportParseError: true });
    data.loadErrors = loadErrorsOf(packageName, [data], ['']);

    const manifest: PackageManifest = {
        name: packageName,
        xmlVfsPath: absolutePath,
        sourceFile: filename,
        installedAt: new Date().toISOString(),
        kind: 'module',
        sync: false,
    };
    // An in-place module is referenced where it lies, so there is nothing to
    // write and nothing a refusal could have destroyed.
    return { manifest, data, commit: () => {} };
}

/**
 * Prepare and immediately commit — equivalent to
 * `prepareModuleInstallFromVfsPath(...)` followed by `commit()`.
 */
export function installModuleFromVfsPath(
    absolutePath: string,
    vfs: ProfileVFS,
    readBuiltin: (path: string) => Uint8Array | null = () => null,
): InstallResult {
    const { manifest, data, commit } = prepareModuleInstallFromVfsPath(absolutePath, vfs, readBuiltin);
    commit();
    return { manifest, data };
}
