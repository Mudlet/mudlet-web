import { EventBus } from '../core/EventBus';
import { CustomEscapeParser } from './text/customEscape';
import { WindowManager } from '../ui/windows/WindowManager';
import { LabelManager } from '../ui/labels/LabelManager';
import { CommandLineManager } from '../ui/cmdline/CommandLineManager';
import { ScrollBoxManager } from '../ui/scrollbox/ScrollBoxManager';
import { OverlayLayerOrder } from '../ui/layout/overlayLayerOrder';
import { SoundManager } from '../ui/sound/SoundManager';
import { VideoManager } from '../ui/video/VideoManager';
import { CmdLineMenuRegistry } from '../ui/CmdLineMenuRegistry';
import { MouseEventRegistry } from '../ui/MouseEventRegistry';
import { BORDER_LOOKS, BORDER_SIDES, PackageUi, type MadeRef } from '../ui/PackageUi';
import { MudClient, type MudClientOptions, SUPPORTED_SERVER_ENCODINGS, DEFAULT_SERVER_ENCODING, canonicalServerEncoding, canEncodeForServer } from './connection/MudClient';
import { ReplayPlayer } from './replay/ReplayPlayer';
import { ReplayRecorder } from './replay/ReplayRecorder';
import { parseReplayLayout, readReplayChunkAt, replayDurationMs } from './replay/replayFormat';
import { type MudClientEvents, type MudEvents, type SessionStatus } from './events';
import type { Console } from './text/Console';
import {
    MAIN_CONSOLE_BUFFER_SIZE,
    MIN_CONSOLE_BUFFER_SIZE,
    MAX_CONSOLE_BUFFER_SIZE,
    consoleBatchDeleteSize,
} from './text/Console';
import { mxpColor } from './text/colorParsers';
import { AnsiAwareBuffer } from './text/FormatState';
import { SERVER_WRAP_WIDTH_DEFAULT } from './text/serverWrap';
import { setControlCharacterMode as setActiveControlCharacterMode, type ControlCharacterMode } from './text/controlCharacterMode';

export type { SessionStatus, MudEvents } from './events';
export type { ControlCharacterMode } from './text/controlCharacterMode';

export type MudSessionOptions = Omit<MudClientOptions, 'url'>;

/** Mudlet `showSentText` modes — controls local echo of commands you send.
 *  `never`: never echo. `script`: echo unless a script passes `send(cmd, false)`
 *  (the default). `always`: echo even when a script passes `send(cmd, false)`. */
export type ShowSentTextMode = 'never' | 'script' | 'always';

/** Mudlet `blankLinesBehaviour` modes — controls how empty server lines render.
 *  `show`: render the blank line as-is (default). `hide`: suppress it entirely.
 *  `replacewithspace`: render it as a single space (so screen readers announce
 *  it — Mudlet's QTBUG-105035 workaround). */
export type BlankLinesBehaviour = 'show' | 'hide' | 'replacewithspace';

export type ScriptLogSourceKind = 'script' | 'alias' | 'trigger' | 'timer' | 'key' | 'button';

export interface ScriptLogSource {
    kind: ScriptLogSourceKind;
    id: string;
    name: string;
    line?: number;
}

export interface ScriptLogEntry {
    text: string;
    level: 'error' | 'info';
    timestamp: number;
    source?: ScriptLogSource;
}

export class MudSession {
    readonly events = new EventBus<MudEvents>();
    // Shared z-order across nested windows/the embedded mapper, labels,
    // command lines, and scroll boxes — see overlayLayerOrder.ts.
    private readonly overlayLayerOrder = new OverlayLayerOrder();
    readonly windows = new WindowManager(this.overlayLayerOrder);
    readonly labels = new LabelManager(this.overlayLayerOrder);
    readonly cmdLines = new CommandLineManager(this.overlayLayerOrder);
    readonly scrollBoxes = new ScrollBoxManager(this.overlayLayerOrder);
    readonly sounds = new SoundManager();
    readonly videos = new VideoManager();
    readonly cmdLineMenu = new CmdLineMenuRegistry();
    readonly mouseEvents = new MouseEventRegistry();
    readonly packageUi = new PackageUi();
    /** Per-window Console instances. 'main' registered by ScriptingAPI; named windows by WindowManager. */
    readonly consoles = new Map<string, Console>();
    private client: MudClient | null = null;
    /** The most recent URL passed to connect() — replayed by reconnect(). */
    private lastUrl: string | null = null;
    /** How many times connect() has dialed, so a caller can tell whether a
     *  dial it asked for has been overtaken by another. */
    private dials = 0;
    private stateUnsubs: (() => void)[] = [];
    /** The profile's server encoding, as `getServerEncodingsList()` spells it.
     *  Lives here rather than on the client so it survives having none — see
     *  {@link getServerEncoding}. */
    private serverEncoding: string = DEFAULT_SERVER_ENCODING;
    private _status: SessionStatus = 'disconnected';
    private _ping: number | null = null;
    private _outputReady = false;
    private _destroyed = false;
    /** Latest main output area character grid (columns × rows), tracked here so
     *  it survives client teardown and seeds a freshly-created client on the
     *  next connect(). Fed by the WindowManager's main-console resize callback
     *  and forwarded to the live client for NAWS (telnet option 31). */
    private windowSize: { cols: number; rows: number } | null = null;
    /** The main console's wrap column (Mudlet's `Host::mWrapAt`), held like
     *  `windowSize` so each new client starts with it — it caps the NAWS width
     *  and is the NEW-ENVIRON WORD_WRAP. Null until the scripting API reports
     *  the profile's value; the client then assumes desktop's default of 100. */
    private wrapAt: number | null = null;
    /** Whether the main console draws its timestamp gutter (off the NAWS width). */
    private timestampsShown = false;

    /** Active Mudlet-format replay recording, or null. Fed from the
     *  `socket.incoming` tap in the constructor — the post-MCCP,
     *  pre-telnet-parsing stream, the same point Mudlet records at. */
    private replayRecorder: ReplayRecorder | null = null;
    /** Active replay playback, or null. */
    private replayPlayer: ReplayPlayer | null = null;
    /** Playback speed divisor (1..1024). Read per-chunk, so changing it
     *  mid-replay affects the remaining chunks — matching Mudlet. */
    private _replaySpeed = 1;

    /** Colors for the local echo of sent commands. Re-applied from the active
     *  profile by ProfileSession. `fg` defaults to Mudlet's olive; `bg` empty =
     *  no background. Consumed by echoCommand() to wrap the echo in ANSI. */
    commandEchoColor: { fg: string; bg: string } = { fg: '#717100', bg: '' };

    /** Mudlet `setConfig("showSentText", ...)`. Controls local echo of sent
     *  commands (the server-side ECHO suppression in `shouldEchoCommand` still
     *  applies independently). `script` (the default) echoes only when send()'s
     *  `echo` flag is set, so scripts can suppress per command via
     *  `send(cmd, false)`; `always` echoes even then; `never` never echoes.
     *  Toggled live by the config registry in ScriptingAPI. */
    showSentText: ShowSentTextMode = 'script';

    /** Mudlet `setConfig("blankLinesBehaviour", ...)`. Controls how empty server
     *  lines render in the main output. Read by ScriptingEngine.processFlushBatch
     *  per line; toggled live (and persisted) by the config registry in
     *  ScriptingAPI. */
    blankLinesBehaviour: BlankLinesBehaviour = 'show';

    /** Mudlet `silenceLine("on")`: keep every game line from the screen
     *  reader until `silenceLine("off")`. Read by ScreenReaderLog. */
    lineSilencing = false;
    /** The game line whose triggers are running was `silenceLine()`d, or the
     *  pieces of it to leave unspoken (`silenceText`). ScriptingEngine resets
     *  both before each line's triggers; ScreenReaderLog reads them when that
     *  line's 'message' goes out, which is synchronous with its triggers. */
    currentLineSilenced = false;
    currentLineSilencedTexts: string[] = [];

    /** Bounded script.log buffer so the editor panel can backfill entries that
     *  arrived before it was first opened (e.g. errors during initial load). */
    private static readonly SCRIPT_LOG_LIMIT = 500;
    private _scriptLog: ScriptLogEntry[] = [];

    private readonly options: MudSessionOptions;

    /** setCustomEscapeDelimiters(): the profile's in-band escape parser. Held
     *  here rather than on the client so delimiters, like desktop's Host's,
     *  outlive a reconnect. */
    readonly customEscape = new CustomEscapeParser();

    // ── Connection notices ───────────────────────────────────────────────────
    // cTelnet narrates the whole life of a socket into the console — the dial
    // attempt (ctelnet.cpp:1213-1280), the connection being made
    // (ctelnet.cpp:700-713) and every disconnect with its reason and duration
    // (ctelnet.cpp:774-895). Nothing here used to say anything at all, so an
    // idle kick, a server restart or a Disconnect click left a stale screen and
    // a session log with no marker of where the connection ended.

    /** True between a dial and the disconnect that answers it. Guards against
     *  narrating a teardown of something that was never dialed (an injected
     *  replay's parsing-only client, a second `destroy()`). */
    private dialAnnounced = false;
    /** Whether the outstanding dial asked the proxy for TLS (`&tls=1`) or is a
     *  `wss://` direct connection — Mudlet's `mCurrent_sslTsl`, sampled at dial
     *  time so a mid-session settings change can't rewrite the notices. */
    private secureDial = false;
    /** `performance`-independent stand-in for Mudlet's `mConnectionTimer`: when
     *  the link to the *game* came up (`client.established`), or null while
     *  nothing has. Not the WebSocket's own open: in `mud` mode that one is to
     *  the proxy, which accepts it before dialling the game at all. */
    private connectedAt: number | null = null;
    /** The socket-level failure behind the disconnect now in flight, stashed by
     *  {@link reportConnectionError}. cTelnet reads the equivalent straight off
     *  `mpSocket->errorString()` when it composes the message. */
    private disconnectReason: string | null = null;
    /** What the outstanding dial is reaching — kept for the failed-attempt
     *  notice, which names it as cTelnet's does. */
    private dialTarget: DialTarget | null = null;
    /** Whether the current dial's WebSocket opened. Through the proxy, a dial
     *  that failed without it never reached the proxy at all — Mudlet's "via
     *  proxy" failure — rather than the proxy failing to reach the game. */
    private socketOpened = false;
    /** The close frame that ended the current socket, when the other end ended
     *  it; null for a disconnect() of our own. */
    private lastClose: CloseEvent | null = null;
    /** cTelnet's `mFailedConnectionCount`: attempts in a row that never reached
     *  the game, which is what the retry delay doubles on. Cleared by a
     *  connection being made and by a deliberate disconnect. */
    private failedConnectionCount = 0;
    /** cTelnet's `mTimerFailedConnectionRetry`. */
    private failedConnectionRetry: ReturnType<typeof setTimeout> | null = null;

