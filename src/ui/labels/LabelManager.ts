import {
    cssTextToParts, extractQtAlignment, extractQtScaledContents, extractQtWordWrap, extractQtText,
    patchStyleSheetBackgroundColor,
} from './qtCss';
import type { MoviePlayer } from './gifMovie';
import type { SurfaceVideo } from '../video/VideoManager';
import { containsAnchorTag, linkStyledText, restyledText, type LinkStyleState } from './labelModel';
import { OverlayLayerOrder } from '../layout/overlayLayerOrder';

/** The point size of `.label`'s 12px (LabelOverlay.css) at the CSS 96 dpi. */
const LABEL_DEFAULT_FONT_PT = 9;

export interface LabelCreateOptions {
    /** Parent window id ('main' for main viewport). Defaults to 'main'. */
    parent?: string;
    x: number;
    y: number;
    width: number;
    height: number;
    /** Whether to draw the label's background fill. */
    fillBackground: boolean;
    /** Whether clicks pass through to whatever is underneath. */
    clickThrough?: boolean;
}

export interface LabelState {
    name: string;
    parent: string;
    x: number;
    y: number;
    width: number;
    height: number;
    fillBackground: boolean;
    clickThrough: boolean;
    visible: boolean;
    /** Inner HTML content set via echo()/setLabelText. */
    html: string;
    /** rgba 0..255 channels; alpha defaults to 255 when set via setBackgroundColor. */
    backgroundColor?: { r: number; g: number; b: number; a: number };
    /** Mudlet setBackgroundImage(labelName, imageLocation) — resolved CSS URL.
     *  Labels have no `mode` (unlike consoles): Mudlet just calls
     *  `QLabel::setPixmap()`, which paints the image at its native pixel size
     *  (no scaling), left-aligned and vertically centered, clipped to the
     *  label's geometry. `width`/`height` are the image's resolved intrinsic
     *  size (filled in asynchronously for SVGs, which otherwise have no CSS
     *  intrinsic size — see backgroundImageSize.ts); until resolved, or for
     *  formats CSS already sizes natively, they're left unset. */
    backgroundImage?: { url: string; width?: number; height?: number; svg?: boolean };
    /** Mudlet setSvgTint / setSvgRotation / setSvgShear. Like TLabel's, these
     *  belong to the label rather than to its SVG: they outlive a
     *  resetBackgroundImage and a new image, and one set before any SVG arrives
     *  applies the moment one does — only their own reset functions clear them.
     *  The tint is a CSS colour painted over the SVG's opaque pixels
     *  (CompositionMode_SourceIn); rotation is in degrees and the shear factors
     *  are QTransform::shear's. */
    svgTint?: string;
    svgRotation?: number;
    svgShearX?: number;
    svgShearY?: number;
    /** Qt-style CSS string set via setLabelStyleSheet; parsed at render time. */
    styleSheet?: string;
    /** Family set via `setFont(labelName, family)` — the widget font, which in
     *  Qt is a property of the QLabel itself and so is kept here rather than
     *  folded into `styleSheet`. A stylesheet `font-family` still wins over it
     *  at render, as QSS wins over a widget font in Qt. Always stored as the
     *  font database spells it (ScriptingAPI.resolveFontFamily), because
     *  Geyser.Label:setFont reads it straight back through getFont(). */
    fontFamily?: string;
    /** Point size set via `setFontSize(labelName, size)` — the other half of
     *  the widget font, kept and applied the same way as {@link fontFamily}. */
    fontSize?: number;
    /** Sticky Qt `alignment` widget property, captured from a
     *  `qproperty-alignment` declaration in any setStyleSheet call. In Qt,
     *  qproperty-* declarations set the widget property permanently — a later
     *  setStyleSheet that omits it does NOT revert it (ordinary style is
     *  replaced wholesale, but the property sticks). So we track it separately
     *  from `styleSheet` and re-apply it at render. Raw Qt value, e.g.
     *  "AlignLeft | AlignTop"; translated by qtAlignmentToFlex at render. */
    alignment?: string;
    /** Sticky Qt `scaledContents` widget property, captured from a
     *  `qproperty-scaledContents` declaration in any setStyleSheet call. When
     *  true, Qt's QLabel::setScaledContents scales the pixmap
     *  (setBackgroundImage) to fill the entire label instead of painting it at
     *  native size; LabelOverlay maps that to `background-size: 100% 100%`. Like
     *  `alignment`, it's a widget property that persists across a later
     *  stylesheet that omits it. */
    scaledContents?: boolean;
    /** Sticky Qt `wordWrap` widget property, captured from a
     *  `qproperty-wordWrap` declaration in any setStyleSheet call. QLabel
     *  defaults it to false (and TLabel never sets it), which is why label text
     *  in Mudlet runs past the widget edge and gets clipped instead of wrapping
     *  — LabelOverlay renders that as `white-space: nowrap`, and this property
     *  as `normal`. Sticky across a later stylesheet that omits it, like
     *  `alignment` and `scaledContents`. */
    wordWrap?: boolean;
    /** Mudlet setLinkStyle(labelName, linkColor, linkVisitedColor, underline) —
     *  styling for `<a>` links inside the label's HTML. Cleared by
     *  resetLinkStyle. Colors are any CSS color string (empty = leave default). */
    linkStyle?: { color?: string; visitedColor?: string; underline: boolean };
    /** Hrefs clicked in this label, tracked so `linkStyle.visitedColor` can be
     *  applied explicitly — CSS `:visited` only ever matches real browser
     *  history, so it never fires for the `send:`/`prompt:` pseudo-schemes label
     *  links use. Mirrors Mudlet's `TLabel::mVisitedLinks`, which exists for the
     *  same reason (Qt won't style them either). Only populated while a visited
     *  color is set, as Mudlet does. */
    visitedLinks?: Set<string>;
    /** The video shown over the label's text (Mudlet's setupVideoOutput). */
    video?: SurfaceVideo;
    /** What the last link-styling pass was given and made of it, so a styled
     *  tag read back with getLabelText can be given back as it was written —
     *  see labelModel.ts. */
    linkText?: LinkStyleState;
    /** Click handler installed by setLabelClickCallback. The event table mirrors
     *  Mudlet's `mudlet.mouse_button` shape: `{button, x, y, alt, ctrl, shift, meta}`. */
    onClick?: (event: LabelMouseEvent) => void;
    /** Pointer down (Mudlet release callback fires on mouseup; press is implicit). */
    onMouseDown?: (event: LabelMouseEvent) => void;
    /** Pointer up — Mudlet setLabelReleaseCallback. */
    onMouseUp?: (event: LabelMouseEvent) => void;
    /** Double-click — Mudlet setLabelDoubleClickCallback. */
    onDoubleClick?: (event: LabelMouseEvent) => void;
    /** Pointer move — Mudlet setLabelMoveCallback. */
    onMouseMove?: (event: LabelMouseEvent) => void;
    /** Wheel — Mudlet setLabelWheelCallback. event.angleDelta carries the scroll. */
    onWheel?: (event: LabelWheelEvent) => void;
    /** Pointer enter — Mudlet setLabelOnEnter. */
    onMouseEnter?: (event: LabelMouseEvent) => void;
    /** Pointer leave — Mudlet setLabelOnLeave. */
    onMouseLeave?: (event: LabelMouseEvent) => void;
    /** Tooltip text rendered via the title attribute. */
    tooltip?: string;
    /** Mudlet setLabelAccessibleName — the name a screen reader gives the
     *  label. Empty means none of its own: TLabelModel::effectiveAccessibleName
     *  then names it after the text it shows, or else its tooltip. */
    accessibleName?: string;
    /** Mudlet setLabelAccessibleRole — `true` for "button", `false` for "text",
     *  unset for "" (decided by the label's click and release callbacks, as
     *  TLabelModel::actsAsButton does). */
    accessibleButton?: boolean;
    /** Mudlet setLabelLiveRegion — how a change to the label's text is spoken
     *  while the profile's `accessibleLabels` setting is on. Unset is "off". */
    liveRegion?: LabelLiveRegion;
    /** Mudlet setLabelAccessibleValue — the reading a screen reader gives a
     *  label that shows an amount (a gauge's back label), already clamped to
     *  its range. Unset until set, and again once cleared. */
    accessibleValue?: LabelAccessibleValue;
    /** CSS cursor value (e.g. 'pointer', 'crosshair', 'none'). */
    cursor?: string;
    /** Animated GIF player installed by Mudlet's setMovie. Rendered as a
     *  <canvas> instead of the html content (QLabel shows one or the other). */
    movie?: MoviePlayer;
    /** A movie text has taken the place of: QLabel::setText drops the movie
     *  from the label's display, but TLabel still owns the QMovie, so the
     *  profile goes on counting it (getProfileStats().gifs) until setMovie
     *  replaces it or the label is deleted. Nothing drives it any more. */
    hiddenMovie?: MoviePlayer;
}

