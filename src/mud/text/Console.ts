import { FormatState } from './FormatState';
import { AnsiAwareBuffer } from './FormatState';
import type { FormatStateSnapshot } from './FormatState';
import { concealDelayedReveals, maskSpoilers } from './hyperlinkVisibility';
import { clusterWidth, graphemeEnds, isPlainAscii } from './wcwidth';
import { lineBreakOpportunities } from './lineBreak';

/** Longest run of characters one echo or insert may add to a line. Mudlet's
 *  `TBuffer::MAX_CHARACTERS_PER_ECHO`. */
export const MAX_CHARACTERS_PER_ECHO = 1_000_000;

/**
 * Scrollback line limit of a console nothing has sized — `TBuffer::mLinesLimit`
 * (src/TBuffer.h:386), 10,000 lines with a batch of a tenth of that. Miniconsoles,
 * user windows and buffers keep it until a script calls setConsoleBufferSize.
 *
 * The floor is `TBuffer::setBufferSize`'s (src/TBuffer.cpp:405) — a smaller
 * buffer is not usable. The ceiling stands in for
 * `TBuffer::getMaxBufferSize()`, which desktop derives from physical memory; a
 * browser tab cannot ask about that, so "use the maximum" gets a fixed generous
 * cap instead.
 */
export const DEFAULT_CONSOLE_BUFFER_SIZE = 10_000;
/**
 * The main console's scrollback on a fresh profile — Mudlet's per-profile
 * `consoleBufferSize` (`Host::mConsoleBufferSize`, Host.h, saved to the profile
 * XML by XMLexport.cpp), which desktop applies to main over TBuffer's own
 * default. 100,000 lines with a batch of 20,000 (mudlet-web#341): a tenth of it
 * dropped scrollback, fired sysBufferShrinkEvent and shifted line numbers ten
 * times as early as desktop.
 */
export const MAIN_CONSOLE_BUFFER_SIZE = 100_000;
export const MIN_CONSOLE_BUFFER_SIZE = 100;
export const MAX_CONSOLE_BUFFER_SIZE = 1_000_000;

/** What a line index outside the buffer reads as, byte for byte Mudlet's
 *  `badLineError` (TBuffer.cpp) — the QString its `line()` hands back for any
 *  index below zero or past the end, instead of failing. Scripts compare
 *  against this literal, so it is API surface, not a diagnostic. */
export const BAD_LINE_ERROR = 'ERROR: invalid line number';

/** Mudlet's batch-deletion size for a given buffer size — 5% of it, never below
 *  100 lines (mudlet.cpp:2270, and the identical sum in
 *  dlgProfilePreferences.cpp:3288 when the preference is applied). */
export function consoleBatchDeleteSize(lines: number): number {
    return Math.max(100, Math.floor(lines / 5));
}

/**
 * Self-contained text output entity — equivalent of Mudlet's TConsole.
 * Owns format state, line history, and cursor position.
 * The renderer is a pure consumer: it receives lines via takeLines() and
 * calls buf.notifyRender() so that rerender()/removeFromDom() can reach the DOM.
 */
export class Console {
    readonly format = new FormatState();

    private history: AnsiAwareBuffer[] = [];
    private pending:  AnsiAwareBuffer[] = [];
    private partial = new AnsiAwareBuffer();
    /**
     * Whether the buffer has a current line at all.
     *
     * Mudlet's TBuffer always keeps one — the line being built — as the last
     * entry of lineBuffer, so a console that has printed nothing still holds a
     * line and getLineCount() answers 0 rather than -1. Mudlet Web keeps that line in
     * `partial`, beside `history` instead of in it, which is why getLineNumber()
     * and moveTo() already treat it as living at index `history.length`; this
     * flag is what lets the READ side agree with them.
     *
     * False in exactly one situation, and it is the one EmptyBufferOps_spec is
     * about: deleteLine() removing the open line itself, which is what
     * clearWindow() followed by deleteLine() does. That is the only way to a
     * buffer of zero lines, and telling it apart from a one-line buffer is
     * precisely what getLines() answering an empty table exists for.
     */
    private hasOpenLine = true;
    private cursorIdx = -1; // -1 = always resolve to last line
    /**
     * Whether writing to the buffer carries the user cursor along with it.
     *
     * True only for the main console, whose cursor the trigger engine parks on
     * each line as it arrives. Every other TConsole in Mudlet — miniconsoles,
     * user windows, buffers — starts with `mUserCursor` at (0, 0) and keeps it
     * there however much is echoed, until a script moves it (moveCursor,
     * moveCursorEnd, …). So `getLineNumber`/`getCurrentLine`/`selectString`/
     * `copy` on such a window act on line 0 by default (Mudlet/mudlet-web#236).
     * With this off the cursor starts on line 0 and the paths that would
     * otherwise send it back to "following the end" put it there instead.
     */
    private readonly followsOutput: boolean;

    constructor(options: { followsOutput?: boolean } = {}) {
        this.followsOutput = options.followsOutput ?? true;
        if (!this.followsOutput) this.cursorIdx = 0;
    }

    /** Where a reset (clear, a paste) leaves the cursor: following the end on
     *  the main console, the first line everywhere else — see followsOutput. */
    private resetCursor(): void {
        this.cursorIdx = this.followsOutput ? -1 : 0;
        this.cursorCol = 0;
    }
    // Persistent column position on the rendered-history cursor line. Tracked
    // independently of the active trigger lineBuffer (ScriptingAPI owns that).
    // moveUp/moveDown reset to 0 unless keepHorizontal is set; moveCursor/
    // moveTo set it explicitly. Like Mudlet's mUserCursor it may sit past the
    // end of the line; insertText pads out to it.
    private cursorCol = 0;
    private _maxLines = DEFAULT_CONSOLE_BUFFER_SIZE;
    // Mudlet's setConsoleBufferSize takes a "size of batch deletion" — how many
    // lines it drops at once when the cap is exceeded. Mudlet Web evicts lazily down
    // to _maxLines (the observable cap is identical), but we round-trip the
    // value so getConsoleBufferSize reports back what a script set.
    // Mudlet's own default is a tenth of the line limit, which is also the
    // value setConsoleBufferSize clamps an over-large batch down to — so a
    // script that reads the default back and writes it again gets the same
    // number, rather than watching it change under it.
    private _batchDeleteSize = DEFAULT_CONSOLE_BUFFER_SIZE / 10;
    /** Mudlet `sysBufferShrinkEvent(name, linesRemoved)` hook. Fired by
     *  `evict()` whenever the scrollback cap drops one or more lines from the
     *  head of `history`. Set by the owning session (ScriptingAPI for "main",
     *  WindowManager for named user windows). */
    onBufferShrink: ((linesRemoved: number) => void) | undefined;
    // Mudlet's TConsole treats `\n` as cursor advance — `moveCursorEnd` followed
    // by `echo("\n")` advances past the last line without producing a blank row.
    // Mudlet completes the (empty) partial on `\n` and emits a blank message.
    // Set after moveCursorEnd to consume one leading `\n` as cursor-advance.
    private consumeLeadingNewline = false;

    // ── Format state ──────────────────────────────────────────────────────────

    setFgColor(r: number, g: number, b: number): void {
        this.format.foreground = { space: 'rgb', r, g, b };
    }

    setBgColor(r: number, g: number, b: number, a?: number): void {
        this.format.background = a !== undefined && a < 255
            ? { space: 'rgb', r, g, b, a }
            : { space: 'rgb', r, g, b };
    }

    setBold(v: boolean):          void { this.format.bold          = v || undefined; }
    setItalic(v: boolean):        void { this.format.italic        = v || undefined; }
    setUnderline(v: boolean):     void { this.format.underline     = v || undefined; }
    setStrikethrough(v: boolean): void { this.format.strikethrough = v || undefined; }
    setOverline(v: boolean):      void { this.format.overline      = v || undefined; }
    setReverse(v: boolean):       void { this.format.inverse       = v || undefined; }

