// @vitest-environment node
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { createTestRuntime, type TestRuntime } from '../createTestRuntime';

// The Lua half of stt.* over a browser with recognition on the device. The
// engine-absent half is STT_spec's, in e2e.

const recognitions: FakeRecognition[] = [];
class FakeRecognition {
  static available = vi.fn(async () => 'available');
  declare processLocally: boolean;
  declare phrases: unknown[];
  onstart?: () => void;
  onresult?: (e: unknown) => void;
  onerror?: (e: unknown) => void;
  onend?: () => void;
  constructor() { recognitions.push(this); }
  start() {}
  stop() {}
  abort() {}
}
Object.assign(FakeRecognition.prototype, { processLocally: false, phrases: [] });

const track = { stop: vi.fn(), onended: null };

let rt: TestRuntime;
let plain: TestRuntime;
const lua = <T = unknown>(code: string) => rt.run(code) as T;
/** All values of a call, as text, so a nil in the middle is visible. */
const call = (code: string) => lua<string>(`
  local out = {}
  local function add(...) for i = 1, select("#", ...) do out[i] = tostring((select(i, ...))) end end
  add(${code})
  return table.concat(out, " | ")`);
const seen = () => lua<string>('local s = table.concat(seen, "\\n"); seen = {}; return s');
const settle = () => new Promise(done => setTimeout(done, 5));

beforeAll(async () => {
  // Its window has no recognition, as most browsers.
  plain = await createTestRuntime();
  Object.assign(window, {
    SpeechRecognition: FakeRecognition,
    SpeechRecognitionPhrase: class { constructor(public phrase: string) {} },
    AudioContext: class {
      createAnalyser() { return { fftSize: 1, getFloatTimeDomainData: (d: Float32Array) => d.fill(0.5) }; }
      createMediaStreamSource() { return { connect() {} }; }
      close() { return Promise.resolve(); }
    },
  });
  vi.stubGlobal('navigator', {
    language: 'en-US', platform: 'MacIntel', userAgent: 'test',
    mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }) },
  });
  rt = await createTestRuntime();
});
afterAll(() => { rt.dispose(); plain.dispose(); vi.unstubAllGlobals(); });

beforeEach(() => {
  recognitions.length = 0;
  lua(`
    stt.close()
    seen = {}
    for _, id in ipairs(handlers or {}) do killAnonymousEventHandler(id) end
    handlers = {}
    for _, name in ipairs({ "sysSTTStateChanged", "sysSTTResult", "sysSTTPartialResult", "sysSTTError", "sysSTTCapabilitiesChanged" }) do
      handlers[#handlers + 1] = registerAnonymousEventHandler(name, function(event, value)
        seen[#seen + 1] = event:sub(7) .. "=" .. value
      end)
    end`);
});

