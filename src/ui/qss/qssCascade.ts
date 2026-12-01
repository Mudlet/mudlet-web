/**
 * A model of how Qt's style sheets reach a widget — what QStyleSheetStyle does
 * when it polishes one — over a tree of nodes standing in for the widgets
 * desktop Mudlet builds (see `src/scripting/qssWidgetTree.ts`).
 *
 * The browser renders style sheets through CSS (qtCss.ts), but several things
 * scripts read back are Qt's answer, not the browser's: the font a console's
 * text is drawn in, the size hint a label reports, the text a
 * `qproperty-text` puts in a label, the minimum a command line keeps. Those
 * depend on which rules *match the widget*, in Qt's sense:
 *
 *  - Selectors are matched from the widget out. A descendant combinator takes
 *    the nearest ancestor that fits and never tries a further one; a child
 *    combinator needs the parent to fit. `+` / `~` never match (Qt's widget
 *    nodes have no siblings to offer).
 *  - Only the widget's own pseudo-states are looked at; an ancestor's are not.
 *  - A function of a name (`:nth-child(odd)`) styles a sub-control and never
 *    the widget; one of anything else (`:nth-child(1)`) does not parse.
 *  - Qt stops reading a sheet at a selector it cannot parse and keeps the
 *    rules before it. A sheet that does not parse at all is read again as
 *    `* { … }`, which is how a bare `font-size: 17pt;` reaches everything
 *    under the widget it is set on.
 *  - A sheet nearer the widget wins over one further out, whatever their
 *    selectors; inside one sheet the more specific rule wins, then the later.
 */

/** A widget, as far as matching a selector against it goes. */
export interface QssNode {
    /** Its class and every class it inherits, most derived first (`TLabel`, `QLabel`, `QFrame`, `QWidget`). */
    classes: readonly string[];
    objectName: string;
    /** Dynamic and Qt properties an attribute selector can name; undefined is "no such property". */
    props?: Readonly<Record<string, string | undefined>>;
    /** States that hold for it (`enabled`); any other is off. */
    states?: ReadonlySet<string>;
    parent: QssNode | null;
    /** The style sheet set on this widget itself, if any. */
    sheet?: string;
}

type AttrOp = '' | '=' | '~=' | '|=' | '^=' | '$=' | '*=';
interface Compound {
    type: string | null; // null = any
    ids: string[];
    classes: string[]; // `.QLabel`: exactly that class
    attrs: { name: string; op: AttrOp; value: string }[];
    pseudos: { name: string; negated: boolean }[];
    /** A sub-control or a function pseudo — it styles part of the widget, never the widget. */
    subControl: boolean;
}
type Combinator = ' ' | '>' | '+' | '~';
interface Selector {
    /** Left to right; combinators[i] joins compounds[i] and compounds[i + 1]. */
    compounds: Compound[];
    combinators: Combinator[];
    specificity: number;
}
export interface QssRule {
    selectors: Selector[];
    declarations: [string, string][];
    order: number;
}

const IDENT = /^-?[A-Za-z_][\w-]*/;

class Reader {
    i = 0;
    constructor(readonly s: string) {}
    get atEnd(): boolean { return this.i >= this.s.length; }
    peek(): string { return this.s[this.i] ?? ''; }
    skipWs(): boolean {
        const start = this.i;
        while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
        return this.i > start;
    }
    ident(): string | null {
        const m = IDENT.exec(this.s.slice(this.i));
        if (!m) return null;
        this.i += m[0].length;
        return m[0];
    }
    /** A quoted string or an identifier, as an attribute value. */
    value(): string | null {
        const q = this.peek();
        if (q === '"' || q === "'") {
            const end = this.s.indexOf(q, this.i + 1);
            if (end < 0) return null;
            const v = this.s.slice(this.i + 1, end);
            this.i = end + 1;
            return v;
        }
        return this.ident();
    }
}

