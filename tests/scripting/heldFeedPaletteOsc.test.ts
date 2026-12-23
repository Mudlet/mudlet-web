// @vitest-environment node
//
// A palette OSC (`ESC]P`/`ESC]R`) in a fed line that is held unterminated takes
// effect before feedTriggers() returns — TBuffer decodes a feed's sequences as
// it arrives and only holds back the line's commit. It takes effect AT ITS
// PLACE in the line, though: the text fed before it on that same line was
// decoded under the old palette and keeps the colour it had, and only the text
// after it is drawn in the redefined one. Applying the OSC early used to leave
// the held prefix to be parsed, once the line ended, under the new palette.
//
// Same harness as feedTriggersBlankLine385.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/scripting/lua/LuaRuntime', () => ({
    LuaRuntime: {
        create: () => Promise.resolve({
            load: () => {}, emitEvent: () => {}, processInput: () => false,
            runWithMatches: () => {},
            destroy: () => {}, run: () => {},
            evalTriggerPattern: () => false, startSpeedWalk: () => {},
            dispatchSendRequest: () => false, reapKilledTempItems: () => {},
            setCommand: () => {}, setCurrentLine: () => {}, getCurrentLine: () => undefined,
            shiftCaptureSpans: () => {},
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
const { getAnsi16Palette, resetAllPaletteColors, setServerRedefineColorsAllowed } = await import('../../src/mud/text/colors');
type ScriptingAPI = import('../../src/scripting/ScriptingAPI').ScriptingAPI;

const noopDom = {
    addEventListener() {}, removeEventListener() {},
    visibilityState: 'visible', hidden: false,
};
const g = globalThis as Record<string, unknown>;
g.window = { innerWidth: 1024, innerHeight: 768, ...noopDom, matchMedia: () => ({ matches: false, ...noopDom }) };
g.document = noopDom;

const CONN = 'held-feed-palette-osc-conn';
const ESC = '\x1b';
const ST = `${ESC}\\`;
const RED = [128, 0, 0];
const ORANGE = [255, 136, 0];
const BLUE = [0, 0, 255];

describe('a palette OSC in a held fed line takes effect where it stands', () => {
    let engine: InstanceType<typeof ScriptingEngine>;
    let api: ScriptingAPI;

    beforeEach(async () => {
        if (!useAppStore.getState().connections.some(c => c.id === CONN)) {
            useAppStore.setState(s => ({
                connections: [...s.connections, { id: CONN, name: 'HeldPaletteOsc', url: 'ws://localhost' }],
            }));
        }
        resetAllPaletteColors();
        setServerRedefineColorsAllowed(true);
        const session = new MudSession();
        engine = new ScriptingEngine(
            session, new AliasEngine(), new TriggerEngine(), new TimerEngine(), new KeyEngine(), CONN,
        );
        vi.spyOn(session, 'sendData').mockImplementation(() => {});
        await TriggerEngine.ready();
        api = (engine as unknown as { api: ScriptingAPI }).api;
    });

    afterEach(() => {
        vi.restoreAllMocks();
        try { engine.destroy(); } catch { /* teardown best-effort */ }
        resetAllPaletteColors();
        setServerRedefineColorsAllowed(true);
    });

    /** The colour of `word`, on the last line unless told which. */
    const fg = (word: string, line = api.getLineCount() - 1) => {
        api.moveCursor(undefined, 0, line);
        expect(api.selectString(word, 1)).toBeGreaterThanOrEqual(0);
        return api.getFgColor();
    };

    it('keeps the old colour for the text fed before it on the held line', () => {
        api.feedTriggers(`${ESC}[31mbefore${ESC}]P1ff8800${ST}`);
        // the redefinition is in force as soon as the feed returns
        expect(getAnsi16Palette()[1]).toBe('#ff8800');
        api.feedTriggers(`after${ESC}[0m\n`);
        expect(api.getLines(0, api.getLineCount())).toEqual(['beforeafter']);
        expect(fg('before')).toEqual(RED);
        expect(fg('after')).toEqual(ORANGE);
        expect(getAnsi16Palette()[1]).toBe('#ff8800');
    });

    it('orders two redefinitions held across feeds, and an OSC R after them', () => {
        api.feedTriggers(`${ESC}[31mone${ESC}]P1ff8800${ST}two`);
        api.feedTriggers(`${ESC}]P10000ff${ST}three${ESC}]R${ST}`);
        expect(getAnsi16Palette()[1]).toBe('#800000');
        api.feedTriggers(`four${ESC}[0m\n`);
        expect(fg('one')).toEqual(RED);
        expect(fg('two')).toEqual(ORANGE);
        expect(fg('three')).toEqual(BLUE);
        expect(fg('four')).toEqual(RED);
    });

    it('does not reach back into the lines a feed commits before its held tail', () => {
        api.feedTriggers(`${ESC}[31mdone${ESC}[0m\n${ESC}[31mtail${ESC}]P1ff8800${ST}`);
        expect(getAnsi16Palette()[1]).toBe('#ff8800');
        api.feedTriggers(`end${ESC}[0m\n`);
        expect(api.getLines(0, api.getLineCount())).toEqual(['done', 'tailend']);
        expect(fg('done', 0)).toEqual(RED);
        expect(fg('tail')).toEqual(RED);
        expect(fg('end')).toEqual(ORANGE);
    });
});