    /** Warn before the tab closes while a connection is live. Owned here rather
     *  than by MudClient — a fresh client is created on every connect(), so a
     *  per-client listener would accumulate one leaked closure per reconnect. */
    private readonly beforeUnload = (event: Event) => {
        if (this.client?.isSocketOpen()) event.preventDefault();
    };

    /** A persisted pagehide enters bfcache and must retain the session. A real
     *  unload gets one best-effort end on the live socket; backgrounding only
     *  fires visibilitychange and never reaches here. */
    private readonly pageHide = (event: PageTransitionEvent) => {
        if (!event.persisted) this.disconnect();
    };

    // The window or scroll box of that name, which is what can hold another; the main window is none
    private containerNamed(name: string | undefined): MadeRef | undefined {
        if (!name || name === 'main') return undefined;
        if (this.windows.has(name)) return { kind: 'window', name };
        if (this.scrollBoxes.has(name)) return { kind: 'scrollBox', name };
        return undefined;
    }

    constructor(options: MudSessionOptions = {}) {
        this.options = { ...options };
        if (typeof window !== 'undefined') {
            window.addEventListener('beforeunload', this.beforeUnload);
            window.addEventListener('pagehide', this.pageHide);
        }
        this.windows.setConsoleRegistry(this.consoles);
        this.windows.packageUi = this.packageUi;
        this.packageUi.setTree({
            parentOf: ({ kind, name }) => {
                switch (kind) {
                    case 'label': return this.containerNamed(this.labels.get(name)?.parent);
                    case 'commandLine': return this.containerNamed(this.cmdLines.get(name)?.parent);
                    case 'scrollBox': return this.containerNamed(this.scrollBoxes.get(name)?.parent);
                    case 'window': return this.containerNamed(this.windows.parentOf(name) ?? undefined);
                }
            },
            exists: ({ kind, name }) => {
                switch (kind) {
                    case 'label': return this.labels.has(name);
                    case 'commandLine': return this.cmdLines.has(name);
                    case 'scrollBox': return this.scrollBoxes.has(name);
                    case 'window': return this.windows.has(name);
                }
            },
            mappers: () => this.windows.mapWindowIds().map(name => ({ kind: 'window', name })),
        });
        // A border the phone layout leaves out gives its strip to the console
        const leftOut = () => BORDER_SIDES.map(side => this.packageUi.hiddenLook(BORDER_LOOKS[side])).join();
        let bordersLeftOut = leftOut();
        this.packageUi.subscribe(() => {
            const now = leftOut();
            if (now === bordersLeftOut) return;
            bordersLeftOut = now;
            this.windows.applyMainBorders();
        });
        // The main output area reports its character grid here on every resize;
        // forward it to the client so NAWS (window size) stays in sync.
        this.windows.onMainConsoleResize = (cols, rows) => this.setWindowSize(cols, rows);
        // A label passes the presses and releases it has no callback for to
        // its window (TLabel → QWidget::mousePressEvent), as desktop does.
        this.labels.onUnhandledMouse = (kind, parent, e) => this.windows.raiseUnhandledMouse(kind, parent, e);
        // Status latch. Deliberately registered here, in the constructor, rather
        // than alongside the per-client subscriptions in connect(): EventBus
        // dispatches in registration order, and the ScriptingEngine subscribes to
        // the same `client.connect`/`client.disconnect` events to raise
        // sysConnectionEvent/sysDisconnectionEvent into Lua. Registering the
        // latch at dial time put it *after* the engine, so a Lua handler calling
        // getConnectionInfo() — which reads this status — saw the pre-transition
        // value: `connecting` during sysConnectionEvent and `connected` during
        // sysDisconnectionEvent, i.e. inverted on both edges. Mudlet has no such
        // window; cTelnet raises both events from the socket slots and reads the
        // live QAbstractSocket state, so `connected` is already correct there.
        // The session is always constructed before the engine that wraps it, so
        // latching here restores that ordering. These stay subscribed for the
        // session's lifetime (the bus is ours; destroy() clears it).
        // The connect notice rides along here for the same reason: it must be in
        // the buffer before a Lua sysConnectionEvent handler writes anything of
        // its own, which is the order slot_socketConnected produces. So does a
        // failed attempt's error, which handleFailedConnection posts before it
        // raises sysDisconnectionEvent. A lost connection is the other way
        // round — see the `client.disconnected` subscription below.
        this.events.on('client.connect', () => { this.setStatus('connected'); this.announceConnected(); });
        // Retain the game lifecycle, but do not claim connected while away.
        this.events.on('client.detached', () => this.setStatus('connecting'));
        this.events.on('client.resumed', () => this.setStatus(this.connectedAt !== null ? 'connected' : 'connecting'));
        // A failed resume is not permission to log into a new game.
        this.events.on('client.sessionFailed', () => { this.dontReconnect = true; });
        // A CHARSET exchange decides what encoding the session reads its game in,
        // and the answer belongs to the profile rather than to the socket that
        // happened to negotiate it. Subscribed here, for the session's lifetime:
        // feedTelnet parses through a client that was never connected, and a
        // dial-time subscription left an injected REQUEST changing the decoder
        // while getServerEncoding() went on reporting the old name.
        this.events.on('charset.negotiated', (name, acceptedRequest) => this.noteNegotiatedEncoding(name, acceptedRequest));
        // cTelnet's warnings about the data stream (MCCP). Session-long for the
        // same reason: feedTelnet's parsing client was never dialled.
        this.events.on('client.warning', (message) => this.postClientWarning(message));
        // Mudlet's `mConnectionTimer.start()` (ctelnet.cpp:723). It hangs off
        // the *game* socket, not the proxy one: `client.connect` in `mud` mode
        // only means the proxy accepted our WebSocket, so timing a session from
        // there credits a dial that never reached the game with however long the
        // upstream connect took to fail. See `client.established` in events.ts.
        this.events.on('client.established', () => {
            this.connectedAt = Date.now();
            this.failedConnectionCount = 0;
        });
        this.events.on('open', () => { this.socketOpened = true; });
        this.events.on('close', (event) => { this.lastClose = event; });
        // Two different endings share `client.disconnect`, as they share
        // sysDisconnectionEvent in Mudlet. An attempt that never reached the
        // game is cTelnet's slot_socketError → handleFailedConnection: the error
        // is posted *before* the event is raised. A connection that was made and
        // lost is slot_socketDisconnected, which raises the event first and
        // reports afterwards — hence the second half on `client.disconnected`,
        // which runs once every `client.disconnect` listener (the scripting
        // engine's included) has had its turn.
        this.events.on('client.disconnect', () => {
            this.setStatus('disconnected');
            this.setPing(null);
            if (this.connectedAt === null) this.announceFailedConnection();
        });
        this.events.on('client.disconnected', () => this.announceDisconnected());
        this.events.on('error', () => this.setStatus('disconnected'));
        // Replay recording tap. `socket.incoming` carries the post-MCCP data
        // of every real network frame (and only real frames — replayed data is
        // injected below that emit, so a running replay is never re-recorded).
        this.events.on('socket.incoming', (data) => this.replayRecorder?.feed(data));
        this.events.on('script.log', (text, level, source) => {
            this._scriptLog.push({
                text: text ?? '',
                level: level ?? 'info',
                timestamp: Date.now(),
                ...(source ? { source } : {}),
            });
            if (this._scriptLog.length > MudSession.SCRIPT_LOG_LIMIT) {
                this._scriptLog.splice(0, this._scriptLog.length - MudSession.SCRIPT_LOG_LIMIT);
            }
        });
    }

    get scriptLog(): readonly ScriptLogEntry[] { return this._scriptLog; }
    clearScriptLog(): void { this._scriptLog = []; }

    get status(): SessionStatus { return this._status; }
    get ping(): number | null { return this._ping; }
    get outputReady(): boolean { return this._outputReady; }

    markOutputReady(): void {
        if (this._outputReady) return;
        this._outputReady = true;
        this.events.emit('output.ready');
    }

    markOutputGone(): void {
        this._outputReady = false;
    }

    /** The URL the session last dialed (and reconnect() would redial). */
    get dialedUrl(): string | null { return this.lastUrl; }

    /** The number of dials so far — see {@link dialedUrl}. */
    get dialCount(): number { return this.dials; }

    /** The relay holds the game, but the browser transport is lost. */
    transportDetached(): boolean {
        return this.client?.transportDetached() ?? false;
    }

