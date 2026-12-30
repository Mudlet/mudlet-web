import type { BindingContext } from './context';
import { boundPx } from '../pixelBounds';
import { MAP_WIDGET_ID } from '../../../ui/windows/types';
import { LOOKS, MADE_KINDS, type Look, type MadeKind } from '../../../ui/PackageUi';
import type { CallerFrame } from '../../packagesOfCaller';

const MADE_KIND_SET = new Set<string>(MADE_KINDS);
const LOOK_SET = new Set<string>(LOOKS);
const isMadeKind = (kind: unknown): kind is MadeKind => typeof kind === 'string' && MADE_KIND_SET.has(kind);

/** Mudlet's docking-area codes → the side names WindowManager docks against
 *  ('main' = floating). Host::openWindow accepts BOTH the single letter and
 *  the spelled-out word, and Geyser passes the words — `dockPosition = "left"`
 *  straight from a UserWindow constructor, and `setDockPosition("left")` /
 *  `"floating"` afterwards. Listing only the letters meant every one of those
 *  missed and fell through to the 'right' default, so a package asking for a
 *  left dock got its panels stacked on the right. Anything genuinely
 *  unrecognised still falls back to 'right', matching Mudlet. */
const DOCKMAP: Record<string, string> = {
    r: 'right',    right: 'right',
    l: 'left',     left: 'left',
    t: 'top',      top: 'top',
    b: 'bottom',   bottom: 'bottom',
    f: 'main',     floating: 'main',
    main: 'main',
};

/** The point size TMainConsole::createUserWindow gives every new user window. */
const USER_WINDOW_DEFAULT_FONT_SIZE = 10;

/**
 * Creating and destroying the addressable UI surfaces Lua can open:
 * user windows, the map widget, mini-consoles, command lines, and scroll
 * boxes - plus windowType(), which reports what a given name resolves to.
 *
 * Deletion is the interesting half. Each destroy path has to free whatever
 * Lua-side callback slots the widget had bound before dropping it, or the
 * registry entry leaks for the lifetime of the runtime.
 */
