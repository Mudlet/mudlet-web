// @vitest-environment node
// Whose code made each window, as Bridge.lua tells ScriptingEngine.packagesOfCaller:
// what Geyser makes for a package is the package's, a profile's own is the
// profile's, and a script is told sizes as if the phone layout drew everything.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createDomRuntime, type DomTestRuntime } from '../createDomRuntime';
import { TEST_CONNECTION_ID } from '../createTestRuntime';
import { NULL_ENGINE_HOST } from '../../src/scripting/EngineHost';
import { packagesOfCaller } from '../../src/scripting/packagesOfCaller';
import { useAppStore } from '../../src/storage/appStore';

// What ScriptingEngine.ownersOfFrame reads from the items each package installed
const OWNERS: Record<string, string> = {
    'Script: TinyHud': 'tiny-hud',
    'Script: HudLib': 'hud-lib',
    // Until the sync brings mudlet-base-ui's mobile = [[yes]], a stand-in for it
    'Script: StarterUi': 'starter-ui-fixture',
    'Script: MyHud': '',
};
const DEPENDENCIES: Record<string, string[]> = { 'tiny-hud': ['hud-lib'] };
const DECLARED = new Set(['starter-ui-fixture']);

let t: DomTestRuntime;

beforeAll(async () => {
    t = await createDomRuntime();
    t.api.setHost({
        ...NULL_ENGINE_HOST,
        packagesOfCaller: frames => packagesOfCaller(frames, {
            ownersOfFrame: source => (source in OWNERS ? new Set([OWNERS[source]]) : new Set()),
            dependenciesOf: pkg => DEPENDENCIES[pkg] ?? [],
        }),
    });
    t.session.packageUi.setPolicy({ declaresMobile: p => DECLARED.has(p), shownAnyway: () => false });
});
afterAll(() => t.dispose());
beforeEach(() => t.session.packageUi.setMobileLayout(false));

/** Run `code` as the item `source` names would run it. */
function runAs(source: string, code: string): unknown {
    return t.run(`return assert(loadstring([==[${code}]==], [==[${source}]==]))()`);
}

const makersOf = (kind: 'label' | 'window', name: string) => t.session.packageUi.makersOf({ kind, name });
const hiddenOnAPhone = (kind: 'label' | 'window', name: string) => {
    t.session.packageUi.setMobileLayout(true);
    const hidden = t.session.packageUi.hidden({ kind, name });
    t.session.packageUi.setMobileLayout(false);
    return hidden;
};

describe('whose a window is', () => {
    it('is the package\'s, for what Geyser makes when the package asks', () => {
        runAs('Script: TinyHud', `
            Geyser.Label:new({name = "hudGauge", x = 0, y = 0, width = 50, height = 10})
            Geyser.MiniConsole:new({name = "hudChat", x = 0, y = 20, width = 200, height = 100})`);
        expect(makersOf('label', 'hudGauge')).toEqual(['tiny-hud']);
        expect(makersOf('window', 'hudChat')).toEqual(['tiny-hud']);
        expect(hiddenOnAPhone('label', 'hudGauge')).toBe(true);
        expect(hiddenOnAPhone('window', 'hudChat')).toBe(true);
        expect(t.session.packageUi.hidden({ kind: 'label', name: 'hudGauge' })).toBe(false);
    });

    it('is the package\'s, for what a library it depends on makes for it', () => {
        runAs('Script: HudLib', `function hudLibMakeBar(name) createLabel(name, 0, 0, 10, 10, 1) end`);
        runAs('Script: TinyHud', `hudLibMakeBar("hudBar")`);
        expect(makersOf('label', 'hudBar')).toEqual(['tiny-hud']);
    });

    it('is the profile\'s, and drawn, for what a profile script makes', () => {
        runAs('Script: MyHud', `Geyser.Label:new({name = "myOwnLabel", x = 0, y = 0, width = 50, height = 10})`);
        expect(makersOf('label', 'myOwnLabel')).toEqual([]);
        expect(hiddenOnAPhone('label', 'myOwnLabel')).toBe(false);
    });

    it('is the profile\'s for what the lua alias runs', () => {
        t.run(`createLabel("typedLabel", 0, 0, 10, 10, 1)`);
        expect(makersOf('label', 'typedLabel')).toEqual([]);
    });

    it('draws the starter UI, which says it fits a phone', () => {
        runAs('Script: StarterUi', `Geyser.Label:new({name = "starterDock", x = 0, y = 0, width = 50, height = 10})`);
        expect(makersOf('label', 'starterDock')).toEqual(['starter-ui-fixture']);
        expect(hiddenOnAPhone('label', 'starterDock')).toBe(false);
    });

    it('stays with whoever made it first when another asks for it again', () => {
        runAs('Script: MyHud', `createLabel("sharedName", 0, 0, 10, 10, 1)`);
        runAs('Script: TinyHud', `createLabel("sharedName", 0, 0, 10, 10, 1)`);
        expect(makersOf('label', 'sharedName')).toEqual([]);
    });

    it('records a package\'s border and background image, which scripts still read back', () => {
        runAs('Script: TinyHud', `setBorderLeft(120) setBackgroundImage("bg.png", 1)`);
        t.session.packageUi.setMobileLayout(true);
        expect(t.session.packageUi.hiddenLook('borderLeft')).toBe(true);
        expect(t.session.packageUi.hiddenLook('backgroundImage')).toBe(true);
        expect(t.run('return getBorderLeft()')).toBe(120);
    });
});

