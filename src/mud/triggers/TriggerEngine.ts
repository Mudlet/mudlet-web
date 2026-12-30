import PCRE, { ENGINE_MATCH_LIMIT_VERB, pcreSubject } from './pcre/Pcre2';
import type { TriggerNode, TriggerPattern } from '../../storage/schema';
import { isColorizing, isTempParentRef, tempParentRef } from '../../storage/schema';
import { ItemIdSequence } from '../ItemIdSequence';
import { COLOR_DEFAULT, COLOR_IGNORED, parseColorPattern } from './legacyColorPatterns';
import type { RgbColor } from '../text/FormatState';
import { parseQColor } from '../../ui/labels/qColor';

export type { TriggerNode };

// A capture-group value. The regex path never yields `undefined` — Mudlet gives
// a non-participating group before the last participating one an empty string
// and leaves trailing ones out (see pcreToMatchResult) — but a caller may still
// hand one in, and it becomes `nil` in the Lua `matches` table.
type Capture = string | undefined;

type TempFn = (
    matches: Capture[],
    spans?: {
        captureSpans: CaptureSpan[];
        namedSpans?: Record<string, CaptureSpan>;
        matchSpan?: CaptureSpan;
    },
    namedGroups?: Record<string, string>,
) => void;

/**
 * Result of matching a trigger pattern against a line.
 *
 * `captureSpans` and `namedSpans` describe where each capture sits in the
 * source line — needed by `selectCaptureGroup` so it can re-select the
 * actual occurrence rather than picking the first textual match. Spans line
 * up positionally with `captures` (so `captureSpans[0]` is the position of
 * `captures[0]`, i.e. capture group 1). Both are optional because non-PCRE
 * matchers (substring/exactMatch/etc.) don't produce capture-group spans.
 */
type CaptureSpan = { start: number; length: number };

/**
 * What a filter trigger hands down to its children when THIS pattern kind is
 * the one that matched. Mudlet decides it per pattern kind rather than per
 * trigger, in the `if (mFilterTrigger)` tail of each `process*Match`:
 *
 *  - `'captures'` — the regex path (`TTrigger::processRegexMatch`,
 *    src/TTrigger.cpp:419-438). It offers the CAPTURE GROUPS only, and a
 *    pattern with no groups offers nothing at all: the tail is guarded by
 *    `captureList.size() > 1`, and the capture list is the whole match
 *    followed by the groups. This is why a filter on `test\d+$` never reaches
 *    its children on desktop (mudlet-web#157).
 *  - `'whole'` — substring, start-of-line, exact-match and colour patterns
 *    (src/TTrigger.cpp:498, :630, :757, :900), which offer the matched text.
 *  - `'none'` — `match_lua_code` (:797) and `match_prompt` (:819) never call
 *    `filter()`, so a filter matching on one of those offers nothing.
 */
type FilterMode = 'captures' | 'whole' | 'none';

type MatchResult = {
    captures: Capture[];
    matchedText: string;
    namedGroups?: Record<string, string>;
    captureSpans?: CaptureSpan[];
    namedSpans?: Record<string, CaptureSpan>;
    matchStart?: number;
    /** Entries ONE occurrence of this pattern contributes to the flattened
     *  capture list: the whole match plus its groups. Mudlet reads it off the
     *  capture list before the match-all loop appends to it, and the highlight
     *  uses it to tell a whole-match entry from a group one. */
    groupCount?: number;
    /** Per entry of the flattened capture list (whole match first), whether it
     *  is a whole-match entry the highlight and a filter's offerings skip. Set
     *  for a "match all" regex, whose occurrences can contribute differing
     *  counts — PCRE2 reports groups only up to the highest that took part —
     *  so no single {@link groupCount} describes them (TTrigger::
     *  processRegexMatch's wholeMatchSkipped). Overrides groupCount. */
    wholeMatchSkipped?: boolean[];
    /** The positions are in the columns the line has NOW rather than the ones
     *  it arrived with: a colour pattern reads the line as earlier triggers
     *  left it, and so does everything under a colour filter
     *  (TTrigger::mPositionsInCurrentColumns). Text positions are otherwise
     *  moved past earlier triggers' edits before use. */
    positionsInCurrentColumns?: boolean;
    /** What this match offers a filter trigger's children. Defaults to
     *  `'whole'` when a matcher doesn't say. */
    filterMode?: FilterMode;
    /** The exact list a filter trigger hands its children, overriding
     *  `filterMode` — for a match that offers more than one stretch of text
     *  without them being capture groups (every run of a colour pattern, every
     *  line of a completed multiline state). Offsets are into the line the
     *  matcher was given. */
    offerings?: { text: string; start: number }[];
    /** The match set no capture groups at all — a Lua-function or prompt
     *  pattern, whose `match_lua_code`/`match_prompt` call `execute()` without
     *  `setCaptureGroups`, so the script sees `matches` as `{}` and a
     *  multiline row is an empty table. `matchedText` is then `''`. */
    captureless?: boolean;
    /** The pattern let the line through without running anything: a line
     *  spacer on a trigger that is not multiline. Desktop's
     *  `match_line_spacer` returns true there without calling `execute()`, so
     *  the trigger counts as matched — it opens its chain and re-arms its fire
     *  length — but sends no command, paints nothing and runs no script. */
    silent?: boolean;
};

type Matcher =(line: string, isPrompt: boolean) => MatchResult | null;

/**
 * What `matchPerm`/`processAndTrigger` hand back to the engine. Adds the
 * trigger node and the AND-trigger-only `multimatches` array on top of the
 * raw `MatchResult`.
 */
export type TriggerMatch = {
    trigger: TriggerNode;
    captures: Capture[];
    matchedText: string;
    multimatches?: Capture[][];
    /** Named captures per multimatches row, aligned with it. */
    multiNamedGroups?: (Record<string, string> | undefined)[];
    namedGroups?: Record<string, string>;
    captureSpans?: CaptureSpan[];
    namedSpans?: Record<string, CaptureSpan>;
    matchStart?: number;
    groupCount?: number;
    /** See MatchResult.wholeMatchSkipped. */
    wholeMatchSkipped?: boolean[];
    /** See MatchResult.positionsInCurrentColumns. */
    positionsInCurrentColumns?: boolean;
    /** No capture groups were set for this fire: the script's `matches` is
     *  left empty rather than built from `matchedText`/`captures`. True for a
     *  Lua-function or prompt match and for a fire-length (stay-open) line,
     *  which desktop runs through a bare `execute()`. */
    captureless?: boolean;
};

/**
 * Fold every occurrence a "match all" pattern found into the one MatchResult the
 * trigger fires with. Mudlet keeps a single capture list across the whole
 * match-all loop, so `matches` reads {whole1, groups1…, whole2, groups2…} — a
 * flat run, not a nested one. The spans follow the same layout so
 * selectCaptureGroup(n) still points at the text matches[n] names.
 */
function mergeAllMatches(results: MatchResult[]): MatchResult | null {
    const first = results[0];
    if (!first) return null;
    if (results.length === 1) return first;
    const captures = [...first.captures];
    const captureSpans = [...(first.captureSpans ?? [])];
    // Which entries are whole matches with groups after them, per occurrence:
    // PCRE2 reports groups only up to the highest that took part, so one
    // occurrence can add more entries than another
    const wholeMatchSkipped: boolean[] = [];
    const noteMatch = (entries: number): void => {
        wholeMatchSkipped.push(entries > 1);
        for (let i = 1; i < entries; i++) wholeMatchSkipped.push(false);
    };
    noteMatch(1 + first.captures.length);
    for (const r of results.slice(1)) {
        noteMatch(1 + r.captures.length);
        captures.push(r.matchedText, ...r.captures);
        captureSpans.push(
            { start: r.matchStart ?? 0, length: r.matchedText.length },
            ...(r.captureSpans ?? r.captures.map(() => ({ start: 0, length: 0 }))),
        );
    }
    return {
        captures,
        matchedText: first.matchedText,
        matchStart: first.matchStart,
        captureSpans,
        groupCount: 1 + first.captures.length,
        wholeMatchSkipped,
        // A regex hands its filter children the groups of every occurrence; a
        // substring hands them only the first occurrence
        // (TTrigger::processSubstringMatch filters `captureList.front()`).
        filterMode: first.filterMode,
        // TTrigger::match_perl reads the name table once, after the FIRST
        // match: a later occurrence's named groups are reachable positionally
        // only, even when the first left the name unset (#361).
        namedGroups: first.namedGroups,
        namedSpans: first.namedSpans,
    };
}

/**
 * What a filter trigger hands down to its children, given the match it just
 * made. This is the `if (mFilterTrigger)` tail of `TTrigger::processRegexMatch`
 * (src/TTrigger.cpp:419-438) and its siblings, transcribed.
 *
 * Desktop works from ONE flat capture list — the whole match followed by its
 * groups, repeated per occurrence for a "match all" pattern — and:
 *
 *  - offers nothing at all when that list holds only the whole match
 *    (`if (captureList.size() > 1)`), which is every group-less regex. This is
 *    why a filter on `test\d+$` never reaches its children on desktop, while
 *    Mudlet Web used to hand them the whole match (mudlet-web#157);
 *  - otherwise walks the list, skipping the whole-match entries: those sit at
 *    the positions where `p % numberOfCaptureGroups == 1`, counting from 1,
 *    where `numberOfCaptureGroups` is what ONE occurrence contributes. With no
 *    groups that count is 1 and `p % 1` is never 1, so a group-less match-all
 *    offers every occurrence instead of none.
 *
 * `filter()` itself returns on an empty capture (:549), so groups that did not
 * participate — and ones that matched nothing — drop out.
 */
function filterOfferings(result: MatchResult): { text: string; start: number }[] {
    if (result.offerings) return result.offerings.filter(o => o.text);
    const mode = result.filterMode ?? 'whole';
    if (mode === 'none') return [];
    if (mode === 'whole') {
        return result.matchedText
            ? [{ text: result.matchedText, start: result.matchStart ?? 0 }]
            : [];
    }
    const list: { text: Capture; start: number }[] = [
        { text: result.matchedText, start: result.matchStart ?? 0 },
        ...result.captures.map((text, i) => ({ text, start: result.captureSpans?.[i]?.start ?? 0 })),
    ];
    if (list.length < 2) return [];
    const perOccurrence = result.groupCount ?? list.length;
    const skipped = result.wholeMatchSkipped;
    const out: { text: string; start: number }[] = [];
    for (let i = 0; i < list.length; i++) {
        if (skipped ? skipped[i] : perOccurrence > 0 && (i + 1) % perOccurrence === 1) continue;
        const { text, start } = list[i];
        if (!text) continue;
        out.push({ text, start });
    }
    return out;
}

/**
 * A colorizer trigger's stored colour (`mFgColor`/`mBgColor`) as desktop reads
 * it: QColor::fromString, so a colour name, `#rgb`, `#aarrggbb` and the 9- and
 * 12-digit forms paint as well as `#rrggbb` does. Null for a string QColor
 * calls invalid, which leaves that side of the text as it was.
 */
export function highlightColor(spec: string): RgbColor | null {
    const rgb = parseQColor(spec);
    return rgb ? { space: 'rgb', r: rgb[0], g: rgb[1], b: rgb[2] } : null;
}

/**
 * What a trigger's built-in highlight paints, given the `matches` list its
 * script is handed (whole match first) and the spans the engine reported.
 *
 * Mudlet walks the whole flattened capture list — {whole, groups…} per
 * occurrence — and paints each entry EXCEPT the whole-match ones, but only when
 * there is more than one entry to choose from: `position %
 * numberOfCaptureGroups != 1`, 1-based, in TTrigger::processRegexMatch. With one
 * entry per occurrence the modulus is 1 and nothing is skipped, which is what
 * makes a match-all substring paint all of its hits. A capture-less match
 * (empty `matches`) paints nothing. `span` is absent only for a matcher that
 * reports no position, which the caller falls back to finding by text.
 */
export function highlightTargets(
    matches: readonly Capture[],
    matchStart: number | undefined,
    captureSpans: readonly CaptureSpan[] | undefined,
    groupCount: number | undefined,
    wholeMatchSkipped?: readonly boolean[],
): { text: string; span?: CaptureSpan }[] {
    const out: { text: string; span?: CaptureSpan }[] = [];
    const perOccurrence = groupCount ?? matches.length;
    for (let i = 0; i < matches.length; i++) {
        if (wholeMatchSkipped) {
            if (wholeMatchSkipped[i]) continue;
        } else if (matches.length > 1 && perOccurrence > 0 && (i + 1) % perOccurrence === 1) continue;
        const text = matches[i];
        if (!text) continue;
        // Entry 0 is the whole match; the rest line up with captureSpans.
        const span = i === 0
            ? (matchStart !== undefined ? { start: matchStart, length: text.length } : undefined)
            : captureSpans?.[i - 1];
        out.push(span ? { text, span } : { text });
    }
    return out;
}

/** The `multimatches` row a multiline condition's match contributes: the
 *  capture list desktop's updateMultistates is handed — the whole match then
 *  its groups (every occurrence's, under "match all") — or an empty row for a
 *  condition that sets no captures (Lua function, prompt). */
function andRow(r: MatchResult): Capture[] {
    return r.captureless ? [] : [r.matchedText, ...r.captures];
}

function matchResultToTriggerMatch(trigger: TriggerNode, r: MatchResult): TriggerMatch {
    return {
        trigger,
        captures: r.captures,
        matchedText: r.matchedText,
        namedGroups: r.namedGroups,
        captureSpans: r.captureSpans,
        namedSpans: r.namedSpans,
        matchStart: r.matchStart,
        groupCount: r.groupCount ?? 1 + r.captures.length,
        wholeMatchSkipped: r.wholeMatchSkipped,
        positionsInCurrentColumns: r.positionsInCurrentColumns,
        captureless: r.captureless,
    };
}

type PcreInstance = InstanceType<typeof PCRE>;
type PcreMatchGroup = { start: number; end: number; match: string; name?: string; group?: number };
type PcreMatch = { length: number; [k: number]: PcreMatchGroup; [k: string]: PcreMatchGroup | number };

/** Kicked off at module load so PCRE is ready by the time anything matches. */
const pcreReadyPromise = PCRE.init();

type CompiledOrEntry = {
    kind: 'or';
    item: TriggerNode;
    tests: Array<Matcher>;
    depth: number;
};

type CompiledAndEntry = {
    kind: 'and';
    item: TriggerNode;
    conditions: Array<{ test: Matcher | null; spacer: number }>;
    depth: number;
    /** What each condition made of the line being processed — `undefined`
     *  until tested — so a pattern is run once per line however many states
     *  wait on it, as desktop's single pattern loop runs it. Allocated once,
     *  reused for every line. */
    lineResults?: (MatchResult | null | undefined)[];
    /** Set while {@link TriggerEngine.processAndTrigger} is using
     *  `lineResults`; a re-entrant pass (a Lua condition feeding a line) tests
     *  afresh instead of trampling it. */
    lineResultsBusy?: boolean;
};

type CompiledEntry = CompiledOrEntry | CompiledAndEntry;

/** A trigger enrolled for the current line because it was created while that
 *  line was being processed. Permanent triggers are named by their node id and
 *  temporary ones by their engine id — both can be created from a script. */
type SameLineEntry =
    | { kind: 'temp'; id: number }
    | { kind: 'perm'; id: string };

/** The lineage a trigger created mid-pass belongs to, and how many generations
 *  deep it sits in it. Absent on a trigger that was not created while a line was
 *  being processed. See TriggerEngine.addedWhileProcessing. */
interface SameLineChain {
    chainId: number;
    generation: number;
}

/** A session-scoped temporary trigger. `seq` is its registration order in the
 *  unified list (see TriggerEngine's ordering notes).
 *
 *  Temporary triggers live in the same tree as the permanent ones, as on
 *  desktop (one mTriggerRootNodeList / mTriggerMap / mLookupTable for both):
 *  each is keyed by the numeric id the script was handed and carries a tree
 *  `node` under the key `temp:<id>` (see TEMP_PARENT_PREFIX in schema.ts), so a
 *  permanent trigger created under it walks its chain exactly as it would
 *  under a permanent parent. Its state — switched on or off, killed, a body
 *  that did not compile — is the engine's, not a store node's: some scripts
 *  make a temp trigger per line, and that has to stay cheap. */
