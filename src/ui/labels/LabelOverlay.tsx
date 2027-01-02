import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type React from 'react';
import { accessibleRole, labelActsAsButton } from './LabelManager';
import type { LabelManager, LabelMouseEvent, LabelState, LabelWheelEvent } from './LabelManager';
import type { MoviePlayer } from './gifMovie';
import type { SurfaceVideo } from '../video/VideoManager';
import { cssTextToParts, qtDeclarationsToCss, qtAlignmentToFlex, cssEscape } from './qtCss';
import { labelLinkHref } from './labelLinks';
import { usePackageUi } from '../PackageUiContext';
import './LabelOverlay.css';

// Mudlet reports `event.button` as a Qt button *name string* (not an int) — see
// TLuaInterpreter `csmMouseButtons`. Geyser packages branch on these literals
// (`if event.button == "LeftButton"`), so we must hand Lua the same strings.
// DOM `e.button` is 0/1/2/3/4 for left/middle/right/back/forward.
const BUTTON_DOM_TO_MUDLET: Record<number, string> = {
    0: 'LeftButton', 1: 'MidButton', 2: 'RightButton', 3: 'BackButton', 4: 'ForwardButton',
};

// Mudlet's Qt `button()` is only the pressed/released button for
// press/release/click/double-click; for move/enter/leave it is Qt::NoButton.
// DOM move/enter/leave report `e.button === 0`, which we must not mistake for a
// left click — report "NoButton" there to match Mudlet. Exported pure so the
// DOM→Mudlet mapping (the part packages depend on) is unit-testable.
export function domButtonToMudlet(type: string, domButton: number): string {
    if (type === 'mousemove' || type === 'pointermove'
        || type === 'mouseenter' || type === 'mouseleave') return 'NoButton';
    return BUTTON_DOM_TO_MUDLET[domButton] ?? 'NoButton';
}

/** Escape a value for use inside a double-quoted CSS string (an attribute
 *  selector's value). Not `cssEscape` — that produces an *identifier* escape,
 *  which over-escapes almost every character of a URI. */
function cssStringLiteral(s: string): string {
    return s.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\A ').replace(/\r/g, '');
}

// DOM `e.buttons` is a bitmask in Qt's own bit order (Qt::LeftButton = 1,
// RightButton = 2, MiddleButton = 4, BackButton = 8, ForwardButton = 16), so
// walking the bits low to high lists them the way Mudlet does.
const BUTTON_BITS: [number, string][] = [
    [1, 'LeftButton'], [2, 'RightButton'], [4, 'MidButton'], [8, 'BackButton'], [16, 'ForwardButton'],
];

/** Mudlet's `event.buttons`: every button held while the event happened —
 *  `{"LeftButton"}` on a left press, `{}` on its release. */
export function domButtonsToMudlet(domButtons: number): string[] {
    return BUTTON_BITS.filter(([bit]) => (domButtons & bit) !== 0).map(([, name]) => name);
}

/** Qt's QStyleHints::mouseDoubleClickInterval default, in ms. */
const DOUBLE_CLICK_MS = 400;

export interface PressHistory { time: number; button: number; double: boolean }

/**
 * Whether a press is the second half of a double-click. Qt delivers that press
 * as a mouseDoubleClickEvent *instead of* a press, so TLabel runs the
 * double-click callback and not the click one — and the press after it is an
 * ordinary press again. The DOM reports it as a second pointerdown and then a
 * separate dblclick, which ran the click callback twice. `detail` is the click
 * count where the browser fills it in on pointerdown; where it is 0, the
 * previous press (`prev`, which the caller keeps from the last return)
 * stands in for it.
 */
export function classifyPress(
    detail: number, button: number, time: number, prev: PressHistory | null,
): PressHistory {
    const double = detail > 0
        ? detail % 2 === 0
        : !!prev && !prev.double && prev.button === button && time - prev.time <= DOUBLE_CLICK_MS;
    return { time, button, double };
}

function buildMouseEvent(e: React.MouseEvent<HTMLDivElement>): LabelMouseEvent {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
        button:  domButtonToMudlet(e.type, e.button),
        buttons: domButtonsToMudlet(e.buttons),
        x:       Math.round(e.clientX - rect.left),
        y:       Math.round(e.clientY - rect.top),
        globalX: Math.round(e.clientX),
        globalY: Math.round(e.clientY),
        alt:     e.altKey,
        ctrl:    e.ctrlKey,
        shift:   e.shiftKey,
        meta:    e.metaKey,
    };
}