    resetFormat(): void { this.format.reset(); }

    get maxLines(): number { return this._maxLines; }
    setMaxLines(n: number): void { this._maxLines = n; this.evict(); }

    get batchDeleteSize(): number { return this._batchDeleteSize; }
    setBatchDeleteSize(n: number): void { this._batchDeleteSize = n; }

    // ── Output ────────────────────────────────────────────────────────────────

    /** Append `text`, interpreting any ANSI escape sequences in it against the
     *  current pen — the path for text that came from a server (feedTriggers'
     *  carried partial) or that Mudlet Web built as ANSI itself (the colour-echo
     *  fast path). A script's own `echo` goes through {@link echoText}. */
    echo(text: string): void {
        this.write(text, false);
    }

    /**
     * Append `text` verbatim in the current pen. Mudlet's echo family
     * (`TConsoleModel::print` → `TBuffer::append`) stores every character it is
     * given, an ESC byte included — only the network path decodes escape
     * sequences — so `echo("A\27[31mB")` keeps the sequence as text and the pen
     * colour unchanged.
     */
    echoText(text: string, state?: FormatStateSnapshot): void {
        this.write(text, true, state);
    }

    /** `state` (literal writes only) replaces the pen for this one write and
     *  leaves the pen itself untouched — how a link gets Mudlet's standard
     *  link format without disturbing the format current on the console. */
    private write(text: string, literal: boolean, state?: FormatStateSnapshot): void {
        if (this.consumeLeadingNewline) {
            this.consumeLeadingNewline = false;
            if (text.startsWith('\n') && this.partial.text.length === 0) {
                text = text.slice(1);
                if (text.length === 0) return;
            }
        }
        this.reopenLastLine();
        // A line the wrap left waiting, empty, carries on from a break that
        // already ate the spaces there, so the ones the echo starts with are
        // dropped the same way (TBuffer::dropSpaceAtWrap) — up to its first
        // other character, or the line feed that starts a line of its own.
        if (this.partial.continuation && this.partial.length === 0 && text.startsWith(' ')) {
            text = text.replace(/^ +/, '');
            if (text.length === 0) return;
        }
        // The first character on a line stamps it, as TBuffer::append does — an
        // empty open line may have been waiting since long before.
        if (this.partial.length === 0) {
            this.partial.timestamp = Date.now();
            this.untimedOpenLine = null;
        }
        this.partial.appendBuffer(literal
            ? AnsiAwareBuffer.literal(text, state ?? this.format.toSnapshot())
            : new AnsiAwareBuffer(text, this.format.toSnapshot()));
        // Anything written gives the buffer a current line back — see hasOpenLine.
        this.hasOpenLine = true;

        if (this.partial.text.includes('\n')) this.promotePartialLines();
        this.wrapPartial();
    }

    /**
     * Wrap the line still being built the moment it outgrows the wrap width,
     * not when its newline arrives. Mudlet's TBuffer::append runs wrapLine() on
     * the last line after every echo, so a long `echo` without a trailing
     * newline is already several buffer lines: getLineCount, the cursor moves
     * and getCurrentLine see them straight away, and the next echo carries on
     * from the last piece. Every piece but the last is finished and goes to
     * history; the last stays open as the new partial, marked as a
     * continuation so its later wrap takes the hanging indent.
     */
    private wrapPartial(): void {
        if (this.wrapWidth <= 0 || this.partial.length === 0) return;
        const lines = wrapBuffer(this.partial, this.wrapWidth, this.wrapIndent, this.wrapHangingIndent);
        if (!lines) return;
        for (let i = 0; i < lines.length - 1; i++) {
            this.store(lines[i]);
            this.pending.push(lines[i]);
        }
        this.partial = lines[lines.length - 1];
        this.evict();
    }

    /**
     * Move every newline-terminated line out of the in-flight `partial` and
     * into history, leaving whatever follows the last newline as the new
     * partial. Shared by `echo` and by `insertText`, which can put a newline
     * into the line being built just as an echo can.
     */
    private promotePartialLines(): void {
        const splits = this.partial.splitLines();
        const endsWithNewline = this.partial.text.endsWith('\n');
        const completeCount = endsWithNewline ? splits.length : splits.length - 1;
        // The open line may itself be the tail of a line wrapPartial() already
        // broke; whatever it becomes is still a continuation of that line.
        if (this.partial.continuation) {
            splits[0].continuation = true;
            splits[0].timestamp = this.partial.timestamp;
        }

        for (let i = 0; i < completeCount; i++) {
            for (const line of this.toStoredLines(splits[i])) {
                this.store(line);
                this.pending.push(line);
            }
        }

        this.partial = endsWithNewline ? new AnsiAwareBuffer() : splits[splits.length - 1];
        this.evict();
    }

    /**
     * Append a pre-built complete line buffer to history. Used by the network
     * trigger pipeline: the line has already been parsed and is being added as
     * a single canonical entry, not via partial accumulation. The cursor is
     * placed on the new line at column 0 so triggers see Mudlet's "cursor on
     * the matching line at trigger fire" state. Does NOT enqueue into pending
     * — the renderer for network output drains via the 'message' event
     * pipeline; pending is reserved for script-driven echo flushes.
     */
    appendLine(buffer: AnsiAwareBuffer, moveCursor = true): void {
        // With `moveCursor` off the line is added below the cursor without
        // taking it: TConsole::printCommand appends a command echo while the
        // trigger engine is running but leaves the trigger cursor on the line
        // being matched, so a trigger's send() followed by deleteLine() gags
        // the game line, not the echo of the command it just sent.
        const pinned = this.cursorIdx >= 0 && this.cursorIdx < this.history.length
            ? this.cursorIdx : this.history.length - 1;
        this.store(buffer);
        if (moveCursor || pinned < 0) {
            // Trimmed first, so the cursor lands on the new line's index as it
            // is AFTER the head of the buffer went: set before, it pointed past
            // the end, where a trigger pass reads no line at all.
            this.evict();
            this.cursorIdx = this.history.length - 1;
            this.cursorCol = 0;
            return;
        }
        this.cursorIdx = pinned;
        this.evict();
    }

    /**
     * Write a pre-formatted buffer onto the end of the last line and end that
     * line — mirrors Mudlet's TConsole::appendBuffer, the primitive behind the `appendBuffer`/`paste`
     * clipboard functions. Unlike `appendLine` (network pipeline) this also
     * enqueues into `pending` so the line reaches the renderer through the
     * normal drain path; the cursor resets to the end so a following
     * `selectCurrentLine` sees the pasted line.
     */
    appendBuffer(buffer: AnsiAwareBuffer): void {
        // TBuffer::appendBuffer goes through appendFormatted(), which writes the
        // chunk onto the END of the last line — the open one, still holding
        // whatever an echo without a newline left there — and only then ends
        // that line. Storing the chunk as a line of its own put it ABOVE that
        // unfinished text instead of after it.
        this.reopenLastLine();
        const joined = this.partial;
        joined.appendBuffer(buffer);
        this.partial = new AnsiAwareBuffer();
        this.consumeLeadingNewline = false;
        this.hasOpenLine = true;
        // Wrapped as it is stored, exactly as an echo of the same text would be
        // — Mudlet's appendFormatted() ends in the same wrapLine() call, so a
        // line that arrives through the clipboard has to lay out like one typed
        // into the window.
        for (const line of this.toStoredLines(joined)) {
            this.store(line);
            this.pending.push(line);
        }
        // Mudlet's TConsole::appendBuffer leaves the user cursor alone; on a
        // console that does not follow its output that is what happens here too.
        if (this.followsOutput) this.resetCursor();
        this.evict();
    }