type TempEntryBase = {
    /** The id the script was handed. */
    id: number;
    /** `temp:<id>` — its key in the tree (allById, pass state, hasChildren). */
    key: string;
    /** The tree node standing for this trigger: a synthetic one carrying just
     *  what the chain walk reads of a parent (name, patterns), or a complex
     *  trigger's full node. Always a root — no temp* API takes a parent. */
    node: TriggerNode;
    fn: TempFn;
    seq: number;
    sameLine?: SameLineChain;
    /** Mudlet names a temp trigger after its id (startTemp*Trigger:
     *  setName(QString::number(id))); tempComplexRegexTrigger takes a name. */
    name: string;
    /** Lines this trigger has been asked to go on firing for even without a
     *  match — Mudlet mKeepFiring, set by setTriggerStayOpen. Spent one line
     *  at a time, and only on lines the pattern did NOT match. */
    keepFiring?: number;
    /** How many times setTriggerStayOpen has set {@link keepFiring} —
     *  desktop's `mStayOpenSetsByScript`, see fireTempEntryInner. */
    stayOpenSets?: number;
    /** Run when the ENGINE stops this trigger of its own accord (a runaway
     *  lineage), so its owner can tear down what it holds. */
    onStopped?: () => void;
    /** Run once when the trigger is killed, expires or is removed, so its owner
     *  can release the callback. */
    onFree?: () => void;
    freed?: boolean;
    /** Run after a complex trigger has fired for a line, once however many of
     *  its patterns did: `matched` is false on a line it fired on only because
     *  it was held open. An expiry count is spent per matched line. */
    onLineDone?: (matched: boolean) => void;
    /** See {@link TempOptions.accept}. */
    accept?: () => boolean;
    /** enableTrigger/disableTrigger — Tree::mActive. */
    enabled: boolean;
    /** Killed (or expired), waiting for the deferred cleanup — desktop's
     *  mCleanupSet. It no longer fires, and it and everything under it read as
     *  gone to exists/isActive/findItems, but it is still in the tree (and
     *  counted by getProfileStats) until {@link TriggerEngine.reapKilled}. */
    dead: boolean;
    /** Its script did not compile: made, numbered and findable, but it never
     *  fires and isActive() says 0 (TTrigger::setScript). */
    uncompiled: boolean;
    /** Its pattern did not compile (mOK_init false): it never fires, and so
     *  never lets a line through to its children either. */
    invalid?: boolean;
};

/** What a caller can tell the engine about a temp trigger beyond its pattern. */
export interface TempOptions {
    /** The id to file it under, drawn by the caller from the profile's shared
     *  sequence. The engine draws its own when absent. */
    id?: number;
    /** As exists()/killTrigger() and the runaway report know it. Mudlet uses
     *  the trigger's id when the call carried no name of its own. */
    name?: string;
    onStopped?: () => void;
    /** See TempEntryBase.onFree. */
    onFree?: () => void;
    /** See TempEntryBase.uncompiled. */
    uncompiled?: boolean;
    /** See TempEntryBase.onLineDone. */
    onLineDone?: (matched: boolean) => void;
    /** A further condition the line has to meet once the pattern matched —
     *  a colour trigger's colour, which the engine cannot see. A line that
     *  fails it is a line the trigger did NOT match, so a stay-open window
     *  (keepFiring) still fires on it. */
    accept?: () => boolean;
}

type TempEntry =
    | ({ kind: 'regex'; re: PcreInstance } & TempEntryBase)
    | ({ kind: 'substring'; pattern: string } & TempEntryBase)
    | ({ kind: 'startOfLine'; pattern: string } & TempEntryBase)
    | ({ kind: 'exactMatch'; pattern: string } & TempEntryBase)
    | ({ kind: 'prompt' } & TempEntryBase)
    | ({ kind: 'line'; countdown: number; remaining: number; skipFirst: boolean } & TempEntryBase)
    /** Never fires: an empty pattern (compacted away, as
     *  TTrigger::setRegexCodeList does — the trigger is then a structural node
     *  whose children see every line) or one that would not compile
     *  (`invalid`, which keeps its children out as well). */
    | ({ kind: 'none' } & TempEntryBase)
    /** tempComplexRegexTrigger: everything a permanent trigger can have, so it
     *  is compiled and walked exactly like one (see loadPerm) — its `node` is
     *  a full TriggerNode, whose code runs through the ordinary exec path. */
    | ({ kind: 'complex' } & TempEntryBase);

/** A minimal tree node for a simple temp trigger: a root with a name and
 *  patterns, which is all the chain walk reads of a parent. */
function tempTreeNode(key: string, name: string, patterns: TriggerPattern[]): TriggerNode {
    return {
        id: key, name, enabled: true, isGroup: false, parentId: null, patterns,
        code: '', language: 'lua', fireLength: 0, multipleMatches: false,
        multiline: false, delta: 0, isFilter: false,
    };
}

/**
 * One node in the unified processing list — either a permanent compiled entry
 * or a temporary trigger (referenced by its `temp` map id). `path` is the chain
 * of registration seqs from the root ancestor down to the node; sorting by it
 * lexicographically yields Mudlet's pre-order forest walk (a root immediately
 * followed by its descendants) with roots — including appended temps — ordered
 * by creation. Leading with ancestor seqs keeps a parent before its children
 * regardless of the child's own seq, so re-parenting can't break a chain.
 */
type UnifiedEntry =
    | { kind: 'perm'; perm: CompiledEntry; path: number[] }
    | { kind: 'temp'; id: number; path: number[] };

/** Lexicographic compare of two seq paths; the shorter (ancestor) sorts first. */
function comparePath(a: number[], b: number[]): number {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
        if (a[i] !== b[i]) return a[i] - b[i];
    }
    return a.length - b.length;
}

/**
 * Cached compile result for a single trigger node, keyed by item.id in
 * TriggerEngine.cache. The `signature` captures the fields that determine the
 * compiled shape (patterns + flags that switch AND/OR/match-all). On loadPerm,
 * entries whose signature matches are reused — their PCRE instances stay
 * alive, and only `item` ref + `depth` are updated in place. This is what
 * makes enable/disable churn cheap: flipping the enabled bit doesn't touch
 * the signature, so no PCRE recompiles. `compiled === null` records that
 * the item has no compilable tests (so we don't retry on every load).
 */
type CachedEntry = {
    signature: string;
    compiled: CompiledEntry | null;
    pcreInstances: PcreInstance[];
    /** A pattern failed to compile — Mudlet's `mOK_init = false`, which
     *  leaves the whole trigger inactive, its good patterns included. */
    invalid: boolean;
};

// JSON.stringify on every node every loadPerm is the dominant self-time cost
// inside loadPerm — the persisted blob has hundreds of pattern arrays and the
// stringify shows up in CPU profiles. Cache by node reference: zustand
// produces a new object only when fields actually change, so a TriggerNode
// whose patterns/flags didn't change is reference-equal to its prior loadPerm
// entry and the cached signature is reused. A toggle of `enabled` still
// produces a new node ref, but the recomputed signature is identical to the
// prior one, so the cache hit in TriggerEngine.cache survives the toggle.
const signatureCache = new WeakMap<TriggerNode, string>();
function signatureOf(item: TriggerNode): string {
    const hit = signatureCache.get(item);
    if (hit !== undefined) return hit;
    const sig = JSON.stringify({
        p: item.patterns,
        ml: !!item.multiline,
        mm: !!item.multipleMatches,
        g: !!item.isGroup,
    });
    signatureCache.set(item, sig);
    return sig;
}

/**
 * What one walk over a line has established, for the triggers further down the
 * same walk. Desktop walks the tree recursively: a parent's `match()` checks its
 * own `isActive()`, tests its patterns, and only then calls `match()` on each
 * child. Mudlet Web walks a flat pre-order list instead, so the two facts a
 * child needs from its ancestors are recorded here as the walk passes them.
 */
type PassState = {
    line: number;
    /** Ancestors' `isActive()` as it read when the walk reached them. A
     *  pattern-less folder is not in the walk, so it is recorded when its first
     *  descendant is reached — the moment desktop's folder `match()` runs. A
     *  script that disables a folder or chain head afterwards does not take the
     *  line from its remaining children. */
    active: Map<string, boolean>;
    /** Chain heads that let this line through to their children: they matched
     *  it, or spent a line of their fire length on it (desktop's
     *  `mKeepFiring`, decremented only when the trigger is actually checked). */
    open: Set<string>;
    /** Compiled triggers whose patterns matched this line, as opposed to ones
     *  that fired on it only because they were held open. */
    matched: Set<string>;
};

type AndState = {
    nextIdx: number;
    /** How many times the trigger has been checked since this state opened.
     *  Desktop's `TMatchState::newLine` runs from inside `TTrigger::match`, so
     *  a line on which the trigger is not checked at all — it is disabled, or
     *  its chain is closed — does not age the state, and a filter parent that
     *  hands it several captures ages it once per capture. */
    age: number;
    /** Checks still to go before a line spacer this state reached is
     *  satisfied — counted, like `age`, on checks rather than line numbers. */
    spacerWait: number;
    /** One `multimatches` row per condition met: Mudlet's capture list for
     *  that line — the whole match (PCRE group 0) then its groups, repeated per
     *  occurrence for a "match all" pattern — or an empty row for a condition
     *  that captures nothing (line spacer, Lua function, prompt). */
    rows: Capture[][];
    namedGroups: Array<Record<string, string>>;
};

/** Mutable ref so the Lua eval function can be swapped in after compilation. */
const luaEvalRef: { fn: ((code: string, line: string) => boolean) | null } = { fn: null };

/** Mutable ref for the buffer-aware colour check. Wired by ScriptingEngine to
 *  `ScriptingAPI.currentLineMatchesColor`, which inspects the live
 *  AnsiAwareBuffer on the main console (the trigger engine itself only sees
 *  the plain-text line, so the check has to come from outside). Used by the
 *  `colorTrigger` pattern branch — see `buildMatcher`. */
const colorMatchRef: {
    fn: ((fg: number, bg: number, window: { start: number; length: number } | null) => { text: string; start: number }[]) | null;
} = { fn: null };

/** The stretch of the ORIGINAL line a colour trigger may look at: the whole line
 *  normally, and only the parent's capture for a child of a filter — a colour
 *  outside that capture is not the child's to see. Set around each item's tests
 *  in matchPermEntryOnce, which is the only place that knows the window. */
const colorWindowRef: {
    window: { start: number; length: number } | null;
    /** The column the item's positions are counted from — the window's start
     *  in the columns its filter's offering is in, which is not the window's
     *  start once that has been moved past earlier triggers' edits. */
    base: number;
} = { window: null, base: 0 };

/** Moves a stretch of the line being processed, given in the columns it
 *  arrived with, past what earlier triggers in the pass edited — see
 *  ScriptingAPI.passSpanNow. Identity until ScriptingEngine wires it. */
const spanNowRef: { fn: ((span: CaptureSpan) => CaptureSpan) | null } = { fn: null };

/** Where the same-line runaway report is printed. See setRunawayReporter. */
const runawayReportRef: { fn: ((text: string) => void) | null } = { fn: null };

/** Switches off a permanent trigger the engine stopped as part of a runaway
 *  lineage. Wired by ScriptingEngine to the store; unset the stop only reaches
 *  temporaries. */
const permDisableRef: { fn: ((nodeId: string) => void) | null } = { fn: null };

/** Where a pattern that fails to compile is reported. See
 *  setCompileErrorReporter. */
const compileErrorRef: {
    fn: ((message: string, source?: { id: string; name: string }) => void) | null;
} = { fn: null };

/** How many generations one lineage of triggers created while a line is being
 *  processed may reach before it is stopped. Mudlet's
 *  `TriggerUnit::scmMaxSameLineGenerations`. */
const MAX_SAME_LINE_GENERATIONS = 1000;

/** How many triggers created while processing one line are offered that line at
 *  all, across every lineage. Mudlet's `scmMaxSameLineCreationsPerLine`. */
const MAX_SAME_LINE_CREATIONS_PER_LINE = 20000;

/** Minimum gap between two runaway reports. */
const RUNAWAY_REPORT_INTERVAL_MS = 10000;

/** The engine hands the matchers the line with the newline that ended it still
 *  attached (Host::runTriggers appends one), so a pattern may anchor on it —
 *  `foo\n$` is a legitimate way to say "and nothing followed". The `line`
 *  variable a script reads is the text alone, and so is anything a matcher with
 *  no match text of its own reports as `matches[1]`. */
function withEol(line: string): string {
    return line.endsWith('\n') ? line : line + '\n';
}

function stripEol(line: string): string {
    return line.endsWith('\n') ? line.slice(0, -1) : line;
}

function pcreToMatchResult(m: PcreMatch): MatchResult {
    const captures: Capture[] = [];
    const captureSpans: CaptureSpan[] = [];
    const namedGroups: Record<string, string> = {};
    const namedSpans: Record<string, CaptureSpan> = {};
    // pcre2-wasm-universal reports `m.length` as ovector pair count, which includes
    // the full match at index 0 — so capture groups are at 1..length-1, not 1..length.
    // TTrigger::processRegexMatch copies the first `rc` pairs, and pcre2_match
    // returns one more than the highest group that took part: a group that did
    // not participate (PCRE2_UNSET, start === -1) BEFORE a participating one
    // still holds its place as an empty string, while trailing ones add no
    // entry at all. So `^mid (y)?(x) end$` on "mid x end" gives
    // {"mid x end", "", "x"}. The span of an empty slot is a zero-length
    // placeholder that keeps span indices aligned.
    let last = m.length - 1;
    while (last > 0 && ((m[last] as PcreMatchGroup | undefined)?.start ?? -1) < 0) last--;
    for (let i = 1; i <= last; i++) {
        const cap = m[i] as PcreMatchGroup | undefined;
        const matched = cap && cap.start >= 0;
        captures.push(matched ? cap!.match : '');
        captureSpans.push({
            start: matched ? cap!.start : 0,
            length: matched ? cap!.end - cap!.start : 0,
        });
        if (matched && cap!.name) {
            namedGroups[cap!.name] = cap!.match;
            namedSpans[cap!.name] = { start: cap!.start, length: cap!.end - cap!.start };
        }
    }
    return {
        captures,
        matchedText: m[0].match,
        matchStart: m[0].start,
        captureSpans,
        filterMode: 'captures',
        namedGroups: Object.keys(namedGroups).length > 0 ? namedGroups : undefined,
        namedSpans: Object.keys(namedSpans).length > 0 ? namedSpans : undefined,
    };
}

// Mudlet compiles every trigger regex with PCRE2_UTF | PCRE2_UCP (TTrigger.cpp),
// so `\w`/`\d`/`\S` classify by Unicode property rather than by ASCII and a
// non-Latin line matches the same patterns a Latin one does. The wasm build here
// takes options as start-of-pattern verbs rather than a flags word; PCRE2 accepts
// a run of them, so a pattern carrying its own `(*...)` still compiles. Note the
// library runs in 16-bit mode, which makes UTF mean UTF-16: offsets stay in the
// code units JS strings are indexed by, so nothing downstream has to convert.
// The match limit is the wasm build's own, lower than desktop's: see
// ENGINE_MATCH_LIMIT.
const UNICODE_VERBS = '(*UTF)(*UCP)' + ENGINE_MATCH_LIMIT_VERB;

/**
 * Compile a PCRE pattern. Returns null if compilation fails, with the failure
 * sticky-cached so we don't retry on every match, and the PCRE2 reason handed
 * to `onError` so the pattern is not dropped in silence — desktop Mudlet builds
 * the same report from `pcre2_get_error_message` in TTrigger::setRegexCodeList
 * (src/TTrigger.cpp:144-153).
 *
 * The `(*UTF)(*UCP)` verbs are prepended before compiling, so a reported offset
 * would be shifted by their length; the wrapper only surfaces the reason text,
 * which needs no adjustment.
 */
function compilePcre(pattern: string, onError?: (reason: string) => void): PcreInstance | null {
    // TTrigger::setRegexCodeList drops every newline from a pattern first
    try { return new PCRE(UNICODE_VERBS + pattern.replace(/\n/g, '')); }
    catch (err) {
        onError?.(err instanceof Error ? err.message : String(err));
        return null;
    }
}

