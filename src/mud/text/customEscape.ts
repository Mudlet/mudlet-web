/**
 * Custom in-band escape sequences — Mudlet's setCustomEscapeDelimiters().
 *
 * A game (BatMUD's ESC<nn…ESC>nn is the one it was written for) wraps
 * out-of-band data in delimiters of its own choosing inside the ordinary text
 * stream. Once a script registers the delimiters, every frame from the server
 * goes through {@link CustomEscapeParser.process} before ANSI parsing: each
 * completed `open code arg sep body close code` frame is taken out of the text
 * and handed to Lua as sysCustomEscapeReceived(code, arg, body), and only what
 * is left is shown. A port of TBuffer::processCustomEscapeStream and its
 * helpers, working on the same raw bytes (one char per byte) desktop does.
 *
 * `visualCodes` names codes that are formatting rather than data: those are
 * turned into SGR sequences on the visible text, or into `#RRGGBB` / `#,RRGGBB`
 * / `#r` markup inside a data frame's body. `inlineCodes` are data frames whose
 * body is also put back into the visible text (a link's label, say).
 *
 * One parser per profile, owned by the session so it outlives a reconnect, as
 * the delimiters on desktop's Host do.
 */

export interface CustomVisualCodes {
    reset?: string;
    fg?: string;
    bg?: string;
    bold?: string;
    italic?: string;
    underline?: string;
    blink?: string;
    reset2?: string;
    inlineCodes?: string[];
}

interface EscapeFrame {
    code: string;
    arg: string;
    body: string;
}

interface StyleState {
    /** The colour as an SGR parameter list, for putting it back on visible text. */
    fgSgr: string;
    bgSgr: string;
    /** `RRGGBB` when a visual code set it — what a body's markup can name. */
    fgHex: string | null;
    bgHex: string | null;
    hasFg: boolean;
    hasBg: boolean;
    bold: boolean;
    italic: boolean;
    underline: boolean;
    blink: boolean;
}

const MAX_HEADER_BYTES = 256;
const MAX_BODY_BYTES = 65536;
const MAX_NESTING_DEPTH = 16;

function decodeBytes(bytes: string): string {
    const buf = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) buf[i] = bytes.charCodeAt(i) & 0xff;
    return new TextDecoder('utf-8').decode(buf);
}

export type CustomEscapeListener = (code: string, arg: string, body: string) => void;

export class CustomEscapeParser {
    private open = '';
    private close = '';
    private argSep = '';
    private visual: Required<Omit<CustomVisualCodes, 'inlineCodes'>> & { inlineCodes: string[] } = CustomEscapeParser.noVisual();

    private carry = '';
    private header = '';
    private readingOpenHeader = false;
    private readingCloseHeader = false;
    private strippingCsi = false;
    private stack: EscapeFrame[] = [];
    private styleStack: StyleState[] = [];
    private tracked = { fg: '39', bg: '49', bold: false, italic: false, underline: false, blink: false };

    /** Called with each completed data frame, decoded from UTF-8. */
    listener: CustomEscapeListener | null = null;

    private static noVisual() {
        return { reset: '', fg: '', bg: '', bold: '', italic: '', underline: '', blink: '', reset2: '', inlineCodes: [] as string[] };
    }

    get active(): boolean {
        return this.open !== '' && this.close !== '';
    }

    /** All of it as byte strings (one char per byte), as the run is. */
    set(open: string, close: string, argSep: string, visual: CustomVisualCodes = {}): void {
        if (!open || !close) { this.clear(); return; }
        this.reset();
        this.open = open;
        this.close = close;
        this.argSep = argSep;
        const v = CustomEscapeParser.noVisual();
        for (const key of ['reset', 'fg', 'bg', 'bold', 'italic', 'underline', 'blink', 'reset2'] as const) {
            v[key] = visual[key] ?? '';
        }
        v.inlineCodes = [...(visual.inlineCodes ?? [])];
        this.visual = v;
    }

