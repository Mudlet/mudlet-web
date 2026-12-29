// @vitest-environment node
//
// Node env + a mocked Lua runtime, as in serverGuiInstalled.test.ts.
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

const CONN = 'offered-map-conn';
const URL_OFFERED = 'https://example.invalid/maps/map.xml';

// Mudlet's Host::downloadOfferedMapOnce: the first map a game offers downloads
// by itself, but only into a map with no rooms and only once in the profile's life.
describe('the first map a game offers over Client.Map', () => {
    let engine: InstanceType<typeof ScriptingEngine>;
    let session: InstanceType<typeof MudSession>;
    let download: ReturnType<typeof vi.fn>;

    const start = () => {
        session = new MudSession();
        engine = new ScriptingEngine(
            session, new AliasEngine(), new TriggerEngine(), new TimerEngine(), new KeyEngine(), CONN,
        );
        download = vi.fn(async () => true);
        (engine as unknown as { downloadMap: unknown }).downloadMap = download;
    };
    const stop = () => { try { engine.destroy(); } catch { /* teardown best-effort */ } };
    const offer = (value: unknown = { url: URL_OFFERED }) => session.events.emit('gmcp', { path: 'Client.Map', value });
    const decided = () => useAppStore.getState().connectionProfile[CONN]?.offeredMapDecided;

    beforeEach(() => {
        useAppStore.setState(s => ({
            connections: [...s.connections.filter(c => c.id !== CONN), { id: CONN, name: 'Map', url: 'ws://localhost' }],
        }));
        useAppStore.getState().patchConnectionProfile(CONN, { offeredMapDecided: undefined });
        start();
    });
    afterEach(stop);

    it('downloads into an empty map, once', () => {
        offer();
        expect(download).toHaveBeenCalledTimes(1);
        expect(decided()).toBe(true);
        offer();
        offer({ url: 'https://example.invalid/maps/other.xml' });
        expect(download).toHaveBeenCalledTimes(1);
        // Nor when the profile is opened again.
        stop();
        start();
        offer();
        expect(download).not.toHaveBeenCalled();
        expect(session.windows.mmpMapLocation).toBe(URL_OFFERED);
    });

    it('never replaces a map with rooms, and takes that as the one chance', () => {
        session.windows.mapStore.addRoom(1);
        offer();
        expect(download).not.toHaveBeenCalled();
        expect(decided()).toBe(true);
    });

    it('stays undecided for an offer with no address', () => {
        offer({});
        offer('nonsense');
        expect(download).not.toHaveBeenCalled();
        expect(decided()).toBeUndefined();
    });

    it('stays undecided for an offer that is not at a web address, so a later one still downloads', () => {
        offer({ url: 'file:///home/me/map.xml' });
        expect(download).not.toHaveBeenCalled();
        expect(decided()).toBeUndefined();
        expect(session.windows.mmpMapLocation).toBe('');
        offer();
        expect(download).toHaveBeenCalledTimes(1);
        expect(decided()).toBe(true);
    });

    it('leaves a stored map that could not be read, which looks empty', () => {
        vi.spyOn(session.windows, 'lastMapLoadError', 'get').mockReturnValue('unreadable');
        offer();
        expect(download).not.toHaveBeenCalled();
        expect(decided()).toBeUndefined();
    });

    it('waits for a later offer while another map is loading or downloading', () => {
        const progress = vi.spyOn(session.windows, 'getMapLoadProgress').mockReturnValue({ phase: 'reading', loaded: 0, total: 0 } as never);
        offer();
        progress.mockReturnValue(null);
        (engine as unknown as { mapDownloadRunning: boolean }).mapDownloadRunning = true;
        offer();
        expect(download).not.toHaveBeenCalled();
        expect(decided()).toBeUndefined();
        (engine as unknown as { mapDownloadRunning: boolean }).mapDownloadRunning = false;
        offer();
        expect(download).toHaveBeenCalledTimes(1);
    });

    it('leaves a room made during the download, which the Download button still replaces', async () => {
        const realDownload = ScriptingEngine.prototype.downloadMap.bind(engine);
        (engine as unknown as { downloadMap: unknown }).downloadMap = realDownload;
        const load = vi.spyOn(session.windows, 'loadMapXml').mockReturnValue(true);
        let arrive!: (response: Response) => void;
        const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(resolve => { arrive = resolve; }));
        const idle = () => !(engine as unknown as { mapDownloadRunning: boolean }).mapDownloadRunning;
        try {
            offer();
            await vi.waitFor(() => expect(fetched).toHaveBeenCalledTimes(1));
            session.windows.mapStore.addRoom(1);
            arrive(new Response('<map/>'));
            await vi.waitFor(() => expect(idle()).toBe(true));
            expect(load).not.toHaveBeenCalled();

            const pressed = realDownload();
            await vi.waitFor(() => expect(fetched).toHaveBeenCalledTimes(2));
            arrive(new Response('<map/>'));
            expect(await pressed).toBe(true);
            expect(load).toHaveBeenCalledTimes(1);
        } finally {
            fetched.mockRestore();
        }
    });
});