/**
 * Why `pattern` will not compile, in the words of desktop's
 * perlRegexCompileError (TLuaInterpreterMudletObjects.cpp) — `regex pattern
 * "<p>" failed to compile at offset <n>: <reason>` — or null when it compiles.
 * The creators (tempRegexTrigger, tempAlias, ...) refuse such a pattern rather
 * than make an item that can never match. `forTrigger` drops the newlines
 * first, as TTrigger::setRegexCodeList does before compiling (an alias keeps
 * them). The offset is reported in UTF-8 bytes, as desktop's 8-bit PCRE2 does;
 * the build here counts UTF-16 units past the prepended verbs. Null too while
 * PCRE is still loading: nothing can be judged yet, and the engine reports a
 * bad pattern once it compiles it.
 */
export function perlRegexCompileError(pattern: string, forTrigger: boolean): string | null {
    if (!PCRE.ready) return null;
    const text = forTrigger ? pattern.replace(/\n/g, '') : pattern;
    try {
        new PCRE(UNICODE_VERBS + text).destroy();
        return null;
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const raw = (err as { offset?: number }).offset ?? 0;
        const units = Math.min(Math.max(0, raw - UNICODE_VERBS.length), text.length);
        const offset = new TextEncoder().encode(text.slice(0, units)).length;
        return `regex pattern "${text}" failed to compile at offset ${offset}: ${reason}`;
    }
}

/**
 * `matchAll` is the trigger's "match all occurrences" (Mudlet
 * `mPerlSlashGOption`). Desktop applies it per PATTERN, inside the pattern's own
 * `process*Match`, so in an OR trigger with several patterns each one that
 * matches collects its own occurrences and fires with them,
 * and in a multiline trigger every occurrence lands in that condition's
 * `multimatches` row. Only the regex and substring paths loop; every other kind
 * matches once whatever the flag says.
 */
function buildMatcher(
    p: TriggerPattern,
    register: (re: PcreInstance) => void,
    onError?: (pattern: TriggerPattern, reason: string) => void,
    matchAll = false,
): Matcher | null {
    switch (p.type) {
        case 'regex': {
            if (!p.text) return null;
            const re = compilePcre(p.text, reason => onError?.(p, reason));
            if (!re) return null;
            register(re);
            // TTrigger::match_perl treats any error from pcre2_match — the
            // match limit a badly backtracking pattern runs into, above all — as
            // "no match", and under "match all" as the end of the loop. Thrown,
            // it skipped every trigger after this one for the line (#361).
            if (matchAll) {
                return (line) => {
                    const subject = pcreSubject(line);
                    // The single match first: most lines do not match at all,
                    // and this keeps them to one PCRE call and no allocation.
                    const first = re.tryMatchFrom(subject, 0) as PcreMatch | null;
                    if (!first) return null;
                    const all = re.matchAll(subject, true) as PcreMatch[];
                    if (all.length <= 1) return pcreToMatchResult(first);
                    return mergeAllMatches(all.map(pcreToMatchResult));
                };
            }
            return (line) => {
                const m = re.tryMatchFrom(pcreSubject(line), 0) as PcreMatch | null;
                if (!m) return null;
                return pcreToMatchResult(m);
            };
        }
        case 'substring': {
            if (!p.text) return null;
            const needle = p.text;
            // Positioned, so the highlight and selectCaptureGroup land on the
            // occurrence that matched — under a filter, the one inside the
            // parent's capture, not the first one in the whole line.
            if (!matchAll) {
                return (line) => {
                    const at = line.indexOf(needle);
                    return at === -1 ? null : { captures: [], matchedText: needle, matchStart: at };
                };
            }
            // TTrigger::processSubstringMatch runs an indexOf loop under
            // mPerlSlashGOption exactly as the regex path runs a global match,
            // so `matches` holds one entry per occurrence. Overlaps count — the
            // loop advances by one character, not by the needle's length.
            return (line) => {
                const at = line.indexOf(needle);
                if (at === -1) return null;
                let next = line.indexOf(needle, at + 1);
                if (next === -1) return { captures: [], matchedText: needle, matchStart: at };
                const captures: Capture[] = [];
                const captureSpans: CaptureSpan[] = [];
                for (; next !== -1; next = line.indexOf(needle, next + 1)) {
                    captures.push(needle);
                    captureSpans.push({ start: next, length: needle.length });
                }
                return { captures, matchedText: needle, matchStart: at, captureSpans, groupCount: 1 };
            };
        }
        case 'startOfLine':
            if (!p.text) return null;
            return (line) => line.startsWith(p.text) ? { captures: [], matchedText: p.text, matchStart: 0 } : null;
        case 'exactMatch':
            if (!p.text) return null;
            // The haystack carries the trailing newline the engine appends; an
            // exact match is against the line without it (TTrigger::match_exact_match
            // chops one for the same reason).
            return (line) => stripEol(line) === p.text ? { captures: [], matchedText: p.text, matchStart: 0 } : null;
        case 'prompt':
            // match_prompt sets no capture groups and never calls filter(), so
            // the script sees an empty `matches` and a filter that fired on its
            // prompt pattern hands its children nothing.
            return (_line, isPrompt) =>
                isPrompt ? { captures: [], matchedText: '', filterMode: 'none', captureless: true } : null;
        case 'luaFunction': {
            const code = p.text;
            // Nor does match_lua_code — same reason. Nothing to highlight
            // either: the built-in highlight paints captures, and there are none.
            return (line) => {
                if (!luaEvalRef.fn) return null;
                return luaEvalRef.fn(code, stripEol(line))
                    ? { captures: [], matchedText: '', filterMode: 'none', captureless: true }
                    : null;
            };
        }
        case 'colorTrigger': {
            // `pattern.text` carries "fg,bg" as ANSI palette indices (-1 = any).
            // The actual buffer scan runs via `colorMatchRef.fn`, which
            // ScriptingEngine wires to `ScriptingAPI.currentLineMatchesColor`.
            const [fg, bg] = parseColorPattern(p.text);
            // Both channels "any" is not a pattern that matches everything — it
            // is no pattern at all. Desktop's `createColorPattern` returns
            // nullptr for that pair and `setupColorTrigger` fails, so nothing is
            // registered and the trigger cannot fire on it (TTrigger.cpp:1165).
            // Reaching it means the text was unparsable, which is the shape a
            // legacy pattern the remap above could not rescue arrives in — and
            // treating that as "match anything" fired the trigger's script on
            // every line of output (issue #102).
            // Nor is one that names a colour no palette has — compileItem
            // marks either kind invalid, so the trigger is switched off.
            if (!isUsableColorPattern(fg, bg)) return () => null;
            return (line) => {
                if (!line) return null;
                if (!colorMatchRef.fn) return null;
                // The MATCH is the coloured run, not the line it sits on:
                // TTrigger::match_color_pattern pushes that run as the
                // capture, which is what a script reads as matches[1] and
                // what the built-in highlight recolours. It collects EVERY
                // run on the line, and a filter hands each of them to its
                // children in turn.
                const window = colorWindowRef.window;
                const runs = colorMatchRef.fn(fg, bg, window);
                if (runs.length === 0) return null;
                // Offsets relative to where the engine counts this item's
                // positions from, so re-basing them lands on the column each
                // run is at now
                const base = window ? colorWindowRef.base : 0;
                // Every run goes into the one capture list, so the script's
                // `matches` is {run1, run2, …} and the highlight paints each of
                // them — one entry per occurrence, as a match-all substring
                // lays its hits out (groupCount 1).
                return {
                    captures: runs.slice(1).map(r => r.text),
                    matchedText: runs[0].text,
                    matchStart: runs[0].start - base,
                    captureSpans: runs.slice(1).map(r => ({ start: r.start - base, length: r.text.length })),
                    groupCount: 1,
                    offerings: runs.map(r => ({ text: r.text, start: r.start - base })),
                    // The runs are read off the line as earlier triggers left it
                    positionsInCurrentColumns: true,
                };
            };
        }
        case 'lineSpacer':
            // Outside a multiline trigger (the AND compile handles its own
            // spacers before getting here) `match_line_spacer` just returns
            // true: the trigger is an always-open gate for its children, and
            // its own command and script are never run. It calls no filter(),
            // so a filter's children get nothing from it.
            return () => ({ captures: [], matchedText: '', filterMode: 'none', captureless: true, silent: true });
    }
}

/** A colour channel a colour pattern can ask for: an ANSI palette index,
 *  the console default, or "any". */
function isPaletteChannel(channel: number): boolean {
    return channel === COLOR_IGNORED || channel === COLOR_DEFAULT || (channel >= 0 && channel <= 255);
}

/** Whether a colour pattern can match anything: it asks for at least one
 *  colour, and every colour it asks for is one the palette has. */
function isUsableColorPattern(fg: number, bg: number): boolean {
    if (fg === COLOR_IGNORED && bg === COLOR_IGNORED) return false;
    return isPaletteChannel(fg) && isPaletteChannel(bg);
}

/**
 * Why a perl pattern will not compile, as PCRE2 words it — or null when it
 * does, or while PCRE is still loading and nothing can be said. Compiled as
 * the engines compile triggers and aliases, `(*UTF)(*UCP)` included.
 */
export function perlPatternError(pattern: string): string | null {
    if (!PCRE.ready) return null;
    let reason: string | null = null;
    compilePcre(pattern, r => { reason = r; })?.destroy();
    return reason;
}

/** What is wrong with a colour pattern, in TTrigger::setRegexCodeList's two
 *  cases: it asks for no colour at all, or for one no palette has. */
export function colorPatternProblem(text: string): 'noColors' | 'noMatch' | null {
    const [fg, bg] = parseColorPattern(text);
    if (fg === COLOR_IGNORED && bg === COLOR_IGNORED) return 'noColors';
    return isUsableColorPattern(fg, bg) ? null : 'noMatch';
}

export class TriggerEngine {
    /** Every temporary trigger, by the id the script was handed — the
     *  temporary half of desktop's one mTriggerMap. Insertion order is
     *  creation order (Map), which is id order too. */
    private readonly temp = new Map<number, TempEntry>();
    /** The same entries by their tree key (`temp:<id>`). */
    private readonly tempByKey = new Map<string, TempEntry>();
    /** Temp trigger ids, shared with every other engine in the profile — see
     *  ItemIdSequence. A bare engine (unit tests) draws from its own. */
    private idSeq = new ItemIdSequence();
    setIdSequence(seq: ItemIdSequence): void { this.idSeq = seq; }
    /** The store's trigger list and blocked set as the last loadPerm was given
     *  them, so a complex temp trigger can be compiled into the same tree
     *  without the store being involved. */
    private storeItems: TriggerNode[] = [];
    private storeBlocked: ReadonlySet<string> = new Set();
    /** Whether loadPerm has run (PCRE is ready by then): a complex temp trigger
     *  made before it is compiled by that first load instead. */
    private permLoaded = false;
    /** Tree keys of freed temp triggers that had permanent children: the owner
     *  of the store removes those subtrees (see takeOrphanedParents). */
    private orphanedParents = new Set<string>();
    /** Called when a temp trigger with permanent children has been freed. */
    private onOrphans: (() => void) | null = null;
    // True while processTemp is iterating. A `line` temp trigger created during
    // a handler (mid-pass) sets skipFirst so it doesn't tick on the line it was
    // created on — `from` then counts from the next line regardless of whether
    // the trigger was created from a handler, timer, or alias.
    private inProcessTemp = false;
    private permCompiled: CompiledEntry[] = [];
    private allById = new Map<string, TriggerNode>();

    // ── Unified ordering (Mudlet `mTriggerRootNodeList`) ──────────────────────
    // Mudlet keeps permanent and temporary triggers in ONE ordered list and
    // fires them front-to-back; runtime-created temps land after the package's
    // permanent triggers (which were registered earlier). Mudlet Web mirrors that
    // with a single monotonic registration counter shared by both:
    //   - permReg assigns a stable seq to each permanent node the first time it
    //     is seen, persisted across loadPerm rebuilds (so edits/toggles don't
    //     reshuffle order, and a perm added at runtime sorts AFTER existing
    //     temps — exactly like Mudlet's appended root list).
    //   - addTemp/addTempLine draw the next seq, so a temp sorts after every
    //     perm that existed when it was created.
    // `unified` is the merged, path-sorted processing list (see rebuildOrder);
    // `process()` walks it in one interleaved pass.
    private regCounter = 1;
    private permReg = new Map<string, number>();
    private unified: UnifiedEntry[] = [];
    private orderDirty = true;

    // ── triggers created while a line is being processed ─────────────────────
    // Mudlet walks its root list live, so a trigger a script arms mid-pass is
    // reached in the same iteration and gets a shot at the line being processed
    // — behaviour capture scripts lean on ("match the room title, then arm a
    // trigger for the line it is on"). Mudlet Web iterates a snapshot, so those have
    // to be collected and offered the line afterwards, which is what
    // `addedWhileProcessing` is for.
    //
    // That opens the door a trigger can walk through forever: one that arms a
    // copy of itself extends the list in front of the loop and the line never
    // finishes. Each mid-pass creation therefore joins a *lineage* — the same
    // one as the trigger whose script created it, one generation on — and a
    // lineage that reaches MAX_SAME_LINE_GENERATIONS is stopped whole. A script
    // arming a batch of unrelated triggers makes a generation of one-deep
    // lineages however big the batch, so it is never mistaken for a runaway.
    private processingDepth = 0;
    private addedWhileProcessing: (SameLineEntry | null)[] = [];
    /** Lineage of each permanent ROOT trigger enrolled for the current line. */
    private permSameLine = new Map<string, SameLineChain>();
    /** Lineage id → name of the trigger whose script started it, for the report. */
    private sameLineChainStarters = new Map<number, string>();
    private lastSameLineChainId = 0;
    private currentSameLineChainId = 0;
    private currentSameLineGeneration = 0;
    /** The name of the trigger whose script is running, for the abort report. */
    private currentExecutingTriggerName: string | null = null;
    /** When the runaway report was last posted, so a runaway whose creator
     *  outlives its line cannot bury the game text. */
    private lastRunawayReportAt = 0;

    // Per-item compile cache. Surviving items between loadPerm calls keep their
    // compiled state (and PCRE instances) here; only items whose signature
    // changed are recompiled, and only items removed entirely have their PCREs
    // freed. Items currently disabled stay cached so re-enabling is free.
    private cache = new Map<string, CachedEntry>();

    // Lines are numbered so per-line state (a filter's offering) can tell the
    // line it was made for from a later one.
    private lineCounter = 0;
    /** What the line being walked has established so far — see PassState. A
     *  nested pass (a trigger calling feedTriggers) has its own, and the outer
     *  one's is put back when it returns. */
    private pass: PassState | null = null;

    // IDs of triggers that have at least one child. Recomputed in loadPerm so
    // matchPerm and the chain-access helpers can answer "is this a chain head?"
    // without scanning the full tree per call.
    private hasChildren = new Set<string>();

    /**
     * IDs whose OWN switch is on (and that can be active at all). An
     * ancestor's state is not folded in: desktop checks each trigger's
     * `isActive()` once, when its parent's `match()` reaches it, so a parent
     * disabled by one of its children's scripts still hands the line to the
     * rest of them (see PassState.active).
     *
     * Enabled-ness is checked on each node as the walk reaches it, rather than
     * by leaving disabled triggers out of the processing list, so a trigger
     * switched on by another trigger's script gets a look at the same line
     * (mudlet-web#156). Filtering the list instead meant the enable was only
     * visible from the NEXT line, because the pass walks a snapshot.
     */
    private selfEnabledIds = new Set<string>();
    /** What the last {@link loadPerm} was told cannot be active (code that will
     *  not compile), so {@link updateEnabled} keeps them out too. */
    private blocked: ReadonlySet<string> = new Set();
    /** Triggers with a pattern that failed to compile, as of the last loadPerm. */
    private invalidPatterns = new Set<string>();

