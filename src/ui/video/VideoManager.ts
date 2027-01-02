// Mudlet's videos: `playVideoFile` and its family, and the game's own through
// GMCP `Client.Media`. As on desktop, a video is shown in the label its `key`
// names, or else in the window of that name, and fills it. A script's video
// without such a place is laid over the main viewport; the game's is not
// played, as on desktop. Files are looked up through the same loader callback
// the SoundManager uses, so VFS paths and http(s) URLs both work.

import type { MediaCaptionInfo } from '../sound/closedCaption';
import type { MediaOrigin } from '../sound/SoundManager';

type LoaderFn = (path: string) => Promise<ArrayBuffer | null>;

/** What a label or window is given to show. */
export interface SurfaceVideo {
    readonly element: HTMLVideoElement;
    /** The surface has put the element in the page, perhaps in another place
     *  than before: a browser pauses a video that is taken out of the page. */
    attached(): void;
    /** The surface is gone, or shows another video now. */
    lost(): void;
}

/** A place a video can be shown in, found by the video's `key`. */
export interface VideoSurface {
    /** Shows the video, and the surface itself if it was hidden. */
    attach(video: SurfaceVideo): void;
    detach(video: SurfaceVideo): void;
    /** Hides the surface, for a video played with `close`. Only a label has
     *  it: desktop takes no window back. */
    hide?(): void;
}

/** Picks out videos: each field that is given must match, as for sounds. */
export interface VideoFilter {
    name?: string;
    key?: string;
    tag?: string;
    origin?: MediaOrigin;
}

export interface PlayVideoOptions {
    /** The file as the request names it. */
    name: string;
    /** The label or window to show it in. */
    key?: string;
    tag?: string;
    /** Milliseconds into the file each pass starts and ends at. */
    start?: number;
    finish?: number;
    /** `false` restarts a video that plays already; else it is left to play on. */
    continue?: boolean;
    /** Hide the label when the video ends. */
    close?: boolean;
    /** 0..100 — Mudlet scale. Default 50. */
    volume?: number;
    /** Loop count. 1 = play once (default). -1 = infinite. */
    loops?: number;
    /** CSS units; default fills the viewport. */
    width?: string;
    height?: string;
    /** Optional closed-caption text (Mudlet's media `caption`). */
    caption?: string;
    /** Whose video this is, a script's or the game's: for the mute gates, and
     *  because neither stops, pauses or lists the other's. Default 'api'. */
    origin?: MediaOrigin;
}

interface ActiveVideo extends SurfaceVideo {
    name: string;
    /** Original path/URL the video was played from (for getPlayingVideos). */
    path: string;
    key: string;
    tag: string;
    origin: MediaOrigin;
    objectUrl: string | null;
    surface: VideoSurface | null;
    opts: PlayVideoOptions;
    /** Passes still to play, this one included. */
    passes: number;
    /** Paused by a script or the game, and not by the browser. */
    held: boolean;
}

/** The address a video is streamed from, or null for one that is not http(s).
 *  The name is appended to the base, as for a download (TMedia::parseUrl). */
export function videoStreamUrl(base: string, name: string): string | null {
    try {
        const url = new URL((base.endsWith('/') ? base : `${base}/`) + name);
        return /^https?:$/.test(url.protocol) ? url.toString() : null;
    } catch {
        return null;
    }
}

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;
const isUrl = (path: string) => /^https?:|^data:|^blob:/.test(path);
/** A script's 0..100 as the element's 0..1. */
const elementVolume = (volume = 50) => Math.max(0, Math.min(1, volume / 100));

function matches(v: ActiveVideo, f: VideoFilter): boolean {
    if (f.origin && v.origin !== f.origin) return false;
    if (f.name && v.name !== f.name && v.path !== f.name && baseName(v.path) !== f.name) return false;
    if (f.key && v.key !== f.key) return false;
    return !f.tag || v.tag === f.tag;
}

