import { flushSync } from 'react-dom';
import { videoStreamUrl } from '../ui/video/VideoManager';
import type {MudSession, ScriptLogSource, ScriptLogSourceKind} from '../mud/MudSession';
import type { LogFormat } from '../logging/SessionLogger';
import { MAP_WIDGET_ID } from '../ui/windows/types';
import { qtKeyToDomCode, qtModifiersToList } from '../mud/keybindings/qtKeys';
import { splitSentCommands } from '../mud/commandSplit';
import type {AliasEngine, AliasNode} from '../mud/aliases/AliasEngine';
import {TriggerEngine, colorPatternProblem, highlightColor, highlightTargets, perlPatternError, type TriggerNode} from '../mud/triggers/TriggerEngine';
import type {TimerEngine} from '../mud/timers/TimerEngine';
import type {KeyEngine, KeyNode} from '../mud/keybindings/KeyEngine';
import {findReservedKeybindings, reservedKeyNote} from '../mud/keybindings/browserReservedKeys';
import type {ButtonNode, ProfileSettings, ScriptNode, TimerNode} from '../storage/schema';
import {buildEffectivelyEnabledIds, isColorizing, isEffectivelyEnabled, isTempParentRef, tempParentRef, tempRefId, tempRootOf} from '../storage/schema';
import {MAIN_CONSOLE_BUFFER_SIZE} from '../mud/text/Console';
import {useAppStore, connectionUrl, selectProfileField} from '../storage';
import {isPackageRemovable} from '../import/defaultPackages';
import {saveProfileData} from '../storage/profileVfsData';
import type {BufferSegment, FormatColor, FormatStateSnapshot} from '../mud/text/FormatState';
import {AnsiAwareBuffer, computeTrailingState} from '../mud/text/FormatState';
import {HyperlinkPresetRegistry} from '../mud/text/hyperlinkConfig';
import {HyperlinkVisibilityController} from '../mud/text/hyperlinkVisibility';
import type {MspCommand, MxpLink} from '../mud/protocol';
import {MxpParser, splitMxpResultLines, type MxpLineEnd} from '../mud/protocol';
import {ScriptingAPI, type InstallOutcome} from './ScriptingAPI';
import { KNOWN_ITEM_TYPES, type EngineHost, type TempComplexTriggerSpec } from './EngineHost';
import { ItemIdSequence } from '../mud/ItemIdSequence';
import {formatClosedCaption, type MediaCaptionInfo} from '../ui/sound/closedCaption';
import type {PlayMusicOptions} from '../ui/sound/SoundManager';
import {canonicalMediaDirection} from '../ui/sound/mediaDirection';

/** The fields every tree node (alias/trigger/timer/key/button/script) shares —
 *  enough for the tree-walking APIs (ancestors/findItems/isAncestorsActive/
 *  getProfileStats). `patterns` is trigger-only and optional. */
type BaseTreeNode = {
    id: string;
    name: string;
    enabled: boolean;
    isGroup: boolean;
    parentId: string | null;
    packageName?: string;
    patterns?: unknown[];
};

/** The temporary half of one kind's tree, as ScriptingEngine's lookups read
 *  it (see ScriptingEngine.tempTree). Ids are the ones scripts were handed. */
interface TempTree {
    /** In the tree and not killed (pendingDeletion false). */
    hasLive(id: number): boolean;
    /** Live, switched on and able to run — isActive(). */
    isActive(id: number): boolean;
    /** A live item's name, or null. */
    name(id: number): string | null;
    /** Live ids, ascending, whose name passes `test`. */
    liveIds(test: (name: string) => boolean): number[];
    /** The newest item carrying `name`; a killed one too when asked. */
    newestByName(name: string, includeDead: boolean): number | null;
}

/**
 * The item a `perm*(name, parent, …)` call should hang its new item under, or
 * null when nothing carries that name.
 *
 * Two things this does NOT do, both deliberate:
 *
 * - It does not require a *group*. Mudlet looks the parent up with
 *   `findTrigger`/`findFirstAlias`/`findFirstTimer`/`findFirstKey`, none of
 *   which care whether the item is a folder — and a plain trigger with children
 *   is an ordinary arrangement, since that is what makes it a filter for them.
 * - It takes the NEWEST namesake, not the oldest. Those lookups go through a
 *   `QMultiHash`, which answers with the most recently registered value for a
 *   key, so two same-named parents collect children in the order the specs
 *   expect: a child created after the second parent lands under that one.
 *   (`createPermScript` is the exception and resolves its own — see there.)
 */
function permParentId(items: readonly BaseTreeNode[], parent: string): string | null {
    for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].name === parent) return items[i].id;
    }
    return null;
}

/**
 * The package a perm* item joins by being created under `parentId`. Every node
 * of an installed package or module carries its name, and that tag is what
 * syncModuleToFile writes back — so an item a script adds inside a module's
 * group has to carry it too, or enableModuleSync never saves it to the module
 * file the way Mudlet does.
 */
function inheritedPackage(items: readonly BaseTreeNode[], parentId: string | null): { packageName?: string } {
    if (parentId === null) return {};
    const packageName = items.find(n => n.id === parentId)?.packageName;
    return packageName ? { packageName } : {};
}
import {LuaRuntime} from './lua/LuaRuntime';
import {LuaBytes} from './lua/byteArmor';
import type {IScriptingRuntime, LuaGlobalEntry, ScriptHandlerEntry, VariableEdit} from './IScriptingRuntime';
import {ProfileVFS} from './vfs/ProfileVFS';
import {rewriteVfsUrlsInCss} from './vfs/cssRewrite';
import {rewriteVfsUrlsInHtml} from './vfs/htmlRewrite';
import {MapOpenNotifier} from './MapOpenNotifier';
import {installPackageFonts, refreshPackageFonts} from '../import/packageFonts';
import {installPackageFromBytes, moduleXmlAbsolutePath, packageConfigSource, prepareModuleInstallFromVfsPath, preparePackageInstall, profileKeepsItsOwnDataIn, reloadModuleFromVfs, uninstallPackageFiles} from '../import/packageInstaller';
import type {MudletImportResult} from '../import/mudletXmlImport';
import {clientGuiDeclinesBaseUi, clientGuiDeclinesUpgrade, clientGuiPackageName, downloadFromUrl, filenameFromUrl, isClientGuiRedelivery, parseClientGuiPayload, parseClientMapPayload} from '../import/remotePackageInstall';
import {ensureDefaultPackages} from '../import/defaultPackages';
import {serializeMudletXml, type SerializeInput} from '../import/mudletXmlExport';
import {desktopProfileFileUpdates, isMudletProfileVfs, linkedConnectionFilesChanged, readNewestParseableXml} from '../import/mudletLink';
import {buildLinkedWriteback, mudletTimestamp} from '../import/mudletWriteback';
import {buildHostBaseXml, RETAINED_HOST_PATH, LEGACY_RETAINED_HOST_PATH} from '../import/mudletProfileExport';
import {describeThrown} from '../utils/describeThrown';
import {inactiveButtons} from '../ui/buttons/inactiveButtons';

// Linked-profile write-back. serializeMudletXml now emits Mudlet's exact format
// (node flags as attributes, correct child elements/order — matched to Mudlet's
// XMLexport.cpp and verified against real saves), and the folder backend truncates
// on overwrite, so writes are clean and Mudlet-loadable. The parseable-save
// fallback means a residual mismatch can't brick the profile either.
const LINKED_WRITEBACK_ENABLED = true;

/** The document `saveProfile` starts from when the profile has no Mudlet save to
 *  base on. Mudlet's own version stamp, and an empty `<Host>` for
 *  applyProfileSettingsToHost to fill in — Mudlet refuses a save with no
 *  HostPackage in it. */
const EMPTY_PROFILE_XML =
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<MudletPackage version="1.001"><HostPackage><Host></Host></HostPackage></MudletPackage>';
import type {PackageManifest} from '../storage/schema';
import {DEFAULT_CMD_LINE_HOST, type CmdLineHost} from '../ui/cmdline/subCommandLine';
import {packagesOfCaller, type CallerFrame} from './packagesOfCaller';
import {declaresMobile} from '../ui/PackageUi';

/** Mirrors `debugMspEnabled` in MudClient.ts — same `mudlet.debugMsp`
 *  localStorage gate, duplicated here because the engine and the client
 *  don't share a debug-flags module. Toggle in the browser console:
 *  `localStorage.setItem('mudlet.debugMsp', '1')`. */
/** A `Client.GUI` offer the profile has taken up. */
interface GuiOffer {
    url: string;
    version: string;
    /** The download's file name, which is what tells two offers of the same
     *  package from offers of two packages. */
    fileName: string;
    /** `{"upgrade": false}`: install it only when it is missing. */
    upgradeDeclined: boolean;
    /** Called once the offer is dealt with, whichever way it went. */
    settle: () => void;
}

/** A Client.Media.Play still fetching its file, and what Updates sent
 *  meanwhile changed about it. */
class PendingGmcpPlay {
    private volume?: number;
    private placed = false;
    private pan?: number;
    private direction?: string;

    constructor(
        readonly kind: 'sound' | 'music',
        readonly name: string,
        readonly key: string | undefined,
        readonly tag: string | undefined,
    ) {}

    apply(change: { volume?: number; pan?: number; direction?: string }): void {
        if (change.volume !== undefined) this.volume = change.volume;
        if (this.kind === 'sound' && (change.pan !== undefined || change.direction)) {
            // A new direction takes over from a pan given earlier, as on a playing sound.
            this.placed = true;
            this.pan = change.pan;
            if (change.direction) this.direction = change.direction;
        }
    }

    applyTo(opts: { volume?: number; pan?: number; direction?: string }): void {
        if (this.volume !== undefined) opts.volume = this.volume;
        if (this.placed) {
            opts.pan = this.pan;
            if (this.direction) opts.direction = this.direction;
        }
    }
}

/** Whether an Update's selection picks out a play still downloading: a name
 *  matches as for a playing source (whole, or by its bare file name), and a
 *  key or tag must be the play's own. */
function pendingPlayMatches(
    pending: PendingGmcpPlay,
    filter: { name?: string; key?: string; tag?: string; kinds: readonly ('sound' | 'music')[] },
): boolean {
    if (!filter.kinds.includes(pending.kind)) return false;
    const bare = (path: string) => path.split(/[\\/]/).pop() || path;
    if (filter.name && pending.name !== filter.name && bare(pending.name) !== bare(filter.name)) return false;
    if (filter.key && pending.key !== filter.key) return false;
    if (filter.tag && pending.tag !== filter.tag) return false;
    return true;
}

function debugMspEnabled(): boolean {
    try {
        return typeof localStorage !== 'undefined' && localStorage.getItem('mudlet.debugMsp') === '1';
    } catch {
        return false;
    }
}

/** A media file-name wildcard (`*` any run, `?` one character) as a whole-name
 *  RegExp, the way Mudlet's TMedia matches one against a directory listing. */
function globToRegExp(glob: string): RegExp {
    const body = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${body}$`);
}

/** Incoming GMCP paths whose bodies are secrets, so `mudlet.debugGmcp` logs
 *  only their size: `Char.Login.Token` is a bearer token, and some games echo
 *  `Char.Login.Credentials` back with the pair still in it. Lowercased — GMCP
 *  module casing varies between servers. */
const SECRET_GMCP_PATHS = new Set([
    'char.login.token',
    'char.login.credentials',
]);

/** `mudlet.debugGmcp` — log each incoming GMCP message's path + truncated body,
 *  so we can see exactly which modules a server drives (e.g. whether audio
 *  arrives over `Client.Media.*` GMCP or MSP tags). */
function debugGmcpEnabled(): boolean {
    try {
        return typeof localStorage !== 'undefined' && localStorage.getItem('mudlet.debugGmcp') === '1';
    } catch {
        return false;
    }
}

// Lua chunks loaded with `loadstring(code, "@" .. name)` produce errors as
// `<name>:LINE: msg` (the `@` tells Lua to treat the name as a source file —
// no `[string "..."]` wrapping). Without `@` the format is `[string "<name>"]:LINE: msg`.
// We accept both by matching the first `:DIGITS: ` (trailing space ensures we
// hit the line/message separator, not a digit run inside the name).
const LUA_LINE_RE = /:(\d+):\s/;
function parseLuaErrorLine(msg: string): number | undefined {
    const m = LUA_LINE_RE.exec(msg);
    if (!m) return undefined;
    const n = parseInt(m[1], 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
}

function formatErrorPrefix(kind: ScriptLogSourceKind, name: string): string {
    switch (kind) {
        case 'script':
        case 'alias':
            return name;
        case 'trigger': return `trigger "${name}"`;
        case 'timer':   return `timer "${name}"`;
        case 'key':     return `key "${name}"`;
        case 'button':  return `button "${name}"`;
    }
}

/**
 * Mudlet's chunk name for each kind of item's code — "Trigger: %1" in
 * TTrigger::compileScript, and likewise TAlias, TTimer, TKey and TAction
 * ("Button: %1"). Lua then reports an error in it as
 * `[string "Trigger: name"]:LINE: msg`, which is what scripts that parse their
 * own errors, or look up their own name via debug.getinfo, expect.
 */
const ITEM_CHUNK_PREFIX = {
    trigger: 'Trigger',
    alias: 'Alias',
    timer: 'Timer',
    key: 'Key',
    button: 'Button',
} as const;
type CodeItemKind = keyof typeof ITEM_CHUNK_PREFIX;

/** A failed write's reason the way QFile::errorString() gives it — the C
 *  library's own wording — rather than the file system's "ENOENT: ..., open
 *  '<path>'", which repeats the path the caller already names. */
function whyAFileCannotBeWritten(err: unknown): string {
    const code = (err as { code?: unknown } | null)?.code;
    switch (code) {
        case 'ENOENT': return 'No such file or directory';
        case 'ENOTDIR': return 'Not a directory';
        case 'EISDIR': return 'Is a directory';
        case 'EACCES': case 'EPERM': return 'Permission denied';
        case 'ENOSPC': return 'No space left on device';
        default: return describeThrown(err);
    }
}

function itemChunkName(kind: CodeItemKind, name: string): string {
    return `${ITEM_CHUNK_PREFIX[kind]}: ${name}`;
}

/**
 * The error compiling an item's code gives, compiled as desktop compiles it: as
 * the body of a function (`function Trigger5() <code>\nend`,
 * TTrigger::compileScript) under the chunk name it runs with. The body starts
 * on the wrapper's first line, so line numbers are the code's own; and what a
 * function body may not hold — a top-level `...` — fails here as it does there.
 * Null when it compiles, or when the runtime cannot say.
 */
function itemSyntaxError(rt: IScriptingRuntime | null | undefined, code: string, chunkName: string): string | null {
    return rt?.syntaxError?.(`function __mudlet_item() ${code}\nend`, chunkName) ?? null;
}

/** TAlias::compileRegex's complaint about a pattern PCRE rejects, as plain
 *  text, or null when it compiles. An empty pattern is not compiled at all. */
function aliasPatternError(pattern: string | undefined): string | null {
    if (!pattern) return null;
    const reason = perlPatternError(pattern);
    return reason === null ? null : `Error: in "Pattern:", faulty regular expression, reason: "${reason}".`;
}

/** What the compile check needs of an item — see ScriptingEngine.cannotCompile. */
type CompilableItem = {
    id: string;
    name: string;
    code?: string;
    language?: string;
    patterns?: readonly { type: string; text: string }[];
};

// Some MUDs send lines that carry only ANSI colour codes (no visible text) between
// real output lines — an artifact of how they format their output.  Filtering them
// removes unintended blank lines, but also removes intentional spacing in MUDs that
// use ANSI-only lines deliberately.  Toggle this flag per preference.
const FILTER_ANSI_ONLY_LINES = true;

// Mudlet-style INFO prefix used by postMessage(): yellow "[ INFO ]" then a green body.
// See Mudlet's ctelnet.cpp / Host.cpp where strings like "[ INFO ]  - " are passed to
// postMessage(); the two-space-dash separator is part of Mudlet's convention.
function mudletInfo(message: string): string {
    return `\x1b[33m[ INFO ]\x1b[32m  - ${message}\x1b[0m`;
}

// Mudlet-style WARN prefix: yellow "[ WARN ]" then a yellow body. Used for advisory
// notices (e.g. browser-reserved keybindings) that aren't script errors.
function mudletWarn(message: string): string {
    return `\x1b[33m[ WARN ]  - ${message}\x1b[0m`;
}

// Mudlet colours a postMessage() line off the "[ PREFIX ] -" it starts with, printing
// the prefix in one colour and the body in another (cTelnet::postMessage,
// src/ctelnet.cpp:4453-4520). These are its exact RGB pairs for the prefixes this
// client posts; anything unrecognised is passed through uncoloured.
const POST_MESSAGE_COLOURS: Record<string, [prefix: string, body: string]> = {
    ERROR: ['255;0;0',    '255;255;50'],
    LUA:   ['80;160;255', '50;200;50'],
    WARN:  ['0;150;190',  '190;150;0'],
    ALERT: ['190;100;50', '190;190;50'],
    INFO:  ['0;150;190',  '0;160;0'],
    OK:    ['0;160;0',    '190;100;50'],
};

/** Render a Mudlet `postMessage()` string — one already carrying its
 *  `"[ PREFIX ]  - body"` form — with Mudlet's own two-tone colouring. */
function mudletPostMessage(message: string): string {
    const m = /^(\[\s*([A-Z]+)\s*\]\s*-\s*)([\s\S]*)$/.exec(message);
    const colours = m ? POST_MESSAGE_COLOURS[m[2]] : undefined;
    if (!m || !colours) return message;
    return `\x1b[38;2;${colours[0]}m${m[1]}\x1b[38;2;${colours[1]}m${m[3]}\x1b[0m`;
}

/** Mudlet `permKey` modifier int → KeyNode.modifiers string array. The values
 *  are Qt::KeyboardModifier's real bits (Shift 0x02000000, Control 0x04000000,
 *  …) — the same ones `mudlet.keymodifier` publishes and tempKey already went
 *  through, so this shares that conversion. -1 (or anything <0) means "no
 *  modifier", which is what the permGroup overload passes. */
function modifiersFromMudletInt(modifier: number): string[] {
    if (!Number.isFinite(modifier) || modifier < 0) return [];
    return qtModifiersToList(modifier);
}

/** Mudlet's permKey takes a Qt::Key int (or a DOM code string, passed
 *  through as the KeyNode.key — KeyEngine compares against
 *  `KeyboardEvent.code`). Translated the way tempKey and the XML import do
 *  it, Keypad modifier included, so Alt+Up, Home, Ctrl+/ and Keypad+8 all
 *  land on a key the engine can match; only letters, digits and F-keys used
 *  to. A Qt key with no DOM code gives '': the binding is then bound by
 *  its Qt key alone, which a printable character (Key_Eacute) still is. */
function keyCodeFromMudletKey(key: string | number, modifier: number): string {
    if (typeof key === 'string') return key;
    if (!Number.isFinite(key)) return '';
    const mapped = qtKeyToDomCode(Number(key), modifier < 0 ? 0 : modifier);
    return /^[A-Za-z]/.test(mapped) ? mapped : '';
}

/** Mudlet `tempButtonToolbar` location int → ButtonLocation. */
const BUTTON_LOCATIONS = ['top', 'bottom', 'left', 'right', 'floating'] as const;

/**
 * The settings Mudlet raises `sysSettingChanged(key, boolean)` for — and the
 * only ones: Host::raiseSettingChangedEvent's callers plus MudletMedia's two
 * mute gates. Each names the getConfig key, where the profile keeps it (a
 * ProfileSettings field of its own, or ScriptingAPI's `config` bag) and the
 * value getConfig answers while it is unset.
 */
const REPORTED_SETTINGS: readonly { key: string; inBag: boolean; default: boolean }[] = [
    { key: 'compactInputLine',      inBag: true,  default: false },
    { key: 'mapperPanelVisible',    inBag: false, default: true },
    { key: 'enableClosedCaption',   inBag: true,  default: false },
    { key: 'advertiseScreenReader', inBag: true,  default: false },
    { key: 'announceIncomingText',  inBag: true,  default: true },
    { key: 'accessibleLabels',      inBag: true,  default: false },
    { key: 'muteMediaAPI',          inBag: true,  default: false },
    { key: 'muteMediaGame',         inBag: true,  default: false },
];

/** The {@link REPORTED_SETTINGS} values one profile snapshot holds, in order. */
function reportedSettingValues(profile: Record<string, unknown>): boolean[] {
    const bag = (profile.config ?? {}) as Record<string, unknown>;
    return REPORTED_SETTINGS.map(({ key, inBag, default: fallback }) => {
        const v = inBag ? bag[key] : profile[key];
        if (v === undefined || v === null) return fallback;
        if (typeof v === 'string') return !/^(false|0|no|off)$/i.test(v.trim());
        return !!v;
    });
}

/**
 * Compare the slice of nodes tagged with `pkgName` between two arrays. Returns
 * true if any tagged node was added, removed, or replaced (Zustand mutators
 * always produce new node references for changed items, so reference equality
 * is sufficient).
 */
/**
 * Effective load priority of a node: looks up the owning module's priority,
 * defaulting to 0 for profile-owned nodes (no `packageName`) and for tagged
 * nodes whose package isn't in the priority map (e.g. plain non-module
 * packages, which Mudlet treats as priority 0).
 */
/** QString's operator<: UTF-16 code units, no locale — which is also what
 *  JavaScript's own string comparison does. */
function compareCodeUnits(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/** Desktop's load order for modules of equal priority: by name, as they come
 *  out of Host::mInstalledModules. 0 when either node is the profile's own. */
function moduleNameOrder(a: { packageName?: string }, b: { packageName?: string }, priorityMap: Map<string, number>): number {
    const am = a.packageName && priorityMap.has(a.packageName) ? a.packageName : null;
    const bm = b.packageName && priorityMap.has(b.packageName) ? b.packageName : null;
    if (am === null || bm === null) return 0;
    return compareCodeUnits(am, bm);
}

function priorityFor(node: { packageName?: string }, priorityMap: Map<string, number>): number {
    if (!node.packageName) return 0;
    return priorityMap.get(node.packageName) ?? 0;
}

function hasTaggedSliceChanged<T extends { id: string; packageName?: string }>(
    pkgName: string,
    next: T[] | undefined,
    prev: T[] | undefined,
): boolean {
    if (next === prev) return false;
    const a = (prev ?? []).filter(n => n.packageName === pkgName);
    const b = (next ?? []).filter(n => n.packageName === pkgName);
    if (a.length !== b.length) return true;
    const byId = new Map(a.map(n => [n.id, n]));
    for (const n of b) {
        const old = byId.get(n.id);
        if (old !== n) return true;
    }
    return false;
}

export class ScriptingEngine implements EngineHost {
    private runtimes: { lua: IScriptingRuntime | null } = { lua: null };
    private readonly unsubs: (() => void)[] = [];
    private readonly api: ScriptingAPI;
    private promptPending = false;
    // Persistent SGR state at the end of the last MUD-typed line, so colors
    // carry across line breaks (and across WebSocket frames) the way Mudlet's
    // TBuffer does. Polish MUDs like Arkadia colour a header line and let
    // subsequent lines inherit that colour until the next SGR — without a
    // persistent carry, a blank line or frame boundary drops the colour.
    private mudCarryState: FormatStateSnapshot | undefined = undefined;
    /** The game's line still being written: the last visual line of a line
     *  whose newline a `<NOBR>` had ignored, or the unfinished line text fed
     *  locally carries on — TBuffer's mMudLine. The next MUD line is appended
     *  to it before its triggers run. */
    private openMudLine: { buffer: AnsiAwareBuffer; plain: string } | null = null;
    // The protocols negotiated on the live connection, by the name Mudlet
    // gives them in sysProtocolEnabled/sysProtocolDisabled. The negotiator
    // announces each one coming and going; this set is what the symmetric
    // disabled sweep on disconnect works from, since a socket that drops takes
    // every negotiated protocol with it without any WONT/DONT arriving.
    private readonly enabledProtocols = new Set<string>();
    /** True once MXP (telnet option 91) has been negotiated on the live
     *  connection. Gates in-band MXP markup parsing in processFlushBatch so
     *  non-MXP MUDs (where `<grin>` is literal text) are untouched. Reset on
     *  connect/disconnect. */
    private mxpActive = false;
    /** Mudlet's Host::mForceMXPProcessorOn — setConfig("specialForceMXPProcessorOn")
     *  runs the in-band parser without an option-91 handshake, which is how a
     *  script can drive MXP markup through feedTriggers on a profile that never
     *  negotiated it. Does NOT enable the handshake replies. */
    forceMxpProcessorOn = false;
    /** cTelnet's `enableMXP`: the game switched MXP on (WILL, DO or a bare
     *  subnegotiation) or it was auto-enabled, and has not turned it off. */
    private telnetMxpEnabled = false;
    /** cTelnet's `mMxpAutoEnabled`: MXP is on because the auto-detect turned it
     *  on, so the game switching it on properly starts it afresh in open mode. */
    private mxpAutoEnabled = false;
    /** Mudlet's TMxpClient::mMxpEvents — element uses the parser has read but
     *  not yet published, drained at the end of processFlushBatch. */
    private readonly mxpEventQueue: {
        name: string;
        attrs: Record<string, string>;
        body?: { text: string; actions: string[] };
    }[] = [];

    /** Per-session OSC 8 preset registry (`preset:NAME` definitions). Shared
     *  between the MXP parser and the plain-ANSI render path so a preset defined
     *  in either mode resolves in both. */
    private readonly osc8Presets = new HyperlinkPresetRegistry();
    /** Drives expire-on-event OSC 8 visibility links (conceal on the next user
     *  input / prompt / output after they're clicked) within the live output. */
    private readonly visibility = new HyperlinkVisibilityController(
        () => (typeof document !== 'undefined' ? document : null),
    );
    /** Per-session MXP parser. The send callback carries the in-band
     *  `<SUPPORTS>`/`<VERSION>` answers; `api` is read lazily at call time so
     *  this initializer is safe before the constructor body runs. */
    private readonly mxp = new MxpParser({
        // sendData, not send: an answer is a protocol string, not a player
        // command — it must never echo, and it must never be chopped up by
        // whatever the profile happens to use as a command separator.
        //
        // Sent whenever the parser has read the tag, however MXP came on: a
        // game that sends <VERSION> is asking, and it is asking in MXP, so it
        // is speaking MXP whether or not it negotiated option 91. Mudlet
        // answers on the same terms. Gating this on the handshake meant a
        // game that skips negotiation — the very reason the in-band detector
        // exists — never learned what this client supports, and so kept its
        // markup to itself.
        send: (raw) => { this.api.sendData(raw); },
        presets: this.osc8Presets,
        // <HR> draws its rule as wide as the main window wraps.
        wrapWidth: () => this.api.getWindowWrap('main'),
        // Mudlet publishes every use of a server-defined element as
        // `mxp.<element>` and raises an event of the same name — queued, and
        // raised once the batch's text has been through the triggers.
        onElementEvent: (name, attrs, body) => {
            this.mxpEventQueue.push({ name, attrs, body });
        },
        // <FRAME> is carried out as the tag is read, so a refusal — a name
        // that is not a plain word, or a frame that is not open to act on —
        // can put the tag back into the line it came from.
        onFrame: (frame) => this.api.mxpFrame(frame.name, frame.attrs, frame.dest),
        // A <DEST> naming a frame that is not open leaves its text in the line.
        hasFrame: (name) => this.api.mxpHasFrame(name),
    });
    private vfs: ProfileVFS | null = null;
    private readonly runtimeReady: Promise<IScriptingRuntime>;
    // Resolves once the initial load pass has finished — scripts/aliases/timers/
    // keys applied, triggers compiled (PCRE wasm ready and patterns applied),
    // and sysLoadEvent fired. The auto-connect path awaits this so the socket
    // isn't dialed until every script handler and trigger is in place — matching
    // Mudlet, where a profile loads before it connects. Resolves on every load
    // path including failures so a connect never hangs waiting on it.
    private readonly scriptsLoaded: Promise<void>;
    private resolveScriptsLoaded!: () => void;
    // True once the initial load pass has finished. Until then, every connect
    // request (auto-connect on open, or a script calling connect()/
    // connectToServer() during load) is held in pendingConnectUrl and dialed
    // when the load completes — last request wins, so exactly one socket opens.
    private scriptsLoadComplete = false;
    private pendingConnectUrl: string | null = null;
    private readonly mapOpen = new MapOpenNotifier(() => this.raiseEvent('mapOpenEvent'));
    private readonly connectionId: string;
    private storeUnsub: (() => void) | null = null;
    // Triggers can't apply until the PCRE wasm has initialized — we hold
    // off the first apply (and any subsequent store updates for triggers)
    // until TriggerEngine.ready() resolves.
    private triggersReady = false;
    // Microtask-coalesce trigger reloads. A burst of N store mutations in
    // one synchronous tick (e.g. a Lua package registering 30 triggers in a
    // loop, or zustand emitting many sets back-to-back during boot) used to
    // run loadPerm N times — each call is O(triggers). With a flag + queued
    // flush, the burst collapses into one rebuild per tick. flushPending* is
    // exposed so notifyPackageInstalled can drain synchronously before
    // sysInstallPackage fires (handlers may add/inspect triggers).
    private triggersDirty = false;
    // Last seen script list for the active connection. Used to diff against
    // the next store update so we know which scripts to load/unload.
    private prevScripts: ScriptNode[] = [];
    // False until the profile's scripts have been loaded into the current
    // runtime (and again after resetProfile recreates it): the next
    // applyScriptsFromStore is then a profile load, not an edit.
    private profileScriptsCompiled = false;
    // What the runtime was last told about each script's event-handler-list
    // registration, so applyScriptsFromStore only sends what changed. Only
    // scripts that are registered (list non-empty) are kept.
    private readonly scriptHandlerState = new Map<string, { name: string; active: boolean; key: string }>();
    // Scripts whose body last stopped with an error, syntax or runtime, as it
    // was compiled: desktop's `mOK_code = false`. Tree::isActive asks for it,
    // so such a script, and everything under it, reports inactive and its
    // handlers are skipped until a later compile (setScript, an edit) succeeds.
    private readonly failedScripts = new Set<string>();
    // What each script's last compile threw, for permScript/setScript to raise
    // with; cleared by a compile that succeeds.
    private readonly scriptLoadErrors = new Map<string, unknown>();
    // Bumped by every compile, and stamped on the script it compiled, so a
    // caller can tell whether a store write it just made ran the body.
    private scriptCompileSeq = 0;
    private readonly scriptCompiledAt = new Map<string, number>();
    // While the profile's scripts are being compiled at load: the ones already
    // compiled during it, so the walk does not run one again that an earlier
    // body replaced with setScript (TScript::compileAll skips a script that no
    // longer needs compiling).
    private compiledThisLoad: Set<string> | null = null;
    // resetProfile() coalescing + a teardown guard so a deferred reset that
    // fires after the engine was destroyed is a no-op.
    private resetting = false;
    private disposed = false;
    // Pending debounced XML writes for sync-enabled modules (key: module name).
    private moduleSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private static readonly MODULE_SYNC_DEBOUNCE_MS = 500;
    // Pending debounced write of this profile's automation data to its VFS
    // (.mudix/profile.json). Coalesces bursts of store mutations into one write.
    private profileDataSaveTimer: ReturnType<typeof setTimeout> | null = null;
    private static readonly PROFILE_DATA_SAVE_DEBOUNCE_MS = 1000;
    /** For a linked Mudlet profile: the timestamped current/*.xml filename this
     *  session writes back to (created lazily on first write, reused thereafter). */
    private mudletSaveName: string | null = null;
    // Default MSP base URL, set by any `!!SOUND`/`!!MUSIC` tag that carries U=.
    // Lets servers (e.g. Alteraeon) announce their media location once with
    // `!!SOUND(Off U=https://.../wav_v1/)` and then send subsequent tags with
    // just the filename. One value shared by both kinds, mirroring Mudlet's
    // single `Host::mMediaLocationMSP`: WillowdaleMUD announces its location
    // with `!!SOUND(Off U=...)` and then plays `!!MUSIC(...)` against it, so a
    // per-kind split would leave the music with no base URL.
    private mspBaseUrl?: string;
    // Default media URL for the GMCP media protocol, set by a
    // `Client.Media.Default { "url": ... }` message. Used as the base directory
    // for any subsequent Play/Load whose payload omits its own `url`.
    private gmcpMediaDefaultUrl = '';
    // A Client.Media.Play whose file is still being fetched has no source
    // yet. An Update sent meanwhile is kept on it and applied once it plays,
    // as TMedia::updateMedia does to its pending downloads.
    private readonly gmcpMediaDownloads = new Set<PendingGmcpPlay>();
    // sysExitEvent must fire exactly once per engine — either on teardown
    // (destroy) or on page unload, whichever comes first.
    private exitFired = false;
    // The map save runs after sysExitEvent so edits its handlers make are kept.
    // pagehide, not beforeunload: beforeunload comes before the "Leave site?"
    // prompt a live connection raises (MudSession), so a player who chose to
    // stay had already had their exit event — and never got another. pagehide
    // fires only once the page is really going. The files its handlers write
    // still reach IndexedDB: the profile VFS commits each sync write's
    // transaction itself (commitSyncWritesImmediately).
    private readonly onPageHide = () => {
        this.fireExit();
        this.flushProfileData();
        this.session.windows.flushMapSaveSync();
    };
    // A page put in the back/forward cache comes back alive, so its next real
    // exit raises the event again.
    private readonly onPageShow = (event: PageTransitionEvent) => {
        if (event.persisted && !this.disposed) this.exitFired = false;
    };

    // Mudlet's permScript/permRegexTrigger/setScript return a numeric script id;
    // our store keys nodes by UUID. Hand each UUID a stable monotonic int when
    // we first hit it so Lua callers see consistent numeric identity (and code
    // doing `tbl[id] = x` doesn't break the way a UUID string would).
    private uuidToNumericId = new Map<string, number>();
    /** The profile's single item-id sequence, shared with every engine and with
     *  the Lua runtime's temporary items — see {@link ItemIdSequence}. */
    readonly itemIds = new ItemIdSequence();

    /**
     * The number Lua sees for a store node, allocating one on first sight.
     *
     * Public because the editor's "Show Items' ID number" shows the same number:
     * the whole point of that option is to read off the id you would then pass to
     * `enableTrigger` or `killTimer`, so it has to be *this* id and not the store's
     * UUID. Allocating on first sight matches Mudlet, whose own tooltip warns that
     * an item's id "is constant during a session of the profile [but] may be
     * different the next time the profile is loaded".
     */
    numericIdFor(uuid: string): number {
        let n = this.uuidToNumericId.get(uuid);
        if (n === undefined) { n = this.itemIds.next(); this.uuidToNumericId.set(uuid, n); }
        return n;
    }

    /** Hand out the next item id. Backs the Lua runtime's temporary items, so a
     *  temp and a permanent item can never collide on one number. */
    allocateItemId(): number {
        return this.itemIds.next();
    }

    constructor(
        private readonly session: MudSession,
        private readonly aliasEngine: AliasEngine,
        private readonly triggerEngine: TriggerEngine,
        private readonly timerEngine: TimerEngine,
        private readonly keyEngine: KeyEngine,
        connectionId: string,
        connectionName = '',
        private readonly proxyUrlGetter: () => string | undefined = () => undefined,
        // The profile's VFS, mounted by the caller (App) before the session
        // renders so per-profile data is available synchronously at first paint.
        // The engine consumes it but does not own its lifecycle — App mounts,
        // registers, flushes, and unmounts it. Null = mount failed/unavailable
        // (degraded mode: Lua file I/O is disabled).
        injectedVfs: ProfileVFS | null = null,
    ) {
        this.api = new ScriptingAPI(session, aliasEngine, triggerEngine, timerEngine, keyEngine, connectionId);
        this.api.profileName = connectionName;
        // The map store keys its saved player room (Mudlet's mRoomIdHash) by the
        // profile name; set it before start() awaits bootstrapMap() so the
        // boot-time map load can restore the position.
        session.windows.mapStore.profileName = connectionName;
        // A user window with no title of its own is headed "<profile> - <name>",
        // the way Mudlet heads it.
        session.windows.profileName = connectionName;
        // One id sequence for the whole profile: a temporary item and a
        // permanent one must never be handed the same number.
        timerEngine.setIdSequence(this.itemIds);
        keyEngine.setIdSequence(this.itemIds);
        triggerEngine.setIdSequence(this.itemIds);
        // A freed temporary trigger takes the permanent ones under it along.
        // Coalesced: a cleanup frees many at once.
        let orphanDrainQueued = false;
        const drainOrphans = () => {
            if (orphanDrainQueued) return;
            orphanDrainQueued = true;
            queueMicrotask(() => {
                orphanDrainQueued = false;
                if (!this.disposed) this.removeOrphanedTempChildren();
            });
        };
        triggerEngine.setOrphanListener(drainOrphans);
        timerEngine.setOrphanListener(drainOrphans);
        aliasEngine.setOrphanListener(drainOrphans);
        keyEngine.setOrphanListener(drainOrphans);
        this.connectionId = connectionId;
        // Bind the host here rather than after the Lua runtime resolves: the
        // runtime is created asynchronously and executes the whole bundled
        // Mudlet Lua during setup, so binding later leaves a real window in
        // which script-reachable APIs (send → dispatchSendRequest, getPackages,
        // exists, …) have no engine behind them. Every field those methods read
        // is assigned above, and nothing calls them synchronously from here.
        this.api.setHost(this);
        session.packageUi.setPolicy({
            declaresMobile: pkg => declaresMobile(this.packageOrModuleInfo(pkg).mobile),
            shownAnyway: pkg =>
                selectProfileField(useAppStore.getState(), connectionId, 'packageUiShown')?.includes(pkg) ?? false,
        });
        this.unsubs.push(useAppStore.subscribe((state, prev) => {
            if (state.connectionPackages[connectionId] !== prev.connectionPackages[connectionId]
                || state.connectionProfile[connectionId]?.packageUiShown
                    !== prev.connectionProfile[connectionId]?.packageUiShown) {
                session.packageUi.policyChanged();
            }
        }));
        // A trigger pattern that fails to compile is reported the way Mudlet
        // reports it (TTrigger::setRegexCodeList, src/TTrigger.cpp:144-153):
        // into the error log, tagged with the owning trigger so the Errors tab
        // row gets a jump-to-source button. Wired here rather than alongside the
        // other trigger-engine hooks in the Lua-runtime promise — profile data
        // loads (and so triggers compile) before that resolves, and a compile
        // error from the first loadPerm would otherwise fall on the floor.
        triggerEngine.setCompileErrorReporter((message, source) => {
            this.api.printError(
                source ? `[${formatErrorPrefix('trigger', source.name)}] ${message}` : `[trigger] ${message}`,
                source ? { kind: 'trigger', id: source.id, name: source.name } : undefined,
            );
        });
        // A multiline trigger's highlight is painted per condition, from inside
        // the engine's walk, as each pattern matches its line.
        triggerEngine.setHighlighter((m) => this.paintHighlight(
            m.trigger, m.captureless ? [] : [m.matchedText, ...m.captures],
            m.matchStart, m.captureSpans, m.groupCount, m.wholeMatchSkipped, m.positionsInCurrentColumns));
        // Text patterns match the line as it arrived; what earlier triggers
        // edited in it is followed by the API, which saw the edits made
        triggerEngine.setSpanMapper(span => this.api.passSpanNow(span));
        this.bridgeEvents(session);
        // Let WindowManager raise system events (e.g. sysUserWindowResizeEvent)
        // through the same path as everything else.
        session.windows.onRaiseEvent = (event, args) => this.raiseEvent(event, args);
        // Map UI "download map from game" → the Client.Map/MMP download flow.
        session.windows.onDownloadMap = () => void this.downloadMap();
        // A command line with no setCmdLineAction bound sends what was typed,
        // as Mudlet's TCommandLine::enterCommand falls back to Host::send.
        // A miniconsole's or user window's own line (desktop's ConsoleCommandLine)
        // then prints the command into that console too, as enterCommand does
        // after Host::send. A createCommandLine overlay (SubCommandLine) doesn't.
        session.windows.onCmdLineDefaultSend = (text, id) => {
            this.hostSend(text);
            this.api.printCommandToWindow(id, text);
        };
        session.cmdLines.onDefaultSend = (text) => this.hostSend(text);
        // What every named command line reads off the profile, as desktop's
        // TCommandLine reads it off its Host: the auto-clear and highlight-
        // history settings, the password prompt, and its Tab pool.
        const profileField = <K extends 'autoClearInput' | 'highlightHistory' | 'disablePasswordMasking'>(key: K) =>
            selectProfileField(useAppStore.getState(), connectionId, key);
        const cmdLineHost: CmdLineHost = {
            autoClear: () => profileField('autoClearInput') === true,
            highlightHistory: () => profileField('highlightHistory') ?? true,
            remoteEcho: () => this.session.isRemoteEchoingActive(),
            disablePasswordMasking: () => profileField('disablePasswordMasking') ?? false,
            completionWords: (name) => this.api.cmdLineCompletionWords(name),
        };
        session.windows.cmdLineHost = cmdLineHost;
        session.cmdLines.cmdLineHost = cmdLineHost;
        // Mudlet's postMessage(): client messages for the player (e.g. a map file
        // whose format version can't be read) go on the main console, coloured off
        // their "[ PREFIX ] -" the way cTelnet::postMessage does.
        session.windows.onSystemMessage = (text) =>
            this.session.events.emit('message', mudletPostMessage(text), 'info', Date.now());
        // Double-clicking a room on the map walks there (Mudlet
        // T2DMap::initiateSpeedWalk): pathfind, then hand the route to the
        // mapper package's doSpeedWalk.
        session.windows.onStartSpeedWalk = (from, to) => this.runtimes.lua?.startSpeedWalk(from, to);
        // A File dropped on a window can't be installed from its name alone, so
        // stage its bytes in the profile VFS and then raise sysDropEvent with a
        // path the bundled packageDrop handler can read.
        session.windows.onFileDrop = (file, x, y, id) => { void this.stageDroppedFile(file, x, y, id); };
        session.windows.onMxpFrameResized = (id, width, height) => this.api.mxpFrameResized(id, width, height);
        // Mudlet's media events all carry the same five arguments (TMedia.cpp,
        // mediaStarted/mediaFinished): the source URL's filename, its path, the
        // media type, and the key and tag the playback was given. Scripts index
        // them positionally, so the trailing three have to be there even when
        // they are empty.
        session.sounds.onMediaStarted = (file, path, mediaType, key, tag) => {
            this.raiseEvent('sysMediaStarted', [file, path, mediaType, key, tag]);
        };
        // Only sysMediaFinished: desktop Mudlet raises no sysSoundFinished
        // alongside it, so a handler on that name never runs there either.
        session.sounds.onMediaFinished = (file, path, mediaType, key, tag) => {
            this.raiseEvent('sysMediaFinished', [file, path, mediaType, key, tag]);
        };
        session.sounds.onMediaPaused = (file, path, mediaType, key, tag) => {
            this.raiseEvent('sysMediaPaused', [file, path, mediaType, key, tag]);
        };
        // Closed captions (Mudlet enableClosedCaption): print a text line when a
        // sound/music starts or stops, gated on the setting (decided per-event so
        // toggling takes effect live).
        session.sounds.onMediaCaption = (info) => this.printClosedCaption(info);
        // Mudlet fires sysExitEvent as the profile shuts down. The engine is
        // torn down on connection switch/unmount (destroy), but a full page
        // unload skips React cleanup — cover that with a pagehide hook.
        window.addEventListener('pagehide', this.onPageHide);
        window.addEventListener('pageshow', this.onPageShow);
        this.scriptsLoaded = new Promise<void>(resolve => { this.resolveScriptsLoaded = resolve; });
        // The VFS is injected already-mounted; the engine builds its runtime over
        // it but never mounts/unmounts (App owns that lifecycle).
        this.vfs = injectedVfs;
        this.runtimeReady = this.initRuntime();
        this.attachToStore(session);
    }

    /**
     * Subscribe to the appStore and apply diffs synchronously on every
     * mutation. Zustand fires subscribers synchronously inside `set()`, so a
     * UI action like `installPackage(...)` immediately propagates into the
     * Lua runtime — handlers register before the caller's next line runs.
     * That guarantee is what lets `notifyPackageInstalled` raise its event
     * right after the store update without a React commit in between.
     *
     * Covers all five entity types — scripts, aliases, triggers, timers,
     * keybindings — so the engine is the single owner of the
     * store-to-runtime mapping. The UI just dispatches store actions.
     *
     * The first apply is gated on `output.ready` because some scripts open
     * windows on load and the dock system needs to be wired up first.
     * Triggers additionally wait for the PCRE wasm via TriggerEngine.ready()
     * — patterns won't compile before that.
     */
    private attachToStore(session: MudSession): void {
        const start = async () => {
            // Wait for the VFS mount before touching disk-backed install paths.
            // In practice initRuntime resolves long before output.ready fires,
            // but the await is what guarantees this.vfs is non-null below.
            await this.runtimeReady.catch(() => { /* runtime failure already surfaced */ });

            // The main viewport's ResizeObserver first callback is spec-deferred
            // and can otherwise land after the script load below has already run
            // Geyser-based UI setup — GeyserReposition (which resolves percentage
            // container geometry into pixels) only runs on sysWindowResizeEvent,
            // so anything gated on that resolved geometry during sysLoadEvent/
            // sysInstallPackage (e.g. Adjustable.Container:attachToBorder) would
            // silently fail. Force one now that the Lua runtime (and onRaiseEvent)
            // both exist, before any script-load event fires; see
            // WindowManager.primeMainResize for the full race description.
            session.windows.primeMainResize();

            // The store was already seeded from this profile's VFS
            // (.mudix/profile.json) by App, before this session rendered — so the
            // loaded automation + UI data is in place before the default-package
            // install and apply* calls below, and before any synchronous render
            // read. The subscription isn't attached yet, so that hydrate didn't
            // trigger a write-back.

            // Install Mudlet's default packages (run-lua-code, …) into fresh profiles.
            // Idempotent: skips packages already in the store, so existing profiles
            // also pick up newly-added defaults on next open. Runs before
            // applyScriptsFromStore so the alias/script nodes participate in the
            // very first runtime load. Freshly-(re)installed names are remembered so
            // sysInstallPackage can be raised for them below, once their own
            // handlers are registered.
            let freshlyInstalledPackages: string[] = [];
            if (this.vfs) {
                freshlyInstalledPackages = await ensureDefaultPackages(this.connectionId, this.vfs);
                // See the disposal note below — the same race applies to this
                // await, and reloadModulesFromVfs() mutates the store.
                if (this.disposed) return;
            }

            // Modules are loaded from disk on every profile open — XML on disk is the
            // source of truth, so we re-read each module's XML and replace its nodes
            // before any script/alias/trigger load runs against the store. This
            // happens before the subscription is attached, so the reload itself
            // doesn't trigger a write-back loop.
            this.reloadModulesFromVfs();

            // Mudlet parity: the persisted map is parsed into the MapStore
            // before scripts run, so the initial script load (and sysLoadEvent)
            // sees an initialized map — hashes via getRoomIDbyHash and map-level
            // user data via getMapUserData are immediately queryable.
            await this.session.windows.bootstrapMap();

            // Closing the profile — or React's StrictMode remount, or a fast
            // profile switch — can destroy this engine while the awaits above are
            // still in flight. destroy() has then already closed the Lua VM and
            // dropped the store subscription, but this continuation is still
            // queued and would run the whole profile's script bodies anyway:
            // applyScriptsFromStore → reloadScript → (runtimes.lua now null) →
            // runtimeReady.then(...) → a full 198-script load into a dead engine.
            // Observed as N concurrent zombie engines per open, each re-running
            // every script, and intermittently as a hard main-thread freeze when
            // a load lands on a freed lua_State. Bail instead.
            if (this.disposed) return;

            // Number every saved item before anything can create a temporary
            // one, so the profile's own triggers and aliases hold the low ids —
            // as they do on desktop, where each is numbered as it is built from
            // the profile XML. See assignSavedItemIds.
            this.assignSavedItemIds();

            // Saved Lua globals go back into _G before any script runs, so script
            // bodies and sysLoadEvent handlers see their persisted state.
            this.restoreSavedVariables();
            // Fonts do not survive a page load, so every installed package's are
            // re-registered — desktop's `Host::refreshPackageFonts`
            // (Host.cpp:3529), without which a package's font would work until
            // the tab was closed and then silently stop. Before any script runs,
            // so a script body or a sysLoadEvent handler that sets the package's
            // font finds it in getAvailableFonts() (#438): each face is listed
            // as its load starts. Default packages installed above are covered
            // too; their notifyPackageInstalled below repeats it for nothing,
            // since loadFontFromVfs is idempotent.
            this.refreshInstalledPackageFonts();
            // The saved triggers are compiled only once PCRE is ready, below —
            // after the scripts have run. Reserve their firing order now so a
            // temp trigger a script creates at load time fires after them, as
            // on desktop where they are built from the profile before any
            // script runs.
            this.triggerEngine.reserveOrder(
                useAppStore.getState().connectionTriggers[this.connectionId] ?? []);
            // Likewise the saved aliases, ahead of temp aliases scripts make.
            this.aliasEngine.reserveOrder(
                useAppStore.getState().connectionAliases[this.connectionId] ?? []);
            // And the saved keys, ahead of temp keys scripts make.
            this.keyEngine.reserveOrder(
                useAppStore.getState().connectionKeybindings[this.connectionId] ?? []);
            // The saved timers are active before any script body runs, as on
            // desktop, where they are built from the profile first; they are
            // armed by applyTimersFromStore, after the scripts.
            this.timerEngine.seedPerm(useAppStore.getState().connectionTimers[this.connectionId] ?? []);
            this.applyScriptsFromStore();
            this.applyAliasesFromStore();
            this.applyTimersFromStore();
            this.applyKeybindingsFromStore();
            this.applyButtonsFromStore();
            this.warnBrowserReservedKeybindings();
            this.storeUnsub = useAppStore.subscribe((state, prevState) => {
                const id = this.connectionId;
                const scriptsChanged  = state.connectionScripts[id]      !== prevState.connectionScripts[id];
                const aliasesChanged  = state.connectionAliases[id]      !== prevState.connectionAliases[id];
                const timersChanged   = state.connectionTimers[id]       !== prevState.connectionTimers[id];
                const keysChanged     = state.connectionKeybindings[id]  !== prevState.connectionKeybindings[id];
                const triggersChanged = state.connectionTriggers[id]     !== prevState.connectionTriggers[id];
                const buttonsChanged  = state.connectionButtons[id]      !== prevState.connectionButtons[id];
                const packagesChanged = state.connectionPackages[id]     !== prevState.connectionPackages[id];

                if (scriptsChanged) this.applyScriptsFromStore();
                if (aliasesChanged) this.applyAliasesFromStore();
                if (timersChanged)  this.applyTimersFromStore();
                if (keysChanged)    this.applyKeybindingsFromStore();
                if (buttonsChanged) this.applyButtonsFromStore();
                if (this.triggersReady && triggersChanged) this.scheduleTriggerApply();

                const automationChanged = scriptsChanged || aliasesChanged || timersChanged
                    || keysChanged || triggersChanged || buttonsChanged || packagesChanged;

                // The per-profile UI/settings/layout slices also live in the VFS
                // now, so a change to any of them must trigger a profile save too.
                const uiChanged =
                       state.connectionProfile[id]            !== prevState.connectionProfile[id]
                    || state.connectionWindowHints[id]        !== prevState.connectionWindowHints[id]
                    || state.connectionDockExtents[id]        !== prevState.connectionDockExtents[id]
                    || state.connectionScriptEditorBounds[id] !== prevState.connectionScriptEditorBounds[id]
                    || state.connectionModalBounds[id]        !== prevState.connectionModalBounds[id]
                    || state.connectionLayoutSnapshots[id]    !== prevState.connectionLayoutSnapshots[id]
                    // Only the variables *config* triggers a save — the save-list
                    // and the hidden set; captured values are refreshed by the
                    // flush itself and must not re-arm it.
                    || state.connectionVariables[id]?.saveList !== prevState.connectionVariables[id]?.saveList
                    || state.connectionVariables[id]?.hidden   !== prevState.connectionVariables[id]?.hidden;

                // A linked folder mirrors TLS and the character name in files of
                // its own (writeBackDesktopProfileFiles); they live on the
                // connection record, so its changes have to arm the save too.
                const linkedFilesChanged = state.connections !== prevState.connections && linkedConnectionFilesChanged(
                    state.connections.find(c => c.id === id), prevState.connections.find(c => c.id === id));

                // Persist this profile's data to its VFS on any change.
                if (automationChanged || uiChanged || linkedFilesChanged) this.scheduleProfileDataSave();

                // Sync-on-edit for modules: any tagged-node mutation schedules
                // a debounced XML rewrite for affected modules.
                if (automationChanged) {
                    this.scheduleModuleSyncForChanges(state, prevState);
                }
            });

            // Triggers need PCRE wasm, so unlike every other unit they can't be
            // compiled synchronously. Mudlet compiles them as part of the load
            // (getTriggerUnit()->compileAll(), Host.cpp) and only *then* raises
            // sysLoadEvent, so a handler always runs against live triggers — and
            // scripts rely on that: one that calls permRegexTrigger/tempTrigger
            // from a sysLoadEvent handler would otherwise have the store change
            // dropped by the `triggersReady` guard above and its trigger would
            // silently never fire. So wait for the compile here, before the load
            // events, rather than letting it land after them. The subscription is
            // already attached, so anything those handlers create propagates.
            let triggersCompiled = true;
            try {
                await TriggerEngine.ready();
            } catch {
                triggersCompiled = false; // wasm init failed; load still completes
            }
            // destroy() during the await already closed the Lua VM and calls
            // markScriptsLoaded() itself, so bailing here can't strand a connect.
            if (this.disposed) return;
            if (triggersCompiled) {
                this.triggersReady = true;
                this.applyTriggersFromStore();
            }

            // sysLoadEvent fires first, before notifying freshly-installed
            // default/brand packages of their install. In real Mudlet,
            // sysInstallPackage and sysLoadEvent essentially never fire together
            // in the same burst for one package — a package is either installed
            // into an already-running profile (only sysInstallPackage fires) or
            // a profile with already-installed packages is opened (only
            // sysLoadEvent fires, against a package whose saved state already
            // reflects a prior real install). Mudlet Web's default/brand-package
            // bootstrap is the one case that fires both, synchronously, for the
            // same freshly-installed package — and a package's own sysLoadEvent
            // handler commonly restores saved UI/layout state (e.g. Mudlet's
            // Adjustable.Container:load()) captured before the package had ever
            // run its sysInstallPackage setup. Firing install-notify first let
            // that later load-restore silently undo whatever install just set up
            // (e.g. attachToBorder) with no error anywhere. Firing sysLoadEvent
            // first instead makes sysInstallPackage's setup the last word for
            // this bootstrap, matching what a real first-time install feels like
            // to the package (nothing left to load/restore over it yet).
            // Map-open notification keeps map-aware scripts in sync if the
            // map is already visible at connection time.
            // Mudlet passes `true` for a profile load, `false` after resetProfile().
            this.runPushDownButtonsAtLoad();
            this.raiseEvent('sysLoadEvent', [true]);
            if (this.api.windows.isVisible(MAP_WIDGET_ID)) this.mapOpen.notify();
            // Default/brand packages installed just above never go through
            // installPackageFromVfsPath, so notifyPackageInstalled was never
            // called for them — fire it now that their own scripts are loaded
            // (applyScriptsFromStore, above) and can see it.
            for (const name of freshlyInstalledPackages) this.notifyPackageInstalled(name);
            this.api.flushOutput();

            // Capture the merged boot state (loaded file + freshly-installed default
            // packages + reloaded modules) once, since those mutations ran before
            // the subscription was attached and so didn't schedule a write.
            if (this.vfs) this.scheduleProfileDataSave();

            // Everything is wired: scripts/aliases/timers/keys applied, triggers
            // compiled, load events delivered. Unblocks whenScriptsLoaded() and
            // dials any connect deferred during the load.
            this.markScriptsLoaded();
        };
        const safeStart = () => {
            start().catch(err => {
                console.warn('[ScriptingEngine] start failed:', err);
                // start() bailed before the trigger-ready block could mark the
                // load complete — unblock any awaiting/deferred connect so a
                // failed load doesn't leave the profile permanently un-dialed.
                this.markScriptsLoaded();
            });
        };
        if (session.outputReady) {
            safeStart();
        } else {
            this.unsubs.push(session.events.on('output.ready', safeStart, { once: true }));
        }
    }

    /**
     * For each installed module, re-parse its on-disk XML and replace its tagged
     * nodes in the store. Errors are logged but don't abort the rest of profile
     * load — a corrupted module shouldn't take the whole session down.
     */
    private reloadModulesFromVfs(): void {
        const vfs = this.vfs;
        if (!vfs) return;
        const id = this.connectionId;
        const packages = useAppStore.getState().connectionPackages[id] ?? [];
        for (const pkg of packages) {
            if (pkg.kind !== 'module') continue;
            try {
                const data = reloadModuleFromVfs(pkg, vfs, this.readPackageConfig);
                this.noteModuleLoaded(pkg.name, data);
                useAppStore.getState().installPackage(id, pkg, data);
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.api.printError(`[module] failed to reload "${pkg.name}": ${msg}`);
            }
        }
    }

    /**
     * Detect whether any node tagged with a sync-enabled module's name changed
     * between two store states; for each module that changed, schedule a
     * debounced write of its current XML to disk. Comparison is done per
     * collection so an unrelated change in another module doesn't cause a write.
     */
    private scheduleModuleSyncForChanges(state: ReturnType<typeof useAppStore.getState>, prevState: ReturnType<typeof useAppStore.getState>): void {
        const id = this.connectionId;
        const packages = state.connectionPackages[id] ?? [];
        const dirtyModules = packages.filter(p => p.kind === 'module' && p.sync && !this.unloadedModules.has(p.name));
        if (dirtyModules.length === 0) return;

        for (const pkg of dirtyModules) {
            const changed =
                hasTaggedSliceChanged(pkg.name, state.connectionScripts[id],     prevState.connectionScripts[id]) ||
                hasTaggedSliceChanged(pkg.name, state.connectionAliases[id],     prevState.connectionAliases[id]) ||
                hasTaggedSliceChanged(pkg.name, state.connectionTriggers[id],    prevState.connectionTriggers[id]) ||
                hasTaggedSliceChanged(pkg.name, state.connectionTimers[id],      prevState.connectionTimers[id]) ||
                hasTaggedSliceChanged(pkg.name, state.connectionKeybindings[id], prevState.connectionKeybindings[id]) ||
                hasTaggedSliceChanged(pkg.name, state.connectionButtons[id],     prevState.connectionButtons[id]);
            if (changed) this.queueModuleSync(pkg.name);
        }
    }

    private queueModuleSync(moduleName: string): void {
        const existing = this.moduleSyncTimers.get(moduleName);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
            this.moduleSyncTimers.delete(moduleName);
            this.syncModuleToFile(moduleName).catch(err => {
                const msg = err instanceof Error ? err.message : String(err);
                this.api.printError(`[module] sync failed for "${moduleName}": ${msg}`);
            });
        }, ScriptingEngine.MODULE_SYNC_DEBOUNCE_MS);
        this.moduleSyncTimers.set(moduleName, timer);
    }

    /** Debounce a write of this profile's automation data to its VFS. */
    private scheduleProfileDataSave(): void {
        if (!this.vfs) return;
        if (this.profileDataSaveTimer) clearTimeout(this.profileDataSaveTimer);
        this.profileDataSaveTimer = setTimeout(() => {
            this.profileDataSaveTimer = null;
            this.flushProfileData();
        }, ScriptingEngine.PROFILE_DATA_SAVE_DEBOUNCE_MS);
    }

    /** Write this profile's automation data to its VFS now. */
    private flushProfileData(): void {
        const vfs = this.vfs;
        if (!vfs) return;
        if (this.profileDataSaveTimer) {
            clearTimeout(this.profileDataSaveTimer);
            this.profileDataSaveTimer = null;
        }
        try {
            this.captureSavedVariables();
            // A linked Mudlet folder gets this session's changes written back in
            // desktop's own formats: the profile save (writeBackLinkedProfile) and
            // the encoding/ssl_tsl/login files (writeBackDesktopProfileFiles).
            // See LINKED_WRITEBACK_ENABLED.
            if (LINKED_WRITEBACK_ENABLED && isMudletProfileVfs(vfs)) {
                this.writeBackLinkedProfile(vfs);
                this.writeBackDesktopProfileFiles(vfs);
            }
            saveProfileData(vfs, this.connectionId);
            // writeFile only updates the RAM cache; both IDB- and folder-backed
            // mounts persist to the backend on flush(). Drain now so the write is
            // durable immediately rather than waiting for an unrelated flush
            // (matches every other VFS write site, e.g. package install). On
            // destroy() the subsequent oldVfs.flush() covers the same data too.
            void vfs.flush();
        } catch (err) {
            console.warn('[ScriptingEngine] profile data save failed:', err);
        }
    }

    /**
     * Restore this profile's saved Lua globals (Mudlet `<VariablePackage>`) into
     * `_G`. Called once before the initial script load so handlers see their
     * persisted state, and again after a profile reset (fresh global table).
     */
    /**
     * Put a package's own `<VariablePackage>` globals into `_G` and onto the
     * profile's save-list.
     *
     * A package may carry nothing else — a module of variables, fonts, images or
     * a map loads completely and leaves every one of the six item units empty —
     * so skipping these made such a package indistinguishable from one whose
     * contents never loaded at all. They are not items: nothing tags them and an
     * uninstall does not take them away, which is Mudlet's behaviour too.
     */
    private restorePackageVariables(data: MudletImportResult): void {
        const values = data.variables;
        if (!values || values.length === 0) return;
        try {
            this.runtimes.lua?.restoreVariables(values);
        } catch (err) {
            console.warn('[ScriptingEngine] package variable restore failed:', err);
        }
    }

    /**
     * Load an installed package's `<VariablePackage>` globals: into `_G`, and
     * onto the save-list. For the installs that commit in one step — the
     * Package Manager, the repository and Client.GUI — which desktop reads the
     * same way as a script's installPackage. Call before the package's items go
     * into the store, so its scripts see the values as they load.
     */
    loadPackageVariables(data: MudletImportResult): void {
        this.restorePackageVariables(data);
        this.savePackageVariables(data);
    }

    /**
     * Put an installed package's `<VariablePackage>` globals on the profile's
     * save-list.
     *
     * Desktop's `XMLimport::readVariable` reads a package's variables exactly as
     * it reads the profile's own, so each one lands on `VarUnit`'s saved list
     * and it — and any later change to it — survives a restart. Called once the
     * install commits, so a refused one adds nothing; the store change schedules
     * the profile-data save that captures their values.
     */
    private savePackageVariables(data: MudletImportResult): void {
        const values = data.variables;
        if (!values || values.length === 0) return;
        const state = useAppStore.getState();
        const saveList = state.connectionVariables[this.connectionId]?.saveList ?? [];
        const added = values.map(v => v.name).filter(n => n !== '' && !saveList.includes(n));
        if (added.length > 0) {
            state.setVariableSaveList(this.connectionId, [...saveList, ...new Set(added)]);
        }
    }

    private restoreSavedVariables(): void {
        const rt = this.runtimes.lua;
        if (!rt) return;
        const values = useAppStore.getState().connectionVariables[this.connectionId]?.values;
        if (!values || values.length === 0) return;
        try {
            rt.restoreVariables(values);
        } catch (err) {
            console.warn('[ScriptingEngine] variable restore failed:', err);
        }
    }

    /**
     * Snapshot the save-listed globals out of `_G` into the store, just before a
     * profile-data flush so the values land in `.mudix/profile.json`. Updates
     * only the values (the save-list array reference is preserved), so the save
     * subscription — which keys on the save-list — doesn't reschedule a flush.
     */
    private captureSavedVariables(): void {
        const rt = this.runtimes.lua;
        if (!rt) return;
        const state = useAppStore.getState();
        const saveList = state.connectionVariables[this.connectionId]?.saveList;
        if (!saveList || saveList.length === 0) return;
        try {
            state.setVariableValues(this.connectionId, rt.captureVariables(saveList));
        } catch (err) {
            console.warn('[ScriptingEngine] variable capture failed:', err);
        }
    }

    /**
     * Write the live store state back into a linked Mudlet folder's profile save.
     * Bases on the newest parseable save (so external Mudlet edits to Host/unknown
     * fields are preserved), replaces the automation + variable packages with
     * Mudlet Web's current data, and writes a Mudlet-style timestamped file in current/
     * — one per session, overwritten on subsequent saves (the overwrite is safe
     * now that the folder backend truncates). Mudlet loads the newest such file.
     */
    private writeBackLinkedProfile(vfs: ProfileVFS): void {
        try {
            // Base on the newest *parseable* save, so a corrupt save is healed
            // (rewritten clean) rather than aborting the write. Unlike an
            // explicit saveProfile() this does NOT fall back to an empty
            // document: no parseable save means this isn't a profile we linked
            // into, and inventing one would put a file in a Mudlet folder that
            // Mudlet would then load in preference to its own.
            const base = readNewestParseableXml(vfs);
            if (!base) return;
            // One timestamped save per session (Mudlet's naming), overwritten on
            // later flushes so a session doesn't flood current/ with files.
            this.mudletSaveName ??= `${mudletTimestamp(new Date())}.xml`;
            vfs.writeFile(`current/${this.mudletSaveName}`, this.buildProfileXml(base.xml));
        } catch (err) {
            // Nothing was written: the previous save in current/ still stands, so
            // the profile stays loadable in desktop, but this session's changes
            // are not on disk.
            console.warn('[ScriptingEngine] Mudlet write-back failed, profile not updated:', err);
        }
    }

    /**
     * Write this client's server encoding, TLS and character name back to a
     * linked Mudlet folder's own files for them (`encoding`, `ssl_tsl`,
     * `login`), in desktop's format, so desktop connects the same way. Only a
     * linked folder — a Mudlet Web profile that called saveProfile() has a
     * current/ too, but no desktop reading these (#259) — and only files whose
     * value changed (desktopProfileFileUpdates). Never the password.
     */
    private writeBackDesktopProfileFiles(vfs: ProfileVFS): void {
        const s = useAppStore.getState();
        const conn = s.connections.find(c => c.id === this.connectionId);
        if (!conn?.mudletLinked) return;
        try {
            const updates = desktopProfileFileUpdates(vfs, {
                serverEncoding: s.connectionProfile[this.connectionId]?.serverEncoding,
                tls: conn.mode === 'mud' ? conn.tls ?? false : undefined,
                login: conn.charLoginAccount,
            });
            for (const [name, bytes] of Object.entries(updates)) vfs.writeBinaryFile(name, bytes);
        } catch (err) {
            console.warn('[ScriptingEngine] writing the linked folder\'s profile files failed:', err);
        }
    }

    /**
     * The profile as a Mudlet-format `<MudletPackage>` save: `baseXml` with its
     * automation and variable packages replaced by the live store state, and its
     * `<Host>` settings updated in place.
     *
     * Basing on an existing save is what keeps the ~130 `<Host>` fields Mudlet Web
     * doesn't model — and any element it doesn't understand — from being dropped
     * on the way out. With no save to base on, a profile imported from Mudlet
     * falls back to the `<Host>` retained at import; one born in Mudlet Web gets the
     * empty skeleton, so its `<Host>` carries only the settings Mudlet Web does model.
     */
    private buildProfileXml(baseXml?: string, omitHostSettings = false): string {
        const s = useAppStore.getState();
        const id = this.connectionId;
        const trees: SerializeInput = {
            scripts: s.connectionScripts[id] ?? [],
            aliases: s.connectionAliases[id] ?? [],
            triggers: s.connectionTriggers[id] ?? [],
            timers: s.connectionTimers[id] ?? [],
            keys: s.connectionKeybindings[id] ?? [],
            buttons: s.connectionButtons[id] ?? [],
        };
        const vars = s.connectionVariables[id];
        // Desktop's XMLexport writes the main console's buffer settings on every
        // save, defaults included (Host::mConsoleBufferSize and
        // mUseMaxConsoleBufferSize), so a profile that never changed them still
        // carries them.
        const profile = s.connectionProfile[id];
        const settings: Partial<ProfileSettings> = {
            ...profile,
            consoleBufferSize: profile?.consoleBufferSize ?? MAIN_CONSOLE_BUFFER_SIZE,
            useMaxConsoleBufferSize: profile?.useMaxConsoleBufferSize ?? false,
        };
        return buildLinkedWriteback(
            baseXml ?? this.hostBaseXml() ?? EMPTY_PROFILE_XML, trees,
            { hidden: vars?.hidden ?? [], variables: vars?.values ?? [] }, settings,
            omitHostSettings, this.getPackageNames(), this.api.stopwatches.savedForProfile(),
        );
    }

    /**
     * The `<Host>` a save starts from when there's no `current/*.xml` to base
     * on: the one retained when this profile was imported from Mudlet, else the
     * empty skeleton — either way stamped with the connection's current identity
     * and package set, which desktop's `Host::saveProfile` always writes (the
     * retained copy still names them as they were at import).
     *
     * Only reached when there's no `current/*.xml` to base on, so it never
     * displaces a linked folder's own save. Undefined without a VFS; the bare
     * retained file (or nothing) when the connection record is gone.
     */
    private hostBaseXml(): string | undefined {
        const vfs = this.vfs;
        if (!vfs) return undefined;
        let retained: string | undefined;
        try {
            // The legacy path covers a profile whose VFS has not been opened
            // since the storage rename moved `.mudix/` to `.mudlet/`.
            const path = vfs.exists(RETAINED_HOST_PATH) ? RETAINED_HOST_PATH
                : vfs.exists(LEGACY_RETAINED_HOST_PATH) ? LEGACY_RETAINED_HOST_PATH
                : null;
            if (path) retained = vfs.readFile(path);
        } catch (err) {
            console.warn('[ScriptingEngine] retained <Host> unreadable:', err);
        }
        const connection = useAppStore.getState().connections.find(c => c.id === this.connectionId);
        if (!connection) return retained;
        return buildHostBaseXml(connection, this.getPackageNames(), retained);
    }

    /**
     * The XML half of Mudlet `saveProfile([location [, saveName]])`: write this
     * profile out as a Mudlet-format save and answer with the full path written.
     *
     * Mirrors `Host::saveProfile`'s naming — an empty location means the
     * profile's own `current/`, an empty name means a `YYYY-MM-DD#HH-mm-ss`
     * stamp, and a name without one gains `.xml`. A default-located save also
     * takes over as this session's write-back target, so the automatic flushes
     * keep updating the newest file rather than leaving a stale older one as the
     * save Mudlet would load.
     */
    saveProfileXml(location?: string, saveName?: string): { ok: true; path: string } | { ok: false; err: string; path?: string } {
        const vfs = this.vfs;
        if (!vfs) return { ok: false, err: 'no profile VFS available' };
        // A file name that names a place of its own would win the join below
        // outright and land the save outside the folder it was given, so it is
        // refused — an argument problem, and so answered before whether a save
        // is already running. A drive-letter or backslash-rooted name counts
        // too: getOS() reports the player's own platform, and on Windows those
        // are what an absolute path looks like.
        const rawName = (saveName ?? '').trim();
        if (/^(?:[/\\]|[A-Za-z]:[/\\])/.test(rawName)) {
            return { ok: false, err: `the file name "${rawName}" is an absolute path, not a name within the folder to save to` };
        }
        // One at a time. A save is only durable once its flush has settled, and
        // a second one starting meanwhile would race the first over the same
        // profile state — so the second is refused rather than queued, and
        // refused BEFORE it writes anything, or it would leave a file behind
        // that nothing finished.
        if (this.profileSaveInFlight) return { ok: false, err: 'a save is already in progress', path: '' };
        // A trailing slash would double up against the separator below.
        let dir = (location ?? '').trim();
        while (dir.endsWith('/')) dir = dir.slice(0, -1);
        let name = rawName;
        const generated = name === '';
        if (generated) {
            name = `${mudletTimestamp(new Date())}.xml`;
        } else if (!name.toLowerCase().endsWith('.xml')) {
            name = `${name}.xml`;
        }
        const folder = dir || 'current';
        const path = `${folder}/${name}`;
        // A plain save makes its folder when there is none yet
        // (Host::saveProfile's mkpath); a save under a name of its own — the
        // "save as" — writes only into one that is there (Host::saveProfileAs).
        // Either way the file is opened before anything else is done, so a
        // target that cannot be written is answered for here and then.
        if (generated && !vfs.exists(folder)) {
            try { vfs.mkdir(folder); } catch { /* answered just below */ }
        }
        if (!vfs.exists(folder)) return { ok: false, err: 'No such file or directory', path: vfs.resolvePath(path) };
        // The saved variables go out as they are in `_G` now, as desktop's
        // saveProfile writes them — not as the last debounced profile-data
        // flush captured them. profile.json is rewritten with them too, so a
        // reopen after a crash that follows the save restores the same values
        // the save wrote; the caller's VFS flush makes both durable.
        this.captureSavedVariables();
        try {
            saveProfileData(vfs, this.connectionId);
        } catch (err) {
            console.warn('[ScriptingEngine] profile data save failed:', err);
        }
        try {
            const base = readNewestParseableXml(vfs);
            // A named save is Mudlet's "save as", which writes the items and
            // leaves the profile's settings out.
            vfs.writeFile(path, this.buildProfileXml(base?.xml, !generated));
        } catch (err) {
            return { ok: false, err: whyAFileCannotBeWritten(err), path: vfs.resolvePath(path) };
        }
        if (!dir && generated) this.mudletSaveName = name;
        return { ok: true, path: vfs.resolvePath(path) };
    }

    /** `_G` entries for the Variables view (user globals nested, built-ins
     *  flagged). Empty until the runtime is up. */
    listGlobals(): LuaGlobalEntry[] {
        return this.runtimes.lua?.listGlobals() ?? [];
    }

    /** Apply one Variables-view edit to `_G`. Returns null on success, or the
     *  reason it was refused — including there being no runtime to edit. */
    editVariable(request: VariableEdit): string | null {
        const lua = this.runtimes.lua;
        if (!lua) return 'the Lua runtime is not running — open the profile first';
        return lua.editVariable(request);
    }

    /**
     * Write the current in-store nodes for a module back to its XML file on disk.
     * Used both by the auto-sync debounce and the "Sync to file" UI action.
     */
    async syncModuleToFile(moduleName: string): Promise<void> {
        const vfs = this.vfs;
        if (!vfs) throw new Error('no profile VFS available');
        const id = this.connectionId;
        const state = useAppStore.getState();
        const pkg = (state.connectionPackages[id] ?? []).find(p => p.name === moduleName);
        if (!pkg) throw new Error(`module not installed: ${moduleName}`);
        if (pkg.kind !== 'module') throw new Error(`not a module: ${moduleName}`);
        if (this.unloadedModules.has(moduleName)) {
            throw new Error(`module "${moduleName}" never finished loading from its file,`
                + ' so writing it back would destroy the part that did not load');
        }
        const path = moduleXmlAbsolutePath(pkg, vfs);
        if (!path) throw new Error(`module "${moduleName}" has no xmlPath`);

        const filterPkg = <T extends { packageName?: string }>(arr: T[] | undefined): T[] =>
            (arr ?? []).filter(n => n.packageName === moduleName);

        const xml = serializeMudletXml({
            scripts:  filterPkg(state.connectionScripts[id]),
            aliases:  filterPkg(state.connectionAliases[id]),
            triggers: filterPkg(state.connectionTriggers[id]),
            timers:   filterPkg(state.connectionTimers[id]),
            keys:     filterPkg(state.connectionKeybindings[id]),
            buttons:  filterPkg(state.connectionButtons[id]),
        }, moduleName);

        const parent = path.substring(0, path.lastIndexOf('/'));
        if (parent && !vfs.exists(parent)) vfs.mkdir(parent);
        vfs.writeFile(path, xml);
        await vfs.flush();
        this.raiseEvent('sysSyncOnModule', [moduleName]);
    }

    /**
     * Mudlet `reloadModule(name)` — Host::reloadModule, for a script and for
     * the editor's "Reload from file" alike. Answers like an install does:
     * `{ ok: true, error }` with whatever in the module does not work, or
     * `{ ok: false, error }` with why it was not reloaded.
     *
     * Two things are checked before anything else, so the module's items are
     * untouched by either: that it is installed at all, and that the file it
     * was installed from can still be read — the reload takes the module
     * apart before reading that file back in, and a file that has gone would
     * leave it listed with nothing in it. Only then is a reload asked for
     * during a profile save put off until the save is over; the true answered
     * now is all the caller hears, so how the reload went afterwards is said on
     * the console.
     */
    reloadModuleFromFile(moduleName: string): InstallOutcome {
        const pkg = this.findManifest(moduleName);
        if (!pkg || pkg.kind !== 'module') return { ok: false, error: "module doesn't exist" };
        const file = this.getModulePath(moduleName) ?? '';
        if (!this.moduleFileReadable(file)) return { ok: false, error: `module file '${file}' cannot be read` };
        if (this.profileSaveInFlight) {
            this.postponedReloads.push(moduleName);
            return { ok: true, error: null };
        }
        return this.reloadModuleNow(moduleName);
    }

    /** Whether the file a module was installed from is a file that reads —
     *  QFileInfo's isFile() && isReadable() — in the profile or under the
     *  read-only /lua/ namespace. */
    private moduleFileReadable(file: string): boolean {
        if (!file) return false;
        if (this.runtimes.lua?.readBuiltinBytes?.(file)) return true;
        return this.vfs?.stat(file)?.type === 'file';
    }

    /** Reloads put off by a profile save, carried out once it is over. */
    private readonly postponedReloads: string[] = [];

    /** The end of a profile save: the reloads it held up are carried out now,
     *  and only the console is left to tell how they went. */
    private runPostponedReloads(): void {
        while (this.postponedReloads.length > 0 && !this.profileSaveInFlight) {
            const name = this.postponedReloads.shift()!;
            const outcome = this.reloadModuleFromFile(name);
            if (!outcome.ok) {
                this.api.postWarning(`Module "${name}" could not be reloaded: ${outcome.error}`);
            } else if (outcome.error) {
                this.api.postWarning(`Module "${name}" was reloaded, but parts of it are not working: ${outcome.error}`);
            }
        }
    }

    private reloadModuleNow(name: string): InstallOutcome {
        let moduleName = name;
        const vfs = this.vfs;
        if (!vfs) return { ok: false, error: 'no profile VFS available' };
        const id = this.connectionId;
        const pkg = this.findManifest(moduleName);
        if (!pkg || pkg.kind !== 'module') return { ok: false, error: "module doesn't exist" };
        // A module's own install-time script asking for it to be reloaded —
        // by the name its config.lua gave it, which the install could not have
        // known to refuse by the file's — would import the file again on top
        // of the copy still being read in, a second set of every item per
        // round. Refused while it is installing (or already reloading).
        if (this.installing.has(moduleName)) {
            return { ok: false, error: `module "${moduleName}" is still being installed` };
        }
        const file = this.getModulePath(moduleName) ?? moduleXmlAbsolutePath(pkg, vfs) ?? '';
        // Host::reloadModule is a sync uninstall followed by a sync install
        // (uninstallPackage / installPackage with ModuleSync), so a reload says
        // what those say: sysUninstall and sysSyncUninstallModule while the old
        // copy is still loaded, then sysInstall and sysSyncInstallModule once
        // the new one is in. A Mudlet Web-only sysReadModuleEvent stood in for
        // all four, so a handler tracking modules going and coming never saw a
        // reload at all.
        this.raiseEvent('sysUninstall', [moduleName]);
        this.raiseEvent('sysSyncUninstallModule', [moduleName]);
        let data: MudletImportResult;
        const reread: { manifest?: PackageManifest } = {};
        try {
            data = reloadModuleFromVfs(pkg, vfs, this.readPackageConfig, reread);
        } catch (err) {
            // The uninstall half has already run on desktop by the time the
            // install half fails, so the module stays listed with nothing in
            // it — and the reason says so.
            const reason = err instanceof Error ? err.message : String(err);
            useAppStore.getState().installPackage(id, pkg, {
                scripts: [], aliases: [], triggers: [], timers: [], keys: [], buttons: [], warnings: [],
            });
            return { ok: false, error: `${reason}, so the module is now empty` };
        }
        // Desktop re-reads module info only from an archive's config.lua,
        // which replaces whatever a script had set on it. A plain XML module
        // has no config.lua to re-read, so what setModuleInfo put there
        // stays — dropping it on every reload lost fields desktop keeps.
        if (pkg.sourcePath && /\.(mpackage|zip)$/i.test(pkg.sourcePath)) {
            this.moduleInfoOverrides.delete(moduleName);
        }
        // The archive can since have been replaced by one whose config.lua
        // names it differently, and what it holds then goes in under that name:
        // the old one, which holds nothing any more, is no longer listed beside
        // it (Host::reloadModule's installedUnderAnotherName).
        const renamedTo = reread.manifest && reread.manifest.name !== moduleName ? reread.manifest.name : null;
        if (renamedTo) {
            useAppStore.getState().uninstallPackage(id, moduleName);
            this.unloadedModules.delete(moduleName);
            moduleName = renamedTo;
        }
        const installed: PackageManifest = renamedTo
            ? { ...reread.manifest!, kind: 'module', sync: pkg.sync, ...(pkg.priority !== undefined ? { priority: pkg.priority } : {}) }
            : pkg;
        this.noteModuleLoaded(moduleName, data);
        const problems = this.collectInstallProblems(moduleName,
            () => useAppStore.getState().installPackage(id, installed, data), data);
        // A reload is Mudlet's module sync, so it says so the way a sync
        // does — on the event, with whatever in the module does not work,
        // and never on the console, where it would come back on every
        // reload. The file is the one the module was installed from (the
        // .mpackage for an archive, as desktop records it and getModulePath
        // reports), not the XML unpacked out of it.
        this.finishInstall(moduleName);
        this.announceInstallLater(moduleName, 'module', problems,
            () => this.raiseEvent('sysSyncInstallModule', problems ? [moduleName, file, problems] : [moduleName, file]),
            this.moduleLoadedNothing(moduleName, data));
        // Queued behind the install's own events, so a handler hears
        // sysInstall before the sysUninstall that came of it.
        this.carryOutHeldRemovals();
        // Whatever was read before the XML broke is the module now, but it did
        // not load (Host::mModulesLoadedOk), and the caller is told so.
        if (data.parseError) return { ok: false, error: `module '${moduleName}' could not be loaded from '${file}'` };
        return { ok: true, error: problems };
    }

    /** Toggle a module's sync flag. Updates the manifest in the store. */
    setModuleSync(moduleName: string, sync: boolean): void {
        const id = this.connectionId;
        useAppStore.getState().updatePackageManifest(id, moduleName, { sync });
    }

    /** Read a module's sync flag. Returns false if the package isn't a module. */
    getModuleSync(moduleName: string): boolean {
        const pkg = this.findManifest(moduleName);
        return pkg?.kind === 'module' && !!pkg.sync;
    }

    /**
     * Set a module's load priority. Negative values cause its scripts to load
     * before profile scripts on the next full reload. The priority is metadata
     * only — changing it doesn't re-run anything; the new order takes effect on
     * the next profile open or explicit reload.
     */
    setModulePriority(moduleName: string, priority: number): boolean {
        const pkg = this.findManifest(moduleName);
        if (pkg?.kind !== 'module') return false;
        const p = Math.trunc(Number(priority) || 0);
        useAppStore.getState().updatePackageManifest(this.connectionId, moduleName, { priority: p });
        return true;
    }

    /** Read a module's load priority (default 0). Returns 0 for non-modules. */
    getModulePriority(moduleName: string): number {
        const pkg = this.findManifest(moduleName);
        if (pkg?.kind !== 'module') return 0;
        return pkg.priority ?? 0;
    }

    /** List installed module names, in byte order by name — desktop keeps
     *  them in a QMap keyed by name (Host::mInstalledModules), so that is the
     *  order getModules() reports, not the order they were installed in. */
    getModuleNames(): string[] {
        const packages = useAppStore.getState().connectionPackages[this.connectionId] ?? [];
        return packages.filter(p => p.kind === 'module').map(p => p.name).sort(compareCodeUnits);
    }

    /**
     * Write every module flagged to sync back out to its own file.
     *
     * Called by saveProfile, which is the only moment it happens — and the
     * moment it has to: a module shared between profiles carries this one's
     * edits to the others through its file, so a save that skipped this left
     * them in our store alone, to be lost the next time another profile read
     * the module back.
     *
     * Fire-and-forget per module, like syncModule itself: the write is async,
     * and a save reports on what it started rather than waiting.
     */
    saveSyncedModules(): void {
        for (const name of this.getModuleNames()) {
            if (!this.getModuleInfo(name)?.sync) continue;
            if (this.unloadedModules.has(name)) continue;
            this.syncModuleToFile(name).catch(err => {
                const msg = err instanceof Error ? err.message : String(err);
                this.api.printError(`[saveProfile] sync failed for module "${name}": ${msg}`);
            });
        }
    }

    /** Snapshot of a module's manifest, or null if not installed / not a module. */
    getModuleInfo(moduleName: string): PackageManifest | null {
        const pkg = this.findManifest(moduleName);
        return pkg?.kind === 'module' ? { ...pkg } : null;
    }

    /**
     * In-memory custom info fields set via setModuleInfo, and via
     * setPackageInfo for a package still being installed. These mirror
     * Mudlet's mModuleInfo — volatile string→string maps that overlay the
     * manifest-derived fields. An installed package's details are saved to its
     * config.lua instead (see setInfoField).
     */
    private packageInfoOverrides = new Map<string, Map<string, string>>();
    private moduleInfoOverrides = new Map<string, Map<string, string>>();

    /** Manifest's standard info fields as a string→string map (Mudlet's
     *  config.lua-derived package info keys). Empty values are omitted. */
    private manifestInfoBase(pkg: PackageManifest): Record<string, string> {
        // The package author's own declaration, verbatim — see
        // PackageManifest.declaredInfo. This used to synthesise a table from
        // whatever the manifest happened to hold, which meant every package
        // reported an `installed` timestamp and a derived `name` that its
        // config.lua never mentioned, and a package with no config.lua reported
        // a full table where Mudlet reports nothing at all.
        return { ...(pkg.declaredInfo ?? {}) };
    }

    /** Overlay the in-memory custom fields for `name` onto `base` (mutates). */
    private applyInfoOverrides(base: Record<string, string>, overrides: Map<string, Map<string, string>>, name: string): void {
        const ov = overrides.get(name);
        if (ov) for (const [k, v] of ov) base[k] = v;
    }

    /** Mudlet `getPackageInfo(name)`. Manifest fields overlaid with anything set
     *  via setPackageInfo. Empty table when the package is unknown and nothing
     *  was set for that name. */
    getPackageInfo(name: string): Record<string, string> {
        // Packages only: desktop keeps module info in a map of its own
        // (mModuleInfo), so a module's config.lua fields are getModuleInfo's
        // and getPackageInfo of a module's name has nothing to report.
        const pkg = this.findManifest(name);
        const base = pkg && pkg.kind !== 'module' ? this.manifestInfoBase(pkg) : {};
        this.applyInfoOverrides(base, this.packageInfoOverrides, name);
        return base;
    }

    /** Mudlet `setPackageInfo(name, key, value)`. Records a custom info field,
     *  answering why it would not, or null once it has
     *  (TLuaInterpreter::setPackageInfo). */
    setPackageInfo(name: string, key: string, value: string): string | null {
        return this.setInfoField('package', this.packageInfoOverrides, name, key, value);
    }

    /** Mudlet `setModuleInfo(name, key, value)`. Records a custom info field
     *  surfaced by getModuleInfo; see {@link setPackageInfo}. */
    setModuleInfo(name: string, key: string, value: string): string | null {
        return this.setInfoField('module', this.moduleInfoOverrides, name, key, value);
    }

    /**
     * Only for something installed — one being read in counts, so its own
     * scripts can still describe it. Filed for any other name, the details were
     * there for whatever was installed under it later. And `mpackage` is the
     * name it is installed under, so only that same name is accepted for it: a
     * package without a config.lua has no details to start from.
     */
    private setInfoField(kind: 'package' | 'module', overrides: Map<string, Map<string, string>>,
        name: string, key: string, value: string): string | null {
        const manifest = this.findManifest(name);
        const listed = this.installing.has(name)
            || (manifest !== undefined && (manifest.kind === 'module') === (kind === 'module'));
        if (!listed) return `${kind} '${name}' not found`;
        if (key === 'mpackage' && value !== name) {
            return `'mpackage' is the name ${kind} '${name}' is installed under and cannot be changed`;
        }
        // An installed package keeps its details in its config.lua, which is
        // what a profile reads them back from as it loads, so a detail is set
        // by saving it there — and is not set at all when it cannot be saved.
        // A package from a plain XML file has no config.lua, and gets one
        // naming it. (A module's details, and those set while a package is
        // still being installed, stay in memory, as desktop's do.)
        if (kind === 'package' && manifest !== undefined && manifest.kind !== 'module') {
            const details = { ...(manifest.declaredInfo ?? { mpackage: name }), [key]: value };
            const vfs = this.vfs;
            if (vfs && !profileKeepsItsOwnDataIn(name)) {
                try {
                    vfs.writeFile(`${vfs.profilePath}/${name}/config.lua`, packageConfigSource(name, details));
                } catch (err) {
                    const reason = err instanceof Error ? err.message : String(err);
                    return `could not save the details of package '${name}': ${reason}`;
                }
            }
            useAppStore.getState().updatePackageManifest(this.connectionId, name, { declaredInfo: details });
            overrides.get(name)?.delete(key);
            return null;
        }
        let ov = overrides.get(name);
        if (!ov) { ov = new Map(); overrides.set(name, ov); }
        ov.set(key, value);
        if (key === 'mobile') this.session.packageUi.policyChanged();
        return null;
    }

    /**
     * Mudlet `getModulePath(name) → path`. Absolute VFS path of an installed
     * module's XML. Modules referencing a file outside the managed package dir
     * store it verbatim in `xmlVfsPath`; packaged modules store an XML path
     * relative to `<profilePath>/<name>/`. Null when not installed, not a
     * module, or no path is resolvable.
     */
    getModulePath(moduleName: string): string | null {
        const pkg = this.findManifest(moduleName);
        if (pkg?.kind !== 'module') return null;
        // The file the module was installed FROM, which for an archive is the
        // .mpackage the user picked — not the XML we unpacked out of it. Mudlet
        // records the install argument and answers with that; a script uses it
        // to reinstall or to point the user back at their own file, and an
        // internal path inside our unpack directory is no use for either.
        if (pkg.sourcePath) return pkg.sourcePath;
        if (pkg.xmlVfsPath) return pkg.xmlVfsPath;
        const vfs = this.vfs;
        if (!vfs || !pkg.xmlPath) return null;
        return `${vfs.profilePath}/${pkg.name}/${pkg.xmlPath}`;
    }

    /**
     * Install a module from a path inside the profile VFS. Plain XML stays in
     * place (manifest holds the absolute VFS path). Zips/.mpackages extract into
     * the standard pkgDir. This method is reached only via the Lua
     * `installModule()` binding, so on success it raises what desktop's
     * ModuleFromScript install does: sysInstall and sysLuaInstallModule
     * (name, fileName) — not sysInstallPackage or sysInstallModule.
     */
    installModuleFromPath(path: string): InstallOutcome {
        const vfs = this.vfs;
        if (!vfs) {
            const error = 'no profile VFS available';
            this.api.printError(`[installModule] ${error}`);
            return { ok: false, error };
        }
        try {
            const prepared = prepareModuleInstallFromVfsPath(
                path, vfs,
                p => this.runtimes.lua?.readBuiltinBytes?.(p) ?? null,
                this.readPackageConfig,
            );
            // Said here too, because this is a module the user asked for. The
            // syncs and reloads that follow go through reloadModuleFromVfs,
            // which reads no manifest and so cannot repeat it.
            if (prepared.configProblem) this.announceLostManifest(prepared.manifest.name, prepared.configProblem);
            this.restorePackageVariables(prepared.data);
            // Refused rather than reinstalled, like a package — and for the
            // stronger reason: a module carries the user's own edits back out to
            // its file, so installing over one would discard work that exists
            // nowhere else. Decided before commit(), so the refusal costs the
            // installed copy nothing: preparing an archive unpacks it in memory
            // only, and the module's files on disk are never touched.
            if (this.getModuleNames().includes(prepared.manifest.name)) {
                const error = `module ${prepared.manifest.name} is already installed`;
                this.api.printError(`[installModule] ${error}`);
                return { ok: false, error };
            }
            // ...and the other direction: a package already holding the name.
            // See crossKindRefusal.
            const collision = this.crossKindInstallRefusal(prepared.manifest.name, 'module');
            if (collision) {
                this.api.printError(`[installModule] ${collision}`);
                return { ok: false, error: collision };
            }
            prepared.commit();
            const { manifest, data } = prepared;
            this.savePackageVariables(data);
            this.noteModuleLoaded(manifest.name, data);
            // A module whose XML will not read is installed and stays listed,
            // and desktop says it could not be loaded.
            if (data.parseError) this.announceUnreadableContents(manifest.name, data, 'module');
            const problems = this.collectInstallProblems(manifest.name,
                () => useAppStore.getState().installPackage(this.connectionId, manifest, data), data);
            // Host::installPackage raises the generic sysInstall and exactly one
            // detailed event, chosen by how the install was asked for — for
            // Lua's installModule (ModuleFromScript) that is sysLuaInstallModule
            // alone. Raising sysInstallPackage / sysInstallModule as well made a
            // package tracker count every scripted module as a package.
            this.finishInstall(manifest.name);
            this.announceInstallLater(manifest.name, 'module', problems,
                () => this.raiseEvent('sysLuaInstallModule', problems ? [manifest.name, path, problems] : [manifest.name, path]),
                this.moduleLoadedNothing(manifest.name, data));
            this.carryOutHeldRemovals();
            void vfs.flush();
            return { ok: true, error: problems };
        } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            this.api.printError(`[installModule] ${error}`);
            return { ok: false, error };
        }
    }

    /**
     * Uninstall a module by name. Refuses to act on regular packages so callers
     * can keep installPackage/uninstallPackage and installModule/uninstallModule
     * cleanly separated. Modules unlink — the on-disk XML is left in place.
     */
    uninstallModuleByName(moduleName: string): boolean {
        const pkg = this.findManifest(moduleName);
        if (pkg?.kind !== 'module') {
            this.api.printError(`[uninstallModule] not a module: ${moduleName}`);
            return false;
        }
        // Held over while the module is still being read in — see
        // holdRemovalIfInstalling.
        if (this.holdRemovalIfInstalling(moduleName, 'module')) return true;
        // sysUninstall, then the event for the kind of removal that was asked
        // for — reached only via the Lua `uninstallModule()` binding, so
        // Mudlet's Lua-specific one. Not sysUninstallPackage: Host::
        // uninstallPackage raises that for a package alone, and a handler
        // listening for its own package going would take a module of the
        // same name for it.
        this.countRemoval(moduleName);
        this.raiseEvent('sysUninstall', [moduleName]);
        // Nothing more, sync flag or not: sysSyncUninstallModule belongs to a
        // ModuleSync removal (the first half of a reload), and desktop does not
        // raise it when a script uninstalls a module that happens to sync.
        this.raiseEvent('sysLuaUninstallModule', [moduleName]);
        this.unloadedModules.delete(moduleName);
        // Anything setModuleInfo put on it goes with it, so a later install of
        // the same name starts from its own config.lua.
        this.moduleInfoOverrides.delete(moduleName);
        useAppStore.getState().uninstallPackage(this.connectionId, moduleName);
        // Not on a reload, which keeps the module's Lua state and with it the
        // ids of the commands it made.
        this.api.addonCommands.removeOwnedBy(moduleName);
        if (this.vfs) {
            const vfs = this.vfs;
            void uninstallPackageFiles(pkg, vfs).catch(err => {
                console.warn('[ScriptingEngine] failed to remove module files:', err);
            });
        }
        return true;
    }

    private findManifest(name: string): PackageManifest | undefined {
        return (useAppStore.getState().connectionPackages[this.connectionId] ?? []).find(p => p.name === name);
    }

    private applyAliasesFromStore(): void {
        const aliases = useAppStore.getState().connectionAliases[this.connectionId] ?? [];
        this.aliasEngine.loadPerm(aliases, this.uncompilableIds('alias', aliases));
    }

    private applyTriggersFromStore(): void {
        this.triggersDirty = false;
        const triggers = useAppStore.getState().connectionTriggers[this.connectionId] ?? [];
        this.triggerEngine.loadPerm(triggers, this.uncompilableIds('trigger', triggers));
    }

    private scheduleTriggerApply(): void {
        if (this.triggersDirty) return;
        this.triggersDirty = true;
        queueMicrotask(() => {
            if (!this.triggersDirty) return;
            this.applyTriggersFromStore();
        });
    }

    /**
     * Drain any pending coalesced reloads synchronously. Callers that raise
     * events whose handlers may depend on the just-mutated store (e.g.
     * notifyPackageInstalled → sysInstallPackage) must call this between the
     * store update and the event so handlers see the post-mutation engine state.
     */
    flushPendingApplies(): void {
        if (this.triggersReady && this.triggersDirty) this.applyTriggersFromStore();
    }

    private applyTimersFromStore(): void {
        const timers = useAppStore.getState().connectionTimers[this.connectionId] ?? [];
        this.timerEngine.loadPerm(timers, (timer) => {
            // hostSend, not a bare wire send: TTimer::execute calls
            // Host::send(mCommand) with both defaults, so the command is echoed
            // under showSentText, split on the command separator, and run
            // through the aliases like anything else typed. A temporary timer
            // (isTempTimer="yes" in an XML) takes TTimer::execute's tempTimer
            // branch instead: its script runs once, its command is never sent,
            // and it is deleted with everything under it.
            if (timer.command && !timer.temporary) this.hostSend(timer.command);
            if (timer.code && timer.language === 'lua') {
                try {
                    this.runtimes.lua?.run(timer.code, `timer "${timer.name}"`, itemChunkName('timer', timer.name));
                } catch (err) {
                    this.reportEntityError('timer', timer.id, timer.name, err);
                }
            }
            if (timer.temporary) useAppStore.getState().removeTimer(this.connectionId, timer.id);
            this.api.flushOutput();
        }, this.uncompilableIds('timer', timers));
    }

    private applyKeybindingsFromStore(): void {
        const keys = useAppStore.getState().connectionKeybindings[this.connectionId] ?? [];
        this.keyEngine.loadPerm(keys, this.uncompilableIds('key', keys));
    }

    /** What this engine last told the button bar cannot be active, so that
     *  destroy() takes back only its own answer. */
    private publishedInactiveButtons: ReadonlySet<string> | null = null;

    /**
     * Tell the button bar which buttons, toolbars and menus will not compile.
     * Desktop's TAction::compileScript leaves such a one with `mOK_code` false
     * and Tree::activate refuses it, so the toolbar builders leave it off —
     * a toolbar or menu with its buttons — while its switch stays as it was.
     */
    private applyButtonsFromStore(): void {
        const buttons = useAppStore.getState().connectionButtons[this.connectionId] ?? [];
        inactiveButtons.set(this.connectionId, this.uncompilableIds('button', buttons));
        this.publishedInactiveButtons = inactiveButtons.get(this.connectionId);
    }

    /**
     * Run every active push-down button once, in its saved state, as desktop
     * does while a profile loads: TToolBar/TEasyButtonBar::addActionButtons
     * and fillMenu execute each push-down button (menus' too) when
     * `mIsProfileLoadingSequence` is set, with the console's mButtonState set
     * from the saved state first. That is how a state-restoring button script
     * re-applies itself on start (mudlet-web#356). Plain buttons do not run.
     */
    private runPushDownButtonsAtLoad(): void {
        const buttons = useAppStore.getState().connectionButtons[this.connectionId] ?? [];
        const active = buildEffectivelyEnabledIds(buttons, this.uncompilableIds('button', buttons));
        for (const button of buttons) {
            if (button.isGroup || !button.isPushDown || !active.has(button.id)) continue;
            this.executeButton(button, !!button.buttonState);
        }
    }

    /**
     * On profile open, warn about enabled keybindings the browser intercepts
     * above the page (Ctrl+T new tab, Ctrl+W close tab, F12 devtools, …). Native
     * Mudlet packages bind these freely, but in a browser they can never reach
     * Mudlet Web — the warning explains why they "do nothing". Page-level shortcuts
     * Mudlet Web can still capture (Ctrl+R, Ctrl+S, F5, …) are intentionally not
     * flagged: they work while the client is focused, same as in Mudlet.
     * Fired once at load (not on every store change) so it can't spam the output.
     */
    private warnBrowserReservedKeybindings(): void {
        const keys = useAppStore.getState().connectionKeybindings[this.connectionId] ?? [];
        const enabledIds = buildEffectivelyEnabledIds(keys);
        const enabled = keys.filter(k => enabledIds.has(k.id));
        const reserved = findReservedKeybindings(enabled);
        if (reserved.length === 0) return;

        const plural = reserved.length === 1 ? '' : 's';
        this.session.events.emit('message',
            mudletWarn(`${reserved.length} keybinding${plural} may be intercepted by your browser:`),
            'info', Date.now());
        for (const r of reserved) {
            // Point at which keybinding is affected: its editor name and, when it
            // came from an installed package, the package it belongs to.
            const tags: string[] = [];
            if (r.node.name) tags.push(`"${r.node.name}"`);
            if (r.node.packageName) tags.push(`pkg: ${r.node.packageName}`);
            const where = tags.length ? ` (${tags.join(', ')})` : '';
            this.session.events.emit('message',
                mudletWarn(`  • ${r.combo}${where} — ${reservedKeyNote(r.action)}`),
                'info', Date.now());
        }
    }

    private applyScriptsFromStore(): void {
        const next = useAppStore.getState().connectionScripts[this.connectionId] ?? [];
        const prev = this.prevScripts;
        this.prevScripts = next;
        if (prev === next && this.profileScriptsCompiled) return;
        const profileLoad = !this.profileScriptsCompiled;
        this.profileScriptsCompiled = true;
        if (profileLoad) {
            this.scriptHandlerState.clear();
            this.failedScripts.clear();
            this.scriptLoadErrors.clear();
        } else {
            const live = new Set(next.map(s => s.id));
            for (const id of [...this.failedScripts]) if (!live.has(id)) this.failedScripts.delete(id);
            for (const id of [...this.scriptLoadErrors.keys()]) if (!live.has(id)) this.scriptLoadErrors.delete(id);
            for (const id of [...this.scriptCompiledAt.keys()]) if (!live.has(id)) this.scriptCompiledAt.delete(id);
        }

        this.syncScriptHandlersFrom(next);

        // Then the bodies — only where desktop compiles a script, which is NOT
        // when it is switched on: ScriptUnit::enableScript only flips the flag,
        // so a script never compiled stays that way (its handler then finds no
        // function), and one already compiled is not run again.
        //  - Profile load: ScriptUnit::compileAll compiles every script under a
        //    root that is active, children whatever their own switch says;
        //    modules are compiled as they are imported, active or not.
        //  - Afterwards: a script that is new or whose code changed is compiled
        //    by TScript::setScript / the XML import, active or not.
        if (profileLoad) { this.compileProfileScripts(next); return; }
        const prevById = new Map(prev.map(s => [s.id, s] as const));
        for (const { s } of this.scriptLoadOrder(next)) {
            if (s.language !== 'lua') continue;
            const was = prevById.get(s.id);
            if (!was || was.language !== 'lua' || was.code !== s.code) this.reloadScript(s);
        }
    }

    /**
     * Mudlet-style module load priority: scripts owned by modules with a
     * negative priority load before profile scripts; non-negative priorities
     * load after. Within a priority bucket, original array order is preserved
     * so existing trees stay deterministic. Profile-owned scripts (no
     * packageName) are treated as priority 0. Equal priorities: the profile
     * before its modules (its XML is read before any module installs), and
     * modules by name among themselves.
     */
    private scriptLoadOrder(list: ScriptNode[]): Array<{ s: ScriptNode; mod: boolean }> {
        const priorityMap = this.modulePriorityMap();
        const isModuleScript = (s: ScriptNode): boolean => !!s.packageName && priorityMap.has(s.packageName);
        return list
            .map((s, idx) => ({ s, idx, prio: priorityFor(s, priorityMap), mod: isModuleScript(s) }))
            .sort((a, b) => a.prio - b.prio || Number(a.mod) - Number(b.mod)
                || moduleNameOrder(a.s, b.s, priorityMap) || a.idx - b.idx);
    }

    /**
     * ScriptUnit::compileAll at profile load. Desktop walks its live tree and
     * asks each root whether it is active only when it reaches it, so a body
     * that runs earlier can switch a later script on or off, replace its code
     * or remove it, and the walk honours that. Here every step re-reads the
     * store, and first takes in whatever the last body changed (handler
     * activity, a body setScript replaced) — the store subscription is not
     * attached yet on a first load, and the walk has to see the change before
     * it moves on either way.
     */
    private compileProfileScripts(initial: ScriptNode[]): void {
        const order = this.scriptLoadOrder(initial).map(({ s, mod }) => ({ id: s.id, mod }));
        const compiled = new Set<string>();
        this.compiledThisLoad = compiled;
        let list: ScriptNode[] | null = null;
        let byId = new Map<string, ScriptNode>();
        try {
            for (const { id, mod } of order) {
                this.applyScriptsFromStore();
                const now = useAppStore.getState().connectionScripts[this.connectionId] ?? [];
                if (now !== list) { list = now; byId = new Map(now.map(n => [n.id, n] as const)); }
                const s = byId.get(id);
                if (!s || s.language !== 'lua' || compiled.has(id)) continue;
                if (!mod && !this.scriptRootActive(s, byId)) continue;
                this.reloadScript(s);
            }
            this.applyScriptsFromStore();
        } finally {
            this.compiledThisLoad = null;
        }
        this.reportScriptsThatFailedToLoad();
    }

    /**
     * Host::reportScriptsThatFailedToLoad: once the profile's scripts have run
     * — at open, and again after a reset — one warning names every switched-on
     * script whose body failed, in script-list order, so a broken script is
     * not lost among the errors that scrolled past. Module scripts are left
     * out, as on desktop: a module of positive priority runs its scripts only
     * after this, so reporting the others would make the warning depend on a
     * module's priority.
     */
    private reportScriptsThatFailedToLoad(): void {
        const priorityMap = this.modulePriorityMap();
        const names = (useAppStore.getState().connectionScripts[this.connectionId] ?? [])
            .filter(s => this.failedScripts.has(s.id) && s.enabled
                && !(s.packageName && priorityMap.has(s.packageName)))
            .map(s => s.name);
        if (names.length === 0) return;
        this.postMainMessage(`[ WARN ]  - These scripts failed to run when the profile loaded: "${names.join('", "')}". `
            + 'Open them in the editor to see why.');
    }

    /** Whether the root `s` sits under is switched on — what compileAll asks
     *  of each root before compiling its subtree. */
    private scriptRootActive(s: ScriptNode, byId: ReadonlyMap<string, ScriptNode>): boolean {
        let node: ScriptNode = s;
        const visited = new Set<string>();
        while (node.parentId && !visited.has(node.id)) {
            visited.add(node.id);
            const parent = byId.get(node.parentId);
            if (!parent) break;
            node = parent;
        }
        return node.enabled;
    }

    /**
     * Event-handler lists (Host::mEventHandlerMap). Every script that lists
     * events is registered, enabled or not — desktop registers them as the XML
     * is read and asks isActive() && ancestorsActive() only when an event comes
     * (TScript::callEventHandler). isActive() wants the body to have compiled
     * too, so a script that failed, or sits under one that did, is registered
     * inactive. Registration order is load order: the profile's own tree
     * first, then modules by priority, which install after it
     * (mudlet::slot_connectionDialogueFinished). Only what changed since the
     * last sync is sent.
     */
    private syncScriptHandlersFrom(list: ScriptNode[]): void {
        const activeIds = buildEffectivelyEnabledIds(list, this.failedScripts);
        const priorityMap = this.modulePriorityMap();
        const isModuleScript = (s: ScriptNode): boolean =>
            !!s.packageName && priorityMap.has(s.packageName);
        const registrationOrder = list
            .map((s, idx) => ({ s, idx, mod: isModuleScript(s), prio: priorityFor(s, priorityMap) }))
            .sort((a, b) => Number(a.mod) - Number(b.mod) || (a.mod ? a.prio - b.prio : 0)
                || moduleNameOrder(a.s, b.s, priorityMap) || a.idx - b.idx);
        const handlerUpdates: ScriptHandlerEntry[] = [];
        const seen = new Set<string>();
        for (const { s } of registrationOrder) {
            if (s.language !== 'lua') continue;
            const events = (s.eventHandlers ?? []).filter(e => e !== '');
            const had = this.scriptHandlerState.get(s.id);
            if (events.length === 0) continue;
            seen.add(s.id);
            const state = { name: s.name, active: activeIds.has(s.id), key: events.join('\n') };
            if (had && had.name === state.name && had.active === state.active && had.key === state.key) continue;
            this.scriptHandlerState.set(s.id, state);
            handlerUpdates.push({ id: s.id, name: s.name, active: state.active, events });
        }
        for (const id of [...this.scriptHandlerState.keys()]) {
            if (seen.has(id)) continue;
            this.scriptHandlerState.delete(id);
            handlerUpdates.push({ id, name: '', active: false, events: [] });
        }
        if (handlerUpdates.length > 0) this.syncScriptHandlers(handlerUpdates);
    }

    private syncScriptHandlers(entries: ScriptHandlerEntry[]): void {
        if (this.disposed) return;
        const rt = this.runtimes.lua;
        if (rt) { rt.syncScriptHandlers(entries); return; }
        this.runtimeReady
            .then(rt => { if (!this.disposed) rt.syncScriptHandlers(entries); })
            .catch(() => {});
    }

    /** Map of module name → priority. Profile (no packageName) is implicitly 0. */
    private modulePriorityMap(): Map<string, number> {
        const map = new Map<string, number>();
        const packages = useAppStore.getState().connectionPackages[this.connectionId] ?? [];
        for (const p of packages) {
            if (p.kind === 'module') map.set(p.name, p.priority ?? 0);
        }
        return map;
    }

    private initRuntime(): Promise<IScriptingRuntime> {
        // VFS is already mounted (injected by App); just build the runtime over it.
        return this.createRuntime(this.vfs);
    }

    // ── EngineHost ───────────────────────────────────────────────────────────
    // The rest of the interface is satisfied by methods the engine already had
    // (toggleScriptByName, createPermTrigger, installModuleFromPath, …). Only
    // these seven existed solely as inline arrows in the old wiring block, so
    // they get real methods here.

    /** Run a chunk of Lua on behalf of a clicked hyperlink. */
    runLinkCode(code: string): void {
        const lua = this.runtimes.lua;
        if (!lua) return;
        try {
            lua.run(code, 'link');
        } catch (err) {
            this.api.printError(`[link] ${describeThrown(err, 'link')}`);
        }
        this.api.flushOutput();
    }

    /**
     * Mudlet `Host::send(cmd, wantPrint, dontExpandAliases = false)` — the one
     * path every command the player types, and every item's built-in `command`
     * field, travels down. Three stages, in this order:
     *
     *   1. echo the **whole, unsplit** text under the showSentText mode;
     *   2. split it on the profile's command separator;
     *   3. run each part through the aliases, and put on the wire whatever no
     *      alias consumed.
     *
     * The order is the point. Echoing before the alias pass is why typing an
     * alias shows the text you typed even though the alias swallows it — and
     * why the alias's own command field, arriving back here in turn, is echoed
     * again as a second line. Splitting after the echo is why `n;;s` echoes as
     * one line but sends two commands.
     *
     * Lua `send()` skips only stage 3 ({@link ScriptingAPI.send}); Mudlet's
     * `expandAlias(text, echo)` is exactly this function.
     */
    hostSend(text: string, echo = true): void {
        // What the echo hands back is what gets split: an echoed command has
        // gained printCommand's line feed, which can leave an empty command
        // for the aliases (a `^$` alias on empty Enter) — see echoSentCommand.
        const asSent = this.session.echoSentCommand(text, echo);
        const parts = splitSentCommands(asSent, this.api.getCommandSeparator());
        // Nothing but separators (or nothing at all) still reaches the game
        // as a bare line feed, and never sees the aliases — Mudlet returns
        // early from its "allow sending blank commands" branch.
        if (parts.length === 0) { this.api.sendData(''); return; }
        for (const part of parts) {
            if (!this.processInput(part)) this.api.sendData(part);
        }
    }

    /** Mudlet `expandAlias(text, echo)` — `Host::send` with both defaults, i.e.
     *  "run this as though I had typed it". */
    expandAlias(text: string, echo: boolean): void {
        this.hostSend(text, echo);
    }

    /** Mudlet `reconnect()` — redial the last URL, refused during teardown. */
    requestReconnect(): boolean {
        if (this.disposed) { this.refuseDuringTeardown('reconnect()'); return false; }
        if (this.session.reconnect()) return true;
        // Nothing dialled yet this session, so there is no "last URL" to redial.
        // Mudlet's reconnect() works regardless — it re-reads the profile's
        // configured server — so fall back to that rather than doing nothing.
        const conn = useAppStore.getState().connections.find(c => c.id === this.connectionId);
        if (!conn) return false;
        const url = connectionUrl(conn, useAppStore.getState().client.userProxyUrl);
        if (!url) return false;
        this.session.connect(url);
        return true;
    }

    /** Raise sysDataSendRequest; true means a handler called denyCurrentSend(). */
    dispatchSendRequest(text: string): boolean {
        return this.runtimes.lua?.dispatchSendRequest(text) ?? false;
    }

    /**
     * The refusal for installing something under a name the *other* kind is
     * already using, or null when the name is free of it.
     *
     * A package and a module may not share one name. Uninstall removes items by
     * name alone, so a name held both ways loses both halves' items whichever
     * half is removed — the user uninstalls a package and a module's triggers
     * and scripts go with it, unwarned. Each half also displaced the other from
     * its own listing, so nothing in the UI revealed the collision first
     * (issue #104).
     *
     * Desktop refuses both directions with these two sentences
     * (`Host::installPackage`, Host.cpp:2567 and :2584) and deliberately lets a
     * profile that already holds the combination go on loading — only a *fresh*
     * install is turned away, or a profile saved before the check existed would
     * become unopenable. Here that exemption needs no flag: reopening a profile
     * replays its modules through `reloadModuleFromVfs`, which never reaches
     * this, so only the install entry points below can be refused.
     *
     * Asked after the name is settled, never before: `config.lua` can rename an
     * archive to anything at all, so the file's own name answers nothing.
     */
    crossKindInstallRefusal(name: string, installing: 'package' | 'module'): string | null {
        const held = installing === 'package'
            ? this.getModuleNames().includes(name)
            : this.getPackageNames().includes(name);
        if (!held) return null;
        const other = installing === 'package' ? 'module' : 'package';
        return `A ${other} called "${name}" is already installed. `
            + 'Please uninstall it first or choose a different name.';
    }

    /** Names of every package installed in this profile. */
    getPackageNames(): string[] {
        // Packages only. Mudlet keeps modules in a list of their own and
        // getPackages() does not see them — a module is a shared thing the user
        // syncs between profiles, a package is installed into one, and a script
        // deciding whether to install something has to be able to tell them
        // apart. Listing both meant installPackage refused a name that was only
        // ever installed as a module.
        return (useAppStore.getState().connectionPackages[this.connectionId] ?? [])
            .filter(p => p.kind !== 'module')
            .map(p => p.name);
    }

    /** What the module's config.lua declared, with Lua-set overrides applied.
     *  The same contract as getPackageInfo — see manifestInfoBase. This used to
     *  hand back the whole manifest, so callers saw Mudlet Web's own bookkeeping
     *  (installedAt, sourceFile, and latterly declaredInfo itself) alongside the
     *  fields the module author actually wrote. */
    getModuleInfoRecord(name: string): Record<string, unknown> | null {
        const info = this.getModuleInfo(name);
        if (!info) return null;
        const rec: Record<string, string> = this.manifestInfoBase(info);
        this.applyInfoOverrides(rec, this.moduleInfoOverrides, name);
        return rec;
    }

    /** Rewrite VFS-relative url(...) references to service-worker paths. */
    rewriteCss(css: string): string {
        const v = this.vfs;
        if (!v) return css;
        return rewriteVfsUrlsInCss(css, this.connectionId, v);
    }

    /** Rewrite VFS-relative `<img src>` / inline-style refs in Lua-supplied
     *  HTML to service-worker paths. */
    rewriteHtml(html: string): string {
        const v = this.vfs;
        if (!v) return html;
        return rewriteVfsUrlsInHtml(html, this.connectionId, v);
    }

    /** Raw-bytes reader for synchronous binary consumers (setMovie's GIF
     *  decoder). ProfileVFS resolves leading-slash paths absolutely (so
     *  getMudletHomeDir()-prefixed paths work) and relative ones against the
     *  profile root. */
    readFileBytes(path: string): Uint8Array | null {
        // The read-only /lua/ namespace too, as Lua's io.open sees it — where
        // the spec corpus keeps its fixture images.
        const builtin = this.runtimes.lua?.readBuiltinBytes?.(path);
        if (builtin) return builtin;
        const v = this.vfs;
        if (!v) return null;
        try {
            return v.readBinaryFile(path);
        } catch {
            return null;
        }
    }

    writeFileBytes(path: string, bytes: Uint8Array): boolean {
        const v = this.vfs;
        if (!v) return false;
        try {
            v.writeBinaryFile(path, bytes);
            return true;
        } catch {
            return false;
        }
    }

    configDirectory(): string | null {
        const v = this.vfs;
        if (!v) return null;
        // Mudlet works this out the same way round: the profile directory is
        // <config>/profiles/<name>, so the configuration directory is what is
        // left when that tail comes off. Mudlet Web mounts profiles at
        // /profiles/<connectionId>, which leaves the VFS root.
        const dir = v.profilePath.replace(/\/profiles\/[^/]*$/, '');
        return dir === v.profilePath ? null : dir;
    }

    /**
     * The VFS paths a media name may refer to, most likely first. An absolute
     * path is taken as it stands (getMudletHomeDir().."/media/x.wav" is the
     * common package idiom), falling back to reading it as profile-relative
     * for the older "/media/x.wav" spelling. A relative name is looked up in
     * the profile's media/ directory first, where Mudlet resolves it, then
     * against the profile root ("media/x.wav" as packages have long written it).
     */
    private mediaPathCandidates(path: string): string[] {
        const v = this.vfs;
        if (!v) return [];
        if (path.startsWith('/')) {
            return path === v.profilePath || path.startsWith(`${v.profilePath}/`)
                ? [path]
                : [path, `${v.profilePath}${path}`];
        }
        return [`${v.profilePath}/media/${path}`, `${v.profilePath}/${path}`];
    }

    /**
     * The file a media name plays: the first of its {@link mediaPathCandidates}
     * that exists, as a full VFS path. A `*` or `?` in the file name is a
     * wildcard, as in Mudlet's TMedia, and plays one of the files it matches,
     * picked at random. A URL is returned as it is; a name that matches no
     * file is null, which the SoundManager refuses without listing it.
     */
    private resolveMediaPath(name: string): string | null {
        const v = this.vfs;
        if (!v || /^https?:|^data:|^blob:/.test(name)) return name;
        const wild = /[*?]/.test(name);
        for (const abs of this.mediaPathCandidates(name)) {
            if (!wild) {
                if (v.exists(abs)) return abs;
                continue;
            }
            const slash = abs.lastIndexOf('/');
            const dir = abs.slice(0, slash);
            if (/[*?]/.test(dir)) continue;
            const pattern = globToRegExp(abs.slice(slash + 1));
            let entries: string[];
            try { entries = v.readdir(dir); } catch { continue; }
            const matches = entries.filter(e => pattern.test(e) && v.stat(`${dir}/${e}`)?.type === 'file');
            if (matches.length > 0) return `${dir}/${matches[Math.floor(Math.random() * matches.length)]}`;
        }
        return null;
    }

    /** Sound/video loader: absolute URLs hit the network; everything else is
     *  read from the mounted profile VFS (see {@link mediaPathCandidates}). */
    private async loadMediaBytes(path: string): Promise<ArrayBuffer | null> {
        if (/^https?:|^data:|^blob:/.test(path)) {
            const res = await fetch(path);
            if (!res.ok) return null;
            return await res.arrayBuffer();
        }
        const v = this.vfs;
        if (!v) return null;
        for (const abs of this.mediaPathCandidates(path)) {
            try {
                if (!v.exists(abs)) continue;
                const bytes = v.readBinaryFile(abs);
                const out = new ArrayBuffer(bytes.byteLength);
                new Uint8Array(out).set(bytes);
                return out;
            } catch {
                /* try the next candidate */
            }
        }
        return null;
    }

    private createRuntime(vfs: ProfileVFS | null): Promise<IScriptingRuntime> {
        return LuaRuntime.create(this.api, vfs, this.proxyUrlGetter).then(rt => {
            this.runtimes.lua = rt;
            // A terminated WASM module can't be revived, and the timer pump is
            // the only thing that would keep calling into it on its own — every
            // other caller is driven by MUD output or user input. Stopping it
            // here is what turns "one error a second forever" into one line.
            rt.onFatalError = () => { this.timerEngine.destroy(); };
            // Sound loader: absolute URLs hit the network; everything else is
            // resolved against the mounted profile VFS so package-bundled sounds
            // work out of the box.
            this.session.sounds.setLoader(path => this.loadMediaBytes(path));
            // A name is played from the file it finds, so the media events
            // carry that file's full path, as desktop's do — and a wildcard
            // name plays one of the files it matches.
            this.session.sounds.setPathResolver(name => this.resolveMediaPath(name));
            // VideoManager reuses the same VFS-or-URL loader as sounds.
            this.session.videos.setLoader(path => this.loadMediaBytes(path));
            this.session.videos.setMountPoint(() => this.session.windows.getMainViewportElement());
            this.session.videos.setSurfaceFinder(key => this.session.videoSurface(key));
            this.session.videos.onStarted = (file, path, key, tag) => this.raiseEvent('sysMediaStarted', [file, path, 'video', key, tag]);
            this.session.videos.onEnded = (file, path, key, tag) => this.raiseEvent('sysMediaFinished', [file, path, 'video', key, tag]);
            this.session.videos.onMediaCaption = (info) => this.printClosedCaption(info);
            this.triggerEngine.setLuaEval((code) => {
                const lua = this.runtimes.lua;
                return lua ? lua.evalTriggerPattern(code) : false;
            });
            // Perm colorTrigger patterns delegate to the same buffer scan the
            // tempColorTrigger binding uses — both inspect the line that
            // beginLine() just appended to the main console.
            this.triggerEngine.setColorMatcher((fg, bg, window) => this.api.currentLineColorRuns(fg, bg, window));
            // The runaway-creation report goes to the main console, where the
            // player is already looking at the line it could not finish.
            this.triggerEngine.setRunawayReporter(text => this.api.postSystemMessage(text));
            // Capture positions are recorded at match time; text a trigger
            // inserts into its own line has to move them with it.
            this.api.setCaptureShiftHook((at, delta, replaced) => rt.shiftCaptureSpans(at, delta, replaced));
            // What the engine does to a trigger it stops as a runaway: a
            // temporary one is removed, a permanent one only switched off —
            // there being no removal API for one, and the player's own copy
            // having to survive being stopped.
            this.triggerEngine.setPermDisabler(nodeId => {
                const node = (useAppStore.getState().connectionTriggers[this.connectionId] ?? [])
                    .find(t => t.id === nodeId);
                if (node?.temporary) this.removeTriggerSubtree(nodeId);
                else useAppStore.getState().updateTrigger(this.connectionId, nodeId, { enabled: false });
            });
            return rt;
        }).catch(err => {
            const msg = err instanceof Error ? err.message : String(err);
            console.error('[ScriptingEngine] Lua runtime init failed:', err);
            this.api.printError(`[scripting] Lua runtime init failed: ${msg}`);
            throw err;
        });
    }

    /**
     * Raise sysInstall / sysInstallPackage. The caller is expected to have
     * just committed the package's items to the appStore — our subscription
     * loads the new scripts synchronously inside that commit, so by the time
     * this method runs the package's event handlers are already registered.
     */
    notifyPackageInstalled(packageName: string, fileName?: string, problems?: string | null): void {
        this.notifyInstalled(packageName, problems);
        // sysInstall carries the name; the detailed event carries the file it
        // came from as well (Host::installPackage raises both). A handler that
        // reacts to an install often wants the source — to read the archive's
        // own resources, or to tell the user where it came from — and had no way
        // to get it. Omitted rather than sent empty when unknown, which is the
        // case for the packages seeded on profile open.
        // What does not work in the package rides along as the last argument,
        // for a handler that installs on a script's behalf and reports it.
        if (problems) {
            this.raiseEvent('sysInstallPackage', [packageName, fileName ?? '', problems]);
            return;
        }
        this.raiseEvent('sysInstallPackage', fileName ? [packageName, fileName] : [packageName]);
    }

    /** The half of an install every kind shares: apply the new items, register
     *  their fonts and raise the generic sysInstall. The caller raises the one
     *  detailed event that fits how the install was asked for. */
    private notifyInstalled(name: string, problems?: string | null): void {
        this.finishInstall(name);
        this.raiseEvent('sysInstall', problems ? [name, problems] : [name]);
    }

    /** Everything an install does once its items are in, short of saying so:
     *  apply them and register the package's fonts. */
    private finishInstall(name: string): void {
        this.flushPendingApplies();
        // Host::installPackage ends every install by moving the temporary
        // triggers behind the permanent ones, whatever the package held.
        this.triggerEngine.reorderAfterPackageImport(
            useAppStore.getState().connectionTriggers[this.connectionId] ?? []);
        this.registerPackageFonts(name);
    }

    /** How many times each package or module has been removed — Host's
     *  mRemovalsOf. A reload's own removal is not counted: it puts the same
     *  module straight back. */
    private readonly removalsOf = new Map<string, number>();

    private countRemoval(name: string): void {
        this.removalsOf.set(name, (this.removalsOf.get(name) ?? 0) + 1);
    }

    /** A module whose XML broke before anything was read in has nothing
     *  running, so it is not announced (Host's moduleLoadedNothing). */
    private moduleLoadedNothing(name: string, data: MudletImportResult): boolean {
        return this.unloadedModules.has(name) && !!data.nothingRead;
    }

    /**
     * Raise an install's sysInstall and then its detailed event on the next
     * pass of the event loop, as Host::installPackage does (a zero-timer), so
     * everything the install set up - its variables above all - is in place
     * before a handler runs. An install undone before then is not announced,
     * nor is the detailed event raised once a sysInstall handler has taken it
     * away again: its errors would be stale by then.
     */
    private announceInstallLater(
        name: string,
        kind: 'package' | 'module',
        problems: string | null,
        detailed: () => void,
        loadedNothing = false,
    ): void {
        const removalsBefore = this.removalsOf.get(name) ?? 0;
        const stillInstalled = (): boolean =>
            (kind === 'package' ? this.getPackageNames() : this.getModuleNames()).includes(name)
            && (this.removalsOf.get(name) ?? 0) === removalsBefore;
        this.timerEngine.addTemp(0, () => {
            if (this.disposed || loadedNothing || !stillInstalled()) return;
            this.raiseEvent('sysInstall', problems ? [name, problems] : [name]);
            if (!stillInstalled()) return;
            detailed();
        });
    }

    /** Re-register every installed package's fonts on profile open. See the
     *  call site in `start()` and {@link registerPackageFonts}. */
    private refreshInstalledPackageFonts(): void {
        const vfs = this.vfs;
        if (!vfs) return;
        const manifests = useAppStore.getState().connectionPackages[this.connectionId] ?? [];
        void refreshPackageFonts(manifests, vfs).then(({ warnings }) => {
            for (const warning of warnings) this.api.printError(`[package fonts] ${warning}`);
        }).catch(err => {
            const msg = err instanceof Error ? err.message : String(err);
            this.api.printError(`[package fonts] refresh failed: ${msg}`);
        });
    }

    /**
     * Register the fonts one just-installed package ships — desktop's
     * `Host::installPackageFonts` (Host.cpp:3513), called from `installPackage`
     * at :2802. Without it a package's font unpacked correctly and was then
     * never handed to the browser, so nothing in the profile could use it and
     * nothing said why (issue #103).
     *
     * The faces are in `document.fonts` — so `getAvailableFonts()` lists them
     * and `setFont` takes them — before this returns, which is before the
     * caller raises sysInstall/sysInstallPackage: a package that sets its own
     * font in its install handler finds it there, as on desktop (#438). Only
     * the parse finishes later (`FontFace.load()` is async), and a font is not
     * a reason to hold up an install that has otherwise succeeded — desktop's
     * `loadFont` reports and carries on too.
     *
     * Failures reach the error log rather than the console, because a font that
     * will not load is a defect in the package, which is exactly what the
     * Errors tab is for.
     */
    private registerPackageFonts(packageName: string): void {
        const vfs = this.vfs;
        if (!vfs) return;
        const manifest = this.findManifest(packageName);
        if (!manifest) return;
        void installPackageFonts(manifest, vfs).then(({ warnings }) => {
            for (const warning of warnings) {
                this.api.printError(`[package "${packageName}"] ${warning}`);
            }
        }).catch(err => {
            const msg = err instanceof Error ? err.message : String(err);
            this.api.printError(`[package "${packageName}"] font registration failed: ${msg}`);
        });
    }

    /**
     * Raise sysUninstall / sysUninstallPackage. Call this BEFORE removing the
     * package's items from the store so the package's own handlers (and the
     * scripts they live in) are still loaded when the event fires.
     */
    notifyPackageUninstalled(packageName: string, kind: 'package' | 'module' = 'package'): void {
        this.countRemoval(packageName);
        this.raiseEvent('sysUninstall', [packageName]);
        // Host::uninstallPackage's detailed event names the kind of removal:
        // sysUninstallPackage for a package, sysUninstallModule for a module a
        // player removed from the package manager (PackageModuleType::
        // ModuleFromUI). A script's uninstallModule() raises its own
        // sysLuaUninstallModule (uninstallModuleByName) and never reaches here.
        this.raiseEvent(kind === 'module' ? 'sysUninstallModule' : 'sysUninstallPackage', [packageName]);
    }

    /**
     * Stage a File dropped on a window into the profile VFS, then raise Mudlet's
     * sysDropEvent(filepath, suffix, x, y, name) with the resulting VFS path. The
     * bundled packageDrop handler (Other.lua) picks it up and routes acceptable
     * suffixes to verbosePackageInstall / verboseModuleInstall — so dropping an
     * XML/.mpackage/.zip onto the main console or a userwindow installs it, the
     * same as Mudlet. Non-package files just land in the profile home dir, which
     * matches the harmless no-op packageDrop does for unrecognised suffixes.
     */
    private async stageDroppedFile(file: File, x: number, y: number, id: string): Promise<void> {
        const vfs = this.vfs;
        if (!vfs) return;
        const name = file.name || 'dropped-file';
        const dest = `${vfs.profilePath}/${name}`;
        try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            vfs.writeBinaryFile(dest, bytes);
            await vfs.flush();
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.api.printError(`[drop] could not stage ${name}: ${msg}`);
            return;
        }
        const dot = name.lastIndexOf('.');
        const suffix = dot >= 0 ? name.slice(dot + 1) : '';
        this.raiseEvent('sysDropEvent', [dest, suffix, x, y, id]);
    }

    /**
     * Install a package from a path inside the VFS. Reads the bytes synchronously,
     * commits to the store (which loads scripts into Lua synchronously via the
     * store subscription), then raises sysInstallPackage. The disk flush happens
     * in the background. Returns { ok: false, error } on any failure (file
     * missing, parse error, etc.) — the error string is both printed to the
     * script log and handed back to Lua for Mudlet's (ok, err) contract.
     */
    installPackageFromVfsPath(path: string): InstallOutcome {
        // Before anything else, the path included: a script's install waits
        // out a profile save that is running and then gives its real answer
        // (TLuaInterpreter::installPackage's waitOutAProfileSave). Putting it
        // off and answering true there and then told a script an install had
        // happened that had not even been tried, and a failing one was only
        // ever said on the console once the save was over.
        this.waitOutProfileSave();
        const vfs = this.vfs;
        if (!vfs) {
            const error = 'no profile VFS available';
            this.api.printError(`[installPackage] ${error}`);
            return { ok: false, error };
        }
        // Mudlet's own wordings (Host::installPackage), because scripts read
        // them: verbosePackageInstall prints the reason, and the corpus asserts
        // each one. An empty path is its own complaint — it means the caller
        // built the path wrong, not that a file is missing.
        if (!path) {
            const error = 'no package file was actually given';
            this.api.printError(`[installPackage] ${error}`);
            return { ok: false, error };
        }
        // A path may name the read-only /lua/ namespace rather than the profile:
        // that is where the spec corpus keeps its fixture packages, and Lua's own
        // io.open sees both. Checked first so a builtin cannot be shadowed by a
        // profile file of the same name.
        const builtin = this.runtimes.lua?.readBuiltinBytes?.(path) ?? null;
        if (!builtin && !vfs.exists(path)) {
            // The closing quote matters: without it the reason runs straight
            // into whatever a caller appends, and Package_spec checks for it.
            const error = `could not open file '${path}'`;
            this.api.printError(`[installPackage] ${error}`);
            return { ok: false, error };
        }
        try {
            const buf = builtin ?? vfs.readBinaryFile(path);
            const filename = path.split('/').pop() || path;
            if (/\.(mpackage|zip)$/i.test(filename)) this.clearAwayCrashedUnpacking();
            const prepared = preparePackageInstall(filename, buf, vfs, {
                sourcePath: path,
                readConfig: this.readPackageConfig,
            });
            // Said on the install the user asked for, and only there — a module
            // is re-read on every profile save and on every reloadModule(), and
            // repeating it would be the same sentence over and over about a
            // manifest they were told about once already.
            if (prepared.configProblem) this.announceLostManifest(prepared.manifest.name, prepared.configProblem);
            // A package whose XML will not read installs anyway and stays
            // listed — the same as a module whose XML will not load — so what
            // changes is that it is SAID. Silence left the player with a
            // package that is listed, owns nothing, and gives no reason.
            // Not for one nothing could be read out of: that is refused below,
            // and the refusal is the whole of what is said.
            if (prepared.data.parseError && !prepared.data.nothingRead) {
                this.announceUnreadableContents(prepared.manifest.name, prepared.data);
            }
            // Everything the reader could not make sense of but carried on past
            // — a pattern type from a later Mudlet, a key code nothing maps to.
            // The package installs either way; these say what it will not do,
            // and a silent fallback is a trigger that looks installed and
            // matches something other than what its author wrote.
            for (const warning of prepared.data.warnings) this.api.postError(warning);
            this.restorePackageVariables(prepared.data);
            // ...except a package nothing at all could be read out of: listed,
            // it would be an empty package in the profile. Refused before
            // anything is written, so it leaves neither its folder nor the
            // details its config.lua filed. A file from a later Mudlet is
            // refused in the words the console was just given.
            // An archive is moved into the folder of its name before anything
            // is read out of it, so a clash there is what refuses it - unless
            // the folder is an installed package's, which is refused for that.
            if (prepared.moveClash && !this.getPackageNames().includes(prepared.manifest.name)
                && !this.getModuleNames().includes(prepared.manifest.name)) {
                return { ok: false, error: prepared.moveClash };
            }
            const { nothingRead } = prepared.data;
            if (nothingRead) {
                const error = nothingRead === 'newer'
                    ? prepared.data.parseError!
                    : `the contents of package "${prepared.manifest.name}" could not be read`;
                return { ok: false, error };
            }
            // Refused, not replaced: a second install would silently discard
            // whatever the user had changed in the first, and a script looping
            // over a package list would do it repeatedly.
            //
            // The guard sits between prepare and commit because it used to sit
            // after the install had already wiped the package's directory — so
            // the refusal deleted the files of the copy it was declining to
            // replace, leaving a package that was listed and had no files
            // behind it, unrepairable because re-installing hit the same
            // refusal. Nothing has been written at this point.
            if (this.getPackageNames().includes(prepared.manifest.name)) {
                const error = `package ${prepared.manifest.name} is already installed`;
                this.api.printError(`[installPackage] ${error}`);
                return { ok: false, error };
            }
            // ...and refused just as firmly when a *module* holds the name; see
            // crossKindRefusal. Same place in the sequence, for the same reason:
            // after config.lua has settled the name, before anything is written.
            const collision = this.crossKindInstallRefusal(prepared.manifest.name, 'package');
            if (collision) {
                this.api.printError(`[installPackage] ${collision}`);
                return { ok: false, error: collision };
            }
            // Last of the three, and only reached when no package or module
            // holds the name: a folder standing on its own where config.lua
            // wants to be renamed. Left exactly as it was found — installing
            // over it wiped whatever was there, and reading it registered the
            // contents of a folder this archive never unpacked.
            if (prepared.occupiedFolder) {
                const error = `a folder called "${prepared.occupiedFolder}" is already in the profile,`
                    + ' so the package could not be unpacked under that name';
                this.api.printError(`[installPackage] ${error}`);
                return { ok: false, error };
            }
            prepared.commit();
            const { manifest, data } = prepared;
            // Read into the profile as the profile's own HostPackage is.
            if (prepared.hostSettings && Object.keys(prepared.hostSettings).length > 0) {
                useAppStore.getState().patchConnectionProfile(this.connectionId, prepared.hostSettings);
                if (prepared.hostSettings.outputBorders) this.session.windows.applyMainBorders();
            }
            this.savePackageVariables(data);
            const problems = this.collectInstallProblems(manifest.name,
                () => useAppStore.getState().installPackage(this.connectionId, manifest, data), data);
            this.finishInstall(manifest.name);
            this.announceInstallLater(manifest.name, 'package', problems,
                () => this.raiseEvent('sysInstallPackage', problems ? [manifest.name, path, problems] : [manifest.name, path]));
            this.carryOutHeldRemovals();
            void vfs.flush();
            this.saveAfterPackageChange();
            return { ok: true, error: problems };
        } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            this.api.printError(`[installPackage] ${error}`);
            return { ok: false, error };
        }
    }

    /**
     * Handle a `Client.GUI` GMCP message: download the URL and install the
     * resulting package. Honors `client.allowMudPackageInstall` (default true,
     * undefined = true). Deduplicates against previously-installed packages
     * via `manifest.sourceUrl` + `manifest.sourceVersion` so the same MUD
     * telling us to install on every connect doesn't churn the file system.
     * The server's declared version is recorded as `sourceVersion` and never
     * overwrites the package's own `version` — matching Mudlet, which keeps it
     * in a separate `Host::mServerGUI_Package_version`.
     */
    /**
     * Dispatch a parsed `!!SOUND` / `!!MUSIC` tag to the SoundManager. `Off`
     * stops playback; otherwise the file is resolved against `<profile>/media/`
     * (downloading from `U=` on cache miss) and the resulting VFS path is
     * handed to the SoundManager.
     */
    /**
     * Print a closed caption for a media play/stop, when `enableClosedCaption`
     * is on (Mudlet's `TMedia::printClosedCaption`). The line is emitted as
     * normal main-output text so it renders, is logged, and rides the screen-
     * reader announce path — exactly as Mudlet's `mpConsole->print()` does.
     */
    private printClosedCaption(info: MediaCaptionInfo): void {
        if (!this.api.getConfig('enableClosedCaption')) return;
        this.session.events.emit('message', formatClosedCaption(info), 'caption', Date.now());
    }

    private async handleMspCommand(command: MspCommand): Promise<void> {
        const debug = debugMspEnabled();
        // Any tag carrying U= updates the default base URL. Alteraeon (and
        // others) use `!!SOUND(Off U=https://.../wav_v1/)` at session start to
        // point us at the media location, then send subsequent tags without U=.
        if (command.url) this.mspBaseUrl = command.url;
        const isOff = command.file === 'Off';
        if (isOff) {
            if (command.kind === 'sound') this.session.sounds.stopSounds();
            else this.session.sounds.stopMusic(command.type ? { tag: command.type } : {});
            if (debug) console.debug(`[mudlet.msp] dispatch stop ${command.kind}`, command.type ? `tag=${command.type}` : '');
            return;
        }
        const name = await this.resolveMspMedia(command);
        if (!name) return;
        // MSP is server-driven, so it rides the 'game' mute gate (muteMediaGame).
        const opts: PlayMusicOptions = { name, origin: 'game' };
        if (command.volume !== undefined) opts.volume = command.volume;
        if (command.loops !== undefined) opts.loops = command.loops;
        if (command.priority !== undefined) opts.priority = command.priority;
        if (command.type) opts.tag = command.type;
        if (command.kind === 'music') {
            if (command.continueIfPlaying) opts.continue = true;
            if (debug) console.debug('[mudlet.msp] dispatch playMusic', opts);
            void this.session.sounds.playMusic(opts);
        } else {
            if (debug) console.debug('[mudlet.msp] dispatch playSound', opts);
            void this.session.sounds.playSound(opts);
        }
    }

    /**
     * Resolve an MSP `file` (+ optional `U=` base URL) to a VFS-relative path
     * the SoundManager loader can read. Per the MSP spec `U=` is a *directory*
     * the filename is appended to (not a full URL). Downloads land in
     * `<profile>/media/` and are reused on subsequent plays and across page
     * reloads. Returns null when the file can't be located or fetched.
     */
    private async resolveMspMedia(command: MspCommand): Promise<string | null> {
        // Per-command U= wins; otherwise use the default set by an earlier tag
        // (often the Alteraeon-style `Off U=...` boot directive).
        const baseUrl = command.url ?? this.mspBaseUrl;
        return this.resolveMediaFile(command.file ?? '', baseUrl, '[mudlet.msp]', debugMspEnabled());
    }

    /**
     * Last-resort media location when a server plays a file without ever
     * announcing where it lives — neither an MSP `U=` nor a GMCP
     * `Client.Media.Default { url }`. Mudlet guesses the MUD's own website:
     * `https://www.<host>/media/` (TMedia::parseUrl). The host is the telnet
     * host — for a `websocket`-mode profile, the endpoint's hostname — the same
     * value getConnectionInfo() reports, standing in for Mudlet's `Host::mUrl`.
     *
     * The one deviation from Mudlet: it prepends `www.` unconditionally, which
     * turns an already-qualified `www.example.com` into `www.www.example.com`.
     * We skip the prefix when the host already carries it. Returns undefined
     * when there's no host to guess from, so the caller reports "no base URL"
     * rather than fetching a nonsense URL.
     */
    private defaultMediaLocation(): string | undefined {
        const host = this.api.getConnectionInfo().host.trim();
        if (!host) return undefined;
        const qualified = /^www\./i.test(host) ? host : `www.${host}`;
        return `https://${qualified}/media/`;
    }

    /**
     * Resolve a media `file` (+ optional base `url` directory) to its absolute
     * VFS path under the profile's `media/` the SoundManager loader can read,
     * downloading and caching it on a miss (raising sysDownloadDone /
     * sysDownloadError for the download, as TMedia does). Shared by MSP (`resolveMspMedia`) and the GMCP media
     * protocol (`handleClientMedia`). The whole filename — including any
     * subdirectories — is appended to the base URL and mirrored under `media/`,
     * so the cache layout matches the server's. `..`/`.` segments are rejected
     * so a hostile server can't escape the cache root. With no base URL at all,
     * {@link defaultMediaLocation} guesses one from the MUD's host. Returns null
     * when the file can't be located or fetched.
     */
    private async resolveMediaFile(
        file: string,
        baseUrl: string | undefined,
        logPrefix: string,
        debug: boolean,
    ): Promise<string | null> {
        const vfs = this.vfs;
        if (!vfs) {
            if (debug) console.debug(`${logPrefix} no profile VFS — cannot resolve media`);
            return null;
        }
        const raw = (file ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
        const segments = raw.split('/').filter(s => s.length > 0);
        const cleanSegments: string[] = [];
        for (const seg of segments) {
            if (seg === '.' || seg === '..') {
                if (debug) console.debug(`${logPrefix} rejecting traversal segment in "${file}"`);
                return null;
            }
            const clean = seg.replace(/[^\w.\-]/g, '_').replace(/^\.+/, '');
            if (!clean) {
                if (debug) console.debug(`${logPrefix} empty segment after sanitising "${file}"`);
                return null;
            }
            cleanSegments.push(clean);
        }
        if (cleanSegments.length === 0) {
            if (debug) console.debug(`${logPrefix} empty filename "${file}"`);
            return null;
        }
        // `_profile/` and `_absolute/` hold the copies a script's own
        // playSoundFile makes of files outside media/; a game's file there
        // would be played in place of the script's (case-insensitively, as
        // the folder is one on macOS and Windows). TMedia refuses both MSP and
        // GMCP names in them — to play and to download alike.
        const firstFolder = cleanSegments.length > 1 ? cleanSegments[0].toLowerCase() : '';
        if (firstFolder === '_profile' || firstFolder === '_absolute') {
            if (debug) console.debug(`${logPrefix} rejecting "${file}": a folder kept for scripts' copies`);
            return null;
        }
        const cleanFile = cleanSegments.join('/');
        const vfsPath = `media/${cleanFile}`;
        const absPath = `${vfs.profilePath}/${vfsPath}`;
        // The absolute path is what's played and what the media events carry:
        // Mudlet plays from `<profile>/media/<file>` (TMediaData's
        // mediaAbsolutePathFileName), so sysMediaStarted/Finished report it.
        if (vfs.exists(absPath)) {
            if (debug) console.debug(`${logPrefix} cache hit ${vfsPath}`);
            return absPath;
        }
        // No announced location — fall back to the MUD's own website, the way
        // Mudlet's TMedia::parseUrl does for MSP and GMCP media.
        const effectiveBase = baseUrl ?? this.defaultMediaLocation();
        if (!effectiveBase) {
            if (debug) console.debug(`${logPrefix} "${cleanFile}" not in media/ and no base URL`);
            return null;
        }
        if (!baseUrl && debug) console.debug(`${logPrefix} no announced base URL — guessing ${effectiveBase}`);
        let downloadUrl: string;
        try {
            // Appended, as TMedia::parseUrl appends it, rather than resolved
            // against the base: `http://x/sounds` + `zap.wav` is
            // `http://x/sounds/zap.wav`, and a base with a query keeps it in
            // front of the name (`.../query?set=1/zap.wav`), where URL
            // resolution would drop the query and the last path segment.
            const base = effectiveBase.endsWith('/') ? effectiveBase : `${effectiveBase}/`;
            downloadUrl = new URL(base + cleanFile).toString();
        } catch {
            if (debug) console.debug(`${logPrefix} invalid base URL "${baseUrl}"`);
            return null;
        }
        // Media is fetched from the network only (TMedia::downloadFile): any
        // other scheme is refused, and told the way a failed download is, so
        // a script waiting on the media learns the request is over.
        if (!/^https?:$/i.test(new URL(downloadUrl).protocol)) {
            if (debug) console.debug(`${logPrefix} refusing non-HTTP(S) media URL ${downloadUrl}`);
            this.raiseEvent('sysDownloadError',
                [`Media can only be downloaded from an http:// or https:// URL, not "${downloadUrl}"`, absPath]);
            return null;
        }
        // TMedia::slot_writeFile reports every media download to scripts:
        // sysDownloadDone(path, bytes) once it is saved, sysDownloadError(error,
        // path) when it isn't — no response table, unlike downloadFile's.
        let bytes: Uint8Array;
        try {
            bytes = await downloadFromUrl(downloadUrl, this.proxyUrlGetter());
            vfs.writeBinaryFile(absPath, bytes);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (debug) console.debug(`${logPrefix} download failed ${downloadUrl}: ${msg}`);
            this.raiseEvent('sysDownloadError', [msg, absPath]);
            return null;
        }
        if (debug) console.debug(`${logPrefix} downloaded ${downloadUrl} → ${vfsPath} (${bytes.byteLength} bytes)`);
        this.raiseEvent('sysDownloadDone', [absPath, bytes.byteLength]);
        return absPath;
    }

    /**
     * Handle a GMCP media message (`Client.Media.Play/Load/Stop/Pause/Default`).
     * Mirrors Mudlet's `TMedia` MediaProtocolGMCP. The payload is the already-
     * parsed JSON body; `action` is the lowercased segment after `Client.Media`
     * (a bare `Client.Media` is Default, as in TMedia::parseGMCP). Server-
     * driven, so playback rides the `game` mute gate like MSP, and a Stop or
     * Pause reaches only server media — never what a script started.
     */
    private async handleClientMedia(action: string, value: unknown): Promise<void> {
        const debug = debugGmcpEnabled();
        // Per-profile opt-out (undefined/true = allowed), Mudlet's
        // mAcceptServerMedia. Bail before anything is resolved or downloaded —
        // this is a hard block, not the `game` mute gate (which still fetches
        // and plays, silently). Mudlet drops the message just as early, in
        // cTelnet::setGMCPVariables and again atop TMedia::parseGMCP, and it
        // still advertises "Client.Media 2" in Core.Supports.Set either way,
        // so MudClient's handshake stays untouched.
        if (useAppStore.getState().connectionProfile[this.connectionId]?.allowServerMedia === false) {
            if (debug) console.debug(`[mudlet.gmcp] media ${action} ignored (disabled in settings)`);
            return;
        }
        const obj: Record<string, unknown> =
            value && typeof value === 'object' && !Array.isArray(value)
                ? (value as Record<string, unknown>)
                : {};
        const str = (k: string): string => {
            const v = obj[k];
            return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
        };
        const num = (k: string): number | undefined => {
            const v = obj[k];
            if (typeof v === 'number' && Number.isFinite(v)) return v;
            if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
            return undefined;
        };
        const bool = (k: string): boolean | undefined => {
            const v = obj[k];
            if (typeof v === 'boolean') return v;
            if (typeof v === 'string') return v.toLowerCase() === 'true';
            return undefined;
        };

        // Mudlet lowercases a tag as it parses one (parseJSONByMediaTag), so a
        // server's "A" and "a" name the same group in events and filters alike.
        const tagOf = (): string | undefined => str('tag').toLowerCase() || undefined;

        if (action === 'default') {
            // Client.Media.Default { url } — remember the base directory for
            // later Play/Load messages that omit their own url.
            const url = str('url');
            if (url) this.gmcpMediaDefaultUrl = url;
            if (debug) console.debug(`[mudlet.gmcp] media default url=${url || '(none)'}`);
            return;
        }

        if (action === 'stop') {
            // Client.Media.Stop [{ name, type, tag, key, fadeout }] — stop
            // matching media (everything when no filters are given).
            const type = str('type').toLowerCase();
            const name = str('name') || undefined;
            const key = str('key') || undefined;
            const tag = tagOf();
            const priority = num('priority');
            const fadeout = num('fadeout');
            const fadeaway = bool('fadeaway') === true;
            if (!type || type === 'video') this.session.videos.stop({ name, key, tag, origin: 'game' });
            if (!type || type === 'music') {
                this.session.sounds.stopMusic({ name, key, tag, fadeout, fadeaway, origin: 'game' });
            }
            if (!type || type === 'sound') {
                this.session.sounds.stopSounds({ name, key, tag, priority, fadeout, fadeaway, origin: 'game' });
            }
            if (debug) console.debug(`[mudlet.gmcp] media stop type=${type || 'all'}`);
            return;
        }

        if (action === 'pause') {
            // Client.Media.Pause [{ name, type, tag, key }] — hold matching
            // server media where it is; a Play of the same name and key
            // resumes it. It must never fall through to Play.
            const type = str('type').toLowerCase();
            const filter = {
                name: str('name') || undefined,
                key: str('key') || undefined,
                tag: tagOf(),
                priority: num('priority'),
                origin: 'game' as const,
            };
            if (!type || type === 'video') {
                this.session.videos.pause({ name: filter.name, key: filter.key, tag: filter.tag, origin: 'game' });
            }
            if (!type || type === 'music') this.session.sounds.pauseMusic(filter);
            if (!type || type === 'sound') this.session.sounds.pauseSounds(filter);
            if (debug) console.debug(`[mudlet.gmcp] media pause type=${type || 'all'}`);
            return;
        }

        // Client.Media 2 placement: a pan is a number (or a string reading as
        // one) held to -100..100; a direction a word or degrees. One that is
        // neither is ignored (TMedia::parseJSONByMediaPan / ...Direction).
        const panOf = (): number | undefined => {
            const p = num('pan');
            if (p === undefined) return undefined;
            const held = Math.max(-100, Math.min(100, p));
            return held >= 0 ? Math.floor(held + 0.5) : Math.ceil(held - 0.5);
        };
        const directionOf = (): string | undefined => {
            const d = obj.direction;
            const c = typeof d === 'number' ? canonicalMediaDirection(d)
                : typeof d === 'string' ? canonicalMediaDirection(d) : '';
            return c || undefined;
        };

        if (action === 'listener') {
            // Client.Media.Listener { facing } — the way the player now faces.
            // A script's own choice is remembered apart (TMedia::setListenerFacing).
            const f = obj.facing;
            const facing = typeof f === 'number' ? canonicalMediaDirection(f)
                : typeof f === 'string' ? canonicalMediaDirection(f) : '';
            if (!this.session.sounds.setListenerFacing(facing, 'game') && debug) {
                console.debug('[mudlet.gmcp] media listener ignored (not a compass direction or degrees)');
            }
            return;
        }

        if (action === 'update') {
            // Client.Media.Update { name|key|tag, volume, pan, direction,
            // duration } — move the server's sounds that it picks out. One
            // naming nothing would move every sound the game has, so it is
            // ignored (TMedia::parseJSONForMediaUpdate).
            // A type only narrows the selection: without one, music moves too.
            const type = str('type').toLowerCase();
            if (type && type !== 'sound' && type !== 'music') return;
            const kinds: ('sound' | 'music')[] = type ? [type as 'sound' | 'music'] : ['sound', 'music'];
            const filter = { name: str('name') || undefined, key: str('key') || undefined, tag: tagOf(), origin: 'game' as const, kinds };
            if (!filter.name && !filter.key && !filter.tag) return;
            const volume = num('volume');
            const duration = num('duration');
            const change = {
                volume: volume === undefined ? undefined : Math.round(Math.max(1, Math.min(100, volume))),
                pan: panOf(),
                direction: directionOf(),
                glideMs: duration === undefined ? 0 : Math.max(0, Math.round(duration)),
            };
            this.session.sounds.updateSounds(filter, change);
            for (const pending of this.gmcpMediaDownloads) {
                if (pendingPlayMatches(pending, filter)) pending.apply(change);
            }
            return;
        }

        if (action !== 'play' && action !== 'load') {
            if (debug) console.debug(`[mudlet.gmcp] media ${action} ignored (unknown message)`);
            return;
        }

        // A type is matched case-insensitively; one Mudlet doesn't know — or one
        // that isn't a string at all — is refused rather than played as a sound.
        // Absent, null and "" all mean sound.
        const rawType = obj.type;
        if (rawType !== undefined && rawType !== null && typeof rawType !== 'string') return;
        const type = (typeof rawType === 'string' && rawType ? rawType : 'sound').toLowerCase();
        if (type !== 'sound' && type !== 'music' && type !== 'video') {
            if (debug) console.debug(`[mudlet.gmcp] media ${action} refused: unknown type "${type}"`);
            return;
        }

        // Play / Load both need a resolved file — except a Play that names no
        // file, which can still resume what the server paused by its key or
        // tag alone (TMedia::playMedia looks for a paused player before it
        // looks at the file).
        const name = str('name');
        if (type === 'video' && action === 'play'
            && this.session.videos.resume({ name: name || undefined, key: str('key') || undefined, tag: tagOf(), origin: 'game' })) return;
        if (!name) {
            if (action === 'play' && type !== 'video') {
                this.session.sounds.resume(type === 'music' ? 'music' : 'sound', {
                    key: str('key') || undefined, tag: tagOf(), origin: 'game',
                });
            }
            return;
        }
        const baseUrl = str('url') || this.gmcpMediaDefaultUrl || undefined;
        if (type === 'video' && action === 'play' && bool('stream')) {
            // Played from its address as it arrives, and not kept.
            const base = baseUrl ?? this.defaultMediaLocation();
            const url = base ? videoStreamUrl(base, name) : null;
            if (url) this.playGameVideo(url, name, { str, num, bool, tag: tagOf() });
            else if (debug) console.debug(`[mudlet.gmcp] media cannot stream "${name}" from "${base ?? ''}"`);
            return;
        }
        // A Load is left alone while it downloads: given a volume, it would play.
        const pending = action === 'play' && type !== 'video'
            ? new PendingGmcpPlay(type === 'music' ? 'music' : 'sound', name, str('key') || undefined, tagOf())
            : null;
        if (pending) this.gmcpMediaDownloads.add(pending);
        let resolved: string | null;
        try {
            resolved = await this.resolveMediaFile(name, baseUrl, '[mudlet.gmcp] media', debug);
        } finally {
            if (pending) this.gmcpMediaDownloads.delete(pending);
        }
        if (!resolved) return;

        if (action === 'load') {
            // Client.Media.Load — preload/cache only, don't play. A video is in
            // the cache by now; only a sound has anything to decode.
            if (type !== 'video') this.session.sounds.preload(resolved);
            if (debug) console.debug(`[mudlet.gmcp] media load ${resolved}`);
            return;
        }

        // action === 'play'.
        if (type === 'video') {
            // No volume means the file is only fetched, as on desktop.
            if (num('volume') === 0) return;
            this.playGameVideo(resolved, name, { str, num, bool, tag: tagOf() });
            return;
        }
        const opts: PlayMusicOptions = { name: resolved, origin: 'game' };
        const volume = num('volume');
        if (volume !== undefined) opts.volume = volume;
        const loops = num('loops');
        if (loops !== undefined) opts.loops = loops;
        const fadein = num('fadein');
        if (fadein !== undefined) opts.fadein = fadein;
        const fadeout = num('fadeout');
        if (fadeout !== undefined) opts.fadeout = fadeout;
        const start = num('start');
        if (start !== undefined) opts.start = start;
        const finish = num('finish');
        if (finish !== undefined) opts.finish = finish;
        const key = str('key');
        if (key) opts.key = key;
        const tag = tagOf();
        if (tag) opts.tag = tag;
        const priority = num('priority');
        if (priority !== undefined) opts.priority = priority;

        if (type === 'sound') {
            const pan = panOf();
            if (pan !== undefined) opts.pan = pan;
            const direction = directionOf();
            if (direction) opts.direction = direction;
        }
        pending?.applyTo(opts);

        if (type === 'music') {
            // Mudlet's music `continue` defaults to true — a repeat Play of the
            // same track is ignored while it's already playing.
            opts.continue = bool('continue') ?? true;
            if (debug) console.debug('[mudlet.gmcp] media playMusic', opts);
            void this.session.sounds.playMusic(opts);
        } else {
            if (debug) console.debug('[mudlet.gmcp] media playSound', opts);
            void this.session.sounds.playSound(opts);
        }
    }

    /** Plays a Client.Media video, from its file or its address. */
    private playGameVideo(path: string, name: string, { str, num, bool, tag }: {
        str: (k: string) => string;
        num: (k: string) => number | undefined;
        bool: (k: string) => boolean | undefined;
        tag: string | undefined;
    }): void {
        void this.session.videos.play(path, {
            name, tag, origin: 'game',
            key: str('key') || undefined,
            volume: num('volume'),
            loops: num('loops'),
            start: num('start'),
            finish: num('finish'),
            continue: bool('continue'),
            close: bool('close'),
            caption: str('caption') || undefined,
        });
    }

    /** Mudlet's `cTelnet::postMessage`: a client notice on the main console,
     *  written to the buffer as well as the renderer so getLines() and the
     *  cursor APIs see the line the player reads (see ScriptingAPI.postInfo). */
    private postMainMessage(text: string): void {
        const styled = mudletPostMessage(text);
        this.session.consoles.get('main')?.appendLine(new AnsiAwareBuffer(styled));
        this.session.events.emit('message', styled, 'info', Date.now());
    }

    /**
     * A `Client.GUI` offer, after its gmcp table update. Mudlet
     * (cTelnet::setGMCPVariables) ignores the whole message when the profile
     * refuses server packages; otherwise it acts on the install, and then — if
     * the game declined the built-in starter UI with `{"baseui": false}` —
     * raises sysServerGuiInstalled with no package named, the same event an
     * installed interface raises. The install's synchronous part (its
     * "Downloading" notice) runs first, as it does on desktop; the download
     * itself settles later.
     */
    private handleClientGui(value: unknown): void {
        if (!this.serverGuiAccepted()) return;
        void this.handleClientGuiInstall(value);
        if (clientGuiDeclinesBaseUi(value)) {
            this.raiseEvent('sysServerGuiInstalled', []);
        }
    }

    /** Raise gmcp.Char, gmcp.Char.Items, gmcp.Char.Items.List for an incoming
     *  "Char.Items.List", each with the leaf's full key (parseJSON's events). */
    private emitGmcpEvents(path: string): void {
        const fullKey = `gmcp.${path}`;
        let token = 'gmcp';
        for (const segment of path.split('.')) {
            token += `.${segment}`;
            this.emit(token, [fullKey]);
        }
    }

    /** Mudlet's `mAcceptServerGUI` — the profile's `allowMudPackageInstall`,
     *  where undefined means allowed. */
    private serverGuiAccepted(): boolean {
        return useAppStore.getState().connectionProfile[this.connectionId]?.allowMudPackageInstall !== false;
    }

    /** The `Client.GUI` package being downloaded and installed. */
    private guiInstall: { offer: GuiOffer; downloading: boolean; abort: AbortController } | null = null;
    /** `Client.GUI` offers made while another package was on its way, so they
     *  install one after the other in the order offered: a game may offer
     *  several at once, say its interface and a mapper
     *  (cTelnet::mWaitingGUIPackages). */
    private waitingGuiOffers: GuiOffer[] = [];

    /**
     * Act on a `Client.GUI` offer (cTelnet::handleGUIPackageOffer). Resolves
     * once the offer is dealt with: installed, failed, not wanted, or replaced
     * by a later offer of the same package.
     */
    private handleClientGuiInstall(value: unknown): Promise<void> {
        const parsed = parseClientGuiPayload(value);
        if (!parsed) return Promise.resolve();

        // Per-profile opt-out. handleClientGui already dropped the offer, as
        // Mudlet does without a word; this keeps the install itself honest.
        if (!this.serverGuiAccepted()) return Promise.resolve();

        return new Promise(settle => {
            const offer: GuiOffer = {
                ...parsed,
                fileName: filenameFromUrl(parsed.url),
                upgradeDeclined: clientGuiDeclinesUpgrade(value),
                settle,
            };
            // Whatever the game offered before for this package, the latest
            // offer stands.
            this.waitingGuiOffers = this.waitingGuiOffers.filter(waiting => {
                if (waiting.fileName !== offer.fileName) return true;
                waiting.settle();
                return false;
            });
            if (!this.guiOfferWanted(offer)) {
                settle();
                return;
            }
            const running = this.guiInstall;
            if (running?.downloading && running.offer.fileName === offer.fileName) {
                // The package being downloaded, offered again: start over.
                this.guiInstall = null;
                running.abort.abort();
                running.offer.settle();
                this.waitingGuiOffers.unshift(offer);
            } else {
                this.waitingGuiOffers.push(offer);
            }
            this.startNextGuiInstall();
        });
    }

    /** The installed copy of the package an offer is for, if any. */
    private installedGui(offer: GuiOffer): PackageManifest | undefined {
        // Found by its URL, or else by the name desktop derives from that URL,
        // which is how desktop finds it: a package the player installed by hand
        // is then upgraded (from version -1, nothing having been recorded)
        // rather than installed over.
        const installed = useAppStore.getState().connectionPackages[this.connectionId] ?? [];
        const urlName = clientGuiPackageName(offer.url);
        return installed.find(p => p.sourceUrl === offer.url)
            ?? installed.find(p => p.kind !== 'module' && p.name === urlName);
    }

    private guiOfferWanted(offer: GuiOffer): boolean {
        // Already installed, and the server names no newer delivery revision →
        // no-op. Compared against sourceVersion (what the server said last
        // time), never the package's own version — see isClientGuiRedelivery.
        const existing = this.installedGui(offer);
        if (isClientGuiRedelivery(existing, offer.version)) return false;
        // {"upgrade": false}: a game whose interface updates itself from Lua
        // wants it installed when missing and otherwise left alone — the
        // package's own reinstall resets the recorded version, so without
        // this the next offer would replace the updated copy
        // (cTelnet::parseGUIUpgradeDeclinedFromJSON).
        return !(existing && offer.upgradeDeclined);
    }

    /** Lets the downloaded package a profile save is holding back go ahead
     *  (cTelnet::mGUIPackageAwaitsInstall). */
    private heldGuiInstall: (() => void) | null = null;

    /** Carry on with what a profile save held up: the package waiting to be
     *  installed, or an upgrade waiting to start. */
    private resumeGuiInstalls(): void {
        const held = this.heldGuiInstall;
        this.heldGuiInstall = null;
        held?.();
        this.startNextGuiInstall();
    }

    /** Take up the next waiting `Client.GUI` offer, unless one is still on its
     *  way (cTelnet::startNextGUIPackageDownload). */
    private startNextGuiInstall(): void {
        if (this.disposed || !this.serverGuiAccepted()) {
            for (const offer of this.waitingGuiOffers) offer.settle();
            this.waitingGuiOffers = [];
        }
        while (!this.guiInstall && this.waitingGuiOffers.length > 0) {
            // The old copy of an upgraded package cannot be removed while the
            // profile is being saved, as it is after an install. The end of the
            // save comes back here (profileSaveEnded).
            if (this.profileSaveInFlight && this.installedGui(this.waitingGuiOffers[0])) return;
            const offer = this.waitingGuiOffers.shift()!;
            // It may have been installed some other way while it waited.
            if (!this.guiOfferWanted(offer)) {
                offer.settle();
                continue;
            }
            const run = { offer, downloading: true, abort: new AbortController() };
            this.guiInstall = run;
            void this.installGuiOffer(run).finally(() => {
                offer.settle();
                if (this.guiInstall !== run) return;
                this.guiInstall = null;
                this.startNextGuiInstall();
            });
        }
    }

    private async installGuiOffer(run: NonNullable<ScriptingEngine['guiInstall']>): Promise<void> {
        const { url, version, fileName } = run.offer;
        const existing = this.installedGui(run.offer);

        const vfs = this.vfs;
        if (!vfs) {
            this.api.printError(`[Client.GUI] no profile VFS available`);
            return;
        }

        // An upgrade takes the old version out first, through the ordinary
        // uninstall (cTelnet::handleGUIPackageInstallationAndUpgrade): its
        // sysUninstall/sysUninstallPackage handlers tear down what it built,
        // and its items and files go. Installing over it instead left the old
        // version's event handlers running beside the new one's.
        if (existing) {
            this.postMainMessage(`[ INFO ]  - Upgrading the GUI to new version '${version}' from version `
                + `'${existing.sourceVersion ?? '-1'}' (url='${url}').`);
            if (!this.uninstallPackageByName(existing.name)) {
                this.postMainMessage(`[ WARN ]  - Could not remove "${existing.name}" to upgrade it. `
                    + 'The game will offer the upgrade again.');
                return;
            }
        }

        const displayName = fileName.replace(/\.[^.]+$/, '') || 'package';
        this.postMainMessage(`[ INFO ]  - Downloading and installing package '${displayName}' (url='${url}').`);

        let bytes: Uint8Array;
        try {
            bytes = await downloadFromUrl(url, this.proxyUrlGetter(), run.abort.signal);
        } catch (err) {
            // Called off for a newer offer of the same package.
            if (this.guiInstall !== run) return;
            // cTelnet::slot_replyFinished posts this whether or not the profile
            // shows script errors in main: the game's offer failed, not a script.
            const msg = err instanceof Error ? err.message : String(err);
            this.postMainMessage(`[ WARN ]  - Package download failed from '${url}', reason: ${msg}`);
            return;
        }
        if (this.guiInstall !== run || this.disposed) return;
        run.downloading = false;

        // A package that arrives while the profile is being saved is installed
        // once the save is over, and holds up the offers behind it until then
        // (cTelnet::installDownloadedGUIPackage). Another save may have started
        // by the time this runs again.
        while (this.profileSaveInFlight) {
            await new Promise<void>(resolve => { this.heldGuiInstall = resolve; });
            if (this.disposed) return;
        }

        try {
            const { manifest, data } = installPackageFromBytes(fileName, bytes, vfs);
            const finalManifest: PackageManifest = {
                ...manifest,
                sourceUrl: url,
                ...(version ? { sourceVersion: version } : {}),
            };
            // Make the extracted files durable BEFORE registering the package.
            // ZenFS keeps writes in memory until sync() (ProfileVFS.flush), so a
            // fire-and-forget flush is lost if the page is killed or wedges
            // first — leaving the package recorded in profile.json with nothing
            // on disk. Scripts then load fine (they live in the store) while the
            // package's data files are simply gone, which is how f2ce-tools'
            // bundled map databases went missing and its importer reported
            // "File not found". Registering only after the bytes have landed
            // means the failure mode is "not installed", which the next
            // Client.GUI delivery repairs, instead of a half-install that
            // dedupe treats as complete.
            await vfs.flush();
            this.loadPackageVariables(data);
            useAppStore.getState().installPackage(this.connectionId, finalManifest, data);
            this.notifyPackageInstalled(finalManifest.name);
            // Mudlet 5.0 (ctelnet.cpp, after installPackage) — tell scripts the
            // game supplied its own interface, so a starter UI can step out of
            // the way. The bundled mudlet-base-ui listens for this and calls
            // BaseUI.standAside; without it both interfaces sit on screen at
            // once, since we install that package by default.
            //
            // Mudlet passes the name it derived from the download's filename,
            // because that is also what it registers the package under. We
            // register under the manifest name instead (an mpackage's config.lua
            // can disagree with its filename), and BaseUI matches the name it
            // stored against `getPackages()` and against `sysUninstallPackage`
            // to decide when to come back — so the manifest name is the one that
            // round-trips here.
            this.raiseEvent('sysServerGuiInstalled', [finalManifest.name]);
            const versionSuffix = finalManifest.version ? ` v${finalManifest.version}` : '';
            this.session.events.emit('message',
                mudletInfo(`installed ${finalManifest.name}${versionSuffix}`),
                'info', Date.now());
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.api.printError(`[Client.GUI] install failed: ${msg}`);
        }
    }

    /** Guards against overlapping downloads — Mudlet TMap::mImportRunning. */
    private mapDownloadRunning = false;

    /**
     * Mudlet TMap::downloadMap + slot_replyFinished: fetch the map the game
     * published (GMCP `Client.Map` MMP location, or an explicit URL), load it
     * into the map store, and raise `sysMapDownloadEvent` once it has parsed
     * successfully. Like Mudlet, `.xml` locations go through the XML map
     * importer and everything else through the binary `.dat` reader.
     * `onlyIfEmpty` leaves a map that gained rooms during the download alone.
     */
    async downloadMap(remoteUrl?: string, onlyIfEmpty = false): Promise<boolean> {
        if (this.mapDownloadRunning) {
            this.session.events.emit('message',
                mudletWarn('a map download is already in progress — wait for it to complete before retrying'),
                'info', Date.now());
            return false;
        }
        const url = remoteUrl || this.session.windows.mmpMapLocation;
        if (!url) {
            this.api.printError('[downloadMap] no map URL known — the game has not sent a GMCP Client.Map location');
            return false;
        }
        let pathname = url;
        try { pathname = new URL(url).pathname; } catch { /* keep raw url for the extension check */ }
        const isXml = pathname.toLowerCase().endsWith('.xml');
        this.mapDownloadRunning = true;
        try {
            this.session.events.emit('message',
                mudletInfo('Map download initiated, please wait...'), 'info', Date.now());
            let bytes: Uint8Array;
            try {
                bytes = await downloadFromUrl(url, this.proxyUrlGetter());
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.api.printError(`[downloadMap] download failed: ${msg}`);
                return false;
            }
            if (onlyIfEmpty && !this.session.windows.mapStore.isEmpty()) {
                this.session.events.emit('message',
                    mudletInfo('... map downloaded but not used, as your map has rooms now.'), 'info', Date.now());
                return false;
            }
            this.session.events.emit('message',
                mudletInfo('... map downloaded and stored, now parsing it...'), 'info', Date.now());
            let ok: boolean;
            if (isXml) {
                ok = this.session.windows.loadMapXml(new TextDecoder().decode(bytes));
            } else {
                // Copy into a standalone ArrayBuffer — the download may be a view
                // into a larger buffer, and the load transfers what it's given.
                // The streamed load keeps the UI responsive (and drives the map
                // panel's progress bar) while a freshly-downloaded map parses.
                const buf = new ArrayBuffer(bytes.byteLength);
                new Uint8Array(buf).set(bytes);
                ok = await this.session.windows.loadMapAsync(buf, url);
            }
            if (!ok) {
                this.api.printError(`[downloadMap] failure in parsing downloaded map from ${url}`);
                return false;
            }
            this.raiseEvent('sysMapDownloadEvent');
            return true;
        } finally {
            this.mapDownloadRunning = false;
        }
    }

    /**
     * Mudlet Host::downloadOfferedMapOnce: the first map the game offers downloads
     * by itself, if the profile's map has no rooms. Decided once per profile,
     * whichever way it goes; the map panel's Download button stays for later.
     */
    private downloadOfferedMapOnce(): void {
        const { windows } = this.session;
        const state = useAppStore.getState();
        if (!windows.mmpMapLocation || state.connectionProfile[this.connectionId]?.offeredMapDecided) return;
        // Left undecided, for a later offer.
        if (this.mapDownloadRunning || windows.getMapLoadProgress()) return;
        // A stored map that could not be read looks empty, and a download would
        // overwrite the only copy.
        if (windows.lastMapLoadError) return;
        state.patchConnectionProfile(this.connectionId, { offeredMapDecided: true });
        if (windows.mapStore.isEmpty()) void this.downloadMap(undefined, true);
    }

    /** The script whose body is running right now (Host's mRunningScript): its
     *  chunk name and the package or module it came with ('' for the profile). */
    private runningScript: { chunk: string; owner: string } | null = null;

    /**
     * Which package or module owns the code a Lua frame is running, '' for the
     * profile's own — desktop's packageOfFrame, which addCommand asks so that a
     * package's commands go with it.
     *
     * The running script's own body is its package's. Otherwise the chunk is
     * whoever's items run under that chunk name, or whose folder the file lies
     * in; when several do — a package script and a profile script may share a
     * name — the running script's package still owns it if a main chunk of
     * the same source calls this frame directly (a local function its body
     * called), and anything else is the profile's: code a package merely runs
     * for someone else is theirs.
     */
    packageOfCaller(source: string, isMain: boolean, calledFromMain: boolean): string {
        const owners = this.ownersOfFrame(source, isMain, calledFromMain);
        return owners.size === 1 ? [...owners][0] : '';
    }

    /** Every package or module that could own a frame's code, desktop's
     *  ownersOfFrame: of same-named items, the running script owns its body
     *  and what that body calls directly. */
    private ownersOfFrame(source: string, isMain: boolean, calledFromMain: boolean): Set<string> {
        const running = this.runningScript;
        if (running && source === running.chunk && isMain) return new Set([running.owner]);
        const owners = this.ownersOfChunk(source);
        if (owners.size > 1 && running && source === running.chunk && owners.has(running.owner) && calledFromMain) {
            return new Set([running.owner]);
        }
        return owners;
    }

    /** The packages that made what the Lua code on `frames` asked for; see packagesOfCaller.ts. */
    packagesOfCaller(frames: readonly CallerFrame[]): string[] {
        return packagesOfCaller(frames, {
            ownersOfFrame: (source, isMain, calledFromMain) => this.ownersOfFrame(source, isMain, calledFromMain),
            dependenciesOf: pkg => (this.packageOrModuleInfo(pkg).dependencies ?? '')
                .split(',').map(d => d.trim()).filter(d => d !== ''),
        });
    }

    /** A name's details as getPackageInfo has them, else getModuleInfo's, as
     *  desktop's package exporter reads them for a name that is both. */
    private packageOrModuleInfo(name: string): Record<string, string> {
        const pkg = this.getPackageInfo(name);
        if (Object.keys(pkg).length > 0) return pkg;
        return (this.getModuleInfoRecord(name) ?? {}) as Record<string, string>;
    }

    /**
     * The chunks of a package's items as they are removed, with the package
     * that owned them, until the next pass of the event loop. Desktop takes a
     * removed item out of the tree at once but frees it only once the pass
     * that is running it is over, so code of the item that is still running -
     * a trigger that uninstalled its own package, then placed a command - is
     * still its package's.
     */
    private readonly removedChunkOwners = new Map<string, string>();

    private rememberOwnersOfRemovedItems(packageName: string): void {
        const s = useAppStore.getState();
        const id = this.connectionId;
        const kinds: [string, readonly { isGroup?: boolean; name: string; packageName?: string }[]][] = [
            ['Script', s.connectionScripts[id] ?? []],
            [ITEM_CHUNK_PREFIX.trigger, s.connectionTriggers[id] ?? []],
            [ITEM_CHUNK_PREFIX.alias, s.connectionAliases[id] ?? []],
            [ITEM_CHUNK_PREFIX.timer, s.connectionTimers[id] ?? []],
            [ITEM_CHUNK_PREFIX.key, s.connectionKeybindings[id] ?? []],
            [ITEM_CHUNK_PREFIX.button, s.connectionButtons[id] ?? []],
        ];
        const first = this.removedChunkOwners.size === 0;
        for (const [prefix, items] of kinds) {
            for (const item of items) {
                if (!item.isGroup && item.packageName === packageName) {
                    this.removedChunkOwners.set(`${prefix}: ${item.name}`, packageName);
                }
            }
        }
        if (first && this.removedChunkOwners.size > 0) {
            this.timerEngine.addTemp(0, () => this.removedChunkOwners.clear());
        }
    }

    private ownersOfChunk(source: string): Set<string> {
        const owners = new Set<string>();
        const s = useAppStore.getState();
        const id = this.connectionId;
        const kinds: [string, readonly { isGroup?: boolean; name: string; packageName?: string }[]][] = [
            ['Script', s.connectionScripts[id] ?? []],
            [ITEM_CHUNK_PREFIX.trigger, s.connectionTriggers[id] ?? []],
            [ITEM_CHUNK_PREFIX.alias, s.connectionAliases[id] ?? []],
            [ITEM_CHUNK_PREFIX.timer, s.connectionTimers[id] ?? []],
            [ITEM_CHUNK_PREFIX.key, s.connectionKeybindings[id] ?? []],
            [ITEM_CHUNK_PREFIX.button, s.connectionButtons[id] ?? []],
        ];
        for (const [prefix, items] of kinds) {
            for (const item of items) {
                if (!item.isGroup && `${prefix}: ${item.name}` === source) owners.add(item.packageName ?? '');
            }
        }
        // A file is its package's when it lies in the package's own folder.
        // The VFS shim names a file in the profile by its path within it.
        const home = this.vfs?.profilePath;
        if (home && source.startsWith('@')) {
            const path = source.slice(1);
            const inProfile = path.startsWith(`${home}/`) ? path.slice(home.length + 1)
                : path.startsWith('/') ? null : path;
            if (inProfile !== null) {
                for (const name of this.getPackageNames().concat(this.getModuleNames())) {
                    if (inProfile.startsWith(`${name}/`)) owners.add(name);
                }
            }
        }
        if (owners.size === 0) {
            const removedOwner = this.removedChunkOwners.get(source);
            if (removedOwner !== undefined) owners.add(removedOwner);
        }
        return owners;
    }

    /**
     * Lua `uninstallPackage(name)`: why it would not, or null once it has
     * (TLuaInterpreter::uninstallPackage). Whether the package is installed is
     * asked first. A profile save that is running is waited out first
     * (Host::waitForProfileSave), as an install waits one out, and a save a
     * handler starts once the uninstall is under way is no reason to abandon it.
     */
    uninstallPackageFromScript(packageName: string): string | null {
        const manifest = this.findManifest(packageName);
        if (!manifest || manifest.kind === 'module') return `package '${packageName}' is not installed`;
        this.waitOutProfileSave();
        return this.uninstallPackageByName(packageName) ? null : `package '${packageName}' cannot be uninstalled`;
    }

    /**
     * Uninstall a previously installed package by name. Raises sysUninstallPackage
     * before the store removal so the package's own handlers can still run.
     * Removes the on-disk package directory in the background.
     */
    uninstallPackageByName(packageName: string): boolean {
        const installed = useAppStore.getState().connectionPackages[this.connectionId] ?? [];
        const manifest = installed.find(p => p.name === packageName);
        if (!manifest) {
            // Mudlet silently no-ops when the package isn't installed.
            return false;
        }
        // ...and a module by that name is not this function's business, however
        // exactly the name matches: desktop looks the name up in
        // mInstalledPackages alone (`Host::uninstallPackage`, Host.cpp:2353) and
        // answers false when only mInstalledModules holds it. The mirror of the
        // guard uninstallModuleByName already applies to packages, and without
        // it a script that clears an older package-shaped install of its own
        // name — a routine step in a loader that installs the same thing as a
        // module now — silently unlinked the module it was never aimed at,
        // taking its triggers and aliases with it, on every profile open.
        if (manifest.kind === 'module') return false;
        // Brand-bundled packages marked removable:false can't be uninstalled
        // (and would reinstall on next open anyway).
        if (!isPackageRemovable(packageName)) return false;
        if (this.holdRemovalIfInstalling(packageName, 'package')) return true;
        this.notifyPackageUninstalled(packageName);
        // What setPackageInfo set goes with the package. Kept, it outlived the
        // uninstall (getPackageInfo still answered with it) and overrode the
        // archive's own config.lua on a reinstall — inside the package's own
        // load script as well — where desktop starts again from config.lua.
        this.packageInfoOverrides.delete(packageName);
        this.rememberOwnersOfRemovedItems(packageName);
        useAppStore.getState().uninstallPackage(this.connectionId, packageName);
        this.api.addonCommands.removeOwnedBy(packageName);
        this.saveAfterPackageChange();
        if (this.vfs) {
            const vfs = this.vfs;
            void uninstallPackageFiles(manifest, vfs).catch(err => {
                console.warn('[ScriptingEngine] failed to remove package files:', err);
            });
        }
        return true;
    }

    /**
     * Toggle scripts' enabled flag by name (Mudlet enableScript/disableScript).
     * The store subscription picks up the change synchronously and either loads
     * or unloads handlers in the runtime.
     *
     * Every script sharing the name flips, not just the first — same rule as
     * {@link toggleTriggerByName}, and Other_spec pins it. Names are not unique
     * in the tree, so stopping at the first match would leave duplicates in a
     * state the caller never asked for and `isActive(name)` would disagree with
     * `exists(name)`.
     */
    toggleScriptByName(name: string, enabled: boolean): boolean {
        const store = useAppStore.getState();
        const scripts = store.connectionScripts[this.connectionId] ?? [];
        const targets = scripts.filter(s => s.name === name);
        if (targets.length === 0) return false;
        for (const target of targets) {
            if (target.enabled === enabled) continue;
            store.updateScript(this.connectionId, target.id, { enabled });
        }
        this.takeInScriptChanges();
        return true;
    }

    /**
     * Toggle triggers' enabled flag by name (Mudlet enableTrigger/disableTrigger).
     * Mudlet matches every trigger or group sharing the name, so we do the same:
     * toggling a group cascades to children via isEffectivelyEnabled. All
     * matching ids are flipped in one `set()` so the store subscription (and
     * the trigger recompile it triggers) fires exactly once.
     */
    toggleTriggerByName(name: string, enabled: boolean): boolean {
        const store = useAppStore.getState();
        const triggers = store.connectionTriggers[this.connectionId] ?? [];
        const targets = triggers.filter(t => t.name === name);
        // The temporary ones answer to the same name table. One killed and
        // waiting to be freed is skipped (TriggerUnit::enableTrigger skips
        // mCleanupSet) — enabling it would resurrect it.
        let temps = 0;
        for (const id of this.triggerEngine.liveTempIds(n => n === name)) {
            if (this.triggerEngine.setTempEnabled(id, enabled)) temps++;
        }
        if (targets.length === 0) return temps > 0;
        const patches = targets
            .filter(t => t.enabled !== enabled)
            .map(t => ({ id: t.id, patch: { enabled } }));
        if (patches.length > 0) {
            store.updateTriggers(this.connectionId, patches);
            // The store subscription rebuilds the engine on a microtask, which
            // lands after the line being processed is done. Mudlet reads a
            // trigger's active flag live inside its tree walk, so a child a
            // parent's script switches on fires on that same line — hand the
            // engine the new flags now so the pass in flight sees them
            // (mudlet-web#156). Only while a line is actually being walked:
            // outside one the coalesced reload gets there first anyway.
            if (this.triggerEngine.isProcessing) {
                this.triggerEngine.updateEnabled(
                    useAppStore.getState().connectionTriggers[this.connectionId] ?? []);
            }
        }
        return true;
    }

    /**
     * Mudlet `setTriggerStayOpen(name, lines)`. Keeps every trigger matching the
     * name open for `lines` more lines of input (Mudlet matches by name, which
     * need not be unique). This affects only the *current* run: it adjusts the
     * engine's transient chain window, leaving the persisted trigger (and its
     * `fireLength`) untouched. Negative line counts clamp to 0, matching Mudlet.
     */
    setTriggerStayOpenByName(name: string, lines: number): boolean {
        const store = useAppStore.getState();
        const triggers = store.connectionTriggers[this.connectionId] ?? [];
        const targets = triggers.filter(t => t.name === name);
        if (targets.length > 0) this.triggerEngine.setStayOpen(targets.map(t => t.id), lines);
        // A temporary trigger answers to its name too — the string form of its
        // id, as Mudlet names every temp after its own id and looks both kinds
        // up in the same table, so `setTriggerStayOpen(tostring(tempTrigger(...)), 2)`
        // is an ordinary call rather than a miss.
        const temps = this.triggerEngine.setTempStayOpen(name, lines);
        return targets.length > 0 || temps;
    }

    /**
     * Toggle timers' enabled flag by name (Mudlet enableTimer/disableTimer).
     * Same batching as toggleTriggerByName: one set() collapses N matches into
     * a single subscription tick (and a single TimerEngine.loadPerm rebuild).
     */
    /** Whether a profile save still counts as running: a second save is
     *  refused, and so is an uninstall, as Host::currentlySavingProfile()
     *  makes them. */
    private profileSaveInFlight = false;
    /** Which save the scheduled end below belongs to, so the end of one that
     *  was waited out cannot cut a later save short. */
    private profileSaveGeneration = 0;

    /**
     * Mark a profile save as running until the next pass of the event loop.
     */
    markProfileSaveInFlight(): void {
        this.profileSaveInFlight = true;
        const generation = ++this.profileSaveGeneration;
        // Scheduled on the TIMER ENGINE rather than a plain setTimeout, because
        // a spec never gives the browser its thread back: pumpEvents() stands in
        // for the event loop by firing Mudlet Web's own due timers in a synchronous
        // loop, so a setTimeout callback would not run until the spec was over
        // and every later install would be held behind it.
        //
        // The window itself is the turn that asked for the save. Mudlet's save
        // runs off the event loop and installs during it are put off; Mudlet Web
        // writes the profile synchronously, so what an install can still race is
        // the write it just started. Tying it to the VFS flush instead — the
        // durability step — is unbounded, and held installs for good.
        this.timerEngine.addTemp(0, () => {
            if (generation !== this.profileSaveGeneration) return;
            this.profileSaveInFlight = false;
            this.profileSaveEnded();
        });
    }

    /**
     * Host::waitForProfileSave for a script's install: desktop runs the event
     * loop until the save's writes are done, delivering nothing but the save's
     * own completions. Mudlet Web's save has already written everything by the
     * time it counts as running (the VFS flush that follows only makes it
     * durable, and later writes join it), so what is left to wait for is the
     * window itself - ended here and now, so nothing else gets to run in the
     * middle of the waiting script either.
     */
    private waitOutProfileSave(): void {
        if (!this.profileSaveInFlight) return;
        this.profileSaveInFlight = false;
        this.profileSaveGeneration++;
        // The save's own completions are delivered by the wait, and the
        // reloads it held up are among them (Host::profileSaveFinished).
        this.profileSaveEnded();
    }

    /** What a running profile save held up goes ahead now (Host::profileSaveFinished). */
    private profileSaveEnded(): void {
        this.runPostponedReloads();
        // On a later pass, as desktop's queued connection is: a script may be
        // waiting this save out, and an upgrade removes a package.
        if (this.heldGuiInstall || this.waitingGuiOffers.length > 0) {
            this.timerEngine.addTemp(0, () => this.resumeGuiInstalls());
        }
    }

    private saveAfterPackageChangePending = false;

    /**
     * The profile save a package install or uninstall is followed by, put off
     * to the next pass of the event loop (Host's mDeferredSaveTimer) so a batch
     * of installs is not queued behind one save each — and again until no save
     * or install is running, as one started under an install would hold its
     * scripts up. Asked for twice, it saves once.
     *
     * Nothing is waiting on an answer, so a save that cannot be written is said
     * on the console (Host::saveProfileReportingFailure); one turned away
     * because another is running names no file and is let be.
     */
    private saveAfterPackageChange(): void {
        if (this.saveAfterPackageChangePending) return;
        this.saveAfterPackageChangePending = true;
        const attempt = (): void => {
            if (this.profileSaveInFlight || this.installing.size > 0) {
                this.timerEngine.addTemp(0.1, attempt);
                return;
            }
            this.saveAfterPackageChangePending = false;
            this.saveSyncedModules();
            const written = this.saveProfileXml();
            if (written.ok) {
                this.markProfileSaveInFlight();
                void this.vfs?.flush();
            } else if (written.path) {
                this.api.postError(`The profile could not be saved to "${written.path}": ${written.err}`);
            }
        };
        this.timerEngine.addTemp(0, attempt);
    }

    /** Runs a package's config.lua the way Mudlet does — in an environment with
     *  nothing in it — so a manifest that would raise is read as raising here
     *  too. Bound rather than a method reference so the installer can hold it. */
    private get readPackageConfig(): ((source: string) => ReturnType<NonNullable<IScriptingRuntime['readPackageConfig']>>) | undefined {
        const lua = this.runtimes.lua;
        // Undefined rather than a reader that always fails: without a runtime
        // the installer falls back to reading the manifest by pattern, where
        // reporting "could not be read" would lose every manifest instead.
        if (!lua?.readPackageConfig) return undefined;
        return source => lua.readPackageConfig!(source);
    }

    /**
     * A crash part-way through an install leaves the folder it was unpacking
     * into, a "mudlet-installing-" one marked ".mudlet-unpacking"; the next
     * install of an archive clears it away (Host::installPackage). One
     * holding files an install had moved out of the way (".mudlet-replaced")
     * is all that is left of them, so it is kept and its place said instead.
     * A package or module that is itself called that is left alone.
     */
    private clearAwayCrashedUnpacking(): void {
        const vfs = this.vfs;
        if (!vfs) return;
        let names: string[];
        try { names = vfs.readdir(vfs.profilePath); } catch { return; }
        const installed = new Set([...this.getPackageNames(), ...this.getModuleNames()]);
        for (const name of names) {
            if (!name.startsWith('mudlet-installing-') || installed.has(name)) continue;
            const folder = `${vfs.profilePath}/${name}`;
            try { if (vfs.lstat(folder).type !== 'dir') continue; } catch { continue; }
            if (vfs.exists(`${folder}/.mudlet-unpacking`)) {
                try { vfs.rmdir(folder); } catch (err) {
                    console.warn(`[installPackage] could not clear away ${folder}:`, err);
                }
            } else if (vfs.exists(`${folder}/.mudlet-replaced`)) {
                this.api.postWarning(`Some files that were in the way of a package could not be put back, and are in "${folder}".`);
            }
        }
    }

    /** Said when a package's XML would not read, once per file that broke,
     *  with the reader's reason — Host::installPackage's "Failed to load
     *  package/module" warning. Only modules were ever asked whether their
     *  contents loaded, so a package installed to silence. */
    private announceUnreadableContents(
        packageName: string,
        data: Pick<MudletImportResult, 'loadErrors' | 'parseError'>,
        kind: 'package' | 'module' = 'package',
    ): void {
        // A load error is "<package>[/<file>]: <reason>"; the warning gives the reason alone.
        const reasons = data.loadErrors?.length
            ? data.loadErrors.map(e => e.slice(e.indexOf(': ') + 2))
            : [data.parseError ?? ''];
        for (const reason of reasons) this.api.postWarning(`Failed to load ${kind} "${packageName}": ${reason}`);
    }

    /** What a lost manifest costs, said once, where the player will see it: the
     *  package installed under the archive's own name and filed no details, so a
     *  name-based uninstall, a repository update and anything depending on it
     *  all stop matching with nothing to go on. */

    private announceLostManifest(packageName: string, reason: string): void {
        this.api.postInfo(`The config.lua of "${packageName}" could not be read,`
            + ` so it has been installed under the name of its file and describes itself with nothing: ${reason}`);
    }

    toggleTimerByName(name: string, enabled: boolean): boolean {
        const store = useAppStore.getState();
        const timers = store.connectionTimers[this.connectionId] ?? [];
        const targets = timers.filter(t => t.name === name);
        if (targets.length === 0) return false;
        // Only the named timers' own switches are written, as in Mudlet
        // (TimerUnit::enableTimer/disableTimer set the user state of the named
        // timer alone). What a group does to the timers beneath it — stopping
        // them, and starting again the ones whose whole ancestry is back on — is
        // runtime state: the timer engine's active flags, which applyPermSwitch
        // moves and the effective-enabled walk in loadPerm turns into running
        // handles. Writing the descendants' switches as well would switch a
        // child the user had turned off back on when its folder is enabled.
        //
        // A timer with no time is still found, and so still answers true, but
        // Mudlet will not start it: it would fire on every pass of the event
        // loop and keep a core busy. An offset timer (one nested under another
        // timer rather than a folder) is the exception — its zero means "as
        // soon as the parent fires", so it never spins on its own.
        const byId = new Map(timers.map(t => [t.id, t]));
        const cannotRun = (t: TimerNode) => enabled && !t.isGroup && !(t.seconds > 0)
            && !(t.parentId && byId.get(t.parentId)?.isGroup === false);
        const switched = targets.filter(t => !cannotRun(t));
        const patches = switched
            .filter(t => t.enabled !== enabled)
            .map(t => ({ id: t.id, patch: { enabled } }));
        if (patches.length > 0) store.updateTimers(this.connectionId, patches);
        this.timerEngine.applyPermSwitch(
            switched.map(t => t.id), enabled,
            useAppStore.getState().connectionTimers[this.connectionId] ?? []);
        return true;
    }

    /**
     * Toggle aliases' enabled flag by name (Mudlet enableAlias/disableAlias).
     * Mirrors trigger/timer batching: flipping a group cascades to children via
     * isEffectivelyEnabled at compile time, so one set() rebuilds AliasEngine once.
     */
    toggleAliasByName(name: string, enabled: boolean): boolean {
        const store = useAppStore.getState();
        const aliases = store.connectionAliases[this.connectionId] ?? [];
        const targets = aliases.filter(a => a.name === name);
        // The temporary one answers to the same name table — its id's
        // spelling; one killed and waiting to be freed does not.
        const temp = this.aliasEngine.newestTempByName(name, false);
        const tempHit = temp !== null && this.aliasEngine.setTempEnabled(temp, enabled);
        if (targets.length === 0) return tempHit;
        const patches = targets
            .filter(a => a.enabled !== enabled)
            .map(a => ({ id: a.id, patch: { enabled } }));
        if (patches.length > 0) store.updateAliases(this.connectionId, patches);
        return true;
    }

    /**
     * Toggle keybindings' enabled flag by name (Mudlet enableKey/disableKey).
     * Mudlet matches every key (or group) sharing the name. The store has no
     * batch keybinding update, so matches are flipped one at a time; the store
     * subscription coalesces the resulting KeyEngine reloads within the tick.
     */
    toggleKeyByName(name: string, enabled: boolean): boolean {
        const store = useAppStore.getState();
        const keys = store.connectionKeybindings[this.connectionId] ?? [];
        const targets = keys.filter(k => k.name === name);
        // The temporary one answers to the same name table — its id's
        // spelling; one killed and waiting to be freed does not.
        const temp = this.keyEngine.newestTempByName(name, false);
        const tempHit = temp !== null && this.keyEngine.setTempEnabled(temp, enabled);
        if (targets.length === 0) return tempHit;
        for (const k of targets) {
            if (k.enabled !== enabled) store.updateKeybinding(this.connectionId, k.id, { enabled });
        }
        return true;
    }

    /**
     * Mudlet `exists(nameOrId, type)`. With a name string, returns the count of
     * items matching the name in the named collection. With a numeric id, looks
     * up the perm item by its monotonic id (the one permScript/permRegexTrigger
     * etc. return) and reports 1 if it lives in the matching collection, else 0.
     * Type aliases follow Mudlet: "key" and "keybind" both target keybindings.
     * Unknown types return 0.
     */
    /** The saved keybinding carrying this numeric id, or null. Lets getKeyCode
     *  answer for a permanent key by the id permKey handed back, not just by
     *  name — the key engine only indexes permanent keys by name. */
    savedKeyNode(idOrName: number | string): KeyNode | null {
        const list = useAppStore.getState().connectionKeybindings[this.connectionId] ?? [];
        return list.find(node => typeof idOrName === 'number'
            ? this.uuidToNumericId.get(node.id) === idOrName
            : node.name === idOrName) ?? null;
    }

    /** Host::setForceMXPProcessorOn and the slot its signal drives: forcing on a
     *  processor that is off turns it on locked to secure mode (IRE-style games
     *  use secure tags without sending mode switches), while one the game
     *  already had on keeps its mode. Turning it off leaves the modes alone and
     *  stops the processor unless the game has MXP on. */
    setForceMxpProcessorOn(on: boolean): void {
        const wasEnabled = this.mxpActive || this.forceMxpProcessorOn;
        this.forceMxpProcessorOn = on;
        this.mxp.setForceLock(on);
        if (on && !wasEnabled) this.mxp.applyMode(6);
        if (!on && !this.telnetMxpEnabled) this.mxpActive = false;
    }

    /** Mudlet `cTelnet::autoEnableMXPProcessor`. Runs when MXP started from an
     *  in-band `ESC[<n>z` rather than a telnet option-91 handshake: such servers
     *  are IRE-style and never send mode switches, they just emit secure tags —
     *  so without the secure-mode lock every `<SEND>`/`<A>`/definition tag would
     *  be discarded as unsafe. The `promptForMXPProcessorOn` latch records that
     *  this profile has been auto-enabled once, which is what lets a user turn
     *  `specialForceMXPProcessorOn` back off without being overridden on the
     *  next connect (the gate lives in MudClient → TelnetNegotiator).
     *
     *  A second detection while already forced on is a *re-initialisation* (a
     *  server re-announcing MXP after e.g. `config mxp on`): re-apply the lock,
     *  but stay silent — Mudlet returns before its postMessage there. */
    private autoEnableMxpProcessor(): void {
        // The bag always holds a real boolean here: setConfig coerces a 'bool'
        // key before storing, and the write below sets it literally.
        const alreadyPrompted =
            useAppStore.getState().connectionProfile[this.connectionId]?.config?.promptForMXPProcessorOn === true;
        if (alreadyPrompted && this.forceMxpProcessorOn) {
            this.mxp.applyMode(6);
            return;
        }
        this.telnetMxpEnabled = true;
        this.mxpAutoEnabled = true;
        this.setForceMxpProcessorOn(true);
        this.mxp.applyMode(6);
        if (alreadyPrompted) return;
        const bag = useAppStore.getState().connectionProfile[this.connectionId]?.config ?? {};
        useAppStore.getState().patchConnectionProfile(this.connectionId, {
            config: { ...bag, promptForMXPProcessorOn: true, specialForceMXPProcessorOn: true },
        });
        this.session.events.emit(
            'message',
            '\x1b[36m[ INFO ]\x1b[0m  - This game appears to support MXP (Mud eXtension Protocol), but has not '
            + 'turned it on properly. MXP processing has been automatically enabled for clickable links, room '
            + 'info, and richer interactions. You can disable this in Settings → Protocols.',
            'script',
            Date.now(),
        );
    }

    /**
     * The temporary half of a kind's one tree, as the lookups below read it, or
     * null for a kind whose temporaries are not yet held this way.
     *
     * Desktop keeps temporary and permanent items of a kind in one tree and
     * one name table, so exists/isActive/findItems/ancestors see both; here
     * the permanent half is the store and the temporary half is the engine.
     */
    private tempTree(type: string): TempTree | null {
        switch (type.toLowerCase()) {
            case 'trigger': {
                const e = this.triggerEngine;
                return {
                    hasLive: id => e.hasLiveTemp(id),
                    isActive: id => e.tempIsActive(id),
                    name: id => e.tempName(id),
                    liveIds: test => e.liveTempIds(test),
                    newestByName: (name, includeDead) => e.newestTempByName(name, includeDead),
                };
            }
            case 'alias': {
                // A temp alias is named after its id (startTempAlias).
                const e = this.aliasEngine;
                return {
                    hasLive: id => e.hasLiveTemp(id),
                    isActive: id => e.tempIsActive(id),
                    name: id => (e.hasLiveTemp(id) ? String(id) : null),
                    liveIds: test => e.liveTempIds(test),
                    newestByName: (name, includeDead) => e.newestTempByName(name, includeDead),
                };
            }
            case 'key':
            case 'keybind': {
                // A temp key is named after its id (startTempKey).
                const e = this.keyEngine;
                return {
                    hasLive: id => e.hasLiveTemp(id),
                    isActive: id => e.tempIsActive(id),
                    name: id => (e.hasLiveTemp(id) ? String(id) : null),
                    liveIds: test => e.liveTempIds(test),
                    newestByName: (name, includeDead) => e.newestTempByName(name, includeDead),
                };
            }
            case 'timer': {
                // A temp timer is named after its id (TimerUnit::registerTimer)
                // and has no name of its own.
                const e = this.timerEngine;
                return {
                    hasLive: id => e.hasLiveTemp(id),
                    isActive: id => e.tempIsActive(id),
                    name: id => (e.hasLiveTemp(id) ? String(id) : null),
                    liveIds: test => e.liveTempIds(test),
                    newestByName: (name, includeDead) => {
                        if (!/^\d+$/.test(name)) return null;
                        const id = Number(name);
                        if (String(id) !== name) return null;
                        return (includeDead ? e.hasTemp(id) : e.hasLiveTemp(id)) ? id : null;
                    },
                };
            }
            default: return null;
        }
    }

    /**
     * The temporary item a store node hangs off, when that item is killed or
     * already freed — desktop's `*Unit::pendingDeletion`, which walks the item
     * and every ancestor, so a killed parent takes its whole subtree out of
     * exists/isActive/findItems until the cleanup frees it for good.
     */
    private isPendingDeletion<T extends { id: string; parentId: string | null }>(
        type: string, node: T, byId: ReadonlyMap<string, T>,
    ): boolean {
        const root = tempRootOf(node, byId);
        if (root === null) return false;
        return !(this.tempTree(type)?.hasLive(root) ?? false);
    }

    /** `list` without the nodes {@link isPendingDeletion} rules out. */
    private liveNodes<T extends { id: string; parentId: string | null }>(type: string, list: T[]): T[] {
        if (!list.some(n => isTempParentRef(n.parentId))) return list;
        const byId = new Map(list.map(n => [n.id, n]));
        return list.filter(n => !this.isPendingDeletion(type, n, byId));
    }

    existsByName(nameOrId: string | number, type: string): number {
        const store = useAppStore.getState();
        const id = this.connectionId;
        const raw = ((): { id: string; name: string; parentId: string | null }[] => {
            switch (type) {
                case 'alias':   return store.connectionAliases[id]      ?? [];
                case 'trigger': return store.connectionTriggers[id]     ?? [];
                case 'timer':   return store.connectionTimers[id]       ?? [];
                case 'key':
                case 'keybind': return store.connectionKeybindings[id]  ?? [];
                case 'button':  return store.connectionButtons[id]      ?? [];
                case 'script':  return store.connectionScripts[id]      ?? [];
                default:        return [];
            }
        })();
        // A killed temporary item and everything under it no longer count,
        // though they are still in the tree until the cleanup frees them.
        const list = this.liveNodes(type, raw);
        const temps = this.tempTree(type);
        if (typeof nameOrId === 'number' && Number.isFinite(nameOrId)) {
            const wanted = nameOrId;
            for (const item of list) {
                const n = this.uuidToNumericId.get(item.id);
                if (n !== undefined && n === wanted) return 1;
            }
            return temps?.hasLive(wanted) ? 1 : 0;
        }
        const name = String(nameOrId);
        const perm = list.filter(i => i.name === name).length;
        // One name table for both halves: a temporary item answers to its name
        // — the id it was handed, unless tempComplexRegexTrigger named it — and
        // counts alongside any permanent item sharing it, which is exactly the
        // case Alias_spec/KeyBinds_spec pin: kill the temporary and the count
        // drops back to the permanent one on its own.
        return perm + (temps?.liveIds(n => n === name).length ?? 0);
    }

    /**
     * Mudlet `isActive(nameOrId, type [, checkAncestors])`. Returns the count of
     * *active* items matching the name (1 or 0 for a numeric id). An item is
     * active when its own enabled flag is set; with `checkAncestors` every
     * ancestor group must be enabled too (isEffectivelyEnabled). Type aliases
     * and the collection lookup mirror `existsByName`. Unknown types return 0.
     */
    isActiveByName(nameOrId: string | number, type: string, checkAncestors: boolean): number {
        const store = useAppStore.getState();
        const id = this.connectionId;
        const raw = ((): { id: string; name: string; enabled: boolean; parentId: string | null }[] => {
            switch (type) {
                case 'alias':   return store.connectionAliases[id]      ?? [];
                case 'trigger': return store.connectionTriggers[id]     ?? [];
                case 'timer':   return store.connectionTimers[id]       ?? [];
                case 'key':
                case 'keybind': return store.connectionKeybindings[id]  ?? [];
                case 'button':  return store.connectionButtons[id]      ?? [];
                case 'script':  return store.connectionScripts[id]      ?? [];
                default:        return [];
            }
        })();
        const temps = this.tempTree(type);
        // Pending deletion is not active either (see isPendingDeletion).
        const list = temps ? this.liveNodes(type, raw) : raw;
        // A timer answers from the engine's runtime active flag, not its switch:
        // Mudlet reports TTimer::isActive(), which an enabled timer imported
        // under a disabled folder does not have, and an explicit enableTimer()
        // raises regardless of the folder (mudlet-web#217). The engine also
        // knows which timers' code will not compile.
        //
        // Anything else is active by its switch, unless its code or pattern
        // failed to compile: Tree::isActive wants state() as well, and so does
        // every ancestor's when checkAncestors asks about them too.
        const kind: CodeItemKind | null =
            type === 'alias' || type === 'trigger' || type === 'button' ? type
            : type === 'key' || type === 'keybind' ? 'key'
            : null;
        let reachable: Set<string> | null = null;
        let byId: Map<string, (typeof list)[number]> | null = null;
        const isOn = (item: (typeof list)[number]): boolean => {
            // With checkAncestors, a temporary item at the top of the
            // ancestry has to be active too (ancestorsActive()).
            if (checkAncestors && temps) {
                byId ??= new Map(list.map(n => [n.id, n]));
                const root = tempRootOf(item, byId);
                if (root !== null && !temps.isActive(root)) return false;
            }
            if (type === 'timer') {
                return this.timerEngine.permReportsActive(item as TimerNode, list as TimerNode[], checkAncestors);
            }
            // A script's "compiled" is its body having run without an error.
            if (type === 'script') {
                if (!checkAncestors) return item.enabled && !this.failedScripts.has(item.id);
                reachable ??= buildEffectivelyEnabledIds(list, this.failedScripts);
                return reachable.has(item.id);
            }
            if (!kind) return checkAncestors ? isEffectivelyEnabled(item, list) : item.enabled;
            if (!checkAncestors) return item.enabled && !this.itemCannotBeActive(kind, item as CompilableItem);
            reachable ??= buildEffectivelyEnabledIds(list,
                new Set(list.filter(i => this.itemCannotBeActive(kind, i as CompilableItem)).map(i => i.id)));
            return reachable.has(item.id);
        };
        if (typeof nameOrId === 'number' && Number.isFinite(nameOrId)) {
            for (const item of list) {
                const n = this.uuidToNumericId.get(item.id);
                if (n !== undefined && n === nameOrId) return isOn(item) ? 1 : 0;
            }
            return temps?.isActive(nameOrId) ? 1 : 0;
        }
        const name = String(nameOrId);
        const namedCount = list.filter(i => i.name === name && isOn(i)).length;
        if (!temps) return namedCount;
        return namedCount + temps.liveIds(n => n === name).filter(t => temps.isActive(t)).length;
    }

    /**
     * Shared type→node-list lookup for the tree-walking APIs (ancestors,
     * findItems, isAncestorsActive). Type aliases mirror Mudlet: "key" and
     * "keybind" both target keybindings. Unknown types return an empty list.
     */
    isKnownItemType(type: string): boolean {
        return KNOWN_ITEM_TYPES.has(type.toLowerCase());
    }

    private nodeListForType(type: string): BaseTreeNode[] {
        const store = useAppStore.getState();
        const id = this.connectionId;
        switch (type.toLowerCase()) {
            case 'alias':   return store.connectionAliases[id]      ?? [];
            case 'trigger': return store.connectionTriggers[id]     ?? [];
            case 'timer':   return store.connectionTimers[id]       ?? [];
            case 'key':
            case 'keybind': return store.connectionKeybindings[id]  ?? [];
            case 'button':  return store.connectionButtons[id]      ?? [];
            case 'script':  return store.connectionScripts[id]      ?? [];
            default:        return [];
        }
    }

    /**
     * Give every item saved with this profile its number, at load, before a
     * script can run and claim one.
     *
     * {@link numericIdFor} allocates on first sight, which is enough for the Lua
     * API on its own — but "first sight" then depends on what a script happened
     * to touch, and (since the editor's "Show Items' ID number" reads the same
     * ids) on whether the editor had been opened. Desktop has no such ambiguity:
     * `TTrigger`, `TAlias` and the rest take their id as they are constructed
     * from the profile XML, so the profile's own items always hold the first
     * numbers and a temporary one created later carries on from there. Doing the
     * same here costs one pass over the tree and makes the ids people read off
     * the editor the ones they would have got anyway.
     *
     * Same order as the store, which is the order the profile was written in.
     * Groups are numbered too: desktop gives a group an id like any other item,
     * and `ancestors()` already reports them by number.
     */
    private assignSavedItemIds(): void {
        for (const type of ['trigger', 'alias', 'script', 'timer', 'key', 'button']) {
            for (const node of this.nodeListForType(type)) this.numericIdFor(node.id);
        }
    }

    private nodeTypeLabel(node: BaseTreeNode): 'package' | 'group' | 'item' {
        if (!node.isGroup) return 'item';
        return node.packageName && node.packageName === node.name ? 'package' : 'group';
    }

    /**
     * Mudlet `ancestors(id, type)`. Walks from the item's immediate parent up to
     * the root, returning each ancestor as `{id, name, node, isActive}` where
     * `node` is "package"/"group"/"item" and `isActive` is that ancestor's own
     * enabled flag. Returns null when no item of `type` carries the numeric `id`
     * (the Lua wrapper turns that into a `(false, errMsg)` miss).
     */
    ancestorsById(id: number, type: string): Array<{ id: number; name: string; node: string; isActive: boolean }> | null {
        const list = this.nodeListForType(type);
        const byUuid = new Map(list.map(i => [i.id, i]));
        const temps = this.tempTree(type);
        const start = list.find(i => this.uuidToNumericId.get(i.id) === id);
        if (!start) {
            // A script-created temp item is a real item that simply has no
            // parent — no temp* API takes one — so its ancestor list is EMPTY
            // rather than missing. Reporting it as "does not exist" made an
            // ordinary tempTrigger look like a bad id. Same test
            // isAncestorsActiveById already makes.
            return temps?.hasLive(id) ? [] : null;
        }
        const out: Array<{ id: number; name: string; node: string; isActive: boolean }> = [];
        let node = start.parentId ? byUuid.get(start.parentId) : undefined;
        let top: BaseTreeNode = start;
        while (node) {
            out.push({
                id: this.numericIdFor(node.id),
                name: node.name,
                node: this.nodeTypeLabel(node),
                isActive: node.enabled,
            });
            top = node;
            node = node.parentId ? byUuid.get(node.parentId) : undefined;
        }
        // A permanent item under a temporary one: the temporary item is the
        // last ancestor, an ordinary item at the root.
        const tempId = tempRefId(top.parentId);
        if (tempId !== null && temps) {
            const name = temps.name(tempId);
            if (name !== null) out.push({ id: tempId, name, node: 'item', isActive: temps.isActive(tempId) });
        }
        return out;
    }

    /**
     * Mudlet `findItems(name, type [, exact [, caseSensitive]])`. Returns the
     * numeric ids of every item (and group) whose name matches. `exact` (default
     * true) toggles exact vs substring; `caseSensitive` (default true) toggles
     * case folding. Empty array when nothing matches or the type is unknown.
     */
    findItemsByName(name: string, type: string, exact: boolean, caseSensitive: boolean): number[] | null {
        // An unrecognised type is a caller mistake, not "nothing matched": the
        // Lua wrapper turns null into Mudlet's (nil, "invalid item type ...").
        if (!KNOWN_ITEM_TYPES.has(type.toLowerCase())) return null;
        const temps = this.tempTree(type);
        const raw = this.nodeListForType(type);
        // A killed temporary item and its subtree are not found until freed.
        const list = temps ? this.liveNodes(type, raw) : raw;
        const needle = caseSensitive ? name : name.toLowerCase();
        const matchesName = (itemName: string): boolean => {
            const hay = caseSensitive ? itemName : itemName.toLowerCase();
            return exact ? hay === needle : hay.includes(needle);
        };
        const out: number[] = [];
        for (const item of list) {
            if (matchesName(item.name)) out.push(this.numericIdFor(item.id));
        }
        if (temps) {
            // One tree: *Unit::findItems walks the id map, so temporary and
            // permanent items come back together in ascending id order.
            out.push(...temps.liveIds(matchesName));
            out.sort((a, b) => a - b);
        }
        return out;
    }

    /**
     * Mudlet `isAncestorsActive(id, type)`. True when every ancestor group of
     * the item is enabled (the item's own state is ignored); true when the item
     * sits at root with no ancestors. Returns null when no item of `type`
     * carries the numeric `id`.
     */
    isAncestorsActiveById(id: number, type: string): boolean | null {
        const list = this.nodeListForType(type);
        const byUuid = new Map(list.map(i => [i.id, i]));
        const temps = this.tempTree(type);
        const start = list.find(i => this.uuidToNumericId.get(i.id) === id);
        if (!start) {
            // A script-created temp item is not in the tree and by construction
            // sits at the root, so every ancestor of it is trivially enabled.
            return temps?.hasLive(id) ? true : null;
        }
        // A temporary item at the top of the ancestry counts like any other.
        const tempRoot = tempRootOf(start, byUuid);
        if (tempRoot !== null && temps && !temps.isActive(tempRoot)) return false;
        // Timers ask the ancestors' runtime active flags (TTimer::ancestorsActive).
        if (type.toLowerCase() === 'timer') {
            return this.timerEngine.permAncestorsActive(start as TimerNode, list as TimerNode[]);
        }
        // A script group whose body failed is not active (Tree::isActive).
        const failed = type.toLowerCase() === 'script' ? this.failedScripts : null;
        let node = start.parentId ? byUuid.get(start.parentId) : undefined;
        while (node) {
            if (!node.enabled || failed?.has(node.id)) return false;
            node = node.parentId ? byUuid.get(node.parentId) : undefined;
        }
        return true;
    }

    /**
     * Mudlet `getProfileStats()`. Counts of total/active items per family plus
     * the trigger pattern tally. Temporary items (tempTimer/tempAlias/... ) are
     * not kept in the persisted node tree but live in the per-family engines, so
     * their counts come from those engines: `temp` is the temp count and is
     * folded into `total`/`active`, matching Mudlet's report. Desktop's
     * assembleReport walks the live root lists unfiltered, so a killed item —
     * and whatever hangs under it — still counts until the cleanup frees it.
     * Scripts have no temp form.
     */
    getProfileStats(): Record<string, unknown> {
        const store = useAppStore.getState();
        const cid = this.connectionId;
        const triggers = store.connectionTriggers[cid] ?? [];
        const aliases = store.connectionAliases[cid] ?? [];
        const timers = store.connectionTimers[cid] ?? [];
        const keys = store.connectionKeybindings[cid] ?? [];
        const scripts = store.connectionScripts[cid] ?? [];

        // `tempActive`: of the temp items, the ones still active — a killed
        // one waiting for the cleanup is counted, but no longer as active.
        const tally = (list: BaseTreeNode[], tempCount: number, active = list.filter(i => !i.isGroup && i.enabled).length,
            tempActive = tempCount) => {
            const items = list.filter(i => !i.isGroup);
            return {
                total: items.length + tempCount,
                temp: tempCount,
                active: active + tempActive,
            };
        };
        const activeTemps = (type: string): number => {
            const temps = this.tempTree(type);
            return temps ? temps.liveIds(() => true).filter(id => temps.isActive(id)).length : 0;
        };

        const tempTriggers = this.triggerEngine.tempCount;
        let patternsTotal = this.triggerEngine.tempPatternCount;
        let patternsActive = patternsTotal;
        for (const t of triggers) {
            if (t.isGroup) continue;
            const n = Array.isArray(t.patterns) ? t.patterns.length : 0;
            patternsTotal += n;
            if (t.enabled) patternsActive += n;
        }
        return {
            triggers: { ...tally(triggers, tempTriggers, undefined, activeTemps('trigger')), patterns: { total: patternsTotal, active: patternsActive } },
            aliases: tally(aliases, this.aliasEngine.tempCount, undefined, activeTemps('alias')),
            // Mudlet counts a timer by the same state isActive reports.
            timers: tally(timers, this.timerEngine.tempCount, this.timerEngine.countPermActive(timers), activeTemps('timer')),
            keys: tally(keys, this.keyEngine.tempCount, undefined, activeTemps('key')),
            scripts: tally(scripts, 0,
                scripts.filter(s => !s.isGroup && s.enabled && !this.failedScripts.has(s.id)).length),
            // Every label carrying a movie counts; the ones actually running
            // count as active too, so pauseMovie/startMovie move the second
            // number. This is Mudlet's own QMovie tally, and the only way a
            // script can observe that setMovie took.
            gifs: this.session.labels.movieStats(),
        };
    }

    /**
     * Mudlet `permScript(name, parent, luaCode)`. Creates a saved Lua script
     * named `name` under the script group `parent` (empty = root). Returns the
     * new script's id on success, -1 if `parent` is given but no script group
     * with that name exists. The body runs once, before this returns.
     */
    createPermScript(name: string, parent: string, code: string): number {
        // No name check, here or in the other perm* creators: Mudlet never
        // validates it, so permScript("", "", ...) makes a script with an
        // empty name (mudlet-web#291). -1 means a missing parent and nothing else.
        const store = useAppStore.getState();
        const scripts = store.connectionScripts[this.connectionId] ?? [];
        let parentId: string | null = null;
        if (parent && parent.length > 0) {
            // Scripts are the one family that takes the OLDEST namesake: Mudlet
            // resolves this one through findItems() and uses `ids.at(0)`, which
            // is id order, where the other four go through a lookup table that
            // answers with the newest. See permParentId.
            const group = scripts.find(s => s.name === parent);
            if (!group) return -1;
            parentId = group.id;
        }
        const before = this.scriptCompileSeq;
        const uuid = store.addScript(this.connectionId, {
            name,
            // Inactive on creation and a folder when there is no body, matching
            // permTimer above and Mudlet's own startPermScript. permGroup(name,
            // "script") is exactly the empty-code call, so this is what makes
            // script groups groups.
            enabled: false,
            isGroup: code === '',
            parentId,
            code,
            language: 'lua',
            eventHandlers: [],
            ...inheritedPackage(scripts, parentId),
        });
        // The body runs as the script is created (TScript::setScript), once;
        // the Bridge.lua wrapper reads the outcome back and removes the script
        // again if it failed.
        this.compileScriptNow(uuid, before);
        return this.numericIdFor(uuid);
    }

    /**
     * Mudlet `permRegexTrigger(name, parent, regexes, luaCode)`. Creates a saved
     * trigger named `name` under the trigger group `parent` (empty = root) with
     * one or more regex patterns; matches fire OR-style. An empty `regexes` table
     * creates a trigger group instead — matches the convention `permGroup` uses
     * to bootstrap folders. Returns the new trigger's id, or -1 if `parent` is
     * given but no trigger group with that name exists.
     */
    createPermRegexTrigger(name: string, parent: string, regexes: string[], code: string): number {
        return this.createPermTrigger(name, parent, regexes, 'regex', code);
    }

    /**
     * Mudlet `permSubstringTrigger(name, parent, patterns, luaCode)`. Same
     * shape as createPermRegexTrigger but each pattern matches by substring
     * (the temp-trigger semantics: literal `String.prototype.includes`).
     */
    createPermSubstringTrigger(name: string, parent: string, patterns: string[], code: string): number {
        return this.createPermTrigger(name, parent, patterns, 'substring', code);
    }

    /**
     * Mudlet `permBeginOfLineStringTrigger(name, parent, patterns, luaCode)`.
     * Same shape as createPermSubstringTrigger but each pattern only matches at
     * the start of the line (`String.prototype.startsWith`).
     */
    createPermBeginOfLineStringTrigger(name: string, parent: string, patterns: string[], code: string): number {
        return this.createPermTrigger(name, parent, patterns, 'startOfLine', code);
    }

    /**
     * Mudlet `permExactMatchTrigger(name, parent, patterns, luaCode)`. Same
     * shape as createPermSubstringTrigger but each pattern matches only on
     * full-line equality (the temp-trigger `exactMatch` semantics).
     */
    createPermExactMatchTrigger(name: string, parent: string, patterns: string[], code: string): number {
        return this.createPermTrigger(name, parent, patterns, 'exactMatch', code);
    }

    /**
     * Mudlet `permPromptTrigger(name, parent, luaCode)`. Creates a persistent
     * trigger that fires on every server prompt line (GA/EOR). It carries a
     * single pattern of type 'prompt' with empty text — not a group.
     */
    createPermPromptTrigger(name: string, parent: string, code: string): number {
        return this.createPermTrigger(name, parent, [''], 'prompt', code);
    }

    private createPermTrigger(
        name: string,
        parent: string,
        patternStrings: string[],
        kind: 'regex' | 'substring' | 'startOfLine' | 'exactMatch' | 'prompt',
        code: string,
    ): number {
        const store = useAppStore.getState();
        const triggers = store.connectionTriggers[this.connectionId] ?? [];
        let parentId: string | null = null;
        if (parent && parent.length > 0) {
            parentId = this.resolvePermParent('trigger', triggers, parent);
            if (parentId === null) return -1;
        }
        // A prompt trigger has no text pattern but is never a group; every other
        // kind treats an empty pattern list as a request to create a group.
        const isGroup = kind !== 'prompt' && patternStrings.length === 0;
        const patterns: TriggerNode['patterns'] = isGroup
            ? []
            : patternStrings.map(text => ({ type: kind, text }));
        // Mudlet's startPerm*Trigger passes `patterns.size() > 1` as the
        // multiline flag, counting the list as handed in — blank entries are
        // dropped later, when the trigger stores its patterns, so a two-entry
        // list with one blank still makes an AND trigger whose captures land in
        // `multimatches` rather than `matches`. It does that only at the root:
        // with a parent it builds the trigger through the parent constructor
        // and just sets the pattern list, so the trigger stays an ordinary OR
        // one however many patterns it has (mudlet-web#238).
        const uuid = store.addTrigger(this.connectionId, {
            name,
            enabled: true,
            isGroup,
            parentId,
            patterns,
            code,
            language: 'lua',
            fireLength: 0,
            multipleMatches: false,
            multiline: parentId === null && patternStrings.length > 1,
            delta: 0,
            isFilter: false,
            ...inheritedPackage(triggers, parentId),
        });
        // Its place in the firing order is its creation, now: while the
        // profile's scripts load the store is not yet watched (and triggers
        // not yet compiled), so the reload that would number it comes after
        // every temp item those scripts make, and it fired behind temps
        // created after it (mudlet-web#371).
        this.triggerEngine.reserveOrder([{ id: uuid }]);
        // A trigger created while a line is being processed is offered that
        // line, and joins the lineage of whatever created it — the same rule
        // temporaries follow. The reload is normally coalesced into a
        // microtask, which a pass would finish long before: drain it here so
        // the new trigger is compiled in time to match the line it was created
        // on. Read back after that, so the node and its ancestors are the ones
        // the engine now holds.
        this.flushPendingApplies();
        const created = (useAppStore.getState().connectionTriggers[this.connectionId] ?? [])
            .find(t => t.id === uuid);
        if (created) this.triggerEngine.notePermCreated(created);
        return this.numericIdFor(uuid);
    }

    /**
     * The parent a `perm*(name, parent, …)` call names: the NEWEST item of the
     * kind carrying that name, temporary or permanent — desktop's findTrigger /
     * findFirstAlias / findFirstTimer / findFirstKey look both up in the one
     * name table, newest first, with no folder and no pending-deletion check.
     * A temporary parent is answered as its temp parent ref (see
     * TEMP_PARENT_PREFIX in schema.ts); null when nothing carries the name.
     */
    private resolvePermParent(type: string, items: readonly BaseTreeNode[], parent: string): string | null {
        const permId = permParentId(items, parent);
        const tempId = this.tempTree(type)?.newestByName(parent, true) ?? null;
        if (tempId === null) return permId;
        if (permId === null) return tempParentRef(tempId);
        // Newest by id: the one sequence numbers both halves in creation order.
        return tempId > this.numericIdFor(permId) ? tempParentRef(tempId) : permId;
    }

    /**
     * Mudlet `tempComplexRegexTrigger(...)`. A session-scoped trigger with
     * everything a permanent one can have — an AND chain across lines, a filter
     * that hands its captures to children, a fire length, a line delta, colour
     * patterns — because that is what the call offers and none of it fits the
     * flat temp-trigger primitive. So it makes a real node, marked temporary so
     * it is not saved with the profile.
     *
     * Calling it again with a name that is already taken does not replace that
     * trigger — it ADDS to it. Mudlet names the argument "trigger name create
     * or add to": the new pattern is appended to the ones already there and the
     * trigger is rebuilt around the longer list, which is how a multiline AND
     * chain is assembled one condition per call.
     */
    createTempComplexTrigger(spec: TempComplexTriggerSpec): number {
        const engine = this.triggerEngine;
        let patterns = spec.patterns;
        if (spec.name) {
            // The newest live temporary trigger of that name is extended and
            // replaced: its patterns lead the new list, and it is killed (freed
            // at the next cleanup, its subtree with it).
            const existing = engine.newestTempByName(spec.name, false);
            if (existing !== null) {
                patterns = [...(engine.tempPatterns(existing) ?? []), ...patterns];
                engine.killTemp(existing);
            }
        }
        // Compiled against the store as it is now, not as the coalesced reload
        // will leave it.
        this.flushPendingApplies();
        // Lives in the trigger engine's tree, not the store: like every other
        // temporary item it is never saved, and needs no store write. Its code
        // is the dispatch stub, which always compiles — whether the script's
        // own body did is the `uncompiled` flag.
        return engine.createTempComplex({
            name: spec.name,
            isGroup: false,
            patterns,
            code: spec.code,
            language: 'lua',
            fireLength: spec.fireLength,
            multipleMatches: spec.multipleMatches,
            multiline: spec.multiline,
            delta: spec.delta,
            isFilter: spec.isFilter,
            highlight: spec.highlight,
        }, { id: this.allocateItemId(), uncompiled: spec.uncompiled, onFree: spec.onFree, onLineDone: spec.onLineDone });
    }

    /**
     * Remove a temporary trigger node — an isTempTrigger="yes" item a package
     * XML brought in — by its numeric id. False when that id names no such
     * node — a permanent one is refused, as Mudlet's killTrigger refuses it.
     */
    removeTemporaryTriggerById(id: number): boolean {
        const node = (useAppStore.getState().connectionTriggers[this.connectionId] ?? [])
            .find(t => this.uuidToNumericId.get(t.id) === id);
        if (!node?.temporary) return false;
        this.removeTriggerSubtree(node.id);
        return true;
    }

    /** Remove a trigger and everything under it. A child outlives its parent
     *  nowhere in the tree, and a permanent trigger parented to a temporary one
     *  goes with it — which is the only way it could have been reached. */
    private removeTriggerSubtree(rootId: string): void {
        const store = useAppStore.getState();
        const all = store.connectionTriggers[this.connectionId] ?? [];
        const doomed = new Set<string>([rootId]);
        // Parents always precede their children in store order, so one pass down
        // the list reaches every descendant.
        for (const node of all) {
            if (node.parentId && doomed.has(node.parentId)) doomed.add(node.id);
        }
        store.removeTriggers(this.connectionId, [...doomed]);
        // Out of the engine now, not at the coalesced reload: that waits for a
        // microtask, and a packet's lines are all processed before one runs,
        // so a trigger killed (or expired) on its first line went on firing on
        // the rest of the packet. Desktop stops it from the next line
        // (mudlet-web#327).
        this.flushPendingApplies();
    }

    /**
     * Remove from the store the permanent items whose temporary parent has been
     * freed. Desktop deletes an item's children with it (~TTrigger →
     * deleteChildren), temporary or not, so the cleanup that frees a killed
     * temporary item frees the permanent subtree a script hung under it.
     * The engines report which parents went (takeOrphanedParents); until this
     * runs nothing reaches those nodes, and the lookups count them as gone.
     */
    private removeOrphanedTempChildren(): void {
        const refs = this.triggerEngine.takeOrphanedParents();
        if (refs.length > 0) this.removeSubtreesUnder('trigger', new Set(refs));
        const timerRefs = this.timerEngine.takeOrphanedParents();
        if (timerRefs.length > 0) this.removeSubtreesUnder('timer', new Set(timerRefs));
        const aliasRefs = this.aliasEngine.takeOrphanedParents();
        if (aliasRefs.length > 0) this.removeSubtreesUnder('alias', new Set(aliasRefs));
        const keyRefs = this.keyEngine.takeOrphanedParents();
        if (keyRefs.length > 0) this.removeSubtreesUnder('key', new Set(keyRefs));
    }

    /** Remove every permanent item hanging off a temporary one, of every kind. */
    private dropTempParentedNodes(): void {
        for (const type of ['trigger', 'alias', 'timer', 'key'] as const) this.removeSubtreesUnder(type, null);
    }

    /** Remove every store node of `type` hanging (at any depth) off one of the
     *  temp parent refs in `refs`, or off any temp parent at all when `refs`
     *  is null. */
    private removeSubtreesUnder(type: 'trigger' | 'alias' | 'timer' | 'key', refs: ReadonlySet<string> | null): void {
        const store = useAppStore.getState();
        const cid = this.connectionId;
        const all: readonly BaseTreeNode[] =
            type === 'trigger' ? store.connectionTriggers[cid] ?? []
            : type === 'alias' ? store.connectionAliases[cid] ?? []
            : type === 'timer' ? store.connectionTimers[cid] ?? []
            : store.connectionKeybindings[cid] ?? [];
        const doomed = new Set<string>();
        // Parents precede their children in store order (a child is always
        // created after its parent), so one pass reaches every descendant.
        for (const node of all) {
            const p = node.parentId;
            if (!p) continue;
            if (isTempParentRef(p) ? (refs === null || refs.has(p)) : doomed.has(p)) doomed.add(node.id);
        }
        if (doomed.size === 0) return;
        const ids = [...doomed];
        if (type === 'trigger') store.removeTriggers(cid, ids);
        else if (type === 'alias') store.removeAliases(cid, ids);
        else if (type === 'timer') store.removeTimers(cid, ids);
        else store.removeKeybindings(cid, ids);
    }

    /**
     * Mudlet `permAlias(name, parent, regex, luaCode)`. Creates a saved alias
     * named `name` under the alias group `parent` (empty = root). The pattern
     * is treated as a PCRE regex (matches Mudlet's TAlias.mRegexCode).
     * Returns the new alias id, or -1 if `parent` is non-empty but no alias
     * group of that name exists.
     */
    createPermAlias(name: string, parent: string, pattern: string, code: string): number {
        const store = useAppStore.getState();
        const aliases = store.connectionAliases[this.connectionId] ?? [];
        let parentId: string | null = null;
        if (parent && parent.length > 0) {
            parentId = this.resolvePermParent('alias', aliases, parent);
            if (parentId === null) return -1;
        }
        // An alias with neither a pattern nor a body is a FOLDER — that is how
        // permGroup(name, "alias") makes one, and startPermAlias decides it the
        // same way (`regex.isEmpty() && function.isEmpty()`). Filed as an
        // ordinary alias instead, the group came back from ancestors() as an
        // "item" and nothing could be nested under it.
        const isGroup = !pattern && !code;
        const uuid = store.addAlias(this.connectionId, {
            name,
            enabled: true,
            isGroup,
            parentId,
            pattern,
            command: '',
            code,
            language: 'lua',
            ...inheritedPackage(aliases, parentId),
        });
        // Ordered by its creation, as createPermTrigger's (mudlet-web#371).
        this.aliasEngine.reserveOrder([{ id: uuid }]);
        return this.numericIdFor(uuid);
    }

    /**
     * Mudlet `permTimer(name, parent, seconds, luaCode)`. Creates a saved
     * repeating timer under the timer group `parent` (empty = root). Returns
     * the new timer id, or -1 if `parent` is non-empty but no timer group of
     * that name exists.
     */
    createPermTimer(name: string, parent: string, delay: number, code: string): number {
        const store = useAppStore.getState();
        const timers = store.connectionTimers[this.connectionId] ?? [];
        let parentId: string | null = null;
        if (parent && parent.length > 0) {
            parentId = this.resolvePermParent('timer', timers, parent);
            if (parentId === null) return -1;
        }
        const seconds = Number.isFinite(delay) && delay > 0 ? delay : 0;
        const uuid = store.addTimer(this.connectionId, {
            name,
            // Created inactive, as in Mudlet: startPermTimer ends with
            // setIsActive(false), so a script has to enableTimer() it before it
            // ever fires. Other_spec pins this — a fresh permTimer must report
            // isActive == 0 and must not tick until enabled.
            enabled: false,
            // Mudlet: setIsFolder(timeout == 0 && function.isEmpty()). No
            // interval and no body means the caller wanted a group, which is
            // exactly how permGroup(name, "timer") is built on top of this.
            isGroup: seconds === 0 && code === '',
            parentId,
            seconds,
            code,
            language: 'lua',
            // Mudlet perm timers always repeat — TTimer has no one-shot mode;
            // only tempTimer is one-shot.
            repeat: true,
            ...inheritedPackage(timers, parentId),
        });
        return this.numericIdFor(uuid);
    }

    /**
     * Mudlet `permKey(name, parent, modifier, key, code)`. Creates a saved
     * keybinding under the key group `parent` (empty = root). `modifier` uses
     * the Qt::KeyboardModifier int (1=shift, 2=ctrl, 4=alt, 8=meta); -1 means
     * "no modifier" — used by `permGroup(name,"key")` to make a key folder.
     * Returns the new id or -1 when `parent` is non-empty but no key group of
     * that name exists.
     */
    createPermKey(name: string, parent: string, modifier: number, key: string | number, code: string): number {
        const store = useAppStore.getState();
        const keys = store.connectionKeybindings[this.connectionId] ?? [];
        let parentId: string | null = null;
        if (parent && parent.length > 0) {
            parentId = this.resolvePermParent('key', keys, parent);
            if (parentId === null) return -1;
        }
        // Mudlet keys the folder flag off the KEY CODE, not the modifier:
        // startPermKey is `setIsFolder(keycode == -1)`, and permKey(name, parent,
        // -1, "") passes that -1 as the code rather than as a modifier (the
        // modifier is only read when there are more than four arguments). Testing
        // the modifier instead meant permGroup(name, "key") produced a keybind.
        //
        //
        // Folders and keys alike start ACTIVE. Mudlet used to create the folder
        // inactive (the same -1 read as "inactive" too), and since a disabled
        // folder is never descended into, every key permGroup put inside it
        // silently never fired (Mudlet #10764, fixed in #10802).
        const isGroup = Number(key) === -1 || (modifier < 0 && (!key || key === ''));
        const uuid = store.addKeybinding(this.connectionId, {
            name,
            enabled: true,
            isGroup,
            parentId,
            key: isGroup ? '' : keyCodeFromMudletKey(key, modifier),
            modifiers: isGroup ? [] : modifiersFromMudletInt(modifier),
            // Kept verbatim: getKeyCode answers with it, and a shifted symbol
            // (Key_Exclam) is told apart from its unshifted key (Digit1) by it.
            ...(!isGroup && typeof key === 'number' && Number.isFinite(key) ? { qtKey: Number(key) } : {}),
            code,
            language: 'lua',
            ...inheritedPackage(keys, parentId),
        });
        // Ordered by its creation, as createPermTrigger's (mudlet-web#371).
        this.keyEngine.reserveOrder([{ id: uuid }]);
        return this.numericIdFor(uuid);
    }

    /**
     * Mudlet `tempButton(toolbar, name, orientation)`. Appends a transient
     * button under an existing toolbar group, with no command and no script:
     * TLuaInterpreter::tempButton gives it an empty one, and its third
     * argument is the orientation. Returns the new id, or a refusal code:
     * -1 when nothing has the toolbar's name, -2 when what has it is a plain
     * button (desktop's findAction(toolbar) takes the first action of that
     * name and refuses one that is not a folder, as a button under a button
     * never reaches a toolbar), -3 when a button or toolbar already has the
     * name — desktop refuses a duplicate rather than adding a second button,
     * so a script that makes its buttons on every load does not pile them up
     * (mudlet-web#238). The Lua wrapper turns each into nil and desktop's
     * message. `orientation` is round-tripped
     * onto the leaf for parity with Mudlet — the renderer doesn't use it at the
     * leaf, but ports that read it back via the store get a stable value.
     */
    createTempButton(toolbar: string, name: string, _orientation: number): number {
        const store = useAppStore.getState();
        const buttons = store.connectionButtons[this.connectionId] ?? [];
        const parent = buttons.find(b => b.name === toolbar);
        if (!parent) return -1;
        if (!parent.isGroup) return -2;
        // TLuaInterpreter::tempButton's findAction(name) looks at every
        // action, toolbars included, not just the ones on this toolbar.
        if (buttons.some(b => b.name === name)) return -3;
        const uuid = store.addButton(this.connectionId, {
            name,
            enabled: true,
            isGroup: false,
            parentId: parent.id,
            orientation: parent.orientation,
            location: parent.location,
            columns: 0,
            isPushDown: false,
            buttonState: false,
            code: '',
            language: 'lua',
        });
        return this.numericIdFor(uuid);
    }

    /**
     * Mudlet `tempButtonToolbar(name [, orientation [, location]])`. Creates a
     * transient toolbar (ButtonNode group). `orientation`: 0=horizontal,
     * 1=vertical. `location`: 0=top, 1=bottom, 2=left, 3=right, 4=floating.
     * Returns -1 when a toolbar or button of that name already exists —
     * desktop's findAction(name) is not limited to toolbars.
     */
    createTempButtonToolbar(name: string, orientation: number, location: number): number {
        const store = useAppStore.getState();
        const buttons = store.connectionButtons[this.connectionId] ?? [];
        if (buttons.some(b => b.name === name)) return -1;
        const uuid = store.addButton(this.connectionId, {
            name,
            enabled: true,
            isGroup: true,
            parentId: null,
            orientation: orientation === 1 ? 'vertical' : 'horizontal',
            location: BUTTON_LOCATIONS[location] ?? 'top',
            columns: 0,
            isPushDown: false,
            buttonState: false,
            code: '',
            language: 'lua',
        });
        return this.numericIdFor(uuid);
    }

    /** Mudlet `setButtonState(name, state)`. Flips the buttonState on the named
     *  two-state button. */
    /**
     * The button the button-state functions mean: a name finds the first
     * button (not toolbar) called that, a number is an item ID — the one
     * findItems() handed out, which Mudlet's getAction(id) resolves whatever
     * the item is, so a toolbar found by ID is simply not a push-down button.
     */
    private findButton(ref: string | number): ButtonNode | undefined {
        const buttons = useAppStore.getState().connectionButtons[this.connectionId] ?? [];
        if (typeof ref === 'number') return buttons.find(b => this.uuidToNumericId.get(b.id) === ref);
        if (!ref) return undefined;
        return buttons.find(b => !b.isGroup && b.name === ref);
    }

    /**
     * What `name` refers to, so the Lua side can say which of Mudlet's several
     * refusals applies: no such button, or a button that has no state to set
     * because it is not a two-state one.
     */
    buttonKindByName(name: string | number): 'missing' | 'plain' | 'pushdown' {
        const target = this.findButton(name);
        if (!target) return 'missing';
        return target.isPushDown ? 'pushdown' : 'plain';
    }

    /** True when the state actually changed. Mudlet answers false for a button
     *  that was already in the state asked for — "nothing to do" rather than
     *  "could not do it", which is why the caller can tell them apart only by
     *  having checked the name first. */
    setButtonStateByName(name: string | number, state: boolean): boolean {
        const store = useAppStore.getState();
        const target = this.findButton(name);
        if (!target || !target.isPushDown) return false;
        if (!!target.buttonState === !!state) return false;
        store.updateButton(this.connectionId, target.id, { buttonState: !!state });
        return true;
    }

    /** Mudlet `getButtonState(name)`. Reads the pressed state on a two-state
     *  button by name. Returns null when no such button (the Lua binding maps
     *  that to nil — Mudlet returns false/error). A button whose code will not
     *  compile still answers its state: TLuaInterpreter::getButtonState reads
     *  mButtonState without asking whether the button is active. */
    getButtonStateByName(name: string | number): boolean | null {
        const target = this.findButton(name);
        if (!target) return null;
        return !!target.buttonState;
    }

    /** Mudlet `setButtonStyleSheet(name, css)`. Stores raw CSS on every
     *  button, toolbar and menu with that name — desktop's
     *  `getActionUnit()->findItems(name)` styles each match, and a toolbar's
     *  sheet restyles the whole bar (mudlet-web#356). ButtonsBar applies it. */
    setButtonStyleSheetByName(name: string, css: string): boolean {
        if (!name) return false;
        const store = useAppStore.getState();
        const buttons = store.connectionButtons[this.connectionId] ?? [];
        const targets = buttons.filter(b => b.name === name);
        if (targets.length === 0) return false;
        this.layOutButtonBarsNow(() => {
            for (const target of targets) {
                store.updateButton(this.connectionId, target.id, { styleSheet: String(css ?? '') });
            }
        });
        return true;
    }

    /**
     * Apply a change to the button bars and lay it out before the script goes
     * on. A bar along the top or bottom takes its room from the main console,
     * which getMainWindowSize() and sysWindowResizeEvent report at once on
     * desktop — and a script holds the event loop a deferred render waits for.
     */
    private layOutButtonBarsNow(update: () => void): void {
        flushSync(update);
        this.session.windows.primeMainResize();
    }

    /**
     * Mudlet `showToolBar(name)` / `hideToolBar(name)`. Toggles the toolbar's
     * own enabled flag — the ButtonsBar shows only buttons whose toolbar is on, so that
     * is the show/hide hook. Returns null on success, or the reason it moved
     * nothing (which the Bridge shapes into Mudlet's `(nil, errMsg)`).
     *
     * Three rules from `ActionUnit::setToolBarActive`, none of them obvious:
     *
     * - A toolbar that came in a package answers to its OWN name, and the
     *   package's root node is left alone. Reaching a toolbar through its
     *   package used to be the only way, which meant hiding one hid every bar
     *   that package installed.
     * - The package's name still works, and then it moves every toolbar in it.
     * - A floating toolbar is refused, and says so: these functions dock and
     *   undock, and a floating bar is not in the docking arrangement at all.
     *   Reporting it as missing sent scripts looking for a name they had right.
     */
    toggleToolBarByName(name: string, show: boolean): string | null {
        if (!name) return `toolbar '${name}' not found`;
        const store = useAppStore.getState();
        const buttons = store.connectionButtons[this.connectionId] ?? [];
        const dockable = (b: ButtonNode) => b.location !== 'floating';
        const roots = buttons.filter(b => b.isGroup && b.parentId === null);
        // An installed package puts its items under a wrapper group of its own
        // name; a toolbar the profile itself owns is a root.
        const packageRoots = roots.filter(b => !!b.packageName);
        const childrenOf = (parent: ButtonNode) => buttons.filter(b => b.parentId === parent.id);

        // Its own name first, whether it is a root of the profile's own or a
        // toolbar that came inside a package.
        let targets = roots.filter(b => dockable(b) && !b.packageName && b.name === name);
        if (targets.length === 0) {
            targets = packageRoots.flatMap(root =>
                childrenOf(root).filter(b => dockable(b) && b.name === name));
        }
        // Then the name of a package, which covers every toolbar that came in
        // it. Only the package's own wrapper answers to this — every node in
        // there carries the package name, and matching on that alone would let
        // any one of its toolbars stand in for the whole package.
        if (targets.length === 0) {
            targets = packageRoots
                .filter(b => b.name === name)
                .flatMap(root => childrenOf(root).filter(dockable));
        }
        if (targets.length === 0) {
            const floats = buttons.some(b => b.isGroup && b.name === name && !dockable(b));
            return floats
                ? `toolbar '${name}' is set to float, which showToolBar() and hideToolBar() do not move`
                : `toolbar '${name}' not found`;
        }
        this.layOutButtonBarsNow(() => {
            for (const target of targets) {
                store.updateButton(this.connectionId, target.id, { enabled: !!show });
            }
        });
        return null;
    }

    /**
     * Mudlet `setScript(name, luaCode[, pos])`. Replaces the source of the
     * `pos`-th script (1-indexed; default 1) named `name` and runs the new
     * body once, before this returns. Returns the script's id, -1 if no such
     * script exists.
     */
    setScriptByName(name: string, code: string, pos: number): number {
        if (!name) return -1;
        const store = useAppStore.getState();
        const scripts = store.connectionScripts[this.connectionId] ?? [];
        const matches = scripts.filter(s => s.name === name);
        // 1-based, and position 0 is a miss rather than a clamp — same rule as
        // getScriptByName.
        const index = Math.floor(pos) - 1;
        if (index < 0 || index >= matches.length) return -1;
        const target = matches[index];
        const before = this.scriptCompileSeq;
        store.updateScript(this.connectionId, target.id, { code });
        // The body runs here, once, even when the code is what it was; the
        // Bridge.lua wrapper reads the outcome back (scriptLoadErrorById).
        this.compileScriptNow(target.id, before);
        return this.numericIdFor(target.id);
    }

    /**
     * Mudlet `getScript(name [, pos]) → code, id`. Returns the source of the
     * pos-th (1-indexed; default 1) script named `name` and that script's own
     * numeric id. Null when nothing sits at that position — the Bridge.lua
     * wrapper turns that into Mudlet's (-1, message).
     */
    removeScriptById(id: number): boolean {
        const store = useAppStore.getState();
        const scripts = store.connectionScripts[this.connectionId] ?? [];
        const target = scripts.find(s => this.uuidToNumericId.get(s.id) === id);
        if (!target) return false;
        store.removeScript(this.connectionId, target.id);
        this.takeInScriptChanges();
        return true;
    }

    getScriptByName(name: string, pos: number): { code: string; id: number } | null {
        if (!name) return null;
        const store = useAppStore.getState();
        const scripts = store.connectionScripts[this.connectionId] ?? [];
        const matches = scripts.filter(s => s.name === name);
        // Mudlet checks `pos >= 1 && pos <= size` and reports a miss otherwise,
        // so position 0 is a miss rather than being clamped up to the first
        // script — positions are 1-based and Other_spec pins that.
        const index = Math.floor(pos) - 1;
        if (index < 0 || index >= matches.length) return null;
        const target = matches[index];
        return { code: target.code ?? '', id: this.numericIdFor(target.id) };
    }

    /**
     * Mudlet `killTimer/killAlias/killTrigger/killKey(name)` deletes every
     * permanent item sharing the given name. Returns true if at least one was
     * removed. Mirrors `toggleTriggerByName`'s "all matches" semantics so
     * groups and their sibling-named items vanish together. The store
     * subscription tears down the runtime side (timers stop firing, triggers
     * recompile) on the next tick.
     */
    killByName(kind: 'timer' | 'alias' | 'trigger' | 'key', name: string): boolean {
        if (!name) return false;
        const store = useAppStore.getState();
        const id = this.connectionId;
        switch (kind) {
            case 'trigger': {
                // TriggerUnit::killTrigger walks the one name table newest
                // first, skipping permanent items and corpses: the engine's
                // temporaries — named after their id, or by
                // tempComplexRegexTrigger — come first.
                if (this.triggerEngine.killTempByName(name)) return true;
                // Then an isTempTrigger="yes" node a package XML brought in,
                // the one temporary trigger that lives in the store.
                const doomed = (store.connectionTriggers[id] ?? [])
                    .filter(t => t.temporary && t.name === name);
                if (doomed.length === 0) return false;
                for (const node of doomed) this.removeTriggerSubtree(node.id);
                return true;
            }
            // Mudlet's kill* only removes TEMPORARY items — TimerUnit::killTimer,
            // AliasUnit::killAlias, KeyUnit::killKey and TriggerUnit::killTrigger
            // each skip a permanent match ("permanent objects cannot be
            // removed") and a corpse, and kill the first live temporary one the
            // name table gives. A temporary item's name is its id.
            case 'timer': {
                const id = this.tempTree('timer')?.newestByName(name, false) ?? null;
                return id !== null && this.timerEngine.killTimer(id);
            }
            case 'alias':
                return this.aliasEngine.killTempByName(name);
            case 'key':
                return this.keyEngine.killTempByName(name);
        }
    }

    /**
     * Run a single script on the existing runtime without restarting it.
     *
     * Runs synchronously when the runtime is already up. That sync path is
     * load-bearing: notifyPackageInstalled raises sysInstallPackage right
     * after applyScriptsFromStore returns, and the package's own event
     * handlers (and the function `_G[scriptName]` they dispatch to) must be
     * defined by then. An `await` here — even on an already-resolved promise
     * — would defer the load to a microtask and the event would fire against
     * an empty handler set.
     */
    reloadScript(script: ScriptNode): void {
        // destroy() closes the Lua VM synchronously, so anything that reaches
        // here afterwards would load into a freed lua_State. The deferred branch
        // below is the dangerous one: it survives teardown by construction, so it
        // re-checks after the await as well as before.
        if (this.disposed) return;
        if (script.language !== 'lua') return;
        if (!script.code) {
            // Nothing to run, and nothing that can fail: an emptied body is a
            // clean compile, which is how setScript(name, "") repairs a script.
            this.scriptCompiledAt.set(script.id, ++this.scriptCompileSeq);
            this.compiledThisLoad?.add(script.id);
            if (this.failedScripts.delete(script.id)) {
                this.syncScriptHandlersFrom(useAppStore.getState().connectionScripts[this.connectionId] ?? []);
            }
            this.scriptLoadErrors.delete(script.id);
            return;
        }
        const rt = this.runtimes.lua;
        if (rt) { this.runScriptLoad(rt, script); return; }
        this.runtimeReady
            .then(rt => { if (!this.disposed) this.runScriptLoad(rt, script); })
            .catch(() => {});
    }

    /**
     * Force-run a profile script's body right now, even if its code is unchanged.
     * Backs the editor's "Run" / "Save & Run" button: the store subscription only
     * re-runs a script when its code actually changes (so editing one
     * script doesn't re-execute its untouched siblings), which means clicking
     * "Run" twice — or running a script you didn't edit — would otherwise do
     * nothing. Event-handler registrations live apart from the body (see
     * applyScriptsFromStore), so repeated runs stay idempotent.
     */
    runScript(scriptId: string): void {
        const node = (useAppStore.getState().connectionScripts[this.connectionId] ?? [])
            .find(s => s.id === scriptId);
        if (node) this.reloadScript(node);
    }

    private runScriptLoad(rt: IScriptingRuntime, script: ScriptNode): void {
        this.scriptCompiledAt.set(script.id, ++this.scriptCompileSeq);
        this.compiledThisLoad?.add(script.id);
        const wasFailed = this.failedScripts.has(script.id);
        const outerScript = this.runningScript;
        this.runningScript = { chunk: `Script: ${script.name}`, owner: script.packageName ?? '' };
        try {
            rt.load(script.code, script.name);
            this.failedScripts.delete(script.id);
            this.scriptLoadErrors.delete(script.id);
        } catch (err) {
            this.failedScripts.add(script.id);
            this.scriptLoadErrors.set(script.id, err);
            this.reportEntityError('script', script.id, script.name, err,
                rt.syntaxError?.(script.code, script.name) != null);
        } finally {
            this.runningScript = outerScript;
        }
        // A body that failed, or one that compiles again after failing, turns
        // its own handlers and those of everything under it off or back on.
        if (wasFailed !== this.failedScripts.has(script.id)) {
            this.syncScriptHandlersFrom(useAppStore.getState().connectionScripts[this.connectionId] ?? []);
        }
        this.api.flushOutput();
    }

    /**
     * Bring the runtime up to date with the scripts in the store right now,
     * and make sure the script `id` has been compiled since `before` (a
     * {@link scriptCompileSeq} read ahead of the store write): a body runs as
     * its code is set, whether or not the code changed (TScript::setScript).
     * The store subscription will usually have run it already. Returns why
     * that compile failed, or null when it ran. Backs permScript, setScript
     * and appendScript, which run the body exactly once — through here — and
     * report its error themselves.
     */
    private compileScriptNow(id: string, before: number): string | null {
        this.takeInScriptChanges();
        if ((this.scriptCompiledAt.get(id) ?? 0) <= before) {
            const node = (useAppStore.getState().connectionScripts[this.connectionId] ?? []).find(s => s.id === id);
            if (node) this.reloadScript(node);
        }
        return this.describeScriptLoadError(id);
    }

    /**
     * Take in a script-tree change a Lua call just made, now rather than when
     * the store subscription next runs: it is not attached while a first
     * profile load compiles the scripts, and a script that a body switches off
     * then must stop receiving events at once, as one it replaces must not be
     * compiled again by the walk. A no-op once the subscription has seen it,
     * and before the profile's scripts were first loaded, which takes in
     * everything anyway.
     */
    private takeInScriptChanges(): void {
        if (this.profileScriptsCompiled) this.applyScriptsFromStore();
    }

    /** What a script's last compile raised, for permScript/setScript's own
     *  error: the message, or for an error object that is not one, its type
     *  (TLuaInterpreter treats a number as a message, as lua_isstring does). */
    private describeScriptLoadError(id: string): string | null {
        if (!this.scriptLoadErrors.has(id)) return null;
        const err = this.scriptLoadErrors.get(id);
        const type = (err as { luaErrorObjectType?: unknown } | null)?.luaErrorObjectType;
        if (typeof type === 'string') return `error object is a ${type} value`;
        return describeThrown(err, 'script');
    }

    /** Why the script with this numeric id failed the last time its body ran,
     *  or null if it ran cleanly. */
    scriptLoadErrorById(id: number): string | null {
        const scripts = useAppStore.getState().connectionScripts[this.connectionId] ?? [];
        const target = scripts.find(s => this.uuidToNumericId.get(s.id) === id);
        return target ? this.describeScriptLoadError(target.id) : null;
    }

    get currentVFS(): ProfileVFS | null { return this.vfs; }

    /**
     * Submit one line from the command bar — Mudlet's `TCommandLine` calling
     * `Host::send` per newline-separated line. Echoes it, splits it on the
     * command separator, runs the parts through the aliases, and sends what
     * survives (raising sysDataSendRequest per part, so a handler calling
     * denyCurrentSend() can still abort an individual command).
     */
    sendCommand(text: string): void {
        // setCmdLineAction takes the whole Enter event, ahead of everything
        // else: no echo, no separator split, no aliases, no send — the script
        // owns the command bar end-to-end. It sits here rather than inside
        // hostSend because that is where Mudlet puts it (TCommandLine, not
        // Host::send), so an item's command field or an expandAlias() call
        // never consults it. Errors in the action are routed through printError
        // and still consume the input, so the bare text isn't silently sent.
        const action = this.api.getCmdLineAction();
        if (action) {
            try { action(text); }
            catch (e) { this.api.printError(`[setCmdLineAction] ${e instanceof Error ? e.message : String(e)}`); }
            this.api.flushOutput();
            return;
        }
        this.hostSend(text);
    }

    /** Run input through aliases. Returns true if an alias matched (caller should not send). */
    processInput(text: string): boolean {
        // An alias whose command expands into something its own pattern matches
        // recurses one level per pass, and the stack is what runs out. Mudlet
        // stops at 50 and lets the command through UNEXPANDED rather than
        // dropping it — the player asked for something, and a command the game
        // does not understand is a better answer than silence.
        // Once a chain has hit the cap, every expansion still nested under it is
        // turned away too, as AliasUnit does: an alias that expands into itself
        // twice per run would otherwise re-run a whole chain from every level
        // on the way back up — 2^50 runs. The outermost pass is untouched, so
        // its next expansion, or another alias on the same command, goes ahead.
        if (this.aliasRunawayStopped) return true;
        // A command a __gc finaliser sends while the capture tables are being
        // built goes to the game unexpanded (AliasUnit::processDataStream).
        if (this.runtimes.lua?.buildingCaptureTables?.()) return false;
        if (this.aliasDepth >= ScriptingEngine.MAX_ALIAS_DEPTH) {
            this.aliasRunawayStopped = true;
            this.api.postError(
                `Alias processing stopped to prevent a crash: "${text}" was expanded by an alias `
                + `${ScriptingEngine.MAX_ALIAS_DEPTH} times in a row, each time producing a command that matched `
                + 'an alias again. It goes to the game unexpanded. Send from the alias with send() rather than '
                + 'expandAlias(), or give it a pattern that does not match what it sends.');
            return false;
        }
        // Mudlet's AliasUnit::mProcessingDepth. An alias handler can call
        // expandAlias, re-entering this with an outer pass still walking the
        // alias list, so a killed alias is only freed once every nested pass has
        // unwound — freeing it at depth > 0 would pull it out from under the
        // walk. Killing already unsubscribed it, so it cannot fire meanwhile.
        this.aliasDepth++;
        try {
            return this.processInputPass(text);
        } finally {
            // At every depth, as AliasUnit's guard does: once the pass is over,
            // `command` holds the last command expanded, not the value an alias
            // script was handed back.
            this.runtimes.lua?.settleCommandAfterAliasPass?.();
            if (--this.aliasDepth <= 1) this.aliasRunawayStopped = false;
            // AliasUnit's doCleanup, once the outermost alias pass is over.
            if (this.aliasDepth === 0) this.aliasEngine.reapKilled();
        }
    }

    /** Nesting depth of {@link processInput} — see the note there. */
    private aliasDepth = 0;
    /** Set when a chain hits {@link MAX_ALIAS_DEPTH}, until it unwinds to the outermost pass. */
    private aliasRunawayStopped = false;
    /** AliasUnit::scmMaxProcessingDepth. */
    private static readonly MAX_ALIAS_DEPTH = 50;

    private processInputPass(text: string): boolean {
        // Mirror the input into the Lua `command` global before alias matching,
        // matching Mudlet's AliasUnit::processDataStream. Persists between inputs
        // so the stock "Repeat Last Command" key (`send(command)`) works.
        const lua = this.runtimes.lua;
        if (lua?.setExpandedCommand) lua.setExpandedCommand(text);
        else lua?.setCommand(text);
        // Every alias the command matches fires, not just the first: Mudlet's
        // pass walks the whole unit and matches each active alias in turn, so a
        // command two aliases claim runs both of them. The command is consumed
        // if any of them matched.
        //
        // Temporary and permanent aliases run interleaved, in creation order,
        // as desktop's single root list holds them. Each one runs as it is
        // reached, so an alias that enables or disables a later one decides
        // whether that one fires in this same pass.
        const consumed = this.aliasEngine.process(text, permMatch => {
            // matches[1] is the matched portion (Mudlet semantics), not the
            // whole input — see the perm-trigger note above (issue #4).
            this.executePermAlias(permMatch.alias, [permMatch.matchedText, ...permMatch.captures], permMatch.named);
        });
        this.api.flushOutput();
        return consumed;
    }

    /** Process a keyboard event. Returns true if a keybinding consumed it. */
    processKey(event: KeyboardEvent): boolean {
        // Mudlet's "React to all keybindings on the same key". Off by default,
        // matching desktop: two bindings on one key normally means the second
        // is a leftover, and firing both would be a surprise.
        const all = selectProfileField(useAppStore.getState(), this.connectionId, 'reactToAllKeybindings') === true;
        // Temporary and permanent keys in one creation-ordered walk, as
        // desktop's KeyUnit holds them.
        const fired = this.keyEngine.process(event, all, binding => this.executePermKeybinding(binding));
        this.api.flushOutput();
        return fired;
    }

    raiseEvent(event: string, args: unknown[] = []): void {
        this.emit(event, args);
    }

    /** Part of {@link EngineHost}: closeMudlet raises the exit event before it
     *  disconnects. */
    raiseExitEvent(): void {
        this.fireExit();
    }

    /** Raise sysExitEvent at most once, while the Lua runtime is still alive. */
    private fireExit(): void {
        if (this.exitFired) return;
        this.exitFired = true;
        this.raiseEvent('sysExitEvent');
    }

    notifyMapOpen(): void {
        this.mapOpen.notify();
    }

    /** Hand the API a getter for the current command-line text, used until the
     *  first {@link setCmdLineValue} mirrors one. Pass null to clear. */
    setCmdLineProvider(fn: (() => string) | null): void {
        this.api.setCmdLineProvider(fn);
    }

    /** Mirror a command-bar edit so Lua's getCmdLine() reads it without waiting
     *  for a re-render. Called by ProfileSession on every change. */
    setCmdLineValue(text: string): void {
        this.api.setCmdLineValue(text);
    }

    /** What getCmdLine() answers with — the mirror, which is current the moment
     *  a script writes it, unlike the React state behind it. */
    getCmdLineValue(): string {
        return this.api.getCmdLine();
    }

    /** The game took hidden input (ECHO): what the command bar holds is put
     *  aside as the command line, and the bar becomes the hidden-input box
     *  (see ScriptingAPI.beginHiddenInput). */
    beginHiddenInput(command: string): void {
        this.api.beginHiddenInput(command);
    }

    /** The prompt for hidden input ended. */
    endHiddenInput(): void {
        this.api.endHiddenInput();
    }

    /** The commands packages placed with addCommand, for the bar that draws
     *  them. Narrower than handing out the whole API: the toolbar needs to read
     *  the list, hear when it changes, and report a click. */
    get addonCommands() { return this.api.addonCommands; }

    addonCommandClicked(id: number): void {
        this.api.addonCommandClicked(id);
    }

    /** See ScriptingAPI.interceptMapperButton — the map button, menu entry and
     *  shortcut ask this before toggling the map. */
    interceptMapperButton(): boolean { return this.api.interceptMapperButton(); }
    mapperButtonMode(): 'default' | 'scripted' | 'disabled' { return this.api.mapperButtonMode(); }
    onMapperButtonModeChange(fn: () => void): () => void { return this.api.onMapperButtonModeChange(fn); }

    /** Hand the API a startLogging hook. Wired by ProfileSession, which owns
     *  the actual SessionLogger lifecycle. */
    setLoggingToggler(fn: ((enabled: boolean, format: LogFormat) => boolean | string) | null): void {
        this.api.setLoggingToggler(fn);
    }

    /** Mudlet `startLogging(state)` from outside a script — the autolog resume
     *  on profile load (Host::startSavedLogging). */
    startLogging(enabled: boolean): void {
        this.api.startLogging(enabled);
    }

    /** Where the live logger is writing, so startLogging can report the file. */
    setLoggingPathProvider(fn: (() => string | null) | null): void {
        this.api.setLoggingPathProvider(fn);
    }

    /** Mudlet's "Show errors in main console" — when on, script errors are also
     *  echoed (in red) into the main output window, not just the Errors tab. */
    setShowErrorsInMainWindow(enabled: boolean): void {
        this.api.showErrorsInMainWindow = enabled;
    }

    /** Mudlet `appendLog(text)` — forward to the active SessionLogger. */
    setLogAppender(fn: ((text: string) => void) | null): void {
        this.api.setLogAppender(fn);
    }

    /** Mudlet `closeMudlet()` — close the active profile (disconnect + return
     *  to the connection screen). */
    setCloseProfileCallback(fn: (() => void) | null): void {
        this.api.setCloseProfileCallback(fn);
    }

    /**
     * Mudlet `exportAreaImage(areaID, filePath[, zLevel])`. Renders the area to
     * PNG bytes via the mounted map widget's renderer, then writes them to the
     * profile VFS at `filePath` (relative paths resolve under the profile root,
     * the same convention as `io.open`/`downloadFile`). Returns the absolute
     * path written, or an error string (no VFS, mapper not open, or write
     * failure). Mudlet requires the mapper open; Mudlet Web's renderer lives in the
     * map widget, so the same precondition applies.
     */
    exportAreaImageToVfs(areaId: number, filePath: string, zLevel?: number | true): { path: string } | { error: string; target?: boolean } {
        const vfs = this.vfs;
        if (!vfs) return { error: 'no profile filesystem mounted' };
        // An unknown area is refused (nil) before the target is looked at; a
        // target that cannot be written is the export's own refusal (false).
        if (!this.session.windows.mapStore.hasArea(areaId)) return { error: `areaID ${areaId} not found` };
        const problem = exportTargetProblem(vfs, filePath, zLevel === true);
        if (problem) return { error: problem, target: true };
        if (zLevel === true) return this.exportEveryAreaLevelToVfs(areaId, filePath);
        const bytes = this.session.windows.exportAreaImage(areaId, zLevel);
        if (!bytes) return { error: `area ${areaId} could not be rendered (is the mapper open?)` };
        const abs = filePath.startsWith('/') ? filePath : `${vfs.profilePath}/${filePath}`;
        // Desktop renders at once and saves on a pool thread
        // (T2DMap::performImageSave), so a save that fails — a directory that
        // is not there, which is not made for it — has already been answered
        // true, and is reported on the main console instead, naming the path
        // the script gave.
        try {
            vfs.writeBinaryFile(abs, bytes, { createParents: false });
            void vfs.flush();
        } catch {
            this.session.postMessageLine(`[MAP]: Failed to save image to ${filePath}`);
        }
        return { path: abs };
    }

    /** exportAreaImage(areaID, filePath, true) — T2DMap::exportAreaToImage's
     *  every-z-level branch: one image per level of the area, each named
     *  `<base>_level_<z>.<suffix>` beside `filePath` (QFileInfo's
     *  completeBaseName and suffix, `png` when there is none). */
    private exportEveryAreaLevelToVfs(areaId: number, filePath: string): { path: string } | { error: string } {
        const store = this.session.windows.mapStore;
        const levels = [...new Set((store.getAreaRooms(areaId) ?? [])
            .map(id => store.getRoomCoordinates(id)?.[2])
            .filter((z): z is number => z !== undefined))].sort((a, b) => a - b);
        if (levels.length === 0) return { error: `Area ${areaId} has no Z levels` };
        const slash = filePath.lastIndexOf('/');
        const dir = slash >= 0 ? filePath.slice(0, slash + 1) : '';
        const name = filePath.slice(slash + 1);
        const dot = name.lastIndexOf('.');
        const base = dot >= 0 ? name.slice(0, dot) : name;
        const suffix = dot >= 0 ? name.slice(dot + 1) : '';
        for (const z of levels) {
            const r = this.exportAreaImageToVfs(areaId, `${dir}${base}_level_${z}.${suffix || 'png'}`, z);
            if ('error' in r) return { error: `Failed to export Z level ${z}: ${r.error}` };
        }
        return { path: filePath.startsWith('/') || !this.vfs ? filePath : `${this.vfs.profilePath}/${filePath}` };
    }

    /**
     * Mudlet `resetProfile()` — reload the entire profile as if just reopened:
     * clear every UI surface, tear down and recreate the Lua runtime (fresh
     * globals + event handlers), and re-run all scripts/aliases/triggers/timers/
     * keys from the current profile state. The reinit is deferred to a fresh
     * task: we are invoked from inside a Lua→JS call, and closing the lua_State
     * mid-call would free the VM under the running call (WASM abort). This is
     * exactly why Mudlet warns against calling it from a script-item — defer it
     * (`tempTimer(0, resetProfile)` works) or run it from the command line. A
     * concurrent reset is coalesced.
     *
     * Answers what Host::resetProfile_phase1 does: true once the reset is
     * armed, false for one already in progress (which it folds into) or one
     * refused because the profile is closing.
     */
    resetProfile(): boolean {
        if (this.disposed) { this.refuseDuringTeardown('resetProfile()'); return false; }
        // Already resetting is legitimate de-duplication, not a refusal.
        if (this.resetting) return false;
        this.resetting = true;
        setTimeout(() => { void this.performReset(); }, 0);
        return true;
    }

    private async performReset(): Promise<void> {
        if (this.disposed) { this.resetting = false; return; }
        try {
            // 0. The saved variables come back with the values they have now,
            //    as on desktop, not with whatever the last debounced profile-data
            //    flush happened to capture: take them out of `_G` before it goes.
            this.captureSavedVariables();
            // 1. Stop autonomous Lua callers, then tear down the runtime + the
            //    automation engines (NOT the VFS — unlike destroy(); we reopen
            //    against the same mount). The engines are reusable after
            //    destroy(): loadPerm/addTemp repopulate their cleared maps.
            this.timerEngine.destroy();
            this.runtimes.lua?.destroy();
            this.runtimes.lua = null;
            this.triggerEngine.destroy();
            this.aliasEngine.destroy();
            this.keyEngine.destroy();
            // The temporary items went with the engines, and so do the
            // permanent ones a script hung under them.
            this.dropTempParentedNodes();
            // 2. Clear every UI surface — "all UI elements will be cleared".
            //    Videos first: one that loses its label reports its end.
            this.session.videos.stopAll();
            this.session.windows.clearAll();
            this.session.labels.clearAll();
            this.session.cmdLines.clearAll();
            this.session.scrollBoxes.clearAll();
            this.session.sounds.stopAll();
            // Host::resetProfile_phase2 drops every stopwatch not flagged
            // persistent (removeAllNonPersistentStopWatches); the persistent
            // ones keep running across the reset, as across a reload.
            this.api.stopwatches.removeNonPersistent();
            // No script is left to turn off escape delimiters one had set, so
            // they would go on swallowing game text. The scripts that want
            // them set them again as they reload.
            this.api.clearCustomEscapeDelimiters();
            // 3. Recreate the Lua runtime against the same mounted VFS. This
            //    re-wires every api.* callback, reloads the bundled Lua, and
            //    gives a clean global table + empty event-handler registry.
            await this.createRuntime(this.vfs);
            // 4. Re-run all automation from the current store state and re-fire
            //    the load event. Resetting prevScripts forces a full reload
            //    (every enabled script is treated as new).
            this.prevScripts = [];
            this.profileScriptsCompiled = false;
            this.triggersReady = true; // PCRE wasm resolved long before any reset
            this.restoreSavedVariables();
            // Saved triggers keep their place ahead of temps the scripts create.
            this.triggerEngine.reserveOrder(
                useAppStore.getState().connectionTriggers[this.connectionId] ?? []);
            // Likewise the saved aliases, ahead of temp aliases scripts make.
            this.aliasEngine.reserveOrder(
                useAppStore.getState().connectionAliases[this.connectionId] ?? []);
            // And the saved keys, ahead of temp keys scripts make.
            this.keyEngine.reserveOrder(
                useAppStore.getState().connectionKeybindings[this.connectionId] ?? []);
            // The saved timers are active before any script body runs, as on
            // desktop, where they are built from the profile first; they are
            // armed by applyTimersFromStore, after the scripts.
            this.timerEngine.seedPerm(useAppStore.getState().connectionTimers[this.connectionId] ?? []);
            this.applyScriptsFromStore();
            this.applyAliasesFromStore();
            this.applyTriggersFromStore();
            this.applyTimersFromStore();
            this.applyKeybindingsFromStore();
            this.applyButtonsFromStore();
            this.raiseEvent('sysLoadEvent', [false]);
            this.api.flushOutput();
        } catch (err) {
            console.warn('[ScriptingEngine] resetProfile failed:', err);
            this.api.printError(`[resetProfile] ${err instanceof Error ? err.message : String(err)}`);
        } finally {
            this.resetting = false;
            // The timers went with the old runtime, and with them the end of a
            // save that was running and of anything it held up.
            if (!this.disposed) {
                this.profileSaveInFlight = false;
                this.profileSaveGeneration++;
                this.profileSaveEnded();
            }
        }
    }

    /**
     * Resolves once the initial load pass has finished (scripts/aliases/timers/
     * keys applied, triggers compiled, sysLoadEvent fired). The auto-connect
     * path awaits this so the MUD socket isn't dialed until every handler and
     * trigger is in place. Always resolves — never rejects — so a failed or
     * torn-down load can't leave a profile waiting to connect forever.
     */
    whenScriptsLoaded(): Promise<void> {
        return this.scriptsLoaded;
    }

    /**
     * Single entry point for dialing the MUD socket. Before the initial load
     * finishes, the request is deferred (held in pendingConnectUrl) so the
     * connection isn't made until every script handler and trigger is in place
     * — this covers both the auto-connect on profile open and any script that
     * calls connect()/connectToServer() from its body or a sysLoadEvent handler.
     * Once loading is done, requests dial immediately (the normal reconnect
     * path). The latest pending request wins, so exactly one socket opens.
     */
    /**
     * Report a script-initiated call that teardown refused.
     *
     * Mudlet and Mudlet Web reach the same end state by opposite routes, and it is
     * worth being precise about which:
     *
     *   Mudlet guards the ARRIVAL side. `TMainConsole::closeEvent` raises
     *   sysExitEvent while `Host::mIsClosingDown` is still false, so a
     *   handler's connectToServer/reconnect is accepted and may even open a
     *   socket. `Host::closeChildren()` sets the flag afterwards, and every
     *   inbound callback is gated on it — cTelnet::slot_socketConnected,
     *   slot_socketDisconnected, slot_socketReadyToBeRead, postData,
     *   postMessage all early-return. The connection is accepted, then
     *   discarded.
     *
     *   Mudlet Web guards the INITIATION side, because its teardown is synchronous:
     *   destroy() runs start to finish with no yield point, and MudSession
     *   disposes the client immediately after, so a socket opened here would
     *   be torn down microseconds later regardless. Refusing up front is the
     *   same outcome without the pointless socket.
     *
     * The observable difference is only what the script is told, and there
     * Mudlet Web is deliberately the more honest of the two: Mudlet returns success
     * for a connection that will never deliver a byte. Hence this log line —
     * the divergence is intentional, but it must not be silent.
     *
     * Routed to script.log rather than the output window: by this point the
     * console may already be unmounting, and the log buffer lives on MudSession
     * so the Errors tab can still show it.
     */
    private refuseDuringTeardown(call: string): void {
        const msg = `${call} ignored — the profile is shutting down. `
            + '(Mudlet accepts this during sysExitEvent but then discards the '
            + 'resulting connection; mudlet refuses it up front.)';
        this.session.events.emit('script.log', msg, 'error');
        console.warn(`[mudlet] ${msg}`);
    }

    requestConnect(url: string): void {
        if (this.disposed) { this.refuseDuringTeardown('connect()'); return; }
        if (this.scriptsLoadComplete) {
            this.session.connect(url);
        } else {
            this.pendingConnectUrl = url;
        }
    }

    /**
     * Mark the initial load complete: unblock whenScriptsLoaded() and dial any
     * connect request that arrived while loading. Idempotent. Called on every
     * load outcome — success, load failure, and teardown — so a connect never
     * waits forever.
     */
    private markScriptsLoaded(): void {
        if (this.scriptsLoadComplete) return;
        this.scriptsLoadComplete = true;
        this.resolveScriptsLoaded();
        const url = this.pendingConnectUrl;
        this.pendingConnectUrl = null;
        if (url !== null && !this.disposed) this.session.connect(url);
    }

    destroy(): void {
        // ── Phase 1: disarm ──────────────────────────────────────────────────
        // The bare minimum that must precede user code, and nothing else. Both
        // of these stop a sysExitEvent handler from resurrecting the profile
        // we are closing: `disposed` makes connect()/resetProfile() inert, and
        // dropping a deferred dial stops markScriptsLoaded() from opening a
        // socket on the way down. Deliberately NOT teardown — every other
        // subsystem is still fully live for phase 2.
        this.disposed = true;
        this.pendingConnectUrl = null;
        window.removeEventListener('pagehide', this.onPageHide);
        window.removeEventListener('pageshow', this.onPageShow);

        // ── Phase 2: user code, against an intact engine ─────────────────────
        // sysExitEvent dispatches into Lua synchronously, so handlers run to
        // completion here — with the store, the VFS, the SQL bridge, the Lua
        // VM and the socket all still working. This is the only re-entrancy
        // point in destroy(); nothing below may move above it.
        this.fireExit();

        // ── Phase 3: persist what phase 2 produced ───────────────────────────
        // Runs after the handlers so anything they changed is captured:
        // flushProfileData() snapshots the live store and the Lua globals
        // (captureSavedVariables), and the store subscription is still bound
        // so their edits are visible. Both must precede the VFS/VM teardown.
        this.markScriptsLoaded();
        this.flushProfileData();
        // Mudlet saves an unsaved map when the profile closes
        // (TMainConsole::closeEvent → saveMapFile), after sysExitEvent.
        this.session.windows.flushMapSave();

        // ── Phase 4: tear down ───────────────────────────────────────────────
        for (const t of this.moduleSyncTimers.values()) clearTimeout(t);
        this.moduleSyncTimers.clear();
        // Lets go of the Client.GUI offers still waiting; none is installed now.
        this.resumeGuiInstalls();
        // Cancel a still-pending deferred mapOpenEvent so it can't fire mid/post
        // teardown (the emit would no-op anyway, but don't leave a stray timer).
        this.mapOpen.dispose();
        this.storeUnsub?.();
        // The session's temporary items end with it, and so do the permanent
        // items hung under them — which were never saved.
        this.dropTempParentedNodes();
        this.storeUnsub = null;
        for (const unsub of this.unsubs) unsub();
        this.unsubs.length = 0;
        this.session.windows.onRaiseEvent = undefined;
        this.session.windows.onDownloadMap = undefined;
        this.session.windows.onCmdLineDefaultSend = undefined;
        this.session.cmdLines.onDefaultSend = undefined;
        this.session.windows.cmdLineHost = DEFAULT_CMD_LINE_HOST;
        this.session.cmdLines.cmdLineHost = DEFAULT_CMD_LINE_HOST;
        this.session.windows.onStartSpeedWalk = undefined;
        this.session.windows.onFileDrop = undefined;
        this.session.windows.onMxpFrameResized = undefined;
        this.session.sounds.onMediaStarted = undefined;
        this.session.sounds.onMediaFinished = undefined;
        this.session.sounds.onMediaPaused = undefined;
        this.session.sounds.onMediaCaption = undefined;
        this.session.videos.onStarted = null;
        this.session.videos.onEnded = null;
        this.session.videos.onMediaCaption = null;
        // Stop everything that can fire a Lua callback BEFORE closing the VM.
        // The timer engine is the only autonomous async caller into Lua (a
        // tempTimer's setTimeout → dispatchCb); line feed and key bindings are
        // pull-based and already severed above (flushLines unsub), and HTTP/
        // sound/TTS/map events route through guarded paths or nulled dispatchers.
        // This runs after fireExit so a timer scheduled by a sysExitEvent handler
        // is cleared too. (TimerEngine.destroy is idempotent — useEngines also
        // calls it.) Without this, a timer firing post-close hits a freed
        // lua_State → WASM out-of-bounds abort → broken teardown → app hang.
        this.timerEngine.destroy();
        this.runtimes.lua?.destroy();
        this.runtimes.lua = null;
        if (this.publishedInactiveButtons
            && inactiveButtons.get(this.connectionId) === this.publishedInactiveButtons) {
            inactiveButtons.clear(this.connectionId);
        }
        this.triggerEngine.setLuaEval(null);
        this.triggerEngine.setColorMatcher(null);
        this.triggerEngine.setRunawayReporter(null);
        this.api.setCaptureShiftHook(null);
        this.triggerEngine.setPermDisabler(null);
        this.triggerEngine.setOrphanListener(null);
        this.timerEngine.setOrphanListener(null);
        this.aliasEngine.setOrphanListener(null);
        this.keyEngine.setOrphanListener(null);
        this.triggerEngine.setCompileErrorReporter(null);
        // Unbind the host. This does NOT guard against late *Lua* calls —
        // lua_close ran a few lines up. It guards against DOM-side callers
        // that outlive the engine: a rendered line's hyperlink onClick closure
        // captures the API, and the output area may unmount after this. Those
        // paths bottom out in guarded methods (`if (!lua) return`), but the
        // store-backed ones do not — without this, getPackageNames /
        // createPermTrigger would read and mutate a closed profile's tree.
        //
        // Placement: destroy() is fully synchronous, so nothing external can
        // observe the states between its statements — this call's position is
        // free EXCEPT for one hard constraint. fireExit() above dispatches
        // sysExitEvent into Lua synchronously, so exit handlers re-enter the
        // API while teardown is in progress. Hoisting this above fireExit()
        // (tempting, since "unbind first" reads tidier) would hand those
        // handlers an inert host and silently break every sysExitEvent script
        // that saves state on the way out. It must stay after fireExit().
        this.api.setHost(null);
        this.session.sounds.stopAll();
        this.session.sounds.setLoader(null);
        this.session.sounds.setPathResolver(null);
        this.api.destroy();
        // The VFS is owned by App (it mounted/registered it before render and
        // flushes/unmounts it on profile close) — the engine only drops its
        // reference here, it does not unmount.
        this.vfs = null;
    }

    // Tag a Lua error with the source entity (kind + id + name + line) so the
    // error log can render a jump-to-source button. `printError` forwards the
    // source through the script.log event into the session buffer.
    /** Packages and modules whose items are being read in right now — their
     *  scripts are running as part of the install. */
    private readonly installing = new Set<string>();
    /**
     * Modules whose XML stopped part-way through (#8696). The items read in
     * before the break are in the profile and running, but they are only part
     * of the module, so writing them back out over its file — which is what a
     * sync does — would destroy the rest. Kept until a read gets all the way
     * through.
     */
    private readonly unloadedModules = new Set<string>();

    private noteModuleLoaded(name: string, data: { parseError?: string }): void {
        if (data.parseError) this.unloadedModules.add(name);
        else this.unloadedModules.delete(name);
    }
    /** Removals asked of a package or module by its own install-time scripts,
     *  waiting for that install to finish. */
    private readonly heldRemovals: { name: string; kind: 'package' | 'module' }[] = [];

    /**
     * A package's scripts run while its install is still reading it in, and a
     * one-shot installer package asks for its own removal from one of them.
     * Carried out there and then, that took the items out from under the
     * install (Mudlet #10867 — a crash there, a half-installed package here),
     * so a removal of the package being installed is held over and carried
     * out once the install is done: the install is announced, and then the
     * removal. Removing any OTHER package still happens at once. Answers
     * whether it was held; asking twice holds it once.
     */
    private holdRemovalIfInstalling(name: string, kind: 'package' | 'module'): boolean {
        if (!this.installing.has(name)) return false;
        if (!this.heldRemovals.some(r => r.name === name && r.kind === kind)) {
            this.heldRemovals.push({ name, kind });
        }
        return true;
    }

    /** Carry out the held removals once nothing they name is installing, on the
     *  next pass of the event loop — after the install that held them has
     *  answered and raised its events. On the timer engine, as the postponed
     *  installs are, so a spec's pumpEvents() reaches it. */
    private carryOutHeldRemovals(): void {
        if (this.heldRemovals.length === 0) return;
        this.timerEngine.addTemp(0, () => {
            const due = this.heldRemovals.filter(r => !this.installing.has(r.name));
            for (const removal of due) {
                this.heldRemovals.splice(this.heldRemovals.indexOf(removal), 1);
                if (removal.kind === 'module') this.uninstallModuleByName(removal.name);
                else this.uninstallPackageByName(removal.name);
            }
        });
    }

    /**
     * Each item's last compile check, per kind: what it was run on (chunk name
     * and code) and the error, or null. Kept so an item is compiled again only
     * when its code or name changes, not on every reload of its unit.
     */
    private readonly compileChecks =
        new Map<CodeItemKind, Map<string, { code: string; chunkName: string; err: string | null }>>();
    /** Compile errors already put in the error log, by kind, chunk and code —
     *  not by id, so a module re-read under new ids does not report again. */
    private readonly reportedCompileErrors = new Set<string>();

    /**
     * The error compiling a piece of an item's code gives (see itemSyntaxError),
     * or null when it compiles — or when there is no runtime to ask yet, which
     * lets the item be. A new error is handed to `report`, once.
     */
    private compileError(kind: CodeItemKind, key: string, code: string, chunkName: string,
        report: (err: string) => void): string | null {
        const rt = this.runtimes.lua;
        if (!rt?.syntaxError) return null;
        let checks = this.compileChecks.get(kind);
        if (!checks) this.compileChecks.set(kind, checks = new Map());
        const prev = checks.get(key);
        if (prev && prev.code === code && prev.chunkName === chunkName) return prev.err;
        const err = itemSyntaxError(rt, code, chunkName);
        checks.set(key, { code, chunkName, err });
        if (err !== null) {
            const reported = `${kind}\0${chunkName}\0${code}`;
            if (!this.reportedCompileErrors.has(reported)) {
                this.reportedCompileErrors.add(reported);
                report(err);
            }
        }
        return err;
    }

    /**
     * Whether an item's code will not compile — Mudlet's `mOK_code = false`,
     * or for a trigger's Lua-function pattern `mOK_init = false`. Either way
     * `Tree::canBeActivated` refuses it: the item never matches or fires, its
     * command is not sent, and `isActive` reports it off, whatever its switch
     * says. Fixing the code brings it back as its switch has it.
     *
     * The error goes in the error log once: desktop shows it on the item in
     * the editor, where it is found when the item "does nothing".
     */
    private cannotCompile(kind: CodeItemKind, node: CompilableItem): boolean {
        let broken = false;
        if (node.code && node.language === 'lua') {
            const chunkName = itemChunkName(kind, node.name);
            broken = this.compileError(kind, node.id, node.code, chunkName, err => {
                const source: ScriptLogSource = { kind, id: node.id, name: node.name };
                const line = parseLuaErrorLine(err);
                if (line !== undefined) source.line = line;
                this.api.printError(`[${formatErrorPrefix(kind, node.name)}] Lua syntax error: ${err}`, source);
            }) !== null;
        }
        if (kind === 'trigger' && node.patterns) {
            node.patterns.forEach((p, i) => {
                if (p.type !== 'luaFunction' || !p.text) return;
                // TTrigger::setRegexCodeList's function name doubles as the chunk name.
                const chunkName = `trigger${this.uuidToNumericId.get(node.id) ?? 0}condition${i}`;
                const err = this.compileError(kind, `${node.id}#${i}`, p.text, chunkName, reason => {
                    this.api.printError(
                        `[${formatErrorPrefix(kind, node.name)}] Error: in item ${i + 1}, lua function "${p.text}" `
                        + `failed to compile, reason: "${reason}".`,
                        { kind, id: node.id, name: node.name });
                });
                if (err !== null) broken = true;
            });
        }
        return broken;
    }

    /** The ids of `items` whose code will not compile (see cannotCompile), for
     *  their engine to leave inactive. Checks for items no longer in the list
     *  are forgotten. */
    private uncompilableIds(kind: CodeItemKind, items: readonly CompilableItem[]): Set<string> {
        const out = new Set<string>();
        for (const node of items) if (this.cannotCompile(kind, node)) out.add(node.id);
        const checks = this.compileChecks.get(kind);
        if (checks) {
            const live = new Set(items.map(i => i.id));
            for (const key of [...checks.keys()]) {
                if (!live.has(key.split('#')[0])) checks.delete(key);
            }
        }
        return out;
    }

    /**
     * Whether a permanent item of `kind` cannot be active because something in
     * it failed to compile: its code, or (triggers and aliases) a pattern.
     */
    private itemCannotBeActive(kind: CodeItemKind, node: CompilableItem): boolean {
        if (this.cannotCompile(kind, node)) return true;
        if (kind === 'trigger') return this.triggerEngine.hasInvalidPattern(node.id);
        if (kind === 'alias') return this.aliasEngine.hasInvalidPattern(node.id);
        return false;
    }

    /** Scripts and triggers of the package being installed that do not work,
     *  gathered while it installs; null when no install is under way. */
    private installProblems: string[] | null = null;

    /**
     * Commit a package's (or module's) items with `commit` and answer what in
     * them does not work, as Host::installPackage does: every script whose body
     * stopped with an error as it ran, in the order the package lists them,
     * then every trigger whose body will not even compile — a trigger's body
     * does not run until its pattern matches, so compiling it is the only way
     * to find out now. Plain text, joined with "; ", or null when all is well.
     *
     * The console is left alone: a script asked for this install and has the
     * answer to report however it likes, and a module sync would otherwise
     * repeat it on every save for as long as the module stays broken.
     */
    private collectInstallProblems(
        name: string,
        commit: () => void,
        items: Pick<MudletImportResult, 'triggers' | 'timers' | 'aliases' | 'buttons' | 'keys' | 'loadErrors'>,
    ): string | null {
        const outer = this.installProblems;
        const problems: string[] = [];
        this.installProblems = problems;
        this.installing.add(name);
        try {
            commit();
        } finally {
            this.installProblems = outer;
            this.installing.delete(name);
        }
        // Every kind whose Lua is compiled as it is read, in the order
        // XMLimport reads their packages — each unit names the items it could
        // not compile (XMLimport::mItemsWithErrors), in document order: a
        // group ahead of what is in it, and an item's script ahead of its
        // patterns. A group's script is compiled like any other item's.
        const rt = this.runtimes.lua;
        const kinds: [CodeItemKind, readonly { code?: string; language?: string; name: string }[]][] = [
            ['trigger', items.triggers], ['timer', items.timers], ['alias', items.aliases],
            ['button', items.buttons], ['key', items.keys],
        ];
        for (const [kind, list] of kinds) {
            for (const item of list ?? []) {
                if (item.code && item.language === 'lua') {
                    const err = itemSyntaxError(rt, item.code, itemChunkName(kind, item.name));
                    if (err) problems.push(`${item.name}: Lua syntax error: ${err}`);
                }
                const patternError = kind === 'trigger' ? this.triggerPatternErrors(item as TriggerNode)
                    : kind === 'alias' ? aliasPatternError((item as AliasNode).pattern)
                        : null;
                if (patternError) problems.push(`${item.name}: ${patternError}`);
            }
        }
        // Then each file that could not be read whole, named by the package
        // (and the file, for an archive): the install's loadErrors, which go
        // to the caller and the install events behind the items' errors.
        problems.push(...(items.loadErrors ?? []));
        return problems.length > 0 ? problems.join('; ') : null;
    }

    /**
     * Why a trigger's patterns do not all compile, in the plain text
     * XMLimport hands back for TTrigger::setRegexCodeList's error: one
     * sentence per pattern that failed, numbered by its place in the list, or
     * null when they all compile (a trigger with no patterns is kept for its
     * script and is not broken).
     */
    private triggerPatternErrors(trigger: TriggerNode): string | null {
        const errors: string[] = [];
        (trigger.patterns ?? []).forEach((p, i) => {
            if (!p.text && p.type !== 'prompt') return;
            const item = i + 1;
            if (p.type === 'regex') {
                const reason = perlPatternError(p.text);
                if (reason !== null) errors.push(`Error: in item ${item}, perl regex "${p.text}" failed to compile, reason: "${reason}".`);
            } else if (p.type === 'luaFunction') {
                const fn = `trigger${this.uuidToNumericId.get(trigger.id) ?? 0}condition${i}`;
                const reason = this.runtimes.lua?.syntaxError?.(`function ${fn}() ${p.text}\nend`, fn) ?? null;
                if (reason !== null) errors.push(`Error: in item ${item}, lua function "${p.text}" failed to compile, reason: "${reason}".`);
            } else if (p.type === 'colorTrigger') {
                const problem = colorPatternProblem(p.text);
                if (problem === 'noColors') {
                    errors.push(`Error: in item ${item}, no colors to match were set - at least one of the foreground or background must not be ignored.`);
                } else if (problem === 'noMatch') {
                    errors.push(`Error: in item ${item}, color pattern "${p.text}" names no color that can be matched.`);
                }
            }
        });
        return errors.length > 0 ? errors.join(' ') : null;
    }

    private reportEntityError(
        kind: ScriptLogSourceKind,
        id: string,
        name: string,
        err: unknown,
        compileFailed = false,
    ): void {
        const prefix = formatErrorPrefix(kind, name);
        const msg = describeThrown(err, prefix);
        // A script that stops with an error while its package is installing
        // is reported to whoever asked for the install, too — see
        // collectInstallProblems — saying, as desktop does, whether its body
        // would not compile or raised as it ran.
        if (kind === 'script' && this.installProblems) {
            const what = compileFailed ? 'Lua syntax error' : 'Lua error';
            this.installProblems.push(`${name}: ${what}: ${msg}`);
        }
        const source: ScriptLogSource = { kind, id, name };
        const line = parseLuaErrorLine(msg);
        if (line !== undefined) source.line = line;
        this.api.printError(`[${prefix}] ${msg}`, source);
    }

    private executePermAlias(alias: AliasNode, matches: string[], named?: Record<string, string>): void {
        if (alias.command) {
            // Host::send again — TAlias::execute is no different from the
            // others, so an alias whose command names another alias chains, and
            // each expansion is echoed as its own line. Sent exactly as written:
            // desktop does no %1…%9 capture substitution in the command field
            // (captures are the script's, via `matches`).
            this.hostSend(alias.command);
        }
        if (alias.code && alias.language === 'lua') {
            try {
                const lua = this.runtimes.lua;
                const run = () => lua?.runWithMatches(alias.code, alias.name, matches, undefined, named,
                    undefined, undefined, undefined, undefined, itemChunkName('alias', alias.name));
                if (lua?.asAliasScript) lua.asAliasScript(run);
                else run();
            } catch (err) {
                this.reportEntityError('alias', alias.id, alias.name, err);
            }
        }
    }

    private executePermTrigger(
        trigger: TriggerNode,
        matches: (string | undefined)[],
        matchedText: string,
        multimatches?: (string | undefined)[][],
        namedGroups?: Record<string, string>,
        captureSpans?: { start: number; length: number }[],
        namedSpans?: Record<string, { start: number; length: number }>,
        matchStart?: number,
        groupCount?: number,
        multiNamedGroups?: (Record<string, string> | undefined)[],
        wholeMatchSkipped?: boolean[],
        positionsInCurrentColumns?: boolean,
    ): void {
        // The highlight finds each capture where it is now for itself (it
        // leaves out a trailing "\n" first), so it is handed them as matched
        const arrivedSpans = captureSpans;
        const arrivedStart = matchStart;
        let fullMatchLength: number | undefined;
        // Every trigger matches the line as it arrived, so the positions of a
        // text match are moved past what triggers earlier in the pass edited
        // before the fire's script or command gets them
        // (TTrigger::executeWithCaptures)
        if (!positionsInCurrentColumns && this.api.passLineEdited()) {
            const now = (span: { start: number; length: number }) => this.api.passSpanNow(span);
            captureSpans = captureSpans?.map(now);
            if (namedSpans) {
                namedSpans = Object.fromEntries(Object.entries(namedSpans).map(([k, v]) => [k, now(v)]));
            }
            if (matchStart !== undefined && matchedText) {
                const whole = now({ start: matchStart, length: matchedText.length });
                matchStart = whole.start;
                fullMatchLength = whole.length;
            }
        }
        // Built-in sound, first: TTrigger::execute plays it ahead of the command
        // and the script (TTrigger.cpp:1320-1330), at full volume — desktop has
        // no GUI for the level either — and through the API media origin, so
        // muteMediaAPI silences it like any playSoundFile.
        if (trigger.soundTrigger && trigger.soundFile) {
            void this.api.sounds.playSound({ name: trigger.soundFile, volume: 100, origin: 'api' });
        }

        // Built-in command send
        if (trigger.command) {
            // Echoed, separator-split and alias-expanded like every other item's
            // built-in command — TTrigger::execute takes both Host::send
            // defaults. Sent literally, with no %1…%9 capture substitution, as
            // desktop does. The fire's captures are already set, as
            // TTrigger::match sets them before execute(), so what the command
            // sets off (a sysDataSendRequest handler) can select them.
            const fullMatchSpan = matchStart !== undefined && matchedText
                ? { start: matchStart, length: fullMatchLength ?? matchedText.length }
                : undefined;
            const send = () => this.hostSend(trigger.command!);
            const lua = this.runtimes.lua;
            if (lua?.withCaptures) lua.withCaptures(matches, captureSpans, namedSpans, fullMatchSpan, send);
            else send();
        }

        // Built-in highlight.
        //
        // Mudlet walks the whole flattened capture list — {whole, groups…} per
        // occurrence — and paints each entry EXCEPT the whole-match ones, but
        // only when there is more than one entry to choose from. So a pattern
        // with capture groups recolours its groups and leaves the rest of the
        // match alone; a pattern without them recolours the match itself; and a
        // match-all pattern does that for every occurrence, not just the first.
        // Mudlet Web painted `matches[1]` and stopped, which got the no-groups
        // single-match case right and the other two wrong.
        // A multiline trigger's fire has no match of its own (matchedText is
        // empty): its highlight was painted per condition, as each pattern
        // matched — see TriggerEngine.setHighlighter.
        if (matchedText) {
            this.paintHighlight(trigger, matches, arrivedStart, arrivedSpans, groupCount,
                wholeMatchSkipped, positionsInCurrentColumns);
        }

        // User code
        if (trigger.code && trigger.language === 'lua') {
            try {
                const fullMatchSpan = matchStart !== undefined && matchedText
                    ? { start: matchStart, length: fullMatchLength ?? matchedText.length }
                    : undefined;
                this.runtimes.lua?.runWithMatches(
                    trigger.code, trigger.name, matches, multimatches, namedGroups,
                    captureSpans, namedSpans, fullMatchSpan, multiNamedGroups,
                    itemChunkName('trigger', trigger.name));
            } catch (err) {
                this.reportEntityError('trigger', trigger.id, trigger.name, err);
            }
        }
    }

    /** Paint a trigger's built-in highlight over what one match captured, on
     *  the line being processed. Shared by the single-line fire and by each
     *  condition of a multiline trigger as it matches. */
    private paintHighlight(
        trigger: TriggerNode,
        matches: readonly (string | undefined)[],
        matchStart: number | undefined,
        captureSpans: readonly { start: number; length: number }[] | undefined,
        groupCount: number | undefined,
        wholeMatchSkipped?: readonly boolean[],
        positionsInCurrentColumns?: boolean,
    ): void {
        if (!isColorizing(trigger) || !trigger.highlight) return;
        const { fg, bg } = trigger.highlight;
        const fgColor = fg ? highlightColor(fg) : null;
        const bgColor = bg ? highlightColor(bg) : null;
        if (!fgColor && !bgColor) return;
        const format = {
            ...(fgColor ? { foreground: fgColor } : {}),
            ...(bgColor ? { background: bgColor } : {}),
        };
        // On the line being processed, wherever an earlier trigger's script
        // left the cursor.
        this.api.onPassLine(() => {
            for (const { text, span } of highlightTargets(matches, matchStart, captureSpans, groupCount, wholeMatchSkipped)) {
                let target = span;
                if (target) {
                    // Patterns match the line with a "\n" after it, which is not in
                    // the line itself, and are found where earlier triggers'
                    // edits moved them (TTrigger::selectTextMatch)
                    if (text.endsWith('\n')) target = { start: target.start, length: target.length - 1 };
                    if (!positionsInCurrentColumns) target = this.api.passSpanNow(target);
                }
                const ok = target
                    ? this.api.selectSection(target.start, target.length)
                    : this.api.selectString(text, 1) >= 0;
                if (!ok) continue;
                this.api.applyFormatToSelection(format);
                this.api.deselect();
            }
        });
    }

    private executePermKeybinding(binding: KeyNode): void {
        // TKey::execute calls Host::send(mCommand) with both defaults, so the
        // showSentText mode decides the echo (not the keybinding), and the
        // command is separator-split and alias-expanded on the way out.
        if (binding.command) this.hostSend(binding.command);
        if (binding.code && binding.language === 'lua') {
            try {
                this.runtimes.lua?.run(binding.code, `key "${binding.name}"`, itemChunkName('key', binding.name));
            } catch (err) {
                this.reportEntityError('key', binding.id, binding.name, err);
            }
        }
    }

    /**
     * Run a button's command + code. The Lua `code` runs on every click.
     * For two-state buttons, `nextState=true` (going DOWN) sends `commandDown`,
     * otherwise (going UP) sends `command`. A single-state button sends
     * `command` — its desktop commandButtonDown, which the importer moves
     * there. A plain button imported before that still carries the desktop
     * down command in `commandDown`, and that is the one desktop sends.
     */
    executeButton(button: ButtonNode, nextState: boolean): void {
        // A button whose code will not compile cannot be active, and desktop
        // does not put it on a toolbar to be clicked (see applyButtonsFromStore).
        if (this.cannotCompile('button', button)) return;
        // Desktop's TToolBar/TEasyButtonBar::slot_pressed flips the button's
        // mButtonState before TAction::execute runs it, so the button's own
        // script reading getButtonState("<its name>") sees the state it just
        // went to, not the one it left (mudlet-web#356).
        if (button.isPushDown) {
            const live = (useAppStore.getState().connectionButtons[this.connectionId] ?? [])
                .find(b => b.id === button.id);
            if (live && !!live.buttonState !== nextState) {
                useAppStore.getState().updateButton(this.connectionId, button.id, { buttonState: nextState });
            }
        }
        const cmd = button.isPushDown
            ? (nextState ? button.commandDown : button.command)
            : (button.commandDown || button.command);
        this.api.clickedButtonState = button.isPushDown && nextState ? 2 : 1;
        // Echoed, split and alias-expanded, matching TAction::execute's
        // Host::send call.
        if (cmd) this.hostSend(cmd);
        if (button.code && button.language === 'lua') {
            try {
                this.runtimes.lua?.run(button.code, `button "${button.name}"`, itemChunkName('button', button.name));
            } catch (err) {
                this.reportEntityError('button', button.id, button.name, err);
            }
        }
        this.api.flushOutput();
    }

    /**
     * Run a flushLines batch end-to-end: triggers, rendering, then deferred-echo
     * flush. Shared between the network-driven flushLines listener and the
     * scripting `feedTriggers` API so both paths preserve identical semantics
     * (line ordering, ANSI carry, trigger-echo placement).
     */
    /** Part of {@link EngineHost} — also reached directly from the flushLines
     *  subscription, and by feedTriggers via the host so synthetic batches share
     *  ordering semantics with network output. */
    processFlushBatch(groups: { text: string; type: string; fromServer?: boolean; unended?: boolean }[]): void {
        // The main console's view holds still until the whole batch is handled.
        this.api.holdMainScroll();
        try {
            this.processFlushGroups(groups);
        } finally {
            this.api.releaseMainScroll();
        }
    }

    private processFlushGroups(groups: { text: string; type: string; fromServer?: boolean; unended?: boolean }[]): void {
        for (const { text, type, fromServer, unended } of groups) {
            try {
                const lines = text.split('\n');
                if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

                // Only MUD-typed groups participate in cross-line/cross-batch
                // SGR carry. Client-side echoes and errors are formatted
                // independently and shouldn't inherit (or perturb) the server's
                // running colour state.
                const carryEnabled = type === 'mud';
                let carryState: FormatStateSnapshot | undefined =
                    carryEnabled ? this.mudCarryState : undefined;

                for (let i = 0; i < lines.length; i++) {
                    try {
                        let line = lines[i];
                        // A trigger on the line before may have fed an
                        // unterminated line of its own; it sits in TBuffer's
                        // mMudLine, which this line is then appended to.
                        if (i > 0 && type === 'mud') {
                            const held = this.api.takeHeldFeedText();
                            if (held) line = held + line;
                        }
                        const isLast = i === lines.length - 1;
                        const lineIsPrompt = !unended && this.promptPending && isLast;
                        if (lineIsPrompt) this.promptPending = false;
                        // What ended the line, which decides whether a <NOBR>
                        // joins it to the next: a newline, the prompt marker,
                        // the idle flush of a line the game left unfinished —
                        // or nothing yet, for the game's unfinished line a feed
                        // carries on.
                        const lineEnd: MxpLineEnd = unended && isLast ? 'none'
                            : lineIsPrompt ? 'prompt'
                            : !isLast || text.endsWith('\n') ? 'newline'
                            : 'flush';
                        // The last unit of this line is not complete yet: the
                        // next line carries it on.
                        let holdLast = lineEnd === 'none';
                        // Units after the line's own parts: text a <DEST> could
                        // not redirect, which is not the line being carried on.
                        let unitsAfterParts = 0;

                        // Build the render units for this network line. Normally one
                        // unit per line, but when MXP is active a single line can carry
                        // several visual lines via <BR> tags — splitMxpResultLines
                        // breaks the parsed result on those newlines so each renders
                        // (and fires triggers) on its own. `blankRenders` forces a
                        // blank line to render (true for an intentional <BR>-split gap;
                        // for a single line it mirrors the old `line === ''` rule so a
                        // text-free MXP line — e.g. pure <!ENTITY> defs — stays hidden).
                        const units: { plain: string; buffer: AnsiAwareBuffer; blankRenders: boolean }[] = [];
                        if ((this.mxpActive || this.forceMxpProcessorOn) && type === 'mud') {
                            // MXP is live: parse the in-band markup into styled
                            // segments + clean (tag/entity-decoded) plain text, and
                            // wire any <SEND>/<A> links into clickable hyperlinks.
                            // The parser owns SGR carry on these lines (it walked
                            // every byte), so computeTrailingState is bypassed.
                            const r = this.mxp.parseLine(line, carryState, fromServer !== false, lineEnd);
                            if (r.joined) holdLast = true;
                            if (debugMxpEnabled()) logMxpLine(line, r.segments);
                            carryState = r.trailingSnapshot;
                            const parts = splitMxpResultLines(r);
                            const multiLine = parts.length > 1;
                            for (const part of parts) {
                                const buffer = new AnsiAwareBuffer(part.segments);
                                this.wireMxpLinks(buffer, part.links);
                                this.wireOsc8Links(buffer);
                                units.push({
                                    plain: part.plain,
                                    buffer,
                                    blankRenders: multiLine ? true : line === '',
                                });
                            }
                            // <DEST> writes redirected text into a frame. A redirect to
                            // a frame that doesn't exist falls back to inline main
                            // rendering (the parser already pulled it out of the main
                            // line), matching Mudlet's degradation when
                            // setMxpDestination fails. (<FRAME> itself was carried out
                            // during the parse — see the onFrame hook.)
                            if (r.redirects) for (const rd of r.redirects) {
                                const fbuf = new AnsiAwareBuffer(rd.segments);
                                // A <SEND>/<A> inside the <DEST> is offset into the
                                // redirected text, not the main line, so it has to be
                                // wired onto the frame's own buffer — otherwise the
                                // frame renders underlined text that does nothing.
                                this.wireMxpLinks(fbuf, rd.links);
                                this.wireOsc8Links(fbuf);
                                if (!this.api.mxpWriteToFrame(rd.frame, fbuf, rd.eof, rd.eol)) {
                                    units.push({ plain: rd.plain, buffer: fbuf, blankRenders: rd.plain === '' });
                                    unitsAfterParts++;
                                }
                            }
                            // MXP <SOUND>/<MUSIC> are the same server-driven audio
                            // triggers as MSP, so route them through the identical
                            // resolve-and-play path (media/ cache, U= download, game
                            // mute gate).
                            if (r.sounds) for (const s of r.sounds) void this.handleMspCommand(s);
                        } else {
                            const buffer = new AnsiAwareBuffer(line, carryState, this.osc8Presets);
                            // Styling MXP left open when it was turned off is
                            // still painted, over the ANSI pen (see openStyle).
                            const mxpStyle = this.mxp.openStyle();
                            if (mxpStyle && buffer.length > 0) buffer.applyFormat([0, buffer.length], mxpStyle);
                            this.wireOsc8Links(buffer);
                            // The buffer's text is the line with every escape
                            // sequence (SGR, OSC 8 links, cursor moves, …) already
                            // consumed — exactly what's rendered — so trigger
                            // matching sees the same plain text the user sees.
                            const plain = buffer.text;
                            // computeTrailingState reflects the *actual* end-of-line
                            // SGR — including trailing resets, and unchanged across
                            // blank lines — unlike buffer.trailingState() which only
                            // sees the last text segment's state.
                            carryState = computeTrailingState(line, carryState, buffer.openHyperlink);
                            units.push({ plain, buffer, blankRenders: line === '' });
                        }

                        if (type === 'mud') {
                            // A line the game left open is carried on by this one.
                            const open = this.openMudLine;
                            if (open && units.length > 0) {
                                this.openMudLine = null;
                                const first = units[0];
                                first.buffer.insertBuffer(0, open.buffer);
                                first.plain = open.plain + first.plain;
                            }
                            if (holdLast && units.length > unitsAfterParts) {
                                const [held] = units.splice(units.length - 1 - unitsAfterParts, 1);
                                this.openMudLine = { buffer: held.buffer, plain: held.plain };
                            }
                        }

                        for (let u = 0; u < units.length; u++) {
                            let { plain, buffer, blankRenders } = units[u];
                            // Only the final visual line of a prompt-bearing network
                            // line is the prompt (e.g. just the "> ", not the room).
                            const isPrompt = lineIsPrompt && u === units.length - 1;

                            // Mudlet `blankLinesBehaviour` (TBuffer::commitLineData):
                            // decided before the line is stored, so it governs what
                            // the triggers and the buffer see, not only the display.
                            // "hide" drops an empty server line outright — no trigger
                            // sees it and getLines never has it; "replacewithspace"
                            // stores, triggers on and draws a single space instead.
                            // Empty means empty once the escapes are consumed, as
                            // desktop tests the decoded line. Server output only
                            // (feedTriggers included, which desktop runs through
                            // the same TBuffer); echoes and errors never get here
                            // as 'mud'.
                            if (type === 'mud' && plain.length === 0 && !buffer.deleted) {
                                const behaviour = this.session.blankLinesBehaviour;
                                if (behaviour === 'hide') continue;
                                if (behaviour === 'replacewithspace') {
                                    plain = ' ';
                                    buffer = new AnsiAwareBuffer(' ');
                                    blankRenders = true;
                                }
                            }

                            // Every line goes to the triggers, blank ones included.
                            // Mudlet's TMainConsole::runTriggers appends a '\n' to
                            // the line before handing it over, so an empty line
                            // arrives as "\n" and a `^(.*)$` pattern matches it with
                            // an empty capture — which is how a chain that collects a
                            // room description gets its blank separator lines
                            // (mudlet-web#159). Skipping them here also shortened
                            // every fire-length and line-delta window by however many
                            // blanks the server sent.
                            this.session.currentLineSilenced = false;
                            this.session.currentLineSilencedTexts = [];
                            this.processLineTriggers(plain, buffer, isPrompt);

                            const shouldRender =
                                !buffer.deleted &&
                                (blankRenders || plain.length > 0 || !FILTER_ANSI_ONLY_LINES);
                            if (shouldRender) {
                                // A line longer than the main window's wrap width
                                // is stored as several buffer lines once its
                                // triggers have run, and drawn as those lines.
                                const pieces = this.api.wrapNetworkLine(buffer);
                                const now = Date.now();
                                pieces.forEach((piece, i) => this.session.events.emit(
                                    'message', piece, type, now, isPrompt && i === pieces.length - 1));
                            } else if (buffer.deleted && type === 'mud') {
                                // The log still has to hear of it: text a gagging
                                // trigger appendLog()s waits behind the line before.
                                this.session.events.emit('line.gagged');
                            }

                            // Flush this line's trigger echoes right after it renders so
                            // they land in Mudlet's position — directly after the line
                            // they fired on — instead of being deferred to the end of
                            // the whole batch (which dumped every line's echo below the
                            // last rendered line).
                            this.api.flushDeferredEcho();
                        }
                    } catch (err) {
                        // One line that fails to process must not take the rest of the
                        // network flush down with it — every later line would otherwise
                        // vanish unseen and untriggered (mudlet-web#174).
                        this.api.printError(`[scripting] line flush failed: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }

                if (carryEnabled) this.mudCarryState = carryState;
            } finally {
                // Safety net: guarantees isDeferringEcho is reset and any echo
                // left buffered by a mid-line throw is flushed.
                this.api.flushDeferredEcho();
            }
        }
        this.reapKilledTempItems();
        // Host::incomingStreamProcessor raises the queued MXP events only after
        // translateToPlainText, so a handler sees what the triggers made of the
        // line. A nested feedTriggers drains the shared queue at its own end.
        if (this.mxpEventQueue.length > 0) {
            while (this.mxpEventQueue.length > 0) {
                const { name, attrs, body } = this.mxpEventQueue.shift()!;
                this.runtimes.lua?.setMxpElement(name, attrs, body);
                this.raiseEvent(`mxp.${name.toLowerCase()}`);
            }
            this.reapKilledTempItems();
        }
    }

    /**
     * Lead the first server group with whatever an unterminated feedTriggers
     * left held. Mudlet feeds both into the one TBuffer, whose mMudLine the
     * fed text is still sitting in, so the server's next line completes it
     * rather than arriving above it.
     */
    private withHeldFeedText(
        groups: { text: string; type: string; fromServer?: boolean }[],
    ): { text: string; type: string; fromServer?: boolean }[] {
        const at = groups.findIndex(g => g.type === 'mud');
        if (at < 0) return groups;
        const held = this.api.takeHeldFeedText();
        if (!held) return groups;
        return groups.map((g, i) => (i === at ? { ...g, text: held + g.text } : g));
    }

    /**
     * Free everything killed while this batch was processed.
     *
     * Mudlet's alias/trigger/timer/key units each defer freeing a killed item to
     * the end of the line that killed it, rather than dropping it at the kill.
     * That is what makes a killed item still findable for the rest of the pass —
     * `exists` finds it, `isActive` says 0, and a second kill can tell "already
     * dead" (false) from "never existed" (also false, but for the other reason).
     * Nothing can fire in the meantime: killing unsubscribes immediately.
     */
    private reapKilledTempItems(): void {
        this.aliasEngine.reapKilled();
        this.triggerEngine.reapKilled();
        this.removeOrphanedTempChildren();
        this.api.timers.reapKilled();
        this.api.keys.reapKilled();
    }

    /**
     * Attach clickable hyperlinks for the MXP `<SEND>`/`<A>` ranges the parser
     * found. `setHyperlink` overlays each range while preserving the segments'
     * existing colours/attributes (including the underline the parser applied as
     * a link cue). Link behaviour — send a MUD command, open a URL in a new tab,
     * or pop up a multi-command menu — is built by ScriptingAPI.
     */
    private wireMxpLinks(buffer: AnsiAwareBuffer, links: MxpLink[]): void {
        for (const link of links) {
            const hl = this.api.createMxpHyperlink(
                link.kind, link.payload, link.hint, link.prompts?.cmds, link.prompts?.hints,
                () => this.mxp.isLinkLive(link.id),
            );
            buffer.setHyperlink([link.start, link.end], hl);
        }
    }

    /**
     * Turn OSC 8 hyperlinks (recorded by the ANSI/MXP parser as a bare `url` on
     * the segment) into clickable links. `createOsc8Hyperlink` maps the URI's
     * scheme to the action — send a command, seed the command bar, or open a
     * URL — and drops links whose scheme isn't allowed. Runs after
     * `wireMxpLinks` so an MXP `<SEND>` overlaid on the same text wins.
     */
    private wireOsc8Links(buffer: AnsiAwareBuffer): void {
        buffer.bindUrlHyperlinks((url, link) => this.api.createOsc8Hyperlink(url, link));
    }

    /**
     * Run all triggers against `plain` (the original ANSI-stripped text).
     * Trigger handlers that call selectString/fg/bg/deleteLine modify `buffer`
     * in-place. The buffer is NOT rendered here — the caller renders it after
     * this returns, so the final rendered line already has all colorization.
     *
     * echo/cecho output from trigger handlers is deferred (via ScriptingAPI)
     * and flushed after all lines in the batch are rendered.
     */
    private processLineTriggers(plain: string, buffer: AnsiAwareBuffer, isPrompt = false): void {
        // A trigger can call feedTriggers, which lands back here for a line of
        // its own; the outer line has to be the one `line` names again once that
        // returns, or the rest of the outer pass reads the fed line instead.
        // Only a nested pass puts it back: the outermost one leaves `line` as
        // the last line to have arrived, for whatever runs before the next.
        const outerLine = this.lineTriggerDepth > 0 ? this.runtimes.lua?.getCurrentLine() : undefined;
        this.lineTriggerDepth++;
        this.api.beginLine(buffer, isPrompt);
        try {
            this.runtimes.lua?.setCurrentLine(plain, isPrompt);
            // A line a __gc finaliser feeds while the capture tables are being
            // built is shown but runs no triggers, as TriggerUnit::
            // processDataStream turns it away: a pass would replace the
            // captures the build is in the middle of.
            if (this.runtimes.lua?.buildingCaptureTables?.()) return;
            // Single Mudlet-style pass over permanent + temporary triggers in one
            // ordered list: each node is matched and acted on in registration
            // order, so a permanent trigger fires before a temp created later
            // that also matches the line (and vice-versa for the rare runtime
            // permanent). Replaces the old temp-then-perm two-phase split.
            this.triggerEngine.process(plain, isPrompt, (m) => {
                this.executePermTrigger(
                    m.trigger,
                    // Mudlet (and Mudlet Web's temp-trigger path) put the whole regex
                    // MATCH at matches[1], not the whole line — they only differ
                    // for an unanchored pattern that matches a substring. Passing
                    // `plain` here made `selectString(matches[1])` highlight the
                    // entire line (issue #4). matchedText is the matched portion.
                    // A fire with no capture groups (Lua-function or prompt
                    // pattern, a fire-length line) hands the script an empty
                    // `matches`, as desktop's bare execute() does.
                    m.captureless ? [] : [m.matchedText, ...m.captures],
                    m.matchedText,
                    m.multimatches,
                    m.namedGroups,
                    m.captureSpans,
                    m.namedSpans,
                    m.matchStart,
                    m.groupCount,
                    m.multiNamedGroups,
                    m.wholeMatchSkipped,
                    m.positionsInCurrentColumns,
                );
            });
        } finally {
            this.lineTriggerDepth--;
            this.api.endLine();
            if (outerLine !== undefined) this.runtimes.lua?.setCurrentLine(outerLine, isPrompt);
        }
    }

    /** How many {@link processLineTriggers} passes are running, one inside the
     *  other when a trigger calls feedTriggers. */
    private lineTriggerDepth = 0;

    private emit(event: string, args: unknown[]): void {
        try {
            this.runtimes.lua?.emitEvent(event, args);
        } catch (err) {
            this.api.printError(`[event "${event}"] ${describeThrown(err, `event "${event}"`)}`);
        }
    }

    private bridgeEvents(session: MudSession): void {
        // Mudlet `sysProfileFocusChangeEvent(focused)` — fires on tab/window
        // focus transitions for this profile. Mudlet Web has one active profile at
        // a time, so we map it to document.visibilitychange (the cheapest
        // signal that fires both on Alt-Tab and tab switches).
        const onVisibility = () => {
            this.raiseEvent('sysProfileFocusChangeEvent', [document.visibilityState === 'visible']);
        };
        document.addEventListener('visibilitychange', onVisibility);
        this.unsubs.push(() => document.removeEventListener('visibilitychange', onVisibility));

        // Mudlet `sysApplicationFocusChangeEvent(active)` — the application
        // gaining or losing the OS focus (mudlet::slot_applicationStateChanged),
        // raised only on a change. The browser's equivalent is the page
        // holding keyboard focus. document.hasFocus() rather than the event's
        // own kind: focus moving into an iframe inside the page (an HTML panel)
        // blurs the window without the page losing focus, and the check is
        // deferred because hasFocus() still answers the old state mid-blur.
        // Not every host document has hasFocus() (an embedder's shim, a test
        // double); without it the page is taken as always active.
        const pageHasFocus = () => typeof document.hasFocus === 'function' ? document.hasFocus() : true;
        let appActive = pageHasFocus();
        let focusTimer: ReturnType<typeof setTimeout> | null = null;
        const onAppFocus = () => {
            if (focusTimer !== null) clearTimeout(focusTimer);
            focusTimer = setTimeout(() => {
                focusTimer = null;
                const now = pageHasFocus();
                if (now === appActive) return;
                appActive = now;
                this.raiseEvent('sysApplicationFocusChangeEvent', [now]);
            }, 0);
        };
        window.addEventListener('focus', onAppFocus);
        window.addEventListener('blur', onAppFocus);
        this.unsubs.push(() => {
            window.removeEventListener('focus', onAppFocus);
            window.removeEventListener('blur', onAppFocus);
            if (focusTimer !== null) clearTimeout(focusTimer);
        });

        // Mudlet `sysSettingChanged(setting, value)`. Desktop raises it for a
        // short, fixed list of boolean settings only — the ones whose Host
        // setters go through raiseSettingChangedEvent (compactInputLine,
        // mapperPanelVisible, enableClosedCaption, advertiseScreenReader,
        // announceIncomingText, accessibleLabels) and MudletMedia's two mute gates — always as
        // (getConfig key, boolean), and only when the value actually changed.
        // Every other setting changes silently, so the store is watched for
        // those keys alone, compared by the value getConfig would answer.
        const seedProfile = useAppStore.getState().connectionProfile[this.connectionId];
        let lastProfile: Record<string, unknown> = (seedProfile ?? {}) as Record<string, unknown>;
        let lastSettings = reportedSettingValues(lastProfile);
        const raiseSettingChanges = (prev: boolean[], next: boolean[]) => {
            REPORTED_SETTINGS.forEach(({ key }, i) => {
                if (next[i] !== prev[i]) this.raiseEvent('sysSettingChanged', [key, next[i]]);
            });
        };
        // Mudlet also reports the main console's font as a whole, as
        // ("main window font", family, size), whenever either half changes
        // (Host::updateConsolesFont), after the console's own
        // sysFontChangeEvent("main", family, size) — whether a script or the preferences
        // changed it. Tracked by what the console is drawn in, so a write that
        // lands on the same font raises nothing, as setDisplayFont does not.
        const mainFont = (): [string, number] => [this.api.getFont() ?? '', this.api.getFontSize() ?? 0];
        let lastMainFont = mainFont().join('\u0000');
        // The script editor's font is reported the same way, by what it reads
        // code in: ("editorFontFollowsDisplay", bool) when it starts or stops
        // following the display font, then ("editor font", family, size) when
        // the font it shows moved — which a display font moving is, only while
        // the editor follows it.
        let lastEditorFont = this.api.editorFontState();
        this.unsubs.push(useAppStore.subscribe((state) => {
            const next = (state.connectionProfile[this.connectionId] ?? {}) as Record<string, unknown>;
            if (next === lastProfile) return;
            const prevSettings = lastSettings;
            const nextSettings = reportedSettingValues(next);
            const [family, size] = mainFont();
            const fontNow = `${family}\u0000${size}`;
            const fontChanged = fontNow !== lastMainFont;
            lastMainFont = fontNow;
            const prevEditorFont = lastEditorFont;
            const editorFont = this.api.editorFontState();
            lastEditorFont = editorFont;
            // Adopted before anything is raised, not after: a handler is allowed
            // to write a setting back from inside the event, and that write
            // re-enters this subscriber. Diffing it against the pre-change
            // snapshot would either re-raise the change it is responding to or,
            // once the outer call finally assigned, leave `lastProfile` holding
            // a value the store no longer has.
            lastProfile = next;
            lastSettings = nextSettings;
            raiseSettingChanges(prevSettings, nextSettings);
            if (fontChanged) {
                // The console's own sysFontChangeEvent first — TConsole::setFont
                // raises it before Host::updateConsolesFont reports the setting.
                this.raiseEvent('sysFontChangeEvent', ['main', family, size]);
                this.raiseEvent('sysSettingChanged', ['main window font', family, size]);
            }
            if (editorFont.follows !== prevEditorFont.follows) {
                this.raiseEvent('sysSettingChanged', ['editorFontFollowsDisplay', editorFont.follows]);
            }
            if (editorFont.family !== prevEditorFont.family || editorFont.size !== prevEditorFont.size) {
                this.raiseEvent('sysSettingChanged', ['editor font', editorFont.family, editorFont.size]);
            }
        }));

        this.unsubs.push(
            session.events.on('prompt', () => {
                // Every marker ends a line (a bare one an empty line), and that
                // line is the last of the batch flushed next.
                this.promptPending = true;
                this.visibility.onPrompt();
            }),
            // OSC 8 visibility expiry: a user command (echo) is "input", any
            // other non-error line is "output". Concealing the armed links is
            // the controller's job; with none armed each call is a no-op.
            session.events.on('message', (_text, type) => {
                if (type === 'echo') this.visibility.onInput();
                else if (type !== 'error') this.visibility.onOutput();
            }),
            // Mudlet `sysTelnetEvent(type, option, message)` — fired by
            // MudClient for every telnet IAC command but GA/EOR. The message
            // goes over as bytes (desktop's ARGUMENT_TYPE_BYTES), not text.
            session.events.on('telnet.event', (type, option, message) => {
                this.raiseEvent('sysTelnetEvent', [type, option, new LuaBytes(message)]);
            }),
            // Mudlet `sysEchoAnomalyDetected` — raised once when the echo
            // handler trips its 5-toggles-in-5s safeguard and refuses ECHO
            // for the rest of the session. cTelnet raises it through
            // raiseProtocolEvent(name, ""), so it carries one empty string.
            session.events.on('telnet.echo.anomaly', () => {
                this.raiseEvent('sysEchoAnomalyDetected', ['']);
            }),
            // Mudlet `raiseProtocolEvent("sysProtocolRejected", name)` — fired
            // when Mudlet Web refuses a telnet option it deliberately doesn't support
            // (SUPPRESS_GO_AHEAD, LINEMODE — line mode only, like Mudlet).
            session.events.on('protocol.rejected', (protocol) => {
                this.raiseEvent('sysProtocolRejected', [protocol]);
            }),
            // Mudlet `raiseProtocolEvent("sysProtocolEnabled"/"sysProtocolDisabled",
            // name)` — every telnet option the negotiator takes up or loses,
            // under the name Mudlet gives it. Scripts hang their protocol setup
            // off these (the bundled GMCP.lua re-subscribes its modules on the
            // enabled event), so they must fire for a protocol that comes back
            // mid-session and not only once per connection.
            session.events.on('protocol.enabled', (protocol) => {
                this.enabledProtocols.add(protocol);
                this.raiseEvent('sysProtocolEnabled', [protocol]);
            }),
            session.events.on('protocol.disabled', (protocol) => {
                this.enabledProtocols.delete(protocol);
                // Mudlet stops the MXP processor when the option goes away,
                // unless the profile forces it on (cTelnet, TN_WONT/TN_DONT).
                if (protocol === 'MXP') {
                    this.telnetMxpEnabled = false;
                    if (!this.forceMxpProcessorOn) this.mxpActive = false;
                }
                this.raiseEvent('sysProtocolDisabled', [protocol]);
            }),
            // Mudlet `sysCharacterModeDetected` — the server requested SGA and
            // enabled server-side echo (character-at-a-time), which Mudlet Web can't
            // drive well. Raised once per connection, and — matching Mudlet's
            // cTelnet::checkCharacterModePattern — accompanied by a visible
            // [ WARN ] line in the main output. Like sysEchoAnomalyDetected
            // it goes through raiseProtocolEvent(name, ""): one empty string.
            session.events.on('charmode.detected', () => {
                this.raiseEvent('sysCharacterModeDetected', ['']);
                this.session.events.emit('message',
                    mudletWarn('This game appears to use character-at-a-time mode, which is not '
                        + 'supported. Input may not work as expected. Consider using keybindings '
                        + 'for immediate key response instead.'),
                    'warn', Date.now());
            }),
            session.events.on('flushLines', (groups) => {
                // TEMP DIAGNOSTIC: set window.__MUDLET_DEBUG_FLUSH = true in the
                // devtools console to log each network flush batch's raw line
                // groups (newlines escaped) so we can see the exact order lines
                // arrive relative to trigger echoes. Remove once diagnosed.
                if ((globalThis as { __MUDLET_DEBUG_FLUSH?: boolean }).__MUDLET_DEBUG_FLUSH) {
                    // eslint-disable-next-line no-console
                    console.log('[FLUSH BATCH]', groups.map(g => ({ type: g.type, text: g.text })));
                }
                try {
                    this.processFlushBatch(this.withHeldFeedText(groups));
                } catch (err) {
                    this.api.printError(`[scripting] line flush failed: ${err instanceof Error ? err.message : String(err)}`);
                }
            }),
            session.events.on('client.connect', () => {
                // Drop any colour carry from a prior session — the new server
                // starts at default SGR.
                this.mudCarryState = undefined;
                this.openMudLine = null;
                // MXP renegotiates per connection; drop any leftover definitions/
                // open tags/modes and wait for the new session's mxp.negotiated.
                this.mxp.reset();
                this.mxpActive = false;
                this.telnetMxpEnabled = false;
                this.mxpAutoEnabled = false;
                // The processor is off until the preference below turns it back
                // on, locked secure as Host's signal_connected slot does.
                this.forceMxpProcessorOn = false;
                // Frames belong to the session that declared them, so the new
                // one starts from an unsplit main window (Mudlet resets its
                // TMxpFrameManager on connect for the same reason).
                this.api.mxpResetFrames();
                // Re-apply the persisted "force MXP processing on" preference —
                // `mxp.reset()` above has just cleared the secure-mode lock it
                // implies. Connect is deliberately the only place this is read:
                // Mudlet applies `mForceMXPProcessorOn` from its preferences the
                // same way, which is why that row carries a "Please reconnect to
                // your game for the change to take effect" note. It also covers
                // profile load, where nothing else pushes the value onto the
                // parser, and the in-band auto-detect, which persists the key.
                this.setForceMxpProcessorOn(
                    useAppStore.getState().connectionProfile[this.connectionId]?.config?.specialForceMXPProcessorOn === true,
                );
                // Desktop raises only the sys* names: a "*" catch-all or a handler
                // registered for "connect" sees nothing else (mudlet-web#365).
                this.emit('sysConnectionEvent', []);
            }),
            session.events.on('client.disconnect', () => {
                this.emit('sysDisconnectionEvent', []);
                // A dropped socket sends no WONT/DONT, so the protocols the
                // connection enabled are forgotten here. Mudlet raises only
                // sysDisconnectionEvent for it — no sysProtocolDisabled per
                // protocol — so nothing more is announced.
                if (this.enabledProtocols.has('MXP')) this.mxpActive = false;
                this.telnetMxpEnabled = false;
                this.enabledProtocols.clear();
            }),
            // Built-in Client.GUI handler — Mudlet semantics. One entry point
            // for both wire formats: the client emits this after the gmcp.*
            // event chain (so scripts observe the payload before we act on
            // it); the legacy raw shape reaches the gmcp table as the
            // {version, url} object desktop rebuilds it into.
            session.events.on('clientGui', (payload) => {
                this.handleClientGui(payload);
            }),
            session.events.on('gmcp', ({ path, value, text }) => {
                // Mirrors Mudlet TLuaInterpreter::parseJSON: write into the
                // Lua `gmcp` global first (additively — only the leaf is
                // replaced, siblings survive), then raise gmcp.Char,
                // gmcp.Char.Items, gmcp.Char.Items.List for an incoming
                // "Char.Items.List", each with args (eventName, fullKey).
                // emit() supplies the event name itself, so only fullKey is
                // passed — a parent-node handler must see the leaf's key.
                if (!path) return;
                // A profile refusing server packages ignores Client.GUI whole:
                // cTelnet::setGMCPVariables returns before setGMCPTable, so no
                // gmcp.Client.GUI table and no event (mudlet-web#362).
                if (path.toLowerCase().startsWith('client.gui') && !this.serverGuiAccepted()) return;
                if (debugGmcpEnabled()) {
                    const body = JSON.stringify(value) ?? '';
                    if (SECRET_GMCP_PATHS.has(path.toLowerCase())) {
                        console.debug(`[mudlet.gmcp] ${path}`, `<redacted ${body.length}-char body>`);
                    } else {
                        console.debug(`[mudlet.gmcp] ${path}`,
                            body.length > 200 ? body.slice(0, 200) + '…' : body);
                    }
                }
                // Desktop raises the events only once json_to_value has
                // decoded the body; a decoder that raises leaves the table as
                // it was and the message unannounced.
                if (this.runtimes.lua?.setGmcpValue(path, value, text) !== false) this.emitGmcpEvents(path);
                // Built-in Client.Map handler — Mudlet Host::setMmpMapLocation.
                // Records the game's published map URL, which the map panel's
                // Download button needs, and downloads a new profile's first one.
                if (path.toLowerCase() === 'client.map') {
                    const url = parseClientMapPayload(value);
                    if (url) this.session.windows.setMmpMapLocation(url);
                    this.downloadOfferedMapOnce();
                }
                // Built-in Client.Media handler — Mudlet's GMCP media protocol
                // (TMedia MediaProtocolGMCP). `Client.Media.Play/Load/Stop/
                // Default` drive server-side audio; we advertise `Client.Media 2`
                // in Core.Supports.Set, so a server may send these instead of MSP.
                const lowerPath = path.toLowerCase();
                if (lowerPath === 'client.media' || lowerPath.startsWith('client.media.')) {
                    const action = lowerPath.slice('client.media'.length).replace(/^\./, '');
                    void this.handleClientMedia(action || 'default', value);
                }
            }),
            // A body JSON.parse rejected: no JS consumer can use it, but the
            // Lua `gmcp` table is json_to_value's to fill, and a script's own
            // decoder may take what the stock one refuses.
            session.events.on('gmcpUndecoded', ({ path, text }) => {
                if (!path) return;
                if (path.toLowerCase().startsWith('client.gui') && !this.serverGuiAccepted()) return;
                if (this.runtimes.lua?.setGmcpValue(path, undefined, text)) this.emitGmcpEvents(path);
            }),
            session.events.on('msdp', ({ path, value }) => {
                // Mirror Mudlet: write the decoded value into the Lua `msdp`
                // global, then raise a single `msdp.<VARNAME>` event with args
                // (eventName, fullKey). MSDP variable names are flat (no dotted
                // descent like GMCP), so nesting comes only from the value.
                if (!path) return;
                this.runtimes.lua?.setMsdpValue(path, value);
                const token = `msdp.${path}`;
                this.emit(token, [token]);
            }),
            // MXP finished negotiating (telnet option 91). Flip on in-band markup
            // parsing and mirror the GMCP/MSDP/MSSP pair so scripts can hook
            // sysProtocolEnabled('MXP').
            session.events.on('mxp.negotiated', (viaTelnet) => {
                if (viaTelnet) {
                    // cTelnet::switchMxpOn, for a WILL, a DO or a bare IAC SB MXP
                    // IAC SE alike: each time the game switches MXP on it starts in
                    // open mode, the spec's initial default, over whatever an
                    // earlier game or the auto-enable left (Force MXP keeps its
                    // secure default); a mode the game locks in after that holds
                    // when it repeats the switch-on.
                    if (!this.telnetMxpEnabled || this.mxpAutoEnabled) this.mxp.applyMode(5);
                    this.telnetMxpEnabled = true;
                    this.mxpAutoEnabled = false;
                }
                this.mxpActive = true;
                // MXP inferred from in-band line modes rather than negotiated:
                // Mudlet turns the processor on for good and says so.
                if (!viaTelnet) this.autoEnableMxpProcessor();
            }),
            // Mudlet `setChannel102Table` — the zMUD out-of-band channel writes
            // its numbered variable into the Lua `channel102` table and raises
            // `channel102Message` with the variable and its value as numbers.
            session.events.on('channel102', ({ variable, value }) => {
                this.runtimes.lua?.setChannel102Value(variable, value);
                this.emit('channel102Message', [variable, value]);
            }),
            // Mudlet `setAtcpTable` — an inbound ATCP message is stored as
            // atcp[name] and raised as an event of that name, its value the
            // one argument after it ("CharVitals", "H:100/120 ...").
            session.events.on('atcp', ({ name, value }) => {
                this.runtimes.lua?.setAtcpValue(name, value);
                this.emit(name, [value]);
            }),
            session.events.on('mssp', ({ name, value }) => {
                // Mirror Mudlet TLuaInterpreter::parseMSSP: write the value into
                // the Lua `mssp` global, then raise a single `mssp.<VARNAME>`
                // event with args (eventName, fullKey). MSSP variables are flat
                // scalar strings.
                if (!name) return;
                this.runtimes.lua?.setMsspValue(name, value);
                const token = `mssp.${name}`;
                this.emit(token, [token]);
            }),
            // MSP — translate parsed `!!SOUND` / `!!MUSIC` tags into
            // SoundManager calls. `Off` stops the matching kind; otherwise
            // the file is cached under `<profile>/media/` (downloading from
            // the `U=` base URL on first miss) before being played.
            session.events.on('msp', (command) => {
                void this.handleMspCommand(command);
            }),
            // Package install/uninstall events are dispatched by callers via
            // notifyPackageInstalled / notifyPackageUninstalled (not the
            // session event bus) so we can sequence the script-load before
            // sysInstallPackage fires. See those methods for rationale.
        );
    }
}

/**
 * Diagnostic gate — enable via `localStorage.setItem('mudlet.debugMxp', '1')` in
 * the browser console to log every raw MXP line (escapes visible) alongside the
 * colour the parser assigned to each rendered segment. Use this to tell whether
 * a colour (e.g. the green object-id digits in a clickable item list) comes from
 * the server's own ANSI/`<COLOR>` markup or from a client parsing artifact.
 */
function debugMxpEnabled(): boolean {
    try {
        return typeof localStorage !== 'undefined' && localStorage.getItem('mudlet.debugMxp') === '1';
    } catch {
        return false;
    }
}

/** Render a FormatColor compactly for the MXP debug log (`#rrggbb`, `idx:N`). */
function describeColor(c?: FormatColor): string {
    if (!c) return '-';
    if (c.space === 'rgb') {
        const hex = (n: number) => n.toString(16).padStart(2, '0');
        return `#${hex(c.r)}${hex(c.g)}${hex(c.b)}`;
    }
    if (c.space === 'hex') return c.color.startsWith('#') ? c.color : `#${c.color}`;
    return `idx:${c.index}`;
}

/** Log one parsed MXP line: the raw input with escapes visible, then each
 *  segment's text and its foreground/background/flags. The raw line reveals
 *  whether the server itself emitted the colour codes the segments carry. */
function logMxpLine(raw: string, segments: BufferSegment[]): void {
    const segs = segments.map((s) => {
        const st = s.state;
        const flags = st
            ? [st.bold && 'b', st.italic && 'i', st.underline && 'u', st.strikethrough && 's']
                  .filter(Boolean).join('')
            : '';
        return `  ${JSON.stringify(s.text)} fg=${describeColor(st?.foreground)}`
            + ` bg=${describeColor(st?.background)}${flags ? ` [${flags}]` : ''}`;
    });
    // eslint-disable-next-line no-console
    console.debug(`[mudlet.mxp] raw=${JSON.stringify(raw)}\n${segs.join('\n')}`);
}

/** The image formats Qt's QImageWriter writes with its stock plugins — what
 *  desktop's export accepts as a file suffix. */
const EXPORT_IMAGE_FORMATS = new Set([
    'bmp', 'cur', 'ico', 'jpeg', 'jpg', 'pbm', 'pgm', 'png', 'ppm', 'tif', 'tiff', 'wbmp', 'webp', 'xbm', 'xpm',
]);

/** `path` without the slashes it ends in. A loop rather than `/\/+$/`, which
 *  backtracks quadratically over a long run of slashes that is not at the end. */
function withoutTrailingSlashes(path: string): string {
    let end = path.length;
    while (end > 0 && path.charCodeAt(end - 1) === 0x2f) end--;
    return path.slice(0, end);
}

/**
 * T2DMap's exportTargetProblem: the image is saved after the call has answered,
 * too late to report a failure, so the likely causes are checked first. A name
 * template for every z level is never written itself, so only what its level
 * files share is checked against it. Null when nothing is wrong.
 */
function exportTargetProblem(vfs: ProfileVFS, filePath: string, nameTemplate: boolean): string | null {
    if (!filePath) return 'No file name given';
    const abs = filePath.startsWith('/') ? filePath : `${vfs.profilePath}/${filePath}`;
    const trimmed = withoutTrailingSlashes(abs) || '/';
    const slash = abs.lastIndexOf('/');
    const fileName = abs.slice(slash + 1);
    const directory = withoutTrailingSlashes(abs.slice(0, slash)) || '/';
    const target = vfs.stat(trimmed);
    if (target?.type === 'dir' && (!nameTemplate || fileName === '')) return `${trimmed} is a directory`;
    const dir = vfs.stat(directory);
    if (!dir) return `Directory ${directory} does not exist`;
    if (dir.type !== 'dir') return `${directory} is not a directory`;
    if (fileName === '') return 'No file name given';
    if (!nameTemplate) {
        if (target && !(target.mode & 0o200)) return `File ${abs} is not writable`;
        if (!target && !(dir.mode & 0o200)) return `Directory ${directory} is not writable`;
    }
    const dot = fileName.lastIndexOf('.');
    const format = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : 'png';
    if (!EXPORT_IMAGE_FORMATS.has(format)) return `Image format "${format}" is not supported`;
    return null;
}