/** Event payload for label mouse callbacks. `button` is the Qt button *name*
 *  Mudlet reports ("LeftButton" / "RightButton" / "MidButton" / "NoButton" / …),
 *  so ported Geyser scripts that branch on `event.button == "LeftButton"` work. */
export interface LabelMouseEvent {
    button: string;
    /** Every button held while the event happened, as Qt button names in
     *  Qt's bit order (Mudlet's `event.buttons`, a Lua list): `["LeftButton"]`
     *  on a left press, empty on its release. */
    buttons: string[];
    x: number;
    y: number;
    globalX: number;
    globalY: number;
    alt: boolean;
    ctrl: boolean;
    shift: boolean;
    meta: boolean;
}

export interface LabelWheelEvent extends LabelMouseEvent {
    /** Mudlet's wheel deltas, flat on the event: `event.angleDeltaX` /
     *  `event.angleDeltaY`, in Qt's eighths of a degree (±120 per notch). */
    angleDeltaX: number;
    angleDeltaY: number;
    /** The same deltas nested, as Mudlet Web reported them before it matched
     *  Mudlet's shape. Kept so scripts written against it keep working. */
    angleDelta: { x: number; y: number };
}

type Listener = (labels: LabelState[]) => void;

/** TLabelLiveRegion, by the name setLabelLiveRegion takes and getLabelLiveRegion gives. */
export type LabelLiveRegion = 'off' | 'polite' | 'assertive';

/** What getLabelAccessibleRole reports (Host::labelAccessibleRole). */
export type LabelAccessibleRole = 'button' | 'progressbar' | 'graphic' | 'animation' | 'text';

/** A label's accessible reading (setLabelAccessibleValue): value within [min, max]. */
export interface LabelAccessibleValue { value: number; min: number; max: number }

const BLOCK_TAGS = /^(?:ADDRESS|BLOCKQUOTE|CENTER|DD|DIV|DL|DT|H[1-6]|HR|LI|OL|P|PRE|TABLE|TD|TH|TR|UL)$/;

/** QTextDocumentFragment::fromHtml(html).toPlainText(), simplified — the text
 *  TLabelModel's plainName() names a label after. A block or line break is a
 *  break in Qt's plain text, so it parts the words on either side here too,
 *  where textContent would run them together. */
export function labelPlainName(html: string): string {
    if (!html) return '';
    if (typeof document === 'undefined') return stripTagsNoDom(html.replace(/<br\s*\/?>/gi, ' ')).replace(/\s+/g, ' ').trim();
    const probe = document.createElement('div');
    probe.innerHTML = html;
    let out = '';
    const walk = (node: Node): void => {
        if (node.nodeType === 3) { out += node.nodeValue ?? ''; return; }
        if (node.nodeType !== 1) return;
        const tag = (node as Element).tagName.toUpperCase();
        if (tag === 'BR') { out += ' '; return; }
        if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'HEAD' || tag === 'TITLE') return;
        const block = BLOCK_TAGS.test(tag);
        if (block) out += ' ';
        for (const child of node.childNodes) walk(child);
        if (block) out += ' ';
    };
    walk(probe);
    // QString::simplified: every run of whitespace (U+00A0 included, as QChar::isSpace has it) is one space
    return out.replace(/[\s\u00a0]+/g, ' ').trim();
}

/** Qt::mightBeRichText, closely enough to tell a tag-carrying tooltip from plain text. */
function mightBeRichText(text: string): boolean {
    return /<\/?[a-zA-Z][^<>]*>|&[a-zA-Z]+;|&#\d+;/.test(text);
}