    connect(url: string): void {
        // Connect to a held game resumes it rather than logging in again.
        if (url === this.lastUrl && this.client?.resumeTransport()) return;
        this.lastUrl = url;
        this.dials += 1;
        // A running replay feeds the same parsing pipeline the live socket is
        // about to use — interleaving them would corrupt telnet/GMCP state, so
        // dialing wins and the replay stops.
        this.abortReplay();
        // Before the reset below, so a live socket's own disconnect notice still
        // carries the reason and duration of the connection it is ending. The
        // "asked for it" flag goes with them: teardownClient() disconnects, and
        // leaving it raised would suppress a dial that is very much wanted.
        // An attempt still under way is abandoned rather than failed: cTelnet's
        // connectIt clears its pending attempts before aborting the old socket
        // so that socket's error "cannot be counted against the attempt being
        // started here" — nor reported, since nobody is waiting on it now.
        if (this.client && this.connectedAt === null) this.deliberateDisconnect = true;
        this.teardownClient();
        this.cancelFailedConnectionRetry();
        this.connectedAt = null;
        this.deliberateDisconnect = false;
        this.dontReconnect = false;
        this.disconnectReason = null;
        this.socketOpened = false;
        this.lastClose = null;
        // Synchronously re-measure the main console's char grid before dialing.
        // The resize observer that normally feeds windowSize is async, so a quick
        // connect (notably on mobile, where layout settles late) can otherwise
        // negotiate NAWS before the real size is known and ship the 80×24
        // fallback — leaving the server's first MOTD formatted for the wrong
        // width. A synchronous measure here closes that race (Mudlet gets the
        // size synchronously from Qt; this is the web equivalent).
        this.windows.remeasureMainGrid();
        const client = new MudClient({ url, ...this.options, customEscape: this.customEscape }, this.events as EventBus<MudClientEvents>);
        this.client = client;
        // Seed the fresh client with the last known window size so NAWS reports
        // the right grid as soon as the server negotiates it.
        if (this.wrapAt !== null) client.setWrapAt(this.wrapAt);
        if (this.timestampsShown) client.setTimestampsShown(true);
        if (this.windowSize) client.setWindowSize(this.windowSize.cols, this.windowSize.rows);

        // Per-client subscriptions only — the status latch lives in the
        // constructor so it always runs before the scripting engine's handlers,
        // and so does the encoding latch (the encoding is the profile's and
        // survives a socket, and a CHARSET negotiation can reach a client that
        // was never dialled — see ensureParsingClient).
        this.stateUnsubs = [
            this.events.on('client.error', (message) => this.reportConnectionError(message)),
            // Command → prompt-marker round trips are the only latency
            // reading, as in Mudlet. Mudlet Web used to send GMCP `Core.Ping`
            // itself every 3s as well; desktop never does, and each reply
            // raised `gmcp.Core.Ping` in scripts that never asked for it
            // (mudlet-web#362).
            this.events.on('network.latency', (duration) => this.setPing(duration)),
        ];
        this.setStatus('connecting');
        this.announceConnecting(url);
        client.connect();
        // Carry the profile's encoding onto the new socket, so a saved one (or a
        // script's, set before dialing) isn't silently overridden by the client
        // default. After connect(), not before: connect() resets the codec to
        // UTF-8 for the new stream, which used to undo this on every dial, and
        // the socket can't deliver a byte until this task has finished.
        if (this.serverEncoding !== DEFAULT_SERVER_ENCODING) client.setServerEncoding(this.serverEncoding);
    }

    /**
     * Whether the last disconnect was asked for rather than suffered. The
     * disconnect notice reads it to name the user rather than guessing at the
     * server — cTelnet's `mDontReconnect` in its reason-naming role
     * (ctelnet.cpp:803, :859). Cleared by {@link connect}.
     */
    deliberateDisconnect = false;

    /**
     * Whether the disconnect now in flight must not be auto-reconnected —
     * cTelnet's `mDontReconnect` in its *other* role (ctelnet.cpp:920).
     *
     * Mudlet uses the one flag for both, which is why a rejected GMCP login
     * there reports the drop as "User Disconnected": GMCPAuthenticator raises
     * `mDontReconnect` at rejection time (GMCPAuthenticator.cpp:613), long
     * before the reason is composed. Splitting the two keeps "the user asked
     * for it" honest while still suppressing the redial — the certificate and
     * login paths in ProfileSession set this one alone, and Mudlet's own
     * ordering makes the certificate case agree either way (it raises the flag
     * *after* naming the reason, ctelnet.cpp:819).
     *
     * Set by {@link disconnect} too, so hanging up by hand is never undone, and
     * cleared by {@link connect} — it only ever suppresses the one cycle it was
     * raised for, as Mudlet's `mDontReconnect = false` at ctelnet.cpp:923 does.
     */
    dontReconnect = false;

    disconnect(): void {
        // cTelnet::disconnectIt — a Disconnect also calls off a retry that is
        // waiting to happen, and starts the next run of failures from scratch.
        // Before the client check: after a failed attempt there may be nothing
        // left to hang up, but the retry is still pending.
        this.cancelFailedConnectionRetry();
        this.failedConnectionCount = 0;
        if (!this.client) return;
        // Latched before the socket closes, so the disconnect notice can name
        // the user rather than guessing at the server — cTelnet's mDontReconnect.
        this.deliberateDisconnect = true;
        this.dontReconnect = true;
        this.client.disconnect();
    }

    /** Whether a send() carrying the given per-call `echo` flag should produce a
     *  local echo, under the current showSentText mode. `script` defers to the
     *  flag; `always`/`never` ignore it. */
    private shouldEchoSentText(echo: boolean): boolean {
        if (this.showSentText === 'never') return false;
        if (this.showSentText === 'always') return true;
        return echo; // 'script'
    }

    /** Set by ScriptingAPI while trigger-mode echo deferral owns the main
     *  console's in-flight partial line (beginLine → flushDeferredEcho). Read
     *  by {@link echoCommand}, which must not close a partial the deferral is
     *  about to emit itself. */
    scriptEchoDeferred = false;

    /** Set by ScriptingAPI alongside {@link scriptEchoDeferred}: where a command
     *  echoed while a trigger runs is queued, so it is drawn after the line the
     *  trigger fired on — in line with that trigger's `echo()` output — rather
     *  than above it (mudlet-web#452). The buffer already has it in the right
     *  place; only the 'message' event waits. */
    deferCommandEcho: ((styled: string) => void) | null = null;

    /**
     * Host::send's echo stage: print a command the player (or an item acting
     * for them) sent, under the showSentText mode. `wantPrint` is the per-call
     * flag `script` mode defers to — `always` and `never` overrule it.
     *
     * Returns the command as Host::send goes on to split it, which is not
     * always the text it was given: `TConsoleModel::printCommand` takes the
     * command by reference and appends the line feed that ends the echoed line
     * to it — unless it puts the echo on the end of a waiting prompt line, which
     * needs no line feed — and inside a trigger it also puts one in front when
     * the line being processed has text. Host::send then splits that on the
     * separator, skips only parts that are empty BEFORE it strips line feeds,
     * and so runs the aliases on an empty command where the text had nothing
     * after its last separator. That is how an echoed empty Enter, `x;;` or
     * `expandAlias("")` reaches a `^$` alias on desktop, while
     * `expandAlias("", false)` goes out as a bare line feed without one.
     */
    echoSentCommand(text: string, wantPrint: boolean): string {
        if (text === '' && !this.shouldEchoEmptyCommand()) return text;
        if (!this.shouldEchoSentText(wantPrint)) return text;
        // echoCommand's own gates: nothing is printed while the server echoes.
        if (this.showSentText === 'never' || (this.client && !this.client.shouldEchoCommand())) return text;
        const last = this.consoles.get('main')?.lastFinishedLine;
        let asSent = text;
        if (this.scriptEchoDeferred) {
            // printCommand's trigger-engine branch: always a trailing line
            // feed, and a leading one when the current line is not empty.
            asSent = (last && last.text !== '' ? '\n' : '') + text + '\n';
        } else if (!last?.isPrompt) {
            asSent = text + '\n';
        }
        this.echoCommand(text);
        return asSent;
    }

    echoCommand(text: string): void {
        if (this.showSentText === 'never') return;
        if (!this.client || this.client.shouldEchoCommand()) {
            const styled = this.styleEchoCommand(text);
            // An `echo()` left without a trailing newline is the line the
            // command is written onto: desktop's printCommand prints
            // "command\n" into the buffer's current line, which is that echo's,
            // so `echo("P1")` then typing `cmdA` is the one line `P1cmdA`
            // (mudlet-web#385). The open line is finished here with the command
            // on it and redrawn as a 'script' line, which the renderer applies
            // to the element already showing the partial; leaving it open would
            // have the next flushOutput draw the whole line again below the
            // command, once more per command echoed.
            // Skipped while trigger-mode echo deferral owns the partial —
            // flushDeferredEcho completes and emits it itself, and stealing it
            // here would drop a trigger's echo off the screen entirely.
            const open = this.scriptEchoDeferred ? null : this.consoles.get('main');
            if (open && open.currentPartial.length > 0) {
                const line = open.currentPartial;
                line.appendBuffer(new AnsiAwareBuffer(styled));
                open.completePartialLine();
                open.wrapAppendedLine(line);
                this.events.emit('message', line, 'script', Date.now());
                return;
            }
            // Into the buffer as well as onto the screen. Mudlet's echoed
            // command is part of the console's contents — getLines() and the
            // cursor APIs see it, and a trigger can match on it — so a version
            // that only reached the renderer left the model missing lines the
            // player could plainly read. appendLine (not echo) because the
            // renderer is driven by the event below: enqueueing it for the
            // drain path as well would render the command twice.
            //
            // The cursor stays where it was, inside a trigger or not:
            // TConsole::printCommand appends below the user cursor without
            // moving it, so a timer's getCurrentLine()/selectString() after a
            // send() still acts on the last server line. And the echo is
            // stored wrapped at the main window's width, like a server line of
            // the same length (mudlet-web#262, #232).
            //
            // Outside the trigger engine, a command sent while the last line is
            // a GA/EOR prompt is written onto that prompt line and nowhere else
            // (printCommand's insertInLine branch, mudlet-web#288) — the screen
            // has always shown it there, and storing it on a line of its own
            // as well put a phantom line in the buffer per command.
            const main = this.consoles.get('main');
            let joinedTo: AnsiAwareBuffer[] | undefined;
            if (main) {
                const line = new AnsiAwareBuffer(styled);
                const prompt = this.scriptEchoDeferred ? null : main.appendToPromptLine(line);
                if (prompt) {
                    joinedTo = main.wrapAppendedLine(prompt);
                } else {
                    main.appendLine(line, false);
                    main.wrapAppendedLine(line);
                }
            }
            // No "> " prefix: Mudlet echoes the bare command. When it joined the
            // prompt line above, OutputRenderer redraws that line (it sees the
            // line's prompt flag cleared) instead of adding a row.
            // The file log needs to know too: desktop logs the prompt line
            // again with the command on it, not the command as a line of its
            // own (mudlet-web#357).
            // Inside a trigger the line that fired has not been drawn yet, so
            // the echo waits for flushDeferredEcho, which draws it after that
            // line — where desktop's printCommand puts it (mudlet-web#452).
            if (this.scriptEchoDeferred && this.deferCommandEcho) {
                this.deferCommandEcho(styled);
                return;
            }
            this.events.emit('message', styled, 'echo', Date.now(), false, joinedTo);
        }
    }

