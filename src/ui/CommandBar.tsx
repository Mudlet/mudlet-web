import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Input } from './components';
import { useConnectionId, useProfileField } from '../storage';
import { useIsMobile, useIsTouch } from '../hooks/useViewportMode';
import { useCommandHistory } from './useCommandHistory';
import { matchHistory, type Match } from './commandHistory';
import { TabCompletionCycle, tabCompletionPool } from './tabCompletion';
import { flushScreenReaderLines } from './output/ScreenReaderLog';
import { COMMAND_INPUT_ID } from './landmarks';
import type { CmdLineMenuEntry, CmdLineMenuRegistry } from './CmdLineMenuRegistry';
import { cmdLinePlainText } from './cmdline/plainText';

/**
 * Desktop's password box is still TCommandLine, a multi-line text edit that
 * only masks what it shows: a pasted `pw1\npw2` or a Shift+Enter keeps its
 * line break and Enter sends each line (#375). A masked <input> is the only
 * way to mask here that every browser supports and that password managers and
 * screen readers treat as a password, but it strips line feeds from its value.
 * So the field shows each line feed as this private-use character — masked
 * like any other, one UTF-16 unit, so carets line up — and its edits map back.
 */
const PASSWORD_LF = '\uE000';
const toPasswordField = (text: string) => text.replace(/\n/g, PASSWORD_LF);
const fromPasswordField = (text: string) => text.replace(/\uE000/g, '\n');

/** The live region holds exactly one announcement. Keeping only the newest means
 *  the default `aria-atomic` of role="status" reads that one word and nothing
 *  else, so the announcement does not depend on `aria-atomic="false"` being
 *  honoured — and replacing the node is still the DOM addition that triggers it. */
const ANNOUNCE_HISTORY = 1;

const HINT_ID = 'mudlet-cmdline-hint';

interface CommandBarProps {
    command: string;
    onCommandChange: (command: string) => void;
    passwordMode?: boolean;
    commandInputRef: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
    onSubmit: () => void;
    cmdLineMenu: CmdLineMenuRegistry;
    /** The main command line's addCmdLineSuggestion words: Tab completes to
     *  them as well as to the buffer's, and the history ghost offers them. */
    suggestions?: string[];
    /** Words Mudlet's addCmdLineBlacklist API has taken out of Tab completion,
     *  whether they came from the buffer or from `suggestions`. */
    blacklist?: string[];
    /** Mudlet's per-command-line setSaveCommandHistory. False keeps the history
     *  for this session but stops persisting it. */
    saveHistory?: boolean;
    /** The main console's last lines, oldest first, read at each Tab — what
     *  TCommandLine::handleTabCompletion completes from besides `suggestions`. */
    completionLines?: () => readonly string[];
    /** setCmdLinePlaceholder's hint for the main command line; undefined
     *  keeps the bar's own prompt, "" shows none. */
    placeholder?: string;
}

