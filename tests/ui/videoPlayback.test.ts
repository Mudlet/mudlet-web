import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MudSession } from '../../src/mud/MudSession';
import { VideoManager, type VideoSurface } from '../../src/ui/video/VideoManager';

// What desktop's TMedia does with a video: which one a request means, where it
// is shown, and what scripts are told. happy-dom plays nothing, so a test says
// when a video ends or how far it is.

const URL_A = 'https://example.invalid/a.mp4';
const URL_B = 'https://example.invalid/b.mp4';

let mgr: VideoManager;
let main: HTMLElement;
let told: string[];
let surfaces: Map<string, VideoSurface & { el: HTMLElement; hidden: boolean }>;

function surface(name: string, canHide = true) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const s = {
    el, hidden: false,
    attach: vi.fn((v: { element: HTMLVideoElement }) => { el.appendChild(v.element); s.hidden = false; }),
    detach: vi.fn(),
    hide: canHide ? () => { s.hidden = true; } : undefined,
  };
  surfaces.set(name, s);
  return s;
}
const videos = (el: HTMLElement) => Array.from(el.querySelectorAll('video')) as HTMLVideoElement[];
const game = (name: string, more: Record<string, unknown> = {}) => ({ name, origin: 'game' as const, ...more });
/** The element reaches `seconds`, as the browser would report it. */
function reach(el: HTMLVideoElement, seconds: number) {
  el.currentTime = seconds;
  el.dispatchEvent(new Event('timeupdate'));
}

beforeEach(() => {
  document.body.innerHTML = '';
  main = document.createElement('div');
  document.body.appendChild(main);
  surfaces = new Map();
  told = [];
  mgr = new VideoManager();
  mgr.setMountPoint(() => main);
  mgr.setSurfaceFinder(key => surfaces.get(key) ?? null);
  mgr.onStarted = (file, path, key, tag) => { told.push(`started ${file} ${path} ${key} ${tag}`); };
  mgr.onEnded = (file, path, key, tag) => { told.push(`finished ${file} ${path} ${key} ${tag}`); };
});

describe('VideoManager: where a video is shown', () => {
  it('shows it on the surface its key names, and tells scripts the key and tag', async () => {
    const tv = surface('tv');
    expect(await mgr.play(URL_A, game('a.mp4', { key: 'tv', tag: 'intro' }))).toBe(true);
    expect(videos(tv.el)).toHaveLength(1);
    expect(videos(main)).toHaveLength(0);
    videos(tv.el)[0].dispatchEvent(new Event('ended'));
    expect(told).toEqual([`started a.mp4 ${URL_A} tv intro`, `finished a.mp4 ${URL_A} tv intro`]);
    expect(tv.detach).toHaveBeenCalledOnce();
  });

  it("does not play the game's video that has nowhere to go, as Mudlet", async () => {
    expect(await mgr.play(URL_A, game('a.mp4'))).toBe(false);
    expect(await mgr.play(URL_A, game('a.mp4', { key: 'nowhere' }))).toBe(false);
    expect(document.querySelectorAll('video')).toHaveLength(0);
    expect(told).toEqual([]);
  });

  it("still lays a script's video without a surface over the main window", async () => {
    expect(await mgr.play(URL_A, { name: 'a.mp4', key: 'nowhere' })).toBe(true);
    expect(videos(main)).toHaveLength(1);
  });

  it('hides the surface at the end only when asked to', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    videos(tv.el)[0].dispatchEvent(new Event('ended'));
    expect(tv.hidden).toBe(false);
    await mgr.play(URL_A, game('a.mp4', { key: 'tv', close: true }));
    videos(tv.el)[0].dispatchEvent(new Event('ended'));
    expect(tv.hidden).toBe(true);
    await mgr.play(URL_A, game('a.mp4', { key: 'tv', close: true }));
    mgr.stop({ origin: 'game' });
    expect(tv.hidden).toBe(true);
  });

  it('ends with its surface, and plays on when the surface is only moved', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    const shown = tv.attach.mock.calls[0][0] as unknown as { element: HTMLVideoElement; attached(): void; lost(): void };
    // A browser pauses a video that is taken out of the page.
    shown.element.pause();
    shown.attached();
    expect(shown.element.paused).toBe(false);
    mgr.pause({ origin: 'game' });
    shown.attached();
    expect(shown.element.paused).toBe(true);
    shown.lost();
    expect(told.at(-1)).toMatch(/^finished a\.mp4/);
    expect(mgr.getByState(true)).toEqual([]);
  });
});