    /**
     * The one way a completed line enters history. An OSC 8 link set to reveal
     * itself after a delay is written into the buffer as spaces here and gets
     * its text back when the delay is up — Mudlet does the same, so that a
     * script reading the line back sees what the player can see rather than the
     * secret behind it. A spoiler is masked here the same way until it is
     * clicked.
     */
    private store(line: AnsiAwareBuffer): void {
        concealDelayedReveals(line);
        maskSpoilers(line);
        this.history.push(line);
        // Writing re-opens a buffer that deleteLine() had left with no current
        // line: Mudlet has one again the moment anything is appended.
        this.hasOpenLine = true;
    }

    /**
     * Give the buffer its open line back after deleteLine() removed it while
     * complete lines remained. Mudlet has no separate open line: its last line
     * is simply whatever lineBuffer ends with, so once the old last line is
     * deleted the one above it is the line the next write lands on — an echo
     * continues it rather than starting a fresh one. Here that line moves back
     * out of history into `partial`; its row leaves the DOM so the partial
     * render can show it in its place.
     */
    private reopenLastLine(): void {
        if (this.hasOpenLine || this.history.length === 0) return;
        const last = this.history.pop()!;
        last.removeFromDom();
        this.partial = last;
        this.hasOpenLine = true;
    }

    private evict(): void {
        // Counted as Mudlet counts it: TBuffer trims once buffer.size(), which
        // includes the line being built, goes over mLinesLimit — so a console
        // holds one complete line fewer than its limit, and the trim comes the
        // moment the complete lines reach it, not one line later.
        if (this.lineTotal <= this._maxLines) return;
        // Mudlet trims a BATCH at a time (TBuffer::shrinkBuffer): once the
        // buffer is over its limit it drops `batchDeleteSize` lines in one go,
        // and sysBufferShrinkEvent carries that count so a script can correct a
        // saved line index by exactly the amount every surviving index moved.
        // Evicting one line per appended line instead announced a stream of 1s
        // and left the buffer pinned to the limit.
        //
        // The whole trim is worked out up front and taken with one splice: a
        // shift() per line was O(history) each, so a 20,000-line trim of a
        // 100,000-line scrollback spent seconds moving the array (#443).
        //
        // A batch at or over the limit trims only the overflow. Mudlet keeps
        // `batch < limit` as an invariant of the one call that sets both
        // (`TBuffer::setBufferSize`, TBuffer.cpp:407-409: a batch at or over
        // the limit is knocked down to limit/10), so its shrinkBuffer can
        // pop a flat batch without checking. Here the two can be set
        // separately — by a script, by the profile preference, or by the
        // defaults — so the invariant is enforced at the point of use
        // instead. Without it a batch larger than the limit empties the
        // buffer outright rather than trimming it: raising the default batch
        // to 1,000 alongside the 10,000-line default meant any console
        // dropped to a smaller limit lost everything on its next write.
        // A batch under the limit is dropped whole, as many times as it takes
        // to get back under — the same count the old loop of flat batches
        // reached.
        const wanted = Math.max(1, this._batchDeleteSize);
        const overflow = this.lineTotal - this._maxLines;
        const removed = Math.min(
            wanted >= this._maxLines ? overflow : Math.ceil(overflow / wanted) * wanted,
            this.history.length);
        if (removed > 0) {
            const gone = this.history.splice(0, removed);
            for (const line of gone) this.trimmed.add(line);
            AnsiAwareBuffer.removeAllFromDom(gone);
        }
        // A script's cursor names its line by number, so it moves up with that
        // line, or to the top when the line went (TBuffer::shrinkBuffer). One
        // following the end (-1) has no line of its own to follow.
        if (removed > 0 && this.cursorIdx >= 0) {
            if (this.cursorIdx < removed) {
                this.cursorIdx = 0;
                this.cursorCol = 0;
            } else {
                this.cursorIdx -= removed;
            }
        }
        if (removed > 0) this.onBufferShrink?.(removed);
    }

    /** Drain newly completed lines to hand to the renderer. */
    takeLines(): AnsiAwareBuffer[] {
        const out = this.pending;
        this.pending = [];
        return out;
    }

    get currentPartial(): AnsiAwareBuffer { return this.partial; }

    /** The last finished line — the one before the line being built, which is
     *  where TBuffer's `buffer.size() - 2` points — or undefined when there is
     *  none yet. */
    get lastFinishedLine(): AnsiAwareBuffer | undefined {
        return this.history[this.history.length - 1];
    }

    /**
     * Promote the in-flight partial (an echo without a trailing newline, e.g.
     * a trigger's `cecho("\n text")`) into a finished history line and return
     * it, leaving a fresh empty partial behind. Returns null when nothing is
     * pending. Unlike `clear()`, the existing history is preserved so
     * line-number / selectString lookups for later lines in the same flush
     * batch stay valid — this is what lets a per-line trigger-echo flush place
     * the echoed line right after the line it was echoed on. The line is NOT
     * enqueued into `pending` (the caller emits it explicitly), so a following
     * `takeLines()` won't re-emit it.
     */
    completePartialLine(): AnsiAwareBuffer | null {
        if (this.partial.length === 0) return null;
        const buf = this.partial;
        this.history.push(buf);
        this.partial = new AnsiAwareBuffer();
        if (this.followsOutput) this.resetCursor();
        this.evict();
        return buf;
    }

    /**
     * `TConsole::printCommand` outside the trigger engine: when the last line
     * is still flagged as a prompt (and nothing has been echoed after it), the
     * command is written onto the end of that line instead of onto a line of
     * its own, and the line stops being a prompt — so only the first command
     * after a prompt joins it. Returns the line it was added to, or null when
     * there is no such prompt line and the caller appends as usual.
     */
    appendToPromptLine(buffer: AnsiAwareBuffer): AnsiAwareBuffer | null {
        if (this.partial.length > 0 || !this.hasOpenLine) return null;
        const last = this.history[this.history.length - 1];
        if (!last || !last.isPrompt || last.deleted) return null;
        last.appendBuffer(buffer);
        last.isPrompt = false;
        return last;
    }

    clear(): void {
        this.history = [];
        this.pending = [];
        this.partial = new AnsiAwareBuffer();
        // The main console's cursor goes back to following the output, and
        // every other console's user cursor onto the one line left —
        // TConsole::clear puts mUserCursor at its start.
        this.resetCursor();
        this.consumeLeadingNewline = false;
        // Mudlet's clearWindow() leaves exactly ONE empty line, not none — the
        // current line every TBuffer keeps. deleteLine() on that line is what
        // empties a buffer outright, and the two states have to be different or
        // a script cannot tell "cleared" from "emptied".
        this.hasOpenLine = true;
    }

    /**
     * Discard only the in-flight partial (and the leading-newline latch),
     * leaving history/cursor untouched. `feedTriggers` uses this to drop a
     * stray partial left by a prior direct `echo()` without wiping accumulated
     * history — multiple `feedTriggers` calls must accumulate lines (Mudlet
     * appends fed text to the buffer), which a full `clear()` would destroy.
     */
    clearPartial(): void {
        this.partial = new AnsiAwareBuffer();
        this.consumeLeadingNewline = false;
    }

    // ── Cursor ────────────────────────────────────────────────────────────────

    private get cursor(): number {
        if (this.history.length === 0) return -1;
        if (this.cursorIdx < 0 || this.cursorIdx >= this.history.length) {
            return this.history.length - 1;
        }
        return this.cursorIdx;
    }

    // True when the cursor is "following the end" (never moved into history via
    // moveCursor/appendLine). In that state the line being built — the in-flight
    // `partial` from an echo without a trailing newline — IS the current line
    // (Mudlet's model), so getLine/getBuffer expose it. When the cursor has been
    // parked on a history line (moveCursor, or the matched line during trigger
    // processing) that history line is the current one and the partial is ignored.
    private get followingEnd(): boolean {
        return this.cursorIdx < 0 || this.cursorIdx >= this.history.length;
    }

