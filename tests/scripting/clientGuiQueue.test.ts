// @vitest-environment node
//
// Several Client.GUI offers at once, and offers beside a running profile save
// (cTelnet::startNextGUIPackageDownload). Telnet_spec covers the same ground,
// but needs an install to finish under a synchronous run: see
// e2e/knownDivergences.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/scripting/lua/LuaRuntime', () => ({
    LuaRuntime: {
        create: () => Promise.resolve({
            load: () => {}, emitEvent: () => {}, processInput: () => false,
            runWithMatches: () => {}, destroy: () => {},
            evalTriggerPattern: () => false, startSpeedWalk: () => {}, setGmcpValue: () => {},
        }),
    },
}));


type Download = { url: string; signal?: AbortSignal; finish: () => void; fail: () => void };
const downloads: Download[] = [];
vi.mock('../../src/import/remotePackageInstall', async (orig) => ({
    ...(await orig<typeof import('../../src/import/remotePackageInstall')>()),
    downloadFromUrl: vi.fn((url: string, _proxy?: string, signal?: AbortSignal) => new Promise<Uint8Array>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
        downloads.push({
            url, signal,
            finish: () => resolve(new Uint8Array([1])),
            fail: () => reject(new Error('Failed to fetch')),
        });
    })),
}));
vi.mock('../../src/import/packageInstaller', async (orig) => ({
    ...(await orig<typeof import('../../src/import/packageInstaller')>()),
    installPackageFromBytes: vi.fn((filename: string) => ({
        manifest: { name: filename.replace(/\.[^.]+$/, ''), version: '1.0', files: [] },
        data: { scripts: [], aliases: [], triggers: [], timers: [], keys: [], buttons: [] },
    })),
    uninstallPackageFiles: vi.fn(async () => {}),
}));

const { MudSession } = await import('../../src/mud/MudSession');
const { AliasEngine } = await import('../../src/mud/aliases/AliasEngine');
const { TriggerEngine } = await import('../../src/mud/triggers/TriggerEngine');
const { TimerEngine } = await import('../../src/mud/timers/TimerEngine');
const { KeyEngine } = await import('../../src/mud/keybindings/KeyEngine');
const { ScriptingEngine } = await import('../../src/scripting/ScriptingEngine');
const { useAppStore } = await import('../../src/storage/appStore');

const noopDom = {
    addEventListener() {}, removeEventListener() {},
    visibilityState: 'visible', hidden: false,
    querySelectorAll: () => [] as unknown[],
};
const g = globalThis as Record<string, unknown>;
g.window = { innerWidth: 1024, innerHeight: 768, ...noopDom, matchMedia: () => ({ matches: false, ...noopDom }) };
g.document = noopDom;

const CONN = 'client-gui-queue-conn';
const url = (name: string) => `https://example.invalid/${name}.mpackage`;

