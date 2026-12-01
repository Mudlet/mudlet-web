import type { AliasNode, ButtonLocation, ButtonNode, ButtonOrientation, KeyNode, ScriptNode, TimerNode, TriggerNode, TriggerPattern, TriggerPatternType } from '../storage/schema';
import { asButtonRotation, clampButtonColumns, clampFillerOffset } from '../storage/schema';
import { isPrintableQtKey, qtKeyToDomCode, qtModifiersToList, QT_KEY_UNKNOWN } from '../mud/keybindings/qtKeys';
import { desanitizeControlChars } from './mudletControlChars';
import { remapLegacyColorPattern } from '../mud/triggers/legacyColorPatterns';
import { parseVariablePackage, type MudletVariable } from './mudletVariables';

// Mudlet triggerType integer → our TriggerPatternType
const MUDLET_PATTERN_TYPES: TriggerPatternType[] = [
    'substring',    // 0
    'regex',        // 1
    'startOfLine',  // 2
    'exactMatch',   // 3
    'luaFunction',  // 4
    'lineSpacer',   // 5
    'colorTrigger', // 6
    'prompt',       // 7
];

// Both accessors decode Mudlet's control-character placeholders. Desktop only
// decodes the <script> element (XMLimport.cpp, readScriptElement) and so reads
// a pattern or name containing one back mangled; decoding everywhere costs
// nothing — the placeholder lead never occurs in real content — and recovers
// those too.
function getText(el: Element, tag: string): string {
    return desanitizeControlChars(el.querySelector(`:scope > ${tag}`)?.textContent?.trim() ?? '');
}

// Like getText but preserves leading/trailing whitespace, as desktop's
// readElementText does for every field. Use it wherever whitespace is semantic:
// patterns, item names (name-based calls like enableTrigger("  TN  ") have to
// find the item) and commands (a deliberate trailing space is sent as-is).
function getRawText(el: Element, tag: string): string {
    return desanitizeControlChars(el.querySelector(`:scope > ${tag}`)?.textContent ?? '');
}

function isYes(el: Element, attr: string): boolean {
    return el.getAttribute(attr) === 'yes';
}

function directChildren(el: Element, leaf: string, group: string): Element[] {
    const containerEl = Array.from(el.children).find(c => c.tagName === 'children');
    const container = containerEl ?? el;
    return Array.from(container.children).filter(c => c.tagName === leaf || c.tagName === group);
}

function isGroup(el: Element): boolean {
    return isYes(el, 'isFolder') || el.tagName.endsWith('Group');
}

// Timer: "HH:MM:SS.mmm" or "MM:SS.mmm" → seconds
function parseTimerTime(s: string): number {
    const parts = s.split(':');
    if (parts.length === 3) {
        return parseInt(parts[0]) * 3600 + parseInt(parts[1]) * 60 + parseFloat(parts[2]);
    }
    if (parts.length === 2) {
        return parseInt(parts[0]) * 60 + parseFloat(parts[1]);
    }
    return parseFloat(s) || 0;
}

export interface MudletImportResult {
    scripts: ScriptNode[];
    aliases: AliasNode[];
    triggers: TriggerNode[];
    timers: TimerNode[];
    keys: KeyNode[];
    buttons: ButtonNode[];
    warnings: string[];
    /**
     * The globals a `<VariablePackage>` carries, if any. A package may be
     * nothing BUT these — a module of variables, fonts, images or a map loads
     * completely and still leaves every one of the six item units empty — so an
     * install that only looked at the units took such a package for one that had
     * installed nothing at all.
     */
    variables?: MudletVariable[];
    /**
     * Why the document could not be read, when it could not. Set only for a
     * caller that asked to be TOLD rather than thrown at — an install carries on
     * with whatever loaded and reports the failure, because the package is
     * listed either way and a silent one is a package the player cannot account
     * for.
     */
    parseError?: string;
    /**
     * Set alongside {@link parseError} when the fault left nothing at all read
     * out of the document — no item and no variable — because it broke before
     * the first one, was not XML at all, or came from a later Mudlet and was
     * refused whole (`'newer'`). A package made only of such documents is
     * refused rather than listed empty; one that read anything, or one read
     * through without a fault, empty or not, is the package.
     */
    nothingRead?: 'unreadable' | 'newer';
    /**
     * Why the document stopped being read, in the words desktop's streaming
     * reader (QXmlStreamReader::errorString) gives — what Host::installPackage
     * hands back for it, "<package>[/<file>]: <this>". Set alongside
     * {@link parseError} for a malformed document.
     */
    xmlError?: string;
    /**
     * The install's "load errors": one "<package>[/<file>]: <xmlError>" per
     * document of the package that could not be read whole, in the order they
     * were read. Filled in by the package installer, which knows the files.
     */
    loadErrors?: string[];
}

