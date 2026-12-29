import type { QssNode } from '../ui/qss/qssCascade';

/**
 * The widgets desktop Mudlet builds, as Qt's style sheet selectors see them —
 * classes, object names, properties and parents — for the nodes a script's
 * widgets stand for here. Only the shape a selector can tell apart is kept:
 *
 *   QMainWindow                         (the profile's sheet is set here)
 *   ├─ QWidget#centralwidget
 *   │  └─ TMainConsole#<profile>[HostName=<profile>]   ── console body ──┐
 *   └─ QDockWidget#dockWindow_<profile>_<name>[floating]  (its window's sheet)
 *      └─ TConsole#<name>             ── console body, and what the window holds
 *
 *   console body:  ─ QWidget ─ QWidget ─ QWidget#MainFrame ─ QWidget#MainDisplay ─ TSplitter ─ TTextEdit
 *
 * What a script puts on the main console sits on its #MainFrame; what it puts
 * in a user window sits on the window's TConsole itself; a miniconsole is a
 * TConsole with a body of its own; a scroll box is a TScrollBox whose contents
 * sit inside its viewport.
 */
export interface QssTreeHost {
    profileName: string;
    profileSheet: string;
    userWindowSheet(name: string): string | undefined;
    /** 'label' | 'miniconsole' | 'userwindow' | 'scrollbox' | 'commandline' | null */
    kindOf(name: string): 'label' | 'miniconsole' | 'userwindow' | 'scrollbox' | 'commandline' | null;
    parentOf(name: string): string | null;
    isDocked(name: string): boolean;
    labelSheet(name: string): string | undefined;
    labelText(name: string): string | undefined;
    cmdLineSheet(name: string): string | undefined;
}

const WIDGET = ['QWidget'];
const FRAME = ['QFrame', 'QWidget'];

function node(classes: readonly string[], objectName: string, parent: QssNode | null,
    extra: Partial<QssNode> = {}): QssNode {
    return { classes, objectName, parent, ...extra };
}

export class QssWidgetTree {
    constructor(private readonly host: QssTreeHost) {}

    private root(): QssNode {
        return node(['QMainWindow', ...WIDGET], 'mudlet', null, { sheet: this.host.profileSheet || undefined });
    }

    /** A console's TConsole (or the main one's TMainConsole). */
    consoleNode(name: string, depth = 0): QssNode | null {
        const host = this.host;
        if (name === 'main') {
            const central = node(WIDGET, 'centralwidget', this.root());
            return node(['TMainConsole', 'TConsole', ...WIDGET], host.profileName, central, {
                props: { HostName: host.profileName },
            });
        }
        const kind = host.kindOf(name);
        if (kind === 'userwindow') {
            const docked = host.isDocked(name);
            const dock = node(['QDockWidget', ...WIDGET], `dockWindow_${host.profileName}_${name}`, this.root(), {
                props: { floating: docked ? 'false' : 'true', windowTitle: name },
                sheet: host.userWindowSheet(name) || undefined,
            });
            return node(['TConsole', ...WIDGET], name, dock);
        }
        if (kind === 'miniconsole') {
            const parent = this.containerNode(host.parentOf(name) ?? 'main', depth + 1);
            return node(['TConsole', ...WIDGET], name, parent);
        }
        return null;
    }

    /** The QDockWidget of a user window. */
    dockNode(name: string): QssNode | null {
        return this.consoleNode(name)?.parent ?? null;
    }

    /** The widget something a script puts "in" `name` is a child of. */
    containerNode(name: string, depth = 0): QssNode {
        if (depth > 32) return this.mainFrame(this.consoleNode('main')!);
        const kind = name === 'main' ? 'main' : this.host.kindOf(name);
        if (kind === 'userwindow') return this.consoleNode(name, depth)!;
        if (kind === 'miniconsole') return this.mainFrame(this.consoleNode(name, depth)!);
        if (kind === 'scrollbox') {
            const box = node(['TScrollBox', 'QScrollArea', 'QAbstractScrollArea', ...FRAME], name,
                this.containerNode(this.host.parentOf(name) ?? 'main', depth + 1));
            const viewport = node(WIDGET, 'qt_scrollarea_viewport', box);
            return node(WIDGET, '', viewport);
        }
        return this.mainFrame(this.consoleNode('main')!);
    }

    private mainFrame(console: QssNode): QssNode {
        const v = node(WIDGET, '', console);
        const h = node(WIDGET, '', v);
        return node(WIDGET, 'MainFrame', h);
    }

    /** The TTextEdit a console draws its text in; `withProfileSheet` false leaves
     *  the profile's sheet out of the cascade. */
    textNode(name: string, withProfileSheet = true): QssNode | null {
        const console = this.consoleNode(name);
        if (!console) return null;
        if (!withProfileSheet) {
            let root = console;
            while (root.parent) root = root.parent;
            root.sheet = undefined;
        }
        const display = node(WIDGET, 'MainDisplay', this.mainFrame(console));
        const splitter = node(['TSplitter', 'QSplitter', ...FRAME], '', display);
        return node(['TTextEdit', ...WIDGET], '', splitter);
    }

    /** A label; `withOwnSheet` false leaves its own sheet out of the cascade. */
    labelNode(name: string, withOwnSheet = true): QssNode | null {
        const host = this.host;
        if (host.kindOf(name) !== 'label') return null;
        const text = host.labelText(name);
        return node(['TLabel', 'QLabel', ...FRAME], `label_${host.profileName}_${name}`,
            this.containerNode(host.parentOf(name) ?? 'main'), {
                props: { text },
                sheet: withOwnSheet ? host.labelSheet(name) || undefined : undefined,
            });
    }

    /** A command line made by createCommandLine. */
    cmdLineNode(name: string): QssNode | null {
        const host = this.host;
        if (host.kindOf(name) !== 'commandline') return null;
        // A user window's command lines are the window's console's children.
        return node(['TCommandLine', 'QPlainTextEdit', 'QAbstractScrollArea', ...FRAME], name,
            this.containerNode(host.parentOf(name) ?? 'main'), {
                sheet: host.cmdLineSheet(name) || undefined,
            });
    }
}