describe('VideoManager: which video a request means', () => {
  it('leaves a video that plays already alone, and restarts it when told not to continue', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    const [first] = videos(tv.el);
    await mgr.play(URL_A, game('a.mp4', { key: 'tv', volume: 20 }));
    expect(videos(tv.el)).toEqual([first]);
    expect(first.volume).toBeCloseTo(0.2);
    await mgr.play(URL_A, game('a.mp4', { key: 'tv', continue: false }));
    expect(videos(tv.el)).toHaveLength(1);
    expect(videos(tv.el)[0]).not.toBe(first);
    expect(told.map(t => t.split(' ')[0])).toEqual(['started', 'finished', 'started']);
  });

  it('puts another video with the same key in the place of the first', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    await mgr.play(URL_B, game('b.mp4', { key: 'tv' }));
    expect(videos(tv.el).map(v => v.src)).toEqual([URL_B]);
    expect(told.map(t => t.split(' ').slice(0, 2).join(' '))).toEqual(['started a.mp4', 'finished a.mp4', 'started b.mp4']);
  });

  it('a play resumes what was paused, by name or by key alone', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    const [el] = videos(tv.el);
    el.currentTime = 7;
    mgr.pause({ key: 'tv', origin: 'game' });
    expect(el.paused).toBe(true);
    expect(mgr.resume({ key: 'other', origin: 'game' })).toBe(false);
    expect(mgr.resume({ key: 'tv', origin: 'game' })).toBe(true);
    expect(el.paused).toBe(false);
    mgr.pause({ origin: 'game' });
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    expect(videos(tv.el)).toEqual([el]);
    expect(el.paused).toBe(false);
    expect(el.currentTime).toBe(7);
  });

  it('plays a video of its own name rather than resume one from a folder', async () => {
    const tv = surface('tv');
    await mgr.play('https://example.invalid/clips/a.mp4', game('clips/a.mp4', { key: 'tv' }));
    mgr.pause({ key: 'tv' });
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    expect(videos(tv.el).map(v => v.src)).toEqual([URL_A]);
  });

  it('stops and pauses only what the filter names, and only of its own origin', async () => {
    surface('one'); surface('two'); surface('mine');
    await mgr.play(URL_A, game('a.mp4', { key: 'one', tag: 'x' }));
    await mgr.play(URL_B, game('b.mp4', { key: 'two', tag: 'y' }));
    await mgr.play(URL_B, { name: 'b.mp4', key: 'mine' });
    const left = () => mgr.getByState(false).map(v => v.key);
    mgr.pause({ tag: 'x', origin: 'game' });
    expect(left()).toEqual(['two', 'mine']);
    mgr.stop({ name: 'b.mp4', origin: 'game' });
    expect(left()).toEqual(['mine']);
    mgr.stop({ origin: 'game' });
    expect(mgr.getByState(true)).toEqual([]);
    expect(left()).toEqual(['mine']);
    mgr.stop({ key: 'nowhere', origin: 'api' });
    expect(left()).toEqual(['mine']);
    mgr.stop({ origin: 'api' });
    expect(left()).toEqual([]);
  });

  it("lists a video with its key and tag, and finds a file by its bare name", async () => {
    surface('tv');
    await mgr.play(URL_A, { name: 'clips/a.mp4', key: 'tv', tag: 'x', volume: 30 });
    expect(mgr.getByState(false, { key: 'tv', origin: 'api' }))
      .toEqual([{ name: 'clips/a.mp4', path: URL_A, key: 'tv', tag: 'x', volume: 30 }]);
    expect(mgr.getByState(false, { origin: 'game' })).toEqual([]);
    expect(mgr.getByState(false, { tag: 'y' })).toEqual([]);
    mgr.stop({ name: 'a.mp4', origin: 'api' });
    expect(mgr.getByState(false)).toEqual([]);
  });

  it('finds a streamed video by its name, which its address spells otherwise', async () => {
    surface('tv');
    await mgr.play('https://example.invalid/clips/a%20b.mp4', game('clips/a b.mp4', { key: 'tv' }));
    const found = (name: string) => mgr.getByState(false, { name, origin: 'game' }).length;
    expect(['clips/a b.mp4', 'a b.mp4'].map(found)).toEqual([1, 1]);
    expect(['other/a b.mp4', 'b.mp4'].map(found)).toEqual([0, 0]);
  });

  it('a stop for teardown tells nobody', async () => {
    surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    told.length = 0;
    mgr.stopAll();
    expect(document.querySelectorAll('video')).toHaveLength(0);
    expect(told).toEqual([]);
  });
});

