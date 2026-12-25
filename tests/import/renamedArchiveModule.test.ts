// @vitest-environment node
//
// An archive module whose file is named otherwise than the module — the usual
// shape for a versioned package, `ui-1.2.mpackage` whose config.lua says
// `mpackage = "ui"` — imported from a desktop profile and reopened through the
// real reloadModuleFromVfs over a real ProfileVFS, then exported again.
import { describe, it, expect, beforeAll } from 'vitest';
import { strFromU8, strToU8, zipSync } from 'fflate';
import { configure, InMemory, mkdirSync } from '@zenfs/core';
import { addModuleToBundle, buildMudletProfileBundle, resolveModulesFromTree, type MudletProfileBundle } from '../../src/import/mudletProfileImport';
import { bundleToConnectionData } from '../../src/import/applyMudletProfile';
import { exportModules } from '../../src/import/mudletProfileExport';
import { reloadModuleFromVfs } from '../../src/import/packageInstaller';
import { parseMudletXml } from '../../src/import/mudletXmlImport';
import { ProfileVFS } from '../../src/scripting/vfs/ProfileVFS';
import type { PackageManifest } from '../../src/storage/schema';

// node, for ZenFS; the XML reader and writer still want the DOM
const { Window } = await import('happy-dom');
const win = new Window();
Object.assign(globalThis, { DOMParser: win.DOMParser, XMLSerializer: win.XMLSerializer });

const moduleXml = (alias: string) => `<?xml version="1.0" encoding="UTF-8"?>
<MudletPackage version="1.001">
  <AliasPackage>
    <Alias isActive="yes" isFolder="no"><name>${alias}</name><command></command><regex>^${alias}$</regex><script></script></Alias>
  </AliasPackage>
</MudletPackage>`;

const save = (key: string, file: string, sync: boolean) => `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE MudletPackage>
<MudletPackage version="1.001">
  <HostPackage>
    <Host><name>P</name>
      <mInstalledModules>
        <key>${key}</key><filepath>/home/me/${file}</filepath><zipSync>${sync ? 1 : 0}</zipSync><globalSave>0</globalSave><priority>0</priority>
      </mInstalledModules>
      <url>example.com</url><port>23</port>
    </Host>
  </HostPackage>
</MudletPackage>`;

/** Two XMLs at the root, as desktop's Host::installPackage loads every one. */
const uiArchive = () => zipSync({
    'a.xml': strToU8(moduleXml('first')),
    'b.xml': strToU8(moduleXml('second')),
    'config.lua': strToU8('mpackage = "ui"\n'),
    'images/arrow.png': new Uint8Array([7]),
});

function importBundle(files: Record<string, Uint8Array>, key: string, file: string, sync = false): MudletProfileBundle {
    const bundle = buildMudletProfileBundle({ 'P/current/1.xml': strToU8(save(key, file, sync)), ...files });
    const { resolved, unresolved } = resolveModulesFromTree(bundle);
    expect(unresolved).toEqual([]);
    for (const r of resolved) addModuleToBundle(bundle, r.ref, r.xmlBytes, r.path);
    return bundle;
}

let n = 0;
/** A real ProfileVFS over an in-memory ZenFS, holding the bundle's files. */
function vfsWith(files: Record<string, Uint8Array>): ProfileVFS {
    const Ctor = ProfileVFS as unknown as new (id: string, fs: unknown, source: string) => ProfileVFS;
    const vfs = new Ctor(`renamed-archive-${++n}`, {}, 'idb');
    mkdirSync(vfs.profilePath, { recursive: true });
    for (const [path, bytes] of Object.entries(files)) {
        const abs = `${vfs.profilePath}/${path}`;
        vfs.mkdir(abs.substring(0, abs.lastIndexOf('/')));
        vfs.writeBinaryFile(abs, bytes);
    }
    return vfs;
}

const aliasNames = (data: { aliases: { name: string; isGroup?: boolean }[] }) =>
    data.aliases.filter(a => !a.isGroup).map(a => a.name).sort();

