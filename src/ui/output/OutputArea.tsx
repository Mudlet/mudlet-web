import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type React from 'react';
import type { MudSession } from '../../mud/MudSession';
import { useStickyOutput, DEFAULT_STICKY_LINES } from '../../hooks/useOutput';
import { useAppStore, useProfileField, useConnectionId } from '../../storage';
import { StickyOutputPanel } from './StickyOutputPanel';
import { OutputSearchBar } from './OutputSearchBar';
import { searchStepDirection } from './outputSearch';
import { matchClearSplitKey, matchPageScrollKey } from './clearSplit';
import { claimShortcutKeys } from '../../hooks/useKeyboardShortcuts';
import type { OutputMenuExtraItem } from './OutputContextMenu';
import type { SelectionBounds } from './outputCopy';
import { mouseEventMenuItems } from '../MouseEventRegistry';
import { ScreenReaderLog } from './ScreenReaderLog';
import { CaretReviewPanel } from './CaretReviewPanel';
import { LabelOverlay } from '../labels/LabelOverlay';
import { CommandLineOverlay } from '../cmdline/CommandLineOverlay';
import { ScrollBoxOverlay } from '../scrollbox/ScrollBoxOverlay';
import { backgroundImageStyle } from './backgroundImageStyle';
import { usePackageUi } from '../PackageUiContext';
import { trimSelectionForDoubleClick } from './wordSelection';
import { MAIN_OUTPUT_ID } from '../landmarks';

interface OutputAreaProps {
    session: MudSession;
    stickyLines?: number;
    commandInputRef?: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
    /** Extra insets claimed by edge-aligned MXP `<FRAME>`s, on top of the
     *  profile's setBorder* sizes. Mudlet keeps the two apart the same way
     *  (Host::mUserBorders + mMxpBorders) so a server layout and a script never
     *  clobber each other's borders. */
    mxpBorders?: { top: number; right: number; bottom: number; left: number };
}

const NO_MXP_BORDERS = { top: 0, right: 0, bottom: 0, left: 0 };