/** The left click at the label's centre TLabel::press() delivers for a
 *  keyboard or screen-reader activation. */
function buildPressEvent(el: HTMLElement): LabelMouseEvent {
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.width / 2);
    const y = Math.round(rect.height / 2);
    return {
        button: 'LeftButton', buttons: ['LeftButton'], x, y,
        globalX: Math.round(rect.left) + x, globalY: Math.round(rect.top) + y,
        alt: false, ctrl: false, shift: false, meta: false,
    };
}

function buildWheelEvent(e: React.WheelEvent<HTMLDivElement>): LabelWheelEvent {
    const rect = e.currentTarget.getBoundingClientRect();
    const angleDeltaX = -e.deltaX;
    const angleDeltaY = -e.deltaY;
    return {
        button:  'NoButton',
        buttons: domButtonsToMudlet(e.buttons),
        x:       Math.round(e.clientX - rect.left),
        y:       Math.round(e.clientY - rect.top),
        globalX: Math.round(e.clientX),
        globalY: Math.round(e.clientY),
        alt:     e.altKey,
        ctrl:    e.ctrlKey,
        shift:   e.shiftKey,
        meta:    e.metaKey,
        angleDeltaX,
        angleDeltaY,
        angleDelta: { x: angleDeltaX, y: angleDeltaY },
    };
}

interface LabelOverlayProps {
    manager: LabelManager;
    parent: string;
}

export function LabelOverlay({ manager, parent }: LabelOverlayProps) {
    const [labels, setLabels] = useState<LabelState[]>(() => manager.list(parent));
    useEffect(() => manager.subscribe(parent, setLabels), [manager, parent]);
    // Each label's own z-index (below) is shared with this parent's nested
    // windows / cmd lines / scroll boxes (see overlayLayerOrder.ts) instead
    // of the whole wrapper carrying one block z-index, so raiseWindow/
    // lowerWindow on any of them can genuinely interleave per-widget,
    // matching Mudlet's single Qt widget stack. Re-render on any touch under
    // this parent so those per-label ordinals stay current.
    const [, setLayerTick] = useState(0);
    useEffect(() => manager.overlayZ.subscribe(parent, () => setLayerTick(t => t + 1)), [manager, parent]);
    const packageUi = usePackageUi();
    const drawn = packageUi ? labels.filter(l => !packageUi.hidden({ kind: 'label', name: l.name })) : labels;
    if (drawn.length === 0) return null;
    return (
        <div className="label-overlay">
            {drawn.map(l => (
                <Label
                    key={l.name}
                    l={l}
                    manager={manager}
                    zIndex={manager.overlayZ.getZ(parent, 'labels', l.name)}
                />
            ))}
        </div>
    );
}

