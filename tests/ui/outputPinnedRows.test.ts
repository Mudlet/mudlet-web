import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StickyOutputPanel } from '../../src/ui/output/StickyOutputPanel';
import { monoFontStack } from '../../src/utils/fontLoader';

// A pinned row height (a miniconsole's calcFontSize row, an MXP frame's cell)
// has to reach both panes of the console: the split view's lower pane is a
// sibling of the scrollback, not inside it, and left on the stylesheet's 1.3 it
// drew taller rows than the pane above. And with the row pinned to the font's
// own height there is no leading for the runs' 2px of padding to fill, so a
// coloured run's background would spill into the rows above and below.
//
// (JSX is avoided so the file stays a plain .test.ts, matching the include glob.)

const noRef = { current: null };

const baseProps = {
    outputRef: noRef as React.RefObject<HTMLDivElement | null>,
    sentinelRef: noRef as React.RefObject<HTMLDivElement | null>,
    stickyAreaRef: noRef as React.RefObject<HTMLDivElement | null>,
    isSplitView: false,
    scrollToBottom: () => {},
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
});

afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
});

function renderPanel(lineHeight?: number, fontFamily?: string) {
    act(() => { root.render(createElement(StickyOutputPanel, { ...baseProps, lineHeight, fontFamily })); });
    return {
        container: host.querySelector<HTMLElement>('.output-container')!,
        wrapper: host.querySelector<HTMLElement>('.output-wrapper')!,
        sticky: host.querySelector<HTMLElement>('.output-sticky')!,
    };
}

describe('a pinned row height', () => {
    it('reaches the scrollback and the split view\'s lower pane alike', () => {
        const { wrapper, sticky } = renderPanel(19);
        expect(wrapper.style.lineHeight).toBe('19px');
        expect(sticky.style.lineHeight).toBe('19px');
    });

    it('marks the console so its runs drop the padding the leading used to hold', () => {
        expect(renderPanel(19).container.classList.contains('output-container--pinned-rows')).toBe(true);
        const css = readFileSync(resolve(__dirname, '../../src/App.css'), 'utf8');
        expect(css).toMatch(/\.output-container--pinned-rows \.output-msg-content span \{\s*padding: 0;\s*\}/);
    });

    // The row is measured in monoFontStack; drawn in another list, a font that
    // isn't installed falls back to one the row wasn't measured for.
    it('draws in the font list the row is measured in, with the name quoted', () => {
        const { wrapper, sticky } = renderPanel(19, '3270 Font');
        // The DOM may respell the quotes, which mean the same either way.
        const names = (list: string) => list.replace(/["']/g, '');
        for (const el of [wrapper, sticky]) expect(names(el.style.fontFamily)).toBe(names(monoFontStack('3270 Font')));
        expect(monoFontStack('3270 Font')).toMatch(/^"3270 Font", 'Bitstream Vera Sans Mono', .*, monospace$/);
        // The default stack must stay App.css's --font-mono.
        const css = readFileSync(resolve(__dirname, '../../src/App.css'), 'utf8');
        expect(css.match(/--font-mono:\s*([^;]+);/)?.[1]).toBe(monoFontStack(''));
    });

    it('leaves an unpinned console on the stylesheet\'s line-height and padding', () => {
        const { container, wrapper, sticky } = renderPanel(undefined);
        expect(wrapper.style.lineHeight).toBe('');
        expect(sticky.style.lineHeight).toBe('');
        expect(container.classList.contains('output-container--pinned-rows')).toBe(false);
    });
});
