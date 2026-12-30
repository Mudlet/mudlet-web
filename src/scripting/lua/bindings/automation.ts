import type { TriggerPatternType } from '../../../storage/schema';
import { parseQColor } from '../../../ui/labels/qColor';
import { perlRegexCompileError } from '../../../mud/triggers/TriggerEngine';
import type { BindingContext } from './context';

/**
 * Enable/disable/exists/kill for the six automation node types (scripts,
 * triggers, aliases, timers, keys, buttons), plus the perm* constructors that
 * create them from Lua and the toolbar/button state accessors.
 *  
 * Every one of these is a thin forward into ScriptingAPI, which in turn routes
 * through the engine callbacks so mutations land in the appStore tree.
 */
export function installAutomationBindings({ lua, api, dispatchCb, releaseCb }: BindingContext): void {
    // ── Script enable/disable ─────────────────────────────────────────────
    // Mudlet looks scripts up by name; toggling the flag cascades the
    // store subscription which loads/unloads Lua handlers synchronously.
    // Mudlet `enableScript(name)` / `disableScript(name)`. A missing name is a
    // caller bug and raises (in the Bridge.lua wrapper), but a name that simply
    // matches nothing answers (nil, message) — Other_spec pins that split, and
    // it lets a script probe for an optional package without pcall.
    // Why a perl pattern will not compile (nil when it does), for the creators
    // that refuse one: Bridge.lua's tempRegexTrigger, permRegexTrigger,
    // tempComplexRegexTrigger, tempAlias and permAlias. `forTrigger` drops the
    // newlines first, as a trigger compiles its patterns.
    lua.global.set('__mudlet_regex_compile_error', (pattern: unknown, forTrigger: unknown) =>
        perlRegexCompileError(String(pattern ?? ''), forTrigger === true) ?? undefined);
    lua.global.set('__enableScript', (name: unknown) => api.enableScript(String(name ?? '')));
    lua.global.set('__disableScript', (name: unknown) => api.disableScript(String(name ?? '')));
    // Rollback hook for permScript: a body that raises as it is compiled in
    // must leave nothing behind, and Mudlet deletes the half-built TScript for
    // exactly that reason. Takes the numeric id permScript just returned so it
    // can only ever remove the one it created, never a same-named sibling.
    lua.global.set('__mudlet_removeScriptById', (id: unknown) => api.removeScriptById(Number(id)));
    // What the body permScript/setScript just installed raised as the engine
    // ran it (the one and only run), or nil when it ran cleanly.
    lua.global.set('__mudlet_scriptLoadError', (id: unknown) => api.scriptLoadError(Number(id)));
    // Mudlet permScript(name, parent, luaCode) — creates a persisted script
    // under an existing script group (parent="" → root). Returns the new
    // script's id (UUID string) or -1 on failure. The Bridge.lua wrapper
    // coerces nil args before calling.
    lua.global.set('__mudlet_permScript', (name: unknown, parent: unknown, code: unknown) =>
        api.permScript(String(name ?? ''), String(parent ?? ''), String(code ?? '')));
    // Mudlet permRegexTrigger(name, parent, regexes, luaCode). The Bridge.lua
    // wrapper flattens the regex table to a \x01-delimited string (wasmoon's
    // JS proxy for Lua tables doesn't iterate reliably from JS); we split it
    // back here. An empty regexes string means "create a group".
    lua.global.set('__mudlet_permRegexTrigger', (name: unknown, parent: unknown, regexesStr: unknown, code: unknown) => {
        const s = String(regexesStr ?? '');
        const regexes = s.length === 0 ? [] : s.split('\x01');
        return api.permRegexTrigger(String(name ?? ''), String(parent ?? ''), regexes, String(code ?? ''));
    });
    /**
     * Mudlet `tempComplexRegexTrigger(...)`, minus the parts Bridge.lua keeps
     * for itself (the callback, the sound, the expiry count).
     *
     * `patternsStr` is `type\x02text` pairs joined by `\x01`, so one call can
     * carry the regex plus the colour patterns the fgColor/bgColor arguments
     * ask for — the same flatten/split convention permRegexTrigger uses, with
     * the pattern kind alongside each entry.
     */
    lua.global.set('__mudlet_tempComplexTrigger', (
        name: unknown, patternsStr: unknown, code: unknown,
        multiline: unknown, isFilter: unknown, multipleMatches: unknown,
        fireLength: unknown, delta: unknown, hlFg: unknown, hlBg: unknown, uncompiled?: unknown,
        cbId?: unknown, lineDoneId?: unknown,
    ) => {
        const raw = String(patternsStr ?? '');
        const patterns = (raw.length === 0 ? [] : raw.split('\x01')).map(entry => {
            const at = entry.indexOf('\x02');
            return {
                type: entry.slice(0, at) as TriggerPatternType,
                text: entry.slice(at + 1),
            };
        });
        // The highlight is the trigger's own built-in one, painted by the
        // engine exactly as a permanent trigger's is — every occurrence under
        // match-all, the groups rather than the whole match when there are
        // any. The colours are QColor(name) on desktop, so an SVG keyword
        // ("green" is 0,128,0) or a #hex, not a color_table entry
        // (mudlet-web#327).
        const toHex = (spec: unknown): string | undefined => {
            if (typeof spec !== 'string' || !spec) return undefined;
            const rgb = parseQColor(spec);
            return rgb ? '#' + rgb.map(c => c.toString(16).padStart(2, '0')).join('') : undefined;
        };
        const fg = toHex(hlFg);
        const bg = toHex(hlBg);
        const highlight = fg || bg ? { fg, bg } : undefined;
        return api.tempComplexTrigger({
            name: String(name ?? ''),
            patterns,
            code: String(code ?? ''),
            multiline: !!multiline,
            isFilter: !!isFilter,
            multipleMatches: !!multipleMatches,
            fireLength: Math.max(0, Math.trunc(Number(fireLength)) || 0),
            delta: Math.max(0, Math.trunc(Number(delta)) || 0),
            highlight,
            uncompiled: uncompiled === true,
            // The callback is let go of when the trigger is freed, as a plain
            // temp trigger's is: desktop's ~TTrigger unrefs its function.
            onFree: () => {
                if (typeof cbId === 'number') releaseCb(cbId);
                if (typeof lineDoneId === 'number') releaseCb(lineDoneId);
            },
            // Spends the expiry count, once per line the trigger matched.
            onLineDone: typeof lineDoneId === 'number'
                ? (matched) => {
                    lua.global.set('__mudlet_cb_arg', matched);
                    dispatchCb(lineDoneId, 'tempComplexRegexTrigger');
                }
                : undefined,
        });
    });
    // Mudlet permSubstringTrigger(name, parent, patterns, luaCode). Same
    // flatten/split convention as permRegexTrigger — Bridge.lua hands a
    // \x01-delimited string and we split it back here.
    lua.global.set('__mudlet_permSubstringTrigger', (name: unknown, parent: unknown, patternsStr: unknown, code: unknown) => {
        const s = String(patternsStr ?? '');
        const patterns = s.length === 0 ? [] : s.split('\x01');
        return api.permSubstringTrigger(String(name ?? ''), String(parent ?? ''), patterns, String(code ?? ''));
    });
    // Mudlet permBeginOfLineStringTrigger(name, parent, patterns, luaCode).
    // Same flatten/split convention as permSubstringTrigger; each pattern
    // matches only at the start of the line. Empty patterns → trigger group.
    lua.global.set('__mudlet_permBeginOfLineStringTrigger', (name: unknown, parent: unknown, patternsStr: unknown, code: unknown) => {
        const s = String(patternsStr ?? '');
        const patterns = s.length === 0 ? [] : s.split('\x01');
        return api.permBeginOfLineStringTrigger(String(name ?? ''), String(parent ?? ''), patterns, String(code ?? ''));
    });
    // Mudlet permExactMatchTrigger(name, parent, patterns, luaCode). Same
    // flatten/split convention as permSubstringTrigger; each pattern matches
    // only on full-line equality. Empty patterns → trigger group.
    lua.global.set('__mudlet_permExactMatchTrigger', (name: unknown, parent: unknown, patternsStr: unknown, code: unknown) => {
        const s = String(patternsStr ?? '');
        const patterns = s.length === 0 ? [] : s.split('\x01');
        return api.permExactMatchTrigger(String(name ?? ''), String(parent ?? ''), patterns, String(code ?? ''));
    });
    // Mudlet permPromptTrigger(name, parent, luaCode). Persistent trigger
    // that fires on every server prompt line (GA/EOR); no text pattern.
    lua.global.set('__mudlet_permPromptTrigger', (name: unknown, parent: unknown, code: unknown) =>
        api.permPromptTrigger(String(name ?? ''), String(parent ?? ''), String(code ?? '')));
    // Mudlet permAlias(name, parent, regex, luaCode). Pattern is a single
    // PCRE string (Mudlet's TAlias.mRegexCode). Returns the new id or -1.
    lua.global.set('__mudlet_permAlias', (name: unknown, parent: unknown, pattern: unknown, code: unknown) =>
        api.permAlias(String(name ?? ''), String(parent ?? ''), String(pattern ?? ''), String(code ?? '')));
    // Mudlet permTimer(name, parent, seconds, luaCode). One-shot timer
    // creation; the persistent-timer scheduler picks it up via the
    // store-subscription pipeline.
    lua.global.set('__mudlet_permTimer', (name: unknown, parent: unknown, delay: unknown, code: unknown) =>
        api.permTimer(String(name ?? ''), String(parent ?? ''), Number(delay) || 0, String(code ?? '')));
    // Mudlet permKey(name, parent, modifier, key, luaCode). modifier is the
    // Qt::KeyboardModifier int; -1 means "no modifier" (group form). key is
    // either a Qt::Key int or a string keycode — the JS side translates.
    lua.global.set('__mudlet_permKey', (name: unknown, parent: unknown, mod: unknown, key: unknown, code: unknown) => {
        // A Qt::Key int must stay a NUMBER: stringifying it here made it look
        // like a DOM code, so "F9" was stored as the literal "16777272" and
        // getKeyCode could never map it back.
        const k = typeof key === 'number' ? key : String(key ?? '');
        return api.permKey(
            String(name ?? ''),
            String(parent ?? ''),
            Number.isFinite(mod as number) ? Number(mod) : -1,
            k,
            String(code ?? ''),
        );
    });
    // Mudlet button/toolbar APIs operate on the persistent ButtonNode tree.
    // tempButton / tempButtonToolbar create transient entries; setButtonState
    // / getButtonState / setButtonStyleSheet / showToolBar / hideToolBar
    // mutate or read existing entries by name.
    lua.global.set('__mudlet_tempButton', (toolbar: unknown, name: unknown, orientation?: unknown) =>
        api.tempButton(
            String(toolbar ?? ''),
            String(name ?? ''),
            Number(orientation) || 0,
        ));
    lua.global.set('__mudlet_tempButtonToolbar', (name: unknown, orientation?: unknown, location?: unknown) =>
        api.tempButtonToolbar(
            String(name ?? ''),
            Number(orientation) || 0,
            Number(location) || 0,
        ));
    // Bridge.lua owns the argument contract and every refusal wording — see
    // "Button state" there. These only report what is present.
    // A button is given by name or by item ID; only a Lua number is an ID.
    const buttonRef = (v: unknown): string | number => typeof v === 'number' ? v : String(v ?? '');
    lua.global.set('__mudlet_button_kind', (name: unknown) => api.buttonKind(buttonRef(name)));
    lua.global.set('__setButtonState', (name: unknown, state: unknown) =>
        api.setButtonState(buttonRef(name), !!state));
    lua.global.set('__getButtonState', (name: unknown) =>
        api.getButtonState(buttonRef(name)));
    lua.global.set('__mudlet_clicked_button_state', () => api.clickedButtonState);
    lua.global.set('setButtonStyleSheet', (name: unknown, css: unknown) =>
        api.setButtonStyleSheet(String(name ?? ''), String(css ?? '')));
    lua.global.set('showToolBar', (name: unknown) =>
        api.setToolBarVisibility(String(name ?? ''), true));
    lua.global.set('hideToolBar', (name: unknown) =>
        api.setToolBarVisibility(String(name ?? ''), false));
    // Mudlet setScript(name, luaCode[, pos]) — replace the source of an
    // existing script. pos is 1-indexed; missing/non-numeric falls back to
    // 1. Returns true or -1.
    lua.global.set('setScript', (name: unknown, code: unknown, pos?: unknown) => {
        const n = typeof pos === 'number' && Number.isFinite(pos) ? pos : 1;
        return api.setScript(String(name ?? ''), String(code ?? ''), n);
    });
    // Mudlet getScript(name [, pos]) → code, count. JS returns {code,count}
    // or null; the Bridge.lua wrapper unpacks it to the two return values.
    lua.global.set('__getScript', (name: unknown, pos?: unknown) => {
        const n = typeof pos === 'number' && Number.isFinite(pos) ? pos : 1;
        return api.getScript(String(name ?? ''), n);
    });
    // A numeric argument targets a script-created temp trigger/alias by id.
    const itemTarget = (v: unknown): string | number =>
        (typeof v === 'number' ? v : String(v ?? ''));
    lua.global.set('enableTrigger', (name: unknown) => api.enableTrigger(itemTarget(name)));
    lua.global.set('disableTrigger', (name: unknown) => api.disableTrigger(itemTarget(name)));
    // Mudlet setTriggerStayOpen(name, lines). Keeps every trigger sharing
    // the name open for `lines` more lines this run only (transient chain
    // state, not the persisted fireLength); pass 0 to close after this line.
    lua.global.set('setTriggerStayOpen', (name: unknown, lines: unknown) =>
        api.setTriggerStayOpen(String(name ?? ''), Number(lines)));
    lua.global.set('enableTimer', (name: string) => api.enableTimer(String(name ?? '')));
    lua.global.set('disableTimer', (name: string) => api.disableTimer(String(name ?? '')));
    lua.global.set('enableAlias', (name: unknown) => api.enableAlias(itemTarget(name)));
    lua.global.set('disableAlias', (name: unknown) => api.disableAlias(itemTarget(name)));
    // A numeric argument targets a script-created temp key by id.
    const keyTarget = (v: unknown): string | number =>
        (typeof v === 'number' ? v : String(v ?? ''));
    lua.global.set('enableKey', (name: unknown) => api.enableKey(keyTarget(name)));
    lua.global.set('disableKey', (name: unknown) => api.disableKey(keyTarget(name)));

    // Mudlet `exists(nameOrId, type)`. With a string, returns the count of
    // items matching the name; with a number, returns 1 if a perm item
    // with that monotonic id lives in the named collection (else 0).
    // Type strings: "alias", "trigger", "timer", "key"/"keybind",
    // "button", "script". Unknown types return 0.
    lua.global.set('exists', (nameOrId: unknown, type: unknown) => {
        const key = typeof nameOrId === 'number'
            ? nameOrId
            : String(nameOrId ?? '');
        return api.exists(key, String(type ?? ''));
    });

    // Mudlet isActive(name|id, type [, checkAncestors]) → count of active
    // items matching the name (1/0 for an id). A number is treated as an id,
    // a string as a name (same convention as `exists`). With checkAncestors
    // every ancestor group must also be enabled for an item to count.
    lua.global.set('isActive', (nameOrId: unknown, type: unknown, checkAncestors?: unknown) => {
        const key = typeof nameOrId === 'number'
            ? nameOrId
            : String(nameOrId ?? '');
        return api.isActive(key, String(type ?? ''), !!checkAncestors);
    });

    // Mudlet tree-walkers. JS returns 0-indexed arrays / nested objects /
    // null-on-miss; Bridge.lua re-indexes to 1-based, rebuilds the nested
    // getProfileStats table, and shapes the misses as (false, errMsg).
    lua.global.set('__ancestors', (id: unknown, type: unknown) =>
        api.ancestors(Number(id), String(type ?? '')) ?? false);
    lua.global.set('__findItems', (name: unknown, type: unknown, exact?: unknown, cs?: unknown) =>
        api.findItems(String(name ?? ''), String(type ?? ''), exact !== false, cs !== false));
    // Backs the "invalid item type" refusals the tree-walking APIs share, so
    // each doesn't have to keep its own copy of the family list.
    lua.global.set('__isKnownItemType', (type: unknown) => api.isKnownItemType(String(type ?? '')));
    lua.global.set('__isAncestorsActive', (id: unknown, type: unknown) => {
        const r = api.isAncestorsActive(Number(id), String(type ?? ''));
        return r === null ? null : r;
    });
    lua.global.set('__getProfileStats', () => api.getProfileStats());
}

