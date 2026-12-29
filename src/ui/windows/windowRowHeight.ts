import type { ScriptWindowRenderData } from './types';
import { consoleRowHeight } from '../../utils/fontMetrics';

/**
 * The row height a text window is drawn in, in px, or undefined for the
 * stylesheet's line-height.
 *
 * - An MXP frame keeps the height pinned for it when it was opened — the
 *   unrounded cell, which the frame layout and its getRowCount also use. The
 *   miniconsole row below is rounded because the number it must match is
 *   calcFontSize's, and that one is whole pixels.
 * - A miniconsole draws its rows in the height `calcFontSize(window)` reports
 *   ({@link consoleRowHeight}), as desktop does: scripts size these consoles in
 *   rows of that height, so a roomier line-height overflowed the box they were
 *   given and scrolled the first rows out of view. The font is the one the
 *   window is drawn in — a style sheet's or its own, which WindowManager has
 *   already settled in `fontFamily` — or, failing that, the profile's: the one
 *   calcFontSize(window) measures.
 * - Everything else (the main console, user windows) keeps the stylesheet's.
 */
export function windowRowHeight(
    w: Pick<ScriptWindowRenderData, 'lineHeight' | 'isMiniConsole' | 'isMxpFrame' | 'fontFamily' | 'fontSize'>,
    profileFontFamily: string,
    profileFontSize: number,
): number | undefined {
    if (w.lineHeight !== undefined) return w.lineHeight;
    if (!w.isMiniConsole || w.isMxpFrame) return undefined;
    return consoleRowHeight(w.fontFamily ?? profileFontFamily, w.fontSize ?? profileFontSize);
}
