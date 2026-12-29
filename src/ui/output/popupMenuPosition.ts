/** Move a link menu, just opened at the pointer, back into view when it runs
 *  past an edge of the window, or of the part a pinch-zoomed page shows. */
export function keepMenuInWindow(box: HTMLElement): void {
    const r = box.getBoundingClientRect();
    const view = window.visualViewport;
    const place = (pointer: number, measured: number, size: number, from: number, length: number): string => {
        // On a zoomed page that is panned, Safari measures the pointer and the
        // box from the visible corner, but places the box from the page's.
        const at = pointer + (pointer - measured);
        return `${Math.max(from, Math.min(at, from + length - size))}px`;
    };
    box.style.left = place(parseFloat(box.style.left), r.left, r.width, view?.offsetLeft ?? 0, view?.width ?? window.innerWidth);
    box.style.top = place(parseFloat(box.style.top), r.top, r.height, view?.offsetTop ?? 0, view?.height ?? window.innerHeight);
}
