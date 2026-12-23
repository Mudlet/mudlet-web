import { describe, expect, it } from 'vitest';
import { CustomEscapeParser } from '../../../src/mud/text/customEscape';
import { MudClient } from '../../../src/mud/connection/MudClient';
import { EventBus } from '../../../src/core/EventBus';
import type { MudClientEvents } from '../../../src/mud/events';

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

// The parser as MudClient drives it: run by run, with the GA/EOR prompt marker
// out of band (desktop pops its '\xff' before parsing, so the marker is never
// part of a frame or a carried delimiter either), and through the text a read
// posts ahead of an encoding change (cTelnet::postHeldDataBeforeEncodingChange
// goes through printOnDisplay, so desktop's parser sees it too).
describe('custom escapes in the server stream', () => {
    const IAC = '\xFF', GA = '\xF9', SB = '\xFA', SE = '\xF0', DO = '\xFD';
    const charset = (body: string) => IAC + SB + '\x2A' + body + IAC + SE;

    function connect() {
        const bus = new EventBus<MudClientEvents>();
        const customEscape = new CustomEscapeParser();
        const frames: [string, string, string][] = [];
        customEscape.listener = (code, arg, body) => { frames.push([code, arg, body]); };
        customEscape.set(OPEN, CLOSE, SEP);
        const client = new MudClient(
            { url: 'ws://test.invalid', charsetEnabled: true, customEscape } as never, bus);
        // What reaches the screen, in order, with each GA/EOR prompt as '<GA>'.
        const log: string[] = [];
        bus.on('prompt', () => { log.push('<GA>'); });
        bus.on('flushLines', (groups) => { for (const g of groups) log.push(g.text); });
        return { client, frames, log };
    }

    it('posts the prompt before a frame the GA leaves open, and finishes the frame in the next read', () => {
        const { client, frames, log } = connect();
        client.feedTelnet(`HP 10> ${OPEN}10chan${SEP}hel` + IAC + GA);
        expect(log).toEqual(['<GA>', 'HP 10> ']);
        expect(frames).toEqual([]);
        client.feedTelnet(`lo${CLOSE}10after\r\n`);
        expect(frames).toEqual([['10', 'chan', 'hello']]);
        expect(log).toEqual(['<GA>', 'HP 10> ', 'after\n']);
    });

    it('carries a delimiter the GA cuts short and still posts the prompt', () => {
        const { client, frames, log } = connect();
        client.feedTelnet('HP 10> \x1b' + IAC + GA);
        expect(log).toEqual(['<GA>', 'HP 10> ']);
        client.feedTelnet(`<10c${SEP}x${CLOSE}10next\r\n`);
        expect(frames).toEqual([['10', 'c', 'x']]);
        expect(log).toEqual(['<GA>', 'HP 10> ', 'next\n']);
    });

    it('keeps a GA prompt a prompt when it closes a frame', () => {
        const { client, frames, log } = connect();
        client.feedTelnet(`HP> ${OPEN}10c${SEP}x${CLOSE}10` + IAC + GA);
        expect(frames).toEqual([['10', 'c', 'x']]);
        expect(log).toEqual(['<GA>', 'HP> ']);
    });

    it('takes a frame out of the text posted ahead of an encoding change', () => {
        const { client, frames, log } = connect();
        client.feedTelnet(IAC + DO + '\x2A');
        client.feedTelnet(`a${OPEN}10c${SEP}x${CLOSE}10b` + charset('\x01;BIG5') + 'c\r\n');
        expect(client.getServerEncoding()).toBe('big5');
        expect(frames).toEqual([['10', 'c', 'x']]);
        expect(log.join('')).toBe('abc\n');
    });

    it('carries a frame left open by the text ahead of an encoding change into the text after it', () => {
        const { client, frames, log } = connect();
        client.feedTelnet(IAC + DO + '\x2A');
        client.feedTelnet(`a${OPEN}10c${SEP}x` + charset('\x01;BIG5') + `y${CLOSE}10b\r\n`);
        expect(frames).toEqual([['10', 'c', 'xy']]);
        expect(log.join('')).toBe('ab\n');
    });
});