    /** Wrap the echoed command in ANSI truecolor escapes from commandEchoColor
     *  so it renders in the configured foreground (and optional background). */
    private styleEchoCommand(text: string): string {
        const fg = mxpColor(this.commandEchoColor.fg);
        const bg = this.commandEchoColor.bg ? mxpColor(this.commandEchoColor.bg) : null;
        let prefix = '';
        if (fg && fg.space === 'rgb') prefix += `\x1b[38;2;${fg.r};${fg.g};${fg.b}m`;
        if (bg && bg.space === 'rgb') prefix += `\x1b[48;2;${bg.r};${bg.g};${bg.b}m`;
        return prefix ? `${prefix}${text}\x1b[0m` : text;
    }

    /** `isGameCommand` mirrors `cTelnet::sendData`'s flag — see
     *  {@link MudClient.send}. Everything the player or a script submits is one;
     *  auto-login credentials are not, so they can't arm character-at-a-time
     *  detection. */
    send(text: string, echo = true, isGameCommand = true): void {
        this.echoSentCommand(text, echo);
        this.sendData(text, isGameCommand);
    }

    /**
     * `cTelnet::sendData` — put one command on the wire with **no** local echo
     * under any showSentText mode.
     *
     * Mudlet echoes player input exactly once, at the top of `Host::send`,
     * before the command separator split and before aliases see it (see
     * {@link ScriptingEngine.hostSend}); the parts that come out the far side
     * must not echo again. `send(text, false)` cannot express that — `always`
     * overrides the per-call flag — which is the same reason
     * {@link sendSecret} exists. Unlike sendSecret this is an ordinary command:
     * it still warns about text the server encoding can't carry.
     */
    sendData(text: string, isGameCommand = true): void {
        // cTelnet::sendData strips every line feed before it appends the line
        // terminator, so `send("one\ntwo")` reaches the game as the single
        // command `onetwo` — a newline in a script's command never splits it
        // into several. (Typed multi-line input is split by the command line,
        // one level up, before it gets here.)
        text = text.replace(/\n/g, '');
        this.warnIfUnencodable(text);
        if (!this.client) return;
        this.client.send(text, isGameCommand);
    }

    /** Mudlet's `mEncodingWarningIssued`: once per encoding, not once per
     *  command, so a script sending in a loop doesn't paper the screen. Reset by
     *  {@link setServerEncoding} / {@link noteNegotiatedEncoding}, because the
     *  new encoding may have no trouble with what the old one couldn't say. */
    private encodingWarningIssued = false;

    /**
     * Warn when a command cannot survive the trip to the game — cTelnet::sendData
     * posts this before sending anyway, and so do we: the server may still make
     * something of what arrives, and silently dropping the command would be
     * worse than sending it mangled.
     *
     * Warning here rather than in MudClient is deliberate: the encoding belongs
     * to the profile, not the socket, and a player typing at a client that isn't
     * connected yet has just as much use for the notice.
     */
    private warnIfUnencodable(text: string): void {
        if (this.encodingWarningIssued || !text) return;
        if (canEncodeForServer(text, this.serverEncoding)) return;
        this.encodingWarningIssued = true;
        const styled = `\x1b[33m[ WARN ]  - Tried to send '${text}' to the game,`
            + ` but it is unlikely to understand it.\x1b[0m`;
        // Buffer as well as renderer, for the same reason echoCommand does it:
        // a line the player can read has to be a line getLines() and the cursor
        // APIs can see.
        this.consoles.get('main')?.appendLine(new AnsiAwareBuffer(styled));
        this.events.emit('message', styled, 'script', Date.now());
    }

    /** Send credentials/secrets that must NEVER be echoed locally — regardless of
     *  the showSentText mode (including `always`) or the server-echo state. Used
     *  for auto-login passwords. The normal `send(text, false)` only suppresses
     *  the echo in `script` mode; `always` would override it, so a password must
     *  take this path instead of relying on the per-call echo flag. */
    sendSecret(text: string): void {
        if (!this.client) return;
        this.client.send(text, false);
    }

    sendGmcpRaw(message: string): void {
        this.client?.sendGmcpRaw(message);
    }

    /** Reply to a GMCP `Char.Login.Default` request. Pass an account + password
     *  to authenticate, or no account for the hand-off to the game's own
     *  sign-in (the credentials popup's "Use text login"). `tokenStorage` is the
     *  honest answer to whether a sign-in token minted now would be kept. The
     *  password is relayed straight to the wire and never persisted here. */
    sendCharLoginCredentials(account?: string, password?: string, tokenStorage = false): void {
        this.client?.sendCharLoginCredentials(account, password, tokenStorage);
    }

    /** Replay a saved sign-in token (`Char.Login.Reconnect`). False when the
     *  client refused — see `MudClient.sendCharLoginReconnect`. */
    sendCharLoginReconnect(account: string, token: string, secureOnly: boolean, tokenStorage = false): boolean {
        return this.client?.sendCharLoginReconnect(account, token, secureOnly, tokenStorage) ?? false;
    }

    /** Ask the game to restart a remembered provider's browser sign-in. */
    sendCharLoginResume(account: string, provider: string, tokenStorage = false): void {
        this.client?.sendCharLoginResume(account, provider, tokenStorage);
    }

    /** Complete a client-driven OAuth sign-in (`Char.Login.AuthCode`). False
     *  when refused over an unencrypted connection. */
    sendCharLoginAuthCode(
        auth: { code: string; codeVerifier: string; redirectUri: string; nonce?: string },
        tokenStorage = false,
    ): boolean {
        return this.client?.sendCharLoginAuthCode(auth, tokenStorage) ?? false;
    }

    /** Whether the link to the *game* is encrypted right now — the gate on every
     *  `Char.Login` bearer secret. False with no socket. */
    get gameTransportSecure(): boolean {
        return this.client?.gameTransportSecure ?? false;
    }

    sendMSDP(variable: string, values: string[]): boolean {
        return this.client?.sendMSDP(variable, values) ?? false;
    }

    sendSocket(data: string): boolean {
        return this.client?.sendSocket(data) ?? false;
    }

    /** True when there is no live socket — see MudClient.isSocketUnconnected. */
    isSocketUnconnected(): boolean {
        return this.client?.isSocketUnconnected() ?? true;
    }

    /** Mudlet `feedTelnet(data)`. Injects raw bytes into the inbound pipeline as
     *  if the server had sent them.
     *
     *  Works with no connection, which is the state the API is *for*: Mudlet
     *  refuses to inject into a live socket (it would interleave with the real
     *  stream), so every caller — its own test suite included — is offline by
     *  definition. With no client there is no pipeline to inject into, so this
     *  borrows the detached one replay playback already builds for the same
     *  reason: the telnet/ANSI/trigger path needs no socket to run. */
    feedTelnet(data: string): void {
        this.ensureParsingClient().feedTelnet(data);
    }

    /** A feedTriggers() is text the buffer reads, so an encoding a trigger
     *  switched to part way through a read takes effect there, and for the
     *  rest of that read (see MudClient.setServerEncoding). */
    adoptPendingEncoding(): void {
        this.client?.adoptPendingEncoding();
    }

    sendATCP(message: string): boolean {
        return this.client?.sendATCP(message) ?? false;
    }

    sendTelnetChannel102(msg: string): boolean {
        return this.client?.sendTelnetChannel102(msg) ?? false;
    }

    /** Whether GMCP is negotiated on the live connection. False with no client. */
    isGmcpEnabled(): boolean {
        return this.client?.isGmcpEnabled() ?? false;
    }

    /** Whether MSP was negotiated on the live connection. False with no client,
     *  which is what a never-connected profile should report. */
    isMspNegotiated(): boolean {
        return this.client?.isMspNegotiated() ?? false;
    }

    /** Mudlet `Host::isRemoteEchoingActive` — the server is echoing (password
     *  entry), so no command is echoed locally. False with no client. */
    isRemoteEchoingActive(): boolean {
        return this.client ? !this.client.shouldEchoCommand() : false;
    }

    // ── Mudlet replay (record + playback) ───────────────────────────────────

    get replaySpeed(): number { return this._replaySpeed; }
    get isReplayRecording(): boolean { return this.replayRecorder !== null; }
    get isReplaying(): boolean { return this.replayPlayer !== null; }

    /** Deliver any replay chunk that has come due. See ReplayPlayer.pumpDue —
     *  a script standing in for the event loop has to drive this queue too, or a
     *  replay it started never advances past its first chunk. */
    pumpReplay(): number { return this.replayPlayer?.pumpDue() ?? 0; }

    /** Set the playback speed divisor, clamped to Mudlet's 1..1024 range.
     *  Takes effect from the next chunk of an active replay. */
    setReplaySpeed(speed: number): void {
        const s = Math.max(1, Math.min(1024, Math.round(Number(speed) || 1)));
        if (s === this._replaySpeed) return;
        this._replaySpeed = s;
        this.events.emit('replay.speed', s);
    }

    /** Start recording the inbound stream to Mudlet's replay format. Returns
     *  false when a recording is already running. */
    startReplayRecording(): boolean {
        if (this.replayRecorder) return false;
        this.replayRecorder = new ReplayRecorder();
        this.events.emit('replay.recording', true);
        this.postReplayInfo('Replay recording has started.');
        return true;
    }

