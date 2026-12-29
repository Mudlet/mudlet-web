import { describe, it, expect } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import {
    addModuleToBundle,
    buildMudletProfileBundle,
    extractMudletProfileZipAll,
    resolveModulesFromTree,
    type MudletProfileBundle,
} from '../../src/import/mudletProfileImport';
import { parseMudletProfile } from '../../src/import/mudletHost';
import { bundleToConnectionData, bundleToConnectionRecord } from '../../src/import/applyMudletProfile';
import { decodeProfileData } from '../../src/import/qtProfileData';
import { CONNECTION_SIDECAR_PATH } from '../../src/import/mudletProfileExport';
import { reloadModuleFromVfs } from '../../src/import/packageInstaller';
import type { ProfileVFS } from '../../src/scripting/vfs/ProfileVFS';

// Desktop Mudlet's Toolbox → "Export to Mudlet Web" (MudletWebExport.cpp in
// Mudlet/Mudlet) writes the profile folder as desktop keeps it, plus each
// module's file at `<module>/<its file name>`, since modules live outside the
// profile on desktop. These tests hold the archive to that shape, and the XML
// to what desktop's XMLexport really writes.

const moduleXml = (alias: string) => `<?xml version="1.0" encoding="UTF-8"?>
<MudletPackage version="1.001">
  <AliasPackage>
    <Alias isActive="yes" isFolder="no"><name>${alias}</name><command></command><regex>^${alias}$</regex><script></script></Alias>
  </AliasPackage>
</MudletPackage>`;

// Every module in one <mInstalledModules>, an archive's sync flag in <zipSync>
// with <globalSave> pinned to 0 — XMLexport::writeHost, verbatim in shape.
const desktopSave = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE MudletPackage>
<MudletPackage version="1.001">
  <HostPackage>
    <Host mSslTsl="yes" mSslIgnoreExpired="no" mSslIgnoreSelfSigned="yes" mSslIgnoreAll="no">
      <name>Achaea</name>
      <mInstalledPackages><string>somepkg</string></mInstalledPackages>
      <mInstalledModules>
        <key>ui</key><filepath>C:/Users/me/Documents/ui.xml</filepath><globalSave>1</globalSave><priority>2</priority>
        <key>mapper</key><filepath>/home/me/mapper.mpackage</filepath><zipSync>1</zipSync><globalSave>0</globalSave><priority>-1</priority>
        <key>dup</key><filepath>/home/me/dup/init.xml</filepath><globalSave>0</globalSave><priority>0</priority>
      </mInstalledModules>
      <url>achaea.com</url>
      <port>23</port>
    </Host>
  </HostPackage>