function Label({ l, manager, zIndex }: { l: LabelState; manager: LabelManager; zIndex: number }) {
    // Latest-callback ref so re-renders during a hover/drag don't lose pointer
    // state; the Mudlet API replaces callbacks live and we want the next event
    // to land on the new fn even if React hasn't re-mounted us yet.
    const ref = useRef(l);
    ref.current = l;

    // Coalesce high-frequency pointermove into one dispatch per animation frame.
    // A drag fires pointermove at the display's refresh rate (120Hz+), and each
    // event runs the label's (often expensive) Lua move callback — e.g. Geyser
    // pane-drag repositions a whole widget subtree. Running that per event makes
    // dragging stutter; running it once per frame is visually identical and is
    // what Qt does (it compresses pending mouse-move events). `pending` holds the
    // latest already-built event so the frame uses the freshest position.
    const moveState = useRef<{ raf: number | null; pending: LabelMouseEvent | null }>({ raf: null, pending: null });
    const lastPress = useRef<PressHistory | null>(null);
    useEffect(() => () => {
        if (moveState.current.raf !== null && typeof cancelAnimationFrame !== 'undefined') {
            cancelAnimationFrame(moveState.current.raf);
        }
    }, []);

    // Manage a single <style> element per label for Qt pseudo-state rules
    // (`QLabel:hover`, etc.). Inline styles can't express these, and `<style
    // scoped>` was deprecated — so inject into <head>, scoped via the label's
    // data-attribute selector.
    useEffect(() => {
        if (!l.styleSheet) return;
        const parts = cssTextToParts(l.styleSheet);
        if (parts.scoped.length === 0) return;
        const id = `mudlet-label-stylesheet--${l.name}`;
        let el = document.getElementById(id) as HTMLStyleElement | null;
        if (!el) {
            el = document.createElement('style');
            el.id = id;
            document.head.appendChild(el);
        }
        const sel = `[data-mudlet-label="${cssEscape(l.name)}"]`;
        // !important: the base block lands as INLINE style on the label div,
        // and inline always beats a <style> rule — a hover rule setting e.g.
        // background-image would silently lose to the base `background`. In Qt
        // the pseudo-state rule wins by ordinary stylesheet order.
        el.textContent = parts.scoped
            .map(r => `${sel}${r.pseudo} { ${qtDeclarationsToCss(r.declarations, true)} }`)
            .join('\n');
        return () => { document.getElementById(id)?.remove(); };
    }, [l.styleSheet, l.name]);

    // Mudlet setLinkStyle: color/underline the <a> links in the label's HTML.
    // Scoped via the same data-attribute selector as the stylesheet block.
    const linkStyle = l.linkStyle;
    // Visited links are tracked by us (LabelManager.activateLink), not the
    // browser: `:visited` only matches real navigation history, so it never
    // fires for the send:/prompt: pseudo-schemes label links use. Emit an
    // explicit `a[href="…"]` rule per visited link alongside it. Flattened to a
    // string so the effect has a stable dependency — the Set is mutated in
    // place, so its identity wouldn't change when a link is visited.
    const visitedKey = l.visitedLinks ? [...l.visitedLinks].join('\n') : '';
    useEffect(() => {
        if (!linkStyle) return;
        const id = `mudlet-label-linkstyle--${l.name}`;
        let el = document.getElementById(id) as HTMLStyleElement | null;
        if (!el) {
            el = document.createElement('style');
            el.id = id;
            document.head.appendChild(el);
        }
        const sel = `[data-mudlet-label="${cssEscape(l.name)}"] a`;
        const decl: string[] = [`text-decoration: ${linkStyle.underline ? 'underline' : 'none'}`];
        if (linkStyle.color) decl.push(`color: ${linkStyle.color}`);
        const rules = [`${sel} { ${decl.join('; ')} }`];
        if (linkStyle.visitedColor) {
            rules.push(`${sel}:visited { color: ${linkStyle.visitedColor} }`);
            // An attribute selector outranks the bare `sel` rule above, so the
            // visited color wins without !important.
            for (const href of visitedKey ? visitedKey.split('\n') : []) {
                rules.push(`${sel}[href="${cssStringLiteral(href)}"] { color: ${linkStyle.visitedColor} }`);
            }
        }
        el.textContent = rules.join('\n');
        return () => { document.getElementById(id)?.remove(); };
    }, [linkStyle, l.name, visitedKey]);

    // A video plays on in a hidden label, which a browser grants only to one
    // that is still in the page.
    if (!l.visible && !l.video) return null;

    let left = l.x, top = l.y, width = l.width, height = l.height;
    // Qt: once a stylesheet is set, the widget's palette/autoFillBackground are
    // ignored — the QSS governs background entirely, defaulting to transparent
    // when no `background-*` is declared. So skip the fillBackground/setColor
    // fallback whenever a stylesheet is present, otherwise an unrelated CSS
    // (e.g. `border: 0`) would leave a stale white fill hiding the parent
    // label's texture (matches Mudlet's QLabel + QSS behaviour).
    let inlineFromStylesheet: React.CSSProperties | undefined;
    let hasQtImage = false;
    if (l.styleSheet) {
        const parts = cssTextToParts(l.styleSheet);
        inlineFromStylesheet = parts.inline;
        hasQtImage = parts.hasImage;
        // Qt's margin insets the visible widget area within its geometry; on
        // absolutely-positioned DOM elements, CSS margin instead offsets the
        // box, collapsing gaps between adjacent labels (e.g. gauges that share
        // an edge). Consume the margin into geometry so the visible rect
        // shrinks the way Mudlet renders it.
        if (parts.margin) {
            const m = parts.margin;
            left += m.left;
            top += m.top;
            width = Math.max(0, width - m.left - m.right);
            height = Math.max(0, height - m.top - m.bottom);
        }
    }

    const style: React.CSSProperties = {
        left, top, width, height,
        pointerEvents: l.clickThrough ? 'none' : 'auto',
        cursor: l.cursor ?? (l.onClick ? 'pointer' : undefined),
        zIndex,
    };
    // The widget font (setFont on the label), applied before the stylesheet so
    // a QSS `font-family` still overrides it — that is the Qt precedence, where
    // a stylesheet beats a widget's own QFont.
    if (l.fontFamily) {
        style.fontFamily = l.fontFamily;
    }
    if (l.fontSize) {
        style.fontSize = `${l.fontSize}pt`;
    }
    if (inlineFromStylesheet) {
        Object.assign(style, inlineFromStylesheet);
    } else if (l.fillBackground) {
        const bg = l.backgroundColor;
        style.background = bg
            ? `rgba(${bg.r},${bg.g},${bg.b},${bg.a / 255})`
            : '#fff';
    }
    // Sticky Qt alignment (qproperty-alignment) overrides the `.label` default
    // (Qt::AlignLeft | Qt::AlignVCenter, encoded in LabelOverlay.css). Applied
    // after the stylesheet inline so it wins over the base rule; when the live
    // stylesheet still carries the qproperty-alignment this is the same value
    // it already produced, so re-applying is idempotent. Kept as a widget
    // property (LabelManager) rather than parsed from styleSheet so it survives
    // a restyle that drops it — see setStyleSheet.
    if (l.alignment) {
        Object.assign(style, qtAlignmentToFlex(l.alignment));
    }
    // Sticky Qt wordWrap (qproperty-wordWrap): the opt-in to wrapping. The
    // `.label` rule is nowrap, matching QLabel's default (see LabelOverlay.css),
    // so only the `true` case needs a declaration.
    if (l.wordWrap) {
        style.whiteSpace = 'normal';
    }
    // Layer setBackgroundImage on top so it shows over the fillBackground color
    // (and ignores it when a stylesheet already painted the background). With a
    // stylesheet `image` it gets a layer of its own instead: Qt draws the
    // pixmap as the label's content, over everything the stylesheet paints.
    const pixmap: React.CSSProperties = hasQtImage ? {} : style;
    if (l.backgroundImage && !l.backgroundImage.svg) {
        const url = l.backgroundImage.url.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        pixmap.backgroundImage = `url("${url}")`;
        pixmap.backgroundRepeat = 'no-repeat';
        if (l.scaledContents) {
            // Qt's setScaledContents(true) (via `qproperty-scaledContents`)
            // stretches the pixmap to fill the whole label, ignoring its native
            // size and aspect ratio — `background-size: 100% 100%` matches that.
            pixmap.backgroundSize = '100% 100%';
        } else {
            // Mudlet's setBackgroundImage is QLabel::setPixmap() under the hood:
            // the image paints at its native size, left-aligned and vertically
            // centered (QLabel's default alignment), clipped by the label rather
            // than scaled to fit it. CSS defaults to top-left, so pin vcenter
            // explicitly. Raster images already have a CSS intrinsic size and
            // render native-size automatically; `width`/`height` (SVGs resolved
            // async — see backgroundImageSize.ts) forces the same for formats
            // that would otherwise stretch to fill the label.
            pixmap.backgroundPosition = 'left center';
            if (l.backgroundImage.width != null && l.backgroundImage.height != null) {
                pixmap.backgroundSize = `${l.backgroundImage.width}px ${l.backgroundImage.height}px`;
            }
        }
    }

    // Mudlet semantics (TLabel): the click callback fires on mouse PRESS
    // (mousePressEvent), and Qt grabs the mouse from press until release so the
    // move/release callbacks keep firing even when the cursor leaves the widget.
    // We mirror both with pointer events: fire onClick on pointerdown, and when
    // the label is drag-capable (has a move or release callback) capture the
    // pointer so onPointerMove/onPointerUp track outside the label's bounds.
    // Without this, dragging a Geyser pane titlebar stutters and stops the
    // instant the cursor leaves the titlebar.
    //
    // The second press of a double-click is Qt's mouseDoubleClickEvent rather
    // than a press, so it runs the double-click callback only — see
    // classifyPress. The DOM's own dblclick is therefore not listened to.
    //
    // A press or release the label has no callback for isn't swallowed:
    // TLabel::mousePressEvent / mouseReleaseEvent pass it on to the window
    // underneath, which raises it as sysWindowMousePressEvent / ReleaseEvent
    // (LabelManager.onUnhandledMouse → WindowManager.raiseUnhandledMouse). The
    // label keeps the pointer from press to release either way, like Qt's grab,
    // so the release it forwards is the one for its own press.
    const dragCapable = !!(l.onMouseMove || l.onMouseUp);
    const hasPress = !!(l.onClick || l.onMouseDown || l.onDoubleClick) || dragCapable;
    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        // A press on an <a href> belongs to the link, not the label: Qt's
        // QLabel consumes it and TLabel returns before running the click
        // callback (TLabel::mousePressEvent). Skipping capture too, so a
        // drag-capable label doesn't swallow the click that follows.
        if (labelLinkHref(e.target) !== null) return;
        // A move still waiting for its frame happened before this press, and
        // Qt delivers it first: a pointer moved onto the label and clicked in
        // the same frame reports move, then click, then release on desktop.
        flushPendingMove();
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not supported */ }
        const press = classifyPress(e.detail, e.button, e.timeStamp, lastPress.current);
        lastPress.current = press;
        const cur = ref.current;
        if (press.double && cur.onDoubleClick) {
            cur.onDoubleClick(buildMouseEvent(e));
            return;
        }
        if (!cur.onClick && !cur.onMouseDown) {
            manager.onUnhandledMouse?.('press', cur.parent, e.nativeEvent);
            return;
        }
        if (press.double) return;
        cur.onMouseDown?.(buildMouseEvent(e));
        cur.onClick?.(buildMouseEvent(e));
    };

    const flushMove = () => {
        const st = moveState.current;
        st.raf = null;
        const ev = st.pending;
        st.pending = null;
        if (ev) ref.current.onMouseMove?.(ev);
    };
    /** Deliver a frame-pending move now and drop its scheduled frame — a press
     *  or release must never overtake a move that happened before it. */
    const flushPendingMove = () => {
        const st = moveState.current;
        if (st.raf !== null && typeof cancelAnimationFrame !== 'undefined') {
            cancelAnimationFrame(st.raf);
        }
        flushMove();
    };
    const onPointerMove = l.onMouseMove
        ? (e: React.PointerEvent<HTMLDivElement>) => {
            // rAF unavailable (SSR/tests) → dispatch synchronously.
            if (typeof requestAnimationFrame === 'undefined') {
                ref.current.onMouseMove?.(buildMouseEvent(e));
                return;
            }
            moveState.current.pending = buildMouseEvent(e);
            if (moveState.current.raf === null) {
                moveState.current.raf = requestAnimationFrame(flushMove);
            }
        }
        : undefined;
    const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
        // Release over a link is the link's, matching the same guard in
        // TLabel::mouseReleaseEvent.
        if (labelLinkHref(e.target) !== null) return;
        const cur = ref.current;
        if (!cur.onMouseUp) {
            manager.onUnhandledMouse?.('release', cur.parent, e.nativeEvent);
            return;
        }
        // Flush any frame-pending move first so the release sees the final
        // drag position (e.g. the insertion target picked on the last move).
        flushPendingMove();
        cur.onMouseUp(buildMouseEvent(e));
    };

    // Mudlet's TLabel connects QLabel::linkActivated, so an <a href> echoed
    // into a label drives the game: `send:` fires a command, `prompt:` stages
    // one, http(s) opens a tab, and a scheme-less href runs as Lua (see
    // labelLinks.ts). The default must always be prevented — the pseudo-schemes
    // aren't navigable, and a real http link would replace the whole app.
    const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
        const href = labelLinkHref(e.target);
        if (href === null) return;
        e.preventDefault();
        manager.activateLink(ref.current.name, href);
    };

    // Mudlet labels are Qt widgets — a right-click is delivered to the label's
    // own callback (see the RightButton branch in Adjustable.Container:onClick),
    // never to a native context menu. In the browser the default contextmenu
    // would pop up on top of, and obscure, the widget's own right-click menu
    // (issue #7). Suppress it on interactive labels so only the Geyser menu shows.
    // Skipped for non-interactive labels so plain text/link labels keep the
    // native menu (copy / open-link).
    const onContextMenu = hasPress
        ? (e: React.MouseEvent<HTMLDivElement>) => e.preventDefault()
        : undefined;

    // Accessibility (TLabel / TLabelModel). A label that acts as a button —
    // the role a script chose, else whether it has a click or release
    // callback — is a button to assistive technology; one showing only an
    // image is a graphic. With the profile's accessibleLabels on, a button
    // also joins the Tab order and Space or Return presses it, as
    // TLabel::keyPressEvent does: a left press then a release at its centre,
    // the release only if the press left the label in place. A held key or
    // one with a modifier still isn't typing, so it presses nothing.
    const role = accessibleRole(l);
    const keyboard = manager.accessibleLabels && labelActsAsButton(l);
    const onKeyDown = keyboard
        ? (e: React.KeyboardEvent<HTMLDivElement>) => {
            if (e.key !== ' ' && e.key !== 'Enter') return;
            e.preventDefault();
            e.stopPropagation();
            if (e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            const cur = ref.current;
            const ev = buildPressEvent(e.currentTarget);
            cur.onMouseDown?.(ev);
            cur.onClick?.(ev);
            if (manager.get(cur.name) === cur) cur.onMouseUp?.(ev);
        }
        : undefined;
    const ariaRole = role === 'button' || role === 'progressbar' ? role
        : role === 'graphic' || role === 'animation' ? 'img' : undefined;
    // setLabelAccessibleValue: a gauge's reading, on the label it is read from.
    const reading = ariaRole === 'progressbar' ? l.accessibleValue : undefined;
    // A generic box can't carry a name, so only a button or a graphic gets one;
    // a text label is read by what it says, as a screen reader reads a QLabel.
    const ariaLabel = ariaRole ? (l.accessibleName || (ariaRole === 'img' ? l.tooltip : undefined)) : undefined;
    // TLabel::announcesTextChanges: only with accessibleLabels on and the label in view.
    const ariaLive = manager.accessibleLabels && l.visible && l.liveRegion ? l.liveRegion : undefined;

    // A movie (setMovie) replaces the html content, like QLabel. The canvas
    // sits left-aligned / vertically centered (QLabel's default pixmap
    // alignment) and is clipped to the label's geometry.
    const movie = l.movie;
    if (movie) {
        style.display = 'flex';
        style.alignItems = 'center';
        style.justifyContent = 'flex-start';
        if (!hasQtImage) style.overflow = 'hidden';
    }
    if (!l.visible) style.display = 'none';

    const content = (
        <>
            {hasQtImage && pixmap.backgroundImage && <div className="label-pixmap" style={pixmap} />}
            {l.backgroundImage?.svg && <SvgLayer l={l} />}
            {movie
                ? <MovieCanvas player={movie} />
                // QLabel zeroes its QTextDocument's root frame margin, so the
                // wrapper adds no inset: the text sits at the contents rect,
                // inside the stylesheet padding applied inline on the outer
                // div — the extent getLabelSizeHint measures (see the CSS).
                : <div className="label-doc" dangerouslySetInnerHTML={{ __html: l.html }} />}
            {l.video && <VideoHost video={l.video} />}
        </>
    );

    return (
        <div
            className={hasQtImage ? 'label label--image' : 'label'}
            style={style}
            data-mudlet-label={l.name}
            title={l.tooltip}
            role={ariaRole}
            aria-label={ariaLabel || undefined}
            aria-valuenow={reading?.value}
            aria-valuemin={reading?.min}
            aria-valuemax={reading?.max}
            aria-live={ariaLive}
            tabIndex={keyboard ? 0 : undefined}
            onKeyDown={onKeyDown}
            onClick={onClick}
            onContextMenu={onContextMenu}
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
            onPointerMove={onPointerMove}
            onMouseEnter={l.onMouseEnter && (e => ref.current.onMouseEnter?.(buildMouseEvent(e)))}
            onMouseLeave={l.onMouseLeave && (e => ref.current.onMouseLeave?.(buildMouseEvent(e)))}
            onWheel={l.onWheel && (e => ref.current.onWheel?.(buildWheelEvent(e)))}
        >
            {/* The stylesheet's Qt `image`; the label's own custom properties say
                what it shows, so `:hover` rules can change it (see qtCss.ts). It
                sits outside the box that clips the rest to a border-radius. */}
            {hasQtImage && <div className="label-image" aria-hidden="true" />}
            {hasQtImage ? <div className="label-clip">{content}</div> : content}
        </div>
    );
}