    /** Stop recording and return the captured stream as a Mudlet .dat file's
     *  bytes, or null when no recording was running. The caller decides where
     *  the bytes go (profile VFS, browser download, …). */
    stopReplayRecording(): Uint8Array | null {
        if (!this.replayRecorder) return null;
        const bytes = this.replayRecorder.encode();
        this.replayRecorder = null;
        this.events.emit('replay.recording', false);
        return bytes;
    }

    /** Start playing a Mudlet-format replay (the Lua `loadReplay` core).
     *  Works offline — with no live connection the chunks feed a detached
     *  client's parsing pipeline. Returns null on success or a human-readable
     *  failure reason (mirroring Mudlet's loadReplay error strings).
     *
     *  `readAt`, when given, reads the file the bytes came from as it is now:
     *  each chunk is read again from it as it comes up, as Mudlet reads its
     *  replay file a chunk at a time while playing (cTelnet::loadReplayChunk),
     *  and a chunk header that has gone bad since the load ends the replay as
     *  corrupt rather than playing on. It throws when the file cannot be read at
     *  all, and then the bytes loaded here are played: Mudlet holds the file
     *  open, and an open file outlives its name being removed. */
    loadReplayData(bytes: Uint8Array, readAt?: (position: number, length: number) => Uint8Array): string | null {
        if (this.replayPlayer) return 'another one may already be in progress';
        const layout = parseReplayLayout(bytes);
        if (layout === null) return 'replay file seems to be corrupt';
        const { chunks, offsetSize } = layout;
        const client = this.ensureParsingClient();
        const durationMs = replayDurationMs(chunks);
        const player: ReplayPlayer = new ReplayPlayer(chunks, {
            speed: () => this._replaySpeed,
            feed: (data) => client.feedReplay(data),
            onDone: () => {
                this.replayPlayer = null;
                this.postReplayInfo('The replay has ended.');
                this.events.emit('replay.over');
            },
            reread: readAt && ((chunk) => {
                if (chunk.position === undefined) return chunk;
                try {
                    return readReplayChunkAt(readAt, chunk.position, offsetSize);
                } catch {
                    return chunk;
                }
            }),
            // cTelnet::endReplay with its corrupt-file warning: the replay is
            // over, so the next loadReplay is free to start.
            onCorrupt: () => {
                if (this.replayPlayer === player) this.replayPlayer = null;
                this.postClientWarning('[ WARN ]  - The replay has been aborted as the file seems to be corrupt.');
                this.events.emit('replay.over');
            },
        });
        this.replayPlayer = player;
        this.postReplayInfo(`Loading replay: ${chunks.length} chunks covering ${formatReplayDuration(durationMs)}.`);
        this.events.emit('replay.start', durationMs);
        this.replayPlayer.start();
        return null;
    }

    /** Stop the active replay without delivering its remaining chunks.
     *  Returns false when no replay is running. */
    abortReplay(): boolean {
        if (!this.replayPlayer) return false;
        this.replayPlayer.abort();
        this.replayPlayer = null;
        this.postReplayInfo('The replay has been aborted.');
        this.events.emit('replay.over');
        return true;
    }

    /** The client whose parsing pipeline injected bytes feed into — replay
     *  chunks and feedTelnet alike. Reuses the live client when one exists;
     *  otherwise creates a detached MudClient that is never connect()ed — the
     *  inbound pipeline works without a socket, and any replies the injected IAC
     *  traffic provokes are dropped by the readyState guards, which is exactly
     *  right when nothing is listening for them. */
    private ensureParsingClient(): MudClient {
        if (!this.client) {
            this.client = new MudClient({ url: '', ...this.options, customEscape: this.customEscape }, this.events as EventBus<MudClientEvents>);
            // Same hand-off setClient() makes, and for the same reason: the
            // encoding belongs to the profile, but the decoder that has to obey
            // it belongs to the client. setServerEncoding() can only reach a
            // client that already exists, so one created here would otherwise
            // start on UTF-8 no matter what the profile had been set to — and
            // the very next feedTelnet would decode the injected bytes with the
            // wrong table while getServerEncoding() reported the right name.
            if (this.serverEncoding !== DEFAULT_SERVER_ENCODING) {
                this.client.setServerEncoding(this.serverEncoding);
            }
        }
        return this.client;
    }

    private postReplayInfo(text: string): void {
        this.events.emit('message', `\x1b[36m[ INFO ]\x1b[0m  - ${text}`, 'script', Date.now());
    }

    /** Mudlet `reconnect()`. Disconnect and redial the most recently connected
     *  URL (set by connect(), so it covers both the app and Lua connect paths).
     *  Returns false when nothing has been dialed yet. */
    reconnect(): boolean {
        if (!this.lastUrl) return false;
        this.connect(this.lastUrl);
        return true;
    }

    /**
     * Mudlet `getServerEncoding()` / `setServerEncoding(name)`.
     *
     * The encoding is the profile's, not the socket's: it can be read and
     * changed with nothing dialed, and the setting carries across a connect.
     * A live client is told about the change so its decoder follows, and a
     * CHARSET negotiation writes the agreed name back here — but the client is
     * not where the answer comes from. It used to be, which made both functions
     * inert until a connection existed, and the name they reported was the
     * decoder's IANA spelling ("utf-8") rather than the one the caller chose
     * ("UTF-8" as `getServerEncodingsList()` spells it).
     */
    getServerEncoding(): string {
        return this.serverEncoding;
    }

    setServerEncoding(name: string): boolean {
        // Canonical, not verbatim: "ISO 8859-1", "iso-8859-1" and "Latin-1" are
        // one encoding under three spellings, and getServerEncoding() has to
        // answer with the one getServerEncodingsList() offered.
        const label = canonicalServerEncoding(String(name ?? ''));
        if (!label) return false;
        // A client that refuses it (it decodes, we only label) leaves both sides
        // as they were, so the caller isn't told a switch happened that didn't.
        if (this.client && !this.client.setServerEncoding(label)) return false;
        this.serverEncoding = label;
        this.encodingWarningIssued = false;
        return true;
    }

    /** Called when CHARSET negotiation settles on a name, so the profile-level
     *  setting reflects what the connection actually agreed.
     *
     *  An encoding this client ACCEPTed from a server's REQUEST is also raised
     *  as `charset.accepted` for saving to the profile, as Mudlet's
     *  `setEncoding(acceptedEncoding, true)` saves it — and, like that, only
     *  when it changed the encoding: cTelnet::setEncoding writes nothing when
     *  the name is already the one in use. A REJECTED request never gets here,
     *  and neither does a server's ACCEPTED reply, which Mudlet ignores. */
    noteNegotiatedEncoding(name: string, acceptedRequest = false): void {
        const label = canonicalServerEncoding(name) ?? name;
        const changed = label !== this.serverEncoding;
        this.serverEncoding = label;
        this.encodingWarningIssued = false;
        if (acceptedRequest && changed) this.events.emit('charset.accepted', label);
    }

    /** Mudlet `getServerEncodingsList()`. The fixed set of encodings Mudlet Web can
     *  decode — available even before a connection is dialed. */
    getServerEncodingsList(): string[] {
        return [...SUPPORTED_SERVER_ENCODINGS];
    }

    /** Mudlet `addSupportedTelnetOption(option)`. Forwards to the live
     *  MudClient when one is attached so the option will be auto-negotiated
     *  on the next IAC WILL/DO from the server. Returns false when no client
     *  is wired up yet. */
    addSupportedTelnetOption(option: number): boolean {
        return this.client?.addSupportedTelnetOption(option) ?? false;
    }

    /** Updates both the active client (if any) and the stored options so the
     *  setting survives a reconnect. */
    setPromptTimeoutMs(ms: number): void {
        this.options.promptTimeoutMs = ms;
        this.client?.setPromptTimeoutMs(ms);
    }

    getPromptTimeoutMs(): number | null {
        return this.client?.getPromptTimeoutMs() ?? this.options.promptTimeoutMs ?? null;
    }

    /** True once this session's game has sent IAC GA / IAC EOR — Mudlet's
     *  `mGA_Driver`. False with no client, which is also what the editor wants:
     *  nothing has proved the game sends one. Latched per client, so it resets
     *  on reconnect; the `prompt` event fires on every marker, which is what the
     *  editor listens to for the transition. */
    get promptMarkerSeen(): boolean {
        return this.client?.promptMarkerSeen ?? false;
    }

    /** Mudlet `setConfig("fixUnnecessaryLinebreaks", …)`. Updates the live client
     *  and the stored options so the setting survives a reconnect. */
    setFixUnnecessaryLinebreaks(enabled: boolean): void {
        this.options.fixUnnecessaryLinebreaks = enabled;
        this.client?.setFixUnnecessaryLinebreaks(enabled);
    }

    /** Mudlet `mUSE_FORCE_LF_AFTER_PROMPT` — the "Force new line on empty
     *  commands" checkbox. Only consulted while the GA linebreak fix is on;
     *  see {@link shouldEchoEmptyCommand}. */
    forceLfAfterPrompt = false;

    /**
     * Whether pressing Enter on an empty command line should echo a blank line.
     *
     * Mudlet's rule, from `Host::send` (Host.cpp:1461):
     *
     *     if (!cmd.isEmpty() || !mUSE_IRE_DRIVER_BUGFIX || mUSE_FORCE_LF_AFTER_PROMPT)
     *
     * The GA linebreak fix exists because those servers already put the cursor
     * on a fresh line after a prompt, so echoing the empty command adds a
     * second blank one. With the fix off — the default, and every non-GA game —
     * an empty command echoes exactly as it always did here.
     */
    private shouldEchoEmptyCommand(): boolean {
        return !(this.options.fixUnnecessaryLinebreaks ?? false) || this.forceLfAfterPrompt;
    }

