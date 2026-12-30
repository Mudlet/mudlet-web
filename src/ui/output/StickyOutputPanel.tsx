import { useState, useEffect, useRef, useCallback } from 'react';
import type React from 'react';
import { useIsMobile, useIsTouch } from '../../hooks/useViewportMode';
import { OutputContextMenu, type OutputMenuExtraItem } from './OutputContextMenu';
import { restoreFocusAfterLinkClick } from './linkNavigation';
import {
    hasSelectionIn, hasCopyableLines, selectAll, copySelectionText, saveSelection, restoreSelection,
    copySelectionAsHtml, copySelectionAsImage, searchSelectionOnline, selectionText,
    selectionBounds, NO_SELECTION_BOUNDS, type SelectionBounds,
} from './outputCopy';
import { TextAnalyzerModal } from './TextAnalyzerModal';
import { useProfileField } from '../../storage';
import { resolveSearchEngine } from '../../storage/schema';
import { isClearSplitClick, splitUpperPaneHeight } from './clearSplit';
import { clickMadeSelection } from './selectionGesture';
import { monoFontStack } from '../../utils/fontLoader';

const MIN_STICKY_HEIGHT = 40;
/** The drag handle's CSS height: it is drawn over the top of the lower pane,
 *  whose height counts it. */
const SPLIT_HANDLE_PX = 4;

interface StickyOutputPanelProps {
    outputRef: React.RefObject<HTMLDivElement | null>;
    sentinelRef: React.RefObject<HTMLDivElement | null>;
    stickyAreaRef: React.RefObject<HTMLDivElement | null>;
    isSplitView: boolean;
    scrollToBottom: () => void;
    background?: string;
    /** Extra CSS layered on top of `background` — used to add background-image
     *  / border-image properties from Mudlet setBackgroundImage. */
    backgroundExtra?: React.CSSProperties;
    foreground?: string;
    showTimestamps?: boolean;
    onToggleTimestamps?: () => void;
    /** Opens the find bar from the right-click menu — main console only. */
    onFind?: () => void;
    /** What to call this console in a copied HTML document's title — the
     *  profile name for the main console, the window name for a script one. */
    sourceName?: string;
    /** Script-provided right-click entries (Mudlet addMouseEvent), evaluated
     *  lazily when the menu opens since the registry can change. Given the
     *  console's selection as it stood when the menu opened, which is what
     *  the entry's handler is passed. */
    getMenuExtraItems?: (selection: SelectionBounds) => OutputMenuExtraItem[];
    commandInputRef?: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
    /** When set, the scrollback becomes a named, Tab-reachable landmark — an id
     *  a skip link can target, a region role, and an explicit tab stop rather
     *  than Chrome's "focusable scrollable region" behaviour, which the other
     *  browsers do not all provide. Only the main console passes these: a script
     *  window already sits inside its own labelled region (TextPanel), and
     *  nesting a second one there would only add noise to the landmark list. */
    regionId?: string;
    regionLabel?: string;
    className?: string;
    fontSize?: number;
    fontFamily?: string;
    /** Rendered row height in px, overriding the stylesheet line-height. */
    lineHeight?: number;
    wrapAt?: number;
    wrapIndent?: number;
    wrapHangingIndent?: number;
}