/**
 * The message QXmlStreamReader gives for a document the browser's parser
 * refused, for the faults a package file actually turns up with: text where
 * the document should begin, a closing tag that does not close the element
 * that is open, and a document that ends with elements (or a tag) still open.
 * Worked out from the text itself rather than from the browser's message,
 * which differs between engines; anything else keeps the browser's words.
 */
function qtXmlErrorString(xml: string, browserReason: string): string {
    const body = xml.replace(/^\uFEFF/, '');
    const stack: string[] = [];
    const tag = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[!?][^>]*>|<(\/?)([A-Za-z_][\w.:-]*)([^>]*)>/g;
    let sawElement = false;
    let last = 0;
    for (let m = tag.exec(body); m; m = tag.exec(body)) {
        // Character data before the root element is what QXmlStreamReader
        // refuses as "Start tag expected."
        if (!sawElement && body.slice(last, m.index).trim() !== '') return 'Start tag expected.';
        last = m.index + m[0].length;
        const name = m[2];
        if (!name) continue;                       // comment, CDATA, declaration
        sawElement = true;
        if (m[1]) {
            if (stack[stack.length - 1] !== name) return 'Opening and ending tag mismatch.';
            stack.pop();
            continue;
        }
        if (!m[3]?.trimEnd().endsWith('/')) stack.push(name);
    }
    if (!sawElement) return body.slice(last).trim() !== '' && !body.slice(last).trimStart().startsWith('<')
        ? 'Start tag expected.' : 'Premature end of document.';
    if (stack.length > 0 || body.slice(last).includes('<')) return 'Premature end of document.';
    return browserReason;
}

/** Whether `result` holds anything read out of its document. */
function readAnything(result: MudletImportResult): boolean {
    return result.scripts.length + result.aliases.length + result.triggers.length
        + result.timers.length + result.keys.length + result.buttons.length > 0
        || (result.variables?.length ?? 0) > 0;
}

// Mudlet TAction.mLocation: 0=top, 1=bottom, 2=left, 3=right, 4=floating
const MUDLET_BUTTON_LOCATIONS: ButtonLocation[] = ['top', 'bottom', 'left', 'right', 'floating'];
// Mudlet TAction.mOrientation: 0=horizontal, 1=vertical
const MUDLET_BUTTON_ORIENTATIONS: ButtonOrientation[] = ['horizontal', 'vertical'];

export interface ParseOptions {
    /**
     * When set, every parsed node is tagged with this packageName, and a
     * top-level group of the same name is prepended to each non-empty
     * category as a parent for the imported tree. This mirrors Mudlet's
     * .mpackage import behaviour: items are organisationally grouped and
     * cleanly removable by tag.
     */
    packageName?: string;
    /**
     * Report a malformed document instead of throwing on it. An install wants
     * this: Mudlet's reader keeps whatever it read before the break and leaves
     * the package listed, so throwing here would refuse an install Mudlet
     * completes.
     */
    reportParseError?: boolean;
}

