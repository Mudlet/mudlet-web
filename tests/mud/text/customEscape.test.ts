import { describe, expect, it } from 'vitest';
import { CustomEscapeParser } from '../../../src/mud/text/customEscape';

const OPEN = '\x1b<', CLOSE = '\x1b>', SEP = '\x1b|';

function parser(visual = {}) {
    const p = new CustomEscapeParser();
    const seen: [string, string, string][] = [];
    p.listener = (code, arg, body) => { seen.push([code, arg, body]); };
    p.set(OPEN, CLOSE, SEP, visual);
    return { p, seen };
}

describe('CustomEscapeParser (setCustomEscapeDelimiters)', () => {
    it('passes text through untouched while it has no delimiters', () => {
        const p = new CustomEscapeParser();
        expect(p.active).toBe(false);
        expect(p.process('a\x1b<10x\x1b|y\x1b>10b')).toBe('a\x1b<10x\x1b|y\x1b>10b');
    });

    it('takes a frame out of the text and reports code, arg and body', () => {
        const { p, seen } = parser();
        expect(p.process(`before ${OPEN}10chan${SEP}hello${CLOSE}10 after`)).toBe('before  after');
        expect(seen).toEqual([['10', 'chan', 'hello']]);
    });

    it('marks up colour inside a body and shows an inline code\'s body', () => {
        const { p, seen } = parser({ reset: '00', fg: '20', inlineCodes: ['30'] });
        const out = p.process(`P ${OPEN}10c${SEP}${OPEN}20FF0000${SEP}Alert${CLOSE}20${CLOSE}10${OPEN}30cmd${SEP}Link${CLOSE}30!`);
        expect(out).toBe('P Link!');
        expect(seen).toEqual([['10', 'c', '#FF0000Alert#r'], ['30', 'cmd', 'Link']]);
    });

    it('turns a visual code on visible text into SGR', () => {
        const { p } = parser({ fg: '20' });
        expect(p.process(`${OPEN}2000FF00${SEP}green${CLOSE}20`)).toBe('\x1b[38;2;0;255;0mgreen\x1b[39m');
    });

    it('carries a delimiter split across runs', () => {
        const { p, seen } = parser();
        expect(p.process(`x${OPEN}10a${SEP}b\x1b`)).toBe('x');
        expect(p.process(`>10y`)).toBe('y');
        expect(seen).toEqual([['10', 'a', 'b']]);
    });

    it('drops a frame left open when cleared', () => {
        const { p, seen } = parser();
        p.process(`${OPEN}50incomplete\n`);
        p.clear();
        p.set(OPEN, CLOSE, SEP);
        expect(p.process('visible\n')).toBe('visible\n');
        expect(seen).toEqual([]);
    });
});
