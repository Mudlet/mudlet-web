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

/** What a filter goes by. */
interface VideoIdentity {
    name: string;
    /** Original path/URL the video was played from (for getPlayingVideos). */
    path: string;
    key: string;
    tag: string;
    origin: MediaOrigin;
}

interface PendingVideo extends VideoIdentity {
    /** When it was asked for: a count that grows with each request. */
    asked: number;
}

interface ActiveVideo extends VideoIdentity, SurfaceVideo {
    objectUrl: string | null;
    surface: VideoSurface | null;
    opts: PlayVideoOptions;
    /** Passes still to play, this one included. */
    passes: number;
    /** Paused by a script or the game, and not by the browser. */
    held: boolean;
    /** Whether scripts were told that it started. */
    started: boolean;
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

/** A name matches whole, or as the bare file name of the request or the path, as
 *  for sounds. The address of a stream spells some names otherwise. */
function matches(v: VideoIdentity, f: VideoFilter): boolean {
    if (f.origin && v.origin !== f.origin) return false;
    if (f.name && v.name !== f.name && v.path !== f.name
        && baseName(v.name) !== f.name && baseName(v.path) !== f.name) return false;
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
    /** Videos whose file is still being found or read. A stop or a teardown in
     *  that time takes them out, and then they are not played. */
    private pending = new Set<PendingVideo>();
    private asked = 0;
    /** While a video is being put in its place: those that ended for it. Their
     *  handlers run once it is there, and can start and stop videos freely. */
    private endedMeanwhile: ActiveVideo[] | null = null;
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

    /** Plays a video whose file has to be found first, such as by a download. A
     *  stop reaches it meanwhile, and so does a later video for the same place
     *  once that one has its file. */
    async playFound(find: () => Promise<string | null>, opts: PlayVideoOptions): Promise<boolean> {
        const { name, key = '', tag = '', origin = 'api' } = opts;
        const asked = ++this.asked;
        const request: PendingVideo = { name, path: '', key, tag, origin, asked };
        this.pending.add(request);
        let path: string | null = null;
        let wanted = false;
        try {
            path = await find();
        } finally {
            wanted = this.pending.delete(request);
        }
        return wanted && path ? this.show(path, opts, asked) : false;
    }

    async play(path: string, opts: PlayVideoOptions): Promise<boolean> {
        return this.show(path, opts, ++this.asked);
    }

    private async show(path: string, opts: PlayVideoOptions, asked: number): Promise<boolean> {
        if (this.destroyed) return false;
        const name = opts.name || path;
        const { key = '', tag = '', origin = 'api' } = opts;
        if (this.resume({ name, key, tag, origin }, asked)) return true;
        const request: PendingVideo = { name, path, key, tag, origin, asked };

        let blob: Blob | null = null;
        if (!isUrl(path)) {
            this.pending.add(request);
            const buf = this.prefetched.get(path) ?? await this.loader?.(path) ?? null;
            if (!this.pending.delete(request) || !buf) return false;
            blob = new Blob([buf as BlobPart], { type: 'video/mp4' });
        }
        // Only now, as one that cannot be had takes nothing away.
        this.cancelOlder(request);

        const same = this.list({ key, origin }).find(v => v.path === path && v.key === key);
        if (same && opts.continue !== false) {
            same.element.volume = elementVolume(opts.volume);
            same.held = false;
            // Still paused when the browser wanted a click first.
            if (same.element.paused && same.element.isConnected) await this.begin(same);
            return true;
        }

        const ended: ActiveVideo[] = [];
        const outer = this.endedMeanwhile;
        this.endedMeanwhile = ended;
        let v: ActiveVideo | null;
        try {
            if (same) this.end(same);
            // Another video for the same place.
            if (key) for (const old of this.list({ key, origin })) this.end(old);
            v = this.mount(request, opts, blob);
        } finally {
            this.endedMeanwhile = outer;
        }
        for (const old of ended) this.announceEnd(old);
        if (!v || !this.active.has(v)) return false;
        this.onMediaCaption?.({ kind: 'video', name, key, caption: opts.caption, action: 'plays' });
        await this.begin(v);
        return true;
    }

    /** Makes the element and puts it in its place, or null if there is none. */
    private mount(request: VideoIdentity, opts: PlayVideoOptions, blob: Blob | null): ActiveVideo | null {
        const { path, key, origin } = request;
        const surface = key ? this.findSurface?.(key) ?? null : null;
        const mount = surface || origin === 'game' ? null : this.getMount?.() ?? null;
        if (!surface && !mount) return null;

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
            ...request, opts, surface, objectUrl, element: el, held: false, started: false,
            passes: loops < 0 ? Infinity : Math.max(1, loops),
            attached: () => { if (!v.held && el.paused) void this.begin(v); },
            lost: () => { this.end(v); },
        };
        const start = Math.max(0, opts.start ?? 0) / 1000;
        const finish = (opts.finish ?? 0) / 1000;
        const passOver = () => {
            if (--v.passes <= 0) { this.end(v); return; }
            el.currentTime = start;
            void this.begin(v);
        };
        if (start > 0) el.addEventListener('loadedmetadata', () => { el.currentTime = start; }, { once: true });
        // At the end of the file, `ended` comes as well and counts the pass.
        if (finish > start) el.addEventListener('timeupdate', () => { if (!el.ended && el.currentTime >= finish) passOver(); });
        el.addEventListener('ended', passOver);
        // Desktop ends a file it cannot play too: a script may wait for the end.
        el.addEventListener('error', () => { this.end(v); });

        this.active.add(v);
        if (surface) surface.attach(v);
        else mount!.appendChild(el);
        return v;
    }