export class VideoManager {
    private loader: LoaderFn | null = null;
    /** Returns the DOM element that videos should be attached to. Set by
     *  WindowManager.observeMain so videos drop onto the main viewport. */
    private getMount: (() => HTMLElement | null) | null = null;
    private findSurface: ((key: string) => VideoSurface | null) | null = null;
    private active = new Set<ActiveVideo>();
    /** Buffers fetched ahead of play via loadVideoFile, keyed by VFS path. */
    private prefetched = new Map<string, ArrayBuffer>();
    /**
     * Per-origin mute gates, the video half of {@link SoundManager}'s. A muted
     * origin's videos keep playing (picture and position both advance) with the
     * element muted, and new ones start muted — nothing is stopped, so unmuting
     * restores audio mid-clip. `volume` is left alone so `getPlayingVideos`
     * still reports what the script asked for.
     */
    private muted: Record<MediaOrigin, boolean> = { api: false, game: false };
    /** Bumped by every {@link stopAll}. `play()` awaits a fetch before it can
     *  build the element, and a profile close inside that window would mount a
     *  video after teardown already cleared them — the sound-side twin is
     *  `SoundManager`'s epoch. */
    private epoch = 0;
    /** Set by {@link destroy} — permanent, unlike an epoch bump. */
    private destroyed = false;
    /** Fires once the element has actually begun playing — mirrors Mudlet's
     *  sysMediaStarted. Deliberately after `el.play()` resolves rather than
     *  beside the caption below it: autoplay policy can reject the play, and an
     *  event announcing a playback that never started is worse than none. */
    onStarted: ((file: string, path: string, key: string, tag: string) => void) | null = null;
    /** Fires when a video ends naturally or is stopped — mirrors Mudlet's
     *  sysMediaFinished. */
    onEnded: ((file: string, path: string, key: string, tag: string) => void) | null = null;
    /** Raised when a video starts ('plays') or finishes ('stops') so the engine
     *  can print a closed caption (Mudlet's enableClosedCaption). */
    onMediaCaption: ((info: MediaCaptionInfo) => void) | null = null;

    setLoader(fn: LoaderFn | null): void {
        this.loader = fn;
    }

    setMountPoint(fn: (() => HTMLElement | null) | null): void {
        this.getMount = fn;
    }

    setSurfaceFinder(fn: ((key: string) => VideoSurface | null) | null): void {
        this.findSurface = fn;
    }

    /** Mudlet `muteMediaAPI` / `muteMediaGame`, applied to video playback. See
     *  {@link muted}; the sound-side twin is `SoundManager.setOriginMuted`. */
    setOriginMuted(origin: MediaOrigin, muted: boolean): void {
        if (this.muted[origin] === muted) return;
        this.muted[origin] = muted;
        for (const v of this.active) {
            if (v.origin === origin) v.element.muted = muted;
        }
    }

    isOriginMuted(origin: MediaOrigin): boolean {
        return this.muted[origin];
    }

    /**
     * Mudlet `loadVideoFile`. Preloads (fetches + caches) a VFS-backed video so
     * the first playVideoFile has no fetch latency. http(s)/data/blob URLs need
     * no preloading (the element fetches them directly) and report success.
     * Returns false when no loader is wired or the fetch fails.
     */
    async preload(path: string): Promise<boolean> {
        const target = (path ?? '').trim();
        if (!target) return false;
        if (isUrl(target)) return true;
        if (this.prefetched.has(target)) return true;
        const buf = await this.loader?.(target) ?? null;
        if (!buf) return false;
        this.prefetched.set(target, buf);
        return true;
    }