/**
 * A label's SVG background, drawn the way TLabel paints it: as a layer of its
 * own inside the contents rect (inside the stylesheet border and padding),
 * scaled to fit with its aspect ratio kept and centred — over the label's
 * background colour and under its text. The outer box takes the label's padding
 * (`padding: inherit`) so the clip box inside it is exactly the contents rect,
 * which is also all TLabel's pixmap covers: a rotated or sheared document is cut
 * off there rather than spilling into the padding.
 *
 * The tint is QPainter's CompositionMode_SourceIn: the colour, wherever the
 * document is opaque — a CSS mask of the SVG over a fill. The rotation and shear
 * turn it about its centre; `rotate() matrix()` applies the shear first, as
 * QPainter::rotate() followed by shear() does, and QTransform::shear(sh, sv)
 * is the matrix (1, sv, sh, 1). Negative z-index keeps the layer under the
 * label's in-flow text while the label's own z-index keeps it above the
 * label's background.
 */
function SvgLayer({ l }: { l: LabelState }) {
    const url = `url("${l.backgroundImage!.url.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")`;
    const outer: React.CSSProperties = {
        position: 'absolute',
        inset: 0,
        padding: 'inherit',
        boxSizing: 'border-box',
        zIndex: -1,
        pointerEvents: 'none',
    };
    const clip: React.CSSProperties = { position: 'relative', width: '100%', height: '100%', overflow: 'hidden' };
    const doc: React.CSSProperties = { position: 'absolute', inset: 0 };
    const fit = { size: 'contain', position: 'center', repeat: 'no-repeat' };
    if (l.svgTint) {
        Object.assign(doc, {
            backgroundColor: l.svgTint,
            maskImage: url, maskSize: fit.size, maskPosition: fit.position, maskRepeat: fit.repeat,
            WebkitMaskImage: url, WebkitMaskSize: fit.size, WebkitMaskPosition: fit.position, WebkitMaskRepeat: fit.repeat,
        });
    } else {
        Object.assign(doc, {
            backgroundImage: url, backgroundSize: fit.size, backgroundPosition: fit.position, backgroundRepeat: fit.repeat,
        });
    }
    if (l.svgRotation || l.svgShearX || l.svgShearY) {
        doc.transform = `rotate(${l.svgRotation ?? 0}deg) matrix(1, ${l.svgShearY ?? 0}, ${l.svgShearX ?? 0}, 1, 0, 0)`;
    }
    return (
        <div className="label-svg" style={outer}>
            <div style={clip}><div style={doc} /></div>
        </div>
    );
}

/** Where the VideoManager's <video> sits. The element is its own, not React's:
 *  it goes along, still playing, when the label moves to another window. */
function VideoHost({ video }: { video: SurfaceVideo }) {
    const ref = useRef<HTMLDivElement | null>(null);
    useLayoutEffect(() => {
        ref.current?.appendChild(video.element);
        video.attached();
    }, [video]);
    return <div ref={ref} className="label-video" />;
}

/** The <canvas> a MoviePlayer paints GIF frames onto. The drawing buffer is
 *  always the GIF's native size (putImageData ignores CSS scaling); the
 *  player's scale mode only changes the CSS box. */
function MovieCanvas({ player }: { player: MoviePlayer }) {
    const ref = useRef<HTMLCanvasElement | null>(null);
    useEffect(() => {
        player.attach(ref.current);
        return () => player.attach(null);
    }, [player]);
    const scale = player.scale;
    const style: React.CSSProperties = scale.mode === 'auto'
        ? { width: '100%', height: '100%' }
        : scale.mode === 'fixed'
            ? { width: scale.width, height: scale.height }
            : {};
    return <canvas ref={ref} width={player.gif.width} height={player.gif.height} style={style} />;
}