function parseScripts(els: Element[], parentId: string | null, out: ScriptNode[]): void {
    for (const el of els) {
        const id = crypto.randomUUID();
        const group = isGroup(el);
        const handlerListEl = Array.from(el.children).find(c => c.tagName === 'eventHandlerList');
        const eventHandlers = Array.from(handlerListEl?.children ?? [])
            .filter(c => c.tagName === 'string')
            // Verbatim, as XMLimport::readScript reads each <string>: " evt " is
            // registered for raiseEvent(" evt ") and not for "evt". Only an
            // empty name is dropped, which registers nothing on desktop either.
            .map(s => s.textContent ?? '').filter(Boolean);
        out.push({ id, parentId, isGroup: group, name: getRawText(el, 'name'), enabled: isYes(el, 'isActive'), code: getText(el, 'script'), language: 'lua', eventHandlers, packageName: getText(el, 'packageName') || undefined });
        // Scripts (like triggers) can nest under a NON-folder parent: Mudlet's
        // TScript model lets a script carry both its own body and child scripts,
        // and its export nests the children directly inside the parent <Script>
        // (e.g. a "themes" script holding "dark"/"light"). Recurse
        // unconditionally — directChildren is empty for true leaves, so this is a
        // no-op there — otherwise those children are silently dropped and never
        // loaded (which broke packages like Muxlet whose theme registration lives
        // in such nested scripts).
        parseScripts(directChildren(el, 'Script', 'ScriptGroup'), id, out);
    }
}

function parseAliases(els: Element[], parentId: string | null, out: AliasNode[]): void {
    for (const el of els) {
        const id = crypto.randomUUID();
        const group = isGroup(el);
        out.push({ id, parentId, isGroup: group, name: getRawText(el, 'name'), enabled: isYes(el, 'isActive'), pattern: getRawText(el, 'regex'), command: getRawText(el, 'command'), code: getText(el, 'script'), language: 'lua', packageName: getText(el, 'packageName') || undefined });
        // Recurse unconditionally: desktop's readers descend into nested children
        // whatever `isFolder` says (XMLimport.cpp:1587 for Alias), and a non-folder
        // parent with children is a shape real packages ship. directChildren is
        // empty for true leaves, so this is a no-op there.
        parseAliases(directChildren(el, 'Alias', 'AliasGroup'), id, out);
    }
}

/**
 * The colorizer colours (XMLimport.cpp:1404 mFgColor, :1407 mBgColor). Mudlet
 * writes "transparent" for a channel left on "keep" — and older saves an empty
 * element — so only a real colour becomes one.
 *
 * Read regardless of isColorizerTrigger, which is carried separately: TTrigger
 * holds the colours independently of the switch (defaulting them to red/yellow
 * and exporting them either way), so gating on it here would erase a disabled
 * trigger's colours from the user's profile on the next link-mode flush.
 */
function parseHighlight(el: Element): TriggerNode['highlight'] {
    const colour = (tag: string): string | undefined => {
        const v = getText(el, tag);
        return v && v !== 'transparent' ? v : undefined;
    };
    const fg = colour('mFgColor');
    const bg = colour('mBgColor');
    return fg || bg ? { fg, bg } : undefined;
}