    // AND state: per-trigger progress for multiline AND triggers
    private andStates = new Map<string, AndState[]>();
    /** Triggers still firing on their own after completing (or after
     *  setTriggerStayOpen), and how many more lines they do it for. See
     *  applyFireLength. */
    private keepFiring = new Map<string, { remaining: number }>();
    /**
     * The stay-open state a single-line match left its trigger in, to be put
     * back once that match's script has run. Desktop runs a single-line
     * trigger's script from inside the pattern test and only then assigns
     * `mKeepFiring = mStayOpen` (src/TTrigger.cpp:995-999), so a trigger that
     * calls setTriggerStayOpen on ITSELF has the call overwritten and does not
     * keep firing; opening another trigger's window is unaffected. Mudlet Web
     * does the bookkeeping before the script runs, so {@link execPerm} restores
     * it afterwards (mudlet-web#238).
     */
    private readonly stayOpenAfterScript = new WeakMap<TriggerMatch, {
        keep: { remaining: number } | undefined;
        /** {@link stayOpenSets} as the match began. One record is shared by
         *  every pattern a match-all trigger fires for on the line, so a
         *  setTriggerStayOpen() any of them made stands. */
        setsBefore: number;
    }>();
    /** What a match-all OR trigger does next on the line, once the script of
     *  the match this is filed under has run: fire for its next pattern that
     *  matches too, or null when none is left. See {@link execMatches}. */
    private readonly nextPatternMatch = new WeakMap<TriggerMatch, () => TriggerMatch | null>();
    /** How many times {@link setStayOpen} has been called on each trigger —
     *  desktop's `mStayOpenSetsByScript`. A script that sets its own trigger's
     *  window while it runs has the last word over the fire length its match
     *  would otherwise put back. */
    private readonly stayOpenSets = new Map<string, number>();

    // Filter state: chainHeadId → last matched/captured text
    private filterActiveText = new Map<string, string>();
    /** Every offering a filter makes to its children this line — see openChain.
     *  Empty means "matched, but there is nothing to hand down", which on
     *  desktop keeps the children out of the line entirely. */
    private filterCaptures = new Map<string, { text: string; offset: number; currentColumns: boolean }[]>();
    /** The line each filter's offering in {@link filterCaptures} was made for.
     *  A filter only stands between its children and the line on the line it
     *  MATCHED: when the chain is merely being held open by the fire length,
     *  desktop reaches the children from the `mKeepFiring` branch of
     *  `TTrigger::match` (src/TTrigger.cpp:1083-1093), which passes the
     *  unfiltered haystack straight down. Without this the children kept
     *  matching against a capture from an earlier line (mudlet-web#160). */
    private filterOfferLine = new Map<string, number>();
    // Parallel to filterActiveText: the offset of that text within the ORIGINAL
    // line. A descendant matching against the filtered text produces spans
    // relative to it, so selectCaptureGroup/selectString need this offset added
    // back to land on the real line (Mudlet #7886).
    private filterActiveOffset = new Map<string, number>();
    /** Filters whose offerings this line are in the line's current columns
     *  rather than the ones it arrived with: a colour filter's, and any filter
     *  under one (TTrigger::filter's positionsInCurrentColumns). */
    private filterCurrentColumns = new Map<string, boolean>();

    /** Resolves once PCRE wasm is initialized and patterns can be compiled. */
    static ready(): Promise<void> {
        return pcreReadyPromise.then(() => undefined);
    }

    /** Temp triggers in the tree — killed ones too, until the deferred cleanup
     *  frees them: desktop's getProfileStats walks the live root list
     *  unfiltered (Host::assembleReport), so a killed trigger still counts
     *  until doCleanup() deletes it. */
    get tempCount(): number {
        return this.temp.size;
    }

    /** Patterns the temp triggers carry, for getProfileStats' pattern tally: one
     *  per simple temp trigger, a complex one's own list. */
    get tempPatternCount(): number {
        let n = 0;
        for (const t of this.temp.values()) n += t.kind === 'complex' ? t.node.patterns.length : 1;
        return n;
    }

    /**
     * Register a temp trigger. `kind` selects the match strategy:
     *   - `'regex'`     — PCRE, same syntax as permanent triggers (Mudlet
     *                     `tempRegexTrigger`). The callback receives
     *                     `[fullMatch, capture1, capture2, ...]`; unmatched
     *                     optional groups surface as empty strings.
     *   - `'substring'` — literal `String.prototype.includes` (Mudlet
     *                     `tempTrigger`). The callback receives `[pattern]`
     *                     so capture-group access against the substring is a
     *                     no-op rather than a metacharacter trap.
     *   - `'startOfLine'`— literal `String.prototype.startsWith` (Mudlet
     *                     `tempBeginOfLineTrigger`). Not anchored regex —
     *                     just a prefix check, which is why it's cheap.
     *                     Callback receives `[pattern]`.
     *   - `'exactMatch'`— full-line equality (Mudlet
     *                     `tempExactMatchTrigger`). Callback receives `[line]`.
     *   - `'prompt'`    — fires on every line the server flags as a prompt
     *                     (Mudlet `tempPromptTrigger`); `pattern` is ignored.
     *                     Callback receives `[]` — match_prompt sets no
     *                     capture groups.
     *   - `'none'`      — never fires: the trigger an empty pattern makes once
     *                     Mudlet has compacted the blank away.
     * An invalid regex still makes the trigger — numbered, findable, killable —
     * but one that never fires, as desktop leaves a trigger whose pattern
     * failed to compile in place. Returns a disposer that removes it at once.
     */
    addTemp(
        pattern: string,
        fn: TempFn,
        kind: 'regex' | 'substring' | 'startOfLine' | 'exactMatch' | 'prompt' | 'none' = 'regex',
        opts: TempOptions = {},
    ): () => void {
        const id = this.createTemp(pattern, fn, kind, opts);
        return () => this.removeTemp(id);
    }

    /** {@link addTemp}, handing back the trigger's id rather than a disposer. */
    createTemp(
        pattern: string,
        fn: TempFn,
        kind: 'regex' | 'substring' | 'startOfLine' | 'exactMatch' | 'prompt' | 'none' = 'regex',
        opts: TempOptions = {},
    ): number {
        const base = this.tempBase(fn, opts);
        const { key, name } = base;
        let entry: TempEntry;
        if (kind === 'prompt') {
            entry = { ...base, kind, node: tempTreeNode(key, name, [{ type: 'prompt', text: '' }]) };
        } else if (kind === 'none') {
            entry = { ...base, kind, node: tempTreeNode(key, name, []) };
        } else if (kind === 'substring' || kind === 'startOfLine' || kind === 'exactMatch') {
            entry = { ...base, kind, pattern, node: tempTreeNode(key, name, [{ type: kind, text: pattern }]) };
        } else {
            const node = tempTreeNode(key, name, [{ type: 'regex', text: pattern }]);
            const re = compilePcre(pattern, reason => {
                // Same channel as a permanent trigger's bad pattern — a
                // tempRegexTrigger that will never fire must not be silent
                // either (mudlet-web#60). There is no store node behind a temp,
                // so the report carries no jump-to-source.
                const who = opts.name ? ` in "${opts.name}"` : '';
                compileErrorRef.fn?.(
                    `Error: perl regex "${pattern}"${who} failed to compile, reason: "${reason}".`);
            });
            entry = re
                ? { ...base, kind: 'regex', re, node }
                : { ...base, kind: 'none', node, invalid: true };
        }
        this.insertTemp(entry);
        return entry.id;
    }

    /**
     * Mudlet `tempLineTrigger(from, howMany, fn)`. A position-based trigger with
     * no pattern: it fires `fn([lineText])` on `howMany` consecutive lines,
     * after skipping `from` of them (`from = 0` → the first line it sees). It
     * self-expires after the last fire. Returns a disposer for early
     * cancellation.
     */
    addTempLine(from: number, howMany: number, fn: TempFn, opts: TempOptions = {}): () => void {
        const id = this.createTempLine(from, howMany, fn, opts);
        return () => this.removeTemp(id);
    }

    /** {@link addTempLine}, handing back the trigger's id. */
    createTempLine(from: number, howMany: number, fn: TempFn, opts: TempOptions = {}): number {
        const base = this.tempBase(fn, opts);
        // `from` lines are skipped before the first fire, counted from the
        // first line the trigger is offered: the one being processed when it
        // is armed mid-pass, the next one to arrive otherwise. Desktop's
        // TTrigger::match decrements mStartOfLineDelta and fires once it goes
        // negative, so `from = 1` armed from an alias, a timer or an event
        // handler skips the next line rather than firing on it — treating 0
        // and 1 alike there fired one line early (mudlet-web#327).
        const ahead = Math.max(0, Math.trunc(from) || 0);
        this.insertTemp({
            ...base,
            kind: 'line',
            countdown: ahead + 1,
            remaining: Math.max(1, Math.trunc(howMany) || 1),
            skipFirst: false,
            // A line trigger returns from TTrigger::match before its children
            // loop, so nothing under it is ever reached: a pattern (so the
            // chain walk wants it open) that never opens.
            node: tempTreeNode(base.key, base.name, [{ type: 'lineSpacer', text: '' }]),
        });
        return base.id;
    }

    /**
     * Mudlet `tempComplexRegexTrigger`: a temporary trigger with everything a
     * permanent one can have — an AND chain across lines, a filter, a fire
     * length, a line delta, colour patterns, a highlight. It is compiled and
     * walked exactly like a permanent trigger, from a node the engine holds
     * itself rather than one in the store, and fires through the same `exec`
     * the permanent ones do (its `code` is the caller's dispatch stub).
     * `node.id` and `parentId` are the engine's to set.
     */
    createTempComplex(node: Omit<TriggerNode, 'id' | 'parentId' | 'enabled'>, opts: TempOptions = {}): number {
        const base = this.tempBase(() => {}, { ...opts, name: node.name });
        this.insertTemp({
            ...base,
            kind: 'complex',
            node: { ...node, id: base.key, name: base.name, parentId: null, enabled: true },
        });
        this.recompile();
        return base.id;
    }

    private tempBase(fn: TempFn, opts: TempOptions): TempEntryBase {
        const id = opts.id ?? this.idSeq.next();
        const key = tempParentRef(id);
        const name = opts.name ?? String(id);
        return {
            id, key, fn, name,
            node: tempTreeNode(key, name, []),
            seq: this.regCounter++,
            onStopped: opts.onStopped,
            onFree: opts.onFree,
            onLineDone: opts.onLineDone,
            accept: opts.accept,
            enabled: true,
            dead: false,
            uncompiled: !!opts.uncompiled,
        };
    }

    private insertTemp(entry: TempEntry): void {
        this.temp.set(entry.id, entry);
        this.tempByKey.set(entry.key, entry);
        this.allById.set(entry.key, entry.node);
        this.registerSameLineCreation(entry.id);
        this.orderDirty = true;
    }

    /** Rebuild the compiled tree from the store's last list plus the complex
     *  temp triggers — after one of those came or went. */
    private recompile(): void {
        if (this.permLoaded) this.loadPerm(this.storeItems, this.storeBlocked);
    }

    /**
     * Take a temp trigger out of the tree now. Its permanent children, if it
     * has any, are left orphaned in the store for its owner to remove (see
     * {@link takeOrphanedParents}); until then nothing reaches them.
     */
    removeTemp(id: number): void {
        const entry = this.temp.get(id);
        if (!entry) return;
        this.release(entry);
        if (entry.kind === 'regex') entry.re.destroy();
        this.temp.delete(id);
        this.tempByKey.delete(entry.key);
        this.allById.delete(entry.key);
        this.keepFiring.delete(entry.key);
        this.orderDirty = true;
        if (this.hasChildren.has(entry.key)) {
            this.orphanedParents.add(entry.key);
            this.onOrphans?.();
        }
        // A killed complex one is already out of the compiled tree (see killTemp).
        if (entry.kind === 'complex' && !entry.dead) this.recompile();
    }

    private release(entry: TempEntry): void {
        if (entry.freed) return;
        entry.freed = true;
        entry.onFree?.();
    }

    /**
     * Mudlet `killTrigger` on a temp trigger: it stops firing at once — for the
     * rest of the line being walked too — and is queued for the deferred
     * cleanup (TriggerUnit::markCleanup), which frees it with its whole subtree.
     * False for an unknown id or one already waiting to be freed.
     */
    killTemp(id: number): boolean {
        const entry = this.temp.get(id);
        if (!entry || entry.dead) return false;
        entry.dead = true;
        this.release(entry);
        if (entry.kind === 'complex') this.recompile();
        return true;
    }

    /** Mudlet `killTrigger(name)` for the temporaries: the newest live temp
     *  trigger carrying the name (TriggerUnit::killTrigger walks the lookup
     *  table, newest first, skipping permanent items and corpses). */
    killTempByName(name: string): boolean {
        const id = this.newestTempByName(name, false);
        return id !== null && this.killTemp(id);
    }

    /**
     * Free every temp trigger killed since the last call — desktop's
     * TriggerUnit::doCleanup, which runs once no line is being processed.
     * The engine runs it itself as the outermost pass ends; the owner runs it
     * at the other points desktop does (after a batch, after a timer).
     */
    reapKilled(): void {
        if (this.processingDepth > 0) return;
        for (const [id, entry] of [...this.temp]) {
            if (entry.dead) this.removeTemp(id);
        }
    }

    /** The tree keys of freed temp triggers that had permanent children, since
     *  the last call. Their owner removes those subtrees from the store, as
     *  desktop's ~TTrigger deletes its children with it. */
    takeOrphanedParents(): string[] {
        if (this.orphanedParents.size === 0) return [];
        const out = [...this.orphanedParents];
        this.orphanedParents.clear();
        return out;
    }

    /** Told when {@link takeOrphanedParents} has something to hand over. */
    setOrphanListener(fn: (() => void) | null): void {
        this.onOrphans = fn;
    }

    /** Whether a temp trigger with this id is in the tree, killed or not. */
    hasTemp(id: number): boolean {
        return this.temp.has(id);
    }

    /** Whether a temp trigger with this id is in the tree and not killed — what
     *  exists() counts (TriggerUnit::pendingDeletion). */
    hasLiveTemp(id: number): boolean {
        const entry = this.temp.get(id);
        return !!entry && !entry.dead;
    }

    /** Whether a live temp trigger is switched on and able to fire — isActive(). */
    tempIsActive(id: number): boolean {
        const entry = this.temp.get(id);
        if (!entry || entry.dead || !entry.enabled || entry.uncompiled) return false;
        // A complex one whose pattern will not compile is left switched off,
        // as a permanent trigger is (mOK_init false: Tree::isActive wants state()).
        return !this.invalidPatterns.has(entry.key);
    }

    /** A live temp trigger's name, or null. */
    tempName(id: number): string | null {
        const entry = this.temp.get(id);
        return entry && !entry.dead ? entry.name : null;
    }

    /** A temp trigger's patterns (its node's), or null for an unknown id. */
    tempPatterns(id: number): TriggerPattern[] | null {
        return this.temp.get(id)?.node.patterns ?? null;
    }

    /** Live temp trigger ids, ascending, whose name passes `test`. */
    liveTempIds(test: (name: string) => boolean): number[] {
        const out: number[] = [];
        for (const entry of this.temp.values()) {
            if (!entry.dead && test(entry.name)) out.push(entry.id);
        }
        return out;
    }

    /**
     * The newest temp trigger carrying `name` — desktop's findTrigger, a
     * QMultiMap lookup whose newest entry comes first. `includeDead` keeps one
     * waiting for cleanup in the running, as findTrigger does (perm* parent
     * resolution); killTrigger and friends skip it.
     */
    newestTempByName(name: string, includeDead: boolean): number | null {
        let found: number | null = null;
        for (const entry of this.temp.values()) {
            if (entry.name === name && (includeDead || !entry.dead)) found = entry.id;
        }
        return found;
    }

    /** enableTrigger/disableTrigger on a temp trigger by id. False for an
     *  unknown id or a killed one — re-enabling a corpse would resurrect it. */
    setTempEnabled(id: number, enabled: boolean): boolean {
        const entry = this.temp.get(id);
        if (!entry || entry.dead) return false;
        entry.enabled = enabled;
        return true;
    }

    /** Whether the temp trigger behind a tree key can let a line through: in
     *  the tree, not killed, switched on, compiled. False for a freed one. */
    private tempKeyActive(key: string): boolean {
        const entry = this.tempByKey.get(key);
        return !!entry && !entry.dead && entry.enabled && !entry.uncompiled && !entry.invalid;
    }

