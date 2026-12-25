/**
 * Which package made each window and set each part of the main window's look,
 * and so what the phone layout leaves out (docs/MUDLET_API.md, "A package's
 * interface on a phone"): what only packages that do not declare
 * `mobile = [[yes]]` made, unless the player shows it anyway. Scripts are told
 * nothing of this; the windows stay, and keep the sizes they would have drawn.
 *
 * Mirrors desktop's TWindowRegistry makers and look setters (Mudlet/Mudlet#13050)
 * and Android's PackageUi.kt, so all three leave out the same things.
 */

export const MADE_KINDS = ['label', 'window', 'scrollBox', 'commandLine'] as const;
export type MadeKind = typeof MADE_KINDS[number];

export const LOOKS = [
    'borderTop', 'borderRight', 'borderBottom', 'borderLeft', 'backgroundImage', 'appStyleSheet', 'profileStyleSheet',
] as const;
export type Look = typeof LOOKS[number];

export const BORDER_LOOKS = {
    top: 'borderTop', right: 'borderRight', bottom: 'borderBottom', left: 'borderLeft',
} as const satisfies Record<string, Look>;

export type BorderSide = keyof typeof BORDER_LOOKS;

export const BORDER_SIDES = Object.keys(BORDER_LOOKS) as BorderSide[];

export interface MadeRef { kind: MadeKind; name: string }

/** What PackageUi asks of the windows that exist now. */
export interface PackageUiTree {
    /** The window or scroll box `ref` sits in; undefined in the main window, or when it is gone. */
    parentOf(ref: MadeRef): MadeRef | undefined;
    exists(ref: MadeRef): boolean;
    /** Mapper windows: always drawn, so what holds one is drawn too. */
    mappers(): MadeRef[];
}

/** What PackageUi asks of the installed packages and modules, and the player's choices. */
export interface PackageUiPolicy {
    declaresMobile(pkg: string): boolean;
    shownAnyway(pkg: string): boolean;
}

/** A `mobile` value in a package's details that says its interface fits a phone, as desktop reads it. */
export function declaresMobile(value: string | undefined): boolean {
    const v = (value ?? '').trim().toLowerCase();
    return v === 'yes' || v === 'true';
}

const NO_TREE: PackageUiTree = { parentOf: () => undefined, exists: () => false, mappers: () => [] };
const NO_POLICY: PackageUiPolicy = { declaresMobile: () => true, shownAnyway: () => false };

const keyOf = (ref: MadeRef) => `${ref.kind}\0${ref.name}`;

export class PackageUi {
    private readonly makers = new Map<string, { ref: MadeRef; packages: string[] }>();
    private readonly lookSetters = new Map<Look, string[]>();
    private tree: PackageUiTree = NO_TREE;
    private policy: PackageUiPolicy = NO_POLICY;
    private mobile = false;
    private readonly listeners = new Set<() => void>();
    private version = 0;
    // Rebuilt at most once per task: a Geyser reflow asks for every label
    private holdersCache: Set<string> | null = null;

    setTree(tree: PackageUiTree): void {
        this.tree = tree;
        this.changed();
    }

    setPolicy(policy: PackageUiPolicy): void {
        this.policy = policy;
        this.changed();
    }

    /** The packages' details or the player's choices may have changed. */
    policyChanged(): void {
        this.changed();
    }

    setMakers(ref: MadeRef, packages: string[]): void {
        this.makers.set(keyOf(ref), { ref, packages });
        this.changed();
    }

    setLookSetters(look: Look, packages: string[]): void {
        const before = this.lookSetters.get(look) ?? [];
        if (before.length === packages.length && before.every((p, i) => p === packages[i])) return;
        this.lookSetters.set(look, packages);
        this.changed();
    }

    makersOf(ref: MadeRef): string[] {
        return this.makers.get(keyOf(ref))?.packages ?? [];
    }

    exists(ref: MadeRef): boolean {
        return this.tree.exists(ref);
    }