function parseTriggers(els: Element[], parentId: string | null, out: TriggerNode[], warnings: string[]): void {
    for (const el of els) {
        const id = crypto.randomUUID();
        const group = isGroup(el);

        const codeListEl = Array.from(el.children).find(c => c.tagName === 'regexCodeList');
        const propListEl = Array.from(el.children).find(c => c.tagName === 'regexCodePropertyList');
        const patternEls = Array.from(codeListEl?.children ?? []).filter(c => c.tagName === 'string');
        const typeEls    = Array.from(propListEl?.children ?? []).filter(c => c.tagName === 'integer');

        const triggerName = getRawText(el, 'name');
        const patterns: TriggerPattern[] = patternEls.map((p, i) => {
            // A pattern type this build cannot read is REPORTED and then treated
            // as a substring, rather than dropped: patterns and their types are
            // matched by position, so removing one would shift every later
            // pattern's type by one. Saying so is the point — a silent fallback
            // leaves a trigger that looks installed and matches something other
            // than what the package author wrote.
            const raw = typeEls[i]?.textContent?.trim() ?? '0';
            const parsed = parseInt(raw);
            let typeIdx = 0;
            if (Number.isNaN(parsed)) {
                warnings.push(`Unable to convert: "${raw}" to a number when reading the`
                    + ` 'regexCodePropertyList' element of the 'Trigger' or 'TriggerGroup'`
                    + ` element "${triggerName}"!`);
            } else if (MUDLET_PATTERN_TYPES[parsed] === undefined) {
                warnings.push(`"${raw}" as a number when reading the 'regexCodePropertyList'`
                    + ` element of the 'Trigger' or 'TriggerGroup' element "${triggerName}" cannot`
                    + ` be understood by this version of Mudlet, is it from a later version?`
                    + ` Converting it to a SUBSTRING type so the data can be shown but it will`
                    + ` probably not work as expected.`);
            } else {
                typeIdx = parsed;
            }
            const type = MUDLET_PATTERN_TYPES[typeIdx] ?? 'substring';
            // Pattern text is preserved verbatim — leading/trailing whitespace
            // is significant for substring/exactMatch/regex matching.
            const text = desanitizeControlChars(p.textContent ?? '');
            // ...except a colour pattern from before Mudlet 3.17, which carries
            // an old palette index in a form nothing downstream understands.
            // Desktop rewrites it here too, unconditionally on every read
            // (XMLimport.cpp:1425). See legacyColorPatterns.
            return { text: type === 'colorTrigger' ? remapLegacyColorPattern(text) : text, type };
        });
        if (patterns.length === 0 && !group) patterns.push({ text: '', type: 'substring' });

        out.push({
            id, parentId, isGroup: group,
            name: getRawText(el, 'name'),
            enabled: isYes(el, 'isActive'),
            patterns,
            code: getText(el, 'script'),
            language: 'lua',
            command: getRawText(el, 'mCommand'),
            fireLength: parseInt(getText(el, 'mStayOpen')) || 0,
            multipleMatches: isYes(el, 'isPerlSlashGOption'),
            multiline: isYes(el, 'isMultiline'),
            delta: parseInt(getText(el, 'conditonLineDelta')) || 0,
            isFilter: isYes(el, 'isFilterTrigger'),
            // The node-level trigger kind (XMLimport.cpp:1380). Not the same
            // thing as the per-pattern kinds above, and desktop restores it on
            // load and on paste (EditorItemXMLHelpers.cpp:316), so dropping it
            // and writing 0 back rewrites the user's own profile.
            triggerType: parseInt(getText(el, 'triggerType')) || undefined,
            // Sound trigger (XMLimport.cpp:1358 for the switch, :1406 for the
            // file). TTrigger::execute plays the file on every fire.
            soundTrigger: isYes(el, 'isSoundTrigger') || undefined,
            soundFile: getText(el, 'mSoundFile') || undefined,
            // Legacy per-node colour trigger (XMLimport.cpp:1359 for the switch,
            // :1393/:1395 for the colours). Inert here — see TriggerNode — but
            // desktop keeps it across a save/load and so must we.
            //
            // Its isColorTriggerFg / isColorTriggerBg companions are deliberately
            // absent: desktop writes them from mColorTriggerFgAnsi/BgAnsi
            // (XMLexport.cpp:1009-1010) and never reads them back, so they carry
            // nothing a reload could restore.
            colorTrigger: isYes(el, 'isColorTrigger') || undefined,
            colorTriggerFgColor: getText(el, 'colorTriggerFgColor') || undefined,
            colorTriggerBgColor: getText(el, 'colorTriggerBgColor') || undefined,
            colorize: isYes(el, 'isColorizerTrigger'),
            highlight: parseHighlight(el),
            packageName: getText(el, 'packageName') || undefined,
            // Desktop loads an isTempTrigger="yes" trigger like any other
            // (XMLimport::readTrigger keeps the flag), so it exists and fires
            // this session; XMLexport then leaves it out of every save.
            ...(isYes(el, 'isTempTrigger') ? { temporary: true } : {}),
        });
        // Triggers (unlike scripts/aliases/timers/keys) can nest under a non-folder
        // parent: Mudlet's chain-trigger model lets any trigger with children act as
        // a chain head, gating its descendants for `mStayOpen` lines after it fires.
        parseTriggers(directChildren(el, 'Trigger', 'TriggerGroup'), id, out, warnings);
    }
}