describe('stt.* with recognition in the browser', () => {
  it('names no engine until one is asked for, then says what it can do', () => {
    expect(call('stt.available(), mudlet.supports.stt, stt.getInfo().backend')).toBe('true | true | ');
    expect(call('stt.init()')).toBe('true');
    expect(call('stt.getInfo().backend, stt.getInfo().language, stt.initialized(), stt.getInfo().state'))
      .toBe('Web Speech | en-US | true | ready');
    const [capabilities, state] = seen().split('\n');
    const can = { biasing: true, grammar: false, words: false, sensitivityTuning: false, onDevice: true };
    expect(JSON.parse(capabilities.slice('CapabilitiesChanged='.length))).toEqual(can);
    expect(JSON.parse(lua<string>('return yajl.to_string(stt.getInfo().capabilities)'))).toEqual(can);
    expect(state).toBe('StateChanged=ready');
  });

  it('listens, delivers phrases to Lua and stops', async () => {
    lua('stt.init()');
    expect(call('stt.toggle()')).toBe('true');
    await settle();
    recognitions[0].onstart?.();
    recognitions[0].onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: 'Go north.' }], { isFinal: true })] });
    expect(call('stt.listening(), stt.getInfo().listening, stt.getInfo().audioLevel')).toBe('true | true | 0.5');
    expect(call('stt.toggle()')).toBe('false');
    recognitions[0].onend?.();
    expect(seen().split('\n').slice(-5)).toEqual(
      ['StateChanged=starting', 'StateChanged=listening', 'Result=Go north', 'StateChanged=processing', 'StateChanged=ready']);
    expect(call('stt.close(), stt.initialized()')).toBe('true | false');
  });

  it('refuses to listen before init, and announces it', () => {
    for (const name of ['start', 'toggle']) {
      expect(call(`stt.${name}()`)).toMatch(/^nil \| .*stt\.init\(\) first$/);
      expect(seen()).toMatch(/Error=.*stt\.init\(\) first$/);
    }
  });

  it('takes no model path, and says so', () => {
    expect(call('stt.init("/some/model")')).toMatch(/^nil \| .*no model files.*\/some\/model/);
    expect(seen()).toMatch(/Error=.*no model files/);
    expect(call('stt.initialized()')).toBe('false');
    // Announced only where the path itself is the trouble, as on desktop.
    lua('exists = io.exists io.exists = function() return true end');
    expect(call('stt.init("/a/directory")')).toMatch(/^nil \| .*no model files/);
    lua('io.exists = exists');
    expect(call('stt.init("")')).toMatch(/^nil \| /);
    expect(seen()).not.toMatch(/Error=/);
  });

  it('says when a handler of its own event closed what init opened', () => {
    lua('closer = registerAnonymousEventHandler("sysSTTStateChanged", function(_, s) if s == "ready" then stt.close() end end)');
    expect(call('stt.init()')).toMatch(/^nil \| .*closed/);
    lua('killAnonymousEventHandler(closer)');
  });

  it('sets what can be set and refuses the rest', () => {
    expect(call('stt.setSilenceTimeout(1500), stt.getInfo().silenceTimeout')).toBe('true | 1500');
    expect(call('stt.setSilenceTimeout(0)')).toBe('true');
    expect(call('stt.setSilenceTimeout(-1)')).toMatch(/^nil \| /);
    expect(seen()).not.toMatch(/Error=/);
    expect(call('stt.setSensitivity("long")')).toBe('nil | Web Speech cannot tune end-of-speech detection');
    expect(seen()).not.toMatch(/Error=/);
    expect(call('stt.getInfo().sensitivity')).toBe('default');
  });

  it('gives the recogniser the words that are words', async () => {
    expect(call('stt.setVocabulary({ " kobold ", "", 5, "get sword" })')).toBe('true');
    lua('stt.init() stt.start()');
    await settle();
    expect(recognitions[0].phrases).toMatchObject([{ phrase: 'kobold' }, { phrase: 'get sword' }]);
    expect(call('stt.setVocabulary({})')).toBe('true');
    expect(recognitions[0].phrases).toEqual([]);
  });

  it('has no library to unload, but refuses while in use as Mudlet does', () => {
    expect(call('stt.reloadLibrary()')).toBe('true');
    expect(call('stt.unloadLibrary()')).toBe('true');
    lua('stt.init()');
    expect(call('stt.reloadLibrary()')).toMatch(/^false \| cannot reload .* in use/);
    expect(call('stt.unloadLibrary()')).toMatch(/^false \| cannot unload .* in use/);
    expect(seen()).toMatch(/Error=cannot reload .*\nError=cannot unload /);
  });

  it('asks the browser again when the library is reloaded', async () => {
    // A runtime of its own: the answer stays with the one that asked.
    const other = await createTestRuntime();
    FakeRecognition.available.mockResolvedValueOnce('unavailable');
    other.run('return stt.available()');
    await settle();
    expect(other.run('return stt.available()')).toBe(false);
    expect(other.run('return stt.reloadLibrary()')).toBe(true);
    await settle();
    expect(other.run('return stt.available()')).toBe(true);
    other.dispose();
  });

  it('stops, cancels and toggles off a request that still waits', async () => {
    lua('stt.init()');
    for (const [how, result] of [['stop', 'true'], ['cancel', 'true'], ['toggle', 'false']]) {
      lua('stt.start()');
      expect(call('stt.getInfo().state')).toBe('starting');
      expect(call(`stt.${how}()`)).toBe(result);
      expect(call('stt.getInfo().state')).toBe('ready');
    }
    await settle();
    expect(recognitions).toEqual([]);
    lua('stt.start()');
    await settle();
    recognitions[0].onstart?.();
    recognitions[0].onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: 'north' }], { isFinal: false })] });
    expect(call('stt.cancel(), stt.getInfo().state')).toBe('true | ready');
    expect(seen()).not.toMatch(/\bResult=/);
  });

  it('says why when there is nothing to stop after an error', async () => {
    lua('stt.init() stt.start()');
    await settle();
    recognitions[0].onerror?.({ error: 'network', message: 'gone' });
    seen();
    for (const how of ['stop', 'cancel', 'start', 'toggle']) {
      expect(call(`stt.${how}()`)).toMatch(/^nil \| .*error state/);
      expect(seen()).toMatch(/^Error=.*error state/);
    }
    expect(call('stt.initialized(), stt.init()')).toBe('false | true');
  });

  it('runs no handler of an error inside itself, whoever raises the error', async () => {
    lua(`runs = 0
      loud = registerAnonymousEventHandler("sysSTTError", function() runs = runs + 1 if runs < 20 then stt.start() stt.init("/none") end end)
      stt.init() stt.start()`);
    await settle();
    recognitions[0].onerror?.({ error: 'network', message: '' });
    expect(lua('return runs')).toBe(1);
    lua('stt.init("/none") killAnonymousEventHandler(loud)');
    expect(lua('return runs')).toBe(2);
  });

  it('turns the microphone off when the profile closes', async () => {
    const other = await createTestRuntime();
    other.run('stt.init() stt.start()');
    await settle();
    track.stop.mockClear();
    other.dispose();
    expect(track.stop).toHaveBeenCalled();
  });

  it('turns the microphone off when the Lua engine dies', async () => {
    const other = await createTestRuntime();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    other.run('stt.init() stt.start()');
    await settle();
    const [session] = recognitions;
    session.onstart?.();
    track.stop.mockClear();
    // As in luaEngineFatalExit.test.ts: what a dead module throws at every call.
    const { global } = (other.rt as unknown as { lua: { global: { newThread: () => unknown } } }).lua;
    global.newThread = () => { throw { name: 'ExitStatus', message: 'Program terminated with exit(1)', status: 1 }; };
    other.rt.run('return 1', 'timer "t"');
    expect(track.stop).toHaveBeenCalled();
    session.onend?.();
    expect(recognitions).toHaveLength(1);
    spy.mockRestore();
    other.dispose();
  });
});

