/**
 * Mudlet's setMainCommandLineGeometry / getMainCommandLineGeometry /
 * resetMainCommandLineGeometry: the main command line taken out of the footer
 * row and placed in the main window, a user window or a scroll box, and put
 * back.
 *
 * The command bar is a React component; ContentLayout renders it through a
 * portal into one detached host element that never changes, and that host is
 * what moves — into the footer slot, or into the overlay of the window that
 * holds it. React never sees the host change parents, so the bar (its caret,
 * its history position, its focus) survives every move.
 *
 * Everything here is synchronous: a script that places the line reads back
 * getMainWindowSize() in its next statement, and hears sysWindowResizeEvent,
 * sysMainCommandLineMoved and sysMainCommandLineHeightChanged before the call
 * returns, as on desktop.
 */

export interface MainCommandLineGeometry {
    window: string;
    x: number;
    y: number;
    width: number;
    height: number;
    /** The tallest the line grows to as its text takes more rows; null for no limit. */
    maxHeight: number | null;
}

export interface MainCommandLinePlacementDeps {
    /** Whether `name` can hold the line: 'main', a user window or a scroll box. */
    windowState(name: string): 'shown' | 'hidden' | null;
    /** The element the line is positioned in for `name`, once it has mounted. */
    targetElement(name: string): HTMLElement | null;
    raiseEvent(event: string, args: unknown[]): void;
    /** Measure the main window again, raising sysWindowResizeEvent if it changed. */
    mainResized(): void;
}

/** Desktop's floor: a narrower or shorter box has no room for a row of text. */
export const MAIN_COMMAND_LINE_MIN_WIDTH = 50;
export const MAIN_COMMAND_LINE_MIN_HEIGHT = 10;
/** sysMainCommandLineHeightChanged events one change may raise, handlers that
 *  move the line again included — a handler that never lets it settle stops here. */
const HEIGHT_EVENTS_PER_CHANGE = 3;

const PLACED_CLASS = 'main-command-line-host--placed';

export class MainCommandLinePlacement {
    private geometry: MainCommandLineGeometry | null = null;
    private deps: MainCommandLinePlacementDeps | null = null;
    private host: HTMLElement | null = null;
    private slot: HTMLElement | null = null;
    private lastHeights: [number, number] | null = null;
    private heightDepth = 0;
    private heightEvents = 0;
    private readonly onInput = () => this.contentChanged();

    configure(deps: MainCommandLinePlacementDeps | null): void {
        this.deps = deps;
    }

    /** ContentLayout's portal host and the footer slot it sits in by default. */
    attach(host: HTMLElement | null, slot: HTMLElement | null): void {
        this.host?.removeEventListener('input', this.onInput);
        this.host = host;
        this.slot = slot;
        host?.addEventListener('input', this.onInput);
        this.applyDom();
    }

    get(): MainCommandLineGeometry | null {
        return this.geometry ? { ...this.geometry } : null;
    }

    /** true, or the reason it was refused (the line then stays where it was). */
    place(g: MainCommandLineGeometry): true | string {
        const deps = this.deps;
        if (!deps) return 'the profile has no main window';
        if (g.width < MAIN_COMMAND_LINE_MIN_WIDTH) {
            return `width ${g.width} is too narrow, it must be at least ${MAIN_COMMAND_LINE_MIN_WIDTH}`;
        }
        if (g.height < MAIN_COMMAND_LINE_MIN_HEIGHT) {
            return `height ${g.height} is too short, it must be at least ${MAIN_COMMAND_LINE_MIN_HEIGHT}`;
        }
        if (g.maxHeight !== null && g.maxHeight < g.height) {
            return `maximum height ${g.maxHeight} is less than the height ${g.height}`;
        }
        const state = g.window === 'main' ? 'shown' : deps.windowState(g.window);
        if (state === null) return `window '${g.window}' not found`;
        if (state === 'hidden') return `window '${g.window}' is hidden`;

        const prev = this.geometry;
        const same = !!prev && prev.window === g.window && prev.x === g.x && prev.y === g.y
            && prev.width === g.width && prev.height === g.height && prev.maxHeight === g.maxHeight;
        this.geometry = { ...g };
        if (!prev) this.lastHeights = null;
        this.applyDom();
        // The footer row's room goes to the main window on the first placement.
        if (!prev) deps.mainResized();
        if (!same) deps.raiseEvent('sysMainCommandLineMoved', ['placed']);
        this.layout();
        return true;
    }