function parseTimers(els: Element[], parentId: string | null, out: TimerNode[], underTimer = false): void {
    for (const el of els) {
        const id = crypto.randomUUID();
        const group = isGroup(el);
        const seconds = parseTimerTime(getText(el, 'time'));
        // A timer with no time would fire on every pass of the event loop, so
        // Mudlet will not start one that arrives switched on — unless it is an
        // offset timer (nested under another timer), whose zero means "as soon
        // as the parent fires". TTimer refuses the same way on enableTimer().
        const enabled = isYes(el, 'isActive') && (group || seconds > 0 || underTimer);
        // An isTempTimer="yes" timer loads too, and runs as a tempTimer does:
        // once, then gone (see TimerNode.temporary).
        const temporary = isYes(el, 'isTempTimer');
        out.push({ id, parentId, isGroup: group, name: getRawText(el, 'name'), enabled, seconds, code: getText(el, 'script'), language: 'lua', command: getRawText(el, 'command'), repeat: !temporary, packageName: getText(el, 'packageName') || undefined, ...(temporary ? { temporary } : {}) });
        // Unconditional, as in desktop's readTimerGroup (XMLimport.cpp:1517).
        parseTimers(directChildren(el, 'Timer', 'TimerGroup'), id, out, !group);
    }
}

function parseButtons(els: Element[], parentId: string | null, out: ButtonNode[]): void {
    for (const el of els) {
        const id = crypto.randomUUID();
        const group = isGroup(el);

        const locIdx = parseInt(getText(el, 'location'));
        const oriIdx = parseInt(getText(el, 'orientation'));

        // Mudlet stores stylesheet under <css> on Action/ActionGroup nodes.
        const cssEl = Array.from(el.children).find(c => c.tagName === 'css' || c.tagName === 'stylesheetText');
        const styleSheet = cssEl?.textContent?.trim() || undefined;

        const node: ButtonNode = {
            id, parentId, isGroup: group,
            name: getRawText(el, 'name'),
            enabled: isYes(el, 'isActive'),
            orientation: MUDLET_BUTTON_ORIENTATIONS[oriIdx] ?? 'horizontal',
            location: MUDLET_BUTTON_LOCATIONS[locIdx] ?? 'top',
            columns: clampButtonColumns(parseInt(getText(el, 'buttonColumn')) || 0),
            fillerOffset: clampFillerOffset(parseInt(getText(el, 'buttonFillerOffset')) || 0,
                clampButtonColumns(parseInt(getText(el, 'buttonColumn')) || 0)) || undefined,
            rotation: asButtonRotation(parseInt(getText(el, 'buttonRotation'))),
            posX: parseInt(getText(el, 'posX')) || undefined,
            posY: parseInt(getText(el, 'posY')) || undefined,
            sizeX: parseInt(getText(el, 'sizeX')) || undefined,
            sizeY: parseInt(getText(el, 'sizeY')) || undefined,
            isPushDown: isYes(el, 'isPushButton'),
            // mButtonState: Mudlet stores 1=up, 2=down.
            buttonState: parseInt(getText(el, 'mButtonState')) === 2,
            icon: getText(el, 'icon') || undefined,
            tooltip: getText(el, 'tooltipText') || undefined,
            code: getText(el, 'script'),
            language: 'lua',
            // A plain button's one command lives in commandButtonDown: that is
            // the only field desktop's editor offers for it and the only one
            // TAction::execute sends. Mudlet Web keeps a plain button's command
            // in `command`, so it moves there and commandButtonUp is dropped.
            ...(isYes(el, 'isPushButton')
                ? {
                    command:     getRawText(el, 'commandButtonUp')   || undefined,
                    commandDown: getRawText(el, 'commandButtonDown') || undefined,
                }
                : { command: getRawText(el, 'commandButtonDown') || undefined }),
            styleSheet,
            packageName: getText(el, 'packageName') || undefined,
        };
        out.push(node);
        // Unconditional, as in desktop's readActionGroup (XMLimport.cpp:1685).
        parseButtons(directChildren(el, 'Action', 'ActionGroup'), id, out);
    }
}

