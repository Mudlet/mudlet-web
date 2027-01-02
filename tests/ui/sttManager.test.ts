// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SttManager } from '../../src/ui/stt/SttManager';

// The browser's recogniser, as far as SttManager uses it. A test plays its part:
// it says when a session starts, what was heard and when the session ends.

interface Heard { transcript: string }
type Item = Heard[] & { isFinal: boolean };

const item = (transcript: string, isFinal: boolean): Item =>
  Object.assign([{ transcript }], { isFinal });

class FakeRecognition {
  static made: FakeRecognition[] = [];
  static answer = 'available';
  static available = vi.fn(async () => FakeRecognition.answer);
  static install = vi.fn(async () => { FakeRecognition.answer = 'available'; return true; });
  // On the prototype, as in a browser: that is what the feature check reads.
  declare processLocally: boolean;
  declare phrases: unknown[];
  lang = '';
  continuous = false;
  interimResults = false;
  onstart?: () => void;
  onresult?: (e: { resultIndex: number; results: Item[] }) => void;
  onerror?: (e: { error: string; message: string }) => void;
  onend?: () => void;
  track: unknown;
  stop = vi.fn();
  abort = vi.fn();
  constructor() { FakeRecognition.made.push(this); }
  start(track: unknown) { this.track = track; }
  /** The list keeps what is finished, and new items take the place of the unfinished ones, as in Chrome. */
  private results: Item[] = [];
  hear(...items: Item[]) {
    const finished = this.results.filter(one => one.isFinal);
    this.results = [...finished, ...items];
    this.onresult?.({ resultIndex: finished.length, results: this.results });
  }
}
Object.assign(FakeRecognition.prototype, { processLocally: false, phrases: [] });

class FakeTrack {
  stopped = false;
  onended: (() => void) | null = null;
  stop() { this.stopped = true; }
}

let track: FakeTrack;
let getUserMedia: ReturnType<typeof vi.fn>;
let events: [string, string][];
let stt: SttManager;
/** What the microphone picks up, as the analyser gives it: the newest sample is the last. */
let sound: number[];

const names = () => events.map(([name]) => name);
const of = (name: string) => events.filter(([n]) => n === name).map(([, arg]) => arg);
const latest = () => FakeRecognition.made[FakeRecognition.made.length - 1];
// Lets the promises in start() run: available(), install(), getUserMedia().
const settle = async () => { await vi.advanceTimersByTimeAsync(0); };

function browser(recognition: unknown = FakeRecognition, extra: Record<string, unknown> = {}) {
  vi.stubGlobal('window', {
    SpeechRecognition: recognition,
    SpeechRecognitionPhrase: class { constructor(public phrase: string, public boost: number) {} },
    AudioContext: class {
      createAnalyser() { return { fftSize: 2048, getFloatTimeDomainData: (d: Float32Array) => d.fill(0).set(sound, d.length - sound.length) }; }
      createMediaStreamSource() { return { connect() {} }; }
      close() { return Promise.resolve(); }
    },
    ...extra,
  });
  vi.stubGlobal('navigator', { language: 'en-US', mediaDevices: { getUserMedia } });
}