    /** Mudlet `Host::mUndoServerWrap` / `mUndoServerWrapWidth`, as getConfig
     *  reads them back. */
    get undoServerWrap(): boolean {
        return this.options.undoServerWrap ?? false;
    }

    get undoServerWrapWidth(): number {
        return this.options.undoServerWrapWidth ?? SERVER_WRAP_WIDTH_DEFAULT;
    }

    /** Mudlet `setConfig("undoServerWrap", …)`. Updates the live client and the
     *  stored options so the setting survives a reconnect. */
    setUndoServerWrap(enabled: boolean): void {
        this.options.undoServerWrap = enabled;
        this.client?.setUndoServerWrap(enabled);
    }

    /** Mudlet `setConfig("undoServerWrapWidth", …)`. */
    setUndoServerWrapWidth(width: number): void {
        this.options.undoServerWrapWidth = width;
        this.client?.setUndoServerWrapWidth(width);
    }

    // ── Main console scrollback size ─────────────────────────────────────────
    //
    // Mudlet's per-profile `consoleBufferSize` / `useMaxConsoleBufferSize`
    // (Host.h:384-387). Held on the session rather than read straight into the
    // console because the profile setting is applied during ProfileSession's
    // render, which can run before ScriptingAPI has built the main console —
    // that console asks for the resolved value when it registers itself.
    // Named user windows keep their own size (Mudlet applies the preference to
    // the main console only, mudlet.cpp:2271); scripts size those with
    // setConsoleBufferSize(windowName, …).
    private consoleBufferLines = MAIN_CONSOLE_BUFFER_SIZE;
    /** The preference pair a script's setConsoleBufferSize("main", …) just
     *  wrote, until the profile setting comes back carrying it. */
    private scriptedBufferPreference: [number, boolean] | null = null;

    /** The resolved scrollback cap for the main console, in lines. */
    get consoleBufferSize(): number { return this.consoleBufferLines; }

    /**
     * Mudlet's preference pair. `useMaximum` mirrors `checkBox_useMaxBufferSize`
     * — desktop substitutes `TBuffer::getMaxBufferSize()`, a figure derived from
     * physical memory; a browser tab gets {@link MAX_CONSOLE_BUFFER_SIZE}.
     * Applies immediately to the main console when it exists.
     */
    setConsoleBufferSize(lines: number, useMaximum = false): void {
        // The preference a script has just saved coming back through the store:
        // the console already has that size, and re-applying it would replace
        // the script's own batch size with the preference's 20%.
        const scripted = this.scriptedBufferPreference;
        this.scriptedBufferPreference = null;
        if (scripted && scripted[0] === lines && scripted[1] === useMaximum) return;
        const requested = Number.isFinite(lines) ? Math.trunc(lines) : MAIN_CONSOLE_BUFFER_SIZE;
        this.consoleBufferLines = useMaximum
            ? MAX_CONSOLE_BUFFER_SIZE
            : Math.min(MAX_CONSOLE_BUFFER_SIZE, Math.max(MIN_CONSOLE_BUFFER_SIZE, requested));
        const main = this.consoles.get('main');
        if (main) this.applyConsoleBufferSize(main);
    }

    /**
     * Record a size a script gave the main console (`Host::setMainConsoleBufferSize`,
     * which sets `mConsoleBufferSize` and `mUseMaxConsoleBufferSize` as well as
     * the live buffer), so the preference it saves is not then applied over the
     * live buffer a second time. The caller has already resized the console.
     */
    noteScriptedConsoleBufferSize(lines: number, useMaximum: boolean): void {
        this.consoleBufferLines = lines;
        this.scriptedBufferPreference = [lines, useMaximum];
    }

    /** Push the resolved size onto a console, batch-deletion size and all —
     *  the `setBufferSize(bufferSize, max(100, bufferSize / 5))` of
     *  mudlet.cpp:2270-2271. */
    applyConsoleBufferSize(console: Console): void {
        console.setBatchDeleteSize(consoleBatchDeleteSize(this.consoleBufferLines));
        console.setMaxLines(this.consoleBufferLines);
    }

    /** Commit a line held for a wrap continuation whose flush delay has passed —
     *  the busted `pumpEvents` path, which cannot wait for a real timer. */
    pumpServerWrap(): boolean {
        return this.client?.pumpServerWrapDue() ?? false;
    }

    /** The game's unfinished line, taken from the client so text fed locally
     *  can carry it on (see LineAssembler.takePendingLine). */
    takePendingServerLine(): string {
        return this.client?.takePendingLine() ?? '';
    }

    /** Mudlet `setConfig("inputLineStrictUnixEndings", …)`. Live — the next
     *  command submitted uses the new line terminator. */
    setInputLineStrictUnixEndings(enabled: boolean): void {
        this.options.inputLineStrictUnixEndings = enabled;
        this.client?.setInputLineStrictUnixEndings(enabled);
    }

    /** Mudlet `setConfig("specialForceGAOff", …)`. Stored for the next dial, and
     *  applied at once to a client that is not connected — which is the state a
     *  profile driving `feedTelnet` is in, and the only one where Mudlet lets
     *  the change land early. See MudClient.setForceGaOff. */
    setSpecialForceGAOff(enabled: boolean): void {
        this.options.specialForceGAOff = enabled;
        this.client?.setForceGaOff(enabled);
    }

    /** Mudlet `setConfig("versionInTTYPE", …)` / `("promptForVersionInTTYPE", …)`.
     *  Stored for the next dial and applied to the live client too: desktop
     *  reads `mVersionInTTYPE` when it answers each `SB TTYPE SEND`, so the
     *  server's next request already carries (or drops) the version
     *  (mudlet-web#379). */
    setVersionInTTYPE(enabled: boolean, prompted?: boolean): void {
        this.options.versionInTTYPE = enabled;
        if (prompted !== undefined) this.options.promptForVersionInTTYPE = prompted;
        this.client?.setProtocolFlags({
            versionInTTYPE: enabled,
            ...(prompted !== undefined && { versionInTTYPEPrompted: prompted }),
        });
    }

    /** Mudlet `setConfig("promptForMXPProcessorOn", …)` / `("specialForceMXPProcessorOn", …)`.
     *  Stored only — together they gate whether an in-band `ESC[<n>z` may still
     *  auto-start MXP, which the negotiator decides at connect. The *parser*
     *  side of `specialForceMXPProcessorOn` is applied live by ScriptingEngine;
     *  this is just the detection gate. */
    setMxpProcessorFlags(prompted: boolean, forced: boolean): void {
        this.options.promptForMXPProcessorOn = prompted;
        this.options.specialForceMXPProcessorOn = forced;
    }

    /** Mudlet `setConfig("controlCharacterHandling", …)`. Applies immediately —
     *  every console/text window re-renders control characters (and tab-stops)
     *  under the new mode on their next paint. */
    setControlCharacterMode(mode: ControlCharacterMode): void {
        setActiveControlCharacterMode(mode);
    }

    /** Update the telnet protocol toggles. A live client is told too, so a
     *  toggle switched off mid-session is obeyed by the next offer the server
     *  makes (Mudlet reads its equivalents at negotiation time). Options
     *  already negotiated are not retroactively withdrawn. */
    setProtocolOptions(opts: { gmcpEnabled?: boolean; mttsEnabled?: boolean; msdpEnabled?: boolean; msspEnabled?: boolean; charsetEnabled?: boolean; mspEnabled?: boolean; mccpEnabled?: boolean; mxpEnabled?: boolean; mnesEnabled?: boolean; newEnvironEnabled?: boolean; screenReaderAdvertised?: boolean; osc8HyperlinksEnabled?: boolean; nawsEnabled?: boolean; subprotocols?: string[] }): void {
        if (opts.gmcpEnabled !== undefined) this.options.gmcpEnabled = opts.gmcpEnabled;
        if (opts.mttsEnabled !== undefined) this.options.mttsEnabled = opts.mttsEnabled;
        if (opts.msdpEnabled !== undefined) this.options.msdpEnabled = opts.msdpEnabled;
        if (opts.msspEnabled !== undefined) this.options.msspEnabled = opts.msspEnabled;
        if (opts.charsetEnabled !== undefined) this.options.charsetEnabled = opts.charsetEnabled;
        if (opts.mspEnabled !== undefined) this.options.mspEnabled = opts.mspEnabled;
        if (opts.mccpEnabled !== undefined) {
            this.options.mccpEnabled = opts.mccpEnabled;
            // `specialForceCompressionOff` is read when the server offers, so
            // it applies to the live connection too (mudlet-web#379). A stream
            // already compressing is left running, as on desktop.
            this.client?.setMccpEnabled(opts.mccpEnabled);
        }
        if (opts.mxpEnabled !== undefined) this.options.mxpEnabled = opts.mxpEnabled;
        if (opts.mnesEnabled !== undefined) this.options.mnesEnabled = opts.mnesEnabled;
        if (opts.newEnvironEnabled !== undefined) this.options.newEnvironEnabled = opts.newEnvironEnabled;
        if (opts.screenReaderAdvertised !== undefined) this.options.screenReaderAdvertised = opts.screenReaderAdvertised;
        if (opts.osc8HyperlinksEnabled !== undefined) this.options.osc8HyperlinksEnabled = opts.osc8HyperlinksEnabled;
        if (opts.nawsEnabled !== undefined) this.options.nawsEnabled = opts.nawsEnabled;
        if (opts.subprotocols !== undefined) this.options.subprotocols = opts.subprotocols;
        // Everything the negotiator reads, by the name it reads it under. The
        // undefined-guarded assignments above have already dropped the keys
        // the caller left out, so this passes on what actually changed.
        this.client?.setProtocolFlags({
            ...(opts.gmcpEnabled !== undefined && { gmcpEnabled: opts.gmcpEnabled }),
            ...(opts.mttsEnabled !== undefined && { mttsEnabled: opts.mttsEnabled }),
            ...(opts.msdpEnabled !== undefined && { msdpEnabled: opts.msdpEnabled }),
            ...(opts.msspEnabled !== undefined && { msspEnabled: opts.msspEnabled }),
            ...(opts.charsetEnabled !== undefined && { charsetEnabled: opts.charsetEnabled }),
            ...(opts.mspEnabled !== undefined && { mspEnabled: opts.mspEnabled }),
            ...(opts.mxpEnabled !== undefined && { mxpEnabled: opts.mxpEnabled }),
            ...(opts.mnesEnabled !== undefined && { mnesEnabled: opts.mnesEnabled }),
            ...(opts.newEnvironEnabled !== undefined && { newEnvironEnabled: opts.newEnvironEnabled }),
            ...(opts.nawsEnabled !== undefined && { nawsEnabled: opts.nawsEnabled }),
            ...(opts.screenReaderAdvertised !== undefined && { screenReaderAdvertised: opts.screenReaderAdvertised }),
            ...(opts.osc8HyperlinksEnabled !== undefined && { osc8HyperlinksEnabled: opts.osc8HyperlinksEnabled }),
        });
    }