function parseCompound(r: Reader): Compound | null {
    const c: Compound = { type: null, ids: [], classes: [], attrs: [], pseudos: [], subControl: false };
    let any = false;
    if (r.peek() === '*') { r.i++; any = true; } else {
        const t = r.ident();
        if (t) { c.type = t; any = true; }
    }
    for (;;) {
        const ch = r.peek();
        if (ch === '#') {
            r.i++;
            const id = r.ident();
            if (!id) return null;
            c.ids.push(id);
        } else if (ch === '.') {
            r.i++;
            const cls = r.ident();
            if (!cls) return null;
            c.classes.push(cls);
        } else if (ch === '[') {
            r.i++;
            r.skipWs();
            const name = r.ident();
            if (!name) return null;
            r.skipWs();
            let op: AttrOp = '';
            const two = r.s.slice(r.i, r.i + 2);
            if (['~=', '|=', '^=', '$=', '*='].includes(two)) { op = two as AttrOp; r.i += 2; }
            else if (r.peek() === '=') { op = '='; r.i++; }
            let value = '';
            if (op) {
                r.skipWs();
                const v = r.value();
                if (v === null) return null;
                value = v;
                r.skipWs();
            }
            if (r.peek() !== ']') return null;
            r.i++;
            c.attrs.push({ name, op, value });
        } else if (ch === ':') {
            r.i++;
            if (r.peek() === ':') {
                r.i++;
                if (!r.ident()) return null;
                c.subControl = true;
                continue;
            }
            const negated = r.peek() === '!';
            if (negated) r.i++;
            const name = r.ident();
            if (!name) return null;
            if (r.peek() === '(') {
                r.i++;
                r.skipWs();
                if (!r.ident()) return null;
                r.skipWs();
                if (r.peek() !== ')') return null;
                r.i++;
                c.subControl = true;
                continue;
            }
            c.pseudos.push({ name: name.toLowerCase(), negated });
        } else {
            break;
        }
        any = true;
    }
    return any ? c : null;
}

function specificityOf(compounds: Compound[]): number {
    let a = 0, b = 0, cc = 0;
    for (const c of compounds) {
        a += c.ids.length;
        b += c.attrs.length + c.pseudos.length + c.classes.length;
        if (c.type) cc++;
    }
    return a * 0x10000 + b * 0x100 + cc;
}

/** One selector, up to the `,` or `{` after it; null when it does not parse. */
function parseSelector(r: Reader): Selector | null {
    const compounds: Compound[] = [];
    const combinators: Combinator[] = [];
    r.skipWs();
    for (;;) {
        const c = parseCompound(r);
        if (!c) return null;
        compounds.push(c);
        const ws = r.skipWs();
        const ch = r.peek();
        if (ch === ',' || ch === '{') break;
        if (ch === '>' || ch === '+' || ch === '~') {
            r.i++;
            r.skipWs();
            combinators.push(ch);
        } else if (ws) {
            combinators.push(' ');
        } else {
            return null;
        }
    }
    return { compounds, combinators, specificity: specificityOf(compounds) };
}

/** Declarations up to the closing `}`; null when they do not parse. */
function parseDeclarations(r: Reader): [string, string][] | null {
    const out: [string, string][] = [];
    for (;;) {
        r.skipWs();
        if (r.peek() === '}') { r.i++; return out; }
        if (r.atEnd) return null;
        if (r.peek() === ';') { r.i++; continue; }
        const prop = r.ident();
        if (!prop) return null;
        r.skipWs();
        if (r.peek() !== ':') return null;
        r.i++;
        let value = '';
        while (!r.atEnd && r.peek() !== ';' && r.peek() !== '}') {
            const ch = r.peek();
            if (ch === '"' || ch === "'") {
                const end = r.s.indexOf(ch, r.i + 1);
                if (end < 0) return null;
                value += r.s.slice(r.i, end + 1);
                r.i = end + 1;
            } else if (ch === '{') {
                return null;
            } else {
                value += ch;
                r.i++;
            }
        }
        out.push([prop.toLowerCase(), value.trim()]);
    }
}

/** The rules of `text`, up to the first that does not parse; whether all did. */
function parseRules(text: string, rules: QssRule[]): boolean {
    const r = new Reader(text);
    for (;;) {
        r.skipWs();
        if (r.atEnd) return true;
        const selectors: Selector[] = [];
        for (;;) {
            const sel = parseSelector(r);
            if (!sel) return false;
            selectors.push(sel);
            if (r.peek() === ',') { r.i++; continue; }
            break;
        }
        if (r.peek() !== '{') return false;
        r.i++;
        const declarations = parseDeclarations(r);
        if (!declarations) return false;
        rules.push({ selectors, declarations, order: rules.length });
    }
}

const PARSED = new Map<string, QssRule[]>();

/** A style sheet's rules, as Qt reads them (cached by text). */
export function parseQss(sheet: string): QssRule[] {
    const hit = PARSED.get(sheet);
    if (hit) return hit;
    const text = sheet.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules: QssRule[] = [];
    if (!parseRules(text, rules) && rules.length === 0) parseRules(`* {${text}}`, rules);
    if (PARSED.size > 512) PARSED.clear();
    PARSED.set(sheet, rules);
    return rules;
}

