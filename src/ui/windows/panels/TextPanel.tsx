import { useCallback, useEffect, useRef } from 'react';
import type React from 'react';
import type { WindowManager } from '../WindowManager';
import type { LabelManager } from '../../labels/LabelManager';
import type { CommandLineManager } from '../../cmdline/CommandLineManager';
import type { ScrollBoxManager } from '../../scrollbox/ScrollBoxManager';
import { useStickyOutput } from '../../../hooks/useOutput';
import { StickyOutputPanel } from '../../output/StickyOutputPanel';
import { LabelOverlay } from '../../labels/LabelOverlay';
import { CommandLineOverlay } from '../../cmdline/CommandLineOverlay';
import { ScrollBoxOverlay } from '../../scrollbox/ScrollBoxOverlay';
import { backgroundImageStyle } from '../../output/backgroundImageStyle';
import { WindowCmdLine } from './WindowCmdLine';
import { mouseEventMenuItems, type MouseEventRegistry } from '../../MouseEventRegistry';
import type { SelectionBounds } from '../../output/outputCopy';

interface TextPanelProps {
    id: string;
    /** Human-readable window title (defaults to the id), used as the accessible
     *  name so a screen reader can identify and navigate to this user window. */
    title?: string;
    manager: WindowManager;
    labels?: LabelManager;
    cmdLines?: CommandLineManager;
    scrollBoxes?: ScrollBoxManager;
    /** addMouseEvent entries, which desktop puts in every console's menu. */
    mouseEvents?: MouseEventRegistry;
    fontSize?: number;
    fontFamily?: string;
    /** Rendered row height in px (MXP frames, miniconsoles). See windowRowHeight. */
    lineHeight?: number;
    wrapAt?: number;
    wrapIndent?: number;
    wrapHangingIndent?: number;
    backgroundColor?: { r: number; g: number; b: number; a: number };
    backgroundImage?: { url: string; mode: number };
    cmdLineEnabled?: boolean;
    cmdLineStyleSheet?: string;
    cmdLinePlaceholder?: string;
    cmdLineValue?: string;
    cmdLineValueSeq?: number;
}

export function TextPanel({ id, title, manager, labels, cmdLines, scrollBoxes, mouseEvents, fontSize, fontFamily, lineHeight, wrapAt, wrapIndent, wrapHangingIndent, backgroundColor, backgroundImage, cmdLineEnabled, cmdLineStyleSheet, cmdLinePlaceholder, cmdLineValue, cmdLineValueSeq }: TextPanelProps) {
    const viewportRef = useRef<HTMLDivElement>(null);
    const { outputRef, sentinelRef, stickyAreaRef, isSplitView, scrollToBottom, controls } =
        useStickyOutput(null, {
            stickyLines: 50,
            // An MXP frame the server rewrites wholesale is a fixed pane, not a
            // scrollback: it stays at the first row instead of chasing the tail.
            followTail: () => !manager.isTopAnchored(id),
        });

    useEffect(() => {
        if (!controls || !outputRef.current || !viewportRef.current) return;
        manager.registerTextPanel(id, controls, outputRef.current);
        manager.registerViewport(id, viewportRef.current);
        return () => manager.unregister(id);
    }, [manager, id, controls]);

    // Mudlet mini-consoles / user windows default to an OPAQUE BLACK background
    // (the TConsole default) — not transparent. Without this they'd composite
    // over whatever's behind them (the page / a parent window), which is wrong
    // and also makes a map opened into a user window show through. An explicit
    // setBackgroundColor (any alpha, incl. fully transparent) still wins.
    const background = backgroundColor
        ? `rgba(${backgroundColor.r}, ${backgroundColor.g}, ${backgroundColor.b}, ${backgroundColor.a / 255})`
        : 'rgb(0, 0, 0)';
    const backgroundExtra = backgroundImageStyle(backgroundImage) ?? undefined;

    const getMenuExtraItems = useCallback((selection: SelectionBounds) =>
        mouseEvents ? mouseEventMenuItems(mouseEvents, id, selection) : [], [mouseEvents, id]);

    // The viewport div carries the data-mudlet-window attribute and is the
    // target of setUserWindowStyleSheet (padding, background, etc). LabelOverlay
    // must be a direct child so its `inset: 0` spans the padding box — labels
    // positioned at (0,0) sit at the userwindow's visible top-left, not inside
    // the padded content area. The output (and the optional command line) live
    // in a separate child stack so the command-line input docks below the
    // output without disturbing label positioning.
    const stickyPanel = (
        <StickyOutputPanel
            outputRef={outputRef}
            sentinelRef={sentinelRef}
            stickyAreaRef={stickyAreaRef}
            isSplitView={isSplitView}
            scrollToBottom={scrollToBottom}
            className="window-text-panel"
            sourceName={id}
            getMenuExtraItems={getMenuExtraItems}
            fontSize={fontSize}
            fontFamily={fontFamily}
            lineHeight={lineHeight}
            wrapAt={wrapAt}
            wrapIndent={wrapIndent}
            wrapHangingIndent={wrapHangingIndent}
            background={background}
            backgroundExtra={backgroundExtra}
        />
    );

    return (
        <div
            ref={viewportRef}
            data-mudlet-window={id}
            style={VIEWPORT_STYLE}
            role="region"
            aria-label={`${title || id} window`}
        >
            {/* One structure whether or not there is a command line: the output
                stays the same DOM node when enableCommandLine/disableCommandLine
                adds or drops the input under it. Re-parenting it left the
                window manager measuring (getRowCount) a node no longer on screen. */}
            <div style={STACK_STYLE}>
                <div style={OUTPUT_FILL_STYLE}>{stickyPanel}</div>
                {cmdLineEnabled && (
                    <WindowCmdLine
                        id={id}
                        manager={manager}
                        styleSheet={cmdLineStyleSheet}
                        placeholder={cmdLinePlaceholder}
                        seedValue={cmdLineValue}
                        seedSeq={cmdLineValueSeq}
                    />
                )}
            </div>
            {labels && <LabelOverlay manager={labels} parent={id} />}
            {cmdLines && <CommandLineOverlay manager={cmdLines} parent={id} />}
            {scrollBoxes && labels && cmdLines && (
                <ScrollBoxOverlay manager={scrollBoxes} labels={labels} cmdLines={cmdLines} windows={manager} parent={id} />
            )}
        </div>
    );
}

const VIEWPORT_STYLE: React.CSSProperties = { position: 'relative', height: '100%', width: '100%' };
const STACK_STYLE: React.CSSProperties   = { position: 'relative', height: '100%', width: '100%', display: 'flex', flexDirection: 'column' };
const OUTPUT_FILL_STYLE: React.CSSProperties = { position: 'relative', flex: '1 1 auto', minHeight: 0 };
