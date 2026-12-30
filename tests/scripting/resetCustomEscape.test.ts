// @vitest-environment node
//
// Miscallaneous_spec "puts back the usual escape sequences on resetProfile()":
// nothing is left after a reset to turn off the delimiters a script had set.
import { describe, it, expect, vi } from 'vitest';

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

const CONN = 'reset-custom-escape-conn';

describe('resetProfile and setCustomEscapeDelimiters', () => {
    it('turns the delimiters off', async () => {
        useAppStore.setState(s => ({ connections: [...s.connections, { id: CONN, name: 'Reset', url: 'ws://localhost' }] }));
        const session = new MudSession();
        const engine = new ScriptingEngine(
            session, new AliasEngine(), new TriggerEngine(), new TimerEngine(), new KeyEngine(), CONN,
        );
        const internals = engine as unknown as {
            api: { setCustomEscapeDelimiters: (open: string, close: string, sep: string, visual: object) => void };
            performReset: () => Promise<void>;
        };
        const line = 'before \x1b<10chan\x1b|hello\x1b>10 after';
        try {
            internals.api.setCustomEscapeDelimiters('\x1b<', '\x1b>', '\x1b|', {});
            expect(session.customEscape.process(line)).toBe('before  after');
            await internals.performReset();
            // The parser every run of game text goes through leaves it alone again.
            expect(session.customEscape.process(line)).toBe(line);
        } finally {
            engine.destroy();
        }
    });
});