    setMobileLayout(on: boolean): void {
        if (this.mobile === on) return;
        this.mobile = on;
        this.changed();
    }

    /** True while the phone layout is on screen: getConfig("mobileLayout"). */
    get mobileLayout(): boolean {
        return this.mobile;
    }

    readonly subscribe = (fn: () => void): (() => void) => {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
    };

    /** Changes whenever what the phone layout leaves out may have; for useSyncExternalStore. */
    readonly drawnVersion = (): number => (this.mobile ? this.version : -1);

    /** Changes with every change, at any width: for what lists the packages. */
    readonly anyVersion = (): number => this.version;

    /** Whether the phone layout leaves `ref` out: made only by packages left out, or inside such a window. */
    hidden(ref: MadeRef): boolean {
        if (!this.mobile) return false;
        const holders = this.holders();
        for (let at: MadeRef | undefined = ref, depth = 0; at && depth < 64; at = this.tree.parentOf(at), depth++) {
            if (this.hiddenOwn(this.makersOf(at)) && !holders.has(keyOf(at))) return true;
        }
        return false;
    }

    hiddenLook(look: Look): boolean {
        return this.mobile && this.hiddenOwn(this.lookSetters.get(look) ?? []);
    }

    /** Border sizes as the phone layout draws them: a border left out gives its strip to the console. */
    drawnBorders<B extends Partial<Record<BorderSide, number>>>(borders: B | undefined): B | undefined {
        if (!borders || !this.mobile) return borders;
        let drawn: B | undefined;
        for (const side of BORDER_SIDES) {
            if (borders[side] && this.hiddenLook(BORDER_LOOKS[side])) {
                drawn ??= { ...borders };
                drawn[side] = 0 as B[BorderSide];
            }
        }
        return drawn ?? borders;
    }

    /** The pixels each side's border would take, were the borders the phone layout leaves out drawn. */
    borderStripLeftOut(borders: Partial<Record<BorderSide, number>> | undefined): Record<BorderSide, number> {
        const out = { top: 0, right: 0, bottom: 0, left: 0 };
        if (!borders || !this.mobile) return out;
        for (const side of BORDER_SIDES) {
            if (this.hiddenLook(BORDER_LOOKS[side])) out[side] = Math.max(0, borders[side] ?? 0);
        }
        return out;
    }

    /** Packages without the declaration that made a window there is now, or set a part of the look. */
    madeForLargerScreens(): Set<string> {
        const found = new Set<string>();
        const add = (packages: string[]) => {
            for (const p of packages) if (!this.policy.declaresMobile(p)) found.add(p);
        };
        for (const { ref, packages } of this.makers.values()) if (this.tree.exists(ref)) add(packages);
        for (const packages of this.lookSetters.values()) add(packages);
        return found;
    }

    // Only what packages made: the player has no switch for the profile's own
    private hiddenOwn(packages: string[]): boolean {
        return packages.length > 0
            && packages.every(p => !this.policy.declaresMobile(p))
            && !packages.some(p => this.policy.shownAnyway(p));
    }

    // A mapper, and a window drawn for a package of its own, keep what holds them
    private holders(): Set<string> {
        if (this.holdersCache) return this.holdersCache;
        const holders = new Set<string>();
        const keep = (ref: MadeRef) => {
            for (let at = this.tree.parentOf(ref), depth = 0; at && depth < 64; at = this.tree.parentOf(at), depth++) {
                if (holders.has(keyOf(at))) break;
                holders.add(keyOf(at));
            }
        };
        for (const ref of this.tree.mappers()) keep(ref);
        for (const { ref, packages } of this.makers.values()) {
            if (packages.length > 0 && !this.hiddenOwn(packages) && this.tree.exists(ref)) keep(ref);
        }
        this.holdersCache = holders;
        queueMicrotask(() => { this.holdersCache = null; });
        return holders;
    }

    private changed(): void {
        this.holdersCache = null;
        this.version++;
        for (const fn of [...this.listeners]) fn();
    }
}
