// The phone layout, and only it, leaves out what a package not made for a phone
// made: ContentLayout tells the session which layout is on screen, and the
// label, mini-console and user-window views read it from there.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MudSession } from '../../src/mud/MudSession';
import { ContentLayout } from '../../src/ui/layout/ContentLayout';
import { ViewportModeProvider } from '../../src/hooks/useViewportMode';
import { ConnectionIdContext } from '../../src/storage';
import { useAppStore } from '../../src/storage/appStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CONN = 'package-ui-layout';

let root: Root;
let session: MudSession;
let host: HTMLElement;

beforeEach(() => {
    document.body.replaceChildren();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    session = new MudSession();
    session.windows.setConnectionId(CONN);
    session.packageUi.setPolicy({ declaresMobile: p => p === 'phone-hud', shownAnyway: () => false });
    session.labels.create('hudLabel', { x: 0, y: 0, width: 40, height: 20, fillBackground: false });
    session.labels.create('myLabel', { x: 0, y: 30, width: 40, height: 20, fillBackground: false });
    session.packageUi.setMakers({ kind: 'label', name: 'hudLabel' }, ['tiny-hud']);
    session.packageUi.setMakers({ kind: 'label', name: 'myLabel' }, []);
    session.windows.open('hudChat', { kind: 'text', title: 'hudChat', autoDock: false, ignoreHint: true });
    session.windows.markAsMiniConsole('hudChat');
    session.packageUi.setMakers({ kind: 'window', name: 'hudChat' }, ['tiny-hud']);
    session.windows.open('hudTabs', { kind: 'text', title: 'hudTabs', docked: 'right' });
    session.packageUi.setMakers({ kind: 'window', name: 'hudTabs' }, ['tiny-hud']);
    session.windows.open('phoneTabs', { kind: 'text', title: 'phoneTabs', docked: 'right' });
    session.packageUi.setMakers({ kind: 'window', name: 'phoneTabs' }, ['phone-hud']);
    session.cmdLines.create('hudInput', { x: 0, y: 60, width: 40, height: 20 });
    session.packageUi.setMakers({ kind: 'commandLine', name: 'hudInput' }, ['tiny-hud']);
    session.scrollBoxes.create('hudBox', { x: 0, y: 90, width: 40, height: 20 });
    session.packageUi.setMakers({ kind: 'scrollBox', name: 'hudBox' }, ['tiny-hud']);
    useAppStore.getState().patchConnectionProfile(CONN, { outputBackgroundImage: { url: 'hud-bg.png', mode: 2 } });
    session.packageUi.setLookSetters('backgroundImage', ['tiny-hud']);
});
afterEach(() => {
    act(() => root.unmount());
    session.destroy();
});

function mount(width: number): void {
    const measured = document.createElement('div');
    Object.defineProperty(measured, 'clientWidth', { value: width });
    act(() => {
        root.render(createElement(ConnectionIdContext.Provider, { value: CONN },
            createElement(ViewportModeProvider, {
                element: measured,
                children: createElement(ContentLayout, { session, manager: session.windows, connectionId: CONN }),
            })));
    });
}

const labelShown = (name: string) => document.querySelector(`[data-mudlet-label="${name}"]`) !== null;
const tabs = () => [...document.querySelectorAll('.mobile-switcher__tab')].map(t => t.textContent);
const miniConsole = (id: string) => document.querySelector<HTMLElement>(`[data-window-id="${id}"]`);
const cmdLineShown = (name: string) => document.querySelector(`[data-mudlet-cmdline-overlay="${name}"]`) !== null;
const scrollBoxDrawn = (name: string) =>
    document.querySelector<HTMLElement>(`[data-mudlet-scrollbox="${name}"]`)?.style.display !== 'none';
const backgroundDrawn = () => [...document.querySelectorAll<HTMLElement>('[style]')]
    .some(el => el.style.backgroundImage.includes('hud-bg.png'));

describe('in the phone layout', () => {
    it('leaves out what a package made, and keeps the profile\'s', () => {
        mount(400);
        expect(session.packageUi.mobileLayout).toBe(true);
        expect(labelShown('hudLabel')).toBe(false);
        expect(cmdLineShown('hudInput')).toBe(false);
        expect(scrollBoxDrawn('hudBox')).toBe(false);
        expect(backgroundDrawn()).toBe(false);
        expect(labelShown('myLabel')).toBe(true);
        expect(tabs()).toEqual(['Main', 'phoneTabs']);
        const chat = miniConsole('hudChat');
        expect(chat).not.toBeNull();
        expect(chat!.style.visibility).toBe('hidden');
        expect(chat!.getAttribute('aria-hidden')).toBe('true');
    });
});

describe('a package\'s border', () => {
    beforeEach(() => {
        useAppStore.getState().patchConnectionProfile(CONN, { outputBorders: { top: 0, right: 0, bottom: 0, left: 200 } });
        session.packageUi.setLookSetters('borderLeft', ['tiny-hud']);
    });
    const paddingLeft = () => document.querySelector<HTMLElement>('.output-area-content')!.style.paddingLeft;

    it('gives its strip to the console in the phone layout', () => {
        mount(400);
        expect(paddingLeft()).toBe('');
    });

    it('is drawn at desktop width', () => {
        mount(1400);
        expect(paddingLeft()).toBe('200px');
    });
});

describe('at desktop width', () => {
    it('draws everything', () => {
        mount(1400);
        expect(session.packageUi.mobileLayout).toBe(false);
        expect(labelShown('hudLabel')).toBe(true);
        expect(labelShown('myLabel')).toBe(true);
        expect(cmdLineShown('hudInput')).toBe(true);
        expect(scrollBoxDrawn('hudBox')).toBe(true);
        expect(backgroundDrawn()).toBe(true);
        expect(miniConsole('hudChat')?.style.visibility).not.toBe('hidden');
    });

    it('draws what it left out once the window grows past a phone\'s', () => {
        mount(400);
        expect(labelShown('hudLabel')).toBe(false);
        const scrollback = document.querySelector('.output-area-content');
        mount(1400);
        expect(session.packageUi.mobileLayout).toBe(false);
        expect(labelShown('hudLabel')).toBe(true);
        // One OutputArea across the crossing, so the scrollback is not rebuilt
        expect(document.querySelector('.output-area-content')).toBe(scrollback);
    });
});
