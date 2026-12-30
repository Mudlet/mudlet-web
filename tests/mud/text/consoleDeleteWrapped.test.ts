// @vitest-environment node
// ConsoleWrap_spec: deleting the first row of a wrapped line leaves the rest of
// it a line of its own, without the hanging indent the wrap padded it with
// (TBuffer::dropHangingIndent).
import { describe, it, expect } from 'vitest';
import { Console } from '../../../src/mud/text/Console';
import { AnsiAwareBuffer } from '../../../src/mud/text/FormatState';

const wrapped = () => {
    const console = new Console();
    console.setWrapWidth(10, 0, 2);
    const buffer = new AnsiAwareBuffer('aaaa bbbb cccc dddd');
    console.appendLine(buffer);
    console.wrapAppendedLine(buffer);
    return console;
};
const rows = (console: Console) => console.getLines(0, 10).filter(Boolean);

describe('deleteLine on a wrapped line', () => {
    it('turns the next row into a line of its own', () => {
        const console = wrapped();
        const before = rows(console);
        expect(before[1]).toMatch(/^ {2}\S/);
        console.moveTo(0);
        console.deleteLine();
        expect(rows(console)[0]).toBe(before[1].trimStart());
    });

    it('leaves the rows after a deleted continuation alone', () => {
        const console = wrapped();
        const before = rows(console);
        console.moveTo(1);
        console.deleteLine();
        expect(rows(console)).toEqual([before[0], ...before.slice(2)]);
    });
});