function parseKeys(els: Element[], parentId: string | null, out: KeyNode[], warnings: string[]): void {
    for (const el of els) {
        const id = crypto.randomUUID();
        const group = isGroup(el);
        const qtKey = parseInt(getText(el, 'keyCode')) || 0;
        const qtMod = parseInt(getText(el, 'keyModifier')) || 0;
        // "No key bound" has three spellings across Mudlet's history: Qt::Key(0),
        // Qt::Key_unknown (current), and -1 (the sentinel dlgTriggerEditor used
        // back when mKeyCode was a plain int). TKey::validateKeyBinding treats
        // them all as unset, so none of them is a broken import worth warning about.
        const unbound = qtKey === 0 || qtKey === -1 || qtKey === QT_KEY_UNKNOWN;
        // qtKeyToDomCode returns String(qtKey) as fallback for unmapped codes;
        // valid DOM codes always start with a letter, so the regex separates them.
        const mapped = unbound ? '' : qtKeyToDomCode(qtKey, qtMod);
        const key = /^[A-Za-z]/.test(mapped) ? mapped : '';
        // A Latin-1 character (Key_Eacute from an AZERTY profile) has no US
        // key position for a DOM code, but is still bound: it matches by the
        // character typed (see KeyEngine's matchesEvent).
        const byChar = !unbound && isPrintableQtKey(qtKey);
        if (!group && !key && !unbound && !byChar) {
            warnings.push(`Key "${getRawText(el, 'name')}": unknown Qt key code ${qtKey} — keybinding imported with no key set`);
        }
        // A code outside Qt's range — a group's -1, or a number no key has — is
        // kept as Key_unknown, as desktop's TKey keeps it, so getKeyCode reads it.
        const outOfRange = qtKey < 0 || qtKey > QT_KEY_UNKNOWN;
        out.push({ id, parentId, isGroup: group, name: getRawText(el, 'name'), enabled: isYes(el, 'isActive'), key, modifiers: qtModifiersToList(qtMod), ...(key || byChar ? { qtKey } : outOfRange ? { qtKey: QT_KEY_UNKNOWN } : {}), code: getText(el, 'script'), language: 'lua', command: getRawText(el, 'command'), packageName: getText(el, 'packageName') || undefined });
        // Unconditional, as in desktop's readKeyGroup (XMLimport.cpp:1816).
        parseKeys(directChildren(el, 'Key', 'KeyGroup'), id, out, warnings);
    }
}

/**
 * Everything before the line a parser error names, so what follows the break is
 * dropped rather than half-read. Returns the whole document when the message
 * carries no line, in which case the repair below simply has nothing to trim.
 */
function truncateAtError(xml: string, errorText: string): string {
    const line = /error on line (\d+)/i.exec(errorText);
    if (!line) return xml;
    const lines = xml.split('\n');
    const cut = Math.max(0, Number(line[1]) - 1);
    return lines.slice(0, cut).join('\n');
}

/**
 * Close the elements a truncated document left open, innermost first, so it
 * parses as the document it was on its way to being.
 *
 * A last line cut mid-tag cannot be closed into anything valid, so it is dropped
 * before the scan. Comments, CDATA, declarations and self-closing tags open
 * nothing and are stepped over.
 */