describe('VideoManager: how much of it is played', () => {
  it('plays from start to finish as often as asked', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv', start: 2000, finish: 5000, loops: 2 }));
    const [el] = videos(tv.el);
    el.dispatchEvent(new Event('loadedmetadata'));
    expect(el.currentTime).toBe(2);
    reach(el, 4.9);
    expect(told).toHaveLength(1);
    reach(el, 5.1);
    expect(el.currentTime).toBe(2);
    expect(told).toHaveLength(1);
    reach(el, 5.1);
    expect(told.at(-1)).toMatch(/^finished/);
    expect(videos(tv.el)).toEqual([]);
  });

  it('repeats for ever from its start', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv', start: 1000, loops: -1 }));
    const [el] = videos(tv.el);
    for (let i = 0; i < 5; i++) {
      el.currentTime = 9;
      el.dispatchEvent(new Event('ended'));
      expect(el.currentTime).toBe(1);
    }
    expect(told).toHaveLength(1);
  });

  it('is over when the browser cannot play the file', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv', close: true }));
    videos(tv.el)[0].dispatchEvent(new Event('error'));
    expect(told.at(-1)).toMatch(/^finished a\.mp4/);
    expect(tv.hidden).toBe(true);
  });
});

describe('VideoManager: what happens in between', () => {
  /** With the real labels and windows, which end the video another one replaces. */
  const real = () => {
    const session = new MudSession();
    session.labels.create('tv', { x: 0, y: 0, width: 10, height: 10, fillBackground: true });
    session.windows.open('uw', { title: 'uw', kind: 'text' });
    mgr.setSurfaceFinder(key => session.videoSurface(key));
    return session;
  };

  it('a stop reaches a video that is still being read', async () => {
    mgr.setLoader(async () => new ArrayBuffer(8));
    const tv = surface('tv');
    const started = mgr.play('/a.mp4', { name: 'a.mp4', key: 'tv' });
    const other = mgr.play('/b.mp4', { name: 'b.mp4' });
    mgr.stop({ key: 'tv' });
    expect([await started, await other]).toEqual([false, true]);
    expect(videos(tv.el)).toHaveLength(0);
    expect(told.filter(t => t.includes('a.mp4'))).toEqual([]);
  });

  it('the last of two videos asked for with one key is the one that plays', async () => {
    const give: Record<string, () => void> = {};
    mgr.setLoader(path => new Promise(done => { give[path] = () => done(new ArrayBuffer(8)); }));
    const tv = surface('tv');
    const first = mgr.play('/a.mp4', { name: 'a.mp4', key: 'tv' });
    const second = mgr.play('/b.mp4', { name: 'b.mp4', key: 'tv' });
    give['/b.mp4']();
    await second;
    give['/a.mp4']();
    expect(await first).toBe(false);
    expect(mgr.getByState(false).map(v => v.name)).toEqual(['b.mp4']);
    expect(videos(tv.el).filter(v => !v.paused)).toHaveLength(1);
  });

  it('a file that is not there takes nothing away', async () => {
    const tv = surface('tv');
    mgr.setLoader(async path => (path === '/a.mp4' ? new ArrayBuffer(4) : null));
    const asked = [mgr.play('/a.mp4', { name: 'a.mp4', key: 'tv' }), mgr.play('/none.mp4', { name: 'none.mp4', key: 'tv' })];
    expect(await Promise.all(asked)).toEqual([true, false]);
    expect(videos(tv.el)).toHaveLength(1);
  });

  it('a video that arrives in the place of another leaves the next one on its way', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    const found: ((path: string) => void)[] = [];
    const ask = (name: string) => mgr.playFound(() => new Promise(done => { found.push(done); }), game(name, { key: 'tv' }));
    const asked = [ask('b.mp4'), ask('c.mp4')];
    found[0](URL_B);
    await asked[0];
    expect(videos(tv.el).map(v => v.src)).toEqual([URL_B]);
    const urlC = 'https://example.invalid/c.mp4';
    found[1](urlC);
    await asked[1];
    expect(videos(tv.el).map(v => v.src)).toEqual([urlC]);
  });

  it('the video asked for last is the one that plays, also when it was only paused', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    mgr.pause({ key: 'tv' });
    let read: (data: ArrayBuffer) => void = () => {};
    mgr.setLoader(() => new Promise(done => { read = done; }));
    const slow = mgr.play('/media/b.mp4', game('b.mp4', { key: 'tv' }));
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    read(new ArrayBuffer(4));
    expect(await slow).toBe(false);
    expect(videos(tv.el).map(v => v.src)).toEqual([URL_A]);
  });

  it('shows a label again that the replaced video closes', async () => {
    const session = real();
    await mgr.play(URL_A, { name: 'a.mp4', key: 'tv', close: true });
    await mgr.play(URL_B, game('b.mp4', { key: 'tv' }));
    expect(mgr.getByState(false).map(v => v.name)).toEqual(['b.mp4']);
    expect(session.labels.get('tv')?.visible).toBe(true);
  });

  it('plays nothing that a handler for the replaced video ended', async () => {
    const session = real();
    await mgr.play(URL_A, { name: 'a.mp4', key: 'uw' });
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    mgr.onEnded = file => { told.push(`finished ${file}`); session.windows.close('uw'); };
    told = [];
    expect(await mgr.play(URL_B, game('b.mp4', { key: 'uw' }))).toBe(false);
    expect(play).not.toHaveBeenCalled();
    expect(told).toEqual(['finished a.mp4', 'finished b.mp4']);
    play.mockRestore();
  });

  it('a handler that starts a video of its own leaves one playing', async () => {
    real();
    let turns = 0;
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    mgr.onEnded = () => { if (++turns < 20) void mgr.play(URL_A, game('a.mp4', { key: 'tv' })); };
    await mgr.play(URL_B, game('b.mp4', { key: 'tv' }));
    expect(turns).toBeLessThan(4);
    expect(mgr.getByState(false)).toHaveLength(1);
  });

  it('plays a video the browser had blocked when it is asked for again', async () => {
    const tv = surface('tv');
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValueOnce(new DOMException('', 'NotAllowedError'));
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    expect(told).toEqual([]);
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    expect(videos(tv.el)).toHaveLength(1);
    expect(videos(tv.el)[0].paused).toBe(false);
    expect(told).toEqual([`started a.mp4 ${URL_A} tv `]);
    play.mockRestore();
  });

  it('counts a pass once when `finish` is the end of the file', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv', finish: 5000, loops: 2 }));
    const el = videos(tv.el)[0];
    Object.defineProperty(el, 'ended', { configurable: true, get: () => el.currentTime >= 5 });
    reach(el, 5);
    el.dispatchEvent(new Event('ended'));
    expect(mgr.getByState(false)).toHaveLength(1);
    reach(el, 5);
    el.dispatchEvent(new Event('ended'));
    expect(videos(tv.el)).toHaveLength(0);
  });

  it('waits for its window to be shown, also when asked to play again or on', async () => {
    const session = real();
    const pane = document.createElement('div');
    document.body.appendChild(pane);
    session.windows.registerViewport('uw', pane);
    const same = game('a.mp4', { key: 'uw' });
    await mgr.play(URL_A, same);
    const el = videos(pane)[0];
    // A hidden window is taken out of the page, and a browser pauses what was in it.
    pane.remove();
    el.pause();
    await mgr.play(URL_A, same);
    mgr.pause({ key: 'uw' });
    expect(mgr.resume({ key: 'uw' })).toBe(true);
    expect(el.paused).toBe(true);
    document.body.appendChild(pane);
    session.windows.registerViewport('uw', pane);
    expect(el.paused).toBe(false);
  });
});

