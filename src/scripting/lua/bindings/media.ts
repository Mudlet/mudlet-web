import type { TtsManager } from '../../../ui/tts/TtsManager';
import { videoStreamUrl, type VideoFilter } from '../../../ui/video/VideoManager';
import { canonicalMediaDirection } from '../../../ui/sound/mediaDirection';
import type { BindingContext } from './context';

/**
 * Mudlet's media globals: sound effects, music, video, and text-to-speech.
 *
 * All four share one calling convention. Lua may pass either a positional form
 * (`playSoundFile(name, volume)`) or a Mudlet-style options table; Bridge.lua
 * normalises positional → table before reaching these primitives, so every
 * `__`-prefixed binding here takes a single table argument.
 */

/**
 * Unwrap a wasmoon table proxy into a plain JS object.
 *
 * wasmoon hands Lua tables across as lazy proxies; `$detach(1)` materialises one
 * level, which is all these option tables ever need. A value that is already a
 * plain object (or absent) passes straight through.
 */
const detachOpts = (t: unknown): Record<string, unknown> => {
    if (!t || typeof t !== 'object') return {};
    const proxy = t as { $detach?: (dt: number) => Record<string, unknown> };
    return typeof proxy.$detach === 'function' ? proxy.$detach(1) : (t as Record<string, unknown>);
};

/** Optional numeric option: absent/nil/non-finite all read as "not supplied". */
const numOpt = (v: unknown): number | undefined => {
    if (v === undefined || v === null) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
};

/** Optional string option; the empty string reads as "not supplied". */
const strOpt = (v: unknown): string | undefined => {
    if (v === undefined || v === null) return undefined;
    const s = String(v);
    return s.length > 0 ? s : undefined;
};

/**
 * Mudlet playSoundFile / playMusicFile / stopSounds / stopMusic and friends.
 * Web Audio backend lives on session.sounds.
 */