async function listening() {
  stt.init();
  stt.start();
  await settle();
  latest().onstart?.();
  events.length = 0;
  return latest();
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeRecognition.made = [];
  FakeRecognition.answer = 'available';
  FakeRecognition.available.mockClear();
  FakeRecognition.install.mockClear();
  track = new FakeTrack();
  getUserMedia = vi.fn(async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }));
  events = [];
  sound = [];
  browser();
  stt = new SttManager((name, args) => events.push([name, String(args[0])]));
});
afterEach(() => { stt.destroy(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('SttManager: which browsers have it', () => {
  it('needs recognition that can be told to stay on the device', () => {
    expect(stt.supported()).toBe(true);
    // The older interface sends the audio to a server, whatever it is asked.
    class CloudOnly {}
    browser(CloudOnly);
    expect(new SttManager(() => {}).supported()).toBe(false);
    browser(null, { webkitSpeechRecognition: FakeRecognition });
    expect(new SttManager(() => {}).supported()).toBe(false);
    vi.unstubAllGlobals();
    expect(new SttManager(() => {}).supported()).toBe(false);
  });

  it('needs a microphone interface, which a page without https has not', () => {
    vi.stubGlobal('navigator', { language: 'en-US' });
    expect(new SttManager(() => {}).supported()).toBe(false);
  });

  it('stops offering itself once the browser says it has no model', async () => {
    FakeRecognition.answer = 'unavailable';
    // Only a browser can tell, and later: the first answer is that of the interface.
    expect(stt.supported()).toBe(true);
    await settle();
    expect(stt.supported()).toBe(false);
    FakeRecognition.answer = 'available';
    FakeRecognition.available.mockRejectedValueOnce(new Error('no'));
    const other = new SttManager(() => {});
    other.supported();
    await settle();
    // No answer is not the answer that there is none: it asks again.
    expect(other.supported()).toBe(false);
    await settle();
    expect(other.supported()).toBe(true);
  });

  it('asks the browser once, and again when told to', async () => {
    FakeRecognition.answer = 'unavailable';
    stt.supported();
    await settle();
    FakeRecognition.answer = 'available';
    stt.supported();
    await settle();
    expect(stt.supported()).toBe(false);
    expect(FakeRecognition.available).toHaveBeenCalledTimes(1);
    expect(stt.recheck()).toBe(true);
    await settle();
    expect(stt.supported()).toBe(true);
    expect(FakeRecognition.available).toHaveBeenCalledTimes(2);
  });

  it('asks nothing of the browser before a script calls', async () => {
    await settle();
    expect(FakeRecognition.available).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(FakeRecognition.made).toEqual([]);
  });
});

describe('SttManager: a session', () => {
  it('opens the microphone only at start, and recognises only on the device', async () => {
    stt.init();
    await settle();
    expect(stt.getState()).toBe('ready');
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(stt.start()).toBeNull();
    expect(stt.getState()).toBe('starting');
    await settle();
    const rec = latest();
    expect(rec).toMatchObject({ processLocally: true, continuous: true, interimResults: true, lang: 'en-US', track });
    expect(FakeRecognition.available).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true });
    rec.onstart?.();
    expect(of('sysSTTStateChanged')).toEqual(['ready', 'starting', 'listening']);
    sound = [0, -0.5, 0.25, 0];
    expect(stt.level()).toBe(0.5);
    // The level is that of now: what was loud a third of a second ago is over.
    sound = [0.9, ...Array<number>(16000).fill(0), 0.25];
    expect(stt.level()).toBe(0.25);
  });

  it('reports what it hears as it goes, then the phrase', async () => {
    const rec = await listening();
    rec.hear(item(' north', false));
    rec.hear(item('North and east.', true));
    expect(events).toEqual([['sysSTTPartialResult', 'north'], ['sysSTTResult', 'North and east']]);
  });

  it('finishes a phrase itself when the browser does not', async () => {
    const rec = await listening();
    rec.hear(item('north', false));
    await vi.advanceTimersByTimeAsync(900);
    expect(of('sysSTTResult')).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(of('sysSTTResult')).toEqual(['north']);
  });

  it('does not report such a phrase again when the browser finishes it after all', async () => {
    const rec = await listening();
    rec.hear(item('set bench', false));
    await vi.advanceTimersByTimeAsync(1300);
    rec.hear(item('Set bench.', true));
    rec.hear(item('north', true));
    expect(of('sysSTTResult')).toEqual(['set bench', 'north']);
  });

  it('takes what is heard after such a phrase as new, as Chrome puts it in the same place', async () => {
    const rec = await listening();
    for (const word of ['west', 'west', 'down', 'down the stairs']) {
      rec.hear(item(word, false));
      await vi.advanceTimersByTimeAsync(1300);
    }
    rec.hear(item('kill', false));
    rec.hear(item('Kill goblin.', true));
    expect(of('sysSTTResult')).toEqual(['west', 'west', 'down', 'down the stairs', 'Kill goblin']);
    expect(of('sysSTTPartialResult')).toEqual(['west', 'west', 'down', 'down the stairs', 'kill']);
  });

  it('reports another phrase that comes finished at once after such a phrase', async () => {
    const rec = await listening();
    rec.hear(item('west', false));
    await vi.advanceTimersByTimeAsync(1300);
    // Chrome does this after a stop, with what was said just before it.
    stt.stop();
    rec.hear(item('Flee.', true));
    expect(of('sysSTTResult')).toEqual(['west', 'Flee']);
  });

  it('takes the unfinished pieces of one event as one phrase', async () => {
    const rec = await listening();
    rec.hear(item('north', true), item('look at', false), item(' sword', false));
    expect(events).toEqual([['sysSTTResult', 'north'], ['sysSTTPartialResult', 'look at sword']]);
  });

  it('keeps the pieces that an event does not name as changed', async () => {
    const rec = await listening();
    const list = [item('north', true), item('look at', false), item(' sword', false)];
    rec.onresult?.({ resultIndex: 0, results: list });
    rec.onresult?.({ resultIndex: 2, results: [list[0], list[1], item(' shield', false)] });
    await vi.advanceTimersByTimeAsync(1100);
    expect(of('sysSTTPartialResult')).toEqual(['look at sword', 'look at shield']);
    expect(of('sysSTTResult')).toEqual(['north', 'look at shield']);
  });

  it('knows a phrase it reported already, however the browser writes it', async () => {
    const rec = await listening();
    for (const nothing of [false, true]) {
      rec.hear(item('yes sir', false));
      await vi.advanceTimersByTimeAsync(1300);
      if (nothing) rec.hear();
      rec.hear(item('Yes, sir.', true));
    }
    expect(of('sysSTTResult')).toEqual(['yes sir', 'yes sir']);
  });

  it('reports the same phrase again when it is said again', async () => {
    const rec = await listening();
    rec.hear(item('west', false));
    await vi.advanceTimersByTimeAsync(1300);
    rec.hear(item('West.', true));
    rec.hear(item('West.', true));
    rec.hear(item('down', false));
    await vi.advanceTimersByTimeAsync(1300);
    rec.hear(item('down', false));
    rec.hear(item('Down.', true));
    expect(of('sysSTTResult')).toEqual(['west', 'West', 'down', 'Down']);
  });

  it('reports nothing that the browser took back', async () => {
    const rec = await listening();
    for (const nothing of [[], [item('', false)]]) {
      rec.hear(item('north', false));
      rec.hear(...nothing);
      await vi.advanceTimersByTimeAsync(1100);
    }
    rec.onend?.();
    expect(of('sysSTTPartialResult')).toEqual(['north', 'north']);
    expect(of('sysSTTResult')).toEqual([]);
  });

  it('goes on when the browser ends the session after a silence', async () => {
    const rec = await listening();
    await vi.advanceTimersByTimeAsync(8000);
    rec.onerror?.({ error: 'no-speech', message: '' });
    rec.onend?.();
    expect(FakeRecognition.made).toHaveLength(2);
    expect(stt.getState()).toBe('listening');
    expect(events).toEqual([]);
    expect(track.stopped).toBe(false);
  });

  it('goes on through short sessions that long ones follow', async () => {
    await listening();
    for (let i = 0; i < 6; i++) {
      latest().onend?.();
      await vi.advanceTimersByTimeAsync(8000);
      latest().onend?.();
    }
    expect(stt.getState()).toBe('listening');
  });

  it('gives up when each session ends at once', async () => {
    await listening();
    for (let i = 0; i < 10 && stt.getState() === 'listening'; i++) latest().onend?.();
    expect(stt.getState()).toBe('error');
    expect(of('sysSTTError')).toHaveLength(1);
    expect(track.stopped).toBe(true);
  });
});

describe('SttManager: ending', () => {
  it.each(['stop', 'cancel', 'close'] as const)('obeys a %s from a handler of the phrase', async how => {
    // The handler of a phrase that says "stop listening", at each of the three
    // places a phrase can come from: the browser, the wait for it, and its end.
    for (const from of ['final', 'settled', 'ended']) {
      stt.destroy();
      FakeRecognition.made = [];
      stt = new SttManager((name, args) => {
        events.push([name, String(args[0])]);
        if (name === 'sysSTTResult') stt[how]();
      });
      const rec = await listening();
      await vi.advanceTimersByTimeAsync(2000);
      rec.hear(item('one', from === 'final'), item(' two', false));
      if (from === 'settled') await vi.advanceTimersByTimeAsync(1300);
      if (from !== 'final') rec.onend?.();
      await vi.advanceTimersByTimeAsync(5000);
      expect(stt.getState()).toBe(how === 'close' ? 'uninitialized' : 'ready');
      expect(FakeRecognition.made).toHaveLength(1);
      expect(of('sysSTTResult')).toEqual(from === 'final' ? how === 'stop' ? ['one', 'two'] : ['one'] : ['one two']);
    }
  });

  it('stop delivers the last phrase, then is ready with the microphone off', async () => {
    const rec = await listening();
    rec.hear(item('look at sword', false));
    expect(stt.stop()).toBeNull();
    expect(stt.getState()).toBe('processing');
    expect(stt.start()).toMatch(/still/);
    expect(rec.stop).toHaveBeenCalledOnce();
    expect(rec.abort).not.toHaveBeenCalled();
    rec.onend?.();
    expect(events.slice(1)).toEqual([['sysSTTStateChanged', 'processing'], ['sysSTTResult', 'look at sword'],
      ['sysSTTStateChanged', 'ready']]);
    expect(track.stopped).toBe(true);
    expect(stt.level()).toBe(0);
  });

  it('stop waits for the whole of a phrase that was under way', async () => {
    const rec = await listening();
    rec.hear(item('look at', false));
    await vi.advanceTimersByTimeAsync(700);
    stt.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(of('sysSTTResult')).toEqual([]);
    rec.hear(item('look at the', false));
    await vi.advanceTimersByTimeAsync(200);
    rec.hear(item('look at the sword', true));
    rec.onend?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect(of('sysSTTResult')).toEqual(['look at the sword']);
    expect(stt.getState()).toBe('ready');
  });

  it('stop waits on while the browser still works on the phrase', async () => {
    const rec = await listening();
    rec.hear(item('look at', false));
    stt.stop();
    await vi.advanceTimersByTimeAsync(600);
    rec.hear(item('look at the', false));
    await vi.advanceTimersByTimeAsync(600);
    rec.hear(item('Look at the sword.', true));
    rec.onend?.();
    expect(of('sysSTTResult')).toEqual(['Look at the sword']);
  });

  it('stop ends though the browser never finishes the phrase', async () => {
    const rec = await listening();
    rec.hear(item('look', false));
    stt.stop();
    await vi.advanceTimersByTimeAsync(600);
    rec.hear(item('look at', false));
    await vi.advanceTimersByTimeAsync(1100);
    expect(of('sysSTTResult')).toEqual(['look at']);
    expect(stt.getState()).toBe('ready');
  });

  it('stop ends though the browser goes on hearing more', async () => {
    const rec = await listening();
    rec.hear(item('look', false));
    stt.stop();
    for (let i = 0; i < 12; i++) {
      rec.hear(item(`look ${i}`, false));
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(of('sysSTTResult')).toEqual(['look 9']);
    expect(stt.getState()).toBe('ready');
    expect(track.stopped).toBe(true);
  });

  it('reports a phrase without a letter or a number', async () => {
    const rec = await listening();
    rec.hear(item('+', true));
    expect(of('sysSTTResult')).toEqual(['+']);
  });

  it('obeys a cancel from a handler of the changed capabilities', async () => {
    stt.destroy();
    FakeRecognition.made = [];
    stt = new SttManager((name, args) => {
      events.push([name, String(args[0])]);
      if (name === 'sysSTTCapabilitiesChanged') stt.cancel();
    });
    const rec = await listening();
    rec.onerror?.({ error: 'phrases-not-supported', message: '' });
    expect(of('sysSTTCapabilitiesChanged')).toHaveLength(1);
    expect(of('sysSTTError')).toEqual([]);
    expect(stt.getState()).toBe('ready');
  });

  it('stop reports a phrase that the browser leaves unfinished within about a second', async () => {
    const rec = await listening();
    rec.hear(item('west', false));
    stt.stop();
    await vi.advanceTimersByTimeAsync(1100);
    expect(of('sysSTTResult')).toEqual(['west']);
    expect(stt.getState()).toBe('ready');
  });

  it('stop does not wait for ever for a browser that never answers', async () => {
    const rec = await listening();
    rec.hear(item('north', false));
    stt.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(stt.getState()).toBe('ready');
    expect(of('sysSTTResult')).toEqual(['north']);
    rec.onend?.();
    expect(of('sysSTTStateChanged')).toEqual(['processing', 'ready']);
  });

  it('cancel drops the phrase, also one that is being finished', async () => {
    let rec = await listening();
    rec.hear(item('north', false));
    expect(stt.cancel()).toBeNull();
    expect(rec.abort).toHaveBeenCalled();
    expect(stt.getState()).toBe('ready');
    rec.hear(item('north', true));
    rec.onend?.();
    expect(of('sysSTTResult')).toEqual([]);
    rec = await listening();
    rec.hear(item('south', false));
    stt.stop();
    stt.cancel();
    rec.onend?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect(of('sysSTTResult')).toEqual([]);
    expect(track.stopped).toBe(true);
  });

  it('withdraws a request that still waits for permission', async () => {
    stt.init();
    stt.start();
    stt.cancel();
    expect(stt.getState()).toBe('ready');
    await settle();
    expect(FakeRecognition.made).toEqual([]);
    expect(stt.getState()).toBe('ready');
  });

  it('turns off a microphone that was allowed only after the request was withdrawn', async () => {
    let allow!: () => void;
    getUserMedia.mockImplementationOnce(() => new Promise(done => {
      allow = () => done({ getAudioTracks: () => [track], getTracks: () => [track] });
    }));
    stt.init();
    stt.start();
    await settle();
    stt.stop();
    allow();
    await settle();
    expect(track.stopped).toBe(true);
    expect(FakeRecognition.made).toEqual([]);
  });

  it('a second start after a withdrawn one opens one session', async () => {
    stt.init();
    stt.start();
    stt.cancel();
    stt.start();
    await settle();
    expect(FakeRecognition.made).toHaveLength(1);
  });

  it('ends after the silence it was given, and delivers the phrase', async () => {
    stt.setSilenceTimeout(2000);
    const rec = await listening();
    await vi.advanceTimersByTimeAsync(1500);
    rec.hear(item('north', false));
    await vi.advanceTimersByTimeAsync(1900);
    expect(stt.getState()).toBe('listening');
    await vi.advanceTimersByTimeAsync(200);
    expect(stt.getState()).toBe('processing');
    expect(of('sysSTTResult')).toEqual(['north']);
    expect(stt.getSilenceTimeout()).toBe(2000);
  });

  it('waits for the words of somebody who is speaking when the time is up', async () => {
    stt.setSilenceTimeout(1000);
    const rec = await listening();
    // A word of a third of a second, over by now, with no result yet.
    await vi.advanceTimersByTimeAsync(900);
    sound = [0.2, ...Array<number>(12000).fill(0)];
    await vi.advanceTimersByTimeAsync(600);
    expect(stt.getState()).toBe('listening');
    rec.hear(item('north', false));
    sound = [];
    await vi.advanceTimersByTimeAsync(900);
    expect(stt.getState()).toBe('listening');
    await vi.advanceTimersByTimeAsync(200);
    expect(stt.getState()).toBe('processing');
  });

  it('a noise that is no speech does not keep it listening', async () => {
    stt.setSilenceTimeout(1000);
    await listening();
    sound = [0.2];
    await vi.advanceTimersByTimeAsync(1500);
    expect(stt.getState()).toBe('listening');
    await vi.advanceTimersByTimeAsync(600);
    expect(stt.getState()).toBe('processing');
  });

  it('counts the silence from the start, and from when the time is set', async () => {
    stt.setSilenceTimeout(2000);
    await listening();
    await vi.advanceTimersByTimeAsync(2100);
    expect(stt.getState()).toBe('processing');
    stt.cancel();
    stt.setSilenceTimeout(0);
    await listening();
    await vi.advanceTimersByTimeAsync(5000);
    expect(stt.getState()).toBe('listening');
    stt.setSilenceTimeout(1000);
    await vi.advanceTimersByTimeAsync(1100);
    expect(stt.getState()).toBe('processing');
  });

  it('takes a time longer than a timer can wait as a long one', async () => {
    await listening();
    for (const msec of [3e9, Infinity]) {
      stt.setSilenceTimeout(msec);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stt.getState()).toBe('listening');
    }
    stt.setSilenceTimeout(1.5);
    expect(stt.getSilenceTimeout()).toBe(1);
  });

  it('close loses no phrase that was not being finished', async () => {
    const rec = await listening();
    rec.hear(item('north', false));
    stt.close();
    expect(of('sysSTTError')).toEqual([]);
  });

  it('close leaves nothing running and says when a phrase was lost', async () => {
    const rec = await listening();
    rec.hear(item('north', false));
    stt.stop();
    stt.close();
    expect(stt.getState()).toBe('uninitialized');
    expect(of('sysSTTError')).toHaveLength(1);
    expect(track.stopped).toBe(true);
    rec.onend?.();
    expect(stt.getState()).toBe('uninitialized');
    expect(of('sysSTTResult')).toEqual([]);
  });

  it('destroy turns the microphone off and tells nobody', async () => {
    const rec = await listening();
    rec.hear(item('north', false));
    events.length = 0;
    stt.destroy();
    rec.onend?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect(track.stopped).toBe(true);
    expect(events).toEqual([]);
  });
});

describe('SttManager: what goes wrong', () => {
  it('downloads the model at the first start, says so, and then listens', async () => {
    FakeRecognition.answer = 'downloadable';
    stt.init();
    stt.start();
    await settle();
    expect(FakeRecognition.install).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true });
    expect(of('sysSTTError')).toEqual([expect.stringMatching(/download/)]);
    latest().onstart?.();
    expect(stt.getState()).toBe('listening');
  });

  it('waits for a model that is being downloaded already', async () => {
    FakeRecognition.answer = 'downloading';
    stt.init();
    stt.start();
    await settle();
    expect(FakeRecognition.made).toHaveLength(1);
  });

  it('downloads nothing for a start that a handler of the notice withdrew', async () => {
    FakeRecognition.answer = 'downloadable';
    stt = new SttManager(name => { if (name === 'sysSTTError') stt.cancel(); });
    stt.init();
    stt.start();
    await settle();
    expect(stt.getState()).toBe('ready');
    expect(FakeRecognition.install).not.toHaveBeenCalled();
  });

  it('does not run a handler of an error inside itself', async () => {
    // Its own calls answer it through their return values alone.
    let depth = 0, deepest = 0, runs = 0;
    stt = new SttManager(name => {
      if (name !== 'sysSTTError') return;
      runs++;
      deepest = Math.max(deepest, ++depth);
      if (runs < 20) stt.announce('again');
      depth--;
    });
    const rec = await listening();
    rec.onerror?.({ error: 'network', message: '' });
    expect([runs, deepest]).toEqual([1, 1]);
    stt.announce('later');
    expect(runs).toBe(2);
  });

  it.each(['network', 'not-allowed', 'audio-capture', 'language-not-supported', 'service-not-allowed'])(
    'ends with an error on %s', async error => {
      const rec = await listening();
      rec.onerror?.({ error, message: '' });
      expect(stt.getState()).toBe('error');
      expect(of('sysSTTError')).toEqual([expect.stringMatching(/./)]);
    });

  it.each([
    ['no model', () => { FakeRecognition.answer = 'unavailable'; }, /en-US/],
    ['a failed download', () => { FakeRecognition.answer = 'downloadable'; FakeRecognition.install.mockResolvedValueOnce(false); }, /en-US/],
    ['no permission', () => { getUserMedia.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotAllowedError' })); }, /permission/],
    ['no microphone', () => { getUserMedia.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotFoundError' })); }, /no microphone/],
  ])('%s is an error with its reason, never a wait', async (_, arrange, reason) => {
    arrange();
    stt.init();
    stt.start();
    await settle();
    expect(stt.getState()).toBe('error');
    expect(of('sysSTTError').pop()).toMatch(reason);
    expect(stt.start()).toMatch(/stt\.init\(\)/);
    expect(stt.stop()).toMatch(/error state/);
    expect(stt.cancel()).toMatch(/error state/);
  });

  it('a fault while listening turns the microphone off, and init recovers', async () => {
    const rec = await listening();
    rec.onerror?.({ error: 'audio-capture', message: 'gone' });
    rec.onend?.();
    expect(names()).toEqual(['sysSTTStateChanged', 'sysSTTError']);
    expect(track.stopped).toBe(true);
    stt.init();
    expect(stt.getState()).toBe('ready');
    expect(stt.start()).toBeNull();
  });

  it('a session that cannot be followed by another is a fault', async () => {
    const rec = await listening();
    const start = vi.spyOn(FakeRecognition.prototype, 'start').mockImplementation(() => { throw new Error('no more'); });
    await vi.advanceTimersByTimeAsync(8000);
    rec.onend?.();
    start.mockRestore();
    expect(stt.getState()).toBe('error');
    expect(of('sysSTTError')).toEqual(['no more']);
    expect(track.stopped).toBe(true);
  });

  it('a microphone that is unplugged is a fault', async () => {
    await listening();
    track.onended?.();
    expect(stt.getState()).toBe('error');
    expect(of('sysSTTError')[0]).toMatch(/microphone/);
  });

  it('refuses to start before init', () => {
    expect(stt.start()).toMatch(/stt\.init\(\)/);
    expect(stt.getState()).toBe('uninitialized');
  });
});

describe('SttManager: vocabulary', () => {
  it('offers the words lightly, also in the middle of a session', async () => {
    expect(stt.setVocabulary(['kobold'])).toBe(true);
    const rec = await listening();
    expect(rec.phrases).toEqual([{ phrase: 'kobold', boost: 1 }]);
    stt.setVocabulary(['wyvern', 'get sword']);
    expect(rec.phrases).toEqual([{ phrase: 'wyvern', boost: 1 }, { phrase: 'get sword', boost: 1 }]);
    stt.setVocabulary([]);
    expect(rec.phrases).toEqual([]);
  });

  it('says it cannot where the browser takes no words', () => {
    class NoPhrases { static available = FakeRecognition.available; }
    Object.assign(NoPhrases.prototype, { processLocally: false });
    browser(NoPhrases);
    const plain = new SttManager(() => {});
    expect(plain.capabilities().biasing).toBe(false);
    expect(plain.setVocabulary(['kobold'])).toBe(false);
  });

  it('answers false and says why when the browser refuses the words', () => {
    browser(FakeRecognition, { SpeechRecognitionPhrase: class { constructor() { throw new Error('too long'); } } });
    stt = new SttManager((name, args) => events.push([name, String(args[0])]));
    expect(stt.setVocabulary(['x'])).toBe(false);
    expect(of('sysSTTError')[0]).toMatch(/too long/);
  });

  it('keeps the words it had when the browser refuses new ones', async () => {
    const taken: unknown[][] = [];
    class Picky extends FakeRecognition {}
    Object.defineProperty(Picky.prototype, 'phrases', { configurable: true, set(words: { phrase: string }[]) {
      if (words.some(word => word.phrase === 'bad')) throw new Error('not that');
      taken.push(words);
    } });
    browser(Picky);
    stt = new SttManager((name, args) => events.push([name, String(args[0])]));
    stt.setVocabulary(['kobold']);
    await listening();
    expect(stt.setVocabulary(['bad'])).toBe(false);
    expect(of('sysSTTError')).toEqual([expect.stringMatching(/not that/)]);
    await vi.advanceTimersByTimeAsync(8000);
    latest().onend?.();
    expect(stt.getState()).toBe('listening');
    expect(taken).toEqual([[{ phrase: 'kobold', boost: 1 }], [{ phrase: 'kobold', boost: 1 }]]);
  });

  it('words refused when one session follows another are a fault, never a wait', async () => {
    let times = 0;
    class Picky extends FakeRecognition {}
    Object.defineProperty(Picky.prototype, 'phrases', { configurable: true, set() { if (++times > 1) throw new Error('not that'); } });
    browser(Picky);
    stt = new SttManager((name, args) => events.push([name, String(args[0])]));
    stt.setVocabulary(['kobold']);
    await listening();
    await vi.advanceTimersByTimeAsync(8000);
    latest().onend?.();
    expect(stt.getState()).toBe('error');
    expect(of('sysSTTError')).toEqual([expect.stringMatching(/vocabulary.*not that/)]);
    expect(track.stopped).toBe(true);
    // Without those words, the next start works.
    await listening();
    expect(stt.getState()).toBe('listening');
  });

  it('does not offer words again that the browser refused once the session had started', async () => {
    stt.setVocabulary(['kobold']);
    (await listening()).onerror?.({ error: 'phrases-not-supported', message: '' });
    expect(stt.getState()).toBe('error');
    expect(stt.capabilities().biasing).toBe(false);
    expect(stt.setVocabulary(['kobold'])).toBe(false);
    expect((await listening()).phrases).toEqual([]);
  });
});