    /** `isActive()` of a tree node as the walk reads it: a temp trigger's own
     *  state, or a permanent trigger's switch (see selfEnabledIds). */
    private isSelfEnabled(id: string): boolean {
        if (isTempParentRef(id)) return this.tempKeyActive(id) && !this.invalidPatterns.has(id);
        return this.selfEnabledIds.has(id);
    }

    /**
     * Give the profile's saved triggers their place in the firing order without
     * compiling them. Desktop builds every permanent trigger from the profile
     * XML before any script runs, so a temp trigger a script creates at load
     * time sorts after them. Triggers can't be compiled here until PCRE is
     * ready — which is after the scripts have run — so the engine calls this
     * first and the later {@link loadPerm} reuses the seqs reserved here.
     */
    reserveOrder(items: readonly { id: string }[]): void {
        for (const item of items) {
            if (!this.permReg.has(item.id)) this.permReg.set(item.id, this.regCounter++);
        }
        this.orderDirty = true;
    }

    /**
     * Mudlet `TriggerUnit::reorderTriggersAfterPackageImport`, which
     * `Host::installPackage` runs after every install: every temporary root
     * trigger is moved to the end of the root list, keeping its order among
     * the temporaries, so the permanent ones — the profile's own and the
     * package's — fire ahead of them all. `items` is the permanent tree as the
     * install left it, so the package's new triggers take their place before
     * the temporaries are moved behind them.
     */
    reorderAfterPackageImport(items: TriggerNode[]): void {
        this.reserveOrder(items);
        const moved: { seq: number; assign: (seq: number) => void }[] = [];
        // Every temp trigger, complex ones included — they are all roots.
        for (const t of this.temp.values()) {
            moved.push({ seq: t.seq, assign: seq => { t.seq = seq; } });
        }
        // An isTempTrigger="yes" root from a package XML is a temporary node in
        // the store rather than an engine temp.
        for (const item of items) {
            if (!item.temporary || item.parentId) continue;
            const seq = this.permReg.get(item.id);
            if (seq === undefined) continue;
            moved.push({ seq, assign: s => { this.permReg.set(item.id, s); } });
        }
        moved.sort((a, b) => a.seq - b.seq);
        for (const m of moved) m.assign(this.regCounter++);
        this.orderDirty = true;
    }

    /**
     * `blocked`: triggers whose code (or a Lua-function pattern) will not
     * compile. Those and every trigger with a pattern PCRE rejects are
     * inactive, as desktop's `Tree::isActive` wants `state()` — they never
     * match, so their children are never looked at either.
     */
    loadPerm(storeItems: TriggerNode[], blocked: ReadonlySet<string> = new Set()): void {
        this.storeItems = storeItems;
        this.storeBlocked = blocked;
        this.permLoaded = true;
        // The complex temp triggers are compiled into the same tree, from the
        // nodes the engine holds for them. Their seqs are their own (see
        // seqOf), so they stay out of permReg.
        let complex: TriggerNode[] | null = null;
        // A killed one is left out: it can never fire again, and its compiled
        // patterns are freed now rather than at the cleanup — a trigger that
        // re-creates itself under its own name (tempComplexRegexTrigger
        // extends and kills its namesake) would otherwise pile up a growing
        // pattern list per generation until the wasm heap gave out. It stays
        // in allById below, so what hangs under it still sees it as killed.
        for (const t of this.temp.values()) {
            if (t.kind === 'complex' && !t.dead) (complex ??= []).push(t.node);
        }
        const items = complex ? [...storeItems, ...complex] : storeItems;
        this.allById = new Map(items.map(i => [i.id, i]));
        // Every temp trigger is a node of the tree a permanent child can hang
        // off (see TEMP_PARENT_PREFIX).
        for (const t of this.temp.values()) this.allById.set(t.key, t.node);

        // Assign each permanent node a stable registration seq the first time we
        // see it (in store/document order, where a parent always precedes its
        // children). Reusing the seq across reloads keeps order stable through
        // edits/toggles; a node added at runtime draws the current counter, so
        // it sorts after temps created before it — matching Mudlet's appended
        // root list. Prune seqs for nodes that were deleted.
        this.reserveOrder(storeItems);
        const liveIds = new Set(storeItems.map(i => i.id));
        for (const id of this.permReg.keys()) {
            if (!liveIds.has(id)) this.permReg.delete(id);
        }

        const hasChildren = new Set<string>();
        for (const it of items) {
            if (it.parentId) hasChildren.add(it.parentId);
        }
        this.hasChildren = hasChildren;
        const compiledIds = new Set<string>();
        const nextCache = new Map<string, CachedEntry>();
        const newCompiled: CompiledEntry[] = [];

        for (const item of items) {
            if (!item.patterns || item.patterns.length === 0) continue;

            const sig = signatureOf(item);
            const depth = this.computeDepth(item);
            let entry = this.cache.get(item.id);

            if (entry && entry.signature === sig) {
                // Reuse: same compile shape. Update mutable bits in place so
                // matchPerm sees the latest item ref (for code/name/highlight/
                // fireLength/delta/isFilter) and the latest depth (parentId
                // could have changed without touching the signature).
                this.cache.delete(item.id);
                if (entry.compiled) {
                    entry.compiled.item = item;
                    entry.compiled.depth = depth;
                }
            } else {
                if (entry) {
                    for (const re of entry.pcreInstances) re.destroy();
                    this.cache.delete(item.id);
                }
                entry = this.compileItem(item, depth, sig);
            }

            nextCache.set(item.id, entry);

            // Disabled items go into the list too; the walk checks
            // `selfEnabledIds` as it reaches each one, so a trigger enabled
            // mid-line is already in the snapshot when its turn comes.
            if (entry.compiled) {
                newCompiled.push(entry.compiled);
                compiledIds.add(item.id);
            }
        }

        // Anything still in the old cache map is an item that was removed from
        // the trigger list entirely — destroy its PCREs.
        for (const e of this.cache.values()) {
            for (const re of e.pcreInstances) re.destroy();
        }
        this.cache = nextCache;

        this.blocked = blocked;
        this.invalidPatterns = new Set([...nextCache].filter(([, e]) => e.invalid).map(([id]) => id));
        // Sort by depth so parents (chain heads) are always processed before children.
        newCompiled.sort((a, b) => a.depth - b.depth);
        this.permCompiled = newCompiled;

        this.selfEnabledIds = this.buildEnabledIds(items);

        // Clean up AND states for triggers that are gone. A trigger that is
        // merely switched off keeps them: desktop leaves mConditionMap alone
        // on disable, and since the states only age while the trigger is
        // checked, one switched back on completes on the conditions it had
        // already met.
        for (const id of this.andStates.keys()) {
            if (!compiledIds.has(id)) this.andStates.delete(id);
        }
    }

    /** Whether a line is being walked right now. `updateEnabled` is only worth
     *  its cost inside one — outside, the store's own coalesced reload lands
     *  before the next line arrives. */
    get isProcessing(): boolean {
        return this.processingDepth > 0;
    }

    /**
     * Refresh which triggers count as enabled, without recompiling anything.
     *
     * `enableTrigger`/`disableTrigger` write to the store, and the reload that
     * carries the change into the engine is coalesced onto a microtask — which
     * lands after the line that called it has finished. Desktop reads the flag
     * live inside its tree walk, so a trigger enabled by another trigger's
     * script fires on the SAME line (mudlet-web#156). This is that read: the
     * caller hands over the current node list the moment it changes the flag,
     * and the pass in flight sees it when it reaches the node. loadPerm
     * recomputes the same set from scratch a moment later.
     */
    updateEnabled(items: TriggerNode[]): void {
        this.selfEnabledIds = this.buildEnabledIds(items);
    }

    /** Triggers whose own switch is on and that can be active at all — see
     *  {@link selfEnabledIds}. */
    private buildEnabledIds(items: TriggerNode[]): Set<string> {
        const out = new Set<string>();
        for (const item of items) {
            if (!item.enabled || this.blocked.has(item.id) || this.invalidPatterns.has(item.id)) continue;
            out.add(item.id);
        }
        return out;
    }

    /** Whether the permanent trigger `id` has a pattern that failed to compile
     *  and so cannot be active. */
    hasInvalidPattern(id: string): boolean {
        return this.invalidPatterns.has(id);
    }

    /** Fresh compile for an item not present in the cache. Returns a CachedEntry
     * with `compiled: null` when no patterns produced a usable matcher — that
     * negative result is cached so we don't retry on every loadPerm. */
    private compileItem(item: TriggerNode, depth: number, signature: string): CachedEntry {
        const instances: PcreInstance[] = [];
        const register = (re: PcreInstance) => { instances.push(re); };
        let compiled: CompiledEntry | null = null;
        let invalid = false;
        // A pattern that will not compile is dropped, and a trigger whose every
        // pattern was dropped never fires. Mudlet says so out loud —
        // TTrigger::setRegexCodeList sets the item's error to
        //   Error: in item %1, perl regex "%2" failed to compile, reason: "%3".
        // (src/TTrigger.cpp:149-152) and the editor paints the tree row and
        // shows it. Mudlet Web swallowed the exception, so an invalid pattern was
        // saved and simply never matched, with nothing anywhere to say why
        // (mudlet-web#60). The report goes out once per compile: loadPerm caches
        // the negative result by signature, so it does not repeat until the
        // pattern is edited.
        const reportPatternError = (pattern: TriggerPattern, reason: string) => {
            invalid = true;
            const itemNumber = item.patterns.indexOf(pattern) + 1;
            compileErrorRef.fn?.(
                `Error: in item ${itemNumber}, perl regex "${pattern.text}" failed to compile, `
                + `reason: "${reason}".`,
                { id: item.id, name: item.name },
            );
        };

        // Mudlet compacts a blank pattern out of the list as it stores the
        // trigger (TTrigger::setRegexCodeList), so nothing downstream ever sees
        // one; prompt and line-spacer patterns are the two kinds that
        // legitimately carry no text (`dlgTriggerEditor.cpp:5807` skips a blank
        // pattern unless it is REGEX_PROMPT or REGEX_LINE_SPACER). The OR branch
        // would drop a blank anyway — buildMatcher refuses it — but an AND
        // trigger would turn it into a condition nothing can satisfy, and the
        // trigger then silently never fires (Mudlet#9851). The editor filters
        // blank rows out, so these arrive from a perm*Trigger() call or a
        // hand-written package XML with an empty <string>.
        const patterns = item.patterns.filter(p => p.text !== '' || p.type === 'prompt' || p.type === 'lineSpacer');
        // "Match all occurrences" — not offered on a folder.
        const matchAll = !item.isGroup && !!item.multipleMatches;

        // A folder with patterns is a trigger like any other — desktop runs
        // the same TTrigger::match on it — so it can be multiline too.
        if (item.multiline) {
            // AND trigger: compile as a sequence of conditions
            const conditions: Array<{ test: Matcher | null; spacer: number }> = [];
            for (const p of patterns) {
                if (p.type === 'lineSpacer') {
                    // Mudlet reads the count with QString::toInt(), which yields
                    // 0 for anything unparsable — including the empty string a
                    // spacer row carries when its spin box was never touched
                    // (TTrigger.cpp:776). 0 is a legal count: TMatchState's
                    // `mSpacer >= lines` (TMatchState.h:68) is then already true
                    // on the line the spacer is reached, so the next condition
                    // is tested straight away.
                    const n = parseInt(p.text, 10);
                    conditions.push({ test: null, spacer: isNaN(n) || n < 0 ? 0 : n });
                } else {
                    // A Lua-function or prompt condition captures nothing but
                    // still takes its multimatches row, which is empty — see
                    // advanceAndState.
                    conditions.push({
                        test: buildMatcher(p, register, reportPatternError, matchAll),
                        spacer: 0,
                    });
                }
            }
            if (conditions.length > 0) {
                compiled = { kind: 'and', item, conditions, depth };
            }
        } else {
            // OR trigger: the first pattern to match fires it. With
            // "match all" on, each pattern's matcher collects every occurrence
            // of itself (see buildMatcher), and the patterns after the first to
            // match get their turn as well, one fire each (matchNextPattern).
            const tests: Matcher[] = [];
            for (const pattern of patterns) {
                const test = buildMatcher(pattern, register, reportPatternError, matchAll);
                if (test) tests.push(test);
            }

            if (tests.length > 0) {
                compiled = { kind: 'or', item, tests, depth };
            }
        }

        // A colour pattern with both colours ignored matches nothing, and
        // setRegexCodeList counts it as a failure like a bad regex (state =
        // false: "no colors to match were set"). So does one naming a colour
        // outside the palette, e.g. F{999}: desktop leaves the trigger in
        // place but switched off, so it can be seen and repaired.
        if (patterns.some(p => p.type === 'colorTrigger' && !isUsableColorPattern(...parseColorPattern(p.text)))) {
            invalid = true;
        }

        return { signature, compiled, pcreInstances: instances, invalid };
    }

    // ── Temp triggers (session-scoped, created by scripts) ────────────────────

    processTemp(line: string, isPrompt = false): void {
        const haystack = withEol(line);
        const prev = this.inProcessTemp;
        this.inProcessTemp = true;
        this.processingDepth++;
        try {
            // The map is walked live rather than snapshotted, so a trigger armed
            // by one of these handlers is reached in this same walk — the
            // temp-only equivalent of what `process()` needs its
            // addedWhileProcessing loop for.
            for (const [id, entry] of this.temp) {
                if (entry.kind === 'complex') continue;
                this.fireTempEntry(id, entry, haystack, isPrompt);
            }
        } finally {
            this.inProcessTemp = prev;
            this.endPass();
        }
    }

    /** Leave a processing pass, and once the outermost one is over, forget the
     *  lineages it tracked: a trigger that outlives the line it was created on
     *  is no longer part of one, so what IT creates later starts counting
     *  afresh. */
    private endPass(): void {
        this.processingDepth--;
        if (this.processingDepth > 0) return;
        for (const added of this.addedWhileProcessing) {
            if (added?.kind !== 'temp') continue;
            const entry = this.temp.get(added.id);
            if (entry) entry.sameLine = undefined;
        }
        this.addedWhileProcessing = [];
        this.permSameLine.clear();
        this.sameLineChainStarters.clear();
        // TriggerUnit::processDataStream ends its outermost pass with
        // doCleanup(): what was killed while the line was walked is freed now.
        this.reapKilled();
    }

    /** Match + fire a single temp trigger against `line`. Self-expiring `line`
     *  triggers delete themselves (and dirty the unified order) when spent. */
    private fireTempEntry(id: number, entry: TempEntry, line: string, isPrompt: boolean): void {
        // Named as the trigger whose script is running, and carrying its
        // lineage, so anything it arms is enrolled behind it rather than
        // starting a lineage of its own.
        this.runAsTrigger(entry.name, entry.sameLine, () =>
            this.fireTempEntryInner(id, entry, line, isPrompt));
    }

    private fireTempEntryInner(id: number, entry: TempEntry, line: string, isPrompt: boolean): void {
        // Desktop's `if (isActive())` at the top of TTrigger::match: a temp
        // trigger switched off, killed or uncompiled is not looked at, and so
        // nothing under it is either. What it read is what its children go by
        // for the rest of the line (see PassState).
        const active = this.tempKeyActive(entry.key);
        this.pass?.active.set(entry.key, active);
        if (!active) return;
        const stayOpenSetsBefore = entry.stayOpenSets ?? 0;
        if (this.fireTempEntryMatch(id, entry, line, isPrompt)) {
            // Desktop's `mKeepFiring = mStayOpen` once the script has run, and a
            // temporary trigger's mStayOpen is 0: a match closes the window —
            // unless the callback set it itself while it ran, which stands
            // (TTrigger::match's mStayOpenSetsByScript check).
            if ((entry.stayOpenSets ?? 0) === stayOpenSetsBefore) entry.keepFiring = 0;
            // A match lets the line through to its children — except a line
            // trigger's, which returns before TTrigger::match reaches them.
            if (entry.kind !== 'line') this.pass?.open.add(entry.key);
            return;
        }
        // No match. A trigger held open by setTriggerStayOpen fires anyway,
        // with nothing captured, and spends one of its lines doing it
        // (TTrigger::match: the mKeepFiring branch) — or, when it has
        // children, holds the chain open for them instead of re-running its own
        // script, as a permanent chain head does (see applyFireLength).
        if (!entry.keepFiring || entry.keepFiring <= 0) return;
        entry.keepFiring--;
        if (this.hasChildren.has(entry.key)) {
            this.pass?.open.add(entry.key);
            return;
        }
        entry.fn([]);
    }