describe('VideoManager: what it remembers', () => {
  it('no longer counts a video as paused once it plays again by its path', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('clips/a.mp4', { key: 'tv' }));
    mgr.pause({ origin: 'game' });
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    expect(videos(tv.el)).toHaveLength(1);
    expect(videos(tv.el)[0].paused).toBe(false);
    // Nothing is left to resume.
    expect(mgr.resume({ key: 'tv', origin: 'game' })).toBe(false);
  });

  it('a resume takes the place only of what was asked for before it', async () => {
    const tv = surface('tv');
    await mgr.play(URL_A, game('a.mp4', { key: 'tv' }));
    const found: ((path: string) => void)[] = [];
    const ask = (name: string) => mgr.playFound(() => new Promise(done => { found.push(done); }), game(name, { key: 'tv' }));
    const again = ask('a.mp4');
    mgr.pause({ origin: 'game' });
    const next = ask('b.mp4');
    found[0](URL_A);
    expect(await again).toBe(true);
    expect(videos(tv.el)[0].paused).toBe(false);
    found[1](URL_B);
    expect(await next).toBe(true);
    expect(videos(tv.el).map(el => el.src)).toEqual([URL_B]);
  });

  it('a purge stops the videos and forgets what was fetched ahead', async () => {
    surface('tv');
    const loader = vi.fn(async () => new ArrayBuffer(1));
    mgr.setLoader(loader);
    await mgr.preload('/media/a.mp4');
    await mgr.play('/media/a.mp4', game('a.mp4', { key: 'tv' }));
    expect(loader).toHaveBeenCalledOnce();
    mgr.purgeCache();
    expect(document.querySelectorAll('video')).toHaveLength(0);
    await mgr.play('/media/a.mp4', game('a.mp4', { key: 'tv' }));
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