    /**
     * Whether the line under the cursor is the in-flight `partial` — an echo
     * that hasn't seen its newline yet — rather than a finished history line.
     *
     * The distinction matters to every cursor-line operation, not just the
     * readers: Mudlet's cursor sits on the line being built, so `insertText`,
     * `replace` and friends have to reach it there. Reading it but not writing
     * it made `prefix()`/`suffix()` on an unfinished line silent no-ops.
     */
    private get onPartialLine(): boolean {
        return this.followingEnd && (this.partial.length > 0 || this.onEmptyOpenLine);
    }

    /**
     * Whether a script parked the cursor on the open line while it is still
     * empty — moveCursorEnd(), or moveCursor() onto the line after a trailing
     * `\n`. Desktop's cursor is on that empty line then: getCurrentLine() reads
     * '' and insertText() starts the new line. Treating the slot as "the last
     * complete line" glued the inserted text onto the line above
     * (mudlet-web#331). Only an explicit index counts — the main console's
     * following-the-end cursor (-1) still reads the last complete line — and
     * not mid trigger pass, where there is no open line (see currentBuffer).
     */
    private get onEmptyOpenLine(): boolean {
        return this.cursorIdx === this.history.length && this.history.length > 0
            && this.hasOpenLine && !this.openLineSuspended;
    }

    getLine(): string {
        return this.currentBuffer()?.text ?? '';
    }
    getBuffer(): AnsiAwareBuffer | null {
        return this.currentBuffer();
    }

    /** The buffer the cursor is on: the partial when it is following the end,
     *  otherwise the history line it was parked on. */
    private currentBuffer(): AnsiAwareBuffer | null {
        // Mid trigger pass the matched line is the LAST line — Mudlet runs the
        // triggers before its terminator opens the next one — so a cursor at or
        // past the end of history is on no line at all: where deleteLine() on
        // the matched line leaves it. Reading the line above instead made every
        // later trigger on that line select, replace and recolour the PREVIOUS
        // line (mudlet-web#273).
        if (this.openLineSuspended && this.cursorIdx >= this.history.length) return null;
        if (this.onPartialLine) return this.partial;
        return this.history[this.cursor] ?? null;
    }

    /** Line `index` in Mudlet's numbering (the open line last), or null when
     *  the index names no line. */
    lineBuffer(index: number): AnsiAwareBuffer | null {
        if (index < 0 || index >= this.lineTotal) return null;
        return index < this.history.length ? this.history[index] : this.partial;
    }

    /** The Lua code of every scripted link or popup this console's lines hold. */
    linkCommands(): string[] {
        const commands: string[] = [];
        for (const line of [...this.history, this.partial]) {
            for (const segment of line.getSegments()) {
                const lua = segment.state?.hyperlink?.luaCommands;
                if (lua) commands.push(...lua);
            }
        }
        return commands;
    }

    /** Whether `buf` is still one of this console's lines — the open one or a
     *  complete one — rather than one a clear, a deletion or the scrollback
     *  limit has taken away. */
    /** Lines the scrollback limit has trimmed away, as opposed to ones a
     *  clear or a delete took — see {@link wasTrimmed}. */
    private readonly trimmed = new WeakSet<AnsiAwareBuffer>();

    /** Whether `buf` was one of this console's lines until the scrollback
     *  limit trimmed it. */
    wasTrimmed(buf: AnsiAwareBuffer): boolean {
        return this.trimmed.has(buf);
    }

    holdsLine(buf: AnsiAwareBuffer): boolean {
        return buf === this.partial || this.history[this.cursor] === buf || this.history.includes(buf);
    }

    /** The last complete line, whatever the cursor is on — where Mudlet's
     *  trigger-mode echo writes (`TConsoleModel::echo` inserts at the end of
     *  line `size() - 1`), which after deleteLine() is the line above. */
    lastLine(): AnsiAwareBuffer | null {
        return this.history[this.history.length - 1] ?? null;
    }

    /**
     * Whether the buffer is between a trigger pass's beginLine and endLine,
     * when it has no open line past the matched one. Set by ScriptingAPI on
     * the main console only. See {@link currentBuffer}.
     */
    private openLineSuspended = false;
    suspendOpenLine(on: boolean): void { this.openLineSuspended = on; }

    /** The text of line `index` in Mudlet's numbering (the open line last), or
     *  null when there is no such line. */
    lineText(index: number): string | null { return this.lineAt(index); }

    /** Per-line prompt flag on the current cursor line. Mirrors Mudlet's TBuffer
     *  behaviour: `isPrompt()` follows the cursor, so moveCursor + isPrompt can
     *  inspect any historical line's prompt status, not just the most recent. */
    cursorOnPrompt(): boolean { return this.history[this.cursor]?.isPrompt ?? false; }

    /** Whether the cursor was left one slot beyond the last line — the state
     *  deleteLine() leaves behind when it removes the line the cursor was on and
     *  there is nothing after it to shift up. Distinct from the ordinary
     *  "following the end" cursor (index -1), which every read treats as the last
     *  line. Reads cursorIdx rather than `cursor`, which clamps and so can never
     *  report either state. */
    cursorPastEnd(): boolean { return this.cursorIdx >= this.history.length; }

    deleteLine(): void {
        // Mid trigger pass a cursor past the end is on no line at all: the
        // matched line was the last one and an earlier deleteLine() removed it.
        // TBuffer::deleteLines refuses a y past the end, so a second gag of the
        // same line is a no-op on desktop. Clamping onto the line above deleted
        // a line nobody matched, one more per extra call (mudlet-web#383).
        // A trigger that cleared the window first is the exception: that left
        // the one empty line clearWindow() keeps, which is a line to delete.
        if (this.openLineSuspended && this.history.length > 0
            && this.cursorIdx >= this.history.length) return;
        const idx = this.cursor;
        const buf = this.history[idx];
        // A cursor a script put on the open line — the last one, still being
        // built — deletes that line, not the complete one above it, which is
        // where the clamping `cursor` getter would otherwise land. TBuffer's
        // deleteLine(y) takes the cursor's line as it is. Only for consoles
        // whose cursor stays where a script put it: main's follows its output,
        // and mid trigger pass has no open line in Mudlet's sense at all.
        const onOpenLine = !this.followsOutput && this.cursorIdx >= this.history.length;
        if (!buf || onOpenLine) {
            if (onOpenLine && this.cursorIdx > this.history.length) return;
            // No complete line under the cursor, so the line being deleted is
            // the open one — the case clearWindow() then deleteLine() reaches,
            // and the only way to a buffer holding nothing at all. Mudlet drops
            // it from lineBuffer and is left with zero lines; here that is the
            // flag going down and the half-written text going with it. With
            // complete lines left, the last of them is Mudlet's last line now,
            // and the next write reopens it (see reopenLastLine).
            // Tested on hasOpenLine alone rather than on the cursor index: with
            // no complete lines the `cursor` getter clamps to -1 whatever the
            // user cursor was set to, so there is nothing else left for
            // deleteLine to mean here.
            if (this.hasOpenLine) {
                this.hasOpenLine = false;
                this.partial = new AnsiAwareBuffer();
                this.consumeLeadingNewline = false;
            }
            return;
        }
        buf.removeFromDom();
        // Flagged as well as removed: the file log holds the newest line back
        // until the next one arrives, and drops it if it was deleted meanwhile
        // (TBuffer::deleteLines) — the "gag the previous line" trigger.
        buf.markAsDeleted();
        this.history.splice(idx, 1);
        // What a wrap split off the deleted line starts a line of its own now.
        // Below a deleted continuation it still continues the line above.
        const next = this.history[idx] ?? this.partial;
        if (!buf.continuation && next.continuation) startOwnLine(next, buf.timestamp);
        // Keep the cursor at the same row index (Mudlet: deleteLine leaves the
        // cursor on the line that shifts up into the slot). When the deleted line
        // was the last one, idx now equals history.length — a "past-end" cursor
        // one slot beyond the final line, which getLineNumber() reports verbatim.
        // Mudlet's moveCursorUp is getLineNumber()-based (move to curLine - 1), so
        // the past-end value lets the next moveCursorUp land on the new last line
        // rather than skipping it — what makes deleteMultiline walk every line.
        // Reads of line *content* still clamp to the last line via `cursor`.
        // Previously this clamped to length-1, dropping a line from the range.
        this.cursorIdx = idx;
    }

