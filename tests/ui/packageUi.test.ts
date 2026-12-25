// What the phone layout leaves out of a package's interface: PackageUi, which
// mirrors desktop's TWindowRegistry makers (Mudlet/Mudlet#13050) and Android's
// PackageUi.kt, and packagesOfCaller, which finds whose code made a window.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PackageUi, declaresMobile, type MadeRef, type PackageUiTree } from '../../src/ui/PackageUi';
import { PackageUiContext } from '../../src/ui/PackageUiContext';
import { packagesOfCaller, type CallerFrame } from '../../src/scripting/packagesOfCaller';
import { LabelManager } from '../../src/ui/labels/LabelManager';
import { LabelOverlay } from '../../src/ui/labels/LabelOverlay';
import { PackageInterfaceSwitch } from '../../src/ui/windows/panels/PackageInterfaceSwitch';
import { useAppStore } from '../../src/storage/appStore';
import { selectProfileField } from '../../src/storage/schema';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const label = (name: string): MadeRef => ({ kind: 'label', name });
const window_ = (name: string): MadeRef => ({ kind: 'window', name });

/** A tree of the named windows, each in the window `parents` names, and mapper windows. */
function treeOf(existing: MadeRef[], parents: Record<string, MadeRef> = {}, mappers: MadeRef[] = []): PackageUiTree {
    const key = (r: MadeRef) => `${r.kind}:${r.name}`;
    const known = new Set([...existing, ...mappers].map(key));
    return {
        parentOf: ref => parents[key(ref)],
        exists: ref => known.has(key(ref)),
        mappers: () => mappers,
    };
}

function phoneUi(declared: string[] = [], shown: string[] = []): PackageUi {
    const ui = new PackageUi();
    ui.setPolicy({ declaresMobile: p => declared.includes(p), shownAnyway: p => shown.includes(p) });
    ui.setMobileLayout(true);
    return ui;
}

describe('declaresMobile', () => {
    it('takes yes or true, however spelt, and nothing else', () => {
        expect(declaresMobile('yes')).toBe(true);
        expect(declaresMobile(' YES ')).toBe(true);
        expect(declaresMobile('true')).toBe(true);
        expect(declaresMobile('no')).toBe(false);
        expect(declaresMobile('false')).toBe(false);
        expect(declaresMobile('')).toBe(false);
        expect(declaresMobile(undefined)).toBe(false);
    });
});

