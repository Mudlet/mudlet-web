import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createElement, act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WindowCmdLine } from '../../src/ui/windows/panels/WindowCmdLine';
import { WindowManager } from '../../src/ui/windows/WindowManager';

// setCmdLinePlaceholder on a user window's or miniconsole's own command line
// (enableCommandLine) is drawn on its input, as on the main bar and overlay
// lines — not only stored for getCmdLinePlaceholder to read back.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

beforeEach(() => {
    document.body.replaceChildren();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
});

/** Renders the window's command line from what WindowManager notifies, the
 *  way ContentLayout hands it to TextPanel/HtmlPanel. */
function mount(manager: WindowManager, id: string) {
    const Harness = () => {
        const [win, setWin] = useState<{ cmdLineEnabled?: boolean; cmdLinePlaceholder?: string } | undefined>();
        useEffect(() => {
            manager.onWindowsChange = list => setWin(list.find(w => w.id === id));
            manager.initialize();
            return () => { manager.onWindowsChange = undefined; };
        }, []);
        return win?.cmdLineEnabled
            ? createElement(WindowCmdLine, { id, manager, placeholder: win.cmdLinePlaceholder })
            : null;
    };
    act(() => { root.render(createElement(Harness)); });
    return () => container.querySelector('textarea');
}

describe("a window's own command line shows setCmdLinePlaceholder's hint", () => {
    it('draws the hint, and takes it away on a reset', () => {
        const manager = new WindowManager();
        manager.open('uw', { kind: 'text', title: 'uw' });
        manager.enableCommandLine('uw');
        const input = mount(manager, 'uw');
        expect(input()!.hasAttribute('placeholder')).toBe(false);

        act(() => { manager.setCmdLinePlaceholder('uw', 'say something'); });
        expect(input()!.getAttribute('placeholder')).toBe('say something');

        act(() => { manager.setCmdLinePlaceholder('uw', ''); });
        expect(input()!.hasAttribute('placeholder')).toBe(false);
    });

    it('is refused for a window with no command line of its own', () => {
        const manager = new WindowManager();
        manager.open('plain', { kind: 'text', title: 'plain' });
        expect(manager.setCmdLinePlaceholder('plain', 'x')).toBe(false);
        expect(manager.setCmdLinePlaceholder('nowhere', 'x')).toBe(false);
    });

    it('does not carry the hint over to a line made again after deleteCommandLine', () => {
        const manager = new WindowManager();
        manager.open('uw', { kind: 'text', title: 'uw' });
        manager.enableCommandLine('uw');
        const input = mount(manager, 'uw');
        act(() => { manager.setCmdLinePlaceholder('uw', 'old hint'); });
        expect(input()!.getAttribute('placeholder')).toBe('old hint');

        act(() => { manager.deleteCommandLine('uw'); });
        expect(input()).toBeNull();
        act(() => { manager.enableCommandLine('uw'); });
        expect(input()!.hasAttribute('placeholder')).toBe(false);
    });
});