export function installSoundBindings(ctx: BindingContext): void {
    const { lua, api } = ctx;
    const sounds = api.sounds;

    lua.global.set('__playSoundFile', (t: unknown) => {
        const o = detachOpts(t);
        void sounds.playSound({
            name: String(o.name ?? ''),
            volume: numOpt(o.volume),
            fadein: numOpt(o.fadein),
            fadeout: numOpt(o.fadeout),
            start: numOpt(o.start),
            finish: numOpt(o.finish),
            loops: numOpt(o.loops),
            key: strOpt(o.key),
            tag: strOpt(o.tag),
            priority: numOpt(o.priority),
            caption: strOpt(o.caption),
            // Bridge.lua has held the pan to -100..100 and spelt the
            // direction as TMedia keeps it.
            pan: numOpt(o.pan),
            direction: strOpt(o.direction),
            origin: 'api',
        });
        return true;
    });
    // updateSounds({name|key|tag, volume, pan, direction, duration}) —
    // Bridge.lua validates and normalises the table first.
    lua.global.set('__updateSounds', (t: unknown) => {
        const o = detachOpts(t);
        sounds.updateSounds(
            { name: strOpt(o.name), key: strOpt(o.key), tag: strOpt(o.tag), origin: 'api' },
            { volume: numOpt(o.volume), pan: numOpt(o.pan), direction: strOpt(o.direction), glideMs: numOpt(o.duration) },
        );
        return true;
    });
    // updateMusic({name|key|tag, volume, duration}) — the same for the
    // script's music, which is never placed; Bridge.lua has checked a volume
    // was given.
    lua.global.set('__updateMusic', (t: unknown) => {
        const o = detachOpts(t);
        sounds.updateSounds(
            { name: strOpt(o.name), key: strOpt(o.key), tag: strOpt(o.tag), origin: 'api', kinds: ['music'] },
            { volume: numOpt(o.volume), glideMs: numOpt(o.duration) },
        );
        return true;
    });
    // setMediaListener / getMediaListener — the way the player faces, which
    // turns every placed sound. A canonical facing in, false when refused.
    lua.global.set('__canonicalMediaDirection', (v: unknown) =>
        canonicalMediaDirection(typeof v === 'number' ? v : String(v ?? '')));
    lua.global.set('__setMediaListener', (facing: unknown) => sounds.setListenerFacing(String(facing ?? ''), 'script'));
    lua.global.set('__getMediaListener', () => sounds.getListenerFacing());
    lua.global.set('__playMusicFile', (t: unknown) => {
        const o = detachOpts(t);
        void sounds.playMusic({
            name: String(o.name ?? ''),
            volume: numOpt(o.volume),
            fadein: numOpt(o.fadein),
            fadeout: numOpt(o.fadeout),
            start: numOpt(o.start),
            finish: numOpt(o.finish),
            loops: numOpt(o.loops),
            key: strOpt(o.key),
            tag: strOpt(o.tag),
            caption: strOpt(o.caption),
            // Desktop's `continue` defaults to true: playing the track that is
            // already playing leaves it be unless the script says false.
            continue: o.continue !== false,
            origin: 'api',
        });
        return true;
    });
    // stopSounds([filter]) — Bridge.lua normalises the ordered
    // (name, key, tag, priority, fadeaway, fadeout) form into a table.
    lua.global.set('stopSounds', (t?: unknown) => {
        const o = detachOpts(t);
        sounds.stopSounds({
            name: strOpt(o.name),
            key: strOpt(o.key),
            tag: strOpt(o.tag),
            priority: numOpt(o.priority),
            fadeout: numOpt(o.fadeout),
            fadeaway: o.fadeaway === true,
        });
    });
    lua.global.set('__stopMusic', (t?: unknown) => {
        const o = detachOpts(t);
        sounds.stopMusic({
            name: strOpt(o.name),
            key: strOpt(o.key),
            tag: strOpt(o.tag),
            fadeout: numOpt(o.fadeout),
            fadeaway: o.fadeaway === true,
        });
    });
    // getPlayingSounds([filter]) — Bridge.lua normalises both the positional
    // (name[,key][,tag]) and the options-table forms into a single options
    // table, then re-indexes the JS 0-indexed array of {name,key,tag,volume}
    // into a 1-based Lua array. Like Mudlet, only media the Lua API started
    // is listed — a server's MSP/GMCP sounds are not the script's to see.
    lua.global.set('__getPlayingSounds', (t?: unknown) => {
        const o = detachOpts(t);
        return sounds.getPlaying({
            name: strOpt(o.name),
            key: strOpt(o.key),
            tag: strOpt(o.tag),
            priority: numOpt(o.priority),
            origin: 'api',
        });
    });
    // getPlayingMusic([filter]) — sister of getPlayingSounds for the music
    // channel. Same {name,key,tag} filter and {name,key,tag,volume} shape.
    lua.global.set('__getPlayingMusic', (t?: unknown) => {
        const o = detachOpts(t);
        return sounds.getPlaying({
            name: strOpt(o.name),
            key: strOpt(o.key),
            tag: strOpt(o.tag),
            origin: 'api',
        }, 'music');
    });
    // getPausedSounds / getPausedMusic — the script-started media that
    // pauseSounds / pauseMusic hold, in getPlayingSounds' shape.
    const filterOf = (t?: unknown) => {
        const o = detachOpts(t);
        return {
            name: strOpt(o.name),
            key: strOpt(o.key),
            tag: strOpt(o.tag),
            priority: numOpt(o.priority),
            origin: 'api' as const,
        };
    };
    lua.global.set('__getPausedSounds', (t?: unknown) => sounds.getPaused(filterOf(t)));
    lua.global.set('__getPausedMusic', (t?: unknown) => sounds.getPaused(filterOf(t), 'music'));
    // pauseSounds / pauseMusic([filter]) — hold the matching script-started
    // media where it is; playing the same name and key again resumes it.
    // Bridge.lua validates the filter table and hands its fields down.
    lua.global.set('__pauseSounds', (t?: unknown) => { sounds.pauseSounds(filterOf(t)); });
    lua.global.set('__pauseMusic', (t?: unknown) => { sounds.pauseMusic(filterOf(t)); });
    // loadSoundFile(name[, url]) | ({name=...}) — preload/decode so the first
    // playSoundFile has no decode latency. Bridge.lua normalises to a name.
    lua.global.set('__loadSoundFile', (t: unknown) => {
        const o = detachOpts(t);
        return sounds.preload(String(o.name ?? ''));
    });
    // loadMusicFile(name[, url]) | ({name=...}) — same preload/decode path as
    // loadSoundFile (the decode cache is keyed by path, not by sound/music
    // kind). Bridge.lua normalises both call shapes to a name.
    lua.global.set('__loadMusicFile', (t: unknown) => {
        const o = detachOpts(t);
        return sounds.preload(String(o.name ?? ''));
    });
    // Mudlet purgeMediaCache() — stop every sound, music track and video (each
    // raising sysMediaFinished), drop the buffers held for them, and delete the
    // profile's media/ directory, where every downloaded file was cached
    // (TMedia::purgeMediaCache).
    lua.global.set('purgeMediaCache', () => {
        sounds.purgeCache();
        api.videos.purgeCache();
        const vfs = ctx.vfs;
        const dir = vfs ? `${vfs.profilePath}/media` : null;
        if (vfs && dir && vfs.exists(dir)) {
            try { vfs.rmdir(dir, { recursive: true }); } catch { /* nothing left to delete */ }
        }
        return true;
    });
}

/**
 * Mudlet playVideoFile / pauseVideos / stopVideos.
 * Same VFS-or-URL loader as sounds. A video shows in the label or window its
 * `key` names, or over the main viewport. Table form only, as in Mudlet.
 */