function attrValue(node: QssNode, name: string): string | undefined {
    if (name === 'objectName') return node.objectName;
    if (name === 'class') return node.classes[0];
    return node.props?.[name];
}

function compoundMatches(c: Compound, node: QssNode, subject: boolean): boolean {
    if (c.subControl && subject) return false;
    if (c.type && !node.classes.includes(c.type)) return false;
    for (const cls of c.classes) if (node.classes[0] !== cls) return false;
    for (const id of c.ids) if (node.objectName !== id) return false;
    for (const { name, op, value } of c.attrs) {
        const v = attrValue(node, name);
        if (v === undefined) return false;
        switch (op) {
            case '': break;
            case '=': if (v !== value) return false; break;
            case '~=': if (!v.split(/\s+/).includes(value)) return false; break;
            case '|=': if (v !== value && !v.startsWith(value + '-')) return false; break;
            case '^=': if (!v.startsWith(value)) return false; break;
            case '$=': if (!v.endsWith(value)) return false; break;
            case '*=': if (!v.includes(value)) return false; break;
        }
    }
    // An ancestor's states are not looked at, only the subject's.
    if (subject) {
        for (const { name, negated } of c.pseudos) {
            const on = node.states?.has(name) ?? (name === 'enabled');
            if (on === negated) return false;
        }
    }
    return true;
}

function selectorMatches(sel: Selector, node: QssNode): boolean {
    let i = sel.compounds.length - 1;
    if (!compoundMatches(sel.compounds[i], node, true)) return false;
    let at: QssNode | null = node;
    while (i > 0) {
        const comb = sel.combinators[i - 1];
        const want = sel.compounds[i - 1];
        if (comb === '>') {
            at = at!.parent;
            if (!at || !compoundMatches(want, at, false)) return false;
        } else if (comb === ' ') {
            let p: QssNode | null = at!.parent;
            while (p && !compoundMatches(want, p, false)) p = p.parent;
            if (!p) return false;
            at = p;
        } else {
            return false;
        }
        i--;
    }
    return true;
}

/**
 * The declarations that reach `node`, from every sheet set on it or on one of
 * its ancestors (and `outer`, laid under all of them — the application's),
 * in the order Qt applies them: the later entry wins.
 */
export function cascadeDeclarations(node: QssNode, outer: readonly string[] = []): [string, string][] {
    const chain: QssNode[] = [];
    for (let n: QssNode | null = node; n; n = n.parent) chain.unshift(n);
    const sheets = [...outer, ...chain.map(n => n.sheet).filter((s): s is string => !!s)];
    const out: [string, string][] = [];
    for (const sheet of sheets) {
        const matched: { spec: number; order: number; decls: [string, string][] }[] = [];
        for (const rule of parseQss(sheet)) {
            let best = -1;
            for (const sel of rule.selectors) {
                if (sel.specificity > best && selectorMatches(sel, node)) best = sel.specificity;
            }
            if (best >= 0) matched.push({ spec: best, order: rule.order, decls: rule.declarations });
        }
        matched.sort((a, b) => a.spec - b.spec || a.order - b.order);
        for (const m of matched) out.push(...m.decls);
    }
    return out;
}

/** The last value `props` gets from the cascade, by property name. */
export function cascadedValues(node: QssNode, outer: readonly string[] = []): Map<string, string> {
    const out = new Map<string, string>();
    for (const [prop, value] of cascadeDeclarations(node, outer)) out.set(prop, value);
    return out;
}

/** A `font-size` value in points: `pt` as given, `px` at the CSS 96 dpi. */
export function qssPointSize(value: string | undefined): number | null {
    const m = value?.match(/^\s*([\d.]+)\s*(pt|px)?\s*$/i);
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) return null;
    return m[2]?.toLowerCase() === 'px' ? Math.round(n * 72 / 96) : n;
}

/** A `font-family` value without its quotes. */
export function qssFamily(value: string | undefined): string | null {
    if (!value) return null;
    const first = value.split(',')[0].trim().replace(/^(["'])(.*)\1$/, '$2').trim();
    return first || null;
}

/** A length in whole pixels (`311px`, `311`). */
export function qssPixels(value: string | undefined): number | null {
    const m = value?.match(/^\s*(-?[\d.]+)\s*(px)?\s*$/i);
    if (!m) return null;
    const n = Math.trunc(Number(m[1]));
    return Number.isFinite(n) ? n : null;
}