    /**
     * Insert `text` at the cursor (Mudlet `insertText`). Embedded `\n` split the
     * current line into multiple history lines (Mudlet issue #8945): the text up
     * to the first `\n` is inserted at the cursor column, each subsequent `\n`
     * starts a new line, and the remainder of the original line trails the last
     * inserted segment. The cursor stays at the insertion point, newline or not
     * (Mudlet's `insertText` never moves `mUserCursor` — the
     * bundled GUIUtils `xEcho`/`cinsertText` loop advances it explicitly with its
     * own `moveCursor` after each segment; advancing here too would double-count
     * and push later color segments past their intended column). Returns false
     * when there's no current line to insert into (caller falls back to an echo).
     * Mid-buffer multi-line inserts update the buffer model fully; the
     * incremental renderer redraws the affected line(s) lazily.
     *
     * `split` false keeps every `\n` in the line as a character, the way a
     * trigger's insertText does on desktop (TConsoleModel::insertText in
     * trigger mode only inserts); a later wrapLine() splits it there.
     */
    insertText(text: string, state?: FormatStateSnapshot, split = true): boolean {
        const idx = this.cursor;
        const onPartial = this.onPartialLine;
        const cur = this.currentBuffer();
        if (!cur) return false;
        // One insert is bounded by the same limit the echo path uses (Mudlet's
        // MAX_CHARACTERS_PER_ECHO, TBuffer::insertInLine): a runaway script
        // would otherwise spend unbounded memory and layout time on a single
        // line nobody can read anyway.
        if (text.length > MAX_CHARACTERS_PER_ECHO) text = text.slice(0, MAX_CHARACTERS_PER_ECHO);
        // A column past the end of the line pads the gap with spaces so the text
        // lands at that column, as TBuffer::insertInLine expands the line first.
        const col = this.getCursorColumn();
        if (col > cur.length) {
            text = ' '.repeat(col - cur.length) + text;
            cur.insert(cur.length, text, state);
        } else {
            cur.insert(col, text, state);
        }
        if (!split || !text.includes('\n')) {
            this.cursorCol = col;
            return true;
        }
        // Inserting into the line still being built: the newline finishes it, so
        // the completed part moves into history and the tail stays partial —
        // the same promotion `echo` does, and the only way the split can leave
        // both the buffer and the renderer consistent.
        if (onPartial) {
            this.promotePartialLines();
            return true;
        }
        // The current line now carries embedded newlines — split it into separate
        // history entries so getLineCount/getCurrentLine reflect the new lines.
        const lines = cur.splitLines();
        // The part before the newline keeps the indent a wrap gave the line;
        // the line the newline starts has none yet (TBuffer::wrapLine).
        if (lines.length > 0) lines[0].wrapIndent = cur.wrapIndent;
        cur.removeFromDom();
        this.history.splice(idx, 1, ...lines);
        // The cursor stays where the text went in: the first of the new lines,
        // at the insertion column, so a following insertText or getCurrentLine
        // acts on that line, as on desktop.
        this.cursorIdx = idx;
        this.cursorCol = col;
        this.evict();
        return true;
    }

    /**
     * Move the cursor up `lines` rows. When `keepHorizontal` is false (the
     * default, matching Mudlet) the column resets to 0; when true the column
     * is preserved across the move, even past the end of a shorter line.
     */
    moveUp(lines: number = 1, keepHorizontal: boolean = false): boolean {
        const idx = this.cursor;
        if (idx <= 0) return false;
        const target = Math.max(0, idx - Math.max(1, Math.trunc(lines)));
        this.cursorIdx = target;
        if (!keepHorizontal) this.cursorCol = 0;
        return target !== idx;
    }

    moveDown(lines: number = 1, keepHorizontal: boolean = false): boolean {
        const idx = this.cursor;
        const last = this.history.length - 1;
        if (idx >= last) return false;
        const target = Math.min(last, idx + Math.max(1, Math.trunc(lines)));
        this.cursorIdx = target;
        if (!keepHorizontal) this.cursorCol = 0;
        return target !== idx;
    }

    /** The line number `buffer` is stored at, or -1 when it is not in the
     *  buffer (any more). */
    lineIndexOf(buffer: AnsiAwareBuffer): number {
        return this.history.lastIndexOf(buffer);
    }

    /**
     * Seek the cursor to absolute line `line` (0-indexed). When `col` is
     * supplied, also set the column; otherwise the column is reset to 0 (the
     * Mudlet `moveCursor(x=0, y)` default).
     */
    moveTo(line: number, col: number = 0): boolean {
        if (!Number.isFinite(line) || line < 0) return false;
        // A negative column is taken, as TBuffer::moveCursor takes it (only the
        // line is checked there): the cursor lands on the line, and paste —
        // which reads the raw column — then leaves the line alone. Every other
        // reader goes through getCursorColumn, which never reports below 0.
        if (!Number.isFinite(col)) return false;
        // A line past the end of the buffer is refused outright rather than
        // clamped — Mudlet's TBuffer::moveCursor returns false for it, and a
        // script that asks for a line that isn't there wants to hear so.
        //
        // The bound is `history.length`, not `length - 1`: Mudlet's buffer
        // always keeps one open line past the last complete one (the line being
        // built), `getLastLineNumber` counts it, and it is a line to move onto
        // whether or not anything has been echoed into it yet. Refusing it left
        // moveCursorDown unable to reach the last line and prefix()/suffix()
        // unable to sit on an unfinished one. Parking there is "following the
        // end", which is exactly what `partial` is — and the index is kept
        // verbatim (as moveToEnd does) so getLineNumber reports the open line
        // rather than clamping back onto the last complete one.
        // The last addressable line, which is the open one while there is one.
        // Written as lineTotal rather than history.length so that a buffer
        // deleteLine() has emptied refuses line 0 as well: there is no line
        // there to move onto, and answering true left insertText appending to a
        // cursor that was never placed.
        if (Math.trunc(line) > this.lineTotal - 1) return false;
        this.cursorIdx = Math.trunc(line);
        this.cursorCol = Math.trunc(col);
        return true;
    }

    /**
     * Mudlet's `mUserCursor.x()` — the column on the cursor line. Not clamped
     * to the line's length: TBuffer::moveCursor accepts any column, and each
     * operation that writes through it decides what past the end means
     * (insertText pads out to it). Never reports below 0.
     */
    getCursorColumn(): number {
        if (!this.onPartialLine && this.cursor < 0) return 0;
        return Math.max(0, this.cursorCol);
    }

    /**
     * The column as it was set, unclamped. Mudlet keeps `mUserCursor.x()` raw
     * and only the operations that write through it decide what a column past
     * the end of the line means — `paste` pads out to it, which the clamped
     * reading above cannot express.
     */
    getCursorColumnRaw(): number {
        return this.cursorCol;
    }

    setCursorColumn(col: number): boolean {
        if (!Number.isFinite(col) || col < 0) return false;
        this.cursorCol = Math.trunc(col);
        return true;
    }

    /** Mark cursor as positioned at the end of existing rendered content, so the
     *  next leading `\n` is treated as cursor advance rather than a blank line.
     *  Pass `false` to clear the latch (e.g. when leaving trigger processing) so
     *  it can't leak onto an unrelated later echo. */
    markCursorAtEnd(value: boolean = true): void {
        this.consumeLeadingNewline = value;
    }