describe('Client.GUI offers queue', () => {
    let engine: InstanceType<typeof ScriptingEngine>;
    let session: InstanceType<typeof MudSession>;
    let timers: InstanceType<typeof TimerEngine>;

    beforeEach(() => {
        downloads.length = 0;
        useAppStore.setState(s => ({
            connections: s.connections.some(c => c.id === CONN)
                ? s.connections : [...s.connections, { id: CONN, name: 'GUI', url: 'ws://localhost' }],
            connectionPackages: { ...s.connectionPackages, [CONN]: [] },
        }));
        session = new MudSession();
        timers = new TimerEngine();
        engine = new ScriptingEngine(
            session, new AliasEngine(), new TriggerEngine(), timers, new KeyEngine(), CONN,
        );
        (engine as unknown as { vfs: unknown }).vfs = { flush: async () => {}, exists: () => false };
        // The save an install is followed by runs, and writes nothing.
        vi.spyOn(engine, 'saveProfileXml').mockReturnValue({ ok: true, path: '' } as never);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        engine.destroy();
    });

    const offer = (name: string, version = '1', more: Record<string, unknown> = {}) =>
        (engine as unknown as { handleClientGuiInstall: (v: unknown) => Promise<void> })
            .handleClientGuiInstall({ url: url(name), version, ...more });
    const started = () => downloads.map(d => d.url);
    const installed = () => (useAppStore.getState().connectionPackages[CONN] ?? []).map(p => [p.name, p.sourceVersion]);
    const mainText = () => {
        const main = session.consoles.get('main')!;
        return main.getLines(0, main.getLineNumber() + 1).join('\n');
    };
    /** Let promises settle, and the save an install starts end. */
    const settle = () => vi.waitFor(() => expect(engine).toMatchObject({
        saveAfterPackageChangePending: false, profileSaveInFlight: false,
    }));

    it('downloads one at a time, in the order offered, past one that fails', async () => {
        const offers = [offer('ui'), offer('broken'), offer('map')];
        expect(started()).toEqual([url('ui')]);
        expect(mainText()).not.toContain('broken');
        downloads[0].finish();
        await offers[0];
        await vi.waitFor(() => expect(downloads).toHaveLength(2));
        downloads[1].fail();
        await offers[1];
        await vi.waitFor(() => expect(downloads).toHaveLength(3));
        downloads[2].finish();
        await offers[2];
        expect(started()).toEqual([url('ui'), url('broken'), url('map')]);
        expect(installed()).toEqual([['ui', '1'], ['map', '1']]);
    });

    it('keeps the latest of several offers of a waiting package', async () => {
        const first = offer('ui');
        const stale = offer('map', '1');
        const fresh = offer('map', '2');
        await stale;
        downloads[0].finish();
        await first;
        await vi.waitFor(() => expect(downloads).toHaveLength(2));
        downloads[1].finish();
        await fresh;
        expect(downloads).toHaveLength(2);
        expect(installed()).toEqual([['ui', '1'], ['map', '2']]);
    });

    it('starts over when the package being downloaded is offered again', async () => {
        const stale = offer('ui', '1');
        const fresh = offer('ui', '2');
        await stale;
        expect(downloads[0].signal?.aborted).toBe(true);
        expect(downloads).toHaveLength(2);
        downloads[1].finish();
        await fresh;
        expect(installed()).toEqual([['ui', '2']]);
        expect(mainText()).not.toContain('Package download failed');
    });

    it('keeps the old version until its upgrade has its turn', async () => {
        const old = offer('map', '1');
        downloads[0].finish();
        await old;
        await settle();
        const other = offer('ui');
        const upgrade = offer('map', '2');
        await vi.waitFor(() => expect(downloads).toHaveLength(2));
        expect(installed()).toEqual([['map', '1']]);
        expect(mainText()).not.toContain('Upgrading the GUI');
        downloads[1].finish();
        await other;
        await vi.waitFor(() => expect(downloads).toHaveLength(3));
        expect(mainText()).toContain("Upgrading the GUI to new version '2' from version '1'");
        downloads[2].finish();
        await upgrade;
        expect(installed()).toEqual([['ui', '1'], ['map', '2']]);
    });

    it('installs a package that arrives during a save once it ends, and downloads no other before', async () => {
        const first = offer('ui');
        engine.markProfileSaveInFlight();
        const second = offer('map');
        downloads[0].finish();
        // Long enough for the install to have gone ahead, but no timer has run
        // to end the save.
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(installed()).toEqual([]);
        expect(downloads).toHaveLength(1);
        await first;
        expect(installed()).toEqual([['ui', '1']]);
        await vi.waitFor(() => expect(downloads).toHaveLength(2));
        downloads[1].finish();
        await second;
        expect(installed()).toEqual([['ui', '1'], ['map', '1']]);
    });

    it('lets go of a held install and the offers behind it when the profile closes', async () => {
        const first = offer('ui');
        engine.markProfileSaveInFlight();
        const second = offer('map');
        downloads[0].finish();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        engine.destroy();
        await Promise.all([first, second]);
        expect(installed()).toEqual([]);
        expect(downloads).toHaveLength(1);
    });

    it('goes on after a reset that took the end of the save with it', async () => {
        const first = offer('ui');
        engine.markProfileSaveInFlight();
        downloads[0].finish();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        await (engine as unknown as { performReset: () => Promise<void> }).performReset();
        await first;
        expect(installed()).toEqual([['ui', '1']]);
    });

    it('holds an upgrade until the save running when it was offered ends', async () => {
        const old = offer('map', '1');
        downloads[0].finish();
        await old;
        await settle();
        engine.markProfileSaveInFlight();
        const upgrade = offer('map', '2');
        expect(downloads).toHaveLength(1);
        expect(installed()).toEqual([['map', '1']]);
        await vi.waitFor(() => expect(downloads).toHaveLength(2));
        downloads[1].finish();
        await upgrade;
        expect(installed()).toEqual([['map', '2']]);
    });
});
