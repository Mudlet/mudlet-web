import { isMacPlatform } from '../../mud/keybindings/qtKeys';

const HOLD_MS = 500;
/** How far a resting finger may drift before the press counts as a scroll. */
const DRIFT_PX = 10;

/**
 * Open a link's menu on a long press on an iPhone or iPad. Browsers there
 * select the text and send no `contextmenu`, so the press is timed here and the
 * event sent to the link. Android browsers send it themselves.
 */
export function openMenuOnLongPress(link: HTMLElement): void {
    if (!isMacPlatform()) return; // true on an iPhone or iPad too
    let timer: ReturnType<typeof setTimeout> | undefined;
    let start = { clientX: 0, clientY: 0 };
    let opened = false;

    const stop = (): void => {
        clearTimeout(timer);
        link.style.removeProperty('-webkit-user-select');
    };

    link.addEventListener('touchstart', (e) => {
        stop();
        opened = false;
        if (e.touches.length !== 1) return;
        const { clientX, clientY } = e.touches[0];
        start = { clientX, clientY };
        // Or Safari selects the link's text under the open menu.
        link.style.setProperty('-webkit-user-select', 'none');
        timer = setTimeout(() => {
            opened = true;
            link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ...start }));
        }, HOLD_MS);
    }, { passive: true });
    link.addEventListener('touchmove', (e) => {
        const t = e.touches[0];
        if (e.touches.length !== 1
            || Math.hypot(t.clientX - start.clientX, t.clientY - start.clientY) > DRIFT_PX) stop();
    }, { passive: true });
    link.addEventListener('touchend', (e) => {
        stop();
        // Or the browser may turn the release into a click on the link.
        if (opened) e.preventDefault();
    });
    link.addEventListener('touchcancel', stop);
}