export function StickyOutputPanel({
    outputRef, sentinelRef, stickyAreaRef,
    isSplitView, scrollToBottom,
    background, backgroundExtra, foreground, showTimestamps, onToggleTimestamps,
    onFind, sourceName, getMenuExtraItems,
    commandInputRef, regionId, regionLabel,
    className, fontSize, fontFamily, lineHeight, wrapAt, wrapIndent, wrapHangingIndent,
}: StickyOutputPanelProps) {
    const searchEngine = resolveSearchEngine(useProfileField('searchEngine'));
    const textAnalyzerEnabled = useProfileField('enableTextAnalyzer') ?? false;
    const isMobile = useIsMobile();
    const isTouch = useIsTouch();
    // One question, asked in three places (see CommandBar): is there an
    // on-screen keyboard for focus to summon over the output? A narrow
    // container on a desktop - the 563px hero on mudlet.org - is not that.
    const keyboardWouldCover = isMobile && isTouch;
    // The lower pane, handle included, opens at what desktop's split leaves
    // under its upper pane (splitUpperPaneHeight), following the console's
    // height until the player drags the handle; WindowManager counts the rows
    // above it the same way.
    const [consoleHeight, setConsoleHeight] = useState(0);
    const [draggedHeight, setDraggedHeight] = useState<number | null>(null);
    const stickyHeight = draggedHeight ?? Math.max(0, consoleHeight - splitUpperPaneHeight(consoleHeight));
    useEffect(() => {
        const output = outputRef.current;
        if (!output) return;
        setConsoleHeight(output.clientHeight);
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(() => setConsoleHeight(output.clientHeight));
        observer.observe(output);
        return () => observer.disconnect();
    }, [outputRef]);
    const [contextMenu, setContextMenu] =
        useState<{ x: number; y: number; hasSelection: boolean; hasContent: boolean; extraItems: OutputMenuExtraItem[] } | null>(null);
    const stickyOuterRef = useRef<HTMLDivElement>(null);
    // Where the left button went down, so the click that follows can be told
    // apart from the end of a selection drag.
    const pointerDownAt = useRef<{ x: number; y: number } | null>(null);
    // The selection is snapshotted when the menu entry is clicked, not read
    // when the modal renders: opening a dialog moves focus, and focusing
    // anything outside the console drops the selection that is being analysed.
    const [analyzerText, setAnalyzerText] = useState<string | null>(null);

    useEffect(() => {
        const outer = stickyOuterRef.current;
        const output = outputRef.current;
        if (!outer || !output) return;

        const onWheel = (e: WheelEvent) => {
            e.preventDefault();
            output.scrollTop += e.deltaY;
        };

        let touchStartY = 0;
        const onTouchStart = (e: TouchEvent) => { touchStartY = e.touches[0].clientY; };
        const onTouchMove = (e: TouchEvent) => {
            e.preventDefault();
            const deltaY = touchStartY - e.touches[0].clientY;
            output.scrollTop += deltaY;
            touchStartY = e.touches[0].clientY;
        };

        outer.addEventListener('wheel', onWheel, { passive: false });
        outer.addEventListener('touchstart', onTouchStart, { passive: true });
        outer.addEventListener('touchmove', onTouchMove, { passive: false });
        return () => {
            outer.removeEventListener('wheel', onWheel);
            outer.removeEventListener('touchstart', onTouchStart);
            outer.removeEventListener('touchmove', onTouchMove);
        };
    }, [outputRef]);

    // Clicking the output hands focus back to the command line so the player can
    // keep typing — Mudlet's behaviour, where the console never takes focus.
    //
    // Never on a touch phone: there, a tap on the output is how you scroll and read,
    // and pulling focus to the command line throws the on-screen keyboard up
    // over the thing you were reading. Typing starts by tapping the box, which
    // is the platform convention anyway. (Matching opt-outs: CommandBar's
    // mount-focus effect and its blur-on-send.)
    //
    // The one click that must not take focus is the one that just finished
    // selecting something, since focusing the command line would collapse it.
    // "Is anything selected?" is the wrong question to ask here — see
    // `clickMadeSelection`: a click *on* a selection still reads as selected at
    // this point, and skipping it there left the player clicking twice, once to
    // clear the selection and again for the focus.
    const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
        if (!commandInputRef || keyboardWouldCover) return;
        const target = e.target as Element;
        if (target.closest('a, button, input, select, textarea')) return;
        if (clickMadeSelection(e, pointerDownAt.current, window.getSelection()?.toString() ?? '')) return;
        commandInputRef.current?.focus();
    };

    // Chrome collapses the selection when a right-click lands outside it, which
    // leaves every copy entry in the menu greyed out; Mudlet's console keeps it
    // (TTextEdit::contextMenuEvent never touches the selection). The collapse is
    // mousedown's default action, so at mousedown time the selection is still
    // there to save — and the contextmenu handler that follows puts it back.
    const rightClickSelection = useRef<Range[]>([]);

    const takeSavedSelection = useCallback((container: HTMLElement | null) => {
        const saved = rightClickSelection.current;
        // Consumed either way: a menu opened later from the keyboard must not
        // resurrect the selection some earlier right-click happened to save.
        rightClickSelection.current = [];
        if (container) restoreSelection(container, saved);
    }, []);

    // Mudlet clears the split on a middle click anywhere in the console
    // (TTextEdit::mousePressEvent → TConsole::clearSplit). Gated on the split
    // being up so a middle click on a link still opens it in a new tab;
    // preventDefault suppresses the browser's middle-click autoscroll (and, on
    // Linux, the primary-selection paste).
    const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
        if (e.button === 2) rightClickSelection.current = saveSelection();
        if (e.button === 0) pointerDownAt.current = { x: e.clientX, y: e.clientY };
        if (!isSplitView || !isClearSplitClick(e)) return;
        e.preventDefault();
        scrollToBottom();
    };

    // A link's own click handler stops propagation, so `handleClick` above never
    // sees one — clicking a link would otherwise leave focus on the link span
    // instead of the command line. Capture phase catches it on the way down.
    const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
        if (!commandInputRef || keyboardWouldCover) return;
        restoreFocusAfterLinkClick(e, () => commandInputRef.current);
    };

    const handleContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
        e.preventDefault();
        // We own the output's right-click menu; stop it bubbling to ancestor
        // handlers (the OutputArea folds its script entries in via extraItems).
        e.stopPropagation();
        const container = outputRef.current;
        // Before reading the selection, not after: focusing the command line here
        // (as this handler used to, to steer where the menu returns focus) is
        // exactly what a right-click must not do — Chrome collapses the page
        // selection when a text field takes focus, so the menu would open with
        // Copy, Copy as HTML and Search greyed out on text the player had just
        // selected. `returnFocusTo` on the menu does that job on close instead.
        takeSavedSelection(container);
        setContextMenu({
            x: e.clientX,
            y: e.clientY,
            hasSelection: container ? hasSelectionIn(container) : false,
            hasContent: container ? hasCopyableLines(container) : false,
            extraItems: getMenuExtraItems?.(container ? selectionBounds(container) : NO_SELECTION_BOUNDS) ?? [],
        });
    }, [outputRef, getMenuExtraItems, takeSavedSelection]);

    const runCopyAction = useCallback((action: (container: HTMLElement) => void | Promise<void>) => {
        const container = outputRef.current;
        if (!container) return;
        Promise.resolve(action(container)).catch(err =>
            console.error('Output copy action failed:', err));
    }, [outputRef]);

    const handleResizeStart = (e: React.MouseEvent) => {
        // Left button only — a middle click on the handle belongs to the
        // clear-split handler on the container below.
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const startY = e.clientY;
        const startHeight = stickyHeight;
        const maxHeight = Math.floor((stickyOuterRef.current?.parentElement?.clientHeight ?? 600) * 0.8);
        const onMove = (ev: MouseEvent) => {
            const delta = startY - ev.clientY;
            setDraggedHeight(Math.max(MIN_STICKY_HEIGHT, Math.min(startHeight + delta, maxHeight)));
        };
        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    };

    // A pinned row height (a miniconsole, an MXP frame) leaves no leading
    // around the text, so the runs drop the padding that otherwise fills it.
    const containerClass = ['output-container', lineHeight ? 'output-container--pinned-rows' : '', className].filter(Boolean).join(' ');

    // Mudlet wrap indents: continuation lines are indented by wrapHangingIndent
    // (CSS padding-left), and newline-started lines by wrapIndent — expressed
    // relative to the continuation indent via text-indent.
    const indent = wrapIndent ?? 0;
    const hanging = wrapHangingIndent ?? 0;
    const indentStyle: React.CSSProperties = (indent > 0 || hanging > 0) ? {
        ['--wrap-hanging' as string]: `${hanging}ch`,
        ['--wrap-indent' as string]: `${indent - hanging}ch`,
    } : {};

    // Half a column of slack on the wrap cap (`--wrap-cols` backs
    // `.output-msg-content { max-width }`). A line is not one text run: every
    // colour change starts a new inline box, and the browser rounds each box's
    // advance up to a layout unit, so N columns spread over several runs can
    // measure a hair wider than `N`ch and the tail folds onto a second line —
    // while the same N columns in one colour do not. Mudlet cannot show this:
    // TTextEdit paints on an integer cell grid where a colour change costs no
    // width. Half a column absorbs the rounding (hundreds of runs' worth) and
    // is still far short of admitting column N+1, which needs a full one.
    const wrapCols = (wrapAt && wrapAt > 0)
        ? { ['--wrap-cols' as string]: `${wrapAt + 0.5}ch` }
        : {};

    const wrapStyle: React.CSSProperties | undefined = (background || backgroundExtra || foreground || fontSize || fontFamily || lineHeight || (wrapAt && wrapAt > 0) || indent > 0 || hanging > 0) ? {
        ...(background ? { background } : {}),
        ...(backgroundExtra ?? {}),
        ...(foreground ? { color: foreground } : {}),
        ...(fontSize ? { fontSize: `${fontSize}pt` } : {}),
        ...(fontFamily ? { fontFamily: monoFontStack(fontFamily) } : {}),
        ...(lineHeight ? { lineHeight: `${lineHeight}px` } : {}),
        ...wrapCols,
        ...indentStyle,
    } : undefined;

    return (
        <div
            className={containerClass}
            onClick={handleClick}
            onClickCapture={handleClickCapture}
            onMouseDown={handleMouseDown}
        >
            <div
                className="output-wrapper"
                ref={outputRef}
                id={regionId}
                role={regionLabel ? 'region' : undefined}
                aria-label={regionLabel}
                // Not role="log": the off-screen ScreenReaderLog is the live
                // region that narrates new output, and role="log" carries an
                // implicit aria-live="polite" that would double-speak every line.
                tabIndex={regionLabel ? 0 : undefined}
                style={wrapStyle}
                onContextMenu={handleContextMenu}
            >
                <div ref={sentinelRef} style={{ height: 0 }} />
            </div>

            {isSplitView && (
                <div
                    className="output-sticky-handle"
                    style={{ bottom: Math.max(0, stickyHeight - SPLIT_HANDLE_PX) }}
                    onMouseDown={handleResizeStart}
                />
            )}

            <div
                className={`output-sticky${isSplitView ? ' output-sticky--active' : ''}`}
                ref={stickyOuterRef}
                data-dragged={draggedHeight !== null ? 'true' : undefined}
                style={{
                    height: stickyHeight,
                    ...(background ? { background } : {}),
                    ...(backgroundExtra ?? {}),
                    ...(foreground ? { color: foreground } : {}),
                    ...(fontSize ? { fontSize: `${fontSize}pt` } : {}),
                    ...(fontFamily ? { fontFamily: monoFontStack(fontFamily) } : {}),
                    ...(lineHeight ? { lineHeight: `${lineHeight}px` } : {}),
                    ...wrapCols,
                    ...indentStyle,
                }}
            >
                <div className="output-sticky-content" ref={stickyAreaRef} />
            </div>

            {isSplitView && (
                <button
                    className="scroll-to-bottom"
                    style={{ bottom: stickyHeight + 8 }}
                    onClick={scrollToBottom}
                    type="button"
                    aria-label="Scroll to bottom"
                >
                    ↓ new output
                </button>
            )}

            {contextMenu && (
                <OutputContextMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    hasSelection={contextMenu.hasSelection}
                    hasContent={contextMenu.hasContent}
                    onSelectAll={() => runCopyAction(selectAll)}
                    onCopy={() => runCopyAction(copySelectionText)}
                    onCopyHtml={() => runCopyAction(c => copySelectionAsHtml(c, sourceName))}
                    onCopyImage={() => runCopyAction(copySelectionAsImage)}
                    searchEngine={searchEngine}
                    onSearchOnline={() => searchSelectionOnline(searchEngine)}
                    onAnalyseText={textAnalyzerEnabled ? () => setAnalyzerText(selectionText()) : undefined}
                    onFind={onFind}
                    showTimestamps={showTimestamps ?? false}
                    onToggleTimestamps={onToggleTimestamps}
                    extraItems={contextMenu.extraItems}
                    // The console is a tab stop (see `regionLabel`) and Chrome
                    // focuses it on mousedown whichever button pressed it, so the
                    // right-click pulled focus off the command line; handing it
                    // back to the opener would leave the next keystroke going
                    // nowhere. Same opt-out as `handleClick`: on a touch phone,
                    // focus summons a keyboard over what you were reading.
                    returnFocusTo={() =>
                        (commandInputRef && !keyboardWouldCover) ? commandInputRef.current : null}
                    onClose={() => setContextMenu(null)}
                />
            )}

            {analyzerText !== null && (
                <TextAnalyzerModal selection={analyzerText} onClose={() => setAnalyzerText(null)} />
            )}
        </div>
    );
}