    // Mudlet's TConsole returns 0-indexed cursor.y() for getLineNumber and
    // (size - 1) for getLineCount/getLastLineNumber. An empty buffer reports
    // line index -1 to match Mudlet's "no current line" sentinel.
    getLineNumber(): number {
        const len = this.history.length;
        // The line being built is a real line to be on, and it sits after the
        // finished ones — reporting -1 for it told prefix()/suffix() there was
        // no current line to move to. An empty buffer with nothing echoed into
        // that line yet still has Mudlet's "no current line" sentinel.
        // A console whose cursor was never moved sits on line 0 even before
        // anything is written into it — Mudlet's fresh miniconsole says 0.
        // That is wherever the user cursor was left.
        if (len === 0) {
            if (!this.followsOutput && this.hasOpenLine) return Math.max(0, this.cursorIdx);
            return this.partial.length > 0 ? 0 : -1;
        }
        if (this.onPartialLine) return len;
        // Following-end (cursorIdx < 0, after output/echo) reports as the last
        // line. An in-range or past-end cursorIdx is reported verbatim: after
        // deleteLine removes the last line the cursor sits one slot past the end
        // (cursorIdx === len), and Mudlet's getLineNumber()-driven moveCursorUp
        // relies on seeing that past-end value to step onto the new last line.
        if (this.cursorIdx < 0) return len - 1;
        return this.cursorIdx;
    }
    /** How many lines the buffer holds, counting the open one — Mudlet's
     *  lineBuffer.size(). */
    private get lineTotal(): number {
        return this.history.length + (this.hasOpenLine ? 1 : 0);
    }

    /** The text of line `index` in Mudlet's numbering, where the open line is
     *  the last one; null when the index names no line. */
    private lineAt(index: number): string | null {
        if (index < 0 || index >= this.lineTotal) return null;
        return index < this.history.length ? this.history[index].text : this.partial.text;
    }

    // The last COMPLETE line's index, deliberately not counting the open one:
    // ScriptingAPI.getLineCount() adds it back to reach Mudlet's number, which
    // is where the open line has always been accounted for. Counting it here as
    // well made every Lua-facing count one too high.
    getLineCount(): number  { return this.history.length - 1; }

    /** Whether the cursor is somewhere text can be put: on a line the buffer
     *  holds, at a column that is not negative. A column past the end of the
     *  line counts — a write there pads up to it. Not after deleteLine() has
     *  taken the line the cursor was on and left it past the last one, nor mid
     *  trigger pass once the matched line is gone. */
    cursorInText(): boolean {
        if (this.cursorCol < 0) return false;
        // With no line at all (deleteLine() emptied the buffer) there is no line
        // to be outside of: desktop's insertLink falls through to appending,
        // as insertText does.
        if (this.lineTotal === 0) return true;
        if (this.openLineSuspended && this.cursorIdx >= this.history.length) return false;
        const line = this.getLineNumber();
        return line >= 0 && line < this.lineTotal;
    }

    /** Mudlet's TBuffer::getLastLineNumber() — the index of the last line, the
     *  open one included, and 0 for a buffer with no lines at all. Differs from
     *  getLineCount() + 1 only once deleteLine() has removed the open line. */
    lastLineNumber(): number { return Math.max(0, this.lineTotal - 1); }

    /**
     * Mudlet `moveCursorEnd` — park the cursor on the empty line past the last
     * complete one, which is where Mudlet's buffer always keeps its "current"
     * entry (so `getLineNumber() == getLineCount()` right after). That slot is
     * one past `history`, which {@link moveTo} deliberately refuses, so it is
     * set here rather than routed through it.
     */
    moveToEnd(): void {
        this.cursorIdx = this.history.length;
        this.cursorCol = 0;
    }

    /**
     * Mudlet `getLines(from, to)` — the lines from the 0-based index `from`
     * up to, not including, `to`; a reversed range reads downward from `from`
     * (or the last line, when `from` is past it) to just above `to`.
     * Only lines the buffer actually holds are returned: an index before line
     * 0 or past the last line is dropped rather than padded, so the result can
     * be shorter than asked for, and empty — `getLines(-2, 3)` reads lines 0
     * to 2, not 0 to 4.
     *
     * An empty table is the only way a script can tell an empty buffer from a
     * one-line one, because getLineCount() answers 0 for both — it reports the
     * last line's index.
     */
    getLines(from: number, to: number): string[] {
        const first = Math.trunc(from);
        const last = Math.trunc(to);
        const lines: string[] = [];
        if (last < first) {
            // A reversed range reads downward from its first line (or the last
            // line there is), stopping before `to` — TBuffer::getLines.
            for (let i = Math.min(first, this.lineTotal - 1); i > last && i >= 0; i--) {
                lines.push(this.lineAt(i) ?? '');
            }
            return lines;
        }
        const end = Math.min(last, this.lineTotal);
        for (let i = Math.max(first, 0); i < end; i++) {
            lines.push(this.lineAt(i) ?? '');
        }
        return lines;
    }

    /** TBuffer::getEndLines(n) — the text of the last `n` lines, oldest first,
     *  the open line included. Fewer when the buffer holds fewer. */
    getEndLines(n: number): string[] {
        const total = this.lineTotal;
        const lines: string[] = [];
        for (let i = Math.max(0, total - Math.max(0, Math.trunc(n))); i < total; i++) {
            lines.push(this.lineAt(i) ?? '');
        }
        return lines;
    }

    /**
     * Mudlet `getTimestamp(lineNumber)` — the wall-clock time (epoch ms) the
     * line entered the buffer, or {@link BLANK_TIMESTAMP} for a line wrapping
     * continued from the one above. `lineNumber` indexes the buffer as
     * getLineNumber() does, from 0 — Mudlet reads `timeBuffer.at(lineNumber)`
     * — and the open line after the last complete one counts,
     * having a time of its own. Omit it to read the current cursor line.
     * Returns null when the line is out of range or the buffer is empty.
     * Formatting into Mudlet's "hh:mm:ss.zzz" string happens one layer up, in
     * ScriptingAPI.
     */
    getLineTimestamp(lineNumber?: number): number | typeof BLANK_TIMESTAMP | '' | null {
        let line: AnsiAwareBuffer | undefined;
        if (lineNumber === undefined) {
            line = this.history[this.cursor];
        } else {
            const idx = Math.trunc(lineNumber);
            if (!(idx >= 0)) return null;
            line = idx === this.history.length && this.hasOpenLine ? this.partial : this.history[idx];
        }
        if (!line) return null;
        if (line === this.untimedOpenLine && line.length === 0) return '';
        return line.continuation ? BLANK_TIMESTAMP : line.timestamp;
    }

    /**
     * The wrap this console applies to a line as it is stored — the console's
     * own `setWindowWrap` width, so a line longer than it becomes several
     * buffer lines rather than one long one that only *looks* wrapped.
     *
     * Width 0 is off. A bare Console starts there; ScriptingAPI gives the main
     * console the profile's `outputWrapAt` (100 unless changed, Mudlet's
     * Host::mWrapAt) as soon as it exists and again whenever that setting
     * moves. Miniconsoles and user windows stay off until a script sets a
     * width, which is what desktop's {@link WINDOW_WRAP_DEFAULT} amounts to.
     */
    setWrapWidth(width: number, indent = 0, hangingIndent = 0): void {
        this.wrapWidth = Math.max(0, Math.trunc(width) || 0);
        this.wrapIndent = Math.max(0, Math.trunc(indent) || 0);
        this.wrapHangingIndent = Math.max(0, Math.trunc(hangingIndent) || 0);
    }

    /** The stored-line wrap width set by {@link setWrapWidth}; 0 when off. */
    getWrapWidth(): number {
        return this.wrapWidth;
    }

    getWrapIndent(): number {
        return this.wrapIndent;
    }

    getWrapHangingIndent(): number {
        return this.wrapHangingIndent;
    }

    /** The open line, while it is the untimed one desktop starts after a game
     *  line — see {@link wrapAppendedLine}. Anything else in `partial` (a new
     *  buffer, or this one once written to) is timed as usual. */
    private untimedOpenLine: AnsiAwareBuffer | null = null;

    private wrapWidth = 0;
    private wrapIndent = 0;
    private wrapHangingIndent = 0;

