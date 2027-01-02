// @vitest-environment node
//
// Node env with the Lua runtime mocked away, as in clientMediaParity.test.ts,
// which says why.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../src/scripting/lua/LuaRuntime', () => ({
    LuaRuntime: {
        create: () => Promise.resolve({
            load: () => {}, emitEvent: () => {}, processInput: () => false,
            runWithMatches: () => {}, destroy: () => {},
            evalTriggerPattern: () => false, startSpeedWalk: () => {},
            setGmcpValue: () => {},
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

// After the imports: see clientMediaParity.test.ts.
const noopDom = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', hidden: false };
const g = globalThis as Record<string, unknown>;
g.window = { innerWidth: 1024, innerHeight: 768, ...noopDom, matchMedia: () => ({ matches: false, ...noopDom }) };
g.document = noopDom;

// GMCP Client.Media with `type: "video"`. The player itself has its tests in
// tests/ui/videoPlayback.test.ts.

const CONN = 'client-media-video-conn';
const FILE = '/profiles/p/media/a.mp4';

describe('GMCP Client.Media video', () => {
  let engine: InstanceType<typeof ScriptingEngine>;
  let session: InstanceType<typeof MudSession>;
  let resolve: ReturnType<typeof vi.spyOn>;
  let play: ReturnType<typeof vi.spyOn>;
  const sounds: ReturnType<typeof vi.spyOn>[] = [];

  const internals = () => engine as unknown as {
    handleClientMedia: (action: string, value: unknown) => Promise<void>;
    resolveMediaFile: (...args: unknown[]) => Promise<string | null>;
  };
  const media = (action: string, value: unknown) => internals().handleClientMedia(action, value);

  beforeEach(() => {
    useAppStore.setState(s => ({
      connections: [...s.connections.filter(c => c.id !== CONN), { id: CONN, name: 'Video', url: 'ws://localhost' }],
    }));
    session = new MudSession();
    engine = new ScriptingEngine(
      session, new AliasEngine(), new TriggerEngine(), new TimerEngine(), new KeyEngine(), CONN,
    );
    resolve = vi.spyOn(internals(), 'resolveMediaFile').mockResolvedValue(FILE);
    play = vi.spyOn(session.videos, 'play').mockResolvedValue(true);
    sounds.length = 0;
    for (const how of ['playSound', 'playMusic', 'preload', 'stopSounds', 'stopMusic', 'pauseSounds', 'pauseMusic'] as const) {
      sounds.push(vi.spyOn(session.sounds, how).mockReturnValue(undefined as never));
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    try { engine.destroy(); } catch { /* teardown best-effort */ }
  });
  const noSound = () => { for (const spy of sounds) expect(spy).not.toHaveBeenCalled(); };

  it('downloads a video and plays it as the game asked', async () => {
    const playFound = vi.spyOn(session.videos, 'playFound');
    await media('play', {
      type: 'Video', name: 'a.mp4', url: 'https://example.invalid/v/', key: 'tv', tag: 'Intro', volume: '70',
      loops: 2, start: 1000, finish: 5000, continue: 'false', close: true, caption: 'A gate opens',
    });
    expect(resolve).toHaveBeenCalledWith('a.mp4', 'https://example.invalid/v/', expect.anything(), expect.anything());
    expect(await playFound.mock.results[0].value).toBe(false);
    expect(playFound).toHaveBeenCalledWith(expect.any(Function), {
      name: 'a.mp4', origin: 'game', key: 'tv', tag: 'intro', volume: 70,
      loops: 2, start: 1000, finish: 5000, continue: false, close: true, caption: 'A gate opens',
    });
    noSound();
  });

  it('streams from the address instead of downloading, over http and https only', async () => {
    await media('default', { url: 'https://example.invalid/media' });
    await media('play', { type: 'video', name: 'v/a b.mp4', key: 'tv', stream: 'true' });
    expect(play).toHaveBeenLastCalledWith('https://example.invalid/media/v/a%20b.mp4', expect.objectContaining({ name: 'v/a b.mp4' }));
    for (const url of ['file:///etc/', 'javascript:alert(1)//', 'not a url']) {
      await media('play', { type: 'video', name: 'a.mp4', key: 'tv', url, stream: true });
    }
    expect(play).toHaveBeenCalledOnce();
    // No volume means "only fetch", and a stream has nothing to fetch. It resumes nothing either.
    const resume = vi.spyOn(session.videos, 'resume');
    await media('play', { type: 'video', name: 'a.mp4', key: 'tv', url: 'https://example.invalid/', stream: true, volume: 0 });
    expect(play).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('fetches ahead on a Load, and on a Play at no volume', async () => {
    await media('load', { type: 'video', name: 'a.mp4' });
    await media('play', { type: 'video', name: 'a.mp4', key: 'tv', volume: 0 });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(play).not.toHaveBeenCalled();
    noSound();
  });

  it('resumes before it looks for a file, also by key alone', async () => {
    const resume = vi.spyOn(session.videos, 'resume').mockReturnValue(true);
    await media('play', { type: 'video', key: 'tv' });
    await media('play', { type: 'video', key: 'tv', name: 'a.mp4', tag: 'X' });
    expect(resume.mock.calls).toEqual([
      [{ name: undefined, key: 'tv', tag: undefined, origin: 'game' }],
      [{ name: 'a.mp4', key: 'tv', tag: 'x', origin: 'game' }],
    ]);
    expect(resolve).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  it('stops and pauses videos, and leaves the sounds alone', async () => {
    const stop = vi.spyOn(session.videos, 'stop');
    const pause = vi.spyOn(session.videos, 'pause');
    await media('stop', { type: 'video', key: 'tv' });
    await media('pause', { type: 'video', tag: 'X' });
    expect(stop).toHaveBeenCalledWith({ name: undefined, key: 'tv', tag: undefined, origin: 'game' });
    expect(pause).toHaveBeenCalledWith({ name: undefined, key: undefined, tag: 'x', origin: 'game' });
    noSound();
  });

  it('reaches every kind without a type, and no video with another one', async () => {
    const stop = vi.spyOn(session.videos, 'stop');
    const pause = vi.spyOn(session.videos, 'pause');
    await media('stop', {});
    await media('pause', {});
    expect(stop).toHaveBeenCalledOnce();
    expect(pause).toHaveBeenCalledOnce();
    await media('stop', { type: 'sound' });
    await media('pause', { type: 'music' });
    expect(stop).toHaveBeenCalledOnce();
    expect(pause).toHaveBeenCalledOnce();
  });

  describe('while a video is being downloaded', () => {
    const files: Record<string, (path: string | null) => void> = {};
    beforeEach(() => {
      play.mockRestore();
      resolve.mockImplementation(((name: string) => new Promise(done => { files[name] = done; })) as never);
      session.videos.setLoader(async () => new ArrayBuffer(4));
    });
    const shown: string[] = [];
    beforeEach(() => {
      shown.length = 0;
      vi.spyOn(session.videos as unknown as { mount: (r: { name: string }) => null }, 'mount')
        .mockImplementation(({ name }) => { shown.push(name); return null; });
    });
    const ask = (name: string, key = 'tv') => media('play', { type: 'video', name, key });

    it('a stop or the end of all media reaches it', async () => {
      for (const stop of [{ type: 'video', key: 'tv' }, { name: 'a.mp4' }, {}]) {
        const asked = ask('a.mp4');
        await media('stop', stop);
        files['a.mp4'](FILE);
        await asked;
      }
      expect(shown).toEqual([]);
    });

    it('a stop for another video or for sounds does not', async () => {
      const asked = ask('a.mp4');
      await media('stop', { type: 'video', key: 'other' });
      await media('stop', { type: 'sound' });
      files['a.mp4'](FILE);
      await asked;
      expect(shown).toEqual(['a.mp4']);
    });

    it('the last one asked for with a key plays, whichever arrives first', async () => {
      const first = ask('a.mp4');
      const second = ask('b.mp4');
      files['b.mp4']('/profiles/p/media/b.mp4');
      await second;
      files['a.mp4'](FILE);
      await first;
      expect(shown).toEqual(['b.mp4']);
    });

    it('one that arrives plays until the one asked for after it does', async () => {
      const first = ask('a.mp4');
      const second = ask('b.mp4');
      files['a.mp4'](FILE);
      await first;
      expect(shown).toEqual(['a.mp4']);
      files['b.mp4']('/profiles/p/media/b.mp4');
      await second;
      expect(shown).toEqual(['a.mp4', 'b.mp4']);
    });

    it('a later one that cannot be had takes nothing away', async () => {
      const first = ask('a.mp4');
      const second = ask('b.mp4');
      files['b.mp4'](null);
      await second;
      files['a.mp4'](FILE);
      await first;
      expect(shown).toEqual(['a.mp4']);
    });
  });
});

describe('where the key of a video leads', () => {
  it('finds a label before a window, and neither for another name', () => {
    const session = new MudSession();
    session.labels.create('tv', { x: 0, y: 0, width: 10, height: 10, fillBackground: true });
    const v = { element: {} as HTMLVideoElement, attached: vi.fn(), lost: vi.fn() };
    const label = session.videoSurface('tv')!;
    label.attach(v);
    expect(session.labels.get('tv')?.video).toBe(v);
    label.hide!();
    expect(session.labels.get('tv')?.visible).toBe(false);
    label.detach(v);
    expect(session.labels.get('tv')?.video).toBeUndefined();
    session.windows.open('uw', { title: 'uw' } as Parameters<typeof session.windows.open>[1]);
    expect(session.videoSurface('uw')?.hide).toBeUndefined();
    expect(session.videoSurface('uw')).not.toBeNull();
    expect(session.videoSurface('nowhere')).toBeNull();
    session.destroy();
  });
});