    /** The match half of {@link fireTempEntryInner}: true when the pattern
     *  matched and the callback has already run. */
    private fireTempEntryMatch(id: number, entry: TempEntry, line: string, isPrompt: boolean): boolean {
        if (entry.kind === 'line') {
            // Position-based: skip the creation-line tick, count down `from`,
            // then fire on each of the next `remaining` lines, self-expiring.
            if (entry.skipFirst) { entry.skipFirst = false; return false; }
            if (entry.countdown > 1) { entry.countdown--; return false; }
            entry.fn([stripEol(line)]);
            entry.remaining--;
            // Spent: deactivate() + markCleanup(), so it is freed with the
            // rest of the line's corpses.
            if (entry.remaining <= 0) this.killTemp(id);
            return true;
        }
        const accepted = () => !entry.accept || entry.accept();
        if (entry.kind === 'prompt') {
            if (!isPrompt || !accepted()) return false;
            // match_prompt sets no capture groups, for a temp prompt trigger
            // as for a permanent one: the script sees `matches` as the last
            // fire left it, not the prompt line (mudlet-web#331).
            entry.fn([]);
            return true;
        }
        if (entry.kind === 'substring') {
            if (!line.includes(entry.pattern) || !accepted()) return false;
            entry.fn([entry.pattern]);
            return true;
        }
        if (entry.kind === 'startOfLine') {
            if (!line.startsWith(entry.pattern) || !accepted()) return false;
            entry.fn([entry.pattern]);
            return true;
        }
        if (entry.kind === 'exactMatch') {
            const text = stripEol(line);
            if (text !== entry.pattern || !accepted()) return false;
            entry.fn([text]);
            return true;
        }
        if (entry.kind !== 'regex') return false;
        const m = entry.re.tryMatchFrom(pcreSubject(line), 0) as PcreMatch | null;
        if (!m || !accepted()) return false;
        const result = pcreToMatchResult(m);
        // Matched against the line as it arrived, and handed over where earlier
        // triggers' edits have moved each capture (TTrigger::executeWithCaptures)
        const now = (span: CaptureSpan): CaptureSpan => this.spanNow(span);
        entry.fn(
            [result.matchedText, ...result.captures],
            {
                captureSpans: (result.captureSpans ?? []).map(now),
                namedSpans: result.namedSpans
                    ? Object.fromEntries(Object.entries(result.namedSpans).map(([k, v]) => [k, now(v)]))
                    : undefined,
                matchSpan: result.matchStart !== undefined
                    ? now({ start: result.matchStart, length: result.matchedText.length })
                    : undefined,
            },
            result.namedGroups,
        );
        return true;
    }

    // ── Perm triggers (persisted, visible in UI) ──────────────────────────────

    matchPerm(line: string, isPrompt = false): TriggerMatch[] {
        const currentLine = this.lineCounter++;
        const seen = new Set<string>();
        const results: TriggerMatch[] = [];
        const outerPass = this.pass;
        this.pass = { line: currentLine, active: new Map(), open: new Set(), matched: new Set() };
        try {
            for (const entry of this.permCompiled) {
                const matches: TriggerMatch[] = [];
                this.matchPermEntry(entry, line, isPrompt, currentLine, seen, matches);
                for (const first of matches) {
                    let m: TriggerMatch | null = first;
                    while (m) {
                        results.push(m);
                        m = this.nextPatternMatch.get(m)?.() ?? null;
                    }
                }
            }
        } finally {
            this.pass = outerPass;
        }
        return results;
    }

    /**
     * Match one permanent compiled entry against `line`, appending any matches
     * to `out`. Updates chain/AND/filter state exactly as the old inline loop
     * did. `seen` dedupes a single OR/group item within one line pass; it is
     * shared across all entries processed for that line.
     */
    private matchPermEntry(
        entry: CompiledEntry,
        line: string,
        isPrompt: boolean,
        currentLine: number,
        seen: Set<string>,
        out: TriggerMatch[],
    ): void {
        // A filter offering more than one capture runs everything below it once
        // per capture — see openChain. The offering is swapped in around each
        // run so getEffectiveLine/getEffectiveOffset, and everything that reads
        // them, need know nothing about it.
        const filterId = this.activeFilterId(entry.item, currentLine);
        const captures = filterId ? this.filterCaptures.get(filterId) : undefined;
        if (!filterId || !captures || captures.length < 2) {
            this.matchPermEntryOnce(entry, line, isPrompt, currentLine, seen, out, '');
            return;
        }
        for (let i = 0; i < captures.length; i++) {
            this.filterActiveText.set(filterId, captures[i].text);
            this.filterActiveOffset.set(filterId, captures[i].offset);
            this.filterCurrentColumns.set(filterId, captures[i].currentColumns);
            // Each offering is its own pass as far as the once-per-line dedupe
            // is concerned, or only the first would reach a child.
            this.matchPermEntryOnce(entry, line, isPrompt, currentLine, seen, out, `#${i}`);
        }
        this.filterActiveText.set(filterId, captures[0].text);
        this.filterActiveOffset.set(filterId, captures[0].offset);
        this.filterCurrentColumns.set(filterId, captures[0].currentColumns);
    }

    /**
     * The filter ancestor whose offering `item` matches against on this line:
     * the innermost one that MATCHED it. A filter merely holding the chain open
     * with its fire length is passed over — desktop reaches its children from
     * the `mKeepFiring` branch of `TTrigger::match` (src/TTrigger.cpp:1090-1093),
     * which hands them the haystack it was itself given, so what they see is the
     * next filter further out or, failing that, the whole line (mudlet-web#160).
     */
    private activeFilterId(item: TriggerNode, currentLine: number): string | null {
        let parentId = item.parentId;
        while (parentId) {
            const parent = this.allById.get(parentId);
            if (!parent) return null;
            if (parent.isFilter && this.filterOfferLine.get(parent.id) === currentLine) return parent.id;
            parentId = parent.parentId;
        }
        return null;
    }

    private matchPermEntryOnce(
        entry: CompiledEntry,
        line: string,
        isPrompt: boolean,
        currentLine: number,
        seen: Set<string>,
        out: TriggerMatch[],
        seenSuffix: string,
    ): void {
        const { item } = entry;
        const pass = this.pass;
        if (!pass) return;
        // Desktop's `if (isActive())` at the top of TTrigger::match, read live
        // rather than by leaving the trigger out of the list — see
        // selfEnabledIds. What it read is what this trigger's children go by
        // for the rest of the line.
        const active = this.isSelfEnabled(item.id);
        pass.active.set(item.id, active);
        if (!active) return;
        if (!this.isChainAccessible(item, currentLine)) return;
        const seenKey = item.id + seenSuffix;
        // A colour trigger under a filter may only look at the stretch of the
        // line its parent captured — see colorWindowRef.
        const previousColorWindow = colorWindowRef.window;

        const effectiveLine = this.getEffectiveLine(item, line, currentLine);
        // Offset of effectiveLine within the original line (non-zero only under a
        // filter ancestor). openChain consumes the UNSHIFTED result (it adds this
        // offset itself); pushed matches are re-based onto the original line.
        const effOffset = this.getEffectiveOffset(item, currentLine);
        const isChainHead = item.isGroup || this.hasChildren.has(item.id);
        const previousColorBase = colorWindowRef.base;
        const inCurrentColumns = this.inCurrentColumns(item, currentLine);
        if (effectiveLine === line) {
            colorWindowRef.window = null;
        } else {
            // A colour pattern reads the line as it is now, so a text parent's
            // capture is looked for where earlier triggers' edits have moved it
            // (match_color_pattern's triggerPassSpanNow)
            const window = { start: effOffset, length: effectiveLine.length };
            colorWindowRef.window = inCurrentColumns ? window : this.spanNow(window);
            colorWindowRef.base = effOffset;
        }

        // Whether the trigger matched this line, and the last fire that
        // produced. Feeds the shared fire-length bookkeeping at the end of the
        // walk — Mudlet arms mKeepFiring from BOTH the single-line and the
        // multiline branch of TTrigger::match, so it has to be decided after
        // whichever branch ran rather than inside one of them.
        //
        // A folder with patterns goes down the same road as any other trigger:
        // desktop runs one TTrigger::match for both, so a folder's command,
        // highlight, multiline mode and fire length all work without it having
        // a script of its own.
        let matched = false;
        let lastMatch: TriggerMatch | null = null;
        const setsBefore = this.stayOpenSets.get(item.id) ?? 0;

        try {
            if (entry.kind === 'and') {
                const completed = this.processAndTrigger(entry, effectiveLine, isPrompt, effOffset);
                for (const r of completed) {
                    if (isChainHead) {
                        this.openChain(item, currentLine, {
                            captures: r.captures,
                            matchedText: r.matchedText,
                            // Desktop's multiline filter tail (src/TTrigger.cpp:1026-1046)
                            // walks each completed row: a row with capture groups
                            // hands those down without its whole match, and a row
                            // whose pattern has none (substring, start of line,
                            // exact) hands down the text it matched.
                            offerings: (r.multimatches ?? []).flatMap(row =>
                                (row.length > 1 ? row.slice(1) : row.slice(0, 1))
                                    .map(text => ({ text: text ?? '', start: 0 }))),
                        });
                    }
                    out.push(r);
                }
                if (completed.length > 0) {
                    matched = true;
                    lastMatch = completed[completed.length - 1];
                }
            } else {
                // OR entry. A "match all occurrences" pattern fires the trigger
                // ONCE, with every occurrence folded into the one capture list
                // (see buildMatcher/mergeAllMatches); the trigger then fires
                // again for each later pattern that matches too.
                if (seen.has(seenKey)) return;
                const colorWindow = colorWindowRef.window;
                const colorBase = colorWindowRef.base;
                let at = 0;
                // The next pattern to match, from `at` on, as the fire it
                // makes. Silent ones match without one.
                const matchNextPattern = (): TriggerMatch | null => {
                    while (at < entry.tests.length) {
                        let result = entry.tests[at++](effectiveLine, isPrompt);
                        if (result === null) continue;
                        // Under a colour filter the offering is in current
                        // columns, and so is everything matched inside it
                        if (inCurrentColumns && !result.positionsInCurrentColumns) {
                            result = { ...result, positionsInCurrentColumns: true };
                        }
                        seen.add(seenKey);
                        if (isChainHead) this.openChain(item, currentLine, result, matched);
                        matched = true;
                        if (item.isGroup || !item.multipleMatches) at = entry.tests.length;
                        if (result.silent) continue;
                        const match = matchResultToTriggerMatch(item, this.shiftResultSpans(result, effOffset));
                        if (at < entry.tests.length) this.nextPatternMatch.set(match, later);
                        return match;
                    }
                    return null;
                };
                // Run once the script of the match before it has: desktop tests
                // each pattern in turn, so one that reads the line's colours or
                // calls Lua sees what that script did. The script may also have
                // switched the trigger off, killed it or replaced its patterns.
                const later = (): TriggerMatch | null => {
                    if (!this.isSelfEnabled(item.id) || this.cache.get(item.id)?.compiled !== entry) return null;
                    const outerWindow = colorWindowRef.window;
                    const outerBase = colorWindowRef.base;
                    colorWindowRef.window = colorWindow;
                    colorWindowRef.base = colorBase;
                    try {
                        const match = matchNextPattern();
                        const stayOpen = lastMatch && this.stayOpenAfterScript.get(lastMatch);
                        if (match && stayOpen) this.stayOpenAfterScript.set(match, stayOpen);
                        return match;
                    } finally {
                        colorWindowRef.window = outerWindow;
                        colorWindowRef.base = outerBase;
                    }
                };
                lastMatch = matchNextPattern();
                if (lastMatch) out.push(lastMatch);
            }
            if (matched) pass.matched.add(item.id);
            this.applyFireLength(item, matched, out);
            // Only the single-line branch: desktop's multiline completion
            // assigns mKeepFiring before running the script, as this does.
            if (lastMatch && entry.kind !== 'and') {
                this.stayOpenAfterScript.set(lastMatch, {
                    keep: this.keepFiring.get(item.id),
                    setsBefore,
                });
            }
        } finally {
            colorWindowRef.window = previousColorWindow;
            colorWindowRef.base = previousColorBase;
        }
    }

    /**
     * Mudlet's `mKeepFiring`: a fire length ("Keep firing the script for this
     * many more lines, after the trigger or chain has matched") keeps a trigger
     * going once it has matched.
     *
     * Desktop arms it from BOTH arms of `TTrigger::match` — the single-line
     * branch at `src/TTrigger.cpp:995-999`
     * (`if (!mIsMultiline) { if (ret) { conditionMet = true; mKeepFiring =
     * mStayOpen; break; } }`) and the multiline completion at
     * `src/TTrigger.cpp:1016` — and spends it one line at a time at
     * `src/TTrigger.cpp:1083-1090`, where only a childless trigger re-runs its
     * own script; one with children is holding the chain open FOR them.
     *
     * Mudlet Web used to arm it only in the AND branch, so fire length was inert on
     * single-line (OR) triggers even though the editor offers the field in both
     * modes (mudlet-web#61). Sharing the bookkeeping here keeps the two in step.
     */
    private applyFireLength(
        item: TriggerNode,
        matched: boolean,
        out: TriggerMatch[],
    ): void {
        if (matched) {
            // Mudlet's `mKeepFiring = mStayOpen` — an assignment, not a bump, so
            // a match on a trigger whose fire length is zero CLOSES a window
            // setTriggerStayOpen opened. Re-armed on every match, and (like
            // desktop's `!conditionMet` guard below) never spent on the same
            // line the trigger matched on.
            const fireLength = item.fireLength ?? 0;
            if (fireLength > 0) this.keepFiring.set(item.id, { remaining: fireLength });
            else this.keepFiring.delete(item.id);
            return;
        }
        // A COUNT, spent one line at a time as the trigger is reached, as
        // desktop's `mKeepFiring--` is — not a span of line numbers. So a
        // window setTriggerStayOpen opened from an earlier trigger on the same
        // line starts on that line, and the one it lasts past is not reached
        // (mudlet-web#262). Nor is it spent on a line the trigger is never
        // checked on — disabled, or behind a closed chain — so a chain head
        // switched off part-way through its window picks up where it left
        // off when it comes back.
        const keep = this.keepFiring.get(item.id);
        if (!keep) return;
        if (keep.remaining <= 1) this.keepFiring.delete(item.id);
        else this.keepFiring.set(item.id, { remaining: keep.remaining - 1 });
        // Desktop re-runs the script only for a childless trigger
        // (src/TTrigger.cpp:1085); one with children is holding the chain open
        // FOR them, and lets them have this line.
        if (this.hasChildren.has(item.id)) {
            this.pass?.open.add(item.id);
            return;
        }
        // A bare `execute()` on desktop: no capture groups are set, so the
        // script sees `matches` (and `multimatches`) as the empty tables the
        // last fire's clearCaptureGroups left — not the opening line's captures
        // replayed, nor the line standing in for them. Scripts tell the opening
        // line from the follow-up ones by exactly that (issue #292).
        out.push({ trigger: item, captures: [], matchedText: '', captureless: true });
    }

    // ── Unified pass (permanent + temporary, in registration order) ───────────