    /**
     * Split one completed line to the console's wrap width, newest-last. With no
     * width set — the usual case — this is the line itself, untouched.
     */
    private toStoredLines(buf: AnsiAwareBuffer): AnsiAwareBuffer[] {
        if (this.wrapWidth <= 0) return [buf];
        return wrapBuffer(buf, this.wrapWidth, this.wrapIndent, this.wrapHangingIndent) ?? [buf];
    }

    /**
     * Break a line that came in through {@link appendLine} to the console's wrap
     * width once the triggers are done with it, and hand back the lines it is now
     * stored as (just `buffer` when it needed no breaking, or is no longer in the
     * buffer). Mudlet's TBuffer::translateToPlainText does the same: the triggers
     * see the whole line as the server sent it, and only then does wrapLine() cut
     * it into the buffer lines getLines() and the cursor APIs count.
     */
    wrapAppendedLine(buffer: AnsiAwareBuffer, fromGame = false): AnsiAwareBuffer[] {
        const idx = this.history.lastIndexOf(buffer);
        if (idx < 0) return [buffer];
        // The line desktop opens after a game line is pushed with no timestamp
        // at all (translateToPlainText), so getTimestamp() on it answers "" until
        // something is written there. Only the empty piece a wrap leaves behind
        // (below) is a line appendEmptyLine() made, with a time of its own.
        if (fromGame && idx === this.history.length - 1 && this.partial.length === 0) {
            this.untimedOpenLine = this.partial;
        }
        if (this.wrapWidth <= 0) return [buffer];
        const lines = wrapBuffer(buffer, this.wrapWidth, this.wrapIndent, this.wrapHangingIndent);
        if (!lines) return [buffer];
        // A line whose break fell in its trailing spaces — or at width 1, after
        // its last wide character — ends in an empty piece. Desktop's commit
        // keeps that piece as the new current line instead of adding another
        // after it (translateToPlainText only appends one when the last line
        // has text), so it is the open line here too, not a stored "" line. A
        // line with others already after it keeps the piece, as desktop does.
        if (idx === this.history.length - 1 && lines.length > 1 && lines[lines.length - 1].length === 0) {
            lines.pop();
            this.untimedOpenLine = null;
        }
        this.history.splice(idx, 1, ...lines);
        if (this.cursorIdx > idx) this.cursorIdx += lines.length - 1;
        this.evict();
        for (const line of lines) WRAPPED_FROM.set(line, buffer);
        return lines;
    }

    /**
     * Mudlet `wrapLine(lineNumber)` — re-wrap the buffer from `lineNumber`
     * (0-indexed, matching getLineNumber/getLineCount) to its end at `wrapAt`,
     * replacing each line with as many buffer lines as it now needs, as
     * TBuffer::wrapLine does: a real buffer edit that getLineCount and getLines
     * see, not a repaint. Embedded `\n` become line breaks too. `wrapAt` of 0
     * (wrapping off) only repaints the line, so pre-wrap rendering shows its
     * `\n`. Returns false when `lineNumber` names no stored line.
     */
    wrapLine(lineNumber: number, wrapAt = 0, indent = 0, hangingIndent = 0, stopAt = Infinity): boolean {
        if (!Number.isFinite(lineNumber)) return false;
        const idx = Math.trunc(lineNumber);
        if (idx < 0 || idx >= this.history.length) return false;
        const width = Math.trunc(wrapAt);
        if (!(width > 0)) { this.history[idx].rerender(); return true; }

        // TBuffer::wrapLine re-wraps from the line it is given to the end of the
        // buffer, not that line alone: every later line that has outgrown the
        // width — one echoed while wrapping was off, say — is split as well.
        // Up to `stopAt` (exclusive) when given: a line a trigger pass is still
        // running on is left whole, with everything after it, and is wrapped
        // when its pass ends.
        let end = Math.min(this.history.length, stopAt);
        for (let i = idx; i < end; i++) {
            const buf = this.history[i];
            const lines = wrapBuffer(buf, width, indent, hangingIndent);
            if (!lines) { if (i === idx) buf.rerender(); continue; }
            buf.removeFromDom();
            this.history.splice(i, 1, ...lines);
            // The cursor tracked a line index that may have moved down.
            if (this.cursorIdx > i) this.cursorIdx += lines.length - 1;
            i += lines.length - 1;
            end += lines.length - 1;
        }
        // The line still being built is the buffer's last line on desktop, so it
        // is in the range too; what it is split into above its last piece is
        // finished.
        if (stopAt === Infinity && this.hasOpenLine && this.partial.length > 0) {
            const lines = wrapBuffer(this.partial, width, indent, hangingIndent);
            if (lines) {
                for (let i = 0; i < lines.length - 1; i++) {
                    this.store(lines[i]);
                    this.pending.push(lines[i]);
                }
                this.partial = lines[lines.length - 1];
            }
        }
        this.evict();
        return true;
    }
}

/** What getWindowWrap reports for a miniconsole or user window no script has
 *  set a width on — Mudlet's TBuffer::mWrapAt default. Only the main console
 *  and createBuffer buffers take the profile's width (TConsole::changeColors). */
export const WINDOW_WRAP_DEFAULT = 99999999;

/** What getTimestamp() answers for a continued line — Mudlet's
 *  `smBlankTimeStamp`, trailing space included, the same 13 characters as a
 *  real stamp ("hh:mm:ss.zzz "). */
export const BLANK_TIMESTAMP = '------------ ';

/**
 * Split `buf` into the lines a console of `width` columns stores it as, or
 * null when it needs no splitting. Mudlet's TBuffer::wrapLine: an indent as
 * wide as the window is dropped rather than wrapping the text into single
 * characters, one wider than half the window is held to half, the first line takes `indent` and the continuations
 * `hangingIndent` (a line that is itself a continuation takes the latter
 * throughout), and every continuation is marked as one.
 */
function wrapBuffer(buf: AnsiAwareBuffer, width: number, indent: number, hangingIndent: number): AnsiAwareBuffer[] | null {
    // Each wrapped line pads indent columns per (width - indent) of text, so an
    // indent is held to half the width: near the width a long line would become
    // one padded line per character
    const half = Math.trunc(width / 2);
    const firstIndent = indent > 0 && indent < width ? Math.min(Math.trunc(indent), half) : 0;
    const hang = hangingIndent > 0 && hangingIndent < width ? Math.min(Math.trunc(hangingIndent), half) : 0;
    // A line an earlier wrap already indented keeps that indent rather than
    // being given another: desktop knows it from the gap the wrap recorded,
    // checked against the spaces still being there in case an edit took them.
    const startsIndented = !buf.continuation && firstIndent > 0
        && buf.wrapIndent >= firstIndent && leadingSpaces(buf.text) >= firstIndent;
    const pieces = wrapInfo(buf.text, !buf.continuation, startsIndented, width, firstIndent, hang);
    if (pieces.length === 0) return null;

    // The indent takes the format of the character it precedes, so it reads as
    // part of the run of text it starts (TBuffer::wrapLine copies that TChar);
    // a piece with no character left to precede — the empty tail a break in
    // trailing spaces leaves — gets none. Looked up before any edit, while the
    // offsets still point into the original text.
    const textLength = buf.length;
    const indentFor = (piece: WrapPiece) =>
        piece.needsIndent && piece.first < textLength ? ' '.repeat(piece.isNewline ? firstIndent : hang) : '';
    const indentStates = pieces.map(piece => indentFor(piece) ? formatAt(buf, piece.first) : undefined);
    // Back to front, so each edit leaves the earlier offsets valid. What lies
    // between two pieces — the spaces a break dropped, or an embedded newline —
    // becomes the line break, followed by whatever indent the later piece is owed.
    for (let i = pieces.length - 1; i >= 1; i--) {
        buf.replace([pieces[i - 1].last, pieces[i].first], '\n');
        const indent = indentFor(pieces[i]);
        if (indent) buf.insert(pieces[i - 1].last + 1, indent, indentStates[i] ?? {});
    }
    const lead = indentFor(pieces[0]);
    if (lead) buf.insert(0, lead, indentStates[0] ?? {});

    const lines = buf.splitLines();
    // splitLines() has no line to give a trailing newline, so a piece that
    // came out empty at the very end has to be put back by hand.
    while (lines.length < pieces.length) lines.push(new AnsiAwareBuffer());
    lines.forEach((line, i) => {
        line.timestamp = buf.timestamp;
        line.isPrompt = buf.isPrompt;
        line.continuation = !pieces[i].isNewline;
        // The first piece keeps the source line's own record unless this wrap
        // indented it; a line an embedded newline starts gets no indent.
        line.wrapIndent = !pieces[i].isNewline ? 0
            : indentFor(pieces[i]) ? firstIndent
            : i === 0 ? buf.wrapIndent : 0;
    });
    return lines;
}