export function OutputArea({ session, stickyLines = DEFAULT_STICKY_LINES, commandInputRef, mxpBorders = NO_MXP_BORDERS }: OutputAreaProps) {
    const connectionId = useConnectionId();
    const connectionName = useAppStore(s => s.connections.find(c => c.id === connectionId)?.name);
    const outputBackgroundString = useProfileField('outputBackground');
    const outputBackgroundColor = useProfileField('outputBackgroundColor');
    const outputBackgroundImage = useProfileField('outputBackgroundImage');
    const outputBackground = outputBackgroundColor
        ? `rgba(${outputBackgroundColor.r}, ${outputBackgroundColor.g}, ${outputBackgroundColor.b}, ${outputBackgroundColor.a / 255})`
        : outputBackgroundString;
    const packageUi = usePackageUi();
    const outputBackgroundExtra = packageUi?.hiddenLook('backgroundImage')
        ? undefined
        : backgroundImageStyle(outputBackgroundImage) ?? undefined;
    const outputForeground = useProfileField('outputForeground');
    const showTimestamps = useProfileField('showTimestamps');
    const doubleClickIgnore = useProfileField('doubleClickIgnore') ?? '';
    const fontSize = useProfileField('fontSize');
    const wrapAt = useProfileField('outputWrapAt');
    const wrapIndent = useProfileField('outputWrapIndent');
    const wrapHangingIndent = useProfileField('outputWrapHangingIndent');
    const storedBorders = useProfileField('outputBorders');
    const borders = packageUi ? packageUi.drawnBorders(storedBorders) : storedBorders;
    const borderColor = useProfileField('outputBorderColor');
    const patchConnectionProfile = useAppStore(s => s.patchConnectionProfile);
    // Mudlet's f3SearchEnabled — the accessibility mode for buffer search. See
    // the F3 effect below and OutputSearchBar's `a11ySearch` prop.
    const config = useProfileField('config');
    const a11ySearch = (config?.f3SearchEnabled as boolean | undefined) ?? false;

    const { outputRef, sentinelRef, stickyAreaRef, isSplitView, scrollToBottom, controls } =
        useStickyOutput(session.events, { stickyLines, showTimestamps });
    const viewportRef = useRef<HTMLDivElement>(null);
    const overlayHostRef = useRef<HTMLDivElement>(null);
    const [searchOpen, setSearchOpen] = useState(false);
    // Bumped on every Ctrl+F so a second press re-focuses and re-seeds the
    // already-open bar instead of being a no-op.
    const [searchFocusNonce, setSearchFocusNonce] = useState(0);
    // Whether that open moves focus into the find box. Ctrl+F does; F3 under
    // f3SearchEnabled does not — desktop's search box sits in the toolbar and
    // F3 drives it from wherever focus is, so typing still reaches the command
    // line (mudlet-web#379).
    const [searchTakesFocus, setSearchTakesFocus] = useState(true);

    // The split-view panel shows cloned lines, so search highlights only appear
    // there if it is rebuilt from the freshly marked originals. No-op when the
    // player is scrolled to the bottom and the panel is hidden.
    const isSplitViewRef = useRef(isSplitView);
    isSplitViewRef.current = isSplitView;
    const refreshSticky = useCallback(() => {
        if (isSplitViewRef.current) controls?.populateStickyArea();
    }, [controls]);

    const openSearch = useCallback((takeFocus = true) => {
        setSearchOpen(true);
        setSearchTakesFocus(takeFocus);
        setSearchFocusNonce(n => n + 1);
    }, []);

    // Ctrl/Cmd+F opens the find bar. Capture phase, like the quick-open palette
    // in ProfileSession, so it wins over the browser's own find. Skipped while
    // typing in a textarea or code editor, which own their own find.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
            // Match the physical key as well as the character. On a non-Latin
            // layout (Cyrillic, Greek) Ctrl+F reports `key` as that layout's
            // letter, and synthetic events may carry no `key` at all — either
            // way `code` still identifies the F key, so a layout switch does
            // not silently hand the shortcut back to the browser's own find.
            if (e.code !== 'KeyF' && e.key !== 'f' && e.key !== 'F') return;
            const target = e.target as HTMLElement | null;
            // The command line is itself a textarea and holds focus almost all
            // the time, so "focus is in a textarea" cannot mean "leave Ctrl+F
            // alone" — that hands the shortcut straight back to the browser.
            // Only a real code editor (the Lua script editor, contentEditable)
            // or some other textarea keeps it.
            if (target?.isContentEditable) return;
            if (target instanceof HTMLTextAreaElement && !target.classList.contains('command-input')) return;
            // The script editor's find bar is a plain <input> inside the
            // CodeMirror wrapper, so neither test above catches it — without
            // this, Ctrl+F from inside that bar would open the console search.
            if (target?.closest('.cm-editor')) return;
            e.preventDefault();
            e.stopPropagation();
            openSearch();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
    }, [openSearch]);

    // Mudlet binds Ctrl+Return in the command line to TConsole::clearSplit —
    // it drops the split view and jumps back to the tail. Only while the split
    // is actually up; at the tail the command bar swallows Ctrl+Enter itself.
    // Capture phase so it beats the command bar's own Enter handling.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (!isSplitViewRef.current || !matchClearSplitKey(e)) return;
            e.preventDefault();
            e.stopPropagation();
            scrollToBottom();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
    }, [scrollToBottom]);

    // PageUp / PageDown in the command line page the main console up and down
    // (TCommandLine::event) — the textarea would otherwise swallow them moving
    // its own caret. Capture phase, like Ctrl+Return above.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const direction = matchPageScrollKey(e);
            if (!direction) return;
            e.preventDefault();
            session.windows.scrollPage('main', direction);
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
    }, [session]);

    // Mudlet's f3SearchEnabled: F3 / Shift+F3 reach buffer search even when the
    // find bar is closed. Mudlet's search box lives permanently in the console
    // toolbar, so its F3 always has something to drive; ours is a transient
    // overlay, so the key has to summon it first. Once open, the bar owns F3
    // (its own capture-phase handler steps through the results) — hence the
    // early-out on `searchOpenRef`, read through a ref so this listener does not
    // resubscribe on every open/close.
    //
    // With the setting off, F3 still steps an already-open bar; only this
    // bar-closed entry point is gated, so turning the default-false key on adds
    // reach rather than taking a working shortcut away.
    const searchOpenRef = useRef(searchOpen);
    searchOpenRef.current = searchOpen;
    //
    // While the setting is on the search HOLDS F3 / Shift+F3, open or closed:
    // desktop makes them QShortcuts, which Qt resolves before the command line
    // offers the key to the key unit, so a key binding on F3 does not fire
    // (mudlet-web#379). Claimed like a menu accelerator, so the Lua keybinding
    // listener leaves the key to us — and the bar opens without taking focus,
    // so the player's typing and their other bindings keep working.
    useEffect(() => {
        if (!a11ySearch) return;
        const release = claimShortcutKeys(e => searchStepDirection(e) !== null);
        const onKey = (e: KeyboardEvent) => {
            if (searchStepDirection(e) === null) return;
            if (searchOpenRef.current) return;
            e.preventDefault();
            openSearch(false);
        };
        document.addEventListener('keydown', onKey, true);
        return () => {
            release();
            document.removeEventListener('keydown', onKey, true);
        };
    }, [a11ySearch, openSearch]);

    // Mudlet addMouseEvent: custom entries folded into the output right-click
    // menu. Evaluated lazily when the menu opens (the registry can change).
    const getMenuExtraItems = useCallback((selection: SelectionBounds): OutputMenuExtraItem[] =>
        mouseEventMenuItems(session.mouseEvents, 'main', selection), [session]);

    useEffect(() => {
        session.markOutputReady();
        return () => session.markOutputGone();
    }, [session]);

    useEffect(() => {
        session.windows.registerMainOutput(outputRef.current);
        session.windows.registerMainViewport(viewportRef.current);
        session.windows.registerMainOverlayHost(overlayHostRef.current);
        return () => {
            session.windows.registerMainOutput(null);
            session.windows.registerMainViewport(null);
            session.windows.registerMainOverlayHost(null);
        };
    }, [session, outputRef]);

    // NAWS follows the main console's font and timestamp gutter as desktop's
    // does (cTelnet::sendCurrentNAWS reads the screen width in characters and
    // takes the gutter off it). A font change leaves the element's box alone,
    // so no resize observer fires: re-measure the grid once the new size is
    // laid out, and again a frame later in case the face was still loading.
    const outputFontFamily = useProfileField('outputFont')?.family;
    useLayoutEffect(() => {
        session.setTimestampsShown(!!showTimestamps);
    }, [session, showTimestamps]);
    useLayoutEffect(() => {
        session.windows.remeasureMainGrid();
        if (typeof requestAnimationFrame !== 'function') return;
        const frame = requestAnimationFrame(() => session.windows.remeasureMainGrid());
        return () => cancelAnimationFrame(frame);
    }, [session, fontSize, outputFontFamily]);

    // Mudlet setBorderTop/Bottom/Left/Right insets the console; labels still
    // own the full main-viewport so they can be placed in the carved area.
    // MXP frames add their own insets on top, so a server that tiles frames
    // against the edges pushes the console out of their way instead of having
    // them paint over it.
    // A negative border (Profile Preferences offer one, to push the text off the
    // screen) has no padding to stand for, so it insets nothing.
    const inset = (border: number | undefined, mxp: number) => Math.max(0, border ?? 0) + mxp || undefined;
    const contentStyle: React.CSSProperties = {
        paddingTop: inset(borders?.top, mxpBorders.top),
        paddingRight: inset(borders?.right, mxpBorders.right),
        paddingBottom: inset(borders?.bottom, mxpBorders.bottom),
        paddingLeft: inset(borders?.left, mxpBorders.left),
        background: borderColor
            ? `rgba(${borderColor.r}, ${borderColor.g}, ${borderColor.b}, ${borderColor.a / 255})`
            : undefined,
    };

    return (
        <>
            <div
                className="output-area-content"
                ref={viewportRef}
                style={contentStyle}
                // Mudlet's "Stop selecting a word on these characters". The
                // browser has already made its selection by the time this
                // fires; the handler narrows it. No listener at all when the
                // profile names no characters, which is the default.
                onDoubleClick={doubleClickIgnore ? () => trimSelectionForDoubleClick(doubleClickIgnore) : undefined}
            >
                <StickyOutputPanel
                    outputRef={outputRef}
                    sentinelRef={sentinelRef}
                    stickyAreaRef={stickyAreaRef}
                    isSplitView={isSplitView}
                    scrollToBottom={scrollToBottom}
                    background={outputBackground}
                    backgroundExtra={outputBackgroundExtra}
                    foreground={outputForeground}
                    showTimestamps={showTimestamps}
                    onToggleTimestamps={() => connectionId && patchConnectionProfile(connectionId, { showTimestamps: !showTimestamps })}
                    onFind={() => openSearch()}
                    sourceName={connectionName}
                    getMenuExtraItems={getMenuExtraItems}
                    commandInputRef={commandInputRef}
                    regionId={MAIN_OUTPUT_ID}
                    regionLabel={connectionName ? `${connectionName} game output` : 'Game output'}
                    fontSize={fontSize}
                    wrapAt={wrapAt}
                    wrapIndent={wrapIndent}
                    wrapHangingIndent={wrapHangingIndent}
                />
                <CaretReviewPanel session={session} commandInputRef={commandInputRef} />
                {searchOpen && (
                    <OutputSearchBar
                        session={session}
                        outputRef={outputRef}
                        focusNonce={searchFocusNonce}
                        takeFocus={searchTakesFocus}
                        onClose={() => setSearchOpen(false)}
                        refreshSticky={refreshSticky}
                        commandInputRef={commandInputRef}
                        a11ySearch={a11ySearch}
                    />
                )}
            </div>
            <ScreenReaderLog session={session} />
            {/* Establishes a stacking context (see .main-overlay-root in App.css) so
                these widgets' per-instance z-index ordinals (overlayLayerOrder.ts,
                bounded but arbitrary within it) stay contained below floating
                windows and app modals instead of leaking into the root stacking
                context and painting over them. Main-parented nested windows
                (mini-consoles, embedded mapper) are ALSO portaled into this same
                element (registerMainOverlayHost) — NOT a separate sibling — so a
                window's z-index and a label's z-index compete in ONE stacking
                context and the overlayZ ranks actually order them against each
                other. Portaling a window into any other wrapper reintroduces the
                "map paints over every label" bug. */}
            <div className="main-overlay-root" ref={overlayHostRef}>
                <LabelOverlay manager={session.labels} parent="main" />
                <CommandLineOverlay manager={session.cmdLines} parent="main" />
                <ScrollBoxOverlay manager={session.scrollBoxes} labels={session.labels} cmdLines={session.cmdLines} windows={session.windows} parent="main" />
            </div>
        </>
    );
}