function closeOpenTags(xml: string): string | null {
    const lastOpen = xml.lastIndexOf('<');
    const body = lastOpen > xml.lastIndexOf('>') ? xml.slice(0, lastOpen) : xml;
    const stack: string[] = [];
    const tag = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[!?][^>]*>|<\/?([A-Za-z_][\w.:-]*)([^>]*)>/g;
    for (let m = tag.exec(body); m; m = tag.exec(body)) {
        const name = m[1];
        if (!name) continue;                       // comment, CDATA, declaration
        if (m[0].startsWith('</')) {
            const at = stack.lastIndexOf(name);
            if (at >= 0) stack.length = at;        // also closes anything left open inside
            continue;
        }
        if (!m[2]?.trimEnd().endsWith('/')) stack.push(name);
    }
    if (stack.length === 0) return null;           // nothing was open: no repair to make
    return body + stack.reverse().map(n => `</${n}>`).join('');
}

export function parseMudletXml(xml: string, opts: ParseOptions = {}): MudletImportResult {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const err = doc.getElementsByTagName('parsererror')[0];
    if (err) {
        const reason = `XML parse error: ${err.textContent?.split('\n')[0]}`;
        if (!opts.reportParseError) throw new Error(reason);
        const xmlError = qtXmlErrorString(xml, reason);
        // Mudlet reads a package XML with a STREAMING reader, so a document that
        // stops part-way keeps everything it had already read — the items above
        // the break are installed and the package runs. DOMParser is all or
        // nothing, so the document is repaired instead: cut at the line the
        // error names and close whatever was still open. What comes back is the
        // same items a streaming reader would have had, and the failure is still
        // reported either way.
        const repaired = closeOpenTags(truncateAtError(xml, err.textContent ?? ''));
        if (repaired) {
            const retry = new DOMParser().parseFromString(repaired, 'text/xml');
            if (!retry.getElementsByTagName('parsererror')[0]) {
                const result = parseMudletXml(repaired, { ...opts, reportParseError: false });
                return {
                    ...result, warnings: [...result.warnings, reason], parseError: reason, xmlError,
                    ...(readAnything(result) ? {} : { nothingRead: 'unreadable' as const }),
                };
            }
        }
        return {
            scripts: [], aliases: [], triggers: [], timers: [], keys: [], buttons: [],
            warnings: [reason], parseError: reason, xmlError, nothingRead: 'unreadable',
        };
    }

    function pkgChildren(pkgTag: string, leaf: string, group: string): Element[] {
        return Array.from(doc.getElementsByTagName(pkgTag))
            .flatMap(pkg => Array.from(pkg.children).filter(c => c.tagName === leaf || c.tagName === group));
    }

    const result: MudletImportResult = { scripts: [], aliases: [], triggers: [], timers: [], keys: [], buttons: [], warnings: [] };

    // A file from a LATER Mudlet is refused whole, before anything in it is
    // read. The major version is the gate — 1.001 is current, 2.000 and up are
    // not this format — and refusing early is the point: a document written to
    // a schema this build does not know cannot be partially trusted, so nothing
    // in it is installed. The package itself stays registered, exactly as a
    // malformed one does.
    // A version this build cannot even hold is refused the same way: Mudlet
    // keeps the major version in a byte (256 would wrap round to a readable
    // 0) after converting the whole part to an int, so a negative, an inf, a
    // nan or anything past either range cannot name a format it knows.
    // Spelled the way Qt's toDouble() reads them — JS's Number() reads
    // neither "inf" nor "nan" — while other text that is not a number at all
    // stays readable, as before.
    const declared = doc.documentElement?.getAttribute('version');
    const declaredText = declared?.trim() ?? '';
    const declaredValue = /^[+-]?nan$/i.test(declaredText) ? NaN
        : /^[+-]?inf(inity)?$/i.test(declaredText) ? (declaredText.startsWith('-') ? -Infinity : Infinity)
        : Number(declaredText);
    const outOfRange = /^[+-]?nan$/i.test(declaredText)
        || Math.abs(declaredValue) === Infinity
        || declaredValue < 0 || declaredValue >= 256;
    const declaredMajor = declared ? Math.floor(declaredValue) : 1;
    if (outOfRange || (Number.isFinite(declaredMajor) && declaredMajor > 1)) {
        const reason = `[ ALERT ] - Sorry, the file being read reports it has a version (${declared})`
            + ' it must have come from a later Mudlet version, and this one cannot read it,'
            + ' you need a newer Mudlet!';
        return { ...result, warnings: [reason], parseError: reason, nothingRead: 'newer' };
    }

    parseScripts( pkgChildren('ScriptPackage',  'Script',  'ScriptGroup'),  null, result.scripts);
    parseAliases( pkgChildren('AliasPackage',   'Alias',   'AliasGroup'),   null, result.aliases);
    parseTriggers(pkgChildren('TriggerPackage', 'Trigger', 'TriggerGroup'), null, result.triggers, result.warnings);
    parseTimers(  pkgChildren('TimerPackage',   'Timer',   'TimerGroup'),   null, result.timers);
    parseKeys(    pkgChildren('KeyPackage',     'Key',     'KeyGroup'),     null, result.keys, result.warnings);
    parseButtons( pkgChildren('ActionPackage',  'Action',  'ActionGroup'),  null, result.buttons);


    // The globals a package carries. Kept off the six unit lists deliberately:
    // they are not items, cannot be tagged, and an uninstall does not take them
    // away — but a package may be nothing but these, and one that ignored them
    // read such a package as having installed nothing at all.
    const variablePkg = doc.getElementsByTagName('VariablePackage')[0];
    if (variablePkg) {
        const vars = parseVariablePackage(variablePkg).variables;
        if (vars.length > 0) result.variables = vars;
    }

    if (opts.packageName) {
        applyPackageTagging(result, opts.packageName);
    }
    return result;
}