/** The lines {@link Console.wrapAppendedLine} cut a line into, each mapped to
 *  the line it was cut from. */
const WRAPPED_FROM = new WeakMap<AnsiAwareBuffer, AnsiAwareBuffer>();

/**
 * The line `piece` was cut from when {@link Console.wrapAppendedLine} wrapped
 * it, or `piece` itself when it is a line that needed no wrapping. Wrapping
 * makes new buffers, so this is how something that held on to the line as it
 * arrived (the session log, which writes a line a trigger fed another below
 * early) recognises the lines it is then shown as.
 */
export function wrappedSourceOf(piece: AnsiAwareBuffer): AnsiAwareBuffer {
    return WRAPPED_FROM.get(piece) ?? piece;
}

/** How many spaces `text` starts with (TBuffer::wrapIndentWidth). */
function leadingSpaces(text: string): number {
    let width = 0;
    while (width < text.length && text[width] === ' ') width++;
    return width;
}

/** Make a continuation a line of its own, stamped like the line it carried on
 *  from. It sheds the hanging indent, which is padding rather than text
 *  (TBuffer::dropHangingIndent). */
function startOwnLine(buf: AnsiAwareBuffer, timestamp: number): void {
    buf.continuation = false;
    buf.wrapIndent = 0;
    buf.timestamp = timestamp;
    const padding = leadingSpaces(buf.text);
    if (padding === 0) return;
    buf.replace([0, padding], '');
    buf.rerender();
}

/** The format of the character at `index` in `buf` ({} for the default). */
function formatAt(buf: AnsiAwareBuffer, index: number): FormatStateSnapshot {
    let offset = 0;
    for (const segment of buf.getSegments()) {
        offset += segment.text.length;
        if (index < offset) return segment.state ?? {};
    }
    return {};
}

interface WrapPiece {
    /** Starts a line of its own rather than continuing the one above. */
    isNewline: boolean;
    /** Gets the indent for its kind of line put in front of it. */
    needsIndent: boolean;
    first: number;
    last: number;
}

/**
 * Where `text` breaks to fit `maxWidth` columns — a port of Mudlet's
 * TBuffer::getWrapInfo, so the answer has to agree with it piece for piece.
 * Width is counted per grapheme in terminal columns, each grapheme as wide as
 * its base character by Mudlet's width table (wcwidth.ts). A break falls at
 * the last opportunity that fits: before a space (the run of spaces it lands
 * in is then skipped rather than starting the next line), or wherever Qt's
 * line breaker allows one (lineBreak.ts), and a word longer than the whole
 * width is broken hard. An empty answer means the line stays as it is —
 * including a line that would only have been broken by its indent.
 */
function wrapInfo(text: string, isNewline: boolean, startsIndented: boolean, maxWidth: number, indent: number, hangingIndent: number): WrapPiece[] {
    const output: WrapPiece[] = [];
    if (text.length === 0) return output;
    // A line that already carries its indent (startsIndented, only read for a
    // line starting a paragraph) is measured as it stands.
    const indentToCome = isNewline && !startsIndented;
    // Printable ASCII is one column a character, so such a line no wider than
    // the wrap column has no break to find.
    const widthAvailable = Math.min(indentToCome ? maxWidth - indent : maxWidth, maxWidth);
    const plainAscii = isPlainAscii(text);
    if (plainAscii && text.length <= widthAvailable) return output;
    // No grapheme is wider than two columns or shorter than one code unit, so
    // this line can't reach the wrap column; only an embedded newline breaks it.
    if (text.length * 2 <= widthAvailable && !text.includes('\n')) return output;

    // Where each grapheme starting at an offset ends; a plain ASCII line's
    // graphemes are its characters. The break opportunities are only worked
    // out once a line actually overflows.
    const cellEnd = plainAscii ? null : graphemeEnds(text);
    let breaks: Uint8Array | null = null;
    const lineBreakAtOrBefore = (position: number): number => {
        breaks ??= lineBreakOpportunities(text);
        if (position === 0 || breaks[position]) return position;
        let previous = position - 1;
        while (previous > 0 && !breaks[previous]) previous--;
        return previous;
    };

    let xPos = 0;
    let firstChar = 0;
    let needsIndent = indentToCome;
    let hasNewline = false;
    for (let index = 0; index < text.length;) {
        const c = text[index];
        // a continued line does not start with the spaces its break landed in
        if (xPos === 0 && !isNewline && output.length > 0 && c === ' ') {
            firstChar = ++index;
            continue;
        }
        if (c === '\n') {
            hasNewline = true;
            output.push({ isNewline, needsIndent, first: firstChar, last: index });
            firstChar = ++index;
            isNewline = true;
            startsIndented = false;
            needsIndent = false;
            xPos = 0;
            continue;
        }
        let next = index + 1;
        let charWidth = 1;
        if (cellEnd) {
            // A break inside a grapheme resumes there, as Qt's grapheme finder
            // does after setPosition(): up to the next boundary, measured by the
            // character it starts on.
            next = cellEnd[index];
            if (next < 0) {
                next = index + 1;
                while (next < text.length && cellEnd[next] < 0) next++;
            }
            charWidth = clusterWidth(text.slice(index, next));
        }
        const indentationHere = isNewline ? indent : hangingIndent;
        if (xPos + charWidth > maxWidth - (needsIndent ? indentationHere : 0)) {
            if (isNewline && !startsIndented) needsIndent = true;
            // Any space will do as a break, unlike the indirect break UAX #14
            // only allows after the last of a run of them.
            const firstNonIndentChar = firstChar + (needsIndent ? 0 : indentationHere);
            if (c !== ' ') {
                const wrapPoint = lineBreakAtOrBefore(index);
                if (wrapPoint > firstNonIndentChar) index = wrapPoint;
            }
            if (index <= firstChar) {
                // no room for even one grapheme: keep one on the line, or the
                // scan would never move on
                index = next > firstChar ? next : firstChar + 1;
            }
            output.push({ isNewline, needsIndent, first: firstChar, last: index });
            isNewline = false;
            needsIndent = true;
            xPos = 0;
            firstChar = index;
            continue;
        }
        xPos += charWidth;
        index = next;
    }
    // A line that already fits is not broken to make room for the indent, so
    // one read back out of the buffer, indent and all, echoes back unchanged.
    // Trailing spaces don't count: a break drops them.
    if (!hasNewline && output.length > 0) {
        let textEnd = text.length;
        while (textEnd > 0 && text[textEnd - 1] === ' ') textEnd--;
        let width = 0;
        if (!cellEnd) {
            width = textEnd;
        } else {
            for (let position = 0; position < textEnd && width <= maxWidth;) {
                let next = cellEnd[position];
                if (next < 0) {
                    next = position + 1;
                    while (next < text.length && cellEnd[next] < 0) next++;
                }
                width += clusterWidth(text.slice(position, next));
                position = next;
            }
        }
        if (width <= maxWidth) return [];
    }
    if (output.length > 0) output.push({ isNewline, needsIndent: !isNewline, first: firstChar, last: text.length });
    return output;
}