    /** Plays the element, and tells scripts the first time it does. */
    private async begin(v: ActiveVideo): Promise<void> {
        if (!this.active.has(v)) return;
        try {
            await v.element.play();
        } catch {
            // Autoplay may be blocked by user-gesture policy. The element stays,
            // and playing the same video again starts it. No sysMediaStarted is
            // raised — nothing started.
            return;
        }
        // A stop landing inside play() detached the element already; announcing
        // a start for it would be a lie.
        if (v.started || !this.active.has(v)) return;
        v.started = true;
        this.onStarted?.(baseName(v.name), v.path, v.key, v.tag);
    }

    /** Plays on what was paused and the request names, by at least one field.
     *  The game can do so with a key or tag alone. A name has to match whole: a
     *  file of the same name from another folder is another video. */
    resume(request: VideoFilter, asked = ++this.asked): boolean {
        if (!request.name && !request.key && !request.tag) return false;
        const { name, ...rest } = request;
        const paused = this.list(rest).filter(v => v.held && (!name || v.name === name || v.path === name));
        for (const v of paused) {
            v.held = false;
            this.cancelOlder({ key: v.key, origin: v.origin, asked });
            // In a hidden window it goes on when that is shown: see `attached`.
            if (v.element.isConnected) void this.begin(v);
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
        this.cancelPending(filter);
        for (const v of this.list(filter)) this.end(v);
    }

    /** The video half of Mudlet's `purgeMediaCache`. */
    purgeCache(): void {
        this.stop();
        this.prefetched.clear();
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
        this.pending.clear();
        for (const v of this.list()) this.remove(v);
    }

    private cancelPending(filter: VideoFilter): void {
        for (const p of this.pending) if (matches(p, filter)) this.pending.delete(p);
    }

    /** What was asked for earlier for the same place, and is still on its way,
     *  does not replace this one. */
    private cancelOlder({ key, origin, asked }: Pick<PendingVideo, 'key' | 'origin' | 'asked'>): void {
        if (!key) return;
        for (const p of this.pending) {
            if (p.key === key && p.origin === origin && p.asked < asked) this.pending.delete(p);
        }
    }

    private list(filter: VideoFilter = {}): ActiveVideo[] {
        return Array.from(this.active).filter(v => matches(v, filter));
    }

    /** The video is over, at its end or because it was stopped. */
    private end(v: ActiveVideo): void {
        if (!this.remove(v)) return;
        if (v.opts.close) v.surface?.hide?.();
        if (this.endedMeanwhile) this.endedMeanwhile.push(v);
        else this.announceEnd(v);
    }

    private announceEnd(v: ActiveVideo): void {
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