/** Runs the action behind an `<a href>` clicked inside a label — installed by
 *  ScriptingAPI, which owns the send/prompt/openUrl/Lua machinery the schemes
 *  map onto (see {@link LabelManager.setLinkActivator}). */
type LinkActivator = (href: string) => void;

// Lua callers can pass nil or percentage strings ("12.5%") through createLabel /
// moveWindow / resizeWindow — `Number(...)` then yields NaN, which React would
// emit as `left: NaN` and warn about. Coerce non-finite inputs to 0 so the
// label still renders (matches Mudlet's int-cast behaviour) instead of
// poisoning the inline style.
/** `html` with every `<…>` run dropped: from each `<` up to the next `>`, and
 *  text after a `<` that never closes kept as is. The same string the regex
 *  `/<[^>]*>/g` replace gave, as a scanner — only renderedText's no-DOM
 *  fallback reads it, to decide whether a label is empty, and it never goes
 *  back into HTML. Exported for tests. */
export function stripTagsNoDom(html: string): string {
    let out = '';
    let i = 0;
    while (i < html.length) {
        const open = html.indexOf('<', i);
        if (open === -1) return out + html.slice(i);
        const close = html.indexOf('>', open + 1);
        if (close === -1) return out + html.slice(i);
        out += html.slice(i, open);
        i = close + 1;
    }
    return out;
}

/** The text `html` renders to, trimmed — QTextDocumentFragment::toPlainText
 *  as TLabel::sizeHint reads it. Exported for tests. */
export function renderedText(html: string): string {
    if (!html) return '';
    if (typeof document === 'undefined') return stripTagsNoDom(html).trim();
    const probe = document.createElement('div');
    probe.innerHTML = html;
    return (probe.textContent ?? '').trim();
}

/** Width and height a label stylesheet's margin, border and padding add around
 *  the contents — what QStyleSheetStyle makes the QLabel's contentsMargins. Read
 *  off a detached probe, because a hint asked for straight after a restyle runs
 *  before React has rendered it. */
function stylesheetChrome(styleSheet?: string): { width: number; height: number } {
    if (!styleSheet || typeof document === 'undefined' || !document.body) return { width: 0, height: 0 };
    const parts = cssTextToParts(styleSheet);
    const probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden;box-sizing:content-box;';
    for (const [key, value] of Object.entries(parts.inline)) {
        if (value == null) continue;
        (probe.style as unknown as Record<string, string>)[key] = typeof value === 'number' ? `${value}px` : String(value);
    }
    document.body.appendChild(probe);
    try {
        const cs = getComputedStyle(probe);
        const sum = (...vals: string[]): number => vals.reduce((n, v) => n + (parseFloat(v) || 0), 0);
        const m = parts.margin;
        return {
            width: sum(cs.paddingLeft, cs.paddingRight, cs.borderLeftWidth, cs.borderRightWidth)
                + (m ? m.left + m.right : 0),
            height: sum(cs.paddingTop, cs.paddingBottom, cs.borderTopWidth, cs.borderBottomWidth)
                + (m ? m.top + m.bottom : 0),
        };
    } finally {
        probe.remove();
    }
}

function safeCoord(n: number): number {
    return Number.isFinite(n) ? n : 0;
}

/** A width or height: what safeCoord gives, but never below 0. QWidget::resize
 *  bounds a widget's size by its minimum, so desktop's resizeWindow("lbl", -20, 30)
 *  and createLabel(..., -10, -10) leave a 0-wide label behind, not a negative one. */
function safeSize(n: number): number {
    return Math.max(0, safeCoord(n));
}

/**
 * Natural size of a label's HTML, measured off-screen — the text extent
 * QLabel::sizeHint hands back, before the stylesheet's chrome is added.
 *
 * Always a detached probe, never the label's own element: a hint is what the
 * contents want whatever box the label has now, and a measurement taken inside
 * that box is bounded by it (a block-level echo `<div>` spans the whole label,
 * so the old in-place reading reported the box width, and an autoWidth label
 * could never grow). A probe also answers the same way before and after React
 * has mounted the label, where the two paths used to disagree by the 4px
 * document margin. The probe carries the `.label` class, so it picks up the
 * font a rendered label has, and is absolutely positioned with no width, so it
 * shrink-to-fits its content.
 *
 * No document margin: QLabel lays its rich text out with the root frame's
 * margin set to 0 (QLabelPrivate::ensureTextLayouted), which is why desktop's
 * hint for one 8pt line is exactly that line's height. An empty label still has
 * its one empty line, so it measures as a zero-width line rather than nothing.
 *
 * Null when there is no DOM, or no layout to read (a test environment).
 */
/** What the style sheets around a label (and its own, by Qt's cascade) give
 *  it that its size hint depends on — see ScriptingAPI.getLabelSizeHint. */
export interface InheritedLabelStyle {
    /** Font declarations (`font-size: 23pt;`), read after the label's own sheet. */
    font: string;
    minWidth?: number;
    minHeight?: number;
}

function measureHtmlContent(
    html: string, styleSheet: string | undefined, fontFamily: string | undefined, wordWrap: boolean,
): { width: number; height: number } | null {
    if (typeof document === 'undefined' || !document.body) return null;
    const probe = document.createElement('div');
    probe.className = 'label';
    probe.style.cssText = 'position:absolute;left:-99999px;top:0;display:block;padding:0;border:0;'
        // nowrap (from .label) for the reason the rendered label carries it:
        // QLabel's wordWrap is off, so the size a label "wants" is its text on
        // one line, broken only where the HTML breaks it.
        + 'visibility:hidden;width:auto;height:auto;min-width:0;min-height:0;';
    if (wordWrap) probe.style.whiteSpace = 'normal';
    // The widget font first, then the stylesheet's, which wins over it in Qt.
    if (fontFamily) probe.style.fontFamily = fontFamily;
    for (const prop of ['font-family', 'font-size', 'font-weight', 'font-style'] as const) {
        const found = styleSheet?.match(new RegExp(`(?:^|[;\\s{])${prop}\\s*:\\s*([^;}]+)`, 'i'));
        if (found) probe.style.setProperty(prop, found[1].trim());
    }
    const content = document.createElement('div');
    // A zero-width space keeps an empty label's one empty line, as QTextDocument
    // keeps an empty block.
    content.innerHTML = html || '​';
    probe.appendChild(content);
    document.body.appendChild(probe);
    try {
        const rect = probe.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) return null;
        return { width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
    } finally {
        probe.remove();
    }
}