</MudletPackage>`;

/** A QString as `QDataStream << QString` writes it: a big-endian byte count,
 *  then UTF-16BE — the format of every file `MudletApp::writeProfileData` makes. */
function qstring(text: string | null): Uint8Array {
    if (text === null) return new Uint8Array([0xff, 0xff, 0xff, 0xff]);
    const out = new Uint8Array(4 + text.length * 2);
    new DataView(out.buffer).setUint32(0, text.length * 2);
    for (let i = 0; i < text.length; i++) new DataView(out.buffer).setUint16(4 + i * 2, text.charCodeAt(i));
    return out;
}

const mapperArchive = () => zipSync({
    'mapper.xml': strToU8(moduleXml('mapper')),
    'images/arrow.png': new Uint8Array([7]),
});

function desktopExport(): Record<string, Uint8Array> {
    return {
        'Achaea/current/2026-10-03#12-00-00.xml': strToU8(desktopSave),
        'Achaea/map/2026-10-03#12-00-00map.dat': new Uint8Array([1, 2, 3]),
        // copied in from outside the profile by the export
        'Achaea/ui/ui.xml': strToU8(moduleXml('ui')),
        'Achaea/dup/init.xml': strToU8(moduleXml('dup')),
        'Achaea/mapper/mapper.mpackage': mapperArchive(),
        // desktop's own unpacked copy of the archived module, and a file the
        // module wrote for itself
        'Achaea/mapper/mapper.xml': strToU8(moduleXml('mapper')),
        'Achaea/mapper/images/arrow.png': new Uint8Array([7]),
        'Achaea/mapper/settings.lua': strToU8('-- mine'),
        // a package that happens to share the dup module's file name
        'Achaea/somepkg/init.xml': strToU8(moduleXml('package')),
        // the connection dialog's files, as MudletApp::writeProfileData leaves them
        'Achaea/login': qstring('Héro'),
        'Achaea/description': qstring('My main'),
        'Achaea/autologin': qstring('2'),
        'Achaea/autoreconnect': qstring('0'),
    };
}

function importLikeTheConnectionScreen(bundle: MudletProfileBundle) {
    const { resolved, unresolved } = resolveModulesFromTree(bundle);
    for (const r of resolved) addModuleToBundle(bundle, r.ref, r.xmlBytes, r.path);
    return unresolved;
}

const saveWith = (modules: string) => desktopSave.replace(/<mInstalledModules>[\s\S]*<\/mInstalledModules>/, `<mInstalledModules>${modules}</mInstalledModules>`);

describe('parseInstalledModules', () => {
    it('reads every module from desktop\'s single <mInstalledModules>', () => {
        const modules = parseMudletProfile(desktopSave).modules;
        expect(modules.map(m => m.key)).toEqual(['ui', 'mapper', 'dup']);
        expect(modules[0]).toMatchObject({ filepath: 'C:/Users/me/Documents/ui.xml', globalSave: true, priority: 2 });
        // the archive's sync comes from <zipSync>, not the 0 in <globalSave>
        expect(modules[1]).toMatchObject({ globalSave: true, priority: -1 });
        expect(modules[2]).toMatchObject({ globalSave: false, priority: 0 });
    });
});

describe('a desktop "Export to Mudlet Web" archive', () => {
    it('imports with every module resolved, none asked for', () => {
        const [bundle] = extractMudletProfileZipAll(zipSync(desktopExport()));
        expect(importLikeTheConnectionScreen(bundle)).toEqual([]);
        expect(bundle.warnings).toEqual([]);

        const modules = bundle.packages.filter(p => p.kind === 'module');
        expect(modules.map(m => [m.name, m.sync, m.priority])).toEqual([['ui', true, 2], ['mapper', true, -1], ['dup', false, 0]]);
        expect(modules[0]).toMatchObject({ xmlVfsPath: 'ui/ui.xml' });
        expect(modules[2]).toMatchObject({ xmlVfsPath: 'dup/init.xml' });
        const aliases = bundle.profile.automation.aliases.map(a => [a.name, a.packageName]);
        expect(aliases).toEqual(expect.arrayContaining([['ui', 'ui'], ['mapper', 'mapper'], ['dup', 'dup']]));
        expect(aliases.some(([name]) => name === 'package')).toBe(false);
        expect(bundle.files['mapper/settings.lua']).toEqual(strToU8('-- mine'));
    });

    // Laid out as an archive module installed in Mudlet Web is, so uninstalling
    // it takes its folder and getModulePath answers with the archive
    it('installs an archived module from its archive', () => {
        const [bundle] = extractMudletProfileZipAll(zipSync(desktopExport()));
        importLikeTheConnectionScreen(bundle);
        expect(bundle.packages.find(p => p.name === 'mapper')).toEqual({
            name: 'mapper', installedAt: '', kind: 'module', sync: true, priority: -1,
            xmlPath: 'mapper.xml', sourceFile: 'mapper.mpackage',
        });
        expect(bundle.files['mapper/images/arrow.png']).toEqual(new Uint8Array([7]));
    });

    it('reloads an unsynced archived module from its archive, as desktop does', () => {
        const files = desktopExport();
        files['Achaea/current/2026-10-03#12-00-00.xml'] = strToU8(desktopSave.replace('<zipSync>1</zipSync>', '<zipSync>0</zipSync>'));
        const [bundle] = extractMudletProfileZipAll(zipSync(files));
        importLikeTheConnectionScreen(bundle);
        expect(bundle.packages.find(p => p.name === 'mapper')?.sourcePath).toBe('mapper/mapper.mpackage');
        const data = bundleToConnectionData(bundle, '2026-10-03T12:00:00Z', '/profiles/new');
        expect(data.packages.find(p => p.name === 'mapper')?.sourcePath).toBe('/profiles/new/mapper/mapper.mpackage');
    });

    it('falls back to desktop\'s unpacked copy without the archive', () => {
        const files = desktopExport();
        delete files['Achaea/mapper/mapper.mpackage'];
        const [bundle] = extractMudletProfileZipAll(zipSync(files));
        expect(importLikeTheConnectionScreen(bundle)).toEqual([]);
        expect(bundle.packages.find(p => p.name === 'mapper')).toMatchObject({ kind: 'module', xmlPath: 'mapper.xml', sourceFile: 'mapper.mpackage' });
        expect(bundle.packages.find(p => p.name === 'mapper')?.xmlVfsPath).toBeUndefined();
    });

    it('anchors each module\'s file in the new profile', () => {
        const [bundle] = extractMudletProfileZipAll(zipSync(desktopExport()));
        importLikeTheConnectionScreen(bundle);
        const data = bundleToConnectionData(bundle, '2026-10-03T12:00:00Z', '/profiles/new');
        expect(data.packages.find(p => p.name === 'dup')?.xmlVfsPath).toBe('/profiles/new/dup/init.xml');
    });

    it('never binds a module to a file in another package\'s folder', () => {
        const files = desktopExport();
        delete files['Achaea/dup/init.xml'];
        const [bundle] = extractMudletProfileZipAll(zipSync(files));
        expect(importLikeTheConnectionScreen(bundle).map(m => m.key)).toEqual(['dup']);
    });

    it('carries the connection dialog over, but not as a password', () => {
        const [bundle] = extractMudletProfileZipAll(zipSync(desktopExport()));
        const record = bundleToConnectionRecord(bundle);
        expect(record).toMatchObject({
            name: 'Achaea', mode: 'mud', host: 'achaea.com', port: 23,
            tls: true, sslIgnoreSelfSigned: true,
            charLoginAccount: 'Héro', description: 'My main', autoReconnect: true,
        });
        expect(record.sslIgnoreExpired).toBeUndefined();
        expect(record.sslIgnoreAll).toBeUndefined();
        expect(record.reconnectOnDrop).toBeUndefined();
        expect(record.charLoginPassword).toBeUndefined();
    });

    it('falls back to the ssl_tsl file when the save predates the attribute', () => {
        const files = desktopExport();
        files['Achaea/current/2026-10-03#12-00-00.xml'] = strToU8(desktopSave.replace(/ mSsl\w+="\w+"/g, ''));
        files['Achaea/ssl_tsl'] = qstring('2');
        expect(bundleToConnectionRecord(buildMudletProfileBundle(files)).tls).toBe(true);
        files['Achaea/ssl_tsl'] = qstring('0');
        expect(bundleToConnectionRecord(buildMudletProfileBundle(files)).tls).toBeUndefined();
    });

    // A folder picked or zipped by hand has them; desktop's export does not
    it('never copies a credential into the profile', () => {
        const files = {
            ...desktopExport(),
            'Achaea/password': strToU8('hunter2'),
            'Achaea/encryption_key': new Uint8Array(32),
            'Achaea/passwords/character_password.dat': new Uint8Array([1]),
            'Achaea/reconnect': qstring('{"account":"me"}'),
            'Achaea/irc_password': qstring('irc-secret'),
        };
        const keys = Object.keys(buildMudletProfileBundle(files).files);
        expect(keys.filter(k => /^(password|irc_password|encryption_key|reconnect)$|^passwords\//.test(k))).toEqual([]);
    });

    // The Connect dialog writes these the moment they change; the save's copy is
    // only as new as the last save, and desktop dials what the dialog holds
    it('dials the address the connection files hold, not the save\'s', () => {
        const files = { ...desktopExport(), 'Achaea/url': qstring('new.achaea.com'), 'Achaea/port': qstring('6666') };
        expect(bundleToConnectionRecord(buildMudletProfileBundle(files))).toMatchObject({ host: 'new.achaea.com', port: 6666 });
        files['Achaea/url'] = qstring('');
        files['Achaea/port'] = qstring('');
        expect(bundleToConnectionRecord(buildMudletProfileBundle(files))).toMatchObject({ host: 'achaea.com', port: 23 });
    });

    it('takes TLS from the ssl_tsl file over the save\'s attribute', () => {
        const files = { ...desktopExport(), 'Achaea/ssl_tsl': qstring('0') };
        expect(bundleToConnectionRecord(buildMudletProfileBundle(files)).tls).toBeUndefined();
    });
});

// Explorer, Finder and zip(1) keep each file's time and write entries in name
// order, so `autosave.xml` and `autosave.dat` come after every dated save
describe('a profile folder zipped by hand', () => {
    it('opens at the newest save and map by time, as desktop does', () => {
        const at = (h: number) => new Date(2026, 10, 27, h, 0, 0);
        const zip = zipSync({
            'Achaea/current/2026-11-20#10-00-00.xml': [strToU8(desktopSave.replace('</HostPackage>', '</HostPackage><AliasPackage><Alias isActive="yes" isFolder="no"><name>oldest</name><command></command><regex>x</regex><script></script></Alias></AliasPackage>')), { mtime: at(1) }],
            'Achaea/current/2026-11-27#22-00-00.xml': [strToU8(desktopSave.replace('</HostPackage>', '</HostPackage><AliasPackage><Alias isActive="yes" isFolder="no"><name>fresh</name><command></command><regex>x</regex><script></script></Alias></AliasPackage>')), { mtime: at(22) }],
            'Achaea/current/autosave.xml': [strToU8(desktopSave.replace('</HostPackage>', '</HostPackage><AliasPackage><Alias isActive="yes" isFolder="no"><name>stale</name><command></command><regex>x</regex><script></script></Alias></AliasPackage>')), { mtime: at(20) }],
            'Achaea/map/2026-11-27#22-00-00map.dat': [new Uint8Array([2]), { mtime: at(22) }],
            'Achaea/map/autosave.dat': [new Uint8Array([1]), { mtime: at(21) }],
        });
        const [bundle] = extractMudletProfileZipAll(zip);
        expect(bundle.profile.automation.aliases.map(a => a.name)).toEqual(['fresh']);
        expect(Array.from(bundle.mapBytes!)).toEqual([2]);
    });
});

// An export from before Mudlet Web wrote the connection files carries them all
// in the sidecar
describe('the connection sidecar', () => {
    it('brings back what an earlier export kept only there', () => {
        const legacy = { mode: 'mud', host: 'a', port: 4000, proxyUrl: 'wss://p.example/ws', autoReconnect: true, reconnectOnDrop: true, tls: true, sslIgnoreAll: true, charLoginAccount: 'Me', description: 'd' };
        const files = {
            'A/current/1.xml': strToU8('<MudletPackage><HostPackage><Host><name>A</name></Host></HostPackage></MudletPackage>'),
            [`A/${CONNECTION_SIDECAR_PATH}`]: strToU8(JSON.stringify(legacy)),
        };
        expect(bundleToConnectionRecord(buildMudletProfileBundle(files))).toMatchObject(legacy);
    });

    it('is ignored when it holds no object', () => {
        for (const text of ['null', '"wss://a.example/ws"', '4000']) {
            const files = {
                'A/current/1.xml': strToU8('<MudletPackage><HostPackage><Host><name>A</name><url>a.example</url></Host></HostPackage></MudletPackage>'),
                [`A/${CONNECTION_SIDECAR_PATH}`]: strToU8(text),
            };
            expect(bundleToConnectionRecord(buildMudletProfileBundle(files))).toMatchObject({ mode: 'mud', host: 'a.example', port: 23 });
        }
    });
});

describe('decodeProfileData', () => {
    it('reads what QDataStream wrote', () => {
        expect(decodeProfileData(qstring('Héro ⚔'))).toBe('Héro ⚔');
        expect(decodeProfileData(qstring(''))).toBe('');
        expect(decodeProfileData(qstring(null))).toBe('');
    });

    it('takes anything else as plain text', () => {
        expect(decodeProfileData(strToU8('Hero\n'))).toBe('Hero\n');
        expect(decodeProfileData(strToU8('2'))).toBe('2');
    });

    it('decodes the empty login a real desktop profile writes', () => {
        const [bundle] = extractMudletProfileZipAll(zipSync({ ...desktopExport(), 'Achaea/login': qstring('') }));
        expect(bundleToConnectionRecord(bundle).charLoginAccount).toBeUndefined();
    });
});

describe('a module handed over at the upload prompt', () => {
    const bare = () => buildMudletProfileBundle({ 'P/current/1.xml': strToU8(desktopSave) });

    it('unpacks an .mpackage under the module\'s name', () => {
        const bundle = addModuleToBundle(bare(), 'mapper', mapperArchive(), undefined, 'mapper.mpackage');
        expect(bundle.warnings).toEqual([]);
        expect(bundle.packages.find(p => p.name === 'mapper')).toMatchObject({ kind: 'module', xmlPath: 'mapper.xml' });
        expect(bundle.files['mapper/images/arrow.png']).toEqual(new Uint8Array([7]));
        expect(bundle.profile.automation.aliases.some(a => a.name === 'mapper' && a.packageName === 'mapper')).toBe(true);
    });

    it('stores XML given for an archive module under an XML\'s name', () => {
        const bundle = addModuleToBundle(bare(), 'mapper', strToU8(moduleXml('mapper')), undefined, 'mapper.xml');
        expect(bundle.packages.find(p => p.name === 'mapper')).toMatchObject({ xmlPath: 'mapper.xml' });
        expect(Object.keys(bundle.files)).toEqual(['mapper/mapper.xml']);
    });

    it('goes by the file name, as Mudlet does, not by sniffing', () => {
        const bundle = addModuleToBundle(bare(), 'mapper', strToU8('not a zip'), undefined, 'mapper.mpackage');
        expect(bundle.packages.some(p => p.name === 'mapper')).toBe(false);
        expect(bundle.warnings).toEqual(['Module "mapper" was left out: could not unzip mapper.mpackage.']);
    });

    it('is left out with a warning when the archive holds no module XML', () => {
        const bundle = addModuleToBundle(bare(), 'mapper', zipSync({ 'readme.txt': strToU8('hi') }), undefined, 'mapper.mpackage');
        expect(bundle.packages.some(p => p.name === 'mapper')).toBe(false);
        expect(bundle.warnings).toEqual(['Module "mapper" was left out: no package found in mapper.mpackage.']);
    });

    it('imports every XML at the archive\'s root, as desktop does', () => {
        const bundle = addModuleToBundle(bare(), 'mapper', zipSync({
            'a.xml': strToU8(moduleXml('first')),
            'b.xml': strToU8(moduleXml('second')),
        }), undefined, 'mapper.mpackage');
        const names = bundle.profile.automation.aliases.filter(a => a.packageName === 'mapper' && !a.isGroup).map(a => a.name);
        expect(names).toEqual(['first', 'second']);
    });

    it('keeps every entry inside the module\'s folder', () => {
        const bundle = addModuleToBundle(bare(), 'mapper', zipSync({
            'mapper.xml': strToU8(moduleXml('mapper')),
            '../escaped.lua': strToU8('-- outside'),
            'a/../../escaped2.lua': strToU8('-- outside'),
        }), undefined, 'mapper.mpackage');
        expect(Object.keys(bundle.files).sort()).toEqual(['mapper/mapper.mpackage', 'mapper/mapper.xml']);
    });

    it('refuses a module whose name would climb out of its folder', () => {
        const bundle = buildMudletProfileBundle({
            'P/current/1.xml': strToU8(saveWith('<key>../other</key><filepath>/x/evil.mpackage</filepath><zipSync>0</zipSync><globalSave>0</globalSave><priority>0</priority>')),
            'P/evil.mpackage': mapperArchive(),
        });
        expect(resolveModulesFromTree(bundle)).toEqual({ resolved: [], unresolved: [] });
        addModuleToBundle(bundle, '../other', mapperArchive(), undefined, 'evil.mpackage');
        expect(Object.keys(bundle.files).some(k => k.startsWith('..') || k.includes('/../'))).toBe(false);
        expect(bundle.warnings).toEqual(Array(2).fill('Module "../other" was left out: its name can\'t be a folder in the profile.'));
    });
});

describe('review follow-ups', () => {
    it('resolves a module whose file the player kept elsewhere in the profile', () => {
        const files = desktopExport();
        delete files['Achaea/ui/ui.xml'];
        files['Achaea/scripts/ui.xml'] = strToU8(moduleXml('ui'));
        const [bundle] = extractMudletProfileZipAll(zipSync(files));
        expect(importLikeTheConnectionScreen(bundle)).toEqual([]);
        expect(bundle.packages.find(p => p.name === 'ui')?.xmlVfsPath).toBe('scripts/ui.xml');
    });

    it('takes desktop\'s unpacked copy when the archive beside it won\'t unpack', () => {
        const files = desktopExport();
        files['Achaea/mapper/mapper.mpackage'] = strToU8('truncated');
        const [bundle] = extractMudletProfileZipAll(zipSync(files));
        expect(importLikeTheConnectionScreen(bundle)).toEqual([]);
        expect(bundle.warnings).toEqual([]);
        expect(bundle.packages.find(p => p.name === 'mapper')).toMatchObject({ kind: 'module', xmlPath: 'mapper.xml' });
    });
});

// Every profile open replays an archive module through reloadModuleFromVfs, the
// same code an in-app .mpackage install reloads through
describe('reopening a profile with an imported archive module', () => {
    function memoryVfs(root: string, files: Record<string, Uint8Array>) {
        const m = new Map(Object.entries(files).map(([k, v]) => [`${root}/${k}`, v]));
        const under = (p: string) => [...m.keys()].filter(k => k === p || k.startsWith(`${p}/`));
        const vfs = {
            profilePath: root,
            exists: (p: string) => under(p).length > 0,
            stat: (p: string) => (m.has(p) ? { type: 'file' } : under(p).length ? { type: 'dir' } : null),
            rmdir: (p: string) => { for (const k of under(p)) m.delete(k); },
            mkdir: () => {},
            writeFile: (p: string, t: string) => { m.set(p, strToU8(t)); },
            writeBinaryFile: (p: string, b: Uint8Array) => { m.set(p, b); },
            readBinaryFile: (p: string) => m.get(p)!,
            readFile: (p: string) => new TextDecoder().decode(m.get(p)!),
            rename: (from: string, to: string) => { for (const k of under(from)) { m.set(to + k.slice(from.length), m.get(k)!); m.delete(k); } },
            flush: async () => {},
        };
        return { vfs: vfs as unknown as ProfileVFS, has: (p: string) => m.has(`${root}/${p}`) };
    }

    function importAndReopen(archiveName: string) {
        const archive = zipSync({ 'Foo.xml': strToU8(moduleXml('foo')), 'config.lua': strToU8('mpackage = "Foo"\n') });
        const bundle = buildMudletProfileBundle({
            'P/current/1.xml': strToU8(saveWith(`<key>Foo</key><filepath>/x/${archiveName}</filepath><zipSync>0</zipSync><globalSave>0</globalSave><priority>0</priority>`)),
            [`P/Foo/${archiveName}`]: archive,
            'P/Foo/settings.lua': strToU8('-- mine'),
        });
        expect(importLikeTheConnectionScreen(bundle)).toEqual([]);
        const manifest = bundleToConnectionData(bundle, 'now', '/p').packages.find(p => p.name === 'Foo')!;
        const { vfs, has } = memoryVfs('/p', bundle.files);
        const data = reloadModuleFromVfs(manifest, vfs);
        return { manifest, has, data };
    }

    it('reloads from the archive when it is named after the module', () => {
        const { manifest, has, data } = importAndReopen('Foo.mpackage');
        expect(manifest.sourcePath).toBe('/p/Foo/Foo.mpackage');
        expect(data.aliases.some(a => a.name === 'foo')).toBe(true);
        expect(has('Foo/settings.lua')).toBe(true);
    });

    // desktop names the module from config.lua, the archive keeps its file name
    it('reloads from an archive named otherwise and keeps the module\'s folder', () => {
        const { manifest, has, data } = importAndReopen('Foo-1.2.mpackage');
        expect(manifest.sourcePath).toBe('/p/Foo/Foo-1.2.mpackage');
        expect(data.aliases.some(a => a.name === 'foo')).toBe(true);
        expect(has('Foo/settings.lua')).toBe(true);
        expect(has('Foo/Foo-1.2.mpackage')).toBe(true);
    });
});

describe('a module kept inside another package\'s folder', () => {
    it('is found where its own path says it is', () => {
        const files = desktopExport();
        delete files['Achaea/dup/init.xml'];
        files['Achaea/current/2026-10-03#12-00-00.xml'] = strToU8(desktopSave.replace('/home/me/dup/init.xml', '/home/me/.config/mudlet/profiles/Achaea/somepkg/init.xml'));
        const [bundle] = extractMudletProfileZipAll(zipSync(files));
        expect(importLikeTheConnectionScreen(bundle)).toEqual([]);
        expect(bundle.packages.find(p => p.name === 'dup')?.xmlVfsPath).toBe('somepkg/init.xml');
    });
});