    /** Record the main output area's character grid (columns × rows) and forward
     *  it to the live client for NAWS. Stored on the session so a client created
     *  on a later connect() is seeded with the current size. Called by the
     *  WindowManager whenever the main console's grid changes. */
    setWindowSize(cols: number, rows: number): void {
        this.windowSize = { cols, rows };
        this.client?.setWindowSize(cols, rows);
    }

    /** Record the main console's wrap column (0 for off) and pass it to the
     *  live client: desktop reports `min(columns, wrap)` as the NAWS width and
     *  the wrap itself as WORD_WRAP, and re-sends NAWS when it changes. Called
     *  by the scripting API whenever the profile's `outputWrapAt` is applied. */
    setWrapAt(wrapAt: number): void {
        this.wrapAt = wrapAt;
        this.client?.setWrapAt(wrapAt);
    }

    /** Record whether the main console shows its timestamp gutter, which
     *  desktop takes off the NAWS width. Called by the main output view. */
    setTimestampsShown(shown: boolean): void {
        this.timestampsShown = shown;
        this.client?.setTimestampsShown(shown);
    }

    private teardownClient(): void {
        for (const unsub of this.stateUnsubs) unsub();
        this.stateUnsubs = [];
        this.client?.disconnect();
        this.client = null;
    }

    get destroyed(): boolean { return this._destroyed; }

    /** Release resources that live outside the JS heap. In-memory state (maps,
     *  arrays, sub-managers) is reclaimed by GC once the instance is dropped, so
     *  this only handles the three things that don't self-clean: the WebSocket
     *  (via `teardownClient`), Web Audio nodes, and any EventBus
     *  listeners with an AbortSignal cleanup still pending. Idempotent. */
    destroy(): void {
        if (this._destroyed) return;
        this._destroyed = true;
        // Silence replay machinery first — the player's timer chain would
        // otherwise keep feeding a torn-down pipeline. No lifecycle messages
        // during teardown; the output is going away anyway.
        this.replayPlayer?.abort();
        this.replayPlayer = null;
        this.replayRecorder = null;
        this.cancelFailedConnectionRetry();
        if (typeof window !== 'undefined') {
            window.removeEventListener('beforeunload', this.beforeUnload);
            window.removeEventListener('pagehide', this.pageHide);
        }
        // Persist any pending map view changes (e.g. a just-changed per-area
        // zoom) before tearing down. The save is async but the worker + IDB
        // outlive this instance, so an in-app close still completes it.
        this.windows.flushMapSave();
        this.teardownClient();
        this.sounds.destroy();
        this.videos.destroy();
        this.events.clear();
    }

    private setStatus(status: SessionStatus): void {
        this._status = status;
        this.events.emit('status', status);
    }

    private setPing(duration: number | null): void {
        this._ping = duration;
        this.events.emit('ping', duration);
    }

    private reportConnectionError(message: string): void {
        // Not printed here any more: it is the *reason* the disconnect notice
        // that follows carries, exactly as cTelnet folds the socket's
        // errorString() into "Socket got disconnected, for reason:"
        // (ctelnet.cpp:1132-1134). Printing both said the same thing twice, in two
        // different formats. `client.error` always precedes `client.disconnect`
        // (MudClient.onclose emits them in that order, and the constructor-throw
        // path emits both), so the message is never lost.
        this.disconnectReason = message;
        this.events.emit('script.log', `[connection error] ${message}`, 'error');
    }

    /** One of cTelnet's `postMessage()` notices. Emitted as a normal `message`,
     *  so it reaches the console, the session log and a saved replay alike —
     *  the whole point of the issue: a transcript that ends mid-sentence should
     *  say why. Prefix colours follow the ones already used for the TLS notices
     *  in ProfileSession. */
    private postSocketMessage(prefix: keyof typeof SOCKET_MESSAGE_PREFIX, text: string): void {
        const tag = SOCKET_MESSAGE_PREFIX[prefix];
        this.postSocketLine(`${tag.color}${tag.label}\x1b[0m${tag.gap}- ${text}`);
    }

    /** cTelnet's postMessage prints into the main console like anything else,
     *  so its notices are lines getLineCount() counts and getLines() returns —
     *  a script indexing lines after a connect or a disconnect lands where it
     *  does on desktop only if they are (mudlet-web#339). Stored as well as
     *  rendered, as {@link warnIfUnencodable} does, and wrapped at the main
     *  window's width like any other line. */
    /** Host::postMessage for a notice from elsewhere in the client (a failed
     *  exportAreaImage save): a stored main-console line, as cTelnet's are. */
    postMessageLine(styled: string): void {
        this.postSocketLine(styled);
    }

    private postSocketLine(styled: string): void {
        const main = this.consoles.get('main');
        if (main) {
            const line = new AnsiAwareBuffer(styled);
            main.appendLine(line);
            main.wrapAppendedLine(line);
        }
        this.events.emit('message', styled, 'script', Date.now());
    }

    /** cTelnet's "[ INFO ]  - Attempting an open connection to %1:%2 ..."
     *  (ctelnet.cpp:1485/1494 for IPv4, :1454/1463 for IPv6) and its secure
     *  variant (:1362-1430). `mud`-mode profiles reach
     *  the game through the telnet→WebSocket proxy, which is what Mudlet's
     *  "via proxy" wording describes, so it is used for exactly those. */
    private announceConnecting(url: string): void {
        const target = parseDialTarget(url);
        this.dialTarget = target;
        this.secureDial = target.secure;
        this.dialAnnounced = true;
        const verb = target.secure ? 'a secure connection' : 'an open connection';
        this.postSocketMessage('INFO', target.viaProxy
            ? `Attempting ${verb} to ${target.address} via proxy...`
            : `Attempting ${verb} to ${target.address} ...`);
    }

    /** cTelnet's open-connection notice (ctelnet.cpp:920-935). Desktop always
     *  names the address family it won the dual-stack race with — "Open
     *  connection made (IPv4)." / "(IPv6)." — because it opens both and reports
     *  whichever answered. A browser WebSocket exposes no such thing, so the
     *  suffix is dropped rather than guessed at; this is the one notice here
     *  that is not Mudlet's string verbatim. */
    private announceConnected(): void {
        // The secure counterpart is announced by the `tls.established` handler
        // in ProfileSession ("Secure connection made (…)"), which is the real
        // parallel: Mudlet wires slot_socketConnected to QSslSocket::encrypted
        // for a secure profile, and here the WebSocket opening only proves the
        // proxy answered — not that it shook hands with the game.
        if (this.secureDial) return;
        this.postSocketMessage('OK', 'Open connection made.');
    }

    /** cTelnet's slot_socketError / host-lookup failure notice, for a dial that
     *  never reached the game (ctelnet.cpp slot_socketError,
     *  slot_socketHostFound). No "Socket got disconnected" and no connection
     *  time: nothing was connected. Posted before sysDisconnectionEvent, as
     *  handleFailedConnection raises it only after the player has been told.
     *  An attempt called off by the player is not news, and says nothing. */
    private announceFailedConnection(): void {
        if (!this.dialAnnounced) return;
        this.dialAnnounced = false;
        const error = this.disconnectReason;
        this.disconnectReason = null;
        const target = this.dialTarget;
        // Called off (Disconnect, or a new dial replacing it) rather than failed:
        // not counted — disconnectIt has just reset the count, and connectIt
        // keeps an abandoned socket from being "counted against the attempt
        // being started here".
        if (this.deliberateDisconnect || !target) return;
        this.failedConnectionCount += 1;
        const { reason, hostNotFound, proxyUnreachable } = describeFailedAttempt(this.lastClose, error, this.socketOpened, target);
        if (hostNotFound) {
            this.postSocketMessage('ERROR', `Unable to connect to "${target.host}".`);
            this.postSocketContinuation('Check your internet connection and the details entered for the game server.');
        } else if (proxyUnreachable) {
            this.postSocketMessage('ERROR', `Unable to connect to ${target.address} via proxy - ${reason}.`);
            this.postSocketContinuation('Check the proxy details entered in the profile preferences.');
        } else {
            this.postSocketMessage('ERROR', `Unable to connect to ${target.address} - ${reason}.`);
            this.postSocketContinuation('Check your internet connection and the details entered for the game server.');
        }
    }

    /** How many attempts in a row have failed to reach the game. */
    get failedConnections(): number { return this.failedConnectionCount; }

    /**
     * The retry half of cTelnet's `handleFailedConnection`, for a profile set to
     * reconnect automatically: say when, then try again after 5 s, doubling per
     * failure in a row up to 60 s. The caller decides whether a retry is wanted
     * at all (the profile option, `dontReconnect`); the timer is ours, so that
     * a Connect, a Disconnect or closing the profile calls it off, as each of
     * them stops `mTimerFailedConnectionRetry`.
     */
    scheduleFailedConnectionRetry(redial: () => void): void {
        if (this._destroyed) return;
        // Only while the failure is still the last word: a dial started since
        // (the player's own Connect) has made the retry moot.
        if (this._status !== 'disconnected') return;
        this.cancelFailedConnectionRetry();
        const delay = failedConnectionRetryDelayMs(this.failedConnectionCount);
        const seconds = Math.round(delay / 1000);
        this.postSocketMessage('INFO', `Trying again in ${seconds} second${seconds === 1 ? '' : 's'}...`);
        this.failedConnectionRetry = setTimeout(() => {
            this.failedConnectionRetry = null;
            if (!this._destroyed) redial();
        }, delay);
    }