describe('stt.* in a browser without it', () => {
  it('has no engine, and says so', () => {
    const say = (code: string) => plain.run(code) as string;
    say('errors = {} registerAnonymousEventHandler("sysSTTError", function(_, m) errors[#errors + 1] = m end)');
    expect(say('return yajl.to_string({ stt.available(), mudlet.supports.stt, stt.getInfo().available, stt.getInfo().backend, stt.reloadLibrary() })'))
      .toBe('[false,false,false,"",false]');
    for (const code of ['init()', 'start()', 'toggle()', 'setSilenceTimeout(0)', 'setSensitivity("long")', 'setVocabulary({})']) {
      expect(say(`errors = {} local ok, why = stt.${code} return tostring(ok) .. #errors .. tostring(errors[1] == why) .. why`))
        .toMatch(/^nil1true.*library is not available/);
    }
    expect(plain.run('return stt.stop() and stt.cancel() and stt.close() and stt.unloadLibrary()')).toBe(true);
  });

  // Last, as the browser takes no words in this runtime from here on.
  it('says so when the browser turns out to take no vocabulary', async () => {
    lua('stt.init() stt.setVocabulary({ "kobold" }) stt.start()');
    await settle();
    recognitions[0].onstart?.();
    seen();
    expect(lua('return stt.getInfo().capabilities.biasing')).toBe(true);
    recognitions[0].onerror?.({ error: 'phrases-not-supported', message: '' });
    const [changed, ...rest] = seen().split('\n');
    expect(changed).toMatch(/^CapabilitiesChanged=/);
    expect(JSON.parse(changed.slice('CapabilitiesChanged='.length))).toMatchObject({ biasing: false, onDevice: true });
    expect(rest).toEqual(['StateChanged=error', expect.stringMatching(/^Error=/)]);
    expect(lua('return stt.getInfo().capabilities.biasing')).toBe(false);
    expect(call('stt.setVocabulary({ "kobold" })')).toBe('false');
  });
});