    clear(): void {
        this.reset();
        this.open = this.close = this.argSep = '';
        this.visual = CustomEscapeParser.noVisual();
    }

    /** TBuffer::resetCustomEscapeState — a frame left open is dropped. */
    private reset(): void {
        this.carry = '';
        this.header = '';
        this.readingOpenHeader = false;
        this.readingCloseHeader = false;
        this.strippingCsi = false;
        this.stack = [];
        this.styleStack = [];
        this.tracked = { fg: '39', bg: '49', bold: false, italic: false, underline: false, blink: false };
    }

    private isVisualTag(code: string): boolean {
        if (!code) return false;
        const v = this.visual;
        return [v.reset, v.fg, v.bg, v.bold, v.italic, v.underline, v.blink, v.reset2].some(c => c !== '' && c === code);
    }

    private isReset(code: string): boolean {
        return (this.visual.reset !== '' && code === this.visual.reset) || (this.visual.reset2 !== '' && code === this.visual.reset2);
    }

    private appendBody(text: string): void {
        const top = this.stack[this.stack.length - 1];
        if (top && top.body.length + text.length <= MAX_BODY_BYTES) top.body += text;
    }

    private applyVisualOpen(code: string, arg: string, out: string[]): void {
        if (this.isReset(code)) {
            this.styleStack = [];
            if (this.stack.length) this.appendBody('#r'); else out.push('\x1b[0m');
            return;
        }
        if (this.styleStack.length === 0) {
            const t = this.tracked;
            this.styleStack.push({
                fgSgr: t.fg, bgSgr: t.bg, fgHex: null, bgHex: null, hasFg: true, hasBg: true,
                bold: t.bold, italic: t.italic, underline: t.underline, blink: t.blink,
            });
        }
        const next = { ...this.styleStack[this.styleStack.length - 1] };
        const inBody = this.stack.length > 0;
        const v = this.visual;
        if (v.fg !== '' && code === v.fg) {
            const hex = arg.substring(0, 6);
            if (/^[0-9a-fA-F]{6}$/.test(hex)) {
                const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.substring(i, i + 2), 16));
                next.hasFg = true; next.fgHex = hex; next.fgSgr = `38;2;${r};${g};${b}`;
                if (inBody) this.appendBody('#' + hex); else out.push(`\x1b[${next.fgSgr}m`);
            }
        } else if (v.bg !== '' && code === v.bg) {
            const hex = arg.substring(0, 6);
            if (/^[0-9a-fA-F]{6}$/.test(hex)) {
                const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.substring(i, i + 2), 16));
                next.hasBg = true; next.bgHex = hex; next.bgSgr = `48;2;${r};${g};${b}`;
                if (inBody) this.appendBody('#,' + hex); else out.push(`\x1b[${next.bgSgr}m`);
            }
        } else if (v.bold !== '' && code === v.bold) {
            next.bold = true; if (!inBody) out.push('\x1b[1m');
        } else if (v.italic !== '' && code === v.italic) {
            next.italic = true; if (!inBody) out.push('\x1b[3m');
        } else if (v.underline !== '' && code === v.underline) {
            next.underline = true; if (!inBody) out.push('\x1b[4m');
        } else if (v.blink !== '' && code === v.blink) {
            next.blink = true; if (!inBody) out.push('\x1b[5m');
        }
        if (this.styleStack.length < MAX_NESTING_DEPTH) this.styleStack.push(next);
    }

    private applyVisualClose(code: string, out: string[]): void {
        if (this.isReset(code)) {
            this.styleStack = [];
            if (this.stack.length) this.appendBody('#r'); else out.push('\x1b[0m');
            return;
        }
        this.styleStack.pop();
        const last = this.styleStack[this.styleStack.length - 1];
        const v = this.visual;
        if (this.stack.length) {
            if (v.fg !== '' && code === v.fg) {
                this.appendBody(this.styleStack.length <= 1 || !last?.hasFg || !last.fgHex ? '#r' : '#' + last.fgHex);
            } else if (v.bg !== '' && code === v.bg) {
                this.appendBody(this.styleStack.length <= 1 || !last?.hasBg || !last.bgHex ? '#,r' : '#,' + last.bgHex);
            }
            return;
        }
        if (v.fg !== '' && code === v.fg) {
            out.push(`\x1b[${last?.hasFg ? last.fgSgr : '39'}m`);
        } else if (v.bg !== '' && code === v.bg) {
            out.push(`\x1b[${last?.hasBg ? last.bgSgr : '49'}m`);
        } else if (v.bold !== '' && code === v.bold) {
            if (!last?.bold) out.push('\x1b[22m');
        } else if (v.italic !== '' && code === v.italic) {
            if (!last?.italic) out.push('\x1b[23m');
        } else if (v.underline !== '' && code === v.underline) {
            if (!last?.underline) out.push('\x1b[24m');
        } else if (v.blink !== '' && code === v.blink) {
            if (!last?.blink) out.push('\x1b[25m');
        }
        if (this.styleStack.length === 1) this.styleStack = [];
    }

    /** Follow the SGR the visible text sets, so a visual close can put it back. */
    private track(params: string): void {
        const codes = params.split(';').map(p => parseInt(p, 10) || 0);
        const t = this.tracked;
        for (let k = 0; k < codes.length; k++) {
            const c = codes[k];
            if (c === 0) { t.fg = '39'; t.bg = '49'; t.bold = t.italic = t.underline = t.blink = false; }
            else if (c === 1) t.bold = true;
            else if (c === 3) t.italic = true;
            else if (c === 4) t.underline = true;
            else if (c === 5) t.blink = true;
            else if (c === 22) t.bold = false;
            else if (c === 23) t.italic = false;
            else if (c === 24) t.underline = false;
            else if (c === 25) t.blink = false;
            else if ((c >= 30 && c <= 37) || c === 39) t.fg = String(c);
            else if ((c >= 40 && c <= 47) || c === 49) t.bg = String(c);
            else if ((c === 38 || c === 48) && codes[k + 1] === 5 && k + 2 < codes.length) {
                const sgr = `${c};5;${codes[k + 2]}`;
                if (c === 38) t.fg = sgr; else t.bg = sgr;
                k += 2;
            } else if ((c === 38 || c === 48) && codes[k + 1] === 2 && k + 4 < codes.length) {
                const sgr = `${c};2;${codes[k + 2]};${codes[k + 3]};${codes[k + 4]}`;
                if (c === 38) t.fg = sgr; else t.bg = sgr;
                k += 4;
            }
        }
    }

    private emit(frame: EscapeFrame): void {
        this.listener?.(decodeBytes(frame.code), decodeBytes(frame.arg), decodeBytes(frame.body));
    }

    /** Take the custom escapes out of one run of server bytes, raising the
     *  event for each completed frame; returns what is left to show. A
     *  delimiter split across runs is carried to the next one. */
    process(incoming: string): string {
        if (!this.active) return incoming;
        const open = this.open, close = this.close, sep = this.argSep;
        const sv = this.carry + incoming;
        this.carry = '';
        const out: string[] = [];
        const maxDelim = Math.max(open.length, close.length, sep.length);
        const n = sv.length;
        let i = 0;

        while (i < n) {
            if (this.strippingCsi) {
                const ch = sv[i++];
                if (ch === '\xff') continue;
                if (ch === '[' || (ch >= ' ' && ch <= '?')) continue;
                this.strippingCsi = false;
                if (ch >= '@' && ch <= '~') continue;
                --i;
            }

            if (n - i < maxDelim) {
                const tail = sv.substring(i);
                if (open.startsWith(tail) || close.startsWith(tail) || (sep !== '' && sep.startsWith(tail))) {
                    this.carry = tail;
                    break;
                }
            }

            if (sv.startsWith(open, i)) {
                i += open.length;
                this.readingOpenHeader = true;
                this.readingCloseHeader = false;
                this.header = '';
                continue;
            }

            if (this.readingOpenHeader && sep !== '' && sv.startsWith(sep, i)) {
                i += sep.length;
                const code = this.header.substring(0, 2);
                const arg = this.header.length > 2 ? this.header.substring(2) : '';
                this.readingOpenHeader = false;
                this.header = '';
                if (this.isVisualTag(code)) this.applyVisualOpen(code, arg, out);
                else if (this.stack.length < MAX_NESTING_DEPTH) this.stack.push({ code, arg, body: '' });
                continue;
            }

            if (sv.startsWith(close, i)) {
                i += close.length;
                if (this.readingOpenHeader) {
                    const code = this.header.substring(0, 2);
                    const payload = this.header.length > 2 ? this.header.substring(2) : '';
                    this.readingOpenHeader = false;
                    this.header = '';
                    if (this.isVisualTag(code)) {
                        this.applyVisualOpen(code, '', out);
                        if (payload) {
                            if (this.stack.length) this.appendBody(payload); else out.push(payload);
                        }
                    } else if (this.stack.length < MAX_NESTING_DEPTH) {
                        this.stack.push({ code, arg: '', body: payload });
                    }
                }
                this.readingCloseHeader = true;
                this.header = '';
                continue;
            }

            const ch = sv[i++];

            if (this.readingOpenHeader) {
                const isData = this.header.length >= 2 && !this.isVisualTag(this.header.substring(0, 2));
                const max = isData ? MAX_BODY_BYTES : MAX_HEADER_BYTES;
                if (this.header.length < max) {
                    this.header += ch;
                } else {
                    this.readingOpenHeader = false;
                    if (this.stack.length) {
                        const top = this.stack[this.stack.length - 1];
                        if (top.body.length + this.header.length + 1 <= MAX_BODY_BYTES) top.body += this.header + ch;
                    } else {
                        out.push(this.header, ch);
                    }
                    this.header = '';
                }
            } else if (this.readingCloseHeader) {
                this.header += ch;
                if (this.header.length === 2) {
                    const closeCode = this.header;
                    this.readingCloseHeader = false;
                    this.header = '';
                    const top = this.stack[this.stack.length - 1];
                    if (this.isVisualTag(closeCode)) {
                        this.applyVisualClose(closeCode, out);
                    } else if (top && top.code === closeCode) {
                        const done = this.stack.pop()!;
                        this.emit(done);
                        const inline = this.visual.inlineCodes.includes(done.code);
                        if (this.stack.length) {
                            if (inline) this.appendBody(done.body);
                        } else if (inline) {
                            out.push(done.body);
                        }
                    } else if (top) {
                        this.appendBody(close + closeCode);
                    } else {
                        out.push(close, closeCode);
                    }
                }
            } else if (this.stack.length) {
                const top = this.stack[this.stack.length - 1];
                if (ch === '\x1b') {
                    if (i < n && sv[i] === '[') {
                        ++i;
                        this.strippingCsi = true;
                        while (i < n) {
                            const c = sv[i++];
                            if (c >= '@' && c <= '~') { this.strippingCsi = false; break; }
                        }
                    } else if (i === n) {
                        this.strippingCsi = true;
                    }
                } else if (top.body.length < MAX_BODY_BYTES) {
                    top.body += ch;
                } else {
                    const overflowed = this.stack.pop()!;
                    out.push(overflowed.body, ch);
                }
            } else {
                if (ch === '\x1b' && i < n && sv[i] === '[') {
                    let scan = i + 1;
                    while (scan < n && /[0-9;]/.test(sv[scan])) scan++;
                    if (scan < n && sv[scan] === 'm') this.track(sv.substring(i + 1, scan));
                }
                out.push(ch);
            }
        }
        return out.join('');
    }
}