export function installUserWindowBindings({
    lua,
    api,
    emitEvent,
    unregisterCb,
    overlayCmdLineActionCbIds,
    windowCmdLineActionCbIds,
    vfs,
}: BindingContext): void {
    /** profile.ini as it stands. Written on every change rather than held open
     *  as QSettings does, which comes to the same thing from a script's side:
     *  the file is current by the next pass of the event loop. */
    const writeProfileIni = (): void => {
        if (!vfs) return;
        try { vfs.writeFile(`${vfs.profilePath}/profile.ini`, api.profileIniContent()); }
        catch (err) { console.warn('[profile.ini] could not be written:', err); }
    };
    // Mudlet `windowType(name)` → kind string. Returns `(nil, errMsg)` when
    // the name doesn't resolve. The raw entry point hands JS `null` for the
    // miss case; the Bridge.lua wrapper re-shapes it into the multi-return.
    // Off-screen buffers (createBuffer) report "buffer".
    //
    // A scroll box, a command line and a text edit each have a name space of
    // their own, so one name can be more than one of them at once — and the
    // order below is the answer to that, not an accident: every by-name lookup
    // resolves to the scroll box until it is deleted, and only then to whatever
    // else wears the name.
    lua.global.set('__windowType', (window: unknown) => {
        if (typeof window !== 'string') return null;
        if (window === 'main') return 'main';
        if (api.labels.has(window)) return 'label';
        if (api.windows.isMiniConsole(window)) return 'miniconsole';
        if (api.windows.has(window)) return 'userwindow';
        if (api.scrollBoxes.has(window)) return 'scrollbox';
        if (api.cmdLines.has(window)) return 'commandline';
        if (api.textEdits.has(window)) return 'textedit';
        if (api.isBuffer(window)) return 'buffer';
        return null;
    });
    // Who made a window, and who set a part of the main window's look, from
    // the Lua stack Bridge.lua's callerFrames() hands over as source, what pairs.
    const framesOf = (flat: unknown[]): CallerFrame[] => {
        const frames: CallerFrame[] = [];
        for (let i = 0; i + 1 < flat.length; i += 2) frames.push({ source: String(flat[i]), what: String(flat[i + 1]) });
        return frames;
    };
    lua.global.set('__mudlet_madeExists', (kind: unknown, name: unknown): boolean =>
        isMadeKind(kind) && typeof name === 'string' && api.madeExists(kind, name));
    lua.global.set('__mudlet_madeBy', (kind: unknown, name: unknown, ...flat: unknown[]) => {
        if (!isMadeKind(kind) || typeof name !== 'string') return;
        api.noteMadeBy(kind, name, framesOf(flat));
    });
    lua.global.set('__mudlet_lookSetBy', (looks: unknown, ...flat: unknown[]) => {
        const named = String(looks).split(',').filter((look): look is Look => LOOK_SET.has(look));
        if (named.length > 0) api.noteLookSetBy(named, framesOf(flat));
    });
    // backgroundColorRefusal (TLuaInterpreterUI.cpp): only consoles and labels
    // have a background colour of their own; a scroll box, text edit or command
    // line takes its from a stylesheet, and one name can be several of those,
    // so each is named with the setter that does reach it. Null when the name
    // is none of them.
    lua.global.set('__backgroundColorRefusal', (name: unknown, reading: unknown) => {
        if (typeof name !== 'string') return null;
        const kinds: string[] = [];
        const setters: string[] = [];
        if (api.scrollBoxes.has(name)) { kinds.push('a scroll box'); setters.push('setProfileStyleSheet()'); }
        if (api.textEdits.has(name)) { kinds.push('a text edit'); setters.push('setTextEditStyleSheet()'); }
        if (api.cmdLines.has(name)) { kinds.push('a command line'); setters.push('setCmdLineStyleSheet()'); }
        if (kinds.length === 0) return null;
        return reading
            ? `'${name}' is ${kinds.join(' and ')}, whose background color cannot be read back`
            : `'${name}' is ${kinds.join(' and ')}, use ${setters.join(' or ')} to set its background`;
    });
    // Mudlet `openUserWindow(name, [restoreLayout, autoDock, dockingArea]) → true`.
    // Always returns true once the window registry has the panel. The handle
    // returned by ScriptingWindowsAPI.open is kept internal — userscripts
    // address windows by name everywhere else (write/move/resize/etc.), so
    // returning `true` (Mudlet shape) avoids leaking the handle object.
    lua.global.set('openUserWindow', (window: string, restoreLayout: boolean = true, autoDock: boolean = true, dockingArea?: string) => {
        // Mudlet leaves the 4th argument EMPTY when it is not passed, and
        // Host::openWindow then returns without touching placement; only a new
        // dock widget picks a side on its own (Qt::RightDockWidgetArea).
        const area = typeof dockingArea === 'string' && dockingArea
            ? (DOCKMAP[dockingArea.toLowerCase()] ?? 'right')
            : undefined;
        const existed = api.windows.has(window);
        if (!existed) api.noteUserWindowOpened(window);
        api.windows.open(window, {
            autoDock,
            // Only a freshly-created window falls back to the right dock.
            ...(area ? { dockingArea: area } : existed ? {} : { dockingArea: 'right' }),
            // restoreLayout=true means "come back where you were" — so the
            // saved hint WINS; only restoreLayout=false ignores it and uses
            // the dockingArea (Geyser passes "floating" in that branch and
            // then moves/resizes the window itself). Inverting these two
            // dropped every restoring userwindow into the default right dock.
            ignoreHint: !restoreLayout,
        });
        // An area given for a window that is ALREADY open re-docks it — open()
        // only reads dockingArea while creating. That re-dock is the whole of
        // Geyser.UserWindow:setDockPosition, so without it a package could
        // never move a panel out of the side it was born in.
        if (existed && area) api.windows.setDockArea(window, area);
        if (!existed) api.applyProfileWindowTitle(window);
        // Desktop has docked the window, shrunk the main console and raised
        // sysWindowResizeEvent by the time openUserWindow returns; commit the
        // layout now so getUserWindowSize / getMainWindowSize / getWindowGeometry
        // on the very next line agree with it. A window opened floating leaves
        // the dock layout alone, so it settles nothing: flushing there would
        // commit some earlier, unrelated change (a dock deleted a line before)
        // in the middle of a constructor that measured the main window before
        // the call and resolves its percentages against it straight after.
        if (api.windows.isDocked(window)) api.windows.settleLayout();
        // A handler this call runs — as the window is made, or as the layout
        // loads — can delete the window, or put another in its place under the
        // same name. Either way the one this call opened is gone, and desktop
        // (TMainConsole::placeUserWindow) stops there and says so.
        const opened = api.windows.record(window);
        const gone = () => !opened || api.windows.record(window) !== opened;
        const deleted = `userwindow '${window}' was deleted while it was being opened`;
        if (!existed) {
            // Host::openWindow gives a new user window a font of its own —
            // TMainConsole::createUserWindow's setFontSize(10), whatever size
            // main is in — so it neither starts at main's size nor follows a
            // later setFontSize("main", …). Desktop announces that font as
            // sysFontChangeEvent like any font change.
            api.windows.setFontSize(window, USER_WINDOW_DEFAULT_FONT_SIZE);
            api.windows.announceCreatedSize(window);
            api.raiseFontChangeEvent(window);
            if (gone()) return deleted;
            // A new dock asked to restore the layout loads the whole saved
            // layout, as mudlet::loadWindowLayout() does from placeUserWindow —
            // once per window, as its hasLayoutAlready flag has it.
            if (restoreLayout) {
                api.loadWindowLayout();
                if (gone()) return deleted;
            }
        }
        return true;
    });
    // Mudlet `openMapWidget([dockingArea | x, y [, w, h]]) → true`.
    //   no args            → restore saved layout, or right-dock if none
    //   (area)             → "f"/"floating", or "l"/"r"/"t"/"b" (or the full
    //                        word, any case) dock side; "" is the 0-arg form
    //   (x, y)             → floating at (x, y); width/height inherit the
    //                        saved hint (or panel defaults if none)
    //   (x, y, w, h)       → floating at given pixel position and size
    // Explicit args override the saved layout hint. Always returns true.
    lua.global.set('openMapWidget', (a?: unknown, b?: unknown, c?: unknown, d?: unknown) => {
        // 2- or 4-arg numeric form: floating at (x, y[, w, h]). A negative
        // coordinate means "leave it where it is" — that is how
        // resizeMapWidget reaches this call (openMapWidget(-1, -1, w, h)),
        // asking for a size without naming a position.
        if (typeof a === 'number' && typeof b === 'number') {
            const hasSize = c !== undefined && d !== undefined;
            const keepPosition = Number(a) < 0 && Number(b) < 0;
            api.windows.open(MAP_WIDGET_ID, {
                kind: 'map',
                // No title: a new widget is headed "Map - <profile>" by the
                // manager, and reopening one keeps the title it was given,
                // since it is the same dock coming back (Mapper_spec pins that).
                autoDock: false,
                ignoreHint: true,
                ...(keepPosition ? {} : { x: Number(a), y: Number(b) }),
                ...(hasSize ? { width: Number(c), height: Number(d) } : {}),
            });
            return true;
        }
        // 0-arg (or ""): restore saved layout, fall back to right dock
        if (a === undefined || a === null || a === '') {
            api.windows.open(MAP_WIDGET_ID, {
                kind: 'map',
                // No title: a new widget is headed "Map - <profile>" by the
                // manager, and reopening one keeps the title it was given,
                // since it is the same dock coming back (Mapper_spec pins that).
                dockingArea: 'right',
            });
            return true;
        }
        // 1-arg: dockingArea string
        const area = String(a).toLowerCase();
        if (area === 'f' || area === 'floating') {
            // Host::openMapWidget floats the dock it already has, so a docked
            // widget comes out of its dock rather than staying put.
            api.windows.setDockArea(MAP_WIDGET_ID, 'main');
            api.windows.open(MAP_WIDGET_ID, {
                kind: 'map',
                // No title: a new widget is headed "Map - <profile>" by the
                // manager, and reopening one keeps the title it was given,
                // since it is the same dock coming back (Mapper_spec pins that).
                autoDock: false,
                ignoreHint: true,
            });
            return true;
        }
        const side = DOCKMAP[area.toLowerCase()] ?? 'right';
        const existed = api.windows.has(MAP_WIDGET_ID);
        api.windows.open(MAP_WIDGET_ID, {
            kind: 'map',
            ignoreHint: true,
            dockingArea: side,
        });
        // See openUserWindow: a named area moves a widget that is already up,
        // which is how Geyser.Mapper:setDockPosition re-docks the mapper.
        if (existed) api.windows.setDockArea(MAP_WIDGET_ID, side);
        return true;
    });
    // ── Widget state getters (Mudlet 4.21's read-back family) ──────────────
    // Titles, stylesheets and tooltips could only ever be set; these answer
    // what they were set to, so a script can restore what it found rather than
    // guessing. Argument contracts and the (nil, message) shapes live in
    // Bridge.lua alongside the matching setters'.
    // The map widget counts as open only while it is showing: closeMapWidget
    // hides the dock rather than destroying it (so a reopen hands back the same
    // one, title and all), which means "is there a map window?" is a visibility
    // question, not a presence one.
    const mapWidgetOpen = () =>
        api.windows.has(MAP_WIDGET_ID) && api.windows.isVisible(MAP_WIDGET_ID);

    // Mudlet's mapWidgetCreated(): closeMapWidget only hides the map dock, and
    // it stays until createMapper takes the map over — so this is presence,
    // not visibility.
    // setWindow refuses to move the map out of it, or anything into it.
    lua.global.set('__mapWidgetCreated', () => api.windows.has(MAP_WIDGET_ID));
    lua.global.set('__isEmbeddedMapper', (name: unknown) =>
        typeof name === 'string' && api.isEmbeddedMapper(name));
    lua.global.set('__getUserWindowTitle', (name: unknown) =>
        api.windows.getTitle(String(name ?? '')));
    lua.global.set('__getUserWindowStyleSheet', (name: unknown) =>
        api.getUserWindowStyleSheet(String(name ?? '')));
    lua.global.set('__getScrollBarVisible', (name?: unknown) =>
        api.windows.scrollBarVisible(typeof name === 'string' && name ? name : 'main'));
    lua.global.set('__getMapWindowTitle', () => (mapWidgetOpen() ? api.windows.getTitle(MAP_WIDGET_ID) : null));
    // x, y, width, height as a 0-indexed array; Bridge.lua unpacks it into the
    // four values Mudlet returns.
    lua.global.set('__getMapWidgetGeometry', () => {
        const g = mapWidgetOpen() ? api.windows.getGeometry(MAP_WIDGET_ID) : null;
        return g ? [g.x, g.y, g.width, g.height] : null;
    });

    // Mudlet `closeMapWidget() → true`. Hidden, not destroyed: Mudlet closes
    // the dock widget and keeps it, so a later openMapWidget hands the same one
    // back — with the title it was given, which a freshly created widget would
    // have lost. False when no map widget is open to close.
    lua.global.set('closeMapWidget', () => {
        if (!mapWidgetOpen()) return false;
        api.windows.hide(MAP_WIDGET_ID);
        return true;
    });
    // Mudlet clearUserWindow([name]) — defaults to clearing the main
    // console when no name is given. The same function as clearWindow on
    // desktop, so it clears a buffer too.
    lua.global.set("clearUserWindow", (window?: unknown) => {
        api.clearWindow(typeof window === 'string' ? window : undefined);
    });
    // createMiniConsole has two calling conventions:
    //   createMiniConsole(name, x, y, w, h)              — 5 args, parent defaults to main
    //   createMiniConsole(parent, name, x, y, w, h)      — 6 args, miniconsole inside a userwindow
    // Number() coerces because regex-capture args arrive as Lua strings.
    lua.global.set('createMiniConsole', (a: unknown, b: unknown, c: unknown, d: unknown, e: unknown, f?: unknown) => {
        const hasParent = f !== undefined;
        const [parent, name, x, y, w, h] = hasParent
            ? [a as string, b, c, d, e, f]
            : [undefined, a, b, c, d, e];
        return api.createMiniConsole(
            String(name ?? ''),
            boundPx(x), boundPx(y),
            boundPx(w), boundPx(h),
            parent,
        );
    });
    // Mudlet createCommandLine([parent,] name, x, y, w, h) — absolutely-
    // positioned overlay <input> element on the named parent viewport
    // (defaults to 'main'). Returns true on success, false when a command
    // line of that name already exists. The unified moveWindow / resizeWindow
    // / showWindow / hideWindow lookup below picks it up automatically.
    lua.global.set('createCommandLine', (a: unknown, b: unknown, c: unknown, d: unknown, e: unknown, f?: unknown) => {
        const hasParent = f !== undefined;
        const [parent, name, x, y, w, h] = hasParent
            ? [a as string, b, c, d, e, f]
            : [undefined, a, b, c, d, e];
        if (typeof name !== 'string' || !name) return false;
        const made = api.cmdLines.create(name, {
            parent: parent && parent !== 'main' ? parent : 'main',
            x: boundPx(x), y: boundPx(y),
            width: boundPx(w), height: boundPx(h),
        });
        // A sub command line is BORN with a stylesheet, built from the profile's
        // command line background colour — not with an empty one. Mudlet's
        // TCommandLine sets it in its constructor, so getCmdLineStyleSheet()
        // answers with it before any script has styled anything, and a package
        // reading it back to extend it has something to extend.
        if (made) {
            api.forgetCmdLinePlaceholder(name);
            api.noteCmdLineStyleSheet(name, api.bornCmdLineStyleSheet());
            // Its own history file, recorded straight away. Mudlet lets QSettings
            // flush profile.ini on the next pass of the event loop, so the
            // mapping is on disk without anyone asking for a save — and two
            // command lines made in the same pass must not be handed one file,
            // or the second's history would write over the first's.
            api.noteCommandLineForIni(name);
            writeProfileIni();
        }
        return made;
    });
    // Mudlet deleteCommandLine(name) → bool. Destroys an overlay command line
    // created by createCommandLine. Fires sysCommandLineDeleted(name) on
    // success, matching Mudlet's sysLabelDeleted / sysMiniConsoleDeleted.
    // Mudlet deleteCommandLine(name) → true, or (false, errMsg) when the named
    // command line doesn't exist. Bridge.lua adds the error string (and the
    // "main cannot be deleted" guard). Fires sysCommandLineDeleted(name) on
    // success.
    lua.global.set('__deleteCommandLine', (name: unknown) => {
        if (typeof name !== 'string') return false;
        // Free any bound action callback chunk so the Lua registry slot is
        // released — overlayCmdLineActionCbIds bookkeeping mirrors the
        // per-window cmd-line lifecycle.
        const free = (ids: Map<string, number>) => {
            const prev = ids.get(name);
            if (prev) { unregisterCb(prev); ids.delete(name); }
        };
        let ok = false;
        if (api.cmdLines.has(name)) {
            free(overlayCmdLineActionCbIds);
            ok = api.cmdLines.destroy(name);
        } else if (api.windows.hasCommandLine(name)) {
            // A miniconsole's or user window's own line is registered under the
            // console's name, so it is deleted by that name too — the console
            // stays, without a command line (#342).
            free(windowCmdLineActionCbIds);
            ok = api.windows.deleteCommandLine(name);
        }
        if (ok) {
            api.forgetCmdLineCompletion(name);
            api.forgetCmdLinePlaceholder(name);
            api.cmdLineMenu.drop(name);
            emitEvent('sysCommandLineDeleted', [name]);
        }
        return ok;
    });
    // Mudlet deleteMiniConsole(name) → true, or (false, errMsg) when the named
    // mini-console doesn't exist (Bridge.lua adds the error string). Rejects
    // non-miniconsole targets (main window, dock panels, unknown names).
    lua.global.set('__deleteMiniConsole', (name: unknown) =>
        typeof name === 'string' ? api.deleteMiniConsole(name) : false);
    // Mudlet createScrollBox([parent,] name, x, y, w, h) — absolutely-
    // positioned scrollable container on the named parent viewport (defaults
    // to 'main'). Other overlay widgets nest inside it by passing this box's
    // name as their parent. Returns false when a box of that name already
    // exists. Picked up by the unified moveWindow / resizeWindow / showWindow
    // / hideWindow / raiseWindow / lowerWindow lookups below.
    lua.global.set('createScrollBox', (a: unknown, b: unknown, c: unknown, d: unknown, e: unknown, f?: unknown) => {
        const hasParent = f !== undefined;
        const [parent, name, x, y, w, h] = hasParent
            ? [a as string, b, c, d, e, f]
            : [undefined, a, b, c, d, e];
        if (typeof name !== 'string' || !name) return false;
        // Mudlet reuses a scroll box that already carries this name — it moves
        // and resizes the existing one instead of creating a second or failing
        // (createMiniConsole behaves the same way, and the Bridge.lua wrapper
        // turns the reuse into Mudlet's `false, "... moving/resizing ..."`).
        if (api.scrollBoxes.has(name)) {
            api.scrollBoxes.move(name, boundPx(x), boundPx(y));
            api.scrollBoxes.resize(name, boundPx(w), boundPx(h));
            return true;
        }
        return api.scrollBoxes.create(name, {
            parent: parent && parent !== 'main' ? parent : 'main',
            x: boundPx(x), y: boundPx(y),
            width: boundPx(w), height: boundPx(h),
        });
    });
    // Mudlet deleteScrollBox(name) → bool. Destroys a scroll box created via
    // createScrollBox. Fires sysScrollBoxDeleted(name) on success, matching
    // sysCommandLineDeleted / sysMiniConsoleDeleted.
    lua.global.set('__deleteScrollBox', (name: unknown) => {
        if (typeof name !== 'string') return false;
        const ok = api.scrollBoxes.destroy(name);
        if (ok) emitEvent('sysScrollBoxDeleted', [name]);
        return ok;
    });
}