export function CommandBar({ command, onCommandChange, passwordMode, commandInputRef, onSubmit, cmdLineMenu, suggestions, blacklist, saveHistory, completionLines, placeholder }: CommandBarProps) {
    const [menu, setMenu] = useState<{ x: number; y: number; items: CmdLineMenuEntry[] } | null>(null);
    const inputBackground = useProfileField('inputBackground');
    const inputForeground = useProfileField('inputForeground');
    // Mudlet's "Highlight history" (on by default — XMLimport reads it with
    // readDefaultTrueBool) and "Disable password masking" (off by default).
    const highlightHistory = useProfileField('highlightHistory') ?? true;
    const disablePasswordMasking = useProfileField('disablePasswordMasking') ?? false;
    // Mudlet's "Auto clear the input line after you sent text" (off by
    // default) — decides where history traversal resumes after a send.
    const autoClearInput = useProfileField('autoClearInput') === true;
    const spellCheckInput = useProfileField('spellCheckInput') ?? false;
    const inputStyle = (inputBackground || inputForeground) ? {
        ...(inputBackground ? { background: inputBackground } : {}),
        ...(inputForeground ? { color: inputForeground } : {}),
    } : undefined;

    // Mudlet's `commandLineHistorySaveSize` (per-profile config bag) caps how many
    // entries are persisted. Unset / invalid → the default save size.
    const config = useProfileField('config');
    const rawSaveSize = config?.commandLineHistorySaveSize;
    const historySaveSize = typeof rawSaveSize === 'number' && Number.isFinite(rawSaveSize) && rawSaveSize >= 0
        ? rawSaveSize
        : undefined;
    const connectionId = useConnectionId();
    const { history, add: pushHistory } = useCommandHistory(connectionId, historySaveSize, saveHistory !== false);

    // -1 = "draft" slot (the user's pre-traversal text); otherwise an index
    // into the MRU `history` array.
    const [cursor, setCursor] = useState(-1);
    const draftRef = useRef(command);
    const isComposingRef = useRef(false);

    // Last value we know is in `command`. Lets us distinguish edits coming
    // *through* this component (typing / traversal / Tab) from external
    // updates fired via script.setcmd / script.appendcmd, which need to reset
    // the traversal cursor and re-arm the draft.
    const lastValueRef = useRef(command);

    // After traversal or Tab, we want the caret pinned at end after the value
    // re-renders. Set inside the keydown handler, applied in useLayoutEffect.
    // false = nothing pending; 'end' = park the caret at the end; 'history' =
    // the value came from a history recall, which "Highlight history" selects.
    const pendingCaretEndRef = useRef<false | 'end' | 'history'>(false);

    // Explicit caret position to restore after a re-render (e.g. inserting a
    // newline mid-text via Ctrl/Shift+Enter). Takes precedence over the
    // pin-to-end behaviour above.
    const pendingCaretPosRef = useRef<number | null>(null);

    // A selection to restore after a re-render: the completed tail of a history
    // prefix search, selected so the next Up/Down (or keystroke) replaces it.
    const pendingSelectionRef = useRef<[number, number] | null>(null);

    // Desktop's mAutoCompletionCount: the history index the last prefix search
    // landed on, -1 when none is in progress. See completeFromHistory.
    const autoCompleteRef = useRef(-1);

    // The Tab completion in progress (desktop's mTabCompletionTyped/Count). It
    // notices on its own when the box no longer holds what it last wrote.
    const cycleRef = useRef(new TabCompletionCycle());
    const resetCycle = () => { cycleRef.current.reset(); };

    const [ghostHidden, setGhostHidden] = useState(false);

    // Tab completion and history recall rewrite the box without moving focus, so
    // a screen reader says nothing at all — the user presses Tab and has no idea
    // what landed. Desktop Mudlet announces both (mudlet::self()->announce, at
    // TCommandLine.cpp:1132 for the completion proposal and :1212 for a history
    // move); this is the browser equivalent. Appending a node, rather than
    // setting text, is what makes a repeat of the same word announce again.
    const announceRef = useRef<HTMLDivElement>(null);
    const announce = (text: string) => {
        const region = announceRef.current;
        if (region && text) flushScreenReaderLines(region, [text], ANNOUNCE_HISTORY);
    };

    const isMobile = useIsMobile();
    const isTouch = useIsTouch();

    // Suggestions (from Mudlet's addCmdLineSuggestion) come before history so
    // they outrank older entries when prefix kinds tie. Dedup is case-insensitive
    // — typing the same word in either source shouldn't produce a duplicate row.
    const candidates = useMemo<string[]>(() => {
        if (!suggestions || suggestions.length === 0) return history;
        const seen = new Set<string>();
        const out: string[] = [];
        for (const s of suggestions) {
            const k = s.toLowerCase();
            if (!seen.has(k)) { seen.add(k); out.push(s); }
        }
        for (const h of history) {
            const k = h.toLowerCase();
            if (!seen.has(k)) { seen.add(k); out.push(h); }
        }
        return out;
    }, [suggestions, history]);

    const matches = useMemo<Match[]>(
        () => (passwordMode ? [] : matchHistory(command, candidates)),
        [command, candidates, passwordMode],
    );

    const ghostText = useMemo(() => {
        // No inline ghost while composing a multi-line command — the overlay is
        // a single centred line and would render against the wrong row. On mobile
        // the floating history suggestion is unwanted noise behind the text.
        if (passwordMode || ghostHidden || isMobile || matches.length === 0 || command.includes('\n')) return '';
        const top = matches[0];
        // Only a true prefix match produces a visible inline ghost — anything
        // else would shift the displayed glyph and look like a glitch.
        if (top.kind !== 'prefix-start') return '';
        return top.item.slice(command.length);
    }, [matches, command, ghostHidden, passwordMode, isMobile]);

    // External `command` updates (script.setcmd / appendcmd / clearcmd) snap
    // us back to the draft slot and re-arm the ghost.
    useEffect(() => {
        if (command === lastValueRef.current) return;
        lastValueRef.current = command;
        draftRef.current = command;
        setCursor(-1);
        setGhostHidden(false);
        cycleRef.current.reset();
        autoCompleteRef.current = -1;
    }, [command]);

    useLayoutEffect(() => {
        const el = commandInputRef.current;
        if (pendingSelectionRef.current !== null) {
            const [from, to] = pendingSelectionRef.current;
            pendingSelectionRef.current = null;
            if (el) el.setSelectionRange(from, to);
            return;
        }
        if (pendingCaretPosRef.current !== null) {
            const pos = pendingCaretPosRef.current;
            pendingCaretPosRef.current = null;
            if (el) el.setSelectionRange(pos, pos);
            return;
        }
        if (!pendingCaretEndRef.current) return;
        const fromHistory = pendingCaretEndRef.current === 'history';
        pendingCaretEndRef.current = false;
        if (!el) return;
        const len = el.value.length;
        // Mudlet's "Highlight history": a command recalled with Up/Down comes
        // back selected, so the next keystroke replaces it instead of appending
        // to it. Only for history — a caret parked at the end after an ordinary
        // edit must stay a caret.
        if (fromHistory && highlightHistory) el.setSelectionRange(0, len);
        else el.setSelectionRange(len, len);
    });

    // Auto-grow the multi-line command box to fit its content (up to the CSS
    // max-height, beyond which it scrolls). Reset to 'auto' first so it can
    // shrink back when lines are removed. The masked password <input>
    // is left untouched.
    //
    // The field is `box-sizing: border-box`, but `scrollHeight` excludes the
    // border — so setting height = scrollHeight leaves the border eating into the
    // content box, overflowing by the border width and showing a spurious
    // scrollbar even on a single line. Add the vertical border back so the box
    // fits its content exactly.
    useLayoutEffect(() => {
        const el = commandInputRef.current;
        if (!el || el.tagName !== 'TEXTAREA') return;
        el.style.height = 'auto';
        const cs = getComputedStyle(el);
        const borderY = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
        el.style.height = `${el.scrollHeight + borderY}px`;
    }, [command, commandInputRef]);

    // Focus on mount and whenever the element swaps between the command
    // <textarea> and the password <input> (mode toggle), so the user can keep
    // typing without re-clicking the box.
    //
    // Not on a touch phone. Focus there summons the on-screen keyboard, which eats
    // half the screen — so the client would open, and every password prompt
    // would re-open, with the game hidden behind a keyboard nobody asked for.
    // The player taps the box when they actually mean to type (see the matching
    // opt-out in StickyOutputPanel, and the blur-on-send in `submit` below).
    //
    // Only when the focus was ours to give back, though. The swap leaves focus
    // on the page body when the old element held it; anywhere else — a script's
    // command line, a dialog — the player is typing there, and a password prompt
    // must not drag them out of it: their next line went to the game as a raw
    // command instead of to the command line's action (#342). Desktop's
    // setEchoSuppression never moves focus at all.
    useEffect(() => {
        if (isMobile && isTouch) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== commandInputRef.current) return;
        commandInputRef.current?.focus();
    }, [commandInputRef, passwordMode, isMobile, isTouch]);

    useEffect(() => {
        if (!menu) return;
        const onDown = (e: MouseEvent) => {
            const root = document.getElementById('mudlet-cmdline-menu');
            if (root && !root.contains(e.target as Node)) setMenu(null);
        };
        const onClose = () => setMenu(null);
        document.addEventListener('mousedown', onDown);
        window.addEventListener('resize', onClose);
        window.addEventListener('blur', onClose);
        return () => {
            document.removeEventListener('mousedown', onDown);
            window.removeEventListener('resize', onClose);
            window.removeEventListener('blur', onClose);
        };
    }, [menu]);

    const setValue = (val: string) => {
        lastValueRef.current = val;
        onCommandChange(val);
    };

    // The masked field is the only one that can't hold a line feed.
    const maskedPassword = !!passwordMode && !disablePasswordMasking;

    const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const val = maskedPassword ? fromPasswordField(e.target.value) : e.target.value;
        draftRef.current = val;
        setCursor(-1);
        setGhostHidden(false);
        resetCycle();
        autoCompleteRef.current = -1;
        setValue(val);
    };

    const submit = () => {
        if (isComposingRef.current) return;
        // Empty Enter is still sent — many MUDs treat a bare newline as a
        // meaningful command (continue prompts, "look" repeats). Just don't
        // record blanks in history.
        const recorded = command !== '' && !passwordMode;
        // History holds what was sent: the box's plain text (#375).
        if (recorded) pushHistory(cmdLinePlainText(command));
        // TCommandLine::enterCommand: a box that is not cleared after sending
        // leaves the history position ON the command just sent (it is the
        // newest entry and still in the box), so the first Up goes to the one
        // before it rather than recalling the same command again, and Down
        // steps off it to an empty line (#336). A cleared box, or a command
        // that never reached history, starts from the empty draft slot.
        draftRef.current = '';
        setCursor(recorded && !autoClearInput ? 0 : -1);
        setGhostHidden(false);
        resetCycle();
        autoCompleteRef.current = -1;
        onSubmit();
        // Hand the screen back after each command on a phone: keeping focus
        // keeps the on-screen keyboard up over the output, so the player never
        // sees the reply to what they just sent. Desktop keeps focus — there is
        // nothing covering anything, and re-clicking between commands would be
        // absurd.
        //
        // Both halves are load-bearing. The keyboard is what covers the output,
        // and a keyboard is a property of the device rather than of the
        // container's width: mudlet.org embeds this client in a 563px frame,
        // which is under the phone breakpoint on a 2560px screen and has
        // nothing to hide behind. Width alone would blur the caret after every
        // command for every desktop visitor to the front page.
        if (isMobile && isTouch) commandInputRef.current?.blur();
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        submit();
    };

    // Replace the selection with `text` and put the caret after it.
    const insertAtCaret = (text: string) => {
        const el = commandInputRef.current;
        const start = el?.selectionStart ?? command.length;
        const end = el?.selectionEnd ?? command.length;
        const next = command.slice(0, start) + text + command.slice(end);
        draftRef.current = next;
        setCursor(-1);
        setGhostHidden(true);
        resetCycle();
        pendingCaretPosRef.current = start + text.length;
        setValue(next);
    };

    // Insert a newline at the caret. Mudlet binds Shift+Enter to this so the user
    // can stage several commands in the box; a plain Enter then sends each line
    // (split downstream in handleSend).
    const insertNewlineAtCaret = () => insertAtCaret('\n');

    // A paste with line breaks into the masked password field, which would
    // drop them (see PASSWORD_LF): put it in ourselves, line feeds kept, CRLF
    // and a lone CR read as one, as the <textarea> does. Anything else is the
    // browser's own paste.
    const handlePasswordPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
        const text = e.clipboardData.getData('text/plain');
        if (!/[\r\n]/.test(text)) return;
        e.preventDefault();
        insertAtCaret(text.replace(/\r\n?/g, '\n'));
    };

    // TCommandLine::handleTabCompletion: Tab (`dir` 1) or Shift+Tab (-1)
    // completes the word at the end of the line from the main console's last
    // 500 lines and the suggestions, less the blacklist — see tabCompletion.ts
    // for the rules (#342). Returns false when there was nothing to complete.
    const tabComplete = (dir: 1 | -1): boolean => {
        const step = cycleRef.current.step(command, dir,
            () => tabCompletionPool(completionLines?.() ?? [], suggestions ?? [], blacklist ?? []));
        if (!step) return false;
        draftRef.current = step.text;
        setCursor(-1);
        pendingCaretEndRef.current = 'end';
        setValue(step.text);
        // Mudlet announces the proposal alone, not the whole rewritten line.
        announce(step.proposal);
        return true;
    };

    const traverseTo = (newCursor: number) => {
        resetCycle();
        if (newCursor === -1) {
            setCursor(-1);
            pendingCaretEndRef.current = 'end';
            setValue(draftRef.current);
            announce(draftRef.current);
        } else {
            setCursor(newCursor);
            pendingCaretEndRef.current = 'history';
            setValue(history[newCursor]);
            announce(history[newCursor]);
        }
    };

    /**
     * Desktop's history prefix search — `TCommandLine::historyMove` hands off to
     * `handleAutoCompletion` when "Highlight history" is on and the line holds
     * typed text rather than a whole-line selection. The text before any
     * selected tail is the prefix; Up steps to the next older history entry
     * that starts with it, Down back towards newer ones, and the completed tail
     * comes back selected so the next press (or keystroke) replaces it. Running
     * out of matches leaves just the prefix. Returns false when the press is a
     * plain history step instead.
     */
    const completeFromHistory = (shift: 1 | -1): boolean => {
        const el = commandInputRef.current;
        if (!el || !highlightHistory || passwordMode) return false;
        const value = el.value;
        if (value === '' || value.includes('\n')) return false;
        const start = el.selectionStart ?? value.length;
        const end = el.selectionEnd ?? value.length;
        if (start === 0 && end === value.length) return false;
        if (history.length === 0) return false;
        const prefix = end === value.length ? value.slice(0, start) : value;
        resetCycle();
        const show = (next: string) => {
            draftRef.current = next;
            // An unchanged value doesn't re-render, so the layout effect would
            // never pick the selection up — set it here instead.
            if (next === value) el.setSelectionRange(prefix.length, next.length);
            else pendingSelectionRef.current = [prefix.length, next.length];
            setValue(next);
            announce(next);
        };
        const from = Math.min(Math.max(autoCompleteRef.current + shift, 0), history.length - 1);
        for (let i = from; i < history.length; i++) {
            if (!history[i].startsWith(prefix)) continue;
            autoCompleteRef.current = i;
            show(history[i]);
            return true;
        }
        autoCompleteRef.current = -1;
        show(prefix);
        return true;
    };

    /**
     * TCommandLine::historyMove: Down on the draft slot — not walking history,
     * no prefix search under way — with text in the box files that text in
     * history and clears the line, so a half-typed command can be put aside
     * and recalled with Up later (#336). Even with an empty history, and
     * never for a password. In a multi-line draft only from the last row;
     * above it Down still moves the caret. Returns false when it did nothing.
     */
    const stashDraft = (): boolean => {
        const el = commandInputRef.current;
        if (!el || passwordMode || cursor !== -1 || autoCompleteRef.current !== -1) return false;
        const value = el.value;
        if (value === '') return false;
        if (value.indexOf('\n', el.selectionEnd ?? value.length) !== -1) return false;
        pushHistory(cmdLinePlainText(value));
        resetCycle();
        draftRef.current = '';
        pendingCaretEndRef.current = 'end';
        setValue('');
        return true;
    };

    const qualifiesForTraversal = (dir: 'up' | 'down'): boolean => {
        const el = commandInputRef.current;
        if (!el) return false;
        const value = el.value;
        const len = value.length;
        if (len === 0) return true;
        const s = el.selectionStart ?? 0;
        const e = el.selectionEnd ?? 0;
        // In a multi-line command Up/Down navigate between rows; only hand off to
        // history once the caret sits on the boundary row in the press direction.
        if (dir === 'up' && value.lastIndexOf('\n', s - 1) !== -1) return false;
        if (dir === 'down' && value.indexOf('\n', e) !== -1) return false;
        if (s === 0 && e === len) return true;  // full selection
        if (s === 0 && e === 0) return true;    // caret at start
        if (s === len && e === len) return true; // caret at end
        return false;
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (isComposingRef.current || e.nativeEvent.isComposing) return;

        if (e.key === 'Escape') {
            // TCommandLine::event: a plain Escape leaves Tab completion and
            // history browsing and selects the whole line, so whatever is
            // typed next replaces it (#342). It also puts the ghost away.
            if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
            e.preventDefault();
            resetCycle();
            autoCompleteRef.current = -1;
            if (cursor !== -1) {
                draftRef.current = command;
                setCursor(-1);
            }
            setGhostHidden(true);
            commandInputRef.current?.select();
            return;
        }

        if (e.key === 'Enter') {
            // TCommandLine::event: a plain Enter sends; Ctrl(/Cmd)+Enter is
            // clearSplit (OutputArea's capture-phase handler does that while
            // the split is up) and otherwise does nothing; any other modified
            // Enter a keybinding didn't claim (ProfileSession offers it first)
            // stages a newline, as the text edit underneath does on desktop,
            // so several commands can be composed at once — in a password box
            // too, which is the same text edit, only masked (#375).
            // preventDefault so the textarea never inserts its own.
            e.preventDefault();
            const ctrl = e.ctrlKey || e.metaKey;
            if (ctrl && !e.shiftKey && !e.altKey) return;
            if (ctrl || e.shiftKey || e.altKey) {
                insertNewlineAtCaret();
            } else {
                submit();
            }
            return;
        }

        if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey && !passwordMode) {
            // Nothing to complete — empty box or trailing whitespace. Desktop
            // swallows this Tab anyway (TCommandLine.cpp:293-329) because a
            // native window has nowhere else for focus to go; in a browser it is
            // the documented way out of the command line, and swallowing a key
            // that does nothing is exactly what WCAG 2.1.2 objects to. See the
            // hint span below, which tells a screen-reader user it is there.
            if (command === '' || /\s$/.test(command)) return;
            // From here on Tab belongs to the command line, completion or not,
            // as on desktop. Letting a Tab with no match move focus away sent
            // the player's next keystrokes somewhere else, and their typing
            // was lost (#188). The empty box and a trailing space above stay
            // the way out. Command history is not a source:
            // TCommandLine::handleTabCompletion completes only from the buffer
            // and the suggestions, so a Tab never recalls an old command.
            e.preventDefault();
            tabComplete(e.shiftKey ? -1 : 1);
            return;
        }

        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            // Only a plain arrow walks history. Ctrl+Up/Down just moves the
            // caret on desktop (TCommandLine::event), and any other modifier is
            // a keybinding's or the textarea's.
            if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
            if (e.key === 'ArrowDown' && stashDraft()) {
                e.preventDefault();
                return;
            }
            if (completeFromHistory(e.key === 'ArrowUp' ? 1 : -1)) {
                e.preventDefault();
                return;
            }
            if (!qualifiesForTraversal(e.key === 'ArrowUp' ? 'up' : 'down')) return;
            if (history.length === 0 && cursor === -1) return;

            if (e.key === 'ArrowUp') {
                if (cursor === -1) draftRef.current = command;
                const next = Math.min(cursor + 1, history.length - 1);
                if (next !== cursor) {
                    e.preventDefault();
                    traverseTo(next);
                } else if (history.length > 0) {
                    // At the oldest entry already — still consume the keypress
                    // so caret doesn't jump unexpectedly.
                    e.preventDefault();
                }
            } else {
                if (cursor === -1) return; // already on draft; let native do nothing
                e.preventDefault();
                traverseTo(cursor - 1);
            }
        }
    };

    const handleCompositionStart = () => { isComposingRef.current = true; };
    const handleCompositionEnd = () => { isComposingRef.current = false; };

    const handleContextMenu = (e: React.MouseEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const items = cmdLineMenu.list();
        if (items.length === 0) return;
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY, items });
    };

    return (
        <form className="command-bar" onSubmit={handleSubmit}>
            <div className="command-input-wrap">
                <span className="prompt" aria-hidden="true">&gt;</span>

                {ghostText && (
                    <div className="command-ghost" aria-hidden="true">
                        <span className="command-ghost__shadow">{command}</span>
                        <span className="command-ghost__suffix">{ghostText}</span>
                    </div>
                )}

                {maskedPassword ? (
                    <Input
                        ref={commandInputRef as React.RefObject<HTMLInputElement>}
                        id={COMMAND_INPUT_ID}
                        className="command-input"
                        type="password"
                        // Line feeds shown as PASSWORD_LF, which a masked
                        // <input> keeps and handleChange maps back.
                        value={toPasswordField(command)}
                        onChange={handleChange}
                        onPaste={handlePasswordPaste}
                        onKeyDown={handleKeyDown}
                        onCompositionStart={handleCompositionStart}
                        onCompositionEnd={handleCompositionEnd}
                        onContextMenu={handleContextMenu}
                        placeholder="Enter password…"
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        aria-label="Command input"
                        style={inputStyle}
                    />
                ) : (
                    // A <textarea> (not <input>) so Ctrl/Shift+Enter can stage
                    // multiple lines. rows=1 keeps it single-line until the user
                    // adds a newline; the auto-grow effect resizes it to fit.
                    // Also a password prompt's box under Mudlet's "Disable
                    // password masking" — readable, for a player who would
                    // rather see a typo than retype a long passphrase, and
                    // still without history or ghost completion.
                    <textarea
                        ref={commandInputRef as React.RefObject<HTMLTextAreaElement>}
                        id={COMMAND_INPUT_ID}
                        className="command-input command-input--multiline input"
                        rows={1}
                        value={command}
                        onChange={handleChange}
                        onKeyDown={handleKeyDown}
                        onCompositionStart={handleCompositionStart}
                        onCompositionEnd={handleCompositionEnd}
                        onContextMenu={handleContextMenu}
                        placeholder={passwordMode ? 'Enter password…' : (placeholder ?? 'Enter command…')}
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        // The browser's spellchecker is the only one available
                        // here, and it is off by default: a command line is
                        // full of words no dictionary has. The password field
                        // above never gets it, whatever this says.
                        spellCheck={spellCheckInput && !passwordMode}
                        aria-label="Command input"
                        aria-describedby={HINT_ID}
                        style={inputStyle}
                    />
                )}
            </div>

            {/* Read out once when focus arrives, so the Tab behaviour and the way
                back out of the box are discoverable without sighted trial and
                error (WCAG 2.1.2). */}
            <span id={HINT_ID} className="sr-only">
                Tab completes the word you are typing; press it again to cycle.
                On an empty line, or after a space, Tab moves on to the next control.
                Up and Down recall earlier commands.
            </span>

            {/* Announcements for the edits Tab and Up/Down make in place. */}
            <div
                ref={announceRef}
                className="sr-only"
                role="status"
                aria-live="polite"
                aria-relevant="additions"
            />

            <Button
                variant="secondary"
                type="submit"
            >
                Send
            </Button>

            {menu && (
                <div
                    id="mudlet-cmdline-menu"
                    className="map-context-menu"
                    style={{ position: 'fixed', left: menu.x, top: menu.y, zIndex: 'var(--z-popup)' }}
                    onContextMenu={(e) => e.preventDefault()}
                >
                    {menu.items.map(item => (
                        <div
                            key={item.uniqueName}
                            className="map-context-menu-item"
                            onMouseDown={(e) => {
                                e.stopPropagation();
                                cmdLineMenu.dispatch(item.uniqueName, command);
                                setMenu(null);
                            }}
                        >
                            <span className="map-context-menu-label">{item.displayName}</span>
                        </div>
                    ))}
                </div>
            )}
        </form>
    );
}