describe('a renamed archive module', () => {
    beforeAll(async () => {
        await configure({ mounts: { '/': InMemory } });
    });

    const files = () => ({
        'P/ui/ui-1.2.mpackage': uiArchive(),
        // desktop's own unpacked copy, and a file the module wrote for itself
        'P/ui/a.xml': strToU8(moduleXml('first')),
        'P/ui/b.xml': strToU8(moduleXml('second')),
        'P/ui/settings.lua': strToU8('-- mine'),
    });

    function imported(): { manifest: PackageManifest; vfs: ProfileVFS } {
        const bundle = importBundle(files(), 'ui', 'ui-1.2.mpackage');
        const vfs = vfsWith(bundle.files);
        const manifest = bundleToConnectionData(bundle, 'now', vfs.profilePath).packages.find(p => p.name === 'ui')!;
        return { manifest, vfs };
    }

    it('is reloaded from its archive', () => {
        const { manifest, vfs } = imported();
        expect(manifest.sourcePath).toBe(`${vfs.profilePath}/ui/ui-1.2.mpackage`);
    });

    it('keeps every root XML across reopens, and its folder\'s own files', () => {
        const { manifest, vfs } = imported();
        for (let open = 0; open < 2; open++) {
            const out: { manifest?: PackageManifest } = {};
            const data = reloadModuleFromVfs(manifest, vfs, undefined, out);
            expect(aliasNames(data)).toEqual(['first', 'second']);
            expect(out.manifest?.name).toBe('ui');
            expect(vfs.exists(`${vfs.profilePath}/ui/ui-1.2.mpackage`)).toBe(true);
            expect(vfs.readFile(`${vfs.profilePath}/ui/settings.lua`)).toBe('-- mine');
            expect(vfs.exists(`${vfs.profilePath}/ui/images/arrow.png`)).toBe(true);
            // nothing was unpacked under the archive's own name
            expect(vfs.exists(`${vfs.profilePath}/ui-1.2`)).toBe(false);
        }
    });

    it('never unpacks an entry over the archive it reloads from', () => {
        const archive = zipSync({
            'a.xml': strToU8(moduleXml('first')),
            'config.lua': strToU8('mpackage = "ui"\n'),
            'ui-1.2.mpackage': strToU8('not the archive'),
        });
        const bundle = importBundle({ 'P/ui/ui-1.2.mpackage': archive }, 'ui', 'ui-1.2.mpackage');
        const vfs = vfsWith(bundle.files);
        const manifest = bundleToConnectionData(bundle, 'now', vfs.profilePath).packages.find(p => p.name === 'ui')!;
        reloadModuleFromVfs(manifest, vfs);
        expect(new Uint8Array(vfs.readBinaryFile(manifest.sourcePath!))).toEqual(archive);
        expect(aliasNames(reloadModuleFromVfs(manifest, vfs))).toEqual(['first']);
    });

    // Found by file name in a folder named after the archive itself: a reload
    // from there would stage in that folder and move it over the module's.
    it('keeps its folder\'s own files when the archive sits in a folder of its own file name', () => {
        const bundle = importBundle({ 'P/ui-1.2/ui-1.2.mpackage': uiArchive() }, 'ui', 'ui-1.2.mpackage');
        const vfs = vfsWith(bundle.files);
        const manifest = bundleToConnectionData(bundle, 'now', vfs.profilePath).packages.find(p => p.name === 'ui')!;
        expect(manifest.sourcePath).toBe(`${vfs.profilePath}/ui/ui-1.2.mpackage`);
        vfs.writeFile(`${vfs.profilePath}/ui/settings.lua`, '-- mine');
        for (let open = 0; open < 2; open++) {
            const out: { manifest?: PackageManifest } = {};
            expect(aliasNames(reloadModuleFromVfs(manifest, vfs, undefined, out))).toEqual(['first', 'second']);
            expect(out.manifest?.sourcePath).toBe(manifest.sourcePath);
            expect(vfs.readFile(`${vfs.profilePath}/ui/settings.lua`)).toBe('-- mine');
        }
        // the profile's own copy is left where it was
        expect(vfs.exists(`${vfs.profilePath}/ui-1.2/ui-1.2.mpackage`)).toBe(true);
    });

    it('is exported as an archive module, not as one of its XMLs', () => {
        const bundle = importBundle(files(), 'ui', 'ui-1.2.mpackage');
        const profilePath = '/profiles/x';
        const data = bundleToConnectionData(bundle, 'now', profilePath);
        const { entries, generated } = exportModules({ data: { version: 1, ...data }, files: bundle.files, profilePath });
        expect(entries).toEqual([{ key: 'ui', sync: false, priority: 0, filepath: 'modules/ui-1.2.mpackage' }]);
        expect(generated['modules/ui-1.2.mpackage']).toEqual(bundle.files['ui/ui-1.2.mpackage']);
        expect(Object.keys(generated).some(p => /\.xml$/i.test(p))).toBe(false);
    });
});

describe('a synced archive module', () => {
    // Desktop syncs into `<module>.xml` inside the archive (Host::updateModuleZip),
    // so an archive whose original XML was named otherwise holds both, and the
    // stale one sorts first.
    it('syncs to and reloads from <module>.xml over a stale sibling', () => {
        const archive = zipSync({
            'init.xml': strToU8(moduleXml('stale')),
            'ui.xml': strToU8(moduleXml('current')),
            'config.lua': strToU8('mpackage = "ui"\n'),
        });
        const bundle = importBundle({
            'P/ui/ui-1.2.mpackage': archive,
            'P/ui/init.xml': strToU8(moduleXml('stale')),
            'P/ui/ui.xml': strToU8(moduleXml('current')),
        }, 'ui', 'ui-1.2.mpackage', true);
        const manifest = bundleToConnectionData(bundle, 'now', '/p').packages.find(p => p.name === 'ui')!;
        expect(manifest).toMatchObject({ sync: true, xmlPath: 'ui.xml' });
        expect(manifest.sourcePath).toBeUndefined();
    });

    // Never synced on desktop, so no `<module>.xml` yet: every root XML has to
    // survive the reopen and the round trip, not only the first.
    it('keeps every root XML when it has no <module>.xml yet', () => {
        const bundle = importBundle({ 'P/ui/ui-1.2.mpackage': uiArchive() }, 'ui', 'ui-1.2.mpackage', true);
        const vfs = vfsWith(bundle.files);
        const data = bundleToConnectionData(bundle, 'now', vfs.profilePath);
        const manifest = data.packages.find(p => p.name === 'ui')!;
        expect(manifest).toMatchObject({ sync: true, xmlPath: 'ui.xml' });
        expect(aliasNames(reloadModuleFromVfs(manifest, vfs))).toEqual(['first', 'second']);
        // reopened, nothing is there twice
        expect(aliasNames(bundle.profile.automation)).toEqual(['first', 'second']);

        const { entries, generated } = exportModules({ data: { version: 1, ...data }, files: bundle.files, profilePath: vfs.profilePath });
        expect(entries).toEqual([{ key: 'ui', sync: true, priority: 0, filepath: 'modules/ui.xml' }]);
        const exported = parseMudletXml(strFromU8(generated['modules/ui.xml']), { packageName: 'ui' });
        expect(aliasNames(exported)).toEqual(['first', 'second']);
    });
});