    /**
     * Mudlet-faithful single pass: walk the one ordered list of permanent and
     * temporary triggers (see the ordering notes on the fields) and, for each
     * node in turn, match + act on it before moving to the next. Permanent
     * matches are handed to `exec` inline (the caller runs the trigger's
     * command/code); temporary triggers fire their own callback. Because a
     * runtime temp sorts after the permanent triggers that existed when it was
     * created, a permanent trigger on a line runs before a temp that also
     * matches it — which is exactly the order Mudlet produces.
     *
     * The processing list is snapshotted up front (like Mudlet's
     * `copyOfNodeList`), so triggers created mid-pass don't fire on the current
     * line, and `inProcessTemp` is saved/restored to stay correct under the
     * re-entrancy a handler can cause via `feedTriggers`.
     */
    process(line: string, isPrompt: boolean, exec: (match: TriggerMatch) => void): void {
        const haystack = withEol(line);
        if (this.orderDirty) this.rebuildOrder();
        const snapshot = this.unified;
        const currentLine = this.lineCounter++;
        const seen = new Set<string>();
        const matches: TriggerMatch[] = [];
        const prev = this.inProcessTemp;
        this.inProcessTemp = true;
        this.processingDepth++;
        // Entries below this index belong to an outer (nested feedTriggers) pass
        // and are already in this pass's snapshot.
        const firstAddedThisPass = this.addedWhileProcessing.length;
        const outerPass = this.pass;
        this.pass = { line: currentLine, active: new Map(), open: new Set(), matched: new Set() };
        try {
            for (const u of snapshot) {
                if (u.kind === 'temp') {
                    // Re-fetch: an earlier handler this pass may have disposed it.
                    const cur = this.temp.get(u.id);
                    if (cur) this.fireTempEntry(u.id, cur, haystack, isPrompt);
                } else {
                    matches.length = 0;
                    this.matchPermEntry(u.perm, haystack, isPrompt, currentLine, seen, matches);
                    this.execMatches(u.perm.item.id, matches, exec);
                }
            }
            // Now the triggers armed during that walk, which the snapshot could
            // not contain. The list grows in front of this loop as they arm
            // more, so each generation gets its shot at the same line — and the
            // budget below is the only thing that ends a lineage that keeps
            // re-creating itself.
            for (let i = firstAddedThisPass; i < this.addedWhileProcessing.length; i++) {
                if (i - firstAddedThisPass >= MAX_SAME_LINE_CREATIONS_PER_LINE) {
                    console.warn(`[TriggerEngine] more than ${MAX_SAME_LINE_CREATIONS_PER_LINE} `
                        + 'triggers were created while processing one line, so the rest are not being offered it');
                    break;
                }
                const added = this.addedWhileProcessing[i];
                if (added === null) continue;
                const sameLine = this.sameLineOf(added);
                if (!sameLine) continue;
                if (sameLine.generation > MAX_SAME_LINE_GENERATIONS) {
                    // The whole lineage goes, so its remaining members are gone
                    // by the time this loop reaches them and it trips only once.
                    this.stopSameLineCreationLoop(sameLine.chainId);
                    continue;
                }
                if (added.kind === 'temp') {
                    const entry = this.temp.get(added.id);
                    // A complex temp trigger is walked as the permanent ones are.
                    if (entry && entry.kind !== 'complex') {
                        this.fireTempEntry(added.id, entry, line, isPrompt);
                        continue;
                    }
                    if (!entry) continue;
                }
                const nodeId = added.kind === 'temp' ? tempParentRef(added.id) : added.id;
                const perm = this.permCompiled.find(e => e.item.id === nodeId);
                if (!perm) continue;
                matches.length = 0;
                this.matchPermEntry(perm, line, isPrompt, currentLine, seen, matches);
                this.execMatches(perm.item.id, matches, exec);
            }
        } finally {
            this.pass = outerPass;
            this.inProcessTemp = prev;
            this.endPass();
        }
    }

    /**
     * Enrol a trigger armed while a line was being processed, so the pass can
     * offer it that line, and put it in a lineage: the one belonging to the
     * trigger whose script armed it, a generation on, or a new one when the
     * script predates the line.
     */
    private registerSameLineCreation(id: number): void {
        if (this.processingDepth === 0) return;
        const entry = this.temp.get(id);
        if (!entry) return;
        entry.sameLine = this.nextSameLineChain();
        this.addedWhileProcessing.push({ kind: 'temp', id });
    }

    /**
     * The same, for a permanent trigger a script created mid-pass. Only ROOT
     * triggers carry a lineage: one sitting in a folder creates on the folder's
     * behalf, and reading the child's own (always empty) lineage instead would
     * start a fresh one every round — which never deepens and so never trips.
     */
    notePermCreated(node: TriggerNode): void {
        if (this.processingDepth === 0) return;
        // The root may be a temp trigger (a permanent child under it); its
        // lineage is then the temp trigger's own when it has one.
        const root = this.rootIdOf(this.allById.get(node.id) ?? node);
        if (!this.lineageOfRoot(root)) this.permSameLine.set(root, this.nextSameLineChain());
        this.addedWhileProcessing.push({ kind: 'perm', id: node.id });
    }

    /** The lineage recorded against a root: a temp trigger's own, or the one
     *  a permanent root was given as something under it was created. */
    private lineageOfRoot(rootId: string): SameLineChain | undefined {
        return this.tempByKey.get(rootId)?.sameLine ?? this.permSameLine.get(rootId);
    }

    /** Join the lineage of the trigger whose script is running, a generation on;
     *  or start one when that script predates the line. */
    private nextSameLineChain(): SameLineChain {
        let chainId = this.currentSameLineChainId;
        if (!chainId) {
            chainId = ++this.lastSameLineChainId;
            this.sameLineChainStarters.set(chainId, this.currentExecutingTriggerName ?? '');
        }
        return { chainId, generation: this.currentSameLineGeneration + 1 };
    }

    /** The lineage of something enrolled for this line, whichever kind it is. */
    private sameLineOf(added: SameLineEntry): SameLineChain | undefined {
        if (added.kind === 'temp') return this.temp.get(added.id)?.sameLine;
        const node = this.allById.get(added.id);
        return node ? this.lineageOfRoot(this.rootIdOf(node)) : undefined;
    }

    /** The root ancestor's id — the node a lineage is recorded against. */
    private rootIdOf(node: TriggerNode): string {
        let cur = node;
        const guard = new Set<string>([cur.id]);
        while (cur.parentId) {
            const parent = this.allById.get(cur.parentId);
            if (!parent || guard.has(parent.id)) break;
            guard.add(parent.id);
            cur = parent;
        }
        return cur.id;
    }

    /** Run everything a compiled trigger fired for on this line, then let a
     *  temporary one's owner know the line is over for it. */
    private execMatches(id: string, matches: TriggerMatch[], exec: (match: TriggerMatch) => void): void {
        for (const first of matches) {
            let m: TriggerMatch | null = first;
            while (m) {
                this.execPerm(m, exec);
                m = this.nextPatternMatch.get(m)?.() ?? null;
            }
        }
        const entry = this.tempByKey.get(id);
        if (!entry?.onLineDone || entry.dead) return;
        const matched = this.pass?.matched.has(id) ?? false;
        if (matched || matches.length > 0) entry.onLineDone(matched);
    }

    /** Run a permanent trigger's script inside its lineage, so what it creates
     *  is enrolled behind it rather than starting a lineage of its own. */
    private execPerm(m: TriggerMatch, exec: (match: TriggerMatch) => void): void {
        const id = m.trigger.id;
        this.runAsTrigger(
            m.trigger.name,
            this.lineageOfRoot(this.rootIdOf(m.trigger)),
            () => exec(m));
        const after = this.stayOpenAfterScript.get(m);
        if (!after) return;
        // The script has already run: a setTriggerStayOpen() it made must not
        // be undone here (TTrigger::match).
        if ((this.stayOpenSets.get(id) ?? 0) !== after.setsBefore) return;
        if (after.keep) this.keepFiring.set(id, after.keep);
        else this.keepFiring.delete(id);
    }

    /**
     * Run `fn` as the script of the trigger named `name`, so anything it arms
     * joins that trigger's lineage rather than starting one of its own.
     */
    runAsTrigger<T>(name: string, sameLine: SameLineChain | undefined, fn: () => T): T {
        const prevName = this.currentExecutingTriggerName;
        const prevChain = this.currentSameLineChainId;
        const prevGeneration = this.currentSameLineGeneration;
        this.currentExecutingTriggerName = name;
        this.currentSameLineChainId = sameLine?.chainId ?? 0;
        this.currentSameLineGeneration = sameLine?.generation ?? 0;
        try {
            return fn();
        } finally {
            this.currentExecutingTriggerName = prevName;
            this.currentSameLineChainId = prevChain;
            this.currentSameLineGeneration = prevGeneration;
        }
    }

    /**
     * End a lineage that keeps arming triggers which match the line being
     * processed. Stopping the pass alone would not do: what it created is still
     * live, so the next line would start with a budget's worth of them and each
     * would spawn a budget's worth again. Only this lineage is disowned — a
     * capture trigger an unrelated script armed on the same line belongs to a
     * lineage of its own and is left alone.
     */
    private stopSameLineCreationLoop(chainId: number): void {
        let stopped = 0;
        for (let i = 0; i < this.addedWhileProcessing.length; i++) {
            const added = this.addedWhileProcessing[i];
            if (added === null) continue;
            if (this.sameLineOf(added)?.chainId !== chainId) continue;
            if (added.kind === 'temp') {
                const entry = this.temp.get(added.id);
                if (!entry) continue;
                // Through the owner as well as the map: what makes a trigger
                // gone to isActive() and to the Lua callback registry is its
                // owner's teardown, not this entry disappearing.
                entry.onStopped?.();
                this.removeTemp(added.id);
            } else {
                // A permanent trigger is switched off rather than removed —
                // there is no removal API for one, and the player's own copy of
                // it has to survive being stopped.
                const node = this.allById.get(added.id);
                if (!node) continue;
                permDisableRef.fn?.(added.id);
            }
            // Nulled rather than spliced out: the loop in process() is walking
            // this list by index, and shifting entries under it would skip a
            // trigger's turn at the line.
            this.addedWhileProcessing[i] = null;
            stopped++;
            this.orderDirty = true;
        }
        this.reportRunaway(this.sameLineChainStarters.get(chainId) ?? '', stopped);
    }

    /** Tell the player, at most once every REPORT interval — a runaway whose
     *  creator outlives the line trips on every matching line, and an unthrottled
     *  report would bury the game text it is trying to explain. */
    private reportRunaway(triggerName: string, stopped: number): void {
        const now = Date.now();
        if (this.lastRunawayReportAt && now - this.lastRunawayReportAt < RUNAWAY_REPORT_INTERVAL_MS) return;
        this.lastRunawayReportAt = now;
        const created = `${stopped} trigger(s) created while processing this line have been stopped: `
            + 'temporary ones removed, permanent ones switched off until the profile is reloaded.';
        const who = triggerName ? `trigger '${triggerName}' (or another trigger it creates)` : 'a trigger (or another trigger it creates)';
        runawayReportRef.fn?.(
            `[ ERROR ] - Trigger processing stopped to prevent a freeze: ${who} keeps creating new `
            + 'triggers that match the line being processed, so that line never finishes. '
            + `${created} Create the trigger once, outside its own script, or give it a pattern `
            + 'that does not match the line it is created on.');
    }

    /** Where the runaway report is printed. ScriptingEngine wires this to the
     *  main console; unset (tests, teardown) the report is dropped. */
    setRunawayReporter(fn: ((text: string) => void) | null): void {
        runawayReportRef.fn = fn;
    }

    /** Paints a trigger's built-in highlight. See {@link setHighlighter}. */
    private highlighter: ((match: TriggerMatch) => void) | null = null;

    /**
     * How a multiline (AND) trigger's highlight is painted. Desktop paints it
     * per CONDITION, on the line each pattern matches and at the moment it
     * matches (the `mIsColorizerTrigger` block every match_* runs before
     * `updateMultistates`), whether or not the state ever completes — the
     * completed fire carries no single match to paint, which is why Mudlet Web
     * painted nothing. ScriptingEngine wires this to the same painter the
     * single-line path uses; the match handed over is the condition's own.
     */
    setHighlighter(fn: ((match: TriggerMatch) => void) | null): void {
        this.highlighter = fn;
    }

    /** How the engine switches off a permanent trigger it stopped. */
    setPermDisabler(fn: ((nodeId: string) => void) | null): void {
        permDisableRef.fn = fn;
    }

    /**
     * Where a pattern that failed to compile is reported. ScriptingEngine wires
     * this to the error log (the Errors tab), tagged with the owning trigger so
     * the row gets a jump-to-source button; unset (tests, teardown) the report
     * is dropped. `source` is absent for temporary triggers, which have no node.
     */
    setCompileErrorReporter(
        fn: ((message: string, source?: { id: string; name: string }) => void) | null,
    ): void {
        compileErrorRef.fn = fn;
    }

    /** Rebuild the merged, path-sorted processing list from the current
     *  permanent entries and temporary triggers. Called lazily from process()
     *  when either source changed. */
    private rebuildOrder(): void {
        const entries: UnifiedEntry[] = [];
        for (const perm of this.permCompiled) {
            entries.push({ kind: 'perm', perm, path: this.permPath(perm.item) });
        }
        for (const [id, t] of this.temp) {
            // A complex one is compiled, and so already in permCompiled.
            if (t.kind !== 'complex') entries.push({ kind: 'temp', id, path: [t.seq] });
        }
        entries.sort((a, b) => comparePath(a.path, b.path));
        this.unified = entries;
        this.orderDirty = false;
    }

    /** The registration-seq path from the root ancestor down to `item`. */
    private permPath(item: TriggerNode): number[] {
        const chain: number[] = [];
        let cur: TriggerNode | undefined = item;
        const guard = new Set<string>();
        while (cur && !guard.has(cur.id)) {
            guard.add(cur.id);
            chain.push(this.seqOf(cur.id));
            cur = cur.parentId ? this.allById.get(cur.parentId) : undefined;
        }
        return chain.reverse();
    }

    /** A node's registration seq: a temp trigger's own, or a permanent one's. */
    private seqOf(id: string): number {
        const temp = this.tempByKey.get(id);
        if (temp) return temp.seq;
        return this.permReg.get(id) ?? 0;
    }

    setLuaEval(fn: ((code: string, line: string) => boolean) | null): void {
        luaEvalRef.fn = fn;
    }

    /**
     * Wire the buffer-aware colour check used by `colorTrigger` patterns. The
     * matcher receives the parsed `(fg, bg)` indices and asks the registered
     * callback whether the line just appended to the main console carries any
     * segment with those colours. ScriptingEngine sets this to delegate to
     * `ScriptingAPI.currentLineMatchesColor`. Passing `null` disables every
     * colour trigger (e.g. during runtime teardown).
     */
    setColorMatcher(fn: ((fg: number, bg: number, window: { start: number; length: number } | null) => { text: string; start: number }[]) | null): void {
        colorMatchRef.fn = fn;
    }

    /** Wire how a stretch of the line in its arrived columns is found where it
     *  is now — see {@link spanNowRef}. */
    setSpanMapper(fn: ((span: CaptureSpan) => CaptureSpan) | null): void {
        spanNowRef.fn = fn;
    }

    destroy(): void {
        for (const entry of this.temp.values()) {
            this.release(entry);
            if (entry.kind === 'regex') entry.re.destroy();
        }
        this.temp.clear();
        this.tempByKey.clear();
        this.orphanedParents.clear();
        this.storeItems = [];
        this.permLoaded = false;
        this.permCompiled = [];
        for (const e of this.cache.values()) {
            for (const re of e.pcreInstances) re.destroy();
        }
        this.cache.clear();
        this.allById.clear();
        this.pass = null;
        this.lineCounter = 0;
        this.andStates.clear();
        this.keepFiring.clear();
        this.filterActiveText.clear();
        this.filterActiveOffset.clear();
        this.filterCaptures.clear();
        this.filterOfferLine.clear();
        this.selfEnabledIds.clear();
        this.hasChildren.clear();
        this.permReg.clear();
        this.unified = [];
        this.regCounter = 1;
        this.orderDirty = true;
    }

    // ── Private helpers ───────────────────────────────────────────────────────

    /**
     * Advance every state an AND trigger has in flight against this line, and
     * report the ones that completed on it.
     *
     * States are a LIST, not one: a trigger whose first condition matches twice
     * before its second ever does has two matches part-way through, and both
     * complete when that second condition finally arrives. Keeping a single
     * state let the newer one overwrite the older, so only one ever fired.
     */
    private processAndTrigger(
        entry: CompiledAndEntry,
        effectiveLine: string,
        isPrompt: boolean,
        effOffset: number,
    ): TriggerMatch[] {
        const cache = entry.lineResultsBusy ? null : (entry.lineResults ??= new Array(entry.conditions.length));
        if (!cache) return this.advanceAndTrigger(entry, effectiveLine, isPrompt, effOffset);
        cache.fill(undefined);
        entry.lineResultsBusy = true;
        try {
            return this.advanceAndTrigger(entry, effectiveLine, isPrompt, effOffset);
        } finally {
            entry.lineResultsBusy = false;
        }
    }