    /** Back to the footer row. Answers true whether or not it was placed. */
    reset(): boolean {
        if (!this.geometry) return true;
        this.geometry = null;
        this.lastHeights = null;
        this.applyDom();
        // Told first, so a Geyser.MainCommandLine has let go before the main
        // window's resize repositions it — or it would place the line again.
        this.deps?.raiseEvent('sysMainCommandLineMoved', ['footer']);
        this.deps?.mainResized();
        return true;
    }

    /** Put the line back without telling scripts: the profile is going away. */
    dispose(): void {
        this.geometry = null;
        this.lastHeights = null;
        this.applyDom();
    }

    /** A user window or scroll box was hidden or deleted: a line in it goes
     *  back to the footer. */
    containerGone(name: string): void {
        if (this.geometry && this.geometry.window === name) this.reset();
    }

    /** A window's element mounted after the line was placed in it. */
    retarget(): void {
        if (!this.geometry || !this.host) return;
        const target = this.deps?.targetElement(this.geometry.window) ?? null;
        if (target && this.host.parentNode !== target) {
            this.applyDom();
            this.layout();
        }
    }

    /** The text on the line changed: it may want more rows, or fewer. */
    contentChanged(): void {
        if (this.geometry) this.layout();
    }

    private applyDom(): void {
        const host = this.host;
        if (!host) return;
        const g = this.geometry;
        if (!g) {
            host.classList.remove(PLACED_CLASS);
            for (const p of ['position', 'left', 'top', 'width', 'height', 'z-index', 'pointer-events']) {
                host.style.removeProperty(p);
            }
            if (this.slot && host.parentNode !== this.slot) this.slot.appendChild(host);
            return;
        }
        host.classList.add(PLACED_CLASS);
        host.style.position = 'absolute';
        host.style.zIndex = '1000';
        host.style.pointerEvents = 'auto';
        const target = this.deps?.targetElement(g.window) ?? null;
        if (target) {
            if (host.parentNode !== target) target.appendChild(host);
        } else if (host.parentNode) {
            // Not mounted yet: off the page until it is (see retarget).
            host.parentNode.removeChild(host);
        }
    }

    /** Size the line to the rows its text takes, between its height and its
     *  maximum, growing upward from its bottom edge. */
    private layout(): void {
        const g = this.geometry;
        const host = this.host;
        if (!g) return;
        const wanted = host ? this.measureWanted(host) : g.height;
        const limit = g.maxHeight ?? Infinity;
        const height = Math.max(g.height, Math.min(wanted, limit));
        if (host) {
            host.style.left = `${g.x}px`;
            host.style.top = `${g.y + g.height - height}px`;
            host.style.width = `${g.width}px`;
            host.style.height = `${height}px`;
        }
        this.reportHeight(height, wanted);
    }

    private reportHeight(height: number, wanted: number): void {
        const last = this.lastHeights;
        if (last && last[0] === height && last[1] === wanted) return;
        this.lastHeights = [height, wanted];
        if (this.heightEvents >= HEIGHT_EVENTS_PER_CHANGE) return;
        this.heightEvents++;
        this.heightDepth++;
        try {
            this.deps?.raiseEvent('sysMainCommandLineHeightChanged', [height, wanted]);
        } finally {
            this.heightDepth--;
            if (this.heightDepth === 0) this.heightEvents = 0;
        }
    }

    /** The pixels the line needs to show every row of its text. */
    private measureWanted(host: HTMLElement): number {
        const input = host.querySelector<HTMLElement>('.command-input');
        if (!input) return this.geometry?.height ?? 0;
        // Measured at its natural height: neither the box it fills nor the
        // flex that stretches it into that box may make it look taller.
        const style = input.style;
        const saved = ['height', 'flex'].map(p => [p, style.getPropertyValue(p), style.getPropertyPriority(p)] as const);
        style.setProperty('height', 'auto', 'important');
        style.setProperty('flex', 'none', 'important');
        const cs = getComputedStyle(input);
        const content = input.scrollHeight
            + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
        for (const [p, value, priority] of saved) {
            if (value) style.setProperty(p, value, priority);
            else style.removeProperty(p);
        }
        let extra = 0;
        const bar = input.closest<HTMLElement>('.command-bar');
        if (bar) {
            const bs = getComputedStyle(bar);
            extra = (parseFloat(bs.paddingTop) || 0) + (parseFloat(bs.paddingBottom) || 0)
                + (parseFloat(bs.borderTopWidth) || 0) + (parseFloat(bs.borderBottomWidth) || 0);
        }
        return Math.ceil(content + extra);
    }
}