describe('PackageUi', () => {
    it('leaves out what a package not made for a phone made, only in the phone layout', () => {
        const ui = phoneUi();
        ui.setTree(treeOf([label('hud')]));
        ui.setMakers(label('hud'), ['tiny-hud']);
        expect(ui.hidden(label('hud'))).toBe(true);
        ui.setMobileLayout(false);
        expect(ui.hidden(label('hud'))).toBe(false);
    });

    it('draws what the profile made, and what a package made for a phone made', () => {
        const ui = phoneUi(['mudlet-base-ui']);
        ui.setTree(treeOf([label('mine'), label('dock')]));
        ui.setMakers(label('mine'), []);
        ui.setMakers(label('dock'), ['mudlet-base-ui']);
        expect(ui.hidden(label('mine'))).toBe(false);
        expect(ui.hidden(label('dock'))).toBe(false);
    });

    it('draws what two packages made when either declares', () => {
        const ui = phoneUi(['b']);
        ui.setTree(treeOf([label('both')]));
        ui.setMakers(label('both'), ['a', 'b']);
        expect(ui.hidden(label('both'))).toBe(false);
    });

    it('draws a package\'s interface the player shows anyway', () => {
        const ui = phoneUi([], ['tiny-hud']);
        ui.setTree(treeOf([label('hud')]));
        ui.setMakers(label('hud'), ['tiny-hud']);
        expect(ui.hidden(label('hud'))).toBe(false);
    });

    it('leaves out what sits in a window it leaves out, whoever made it', () => {
        const ui = phoneUi();
        ui.setTree(treeOf([window_('hudWin'), label('mine')], { 'label:mine': window_('hudWin') }));
        ui.setMakers(window_('hudWin'), ['tiny-hud']);
        ui.setMakers(label('mine'), []);
        expect(ui.hidden(label('mine'))).toBe(true);
    });

    it('keeps a window that holds a mapper, or a window drawn for a package of its own', () => {
        const ui = phoneUi(['mapper-pkg']);
        ui.setTree(treeOf(
            [window_('frame'), window_('frame2'), window_('inner')],
            { 'window:map': window_('frame'), 'window:inner': window_('frame2') },
            [window_('map')],
        ));
        ui.setMakers(window_('frame'), ['tiny-hud']);
        ui.setMakers(window_('frame2'), ['tiny-hud']);
        ui.setMakers(window_('inner'), ['mapper-pkg']);
        expect(ui.hidden(window_('frame'))).toBe(false);
        expect(ui.hidden(window_('frame2'))).toBe(false);
    });

    it('gives a border it leaves out to the console, and says how much the scripts are told', () => {
        const ui = phoneUi();
        ui.setLookSetters('borderLeft', ['tiny-hud']);
        ui.setLookSetters('borderTop', []);
        const borders = { top: 20, right: 0, bottom: 0, left: 300 };
        expect(ui.drawnBorders(borders)).toEqual({ top: 20, right: 0, bottom: 0, left: 0 });
        expect(ui.borderStripLeftOut(borders)).toEqual({ top: 0, right: 0, bottom: 0, left: 300 });
        expect(borders.left).toBe(300);
        ui.setMobileLayout(false);
        expect(ui.drawnBorders(borders)).toBe(borders);
        expect(ui.borderStripLeftOut(borders)).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    });

    it('lists the packages not made for a phone that made something there is now', () => {
        const ui = phoneUi(['mudlet-base-ui']);
        ui.setTree(treeOf([label('hud'), label('dock')]));
        ui.setMakers(label('hud'), ['tiny-hud']);
        ui.setMakers(label('dock'), ['mudlet-base-ui']);
        ui.setMakers(label('gone'), ['old-hud']);
        ui.setLookSetters('backgroundImage', ['wallpaper']);
        expect([...ui.madeForLargerScreens()].sort()).toEqual(['tiny-hud', 'wallpaper']);
    });

    it('reports a change of what it draws only in the phone layout', () => {
        const ui = phoneUi();
        const before = ui.drawnVersion();
        ui.setMakers(label('hud'), ['tiny-hud']);
        expect(ui.drawnVersion()).not.toBe(before);
        ui.setMobileLayout(false);
        expect(ui.drawnVersion()).toBe(-1);
    });
});

describe('packagesOfCaller', () => {
    const OWNERS: Record<string, string[]> = {
        'Script: TinyHud': ['tiny-hud'],
        'Script: HudLib': ['hud-lib'],
        'Script: Other': ['other'],
        'Script: Shared': ['tiny-hud', 'other'],
        'Script: Mine': [''],
    };
    const DEPENDENCIES: Record<string, string[]> = { 'tiny-hud': ['hud-lib'] };
    const walk = (frames: CallerFrame[]) => packagesOfCaller(frames, {
        ownersOfFrame: source => new Set(OWNERS[source] ?? []),
        dependenciesOf: pkg => DEPENDENCIES[pkg] ?? [],
    });
    const lua = (source: string, what = 'Lua'): CallerFrame => ({ source, what });
    const GEYSER = lua('@mudlet-lua/geyser/GeyserLabel.lua');

    it('passes over Geyser to the package that called it', () => {
        expect(walk([lua('=[C]', 'Lua'), { source: '=[C]', what: 'C' }, GEYSER, lua('Script: TinyHud', 'main')]))
            .toEqual(['tiny-hud']);
    });

    it('gives what a library made to the package that lists it in its dependencies', () => {
        expect(walk([lua('Script: HudLib'), lua('Script: TinyHud', 'main')])).toEqual(['tiny-hud']);
    });

    it('keeps the library\'s when its caller does not depend on it', () => {
        expect(walk([lua('Script: HudLib'), lua('Script: Other', 'main')])).toEqual(['hud-lib']);
    });

    it('stops at the profile\'s code, and at code compiled from a string', () => {
        expect(walk([GEYSER, lua('Script: Mine', 'main')])).toEqual([]);
        expect(walk([GEYSER, lua('createLabel("x", 0, 0, 1, 1)', 'main'), lua('Script: TinyHud')])).toEqual([]);
    });

    it('answers every package a shared name could be, sorted', () => {
        expect(walk([lua('Script: Shared', 'main')])).toEqual(['other', 'tiny-hud']);
    });
});

