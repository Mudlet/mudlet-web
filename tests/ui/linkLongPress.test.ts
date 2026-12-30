// A long press opens a link's menu. iPhone and iPad browsers send no
// contextmenu event for a touch, so the link times the press itself.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { AnsiAwareBuffer } from '../../src/mud/text/FormatState';
import { openOsc8Menu } from '../../src/ui/output/osc8Menu';
import { keepMenuInWindow } from '../../src/ui/output/popupMenuPosition';

const platform = vi.spyOn(navigator, 'platform', 'get');
beforeEach(() => {
    vi.useFakeTimers();
    platform.mockReturnValue('iPhone');
    document.body.replaceChildren();
});
afterEach(() => { vi.useRealTimers(); });
afterAll(() => { platform.mockRestore(); });

function linkWithMenu(menu = true) {
    const log: string[] = [];
    const buf = new AnsiAwareBuffer('go north now');
    buf.setHyperlink([3, 8], {
        onClick: () => log.push('run'),
        onContextMenu: menu ? (e) => log.push(`menu ${e.clientX},${e.clientY}`) : undefined,
    });
    document.body.appendChild(buf.toDom());
    return { log, link: document.querySelector<HTMLElement>('[data-output-clickable]')! };
}

function touch(link: HTMLElement, type: string, points: Array<[number, number]>) {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(e, { touches: points.map(([clientX, clientY]) => ({ clientX, clientY })) });
    link.dispatchEvent(e);
    return e;
}

describe('a long press on a link', () => {
    it('opens the menu under the finger, once, and the release does not run the link', () => {
        const { log, link } = linkWithMenu();
        touch(link, 'touchstart', [[40, 50]]);
        vi.advanceTimersByTime(2000);
        const release = touch(link, 'touchend', []);
        expect(log).toEqual(['menu 40,50']);
        // Or the browser turns the release into a click.
        expect(release.defaultPrevented).toBe(true);
    });

    it('leaves a tap alone', () => {
        const { log, link } = linkWithMenu();
        touch(link, 'touchstart', [[40, 50]]);
        vi.advanceTimersByTime(100);
        expect(touch(link, 'touchend', []).defaultPrevented).toBe(false);
        vi.advanceTimersByTime(2000);
        expect(log).toEqual([]);
    });

    it.each([
        ['the finger scrolls', (l: HTMLElement) => touch(l, 'touchmove', [[40, 90]])],
        ['a second finger lands', (l: HTMLElement) => touch(l, 'touchmove', [[40, 50], [90, 90]])],
        ['the browser takes the touch', (l: HTMLElement) => touch(l, 'touchcancel', [])],
    ])('does nothing when %s', (_name, interrupt) => {
        const { log, link } = linkWithMenu();
        touch(link, 'touchstart', [[40, 50]]);
        interrupt(link);
        vi.advanceTimersByTime(2000);
        expect(log).toEqual([]);
    });

    it('still opens when the finger trembles', () => {
        const { log, link } = linkWithMenu();
        touch(link, 'touchstart', [[40, 50]]);
        touch(link, 'touchmove', [[43, 52]]);
        vi.advanceTimersByTime(2000);
        expect(log).toEqual(['menu 40,50']);
    });

    it('leaves the press to an Android browser, which sends contextmenu itself', () => {
        platform.mockReturnValue('Linux armv81');
        const { log, link } = linkWithMenu();
        touch(link, 'touchstart', [[40, 50]]);
        vi.advanceTimersByTime(2000);
        expect(log).toEqual([]);
    });

    it('selects no text while the finger is down, and only then', () => {
        const { link } = linkWithMenu();
        // happy-dom drops this property, so watch it being set and removed.
        const set = vi.spyOn(link.style, 'setProperty');
        const remove = vi.spyOn(link.style, 'removeProperty');
        touch(link, 'touchstart', [[40, 50]]);
        expect(set).toHaveBeenLastCalledWith('-webkit-user-select', 'none');
        remove.mockClear();
        touch(link, 'touchend', []);
        expect(remove).toHaveBeenCalledWith('-webkit-user-select');
    });

    it('leaves a link with no menu alone, so its text can be selected', () => {
        const { link } = linkWithMenu(false);
        const set = vi.spyOn(link.style, 'setProperty');
        touch(link, 'touchstart', [[40, 50]]);
        expect(set).not.toHaveBeenCalled();
        vi.advanceTimersByTime(2000);
        expect(touch(link, 'touchend', []).defaultPrevented).toBe(false);
    });
});

describe('a link menu near the edge of the window', () => {
    const at = (left: number, top: number, width: number, height: number) => {
        const box = document.createElement('div');
        box.style.left = `${left}px`;
        box.style.top = `${top}px`;
        box.getBoundingClientRect = () => new DOMRect(left, top, width, height);
        keepMenuInWindow(box);
        return [box.style.left, box.style.top];
    };

    it('moves inside, and stays put when it already fits', () => {
        const { innerWidth: w, innerHeight: h } = window;
        expect(at(w - 20, h - 10, 150, 60)).toEqual([`${w - 150}px`, `${h - 60}px`]);
        expect(at(10, 20, 150, 60)).toEqual(['10px', '20px']);
        expect(at(30, 30, w + 50, h + 50)).toEqual(['0px', '0px']);
    });

    it('moves inside the part a pinch-zoomed page shows', () => {
        // Zoomed to twice the size and panned to the right half of a 402px page.
        vi.stubGlobal('visualViewport', { offsetLeft: 201, offsetTop: 100, width: 201, height: 357 });
        try {
            expect(at(300, 200, 150, 60)).toEqual(['252px', '200px']);
            expect(at(300, 440, 90, 60)).toEqual(['300px', '397px']);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('opens at the finger on an iPhone zoomed and panned page', () => {
        // Safari measures from the visible corner, and places from the page's.
        vi.stubGlobal('visualViewport', { offsetLeft: 201, offsetTop: 40, width: 201, height: 357 });
        try {
            const box = document.createElement('div');
            box.style.left = '30px';
            box.style.top = '120px';
            box.getBoundingClientRect = () => new DOMRect(30 - 201, 120 - 40, 120, 64);
            keepMenuInWindow(box);
            expect([box.style.left, box.style.top]).toEqual(['231px', '160px']);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('applies to the OSC 8 menu', () => {
        const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(window.innerWidth - 5, 5, 200, 50));
        openOsc8Menu(new MouseEvent('contextmenu', { clientX: window.innerWidth - 5, clientY: 5 }),
            [{ label: 'Strike', action: 'send:strike' }], undefined, () => {});
        rect.mockRestore();
        expect(document.getElementById('mudlet-popup-menu')!.style.left).toBe(`${window.innerWidth - 200}px`);
    });
});