/**
 * Wraps each non-empty category in a top-level group named after the package
 * and tags every node (wrapper included) with `packageName`. This is what makes
 * the imported items recognisable as a unit at uninstall time.
 */
function applyPackageTagging(result: MudletImportResult, packageName: string): void {
    type AnyNode = ScriptNode | AliasNode | TriggerNode | TimerNode | KeyNode | ButtonNode;
    const wrap = <T extends AnyNode>(arr: T[], makeGroup: (id: string) => T): T[] => {
        if (arr.length === 0) return arr;
        const groupId = crypto.randomUUID();
        for (const n of arr) {
            n.packageName = packageName;
            if (n.parentId === null) n.parentId = groupId;
        }
        const wrapper = makeGroup(groupId);
        wrapper.packageName = packageName;
        return [wrapper, ...arr];
    };

    result.scripts = wrap(result.scripts, id => ({
        id, parentId: null, isGroup: true, name: packageName, enabled: true,
        code: '', language: 'lua', eventHandlers: [],
    }));
    result.aliases = wrap(result.aliases, id => ({
        id, parentId: null, isGroup: true, name: packageName, enabled: true,
        pattern: '', command: '', code: '', language: 'lua',
    }));
    result.triggers = wrap(result.triggers, id => ({
        id, parentId: null, isGroup: true, name: packageName, enabled: true,
        patterns: [], code: '', language: 'lua',
        fireLength: 0, multipleMatches: false, multiline: false, delta: 0, isFilter: false,
    }));
    result.timers = wrap(result.timers, id => ({
        id, parentId: null, isGroup: true, name: packageName, enabled: true,
        seconds: 0, code: '', language: 'lua', repeat: false,
    }));
    result.keys = wrap(result.keys, id => ({
        id, parentId: null, isGroup: true, name: packageName, enabled: true,
        key: '', modifiers: [], code: '', language: 'lua',
    }));
    result.buttons = wrap(result.buttons, id => ({
        id, parentId: null, isGroup: true, name: packageName, enabled: true,
        orientation: 'horizontal', location: 'top', columns: 0,
        isPushDown: false, buttonState: false,
        code: '', language: 'lua',
    }));
}
