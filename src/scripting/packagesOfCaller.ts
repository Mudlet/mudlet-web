/** One level of the Lua stack, as debug.getinfo's `source` and `what` give it. */
export interface CallerFrame { source: string; what: string }

export interface FrameOwnership {
    /** The packages or modules owning a frame's code ('' for the profile's), as ScriptingEngine.ownersOfFrame reads them. */
    ownersOfFrame(source: string, isMain: boolean, calledFromMain: boolean): Set<string>;
    dependenciesOf(pkg: string): string[];
}

const INTERNAL_CHUNK = '=[C]';
const ITEM_SOURCES = ['Script: ', 'Trigger: ', 'Alias: ', 'Timer: ', 'Key: ', 'Button: '];

// A file, or one of Mudlet's items, rather than a string compiled with loadstring()
function namesAFileOrItem(source: string): boolean {
    return source.startsWith('@') || ITEM_SOURCES.some(kind => source.startsWith(kind));
}

/**
 * The packages that made what the code on `frames` (innermost first) asked for:
 * desktop's packagesOfCaller (Mudlet/Mudlet#13050). Passes over code no package
 * owns, such as Geyser's, so what Geyser makes for a package is the package's;
 * and over a library, to the package that lists it in its dependencies. Code
 * compiled from a string counts as the profile's, as that is how a "lua" alias
 * runs what the player types. Mudlet Web's own Lua is C here, as it is to
 * debug.getinfo.
 */
export function packagesOfCaller(frames: readonly CallerFrame[], ownership: FrameOwnership): string[] {
    let callers = new Set<string>();
    for (let level = 0; level < frames.length; level++) {
        const { source, what } = frames[level];
        if (what === 'C' || what === 'tail' || source === INTERNAL_CHUNK) continue;
        const owners = ownership.ownersOfFrame(source, what === 'main', calledFromMain(frames, level));
        if (owners.size === 0) {
            if (namesAFileOrItem(source)) continue;
            break;
        }
        if (owners.has('')) break;
        if (callers.size === 0) {
            callers = owners;
            continue;
        }
        if ([...owners].some(owner => callers.has(owner))) continue;
        const aLibraryOfEach = [...owners].every(owner => {
            const dependencies = ownership.dependenciesOf(owner);
            return [...callers].every(caller => dependencies.includes(caller));
        });
        if (!aLibraryOfEach) break;
        callers = owners;
    }
    return [...callers].sort();
}

// Whether a main chunk of the same source calls frame `level` with only frames of that source between
function calledFromMain(frames: readonly CallerFrame[], level: number): boolean {
    const source = frames[level].source;
    for (let below = level + 1; below < frames.length && frames[below].source === source; below++) {
        if (frames[below].what === 'main') return true;
    }
    return false;
}