    /** What condition `i` of an AND trigger makes of the line being processed:
     *  tested once per line while {@link processAndTrigger} holds the cache. */
    private andTest(entry: CompiledAndEntry, i: number, line: string, isPrompt: boolean): MatchResult | null {
        const test = entry.conditions[i].test!;
        const cache = entry.lineResultsBusy ? entry.lineResults : undefined;
        if (!cache) return test(line, isPrompt);
        let r = cache[i];
        if (r === undefined) {
            r = test(line, isPrompt);
            cache[i] = r;
        }
        return r;
    }

    /**
     * Desktop's per-line pattern loop for a multiline trigger, run only to
     * decide what its highlight paints (TTrigger::match, multiline branch):
     * patterns are tried in order, and the walk stops at the first one that
     * fails once it is past the furthest condition any state is waiting on.
     * Every pattern that matches on the way is painted then and there — on its
     * own line, before any script, whether or not a state needs it or ever
     * completes. A line spacer counts as a match (match_line_spacer returns
     * true). `highest` is each state's TMatchState::nextCondition, which for a
     * state still counting down a spacer is the spacer itself.
     */
    private paintAndConditions(
        entry: CompiledAndEntry, states: readonly AndState[],
        line: string, isPrompt: boolean, effOffset: number,
    ): void {
        const { item, conditions } = entry;
        let highest = 0;
        for (const state of states) {
            const prev = conditions[state.nextIdx - 1];
            const next = prev && prev.spacer > 0 && state.spacerWait > 0
                ? state.nextIdx - 1 : state.nextIdx;
            if (next > highest) highest = next;
        }
        for (let p = 0; p < conditions.length; p++) {
            let matched = true;
            if (conditions[p].test) {
                const r = this.andTest(entry, p, line, isPrompt);
                matched = r !== null;
                if (r) this.highlighter?.(matchResultToTriggerMatch(item, this.shiftResultSpans(r, effOffset)));
            }
            if (!matched && p >= highest) break;
        }
    }

    private advanceAndTrigger(
        entry: CompiledAndEntry,
        effectiveLine: string,
        isPrompt: boolean,
        effOffset: number,
    ): TriggerMatch[] {
        const { item, conditions } = entry;
        const delta = item.delta ?? 0;
        // A state that has waited longer than the trigger's line delta allows is
        // gone before this line is offered to it. The bound is Mudlet's: a state
        // opened on check S can still complete on checks S..S+delta, so `delta: 0`
        // means every condition has to be met on the one line that opened the
        // state — not "no limit" (TMatchState::newLine is `!(mLineCount > mDelta)`
        // and mLineCount is already 1 on the opening line). Mudlet drops the
        // state at the end of a check, after that check's completion test; doing
        // it here, on entry to the next one, admits exactly the same lines.
        //
        // A CHECK, not a line: newLine() runs inside TTrigger::match, so lines
        // the trigger is not checked on (switched off, chain closed) do not
        // count, and each capture a filter parent hands it does.
        const states: AndState[] = [];
        for (const state of this.andStates.get(item.id) ?? []) {
            if (++state.age <= delta) states.push(state);
        }

        // Painted before any state moves: desktop's highlight belongs to the
        // pattern loop, which reads the states as the line found them.
        if (this.highlighter && item.highlight && isColorizing(item)) {
            this.paintAndConditions(entry, states, effectiveLine, isPrompt, effOffset);
        }

        // The first condition matching always starts a state, however many are
        // already under way — that is what lets two of them complete together.
        const first = conditions[0];
        if (first && first.spacer === 0 && first.test) {
            const opened = this.andTest(entry, 0, effectiveLine, isPrompt);
            if (opened) {
                states.push({
                    nextIdx: 1,
                    age: 0,
                    spacerWait: 0,
                    rows: [andRow(opened)],
                    namedGroups: [opened.namedGroups ?? {}],
                });
            }
        }

        const stillWaiting: AndState[] = [];
        const fired: TriggerMatch[] = [];
        for (const state of states) {
            this.advanceAndState(state, entry, effectiveLine, isPrompt);
            if (state.nextIdx >= conditions.length) fired.push(this.andMatch(item, state));
            else stillWaiting.push(state);
        }
        this.andStates.set(item.id, stillWaiting);
        return fired;
    }

    /** Carry one in-flight state as far through the remaining conditions as this
     *  line takes it. Several can be satisfied by the same line. */
    private advanceAndState(
        state: AndState,
        entry: CompiledAndEntry,
        effectiveLine: string,
        isPrompt: boolean,
    ): void {
        const { conditions } = entry;
        // Still counting down a line spacer: this check is one of its lines.
        if (state.spacerWait > 0 && --state.spacerWait > 0) return;
        while (state.nextIdx < conditions.length) {
            const cond = conditions[state.nextIdx];

            if (cond.spacer > 0) {
                // Line spacer: set the wait and advance, then stop for this check.
                state.spacerWait = cond.spacer;
                this.pushSpacerRow(state);
                state.nextIdx++;
                break;
            }
            if (!cond.test) {
                // A zero-line spacer (or a pattern kind with no matcher) is
                // satisfied by the line it is reached on, matching Mudlet's
                // `mSpacer >= 0` first call (TMatchState.h:68).
                this.pushSpacerRow(state);
                state.nextIdx++;
                continue;
            }
            const result = this.andTest(entry, state.nextIdx, effectiveLine, isPrompt);
            if (!result) break;
            state.rows.push(andRow(result));
            state.namedGroups.push(result.namedGroups ?? {});
            state.nextIdx++;
        }
    }

    /** A line spacer holds a `multimatches` row of its own, as every other
     *  condition does, so the rows after it keep the index of the pattern they
     *  belong to. The row is EMPTY — TTrigger::match_line_spacer pushes an
     *  empty capture list — not one holding an empty string. */
    private pushSpacerRow(state: AndState): void {
        state.rows.push([]);
        state.namedGroups.push({});
    }

    /** The match a completed AND state reports: every line's captures, in order,
     *  as `multimatches`. */
    private andMatch(item: TriggerNode, state: AndState): TriggerMatch {
        const lastNamedGroups = state.namedGroups[state.namedGroups.length - 1] ?? {};
        // Each multimatches row carries the names ITS OWN line defined, which
        // is the point of them being per-row: multimatches[1]["beta"] is nil
        // when only the second line's pattern named a beta. The top-level
        // `namedGroups` stays the last line's, as the flat `matches` table is.
        const rowNames = state.namedGroups.map(n => (n && Object.keys(n).length > 0 ? n : undefined));
        return {
            trigger: item,
            captures: state.rows.flatMap(row => row.slice(1)),
            matchedText: '',
            multimatches: state.rows,
            multiNamedGroups: rowNames.some(Boolean) ? rowNames : undefined,
            namedGroups: Object.keys(lastNamedGroups).length > 0 ? lastNamedGroups : undefined,
        };
    }

    /**
     * Record a chain-head match: let this line through to its children (the
     * fire length keeps it open on later ones — see applyFireLength) and, if
     * the trigger is also a filter, work out what it offers its children on
     * this line and stash that as their effective input.
     */
    private openChain(item: TriggerNode, currentLine: number, result: MatchResult, append = false): void {
        this.pass?.open.add(item.id);
        if (item.isFilter) {
            // Every offering goes to the children, not just the first: desktop
            // calls `filter()` once per entry it decides to pass on, so a parent
            // matching `hit (\w+) for (\d+)` hands them "orc" and then "12". An
            // EMPTY list is meaningful — it means the children get no look at this
            // line at all. See filterOfferings and isChainAccessible.
            // `append`: a later pattern of a match-all trigger, whose offerings
            // follow those of the patterns before it.
            const base = this.getEffectiveOffset(item, currentLine);
            const currentColumns = !!result.positionsInCurrentColumns || this.inCurrentColumns(item, currentLine);
            const offerings = [
                ...(append ? this.filterCaptures.get(item.id) ?? [] : []),
                ...filterOfferings(result)
                    .map(o => ({ text: o.text, offset: base + o.start, currentColumns })),
            ];
            this.filterCaptures.set(item.id, offerings);
            this.filterOfferLine.set(item.id, currentLine);
            this.filterCurrentColumns.set(item.id, offerings[0]?.currentColumns ?? currentColumns);
            if (offerings.length > 0) {
                this.filterActiveText.set(item.id, offerings[0].text);
                this.filterActiveOffset.set(item.id, offerings[0].offset);
            } else {
                this.filterActiveText.delete(item.id);
                this.filterActiveOffset.delete(item.id);
            }
        }
    }

    /**
     * Mudlet `setTriggerStayOpen(name, lines)`: keep the named trigger(s) open
     * for `lines` more lines of input, starting from the line currently being
     * processed. This is transient runtime state — it mutates only the runtime
     * windows, never the persisted `fireLength` on the node, so the trigger's
     * stored definition is untouched and the override expires naturally as
     * input scrolls past.
     *
     * Desktop writes one counter, `mKeepFiring`, and it does two jobs at once
     * (src/TriggerUnit.cpp:455, spent at src/TTrigger.cpp:1083-1093): the
     * trigger FIRES on each of those lines whether or not its pattern is in
     * them, and its children get a look at them. Mudlet Web keeps the same
     * single counter (`keepFiring`, spent in applyFireLength), so both jobs
     * share one span. Arming only the chain left a stay-open trigger silent
     * on the lines it was opened for (upstream Trigger_spec, "large plain-text
     * trigger sets").
     *
     * The count is spent on the lines the trigger is next reached on. When
     * the call comes from the script of a trigger walked BEFORE the target on
     * this line, that includes this line: desktop decrements `mKeepFiring` as
     * soon as the walk reaches the target, so `setTriggerStayOpen(t, 2)` covers
     * this line and the next — not this line and two more (mudlet-web#262).
     * When the target has already been walked past (it sorts earlier, or the
     * call came from outside a pass), the window is the next `lines` lines.
     *
     * Negative counts clamp to 0, which closes the window. `ids` are resolved
     * by name by the caller.
     */
    setStayOpen(ids: string[], lines: number): void {
        const count = Math.max(0, Math.trunc(lines));
        for (const id of ids) {
            this.stayOpenSets.set(id, (this.stayOpenSets.get(id) ?? 0) + 1);
            // No match to replay: the trigger may never have matched at all, and
            // one opened this way is being fired by the caller, not by its own
            // pattern. applyFireLength fires it with nothing captured.
            if (count > 0) this.keepFiring.set(id, { remaining: count });
            else this.keepFiring.delete(id);
        }
    }

    /**
     * Mudlet `setTriggerStayOpen(name, lines)` for a TEMPORARY trigger, which is
     * addressed by the string form of its id — startTempTrigger names every temp
     * after its own id, and setTriggerStayOpen searches the same name table the
     * permanent ones live in. Returns whether anything answered to the name.
     *
     * The counter it sets is `mKeepFiring`: the trigger fires on that many more
     * lines whether or not its pattern is in them. That is a different thing
     * from the chain window {@link setStayOpen} writes, which only decides
     * whether a trigger's CHILDREN get a look at the line.
     */
    setTempStayOpen(name: string, lines: number): boolean {
        let found = false;
        for (const entry of this.temp.values()) {
            if (entry.name !== name) continue;
            // A complex one keeps its window where a permanent trigger does.
            if (entry.kind === 'complex') this.setStayOpen([entry.key], lines);
            else {
                entry.keepFiring = Math.max(0, Math.trunc(lines));
                entry.stayOpenSets = (entry.stayOpenSets ?? 0) + 1;
            }
            found = true;
        }
        return found;
    }

    /**
     * The line `item` matches against: the offering of the innermost filter
     * ancestor that matched THIS line, or the whole line when no filter is
     * standing in front of it. See activeFilterId.
     */
    private getEffectiveLine(item: TriggerNode, originalLine: string, currentLine: number): string {
        const filterId = this.activeFilterId(item, currentLine);
        if (filterId === null) return originalLine;
        return this.filterActiveText.get(filterId) ?? originalLine;
    }

    /** Whether `item` is offered a filter's capture in the line's current
     *  columns this line — see {@link filterCurrentColumns}. */
    private inCurrentColumns(item: TriggerNode, currentLine: number): boolean {
        const filterId = this.activeFilterId(item, currentLine);
        return filterId !== null && this.filterCurrentColumns.get(filterId) === true;
    }

    /** See {@link spanNowRef}. */
    private spanNow(span: CaptureSpan): CaptureSpan {
        return spanNowRef.fn ? spanNowRef.fn(span) : span;
    }

    /** The offset within the ORIGINAL line at which `item`'s effective (filtered)
     *  input begins — 0 unless a filter ancestor is standing in front of it on
     *  this line. Mirrors getEffectiveLine. */
    private getEffectiveOffset(item: TriggerNode, currentLine: number): number {
        const filterId = this.activeFilterId(item, currentLine);
        if (filterId === null) return 0;
        return this.filterActiveOffset.get(filterId) ?? 0;
    }

    /** Return a copy of `r` with every span (matchStart, captureSpans, namedSpans)
     *  shifted by `offset` — used to re-base a filtered descendant's spans onto
     *  the original line so selectCaptureGroup/selectString hit the right column.
     *  Zero-length (unmatched-group) placeholders keep length 0. */
    private shiftResultSpans(r: MatchResult, offset: number): MatchResult {
        if (!offset) return r;
        return {
            ...r,
            matchStart: r.matchStart !== undefined ? r.matchStart + offset : undefined,
            captureSpans: r.captureSpans?.map(s => ({ start: s.start + offset, length: s.length })),
            namedSpans: r.namedSpans
                ? Object.fromEntries(Object.entries(r.namedSpans).map(([k, s]) => [k, { start: s.start + offset, length: s.length }]))
                : undefined,
        };
    }

    /**
     * Whether desktop's recursive walk would hand `item` this line at all: every
     * ancestor was active when the walk reached it, and every patterned one let
     * the line through (it matched, or is spending its fire length on it).
     * Pattern-less ancestors (pure folders) let every line through. This
     * applies regardless of whether the ancestor is a folder or a leaf with its
     * own script — Mudlet treats any patterned trigger with children as a chain
     * head.
     *
     * Both facts come from {@link PassState}, as the walk recorded them on its
     * way past the ancestor, not from the ancestor's state now: a script that
     * disables its own chain head or folder leaves the remaining children with
     * the line, as desktop's children loop is already under way.
     */
    private isChainAccessible(item: TriggerNode, currentLine: number): boolean {
        const pass = this.pass;
        if (!pass) return false;
        let parentId = item.parentId;
        while (parentId) {
            const parent = this.allById.get(parentId);
            // A freed temp parent took its subtree with it (desktop deletes the
            // children with the parent); what is left in the store until its
            // owner removes it is reached by nothing.
            if (!parent) return !isTempParentRef(parentId);
            let active = pass.active.get(parentId);
            if (active === undefined) {
                // Not walked (a pattern-less folder): its match() runs as its
                // first descendant is reached, which is now.
                active = this.isSelfEnabled(parentId);
                pass.active.set(parentId, active);
            }
            if (!active) return false;
            if (parent.patterns && parent.patterns.length > 0 && !pass.open.has(parentId)) return false;
            // A filter that matched this line but had nothing to hand down keeps
            // its children out of it. Desktop reaches a filter's children only
            // through `filter()` (the children loop at src/TTrigger.cpp:1072 is
            // guarded by `!mFilterTrigger`), and the regex path does not call it
            // when the pattern has no capture groups (mudlet-web#157).
            if (parent.isFilter
                && this.filterOfferLine.get(parentId) === currentLine
                && (this.filterCaptures.get(parentId)?.length ?? 0) === 0) return false;
            parentId = parent.parentId;
        }
        return true;
    }

    private computeDepth(item: TriggerNode): number {
        let depth = 0;
        let parentId = item.parentId;
        while (parentId) {
            const parent = this.allById.get(parentId);
            if (!parent) break;
            depth++;
            parentId = parent.parentId;
        }
        return depth;
    }
}
