// @vitest-environment node
//
// A miniconsole draws its rows in the height calcFontSize(window) reports, as
// desktop does (TTextEdit::mFontHeight). It used to draw them at the
// stylesheet's line-height of 1.3, ~30% taller than the number scripts size
// with: a map console fitted to its box (largest font where rows * height
// fits) overflowed by a few rows, and the console, following its tail,
// scrolled the map's top rows out of view.
//
// The node environment has no canvas, so measurements take measureMonospaceCell's
// fallback (1.2 x the px size): 12pt is 16px, a 19.2px cell, a 19px row. That
// fraction is what tells the rounded row from the raw measurement here.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestRuntime, type TestRuntime } from '../createTestRuntime';
import type { ScriptWindowRenderData } from '../../src/ui/windows/types';
import { windowRowHeight } from '../../src/ui/windows/windowRowHeight';
import * as fontMetrics from '../../src/utils/fontMetrics';

describe('miniconsole row height', () => {
    let env: TestRuntime;
    let windows: ScriptWindowRenderData[] = [];
    beforeEach(async () => {
        windows = [];
        env = await createTestRuntime();
        env.session.windows.onWindowsChange = arr => { windows = arr; };
    });
    afterEach(() => { vi.restoreAllMocks(); env.dispose(); });

    const run = (code: string) => env.run(code);
    const win = (id: string) => windows.find(w => w.id === id)!;
    /** The row the layout draws `id` in, against a 12pt profile font. */
    const drawnRow = (id: string) => windowRowHeight(win(id), '', 12);
    const calcHeight = (id: string) => run(`local _, h = calcFontSize("${id}") return h`);

    it('is drawn in the height calcFontSize reports, through every font change', () => {
        run('createMiniConsole("rowmc", 0, 0, 200, 190)');
        expect(win('rowmc').isMiniConsole).toBe(true);
        expect(drawnRow('rowmc')).toBe(19);
        expect(drawnRow('rowmc')).toBe(calcHeight('rowmc'));

        run('setFontSize("rowmc", 20)');
        expect(drawnRow('rowmc')).toBe(32);
        expect(drawnRow('rowmc')).toBe(calcHeight('rowmc'));

        run('setFont("rowmc", "Ubuntu Mono")');
        expect(win('rowmc').fontFamily).toBe('Ubuntu Mono');
        expect(drawnRow('rowmc')).toBe(calcHeight('rowmc'));
    });

    it('counts its rows in the height it draws them in', () => {
        // No panel mounts here, so this is getRowCount's estimate from the
        // window's size (a mounted one also takes off the wrapper's padding):
        // 190px of 19px rows is 10 of them, where the raw 19.2px cell said 9.
        run('createMiniConsole("rowcount", 0, 0, 200, 190)');
        expect(run('return getRowCount("rowcount")')).toBe(10);
    });

    it('counts its rows in its own font, not a stylesheet\'s it does not draw in', () => {
        // A miniconsole always carries its own size inline, which a translated
        // sheet does not outrank, so its rows stay 19px under a 20pt sheet.
        // (The sheet is handed in directly: applying a real one needs a DOM.)
        run('createMiniConsole("rowqss", 0, 0, 200, 190)');
        vi.spyOn(env.api as unknown as { qssTextFont: () => unknown }, 'qssTextFont')
            .mockReturnValue({ family: null, size: 20 });
        expect(run('return getRowCount("rowqss")')).toBe(10);
        expect(drawnRow('rowqss')).toBe(calcHeight('rowqss'));
    });

    // Heights don't depend on the family without a canvas, so these look at
    // which family is drawn and which one is measured.
    describe('in a font a style sheet gives it', () => {
        /** The families a call measured. */
        const measured = (code: string) => {
            const spy = vi.spyOn(fontMetrics, 'consoleRowHeight');
            run(code);
            const families = spy.mock.calls.map(([family]) => family);
            spy.mockRestore();
            return families;
        };
        const expectFont = (id: string, family: string) => {
            expect(win(id).fontFamily).toBe(family);
            expect(run(`return getFont("${id}")`)).toBe(family);
            expect(measured(`calcFontSize("${id}")`)).toEqual([family]);
            expect(measured(`getRowCount("${id}")`)).toEqual([family]);
        };
        // Installing a real <style> tag needs a DOM; only the sheet's text matters here.
        beforeEach(() => {
            vi.spyOn(env.api as unknown as { styleTag: () => unknown }, 'styleTag').mockReturnValue({});
        });

        it.each(['setProfileStyleSheet', 'setAppStyleSheet'])('%s: draws and measures that font', set => {
            run('createMiniConsole("sheetmc", 0, 0, 200, 190)');
            run(`${set}([[TTextEdit { font-family: "Sheet Mono"; }]])`);
            expectFont('sheetmc', 'Sheet Mono');

            // As in Qt, the sheet's stays over one a script sets until it goes.
            env.session.windows.setFont('sheetmc', 'Own Mono');
            expectFont('sheetmc', 'Sheet Mono');
            run(`${set}("")`);
            expectFont('sheetmc', 'Own Mono');
        });

        it('leaves a user window, which is not drawn in it, reporting its own', () => {
            run('openUserWindow("sheetother", false)');
            env.session.windows.setFont('sheetother', 'Own Mono');
            run('setAppStyleSheet([[TTextEdit { font-family: "Sheet Mono"; }]])');
            expect(win('sheetother').fontFamily).toBe('Own Mono');
            expect(run('return getFont("sheetother")')).toBe('Own Mono');
            run('setAppStyleSheet("")');
        });

        it('follows the miniconsole into and out of a styled user window', () => {
            run('openUserWindow("sheetuw", false)');
            run('createMiniConsole("sheetmv", 0, 0, 200, 190)');
            env.session.windows.setFont('sheetmv', 'Own Mono');
            run('setUserWindowStyleSheet("sheetuw", [[TTextEdit { font-family: "Sheet Mono"; }]])');
            expectFont('sheetmv', 'Own Mono');
            run('setWindow("sheetuw", "sheetmv", 0, 0, true)');
            expectFont('sheetmv', 'Sheet Mono');
            run('setWindow("main", "sheetmv", 0, 0, true)');
            expectFont('sheetmv', 'Own Mono');
        });
    });

    it('marking a window a miniconsole tells the layout at once', () => {
        const wm = env.session.windows;
        wm.open('rowmark', { kind: 'text', title: 'rowmark', autoDock: false, ignoreHint: true });
        expect(win('rowmark').isMiniConsole).toBeUndefined();
        wm.markAsMiniConsole('rowmark');
        expect(win('rowmark').isMiniConsole).toBe(true);
    });

    it('leaves user windows on the stylesheet line-height', () => {
        run('openUserWindow("rowuw", false)');
        expect(win('rowuw').isMiniConsole).toBeUndefined();
        expect(drawnRow('rowuw')).toBeUndefined();
    });

    // A guard rather than a regression test: nothing flagged a window before.
    it('stops once the name is no longer a miniconsole', () => {
        run('createMiniConsole("rowgone", 0, 0, 200, 190)');
        run('deleteMiniConsole("rowgone")');
        run('openUserWindow("rowgone", false)');
        expect(win('rowgone').isMiniConsole).toBeUndefined();
    });
});

describe('windowRowHeight', () => {
    const base = { fontFamily: undefined, fontSize: undefined, lineHeight: undefined };

    it('keeps the height pinned for an MXP frame', () => {
        expect(windowRowHeight({ ...base, isMiniConsole: true, isMxpFrame: true, lineHeight: 17.5 }, '', 12)).toBe(17.5);
        expect(windowRowHeight({ ...base, isMiniConsole: true, isMxpFrame: true }, '', 12)).toBeUndefined();
    });

    it('falls back to the profile font a miniconsole without its own inherits', () => {
        expect(windowRowHeight({ ...base, isMiniConsole: true }, '', 15)).toBe(24);
        expect(windowRowHeight({ ...base, isMiniConsole: true, fontSize: 12 }, '', 15)).toBe(19);
    });
});
