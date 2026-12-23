// mudlet-web#503: wheeling up over a console whose text all fits opened the
// split view, and since nothing could scroll no scroll event ever closed it.
//
// (JSX is avoided so the file stays a plain .test.ts, matching the include glob.)
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStickyOutput, type UseStickyOutputResult } from '../../src/hooks/useOutput';

let root: Root | null = null;
let resized: () => void;

beforeEach(() => {
    document.body.replaceChildren();
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('ResizeObserver', class {
        constructor(cb: () => void) { resized = cb; }
        observe() {}
        disconnect() {}
    });
});
afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    vi.unstubAllGlobals();
});

/** A console 100px tall showing `textHeight` px of text, following its end. */
function mount(textHeight: number) {
    const seen: { current: UseStickyOutputResult | null } = { current: null };
    function Probe() {
        const r = useStickyOutput(null);
        seen.current = r;
        return createElement('div', null,
            createElement('div', { ref: r.outputRef }, createElement('div', { ref: r.sentinelRef })),
            createElement('div', null, createElement('div', { ref: r.stickyAreaRef })),
        );
    }
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => { root!.render(createElement(Probe)); });
    const output = seen.current!.outputRef.current!;
    const lowerPane = seen.current!.stickyAreaRef.current!.parentElement!;
    // scrollHeight is never less than clientHeight, as in a browser.
    const geo = { text: textHeight, view: 100, top: Math.max(0, textHeight - 100) };
    Object.defineProperty(output, 'scrollHeight', { get: () => Math.max(geo.text, geo.view) });
    Object.defineProperty(output, 'clientHeight', { get: () => geo.view });
    Object.defineProperty(output, 'scrollTop', { get: () => geo.top, set: (v: number) => { geo.top = v; } });
    const wheel = (deltaY: number, target: HTMLElement = output, init: WheelEventInit = {}) =>
        act(() => {
            const e = new WheelEvent('wheel', { deltaY, ...init });
            // happy-dom's WheelEvent does not take the modifier keys.
            if (init.ctrlKey) Object.defineProperty(e, 'ctrlKey', { value: true });
            target.dispatchEvent(e);
        });
    return { output, lowerPane, geo, wheel, isSplit: () => seen.current!.isSplitView };
}

describe('mudlet-web#503: the wheel and the split view', () => {
    it('does not split a console whose text all fits', () => {
        const { wheel, isSplit } = mount(60);
        wheel(-100);
        expect(isSplit()).toBe(false);
    });

    it('still splits one with scrollback above', () => {
        const { wheel, isSplit } = mount(500);
        wheel(-100);
        expect(isSplit()).toBe(true);
    });

    it('does not split when scrolling is disabled, or on a Ctrl+wheel zoom', () => {
        const { output, wheel, isSplit } = mount(500);
        wheel(-100, output, { ctrlKey: true });
        expect(isSplit()).toBe(false);
        output.classList.add('mudlet-no-scrolling');
        wheel(-100);
        expect(isSplit()).toBe(false);
    });

    it('scrolling down closes a split left over once the text fits, over either pane', () => {
        for (const pane of ['output', 'lowerPane'] as const) {
            const m = mount(500);
            m.wheel(-100);
            m.geo.text = 60;
            m.geo.top = 0;
            m.wheel(100, m[pane]);
            expect(m.isSplit()).toBe(false);
            act(() => { root?.unmount(); });
        }
    });

    it('growing the console until the text fits closes the split', () => {
        const { geo, wheel, isSplit } = mount(500);
        wheel(-100);
        geo.top = 0;
        act(() => resized());
        expect(isSplit()).toBe(true);
        geo.view = 600;
        act(() => resized());
        expect(isSplit()).toBe(false);
    });
});