    private cancelFailedConnectionRetry(): void {
        if (this.failedConnectionRetry === null) return;
        clearTimeout(this.failedConnectionRetry);
        this.failedConnectionRetry = null;
    }

    /** A `[ WARN  ]` notice from the client, laid out as cTelnet::postMessage
     *  does: the prefix in cyan and the text in orange (here the ANSI yellow
     *  its other notices use), each further line indented to the end of the
     *  prefix. */
    private postClientWarning(message: string): void {
        const [first, ...rest] = message.replace(/\n+$/, '').split('\n');
        const match = /^(\[[^\]]*\]\s*- *)(.*)$/.exec(first);
        const prefix = match ? match[1] : '';
        const body = match ? match[2] : first;
        this.postSocketLine(`\x1b[36m${prefix}\x1b[33m${body}\x1b[0m`);
        for (const line of rest) this.postSocketLine(`\x1b[33m${' '.repeat(prefix.length)}${line}\x1b[0m`);
    }

    /** The indented, yellow second row of a two-line notice — Mudlet's "%1\n%2"
     *  renders as two rows, and a `message` here is one. */
    private postSocketContinuation(text: string): void {
        this.postSocketLine(`\x1b[33m            ${text}\x1b[0m`);
    }

    /** cTelnet's disconnect pair: the reason (ctelnet.cpp:1073-1136) and then
     *  the connection time (ctelnet.cpp:994-999). Posted on *every* disconnect — a clean
     *  server close and an idle kick used to produce nothing at all, because
     *  they never reach the abnormal-close path. */
    private announceDisconnected(): void {
        if (!this.dialAnnounced) return;
        this.dialAnnounced = false;
        const elapsed = this.connectedAt === null ? 0 : Date.now() - this.connectedAt;
        // cTelnet's precedence, in its order (ctelnet.cpp:1077-1093): the user's
        // own click, then the "dropped almost immediately" window, and only then
        // the socket's own errorString(). The window comes FIRST — a server that
        // slams the door on login drops us with a socket error inside those five
        // seconds, and Mudlet still calls that a rejection rather than repeating
        // the transport's words. (A dial that never connected doesn't get here:
        // {@link announceFailedConnection} has answered it already.)
        //
        // (Mudlet has a TLS-handshake arm between the first two; ours is handled
        // separately by ProfileSession's tls.error path, which posts its own
        // notice before this one runs.)
        // Past the window with nothing more specific, a close the other end made
        // is what Qt's errorString() calls RemoteHostClosedError — the proxy
        // relays the game hanging up as a plain close frame, so there is no
        // transport error to quote, but cTelnet always has this one to hand.
        const reason = this.deliberateDisconnect ? 'User Disconnected'
            : elapsed < CONNECTION_REJECTED_WINDOW_MS ? 'Connection/login attempt rejected by server'
            : this.disconnectReason ?? (this.lastClose ? REMOTE_HOST_CLOSED : null);
        if (reason) {
            // Two lines, because Mudlet's "%1\n%2" renders as two and a `message`
            // here is one console row. The indent aligns the reason under the
            // text and the yellow is postMessage's ALERT body colour, so the row
            // reads as part of the notice rather than as game output.
            this.postSocketMessage('ALERT', 'Socket got disconnected, for reason:');
            this.postSocketContinuation(reason);
        } else {
            this.postSocketMessage('ALERT', 'Socket got disconnected.');
        }
        this.postSocketMessage('INFO', `Connection time: ${formatConnectionTime(elapsed)}.`);
        this.connectedAt = null;
        this.disconnectReason = null;
        // `deliberateDisconnect` is deliberately NOT cleared here — anything
        // subscribing to `client.disconnect` after this handler still has to be
        // able to tell a hang-up from a drop. {@link connect} clears it instead,
        // which is the only place it matters.
    }
}

/** Mudlet's message prefixes, spacing included — `postMessage` aligns them to a
 *  fixed width and colours the tag separately from the body (ctelnet.cpp:4878,
 *  prefix scan :4895-4903, ALERT/INFO colours :4944-4959).
 *  The colours match the ones the TLS notices already use. */
const SOCKET_MESSAGE_PREFIX = {
    INFO:  { label: '[ INFO ]',  color: '\x1b[36m', gap: '  ' },
    OK:    { label: '[  OK  ]',  color: '\x1b[32m', gap: '  ' },
    ALERT: { label: '[ ALERT ]', color: '\x1b[31m', gap: ' '  },
    ERROR: { label: '[ ERROR ]', color: '\x1b[31m', gap: ' '  },
} as const;

/** Qt's QAbstractSocket::RemoteHostClosedError text, the reason cTelnet gives
 *  for a game that simply hung up. */
const REMOTE_HOST_CLOSED = 'The remote host closed the connection';

/** cTelnet's `FAILED_CONNECTION_RETRY_DELAY` / `_MAX_DELAY` (ctelnet.cpp):
 *  how long to leave a game that could not be reached before trying again,
 *  doubling with each failure in a row. */
export const FAILED_CONNECTION_RETRY_DELAY_MS = 5_000;
export const FAILED_CONNECTION_RETRY_MAX_DELAY_MS = 60_000;

/** The wait before retry number `failures` (1-based) —
 *  `min(DELAY * 2^min(failures - 1, 5), MAX_DELAY)`, as cTelnet computes it. */
export function failedConnectionRetryDelayMs(failures: number): number {
    const shift = Math.min(Math.max(failures - 1, 0), 5);
    return Math.min(FAILED_CONNECTION_RETRY_DELAY_MS * (1 << shift), FAILED_CONNECTION_RETRY_MAX_DELAY_MS);
}

/** Node's errno codes for a failed connect, as the proxy relays them, in the
 *  words Qt's errorString() uses for the same failure — which is what cTelnet
 *  prints. */
const SOCKET_ERROR_TEXT: Record<string, string> = {
    ECONNREFUSED: 'Connection refused',
    ECONNRESET: REMOTE_HOST_CLOSED,
    ETIMEDOUT: 'Socket operation timed out',
    EHOSTUNREACH: 'Network unreachable',
    ENETUNREACH: 'Network unreachable',
    ENOTFOUND: 'Host not found',
    EAI_AGAIN: 'Host not found',
};

/** Why an attempt failed, from what the proxy or the browser said about it.
 *  `hostNotFound` picks cTelnet's separate lookup-failure message. */
function describeFailedAttempt(
    close: CloseEvent | null,
    error: string | null,
    socketOpened: boolean,
    target: DialTarget,
): { reason: string; hostNotFound: boolean; proxyUnreachable: boolean } {
    const raw = close?.reason?.trim() ?? '';
    if (raw) {
        const code = /\b(E[A-Z_]+)$/.exec(raw)?.[1];
        if (code && SOCKET_ERROR_TEXT[code]) {
            return { reason: SOCKET_ERROR_TEXT[code], hostNotFound: code === 'ENOTFOUND' || code === 'EAI_AGAIN', proxyUnreachable: false };
        }
        return { reason: raw.replace(/^Proxy:\s*/, ''), hostNotFound: false, proxyUnreachable: false };
    }
    if (!socketOpened) {
        // A browser reports nothing about a WebSocket that never opened (1006,
        // no reason) — the transport's words, when there are any, come from a
        // constructor that threw.
        const thrown = /^Failed to open WebSocket:\s*(.*)$/.exec(error ?? '');
        const detail = thrown?.[1];
        if (target.viaProxy) {
            return { reason: detail || 'The proxy could not be reached', hostNotFound: false, proxyUnreachable: true };
        }
        return { reason: detail || 'The server could not be reached', hostNotFound: false, proxyUnreachable: false };
    }
    return { reason: REMOTE_HOST_CLOSED, hostNotFound: false, proxyUnreachable: false };
}

/** How soon after connecting a drop still counts as the server rejecting us
 *  rather than a real session ending — cTelnet's `timeOffset < 5000`
 *  (ctelnet.cpp:1087). */
const CONNECTION_REJECTED_WINDOW_MS = 5000;

/** What a dialed URL is actually reaching, for the "Attempting …" notice.
 *  A `mud`-mode URL is the proxy's, carrying the game's host/port as query
 *  params; a `websocket`-mode one is the game's own endpoint. */
interface DialTarget { address: string; host: string; secure: boolean; viaProxy: boolean }

function parseDialTarget(url: string): DialTarget {
    try {
        const parsed = new URL(url);
        const host = parsed.searchParams.get('host');
        if (host) {
            const port = parsed.searchParams.get('port') ?? '23';
            return { address: `${host}:${port}`, host, secure: parsed.searchParams.get('tls') === '1', viaProxy: true };
        }
        return { address: url, host: parsed.hostname, secure: parsed.protocol === 'wss:', viaProxy: false };
    } catch {
        return { address: url, host: url, secure: false, viaProxy: false };
    }
}

/** hh:mm:ss.zzz — the shape cTelnet's "Connection time" line uses. */
function formatConnectionTime(ms: number): string {
    const p = (n: number, width = 2) => String(n).padStart(width, '0');
    const total = Math.max(0, Math.round(ms));
    return `${p(Math.floor(total / 3_600_000))}:${p(Math.floor(total / 60_000) % 60)}`
        + `:${p(Math.floor(total / 1000) % 60)}.${p(total % 1000, 3)}`;
}

/** hh:mm:ss for the replay-loading info line (Mudlet logs the same shape). */
function formatReplayDuration(ms: number): string {
    const totalSecs = Math.round(ms / 1000);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(Math.floor(totalSecs / 3600))}:${p(Math.floor(totalSecs / 60) % 60)}:${p(totalSecs % 60)}`;
}