    async play(path: string, opts: PlayVideoOptions): Promise<boolean> {
        if (this.destroyed) return false;
        const name = opts.name || path;
        const { key = '', tag = '', origin = 'api' } = opts;
        if (this.resume({ name, key, tag, origin })) return true;
        const epoch = this.epoch;

        let blob: Blob | null = null;
        if (!isUrl(path)) {
            const buf = this.prefetched.get(path) ?? await this.loader?.(path) ?? null;
            if (!buf) return false;
            blob = new Blob([buf as BlobPart], { type: 'video/mp4' });
        }
        // Teardown during the fetch above: the stop pass has already run, so an
        // element mounted now would play on with nothing tracking it.
        if (this.destroyed || this.epoch !== epoch) return false;

        for (const v of this.list({ key, origin })) {
            if (v.path === path && v.key === key) {
                if (opts.continue !== false) {
                    v.element.volume = elementVolume(opts.volume);
                    return true;
                }
                this.end(v);
            } else if (key) {
                // Another video for the same place.
                this.end(v);
            }
        }

        const surface = key ? this.findSurface?.(key) ?? null : null;
        const mount = surface || origin === 'game' ? null : this.getMount?.() ?? null;
        if (!surface && !mount) return false;

        const objectUrl = blob && URL.createObjectURL(blob);
        const el = document.createElement('video');
        el.src = objectUrl ?? path;
        el.autoplay = true;
        el.controls = false;
        el.playsInline = true;
        el.volume = elementVolume(opts.volume);
        // A muted origin plays silently from the start; unmuting later restores it.
        el.muted = this.muted[origin];
        el.style.position = 'absolute';
        el.style.top = '0';
        el.style.left = '0';
        el.style.width = (mount && opts.width) ?? '100%';
        el.style.height = (mount && opts.height) ?? '100%';
        el.style.objectFit = 'contain';
        el.style.background = mount ? 'transparent' : '#000';
        el.style.pointerEvents = 'none';
        if (mount) el.style.zIndex = '500';

        const loops = opts.loops ?? 1;
        const v: ActiveVideo = {
            name, path, key, tag, origin, opts, surface, objectUrl, element: el, held: false,
            passes: loops < 0 ? Infinity : Math.max(1, loops),
            attached: () => { if (this.active.has(v) && !v.held && el.paused) el.play().catch(() => {}); },
            lost: () => { this.end(v); },
        };
        const start = Math.max(0, opts.start ?? 0) / 1000;
        const finish = (opts.finish ?? 0) / 1000;
        const passOver = () => {
            if (--v.passes <= 0) { this.end(v); return; }
            el.currentTime = start;
            void el.play();
        };
        if (start > 0) el.addEventListener('loadedmetadata', () => { el.currentTime = start; }, { once: true });
        if (finish > start) el.addEventListener('timeupdate', () => { if (el.currentTime >= finish) passOver(); });
        el.addEventListener('ended', passOver);
        // Desktop ends a file it cannot play too: a script may wait for the end.
        el.addEventListener('error', () => { this.end(v); });

        this.active.add(v);
        if (surface) surface.attach(v);
        else mount!.appendChild(el);
        this.onMediaCaption?.({ kind: 'video', name, key, caption: opts.caption, action: 'plays' });
        try {
            await el.play();
            // A stop landing inside el.play() detached this element already;
            // announcing a start for it would be a lie.
            if (this.active.has(v)) this.onStarted?.(baseName(name), path, key, tag);
        } catch {
            // Autoplay may be blocked by user-gesture policy; the element still
            // exists and the user can recover via pause/resume scripts. No
            // sysMediaStarted is raised — nothing started.
        }
        return true;
    }

    /** Plays on what was paused and the request names, by at least one field.
     *  The game can do so with a key or tag alone. */
    resume(request: VideoFilter): boolean {
        if (!request.name && !request.key && !request.tag) return false;
        const paused = this.list(request).filter(v => v.held);
        for (const v of paused) {
            v.held = false;
            v.element.play().catch(() => {});
        }
        return paused.length > 0;
    }

    pause(filter: VideoFilter = {}): void {
        for (const v of this.list(filter)) {
            v.held = true;
            v.element.pause();
        }
    }

    stop(filter: VideoFilter = {}): void {
        for (const v of this.list(filter)) this.end(v);
    }

    /**
     * Mudlet `getPlayingVideos([settings])` / `getPausedVideos([settings])`.
     * Lists the videos currently in the requested play state that the filter
     * picks out. Volume is reported on Mudlet's 0..100 scale.
     */
    getByState(
        wantPaused: boolean,
        filter: VideoFilter = {},
    ): Array<{ name: string; path: string; key: string; tag: string; volume: number }> {
        return this.list(filter).filter(v => v.element.paused === wantPaused).map(v => ({
            name: v.name, path: v.path, key: v.key, tag: v.tag, volume: Math.round(v.element.volume * 100),
        }));
    }

    /** Takes every video away and tells nobody: for teardown. */
    stopAll(): void {
        this.epoch++;
        for (const v of this.list()) this.remove(v);
    }

    private list(filter: VideoFilter = {}): ActiveVideo[] {
        return Array.from(this.active).filter(v => matches(v, filter));
    }

    /** The video is over, at its end or because it was stopped. */
    private end(v: ActiveVideo): void {
        if (!this.remove(v)) return;
        if (v.opts.close) v.surface?.hide?.();
        this.onMediaCaption?.({ kind: 'video', name: v.name, key: v.key, caption: v.opts.caption, action: 'stops' });
        this.onEnded?.(baseName(v.name), v.path, v.key, v.tag);
    }

    private remove(v: ActiveVideo): boolean {
        if (!this.active.delete(v)) return false;
        try { v.element.pause(); } catch { /* element may already be detached */ }
        v.surface?.detach(v);
        v.element.remove();
        if (v.objectUrl) URL.revokeObjectURL(v.objectUrl);
        return true;
    }

    destroy(): void {
        this.destroyed = true;
        this.stopAll();
        this.prefetched.clear();
        this.loader = null;
        this.getMount = null;
        this.findSurface = null;
        this.onStarted = null;
        this.onEnded = null;
    }
}