/**
 * Run `fn` on the next animation frame, falling back to a macrotask where
 * rAF doesn't exist (tests, SSR). Deliberately not a microtask: notifications
 * can cascade — a listener may resize a label and notify again — and the
 * browser drains the whole microtask queue before yielding, so a
 * self-retriggering flush would freeze the tab outright. Both of these yield.
 */
const scheduleFlush: (fn: () => void) => void =
    typeof requestAnimationFrame === 'function'
        ? (fn) => { requestAnimationFrame(() => fn()); }
        : (fn) => { setTimeout(fn, 0); };

/** TLabelModel::actsAsButton: a role chosen for it, else whether it has a
 *  click or release callback to press — never while clicks pass through it. */
export function labelActsAsButton(lbl: Readonly<LabelState>): boolean {
    return !lbl.clickThrough && (lbl.accessibleButton ?? (!!lbl.onClick || !!lbl.onMouseUp));
}

/** TLabelModel::effectiveAccessibleName. */
export function effectiveAccessibleName(lbl: Readonly<LabelState>): string {
    if (lbl.accessibleName) return lbl.accessibleName;
    const text = labelPlainName(lbl.html);
    if (text) return text;
    const tip = lbl.tooltip ?? '';
    return mightBeRichText(tip) ? labelPlainName(tip) : tip.replace(/[\s\u00a0]+/g, ' ').trim();
}

/** Host::labelAccessibleRole: a button whatever it shows, then a progress bar
 *  while it holds an accessible value, else what it shows —
 *  a movie is an animation, an image with no text over it a graphic
 *  (TLabel::showsImage), anything else text. */
export function accessibleRole(lbl: Readonly<LabelState>): LabelAccessibleRole {
    if (labelActsAsButton(lbl)) return 'button';
    if (lbl.accessibleValue) return 'progressbar';
    if (lbl.movie) return 'animation';
    if (lbl.backgroundImage && labelPlainName(lbl.html) === '') return 'graphic';
    return 'text';
}

export class LabelManager {
    /** Where a press or release a label has no callback for goes: TLabel hands
     *  it to the window under the label (`parent`), which raises it as that
     *  window's sysWindowMousePressEvent / ReleaseEvent. Wired by MudSession. */
    onUnhandledMouse?: (kind: 'press' | 'release', parent: string, e: MouseEvent) => void;
    private readonly labels = new Map<string, LabelState>();
    // Labels bucketed by parent, insertion-ordered within each bucket (which is
    // the render/z order list() has always produced). Kept in sync at the four
    // mutation points — create, destroy, setParent, clearAll — so list() costs
    // O(labels in that parent) instead of O(all labels). A Geyser reflow calls
    // list() once per moved widget, so the old full scan made one layout pass
    // quadratic in the total label count.
    private readonly byParent = new Map<string, Map<string, LabelState>>();
    private readonly listeners = new Map<string, Set<Listener>>();
    private linkActivator: LinkActivator | null = null;
    /** The profile's `accessibleLabels` setting (Host::mAccessibleLabels): with it
     *  on, a label that acts as a button takes keyboard focus and is pressed with
     *  Space or Return, and a live region speaks its label's text changes. */
    private accessibleLabelsOn = false;

    private indexAdd(lbl: LabelState): void {
        let bucket = this.byParent.get(lbl.parent);
        if (!bucket) { bucket = new Map(); this.byParent.set(lbl.parent, bucket); }
        bucket.set(lbl.name, lbl);
    }

    private indexRemove(parent: string, name: string): void {
        const bucket = this.byParent.get(parent);
        if (!bucket) return;
        bucket.delete(name);
        if (bucket.size === 0) this.byParent.delete(parent);
    }

    // Public so LabelOverlay (and other overlay components sharing this
    // registry via the other managers) can read/subscribe to the wrapper
    // layer's z-index — see overlayLayerOrder.ts.
    constructor(readonly overlayZ: OverlayLayerOrder = new OverlayLayerOrder()) {}

    /** Returns true if a new label was created. Mudlet's createLabel returns
     *  false when a label with the same name already exists. */
    create(name: string, opts: LabelCreateOptions): boolean {
        if (this.labels.has(name)) return false;
        const parent = opts.parent ?? 'main';
        const state: LabelState = {
            name, parent,
            x: safeCoord(opts.x), y: safeCoord(opts.y),
            width: safeSize(opts.width), height: safeSize(opts.height),
            fillBackground: opts.fillBackground,
            clickThrough: opts.clickThrough ?? false,
            visible: true,
            html: '',
            // Mudlet's TLabel starts on rgb(32, 32, 32) whatever fillBackground
            // says — the flag decides whether the fill is painted, not what
            // colour it is, and getBackgroundColor reports the colour either way.
            backgroundColor: { r: 32, g: 32, b: 32, a: 255 },
            // ...and it gets there through TLabel::setBackgroundColor, which
            // writes the colour into the stylesheet (TMainConsole::createLabel),
            // so a fresh label's getLabelStyleSheet() reads the declaration back
            // and the fill is painted even with fillBackground off — desktop
            // does this deliberately, so an installed script's labels look the
            // same in both clients. A transparent label says so with
            // setBackgroundColor(name, 0, 0, 0, 0).
            styleSheet: patchStyleSheetBackgroundColor('', 32, 32, 32, 255),
        };
        this.labels.set(name, state);
        this.indexAdd(state);
        this.overlayZ.touch(parent, 'labels', name);
        this.notify(parent);
        return true;
    }

    has(name: string): boolean {
        return this.labels.has(name);
    }

    /** Read-only handle on a label's stored state, for the geometry/visibility/
     *  text getters (getWindowGeometry, windowVisible, getLabelText). */
    get(name: string): Readonly<LabelState> | undefined {
        return this.labels.get(name);
    }

    destroy(name: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.movie?.stop();
        lbl.hiddenMovie?.stop();
        this.labels.delete(name);
        this.indexRemove(lbl.parent, name);
        this.overlayZ.forget(lbl.parent, 'labels', name);
        this.notify(lbl.parent);
        // Last, as a script told of its end may make the label again.
        lbl.video?.lost();
        return true;
    }