describe('a package\'s style sheet', () => {
    it('stays in the page, switched off, while the phone layout leaves it out', () => {
        runAs('Script: TinyHud', 'setAppStyleSheet("QLabel { color: red; }")');
        const sheet = document.querySelector<HTMLStyleElement>('style[data-mudlet-app-stylesheet]')!;
        expect(sheet.media).toBe('');
        t.session.packageUi.setMobileLayout(true);
        expect(sheet.media).toBe('not all');
        expect(sheet.textContent).toContain('red');
        t.session.packageUi.setMobileLayout(false);
        expect(sheet.media).toBe('');
    });

    it.each(['setAppStyleSheet', 'setProfileStyleSheet'])(
        '%s: gives a miniconsole that stays its font only while it is drawn', set => {
            let drawn: string | undefined;
            const wm = t.session.windows;
            const before = wm.onWindowsChange;
            wm.onWindowsChange = arr => { drawn = arr.find(w => w.id === 'myChat')?.fontFamily; };
            try {
                runAs('Script: MyHud', 'createMiniConsole("myChat", 0, 0, 200, 100)');
                wm.setFont('myChat', 'Own Mono');
                runAs('Script: TinyHud', `${set}([[TTextEdit { font-family: "Hud Mono"; }]])`);
                expect(drawn).toBe('Hud Mono');

                t.session.packageUi.setMobileLayout(true);
                expect(drawn).toBe('Own Mono');
                expect(t.run('return getFont("myChat")')).toBe('Hud Mono');
                runAs('Script: TinyHud', `${set}([[TTextEdit { font-family: "Hud Sans"; }]])`);
                expect(drawn).toBe('Own Mono');

                t.session.packageUi.setMobileLayout(false);
                expect(drawn).toBe('Hud Sans');
            } finally {
                runAs('Script: TinyHud', `${set}("")`);
                t.run('deleteMiniConsole("myChat")');
                wm.onWindowsChange = before;
            }
        });
});

describe('what scripts are told', () => {
    it('is the column count the console would have with the border drawn', () => {
        useAppStore.getState().patchConnectionProfile(TEST_CONNECTION_ID, {
            outputBorders: { top: 0, right: 0, bottom: 0, left: 0 },
        });
        runAs('Script: TinyHud', 'setBorderLeft(80)');
        const g = globalThis as { getComputedStyle?: unknown; window: { getComputedStyle: unknown } };
        const hadStyle = g.getComputedStyle;
        g.getComputedStyle = g.window.getComputedStyle;
        const out = document.createElement('div');
        document.body.appendChild(out);
        const span = Object.getPrototypeOf(document.createElement('span')) as { getBoundingClientRect: () => DOMRect };
        const realRect = span.getBoundingClientRect;
        span.getBoundingClientRect = () => ({ width: 800 }) as DOMRect;
        let width = 0;
        Object.defineProperty(out, 'clientWidth', { get: () => width });
        t.session.windows.registerMainOutput(out);
        try {
            // At desktop width the border's padding takes its strip from the console
            width = 640 - 80;
            const drawn = t.run('return getColumnCount()');
            expect(drawn).toBe(70);
            // The phone layout leaves the border out, and the console takes the strip
            t.session.packageUi.setMobileLayout(true);
            width = 640;
            expect(t.run('return getColumnCount()')).toBe(drawn);
        } finally {
            span.getBoundingClientRect = realRect;
            t.session.windows.registerMainOutput(null);
            g.getComputedStyle = hadStyle;
        }
    });

    it('is the row count the console would have with the border drawn, split screen open', () => {
        useAppStore.getState().patchConnectionProfile(TEST_CONNECTION_ID, {
            outputBorders: { top: 0, right: 0, bottom: 0, left: 0 },
        });
        runAs('Script: TinyHud', 'setBorderTop(80)');
        const g = globalThis as { getComputedStyle?: unknown; window: { getComputedStyle: unknown } };
        const hadStyle = g.getComputedStyle;
        g.getComputedStyle = g.window.getComputedStyle;
        const out = document.createElement('div');
        document.body.appendChild(out);
        let height = 0;
        Object.defineProperty(out, 'clientHeight', { get: () => height });
        t.session.windows.registerMainOutput(out);
        const scrolled = (t.session.windows as unknown as { scriptScrollLine: Map<string, number> }).scriptScrollLine;
        scrolled.set('main', 0);
        try {
            // The lower pane takes its share of the text pane the console would have
            height = 600 - 80;
            const drawn = t.run('return getRowCount()');
            expect(drawn).toBeGreaterThan(0);
            t.session.packageUi.setMobileLayout(true);
            height = 600;
            expect(t.run('return getRowCount()')).toBe(drawn);
        } finally {
            scrolled.delete('main');
            t.session.windows.registerMainOutput(null);
            out.remove();
            g.getComputedStyle = hadStyle;
        }
    });

    it('is getConfig("mobileLayout"), which setConfig refuses', () => {
        expect(t.run('return getConfig("mobileLayout")')).toBe(false);
        t.session.packageUi.setMobileLayout(true);
        expect(t.run('return getConfig("mobileLayout")')).toBe(true);
        expect(t.run('local ok, err = setConfig("mobileLayout", false) return tostring(ok) .. " " .. tostring(err)'))
            .toBe("nil 'mobileLayout' isn't a valid configuration option");
        expect(t.run('return getConfig("mobileLayout")')).toBe(true);
    });
});

describe('a package\'s config.lua', () => {
    it('keeps a boolean as desktop does, so mobile = true declares', () => {
        expect(t.rt.readPackageConfig('mpackage = [[hud]]\nmobile = true\nbeta = false\n'))
            .toEqual({ ok: true, info: { mpackage: 'hud', mobile: 'true', beta: 'false' } });
    });
});