export function installVideoBindings({ lua, api }: BindingContext): void {
    const videos = api.videos;
    const filterOf = (t: unknown): VideoFilter => {
        const o = detachOpts(t);
        return { name: strOpt(o.name), key: strOpt(o.key), tag: strOpt(o.tag), origin: 'api' };
    };

    lua.global.set('__playVideoFile', (t: unknown) => {
        const o = detachOpts(t);
        const url = o.stream === true ? strOpt(o.url) : undefined;
        const name = String(o.name ?? url ?? '');
        const path = url && o.name ? videoStreamUrl(url, name) : name;
        if (!path) return true;
        void videos.play(path, {
            name,
            key: strOpt(o.key),
            tag: strOpt(o.tag),
            start: numOpt(o.start),
            finish: numOpt(o.finish),
            continue: o.continue !== false,
            close: o.close === true,
            volume: numOpt(o.volume),
            loops: numOpt(o.loops),
            width: strOpt(o.width),
            height: strOpt(o.height),
            caption: strOpt(o.caption),
            origin: 'api',
        });
        // Desktop answers true once the request is accepted, as the sound
        // and music calls do; whether the file plays is reported by events.
        return true;
    });
    // loadVideoFile(name) | ({name=...}) — preload/cache so the first
    // playVideoFile has no fetch latency. Bridge.lua normalises to a name.
    lua.global.set('__loadVideoFile', (t: unknown) => {
        const o = detachOpts(t);
        const path = String(o.name ?? '');
        if (!path) return false;
        void videos.preload(path);
        return true;
    });
    lua.global.set('pauseVideos', (t?: unknown) => { videos.pause(filterOf(t)); });
    lua.global.set('stopVideos',  (t?: unknown) => { videos.stop(filterOf(t)); });
    // getPlayingVideos / getPausedVideos — list active <video> elements by
    // their play state, optionally filtered. Returns 0-indexed JS arrays of
    // {name, path, key, tag, volume}; Bridge.lua re-indexes to 1-based.
    lua.global.set('__getPlayingVideos', (t?: unknown) => videos.getByState(false, filterOf(t)));
    lua.global.set('__getPausedVideos', (t?: unknown) => videos.getByState(true, filterOf(t)));
}

/**
 * Mudlet ttsSpeak / ttsQueue / ttsSetRate / … — Web Speech API backend.
 *
 * The manager is constructed by the runtime (it needs the runtime's own event
 * emitter) and passed in, so this module stays free of runtime internals.
 *
 * These globals are bound BEFORE LuaGlobal.lua loads Other.lua, so its
 * `if not ttsSpeak` guard sees real implementations and skips installing the
 * no-op dummy stubs.
 */
export function installTtsBindings({ lua }: BindingContext, tts: TtsManager): void {
    // Raw primitives; the Mudlet-shaped ttsSpeak/ttsQueue/ttsClearQueue globals
    // wrap these in Bridge.lua, where argument validation and the (nil, message)
    // returns live — same split as __ttsGetQueue/ttsGetQueue below.
    lua.global.set('__ttsSpeak', (text: unknown) => { tts.speak(String(text ?? '')); });
    lua.global.set('__ttsQueue', (text: unknown, index?: unknown) => {
        tts.queue(String(text ?? ''), index === undefined ? undefined : Number(index));
    });
    lua.global.set('__ttsClearQueue', (index?: unknown) =>
        tts.clearQueue(index === undefined ? undefined : Number(index)));
    lua.global.set('ttsPause', () => { tts.pause(); });
    lua.global.set('ttsResume', () => { tts.resume(); });
    lua.global.set('ttsSkip', () => { tts.skip(); });
    lua.global.set('ttsGetState', () => tts.getState());
    lua.global.set('ttsGetCurrentVoice', () => tts.getCurrentVoice());
    lua.global.set('__ttsSetVoiceByName', (name: unknown) => tts.setVoiceByName(String(name ?? '')));
    lua.global.set('__ttsSetVoiceByIndex', (index: unknown) => tts.setVoiceByIndex(Number(index)));
    lua.global.set('__ttsSetRate', (rate: unknown) => { tts.setRate(Number(rate)); });
    lua.global.set('__ttsSetPitch', (pitch: unknown) => { tts.setPitch(Number(pitch)); });
    lua.global.set('__ttsSetVolume', (volume: unknown) => { tts.setVolume(Number(volume)); });
    lua.global.set('ttsGetRate', () => tts.getRate());
    lua.global.set('ttsGetPitch', () => tts.getPitch());
    lua.global.set('ttsGetVolume', () => tts.getVolume());
    // Array / nil-returning forms — Bridge.lua re-indexes the 0-based JS
    // arrays to 1-based Lua tables and maps a null current line to (nil, msg).
    lua.global.set('__ttsGetVoices', () => tts.getVoices());
    lua.global.set('__ttsGetQueue', (index?: unknown) =>
        index === undefined ? tts.getQueue() : tts.getQueue(Number(index)));
    lua.global.set('__ttsGetCurrentLine', () => tts.getCurrentLine() ?? false);
}
