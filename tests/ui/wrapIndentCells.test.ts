// @vitest-environment node
//
// A line's `text-indent` is its console's wrap indent minus the hanging indent,
// and it is inherited. A boxed character (cellRender.ts) is an inline-block, so
// it would apply that indent again to its own first line: its box stays in place
// and the glyph is drawn to the left or right of it. happy-dom does no layout,
// so this checks the computed style.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import { CELL_CLASS, cellsToHtml } from '../../src/mud/text/cellRender';

const css = readFileSync(new URL('../../src/App.css', import.meta.url), 'utf8');

describe('boxed characters in a line with a wrap indent', () => {
    it.each(['4ch', '-2ch'])('do not take the line\'s indent of %s', async (indent) => {
        const window = new Window();
        try {
            const style = window.document.createElement('style');
            style.textContent = css;
            window.document.head.appendChild(style);
            window.document.body.innerHTML =
                `<span class="output-msg-content" style="--wrap-indent: ${indent}">${cellsToHtml('é', s => s)}</span>`;
            const line = window.getComputedStyle(window.document.querySelector('.output-msg-content')!);
            const cell = window.getComputedStyle(window.document.querySelector(`.${CELL_CLASS}`)!);
            expect(line.textIndent).toBe(indent);
            expect(cell.display).toBe('inline-block');
            expect(cell.textIndent).toBe('0px');
        } finally {
            await window.happyDOM.close();
        }
    });
});