describe('in the main window', () => {
    let root: Root | null = null;
    beforeEach(() => { document.body.replaceChildren(); });
    afterEach(() => {
        if (root) act(() => root!.unmount());
        root = null;
    });

    function renderLabels(ui: PackageUi, labels: LabelManager): HTMLElement {
        const host = document.createElement('div');
        document.body.appendChild(host);
        root = createRoot(host);
        act(() => root!.render(createElement(PackageUiContext.Provider, { value: ui },
            createElement(LabelOverlay, { manager: labels, parent: 'main' }))));
        return host;
    }

    function hudLabels(): { ui: PackageUi; labels: LabelManager } {
        const labels = new LabelManager();
        labels.create('hud', { x: 0, y: 0, width: 40, height: 20, fillBackground: false });
        labels.create('mine', { x: 0, y: 30, width: 40, height: 20, fillBackground: false });
        const ui = phoneUi();
        ui.setTree({ parentOf: () => undefined, exists: ref => labels.has(ref.name), mappers: () => [] });
        ui.setMakers(label('hud'), ['tiny-hud']);
        ui.setMakers(label('mine'), []);
        return { ui, labels };
    }

    it('hides a package\'s label in the phone layout', () => {
        const { ui, labels } = hudLabels();
        const host = renderLabels(ui, labels);
        expect(host.querySelector('[data-mudlet-label="hud"]')).toBeNull();
        expect(host.querySelector('[data-mudlet-label="mine"]')).not.toBeNull();
    });

    it('draws it at desktop width', () => {
        const { ui, labels } = hudLabels();
        ui.setMobileLayout(false);
        const host = renderLabels(ui, labels);
        expect(host.querySelector('[data-mudlet-label="hud"]')).not.toBeNull();
    });

    it('draws it again once the player shows its interface anyway', () => {
        const CONN = 'package-ui-switch';
        useAppStore.getState().patchConnectionProfile(CONN, { packageUiShown: [] });
        const { ui, labels } = hudLabels();
        ui.setPolicy({
            declaresMobile: () => false,
            shownAnyway: p => selectProfileField(useAppStore.getState(), CONN, 'packageUiShown')?.includes(p) ?? false,
        });
        const unsub = useAppStore.subscribe(() => ui.policyChanged());
        try {
            const host = renderLabels(ui, labels);
            const panel = document.createElement('div');
            document.body.appendChild(panel);
            const panelRoot = createRoot(panel);
            act(() => panelRoot.render(createElement(PackageInterfaceSwitch, { connectionId: CONN, packageUi: ui, pkg: 'tiny-hud' })));
            expect(panel.textContent).toContain('Made for larger screens: its interface is hidden here');
            const box = panel.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
            expect(box.checked).toBe(false);

            act(() => box.click());
            expect(selectProfileField(useAppStore.getState(), CONN, 'packageUiShown')).toEqual(['tiny-hud']);
            expect(host.querySelector('[data-mudlet-label="hud"]')).not.toBeNull();
            expect(panel.textContent).not.toContain('is hidden here');

            act(() => panel.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
            expect(selectProfileField(useAppStore.getState(), CONN, 'packageUiShown')).toEqual([]);
            expect(host.querySelector('[data-mudlet-label="hud"]')).toBeNull();
            act(() => panelRoot.unmount());
        } finally {
            unsub();
        }
    });

    it('shows no switch under a package with nothing left out', () => {
        const { ui } = hudLabels();
        const panel = document.createElement('div');
        document.body.appendChild(panel);
        root = createRoot(panel);
        act(() => root!.render(createElement(PackageInterfaceSwitch, { connectionId: 'none', packageUi: ui, pkg: 'some-mapper' })));
        expect(panel.textContent).toBe('');
    });
});