    move(name: string, x: number, y: number): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        const nx = safeCoord(x), ny = safeCoord(y);
        // Skip the notify (and its overlay re-render) when nothing moved. Geyser
        // reflows re-issue moveWindow for every widget in a subtree, so closing a
        // pane — which repositions multiple sibling panes via _notifyAllReposition
        // — moves many widgets to the coordinates they already hold. Each of those
        // no-ops would otherwise rebuild the label list and re-render the overlay.
        if (lbl.x === nx && lbl.y === ny) return true;
        lbl.x = nx; lbl.y = ny;
        this.notify(lbl.parent);
        return true;
    }

    resize(name: string, width: number, height: number): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        const nw = safeSize(width), nh = safeSize(height);
        if (lbl.width === nw && lbl.height === nh) return true;
        lbl.width = nw; lbl.height = nh;
        this.notify(lbl.parent);
        return true;
    }

    /** Mudlet setWindow — reparent a label into another window's overlay
     *  ('main', a userwindow / miniconsole id, or a scroll box name). Both
     *  the old and the new parent's overlays re-render. */
    setParent(name: string, parent: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        if (lbl.parent !== parent) {
            const old = lbl.parent;
            this.indexRemove(old, name);
            lbl.parent = parent;
            this.indexAdd(lbl);
            this.overlayZ.forget(old, 'labels', name);
            this.overlayZ.touch(parent, 'labels', name);
            this.notify(old);
            this.notify(parent);
        }
        return true;
    }

    /** Mudlet `getLabelSizeHint(name)` → the label's preferred `{width,height}`:
     *  TLabel::sizeHint, which is QLabel's — the extent of the label's contents
     *  (its text laid out unwrapped, or its movie frame) plus the margin, border
     *  and padding its stylesheet puts around them. It never depends on the box
     *  the label has now, which is what lets Geyser's adjustSize/autoWidth grow a
     *  label as well as shrink it. Falls back to the configured geometry only
     *  where there is no layout to measure at all. null when no such label. */
    getSizeHint(name: string, inherited?: InheritedLabelStyle): { width: number; height: number } | null {
        const hint = this.contentSizeHint(name, inherited?.font);
        if (!hint || !inherited) return hint;
        // A style sheet's min-width / min-height holds the label at least that
        // big, which is the size it then asks for.
        return {
            width: Math.max(hint.width, inherited.minWidth ?? 0),
            height: Math.max(hint.height, inherited.minHeight ?? 0),
        };
    }

    private contentSizeHint(name: string, inheritedFont = ''): { width: number; height: number } | null {
        const lbl = this.labels.get(name);
        if (!lbl) return null;
        const svgHint = this.svgSizeHint(lbl);
        if (svgHint) return svgHint;
        const chrome = stylesheetChrome(lbl.styleSheet);
        // A raster image is QLabel's pixmap, and the pixmap is what it measures.
        const img = lbl.backgroundImage;
        if (!lbl.movie && img && !img.svg && img.width != null && img.height != null) {
            return { width: img.width + chrome.width, height: img.height + chrome.height };
        }
        if (lbl.movie) {
            const { width, height } = lbl.movie.gif;
            return { width: width + chrome.width, height: height + chrome.height };
        }
        // The label's own sheet is read first, so it wins over the font the
        // sheets around it give (Qt: the nearer sheet wins, whatever the selectors).
        const fontSheet = inheritedFont ? `${lbl.styleSheet ?? ''};${inheritedFont}` : lbl.styleSheet;
        const measured = measureHtmlContent(lbl.html, fontSheet, lbl.fontFamily, !!lbl.wordWrap);
        if (measured) return { width: measured.width + chrome.width, height: measured.height + chrome.height };
        return { width: lbl.width, height: lbl.height };
    }

    /**
     * TLabel::sizeHint for a label whose only content is an SVG background: the
     * document's own size plus the chrome (stylesheet margin, border and
     * padding) QLabel adds around its contents. QLabel's hint cannot see the
     * SVG layer, and Geyser's autoAdjustSize() sizes a label from the hint. A
     * label that does carry text or a movie keeps the ordinary hint, because
     * the SVG scales to fit whatever that asks for. Geyser.Label:new always
     * echoes an empty rich-text div, so "text" is what the HTML renders to, not
     * whether the string is empty. Null when this is not that case.
     */
    private svgSizeHint(lbl: LabelState): { width: number; height: number } | null {
        const img = lbl.backgroundImage;
        if (!img?.svg || img.width == null || img.height == null) return null;
        if (lbl.movie || renderedText(lbl.html) !== '') return null;
        const chrome = stylesheetChrome(lbl.styleSheet);
        return { width: img.width + chrome.width, height: img.height + chrome.height };
    }

    /** Mudlet setSvgTint(label, colour) — `color` is any CSS colour. */
    setSvgTint(name: string, color: string): boolean {
        return this.patchSvg(name, { svgTint: color });
    }

    /** Mudlet resetSvgTint(label). */
    resetSvgTint(name: string): boolean {
        return this.patchSvg(name, { svgTint: undefined });
    }

    /** Mudlet setSvgRotation(label, degrees); resetSvgRotation passes 0. */
    setSvgRotation(name: string, degrees: number): boolean {
        return this.patchSvg(name, { svgRotation: degrees || undefined });
    }

    /** Mudlet setSvgShear(label, shearX, shearY); resetSvgShear passes 0, 0. */
    setSvgShear(name: string, shearX: number, shearY: number): boolean {
        return this.patchSvg(name, { svgShearX: shearX || undefined, svgShearY: shearY || undefined });
    }

    /** Mudlet resetSvgTransform(label) — rotation and shear together; the tint stays. */
    resetSvgTransform(name: string): boolean {
        return this.patchSvg(name, { svgRotation: undefined, svgShearX: undefined, svgShearY: undefined });
    }

    private patchSvg(name: string, patch: Partial<LabelState>): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        Object.assign(lbl, patch);
        this.notify(lbl.parent);
        return true;
    }

    show(name: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        if (!lbl.visible) { lbl.visible = true; this.notify(lbl.parent); }
        return true;
    }

    hide(name: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        if (lbl.visible) { lbl.visible = false; this.notify(lbl.parent); }
        return true;
    }

    /** Shows a video over the label's text, and the label if it was hidden. */
    setVideo(name: string, video: SurfaceVideo): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        const old = lbl.video;
        lbl.video = video;
        // First, as the old one may hide the label at its end.
        if (old !== video) old?.lost();
        lbl.visible = true;
        this.notify(lbl.parent);
        return true;
    }

    /** Takes the video away again, unless the label shows another by now. */
    clearVideo(name: string, video: SurfaceVideo): void {
        const lbl = this.labels.get(name);
        if (lbl?.video !== video) return;
        lbl.video = undefined;
        this.notify(lbl.parent);
    }

    setHtml(name: string, html: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        // QLabel shows one content at a time — setText replaces a running
        // movie, so echo()/setLabelText after setMovie drops the animation.
        if (lbl.movie) { lbl.movie.stop(); lbl.hiddenMovie = lbl.movie; lbl.movie = undefined; }
        const styled = linkStyledText(html, lbl.linkStyle, lbl.visitedLinks, lbl.linkText, lbl.html);
        lbl.html = styled.text;
        lbl.linkText = styled.state;
        this.notify(lbl.parent);
        return true;
    }

    /** TLabel::reapplyLinkStyle: the links already shown are styled again from
     *  the text the last pass was given, after the link style or the visited
     *  links changed. A picture or movie took the text out, so there is none. */
    private reapplyLinkStyle(lbl: LabelState): void {
        if (!lbl.html || !lbl.linkText || !containsAnchorTag(lbl.html)) return;
        const styled = restyledText(lbl.linkStyle, lbl.visitedLinks, lbl.linkText);
        lbl.html = styled.text;
        lbl.linkText = styled.state;
    }

    /** Mudlet setMovie — install (or replace) the label's GIF player. */
    setMovie(name: string, player: MoviePlayer): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.movie?.stop();
        lbl.hiddenMovie?.stop();
        lbl.hiddenMovie = undefined;
        lbl.movie = player;
        // QLabel shows one content at a time: setMovie takes the text away.
        lbl.html = '';
        this.notify(lbl.parent);
        return true;
    }

    getMovie(name: string): MoviePlayer | null {
        return this.labels.get(name)?.movie ?? null;
    }

    /** Mudlet's `getProfileStats().gifs`: how many labels carry a movie, and
     *  how many of those are actually running. Deleting a label takes its movie
     *  out of both counts, since the label is where a movie lives. */
    movieStats(): { total: number; active: number } {
        let total = 0, active = 0;
        for (const lbl of this.labels.values()) {
            if (!lbl.movie) {
                if (lbl.hiddenMovie) total++;
                continue;
            }
            total++;
            if (lbl.movie.isPlaying) active++;
        }
        return { total, active };
    }

    /** Mudlet scaleMovie — autoscale tracks the label size (CSS 100%);
     *  autoscale=false freezes the scale at the label's current geometry.
     *  False when the label has no movie (matches Mudlet's warning case). */
    setMovieScale(name: string, autoscale: boolean): boolean {
        const lbl = this.labels.get(name);
        if (!lbl?.movie) return false;
        lbl.movie.scale = autoscale
            ? { mode: 'auto' }
            : { mode: 'fixed', width: lbl.width, height: lbl.height };
        this.notify(lbl.parent);
        return true;
    }

    setBackgroundColor(name: string, r: number, g: number, b: number, a = 255): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        // Matches Mudlet's TLabel::setBackgroundColor: the colour always goes
        // into the stylesheet — patched in place over a background-color
        // declaration already there, appended otherwise, and written as the
        // whole sheet when there is none — so getLabelStyleSheet() reads it
        // back (see patchStyleSheetBackgroundColor).
        lbl.styleSheet = patchStyleSheetBackgroundColor(lbl.styleSheet ?? '', r, g, b, a);
        // Recorded either way, not just on the no-stylesheet branch: this field
        // is what getBackgroundColor answers with, and a label that happened to
        // carry a stylesheet used to report the colour it had *before* the call.
        lbl.backgroundColor = { r, g, b, a };
        // Mudlet implicitly enables fill when the user sets a bg color.
        lbl.fillBackground = true;
        this.notify(lbl.parent);
        return true;
    }

    getBackgroundColor(name: string): { r: number; g: number; b: number; a: number } | null {
        return this.labels.get(name)?.backgroundColor ?? null;
    }

    /** `size` is the image's intrinsic size when it is already known (an SVG
     *  read synchronously out of the VFS); `svg` marks an SVG document, which
     *  is drawn as a layer of its own that fits the label rather than as a
     *  native-size pixmap. */
    setBackgroundImage(name: string, url: string, svg = false, size?: { width: number; height: number }): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.backgroundImage = { url, ...(svg ? { svg } : {}), ...(size ?? {}) };
        // A raster image goes in with QLabel::setPixmap, which empties the text;
        // an SVG is a layer of its own and leaves the text alone.
        if (!svg) lbl.html = '';
        this.notify(lbl.parent);
        return true;
    }

    /** Fills in the intrinsic pixel size resolved asynchronously for `url`
     *  (see backgroundImageSize.ts). No-ops if the label's image has since
     *  changed away from `url` (stale resolution racing a newer call). */
    setBackgroundImageSize(name: string, url: string, width: number, height: number): boolean {
        const lbl = this.labels.get(name);
        if (!lbl?.backgroundImage || lbl.backgroundImage.url !== url) return false;
        lbl.backgroundImage = { ...lbl.backgroundImage, url, width, height };
        this.notify(lbl.parent);
        return true;
    }

    /** TLabel::setBackgroundImage with an empty path: an empty pixmap, which
     *  takes away the picture (raster or SVG), a movie and — as setPixmap()
     *  does — the text. */
    clearPixmap(name: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.backgroundImage = undefined;
        if (lbl.movie) { lbl.movie.stop(); lbl.hiddenMovie = lbl.movie; lbl.movie = undefined; }
        lbl.html = '';
        this.notify(lbl.parent);
        return true;
    }

    resetBackgroundImage(name: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.backgroundImage = undefined;
        this.notify(lbl.parent);
        return true;
    }

    /** Mudlet `setFont(labelName, family)` on a label. An empty family clears
     *  the override, leaving the label on whatever it inherits. */
    setFont(name: string, family: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.fontFamily = family && family.trim() ? family : undefined;
        this.notify(lbl.parent);
        return true;
    }

    /** The label's own font family, or null when there is no such label.
     *  An existing label with no override reads as "" — the same "nothing set"
     *  answer a window with no override gives. */
    getFont(name: string): string | null {
        const lbl = this.labels.get(name);
        if (!lbl) return null;
        return lbl.fontFamily ?? '';
    }

    /** Mudlet `setFontSize(labelName, size)` on a label: the point size of its
     *  widget font. */
    setFontSize(name: string, size: number): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.fontSize = size;
        this.notify(lbl.parent);
        return true;
    }

    /**
     * The point size the label's text is drawn in, or null when there is no
     * such label. A stylesheet `font-size` wins over the widget font, as QSS
     * does in Qt; one in pixels is read as points at the CSS 96 dpi (QFont's
     * pointSizeF for a pixel-sized font). With neither, the `.label` default
     * of 12px.
     */
    getFontSize(name: string): number | null {
        const lbl = this.labels.get(name);
        if (!lbl) return null;
        const found = lbl.styleSheet?.match(/(?:^|[;\s{])font-size\s*:\s*([\d.]+)\s*(pt|px)?/i);
        if (found) {
            const value = Number(found[1]);
            if (Number.isFinite(value) && value > 0) {
                return found[2]?.toLowerCase() === 'pt' ? value : Math.round(value * 72 / 96);
            }
        }
        return lbl.fontSize ?? LABEL_DEFAULT_FONT_PT;
    }

    setStyleSheet(name: string, css: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.styleSheet = css;
        // qproperty-alignment is a Qt widget property, not transient style: once
        // set it sticks even when a later stylesheet omits it. Capture it here so
        // a restyle that drops the alignment keeps the previous one (an absent
        // declaration leaves lbl.alignment untouched).
        const align = extractQtAlignment(css);
        if (align !== undefined) lbl.alignment = align;
        // qproperty-scaledContents is likewise a sticky widget property.
        const scaled = extractQtScaledContents(css);
        if (scaled !== undefined) lbl.scaledContents = scaled;
        // ...as is qproperty-wordWrap, the opt-in to wrapping label text.
        const wrap = extractQtWordWrap(css);
        if (wrap !== undefined) lbl.wordWrap = wrap;
        // ...and qproperty-text, which Qt hands straight to QLabel::setText
        // as the style is applied — past TLabel's link-styling pass.
        const text = extractQtText(css);
        if (text !== undefined) lbl.html = text;
        this.notify(lbl.parent);
        return true;
    }

    /** Mudlet `setLinkStyle(labelName, linkColor, linkVisitedColor, underline)`. */
    setLinkStyle(name: string, color: string, visitedColor: string, underline: boolean): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.linkStyle = {
            color: color || undefined,
            visitedColor: visitedColor || undefined,
            underline,
        };
        this.reapplyLinkStyle(lbl);
        this.notify(lbl.parent);
        return true;
    }

    /**
     * Install the handler that runs a clicked label link (`<a href="send:…">`).
     * The manager itself has no scripting access, so LabelOverlay routes clicks
     * here and ScriptingAPI supplies the behaviour.
     */
    setLinkActivator(fn: LinkActivator | null): void {
        this.linkActivator = fn;
    }

    /**
     * A link inside `name`'s rich text was clicked. Records it as visited (when
     * a visited color is configured) and runs the activator — Mudlet's
     * `TLabel::slot_linkActivated`, which does the same two things in the same
     * order.
     */
    activateLink(name: string, href: string): void {
        const lbl = this.labels.get(name);
        if (lbl?.linkStyle?.visitedColor) {
            (lbl.visitedLinks ??= new Set()).add(href);
            this.reapplyLinkStyle(lbl);
            this.notify(lbl.parent);
        }
        this.linkActivator?.(href);
    }

    /** Mudlet `resetLinkStyle(labelName)` — drop any setLinkStyle override. */
    resetLinkStyle(name: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.linkStyle = undefined;
        // the styles written into the anchors would otherwise stay
        this.reapplyLinkStyle(lbl);
        this.notify(lbl.parent);
        return true;
    }

    /** Mudlet `clearVisitedLinks(labelName)` — forget which links were clicked,
     *  so they take the link colour again. */
    clearVisitedLinks(name: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.visitedLinks = undefined;
        this.reapplyLinkStyle(lbl);
        this.notify(lbl.parent);
        return true;
    }

    /** Mudlet `getLabelStyleSheet(name)` — the Qt-style CSS last set via
     *  {@link setStyleSheet}, with any {@link setBackgroundColor} declaration
     *  written into it (a new label starts with one), or `""` when none is set. Returns `undefined`
     *  when the label doesn't exist so the caller can distinguish that case. */
    getStyleSheet(name: string): string | undefined {
        const lbl = this.labels.get(name);
        if (!lbl) return undefined;
        return lbl.styleSheet ?? '';
    }

    setClickCallback(name: string, fn: ((e: LabelMouseEvent) => void) | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.onClick = fn;
        this.notify(lbl.parent);
        return true;
    }

    setMouseUpCallback(name: string, fn: ((e: LabelMouseEvent) => void) | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.onMouseUp = fn;
        this.notify(lbl.parent);
        return true;
    }

    setDoubleClickCallback(name: string, fn: ((e: LabelMouseEvent) => void) | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.onDoubleClick = fn;
        this.notify(lbl.parent);
        return true;
    }

    setMouseMoveCallback(name: string, fn: ((e: LabelMouseEvent) => void) | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.onMouseMove = fn;
        this.notify(lbl.parent);
        return true;
    }

    setWheelCallback(name: string, fn: ((e: LabelWheelEvent) => void) | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.onWheel = fn;
        this.notify(lbl.parent);
        return true;
    }

    setMouseEnterCallback(name: string, fn: ((e: LabelMouseEvent) => void) | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.onMouseEnter = fn;
        this.notify(lbl.parent);
        return true;
    }

    setMouseLeaveCallback(name: string, fn: ((e: LabelMouseEvent) => void) | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.onMouseLeave = fn;
        this.notify(lbl.parent);
        return true;
    }

    setTooltip(name: string, text: string | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.tooltip = text && text.length > 0 ? text : undefined;
        this.notify(lbl.parent);
        return true;
    }

    /** TLabelModel::setAccessibleName. An empty name hands naming back to the
     *  label's text and tooltip. */
    setAccessibleName(name: string, accessibleName: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        const next = accessibleName === '' ? undefined : accessibleName;
        if (lbl.accessibleName !== next) {
            lbl.accessibleName = next;
            this.notify(lbl.parent);
        }
        return true;
    }

    /** TLabelModel::effectiveAccessibleName: the name set, else the text the
     *  label shows, else its tooltip (read literally unless it is rich text,
     *  as Qt shows it). Undefined for a label that is not there. */
    getAccessibleName(name: string): string | undefined {
        const lbl = this.labels.get(name);
        if (!lbl) return undefined;
        return effectiveAccessibleName(lbl);
    }

    /** TLabelModel::setAccessibleButton — `undefined` decides by the callbacks. */
    setAccessibleButton(name: string, button: boolean | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        if (lbl.accessibleButton !== button) {
            lbl.accessibleButton = button;
            this.notify(lbl.parent);
        }
        return true;
    }

    /** Host::labelAccessibleRole. Undefined for a label that is not there. */
    getAccessibleRole(name: string): LabelAccessibleRole | undefined {
        const lbl = this.labels.get(name);
        if (!lbl) return undefined;
        return accessibleRole(lbl);
    }

    /** setLabelAccessibleValue / clearLabelAccessibleValue (`undefined`). The
     *  caller has checked the numbers; the value is clamped into the range. */
    setAccessibleValue(name: string, reading: LabelAccessibleValue | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        const next = reading && { ...reading, value: Math.min(Math.max(reading.value, reading.min), reading.max) };
        const cur = lbl.accessibleValue;
        if (cur?.value !== next?.value || cur?.min !== next?.min || cur?.max !== next?.max) {
            lbl.accessibleValue = next;
            this.notify(lbl.parent);
        }
        return true;
    }

    getAccessibleValue(name: string): LabelAccessibleValue | undefined {
        return this.labels.get(name)?.accessibleValue;
    }

    setLiveRegion(name: string, liveRegion: LabelLiveRegion): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        const next = liveRegion === 'off' ? undefined : liveRegion;
        if (lbl.liveRegion !== next) {
            lbl.liveRegion = next;
            this.notify(lbl.parent);
        }
        return true;
    }

    getLiveRegion(name: string): LabelLiveRegion | undefined {
        const lbl = this.labels.get(name);
        if (!lbl) return undefined;
        return lbl.liveRegion ?? 'off';
    }

    /** Host::setAccessibleLabels — every label's keyboard access follows it. */
    setAccessibleLabels(on: boolean): void {
        if (this.accessibleLabelsOn === on) return;
        this.accessibleLabelsOn = on;
        for (const parent of this.listeners.keys()) this.notify(parent);
    }

    get accessibleLabels(): boolean {
        return this.accessibleLabelsOn;
    }

    setClickThrough(name: string, value: boolean): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        if (lbl.clickThrough !== value) {
            lbl.clickThrough = value;
            this.notify(lbl.parent);
        }
        return true;
    }

    setCursor(name: string, cursor: string | undefined): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        lbl.cursor = cursor;
        this.notify(lbl.parent);
        return true;
    }

    raise(name: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        this.overlayZ.touch(lbl.parent, 'labels', name);
        this.notify(lbl.parent);
        return true;
    }

    lower(name: string): boolean {
        const lbl = this.labels.get(name);
        if (!lbl) return false;
        this.overlayZ.sink(lbl.parent, 'labels', name);
        this.notify(lbl.parent);
        return true;
    }

    /** Every label's name. */
    names(): string[] {
        return [...this.labels.keys()];
    }

    list(parent: string): LabelState[] {
        const bucket = this.byParent.get(parent);
        return bucket ? [...bucket.values()] : [];
    }

    subscribe(parent: string, fn: Listener): () => void {
        let set = this.listeners.get(parent);
        if (!set) { set = new Set(); this.listeners.set(parent, set); }
        set.add(fn);
        fn(this.list(parent));
        return () => {
            set!.delete(fn);
            if (set!.size === 0) this.listeners.delete(parent);
        };
    }

    clearAll(): void {
        const parents = new Set<string>();
        const videos: SurfaceVideo[] = [];
        for (const l of this.labels.values()) {
            parents.add(l.parent);
            l.movie?.stop();
            l.hiddenMovie?.stop();
            if (l.video) videos.push(l.video);
        }
        this.labels.clear();
        this.byParent.clear();
        for (const v of videos) v.lost();
        for (const p of parents) this.notify(p);
    }

    /**
     * Mark a parent's overlay dirty, flushed once on the next frame.
     *
     * A Geyser reflow re-issues moveWindow/resizeWindow for every widget in a
     * subtree (Geyser.Container:reposition recurses into every child), and
     * f2ce-tools' table resize walks every row and cell the same way. Notifying
     * synchronously per call meant one overlay re-render per widget — hundreds
     * of renders for a single layout pass. Qt has no equivalent cost, which is
     * why the same package stays smooth in desktop Mudlet.
     *
     * The whole cascade is synchronous, so it collapses into one flush per
     * parent afterwards. Listeners only ever saw the final state anyway — the
     * intermediate values were never painted, being on the same blocked task.
     * subscribe() keeps its synchronous first call so mounts stay immediate.
     */
    private dirty: Set<string> | null = null;
    private flushScheduled = false;

    private notify(parent: string): void {
        if (!this.listeners.has(parent)) return;
        (this.dirty ??= new Set()).add(parent);
        if (this.flushScheduled) return;
        this.flushScheduled = true;
        scheduleFlush(() => {
            this.flushScheduled = false;
            const parents = this.dirty;
            this.dirty = null;
            if (!parents) return;
            for (const p of parents) this.flushParent(p);
        });
    }

    /** Immediate, uncoalesced notification for one parent. */
    private flushParent(parent: string): void {
        const set = this.listeners.get(parent);
        if (!set) return;
        const list = this.list(parent);
        for (const fn of set) fn(list);
    }
}
