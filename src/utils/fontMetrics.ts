import { getFontGeneration } from './fontLoader';

// Default monospace stack used by the output panels — mirrors --font-mono in
// App.css. Used as the fallback family when the profile has no outputFont set.
const DEFAULT_MONO_STACK = `'Bitstream Vera Sans Mono', 'Cascadia Code', 'Fira Code', 'Consolas', 'Courier New', monospace`;

// Geyser calls calcFontSize on the per-constraint path (character-unit
// constraints), so a single re-layout of a large widget tree can reach it
// thousands of times. Allocating a canvas + 2D context per call costs ~41µs;
// the result depends only on (family, size), so measure once and reuse both the
// context and the answer. Measured over 5000 calls: 207ms → 0.1ms.
//
// …but only until a font loads: canvas resolves the family against the faces
// the document has *right now*, so a cell measured before the profile's own
// font arrives is a fallback's cell. The whole cache is dropped when the font
// generation moves (see fontLoader.getFontGeneration) rather than keyed by it,
// so the entries measured against the fallback don't linger.
let measureCtx: CanvasRenderingContext2D | null | undefined;

const measureCache = new Map<string, [number, number]>();
let measureCacheGeneration = -1;

/** What {@link measureMonospaceCell} takes a cell's width from: an "M", what
 *  this client's own column arithmetic has always used; a "W", the width
 *  TTextEdit draws a column in and `calcFontSize(window)` reports; or the
 *  average advance over printable ASCII, standing in for
 *  `QFontMetrics::averageCharWidth()` (canvas cannot read the font's own OS/2
 *  average) — the same on a monospaced font, narrower than a "W" otherwise. */
export type CellSample = 'M' | 'W' | 'average';
const PRINTABLE_ASCII = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i)).join('');

/**
 * Measures the pixel size of an average character cell for `family` at `size`
 * points. Backs Mudlet's `calcFontSize(...)` — scripts use the returned (w, h)
 * to pre-size miniconsoles for a column/row count. Font sizes are Qt point
 * sizes everywhere in the Mudlet API, and Mudlet Web renders them as CSS `pt`
 * (StickyOutputPanel), so the cell is measured at the CSS-px equivalent
 * (1pt = 4/3 px at 96dpi) to match both Mudlet's QFontMetrics numbers and what
 * the DOM actually paints. The width is measured via a canvas 2D context
 * (monospace fonts have a uniform advance, so any glyph works); height uses
 * the font bounding box ascent+descent when available, falling back to 1.2x
 * size which matches the line-height Qt's QFontMetrics reports for common
 * fonts.
 *
 * The numbers here are NOT rounded, even though Mudlet's are (QFontMetrics
 * answers in whole pixels). Qt can round because TTextEdit then *lays the text
 * out* on that same integer grid; the DOM lays it out on the font's real
 * fractional advance, so a rounded-down cell would hand this client's own
 * column arithmetic a column that does not exist. The classic case is
 * `getColumnCount`, which is `floor(usableWidth / cellW)`: at 11pt Fira Code
 * the true advance is 9.02px, and rounding it to 9 reports 26 columns for a
 * 234px console when only 25 fit — every padded row then folds its right-hand
 * value onto the next line.
 *
 * What DOES round: `calcFontSize`, because a Lua script multiplies what it
 * returns back up into a widget size — see the note there — and
 * {@link consoleRowHeight}, the whole-pixel row a miniconsole is drawn in,
 * which is the height calcFontSize reports.
 */
export function measureMonospaceCell(family: string, size: number, sample: CellSample = 'M'): [number, number] {
    const px = size * 4 / 3;
    const fallback: [number, number] = [px * 0.6, px * 1.2];
    if (typeof document === 'undefined') return fallback;
    const generation = getFontGeneration();
    if (generation !== measureCacheGeneration) {
        measureCache.clear();
        measureCacheGeneration = generation;
    }
    const cacheKey = `${family}|${size}|${sample}`;
    const hit = measureCache.get(cacheKey);
    if (hit) return hit;
    if (measureCtx === undefined) {
        measureCtx = document.createElement('canvas').getContext('2d');
    }
    const ctx = measureCtx;
    if (!ctx) return fallback;
    const stack = family && family.trim()
        ? `"${family.trim().replace(/[\\"]/g, '\\$&')}", ${DEFAULT_MONO_STACK}`
        : DEFAULT_MONO_STACK;
    ctx.font = `${px}px ${stack}`;
    const m = ctx.measureText(sample === 'W' ? 'W' : 'M');
    const ascent = m.fontBoundingBoxAscent;
    const descent = m.fontBoundingBoxDescent;
    const height = (typeof ascent === 'number' && typeof descent === 'number')
        ? ascent + descent
        : px * 1.2;
    const width = sample === 'average'
        ? ctx.measureText(PRINTABLE_ASCII).width / PRINTABLE_ASCII.length
        : m.width;
    const cell: [number, number] = [width, height];
    measureCache.set(cacheKey, cell);
    return cell;
}

/**
 * The height of one row of a script's miniconsole, in whole pixels: the font's
 * ascent + descent, rounded — the number `calcFontSize(window)` reports, and
 * what desktop draws a row in (`TTextEdit::mFontHeight`, from the integer
 * `QFontMetrics`).
 *
 * Scripts size a miniconsole by multiplying this number by the rows they want
 * (or pick the largest font whose rows fit a box), so a console that laid its
 * rows out at the stylesheet's roomier line-height instead drew ~30% more
 * height than it was given: the overflow scrolled the first rows out of view.
 * The row a miniconsole is drawn in and the row `calcFontSize`/`getRowCount`
 * count must be this one value.
 */
export function consoleRowHeight(family: string, size: number): number {
    return Math.max(1, Math.round(measureMonospaceCell(family, size)[1]));
}
