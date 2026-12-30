import { EventBus } from "../../core/EventBus";
import { AnsiAwareBuffer } from "../text/FormatState";
import { createPassthroughProcessor, type ChunkProcessor } from "../triggers/ChunkProcessor";
import type { CustomEscapeParser } from "../text/customEscape";
import {
    CharsetHandler,
    CHARSET_COMMAND_CODE,
    CLIENT_NAME,
    CLIENT_VERSION,
    createGmcpStream,
    createMsdpStream,
    createMsspStream,
    createTelnetOptionParser,
    EchoHandler,
    encodeGmcp,
    encodeGmcpRaw,
    encodeMsdp,
    GMCP_COMMAND_CODE,
    GMCP_IAC,
    GMCP_SB,
    GMCP_SE,
    MccpHandler,
    MSDP_COMMAND_CODE,
    MSP_COMMAND_CODE,
    MspParser,
    MSSP_COMMAND_CODE,
    MXP_COMMAND_CODE,
    NEW_ENVIRON_COMMAND_CODE,
    normalizeCharsetName,
    ATCP_COMMAND_CODE,
    OPT_ATCP,
    OPT_TELNET_102,
    parseAtcpMessage,
    TELNET_102_COMMAND_CODE,
    SessionCodec,
    toByteString,
    stripTelnetSequences,
    type TextAheadSlot,
    TELNET_GA,
    TTYPE_COMMAND_CODE,
} from "../protocol";
import {
    CHAR_LOGIN_CLIENT_VERSION,
    parseCharLoginDefault,
    parseCharLoginResult,
    parseCharLoginToken,
    parseCharLoginUrl,
} from "../protocol/charLoginFlow";
import type { MudClientEvents, TlsEstablished, TlsError } from "../events";
import { LineAssembler } from "./LineAssembler";
import { TelnetNegotiator, type TelnetNegotiatorFlags } from "./TelnetNegotiator";
import { SubnegotiationRepair } from "./SubnegotiationRepair";
import { ResumableSocket } from "./ResumableSocket";
import {
    debugFramesEnabled,
    debugGaEnabled,
    debugMspEnabled,
    debugTelnetEnabled,
    logOutboundBytes,
    logTelnetNegotiation,
} from "./telnetDebug";

export type { MudClientEvents } from "../events";
export { SUPPORTED_SERVER_ENCODINGS, DEFAULT_SERVER_ENCODING, canonicalServerEncoding, canEncodeForServer } from "../protocol";

export interface MudClientOptions {
    url: string;
    mccpEnabled?: boolean;
    commandEcho?: boolean;
    chunkProcessor?: ChunkProcessor;
    /** The profile's setCustomEscapeDelimiters() parser; every run of server
     *  text goes through it before decoding while it has delimiters. */
    customEscape?: CustomEscapeParser;
    /** Milliseconds to hold a partial trailing line (text after the last `\n`)
     *  before flushing it as a prompt. Mirrors Mudlet's "Network packet timeout"
     *  preference; defaults to 300ms. Once a server has sent IAC GA or IAC EOR
     *  at least once, the client latches into "GA-driver" mode and the partial
     *  tail is flushed by the prompt marker instead of this timer — so the value
     *  only matters as an idle safety net (e.g. a line split across frames whose
     *  remainder never arrives). */
    promptTimeoutMs?: number;
    /** Whether to accept GMCP (telnet option 201) negotiation. Default true.
     *  When false, the client silently ignores IAC WILL/DO GMCP so the server
     *  never sees a positive ack and no GMCP envelopes flow. */
    gmcpEnabled?: boolean;
    /** Whether to accept TERMINAL-TYPE / MTTS (telnet option 24) negotiation.
     *  Default true. When false, IAC DO TTYPE is ignored so the server falls
     *  back to its non-MTTS code path. */
    mttsEnabled?: boolean;
    /** Whether to accept MSDP (telnet option 69) negotiation. Default false.
     *  When false, IAC WILL/DO MSDP is ignored and no MSDP envelopes flow. */
    msdpEnabled?: boolean;
    /** Whether to accept MSSP (telnet option 70) negotiation. Default true
     *  (matching Mudlet). When false, IAC WILL/DO MSSP is ignored and the
     *  server's status subnegotiation never arrives. */
    msspEnabled?: boolean;
    /** Whether to accept CHARSET (telnet option 42, RFC 2066) negotiation.
     *  Default true. When false, IAC WILL/DO CHARSET is ignored and the
     *  session stays on the UTF-8 baseline (so non-ASCII bytes from non-UTF-8
     *  MUDs render as replacement chars). */
    charsetEnabled?: boolean;
    /** Whether to enable MSP (MUD Sound Protocol, telnet option 90). Default
     *  false. When true the client negotiates the option; commands then arrive
     *  as `IAC SB MSP` subnegotiations and are dispatched as `msp` events.
     *  Inline `!!SOUND(...)` / `!!MUSIC(...)` tags in MUD text are never
     *  parsed — as in Mudlet, they stay in the line for triggers to handle
     *  (typically via `receiveMSP`). */
    mspEnabled?: boolean;
    /** Whether to accept MXP (telnet option 91) negotiation. Default true.
     *  When false, IAC WILL/DO MXP is ignored so the server never sees a
     *  positive ack and no in-band MXP markup is parsed (tags pass through as
     *  literal text). The actual tag parsing lives downstream in the scripting
     *  engine, gated on the `mxp.negotiated` event this client emits. */
    mxpEnabled?: boolean;
    /** Whether to answer telnet option 39 in MNES mode (Mud New-Environ
     *  Standard). Default false. When on, the client reports the five MNES core
     *  variables (CHARSET / CLIENT_NAME / CLIENT_VERSION / MTTS / TERMINAL_TYPE),
     *  framed as NEW_ENVIRON_VAR. MNES takes precedence over plain NEW-ENVIRON
     *  when both are enabled — matching Mudlet, which restricts the reported set
     *  to these five whenever MNES is active. */
    mnesEnabled?: boolean;
    /** Whether to answer telnet option 39 in plain NEW-ENVIRON mode (RFC 1572,
     *  "Client Variables Standard"). Default false. When on (and MNES off), the
     *  client reports the five core variables plus an extended capability set
     *  (ANSI, 256_COLORS, TRUECOLOR, UTF-8, TLS, WORD_WRAP, …), framed as
     *  NEW_ENVIRON_USERVAR. Mudlet exposes MNES and NEW-ENVIRON as two separate
     *  toggles over the same telnet option; Mudlet Web mirrors that. */
    newEnvironEnabled?: boolean;
    /** Whether to advertise screen-reader use, reported as the MTTS SCREEN
     *  READER bit and the NEW-ENVIRON `SCREEN_READER` capability
     *  (`setConfig("advertiseScreenReader", …)`). Default false. */
    screenReaderAdvertised?: boolean;
    /** Whether OSC 8 hyperlinks are enabled for this profile (Mudlet 5.0's
     *  `mEnableOSC8Hyperlinks`). Reported as the `OSC_HYPERLINKS_*` NEW-ENVIRON
     *  capability block — all "0" when off. Default true. The rendering half of
     *  the toggle lives in the ANSI parser, not here. */
    osc8HyperlinksEnabled?: boolean;
    /** Whether to negotiate NAWS / window size (telnet option 31). Default true
     *  (matching Mudlet). When true the client offers IAC WILL NAWS on connect
     *  and, once the server accepts (IAC DO NAWS), reports the main output
     *  area's character grid (columns × rows) and re-sends it on every resize.
     *  When false the client never offers NAWS and ignores IAC DO NAWS. */
    nawsEnabled?: boolean;
    /** Mudlet's "Fix unnecessary linebreaks on GA servers"
     *  (`setConfig("fixUnnecessaryLinebreaks", …)`, host flag
     *  `mUSE_IRE_DRIVER_BUGFIX`). Default false. When true, a single spurious
     *  leading newline is stripped from the start of each block of a read that
     *  ends in GA/EOR — the IRE-server bug Mudlet patches in
     *  `cTelnet::gotPrompt`. See LineAssembler.stripPromptBlockNewline. */
    fixUnnecessaryLinebreaks?: boolean;
    /** Mudlet's `Host::mUndoServerWrap` — rejoin the lines the game wrapped
     *  itself, so triggers and rendering see whole logical lines. Default false.
     *  See LineAssembler and mud/text/serverWrap.ts. */
    undoServerWrap?: boolean;
    /** The column that game wraps at (`Host::mUndoServerWrapWidth`, default 80).
     *  Only consulted while {@link undoServerWrap} is on. */
    undoServerWrapWidth?: number;
    /** Mudlet's `setConfig("inputLineStrictUnixEndings", …)` (host flag
     *  `mUSE_UNIX_EOL`). Default false. When true a submitted command is
     *  terminated with a bare `\n` instead of the telnet-standard `\r\n`
     *  (`cTelnet::sendData` appends the CR only when the flag is off) — some
     *  Unix-y servers treat the CR as part of the command. */
    inputLineStrictUnixEndings?: boolean;
    /** Mudlet's `setConfig("specialForceGAOff", …)` (host flag `mFORCE_GA_OFF`).
     *  Default false. When true an inbound IAC GA / IAC EOR is *not* treated as
     *  a prompt marker: the session never latches into GA-driven mode and the
     *  marker becomes a plain newline in the data stream, exactly as
     *  `cTelnet::processSocketData` does in its `else` branch. For servers whose
     *  GA placement is wrong often enough that prompt detection does more harm
     *  than good. Read once per connect (Mudlet snapshots it in `connectIt`), so
     *  a mid-session change applies on the next dial. */
    specialForceGAOff?: boolean;
    /** Mudlet's `setConfig("promptForVersionInTTYPE", …)` (host flag
     *  `mPromptedForVersionInTTYPE`). Default false. Latches once the KaVir
     *  auto-detect has had its say for this profile, so a user who then turns
     *  `versionInTTYPE` back off isn't overridden on the next connect. */
    promptForVersionInTTYPE?: boolean;
    /** Mudlet's `setConfig("promptForMXPProcessorOn", …)` (host flag
     *  `mPromptedForMXPProcessorOn`). Default false. Latches once the in-band
     *  MXP auto-detect has fired for this profile; together with
     *  `specialForceMXPProcessorOn` it decides whether an `ESC[<n>z` from a
     *  server that never negotiated option 91 may still start MXP. */
    promptForMXPProcessorOn?: boolean;
    /** Mudlet's `setConfig("specialForceMXPProcessorOn", …)` (host flag
     *  `mForceMXPProcessorOn`). Default false. Only consulted here for the
     *  in-band-detection gate above — the parser-side effect lives in
     *  ScriptingEngine, which owns the MXP processor. */
    specialForceMXPProcessorOn?: boolean;
    /** Mudlet's `setConfig("versionInTTYPE", …)` (host flag `mVersionInTTYPE`).
     *  Default false. When true the first TTYPE cycle value carries our version
     *  after the client name (`MUDLET-WEB 1.2.3`). Off by default because the
     *  period is not a legal TTYPE character per RFC 1091 — but servers running
     *  KaVir's protocol snippet parse a version out of it and fall back to 16
     *  colours without one, so it's opt-in rather than absent. */
    versionInTTYPE?: boolean;
    /** WebSocket subprotocols to advertise in the opening handshake's
     *  `Sec-WebSocket-Protocol` header (RFC 6455), in preference order — the
     *  server selects at most one. Mutually-exclusive stream *modes*, not layers:
     *  `binary` (raw telnet over binary frames — the mode Mudlet Web decodes),
     *  `telnet` (FluffOS's equivalent name), `telnet.mudstandards.org` (the
     *  mudstandards.org proposal). Empty means open a bare socket. Advertising is
     *  a trade-off: some servers (FluffOS) route a *no-subprotocol* upgrade to a
     *  non-MUD handler and never send data, while others (e.g. last-outpost.com)
     *  *reject* an unrecognized subprotocol with HTTP 400 — hence the per-profile
     *  choice. The server's selection is read back from `socket.protocol` on open
     *  and emitted via `client.subprotocol`. */
    subprotocols?: string[];
}

/** The WebSocket subprotocol name for the mudstandards.org "full telnet stream
 *  over binary frames" profile (https://mudstandards.org/websocket/). Mudlet Web
 *  already speaks this wire format; advertising the name lets a conforming
 *  server confirm the dialect via the RFC 6455 handshake. */
export const MUD_TELNET_SUBPROTOCOL = 'telnet.mudstandards.org';

/** Converts raw bytes into a Latin-1 byte-string (charCode === byte for 0..255),
 *  exactly what atob() used to yield for the downstream telnet/MCCP pipeline.
 *  NB: TextDecoder('latin1') is *not* equivalent — that label maps to
 *  windows-1252 and mangles bytes 0x80–0x9F, so we map by hand. Chunked to stay
 *  within String.fromCharCode's argument limit on large frames. */
function bytesToLatin1(bytes: Uint8Array): string {
    let binary = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    return binary;
}

/** A read waiting in MudClient's inbound queue, at whichever stage it has
 *  reached: as received, split into MCCP pieces (and the warnings between
 *  them), or as text partly through the pipeline. */
type InboundItem =
    | { kind: 'read'; data: string; receivedAt?: number }
    | { kind: 'notice'; notice: string }
    /** A compressed stream starts here: the telnet parser starts it clean. */
    | { kind: 'streamStart' }
    | { kind: 'piece'; data: string; receivedAt?: number; original: string; split: boolean }
    | { kind: 'text'; data: string; receivedAt?: number };

/** Lines a slice of a large read hands the pipeline at a time. */
const INBOUND_SLICE_LINES = 32;
/** How long a slice runs before the event loop gets a turn while the user
 *  has input waiting (where the browser can tell — isInputPending). */
const INBOUND_SLICE_BUDGET_MS = 12;
/** How long a slice runs before the event loop gets a turn regardless: what
 *  timers and input wait at most during a flood.
 *
 *  Not the 12 ms it was. Every turn the event loop gets is a chance for the
 *  browser to render, and a frame costs layout and paint over the console
 *  however few lines it adds, so a 2000-line burst yielding every 12 ms paid
 *  for a frame roughly every slice — a long burst into a long scrollback took
 *  five times as long as one handled whole (#457). 50 ms is the long-task
 *  threshold: the page still answers within a frame or three, and a burst
 *  pays for a quarter of the frames. */
const INBOUND_READ_BUDGET_MS = 50;

/** Chromium's `navigator.scheduling.isInputPending()`: true when a key press
 *  or click is queued behind the running task. False wherever it is missing. */
function inputPending(): boolean {
    const scheduling = (globalThis.navigator as { scheduling?: { isInputPending?: () => boolean } } | undefined)?.scheduling;
    try {
        return scheduling?.isInputPending?.() === true;
    } catch {
        return false;
    }
}

/** Whether a slice that has run `elapsed` ms should give the event loop its
 *  turn. Exported for the tests. */
export function inboundSliceDue(elapsed: number, hasInput: () => boolean = inputPending): boolean {
    if (elapsed >= INBOUND_READ_BUDGET_MS) return true;
    return elapsed >= INBOUND_SLICE_BUDGET_MS && hasInput();
}

/** Where the `n`th line of `data` ends (just past its `\n`), or its length. */
function afterLines(data: string, n: number): number {
    let at = 0;
    for (let i = 0; i < n; i++) {
        const nl = data.indexOf('\n', at);
        if (nl === -1) return data.length;
        at = nl + 1;
    }
    return at;
}

/** Run `fn` as a task of its own, after whatever input and timers are
 *  waiting. A MessageChannel rather than setTimeout(0), which browsers
 *  stretch to 4 ms once timeouts nest. */
let yieldChannel: MessageChannel | null = null;
const yieldQueue: Array<() => void> = [];
function yieldToEventLoop(fn: () => void): void {
    if (typeof MessageChannel === 'undefined') {
        setTimeout(fn, 0);
        return;
    }
    if (!yieldChannel) {
        yieldChannel = new MessageChannel();
        yieldChannel.port1.onmessage = () => { yieldQueue.shift()?.(); };
        // Node keeps a listening port's process alive; this one must not.
        (yieldChannel.port1 as { unref?: () => void }).unref?.();
    }
    yieldQueue.push(fn);
    yieldChannel.port2.postMessage(null);
}

/**
 * The MUD-facing transport: telnet over a WebSocket (direct or via the
 * telnet→WebSocket proxy). Owns the socket lifecycle and the outbound send
 * paths; the protocol concerns are composed from dedicated pieces —
 * {@link TelnetNegotiator} (option negotiation + sysTelnetEvent),
 * {@link SessionCodec}/{@link CharsetHandler} (byte↔char encoding + CHARSET),
 * {@link LineAssembler} (partial-line buffering + prompt flushing),
 * `MccpHandler` (compression), `EchoHandler` (password masking), and the
 * GMCP/MSDP/MSSP subnegotiation streams.
 */
export class MudClient {
    /** The live WebSocket, or null when there is none — before the first
     *  connect, and from the moment disconnect() lets go of one. */
    private socket: ResumableSocket | null = null;
    private readonly eventBus: EventBus<MudClientEvents>;
    private readonly chunkProcessor: ChunkProcessor;
    private readonly customEscape: CustomEscapeParser | null;
    private messageBuffer: { text: string; type: string }[] = [];
    private readonly gmcpStream: (data: string) => void;
    private readonly msdpStream: (data: string) => void;
    private readonly msspStream: (data: string) => void;
    private readonly telnetOptionHandler: (optionData: string) => string;
    private readonly mccpHandler: MccpHandler;
    private readonly echoHandler: EchoHandler;
    private readonly negotiator: TelnetNegotiator;
    /** Writes back the IAC SE a server left off a subnegotiation, before any
     *  inbound parser reads the bytes (see SubnegotiationRepair). */
    private readonly subnegRepair = new SubnegotiationRepair();
    /** The negotiator's option toggles, held here because they are the
     *  profile's and the profile can change under a live connection. Mudlet
     *  reads `mEnableMSSP` and friends at negotiation time, so a setting
     *  switched off mid-session must be obeyed by the next offer rather than
     *  by the next dial. Mutated in place by setProtocolFlags — the
     *  negotiator holds this same object. */
    private readonly negotiatorFlags: TelnetNegotiatorFlags;
    /** Latches once `sysCharacterModeDetected` has fired for this connection so
     *  the warning isn't repeated. Reset on each connect(). See
     *  {@link checkCharacterModePattern}. */
    private charModeDetected = false;
    /** Pending character-at-a-time verdict, armed by a submitted game command
     *  while ECHO+SGA are active and cancelled if the server releases ECHO
     *  first. Null when nothing is in flight. */
    private charModeTimer: ReturnType<typeof setTimeout> | null = null;
    /** Byte↔char codec for the session (inbound streaming decoder + outgoing
     *  encoding). Swapped between encodings by the CHARSET handler. */
    private readonly codec = new SessionCodec();
    private readonly charsetHandler: CharsetHandler;
    /** Whole-line assembly of the decoded text stream (partial-tail buffering,
     *  GA-driven prompt flushing, the idle-flush safety net). */
    private readonly assembler: LineAssembler;
    private readonly url: string;
    /** Buffers a telnet sequence the frame ended in the middle of — a lone
     *  IAC, an option command missing its option byte, or a subnegotiation
     *  without its closing IAC SE — until the next frame completes it. */
    private pendingTelnet = "";
    /** The marker (IAC GA or IAC EOR) that ended the last prompt, while no
     *  text has followed it — cTelnet's mPromptEndedBy. A game that ends each
     *  prompt with both EOR and GA ends it once: the second marker of the pair
     *  ends nothing. 0 when no marker is waiting for its partner. */
    private promptEndedBy = 0;
    /** True once the WebSocket handshake has completed; used to differentiate
     *  "failed to connect" from "connection lost mid-session" in close events. */
    private opened = false;

    /** When the game command now awaiting a reply went out (`performance.now()`),
     *  or null when nothing is being timed. Mudlet's
     *  `cTelnet::begin/finishNetworkLatencyMeasurement`: on a server that marks
     *  its prompts with GA/EOR, the time from a command to the first read
     *  off the socket after it is the network latency `getNetworkLatency()` reports
     *  — the only reading there is, as Mudlet sends no GMCP `Core.Ping`. Timed from the first command of a
     *  burst, so a queued speedwalk isn't credited with the replies to its
     *  earlier steps. */
    private latencyStartedAt: number | null = null;

    /** Set when this dial asked the proxy for TLS (`&tls=1` in the URL), so the
     *  client knows to expect a `tls.established` control frame and to police
     *  the deadline below. */
    private readonly tlsRequested: boolean;
    /** Whether this socket goes to a telnet proxy rather than to the game. Only
     *  the wording of a connection error depends on it. */
    private readonly viaProxy: boolean;
    /** True once the proxy confirmed the handshake, or once any game bytes have
     *  arrived (which can only happen through a working tunnel). */
    private tlsResolved = false;
    private tlsDeadline: ReturnType<typeof setTimeout> | null = null;
    /** The proxy reported a completed TLS handshake with the game on this
     *  socket. Half of {@link gameTransportSecure}. */
    private tlsEstablishedThisSocket = false;
    /** The negotiated `Char.Login` version — `min(client, server)`, learned
     *  from `Char.Login.Default` and echoed back on every client→server message
     *  so both ends agree on it even though base GMCP negotiation is
     *  one-directional. 1 until a server says otherwise, which is also the
     *  right answer for a version 1 server. Per socket: reset on connect, not on
     *  each `Char.Login.Default` (Mudlet splits resetForNewConnection and
     *  resetPerConnectionState the same way). */
    private charLoginVersion = 1;
    /** True once `client.established` has been emitted for the current socket —
     *  the several signals that can prove the game leg is up all funnel through
     *  {@link markEstablished}, and only the first of them counts. */
    private gameEstablished = false;
    /** Fires while the game has been silent for {@link IDLE_PROBE_MS}; see
     *  {@link probeIdleConnection}. */
    private idleProbe: ReturnType<typeof setTimeout> | null = null;
    /** `performance.now()` of the last game frame on the current socket. */
    private lastInboundAt = 0;
    /** True once the server has sent a telnet command (any IAC) on the current
     *  socket — only then is an `IAC NOP` probe something it knows to ignore. */
    private telnetSeen = false;

    commandEcho: boolean;
    private readonly mspParser = new MspParser();
    /** WebSocket subprotocols advertised on connect (see MudClientOptions). */
    private readonly subprotocols: string[];
    /** Mudlet `mUSE_UNIX_EOL` — terminate submitted commands with a bare `\n`.
     *  Read on every send, so a change applies to the next command (Mudlet reads
     *  the host flag in `sendData` too). */
    private strictUnixEndings: boolean;
    /** Mudlet `mFORCE_GA_OFF` — see MudClientOptions.specialForceGAOff. A live
     *  session keeps parsing with the value it connected with (Mudlet snapshots
     *  the host flag into cTelnet at `connectIt`), which here falls out of
     *  MudSession building a fresh client per connect. An unconnected one takes
     *  the change straight away — see {@link setForceGaOff}. */
    private forceGaOff: boolean;
    /** Handed to the telnet sequence parser and mutated in place, so the parser
     *  reads the current setting rather than the one it was built with. */
    private readonly telnetParserOpts = { promptMarkerAsNewline: false };

    constructor(
        {
            url,
            mccpEnabled = true,
            commandEcho = true,
            chunkProcessor,
            customEscape,
            promptTimeoutMs,
            gmcpEnabled = true,
            mttsEnabled = true,
            msdpEnabled = false,
            msspEnabled = true,
            charsetEnabled = true,
            mspEnabled = false,
            mxpEnabled = true,
            mnesEnabled = false,
            newEnvironEnabled = false,
            screenReaderAdvertised = false,
            osc8HyperlinksEnabled = true,
            nawsEnabled = true,
            fixUnnecessaryLinebreaks = false,
            undoServerWrap = false,
            undoServerWrapWidth,
            inputLineStrictUnixEndings = false,
            specialForceGAOff = false,
            versionInTTYPE = false,
            promptForVersionInTTYPE = false,
            promptForMXPProcessorOn = false,
            specialForceMXPProcessorOn = false,
            subprotocols = [],
        }: MudClientOptions,
        eventBus: EventBus<MudClientEvents>,
    ) {
        this.url = url;
        this.commandEcho = commandEcho;
        this.eventBus = eventBus;
        this.chunkProcessor = chunkProcessor ?? createPassthroughProcessor();
        this.customEscape = customEscape ?? null;
        this.subprotocols = subprotocols;
        this.strictUnixEndings = inputLineStrictUnixEndings;
        this.forceGaOff = specialForceGAOff;
        this.telnetParserOpts.promptMarkerAsNewline = specialForceGAOff;

        this.assembler = new LineAssembler(
            {
                onChunk: (text, ts) => this.chunkProcessor.processChunk(text, ts, this),
                onPrompt: () => this.eventBus.emit('prompt'),
                onIdleFlush: () => this.flushMessageBuffer(),
            },
            { promptTimeoutMs, fixUnnecessaryLinebreaks, undoServerWrap, undoServerWrapWidth },
        );

        this.charsetHandler = new CharsetHandler(this.codec, charsetEnabled, {
            sendRaw: (data) => this.sendRaw(data),
            onNegotiated: (displayName, acceptedRequest) => this.eventBus.emit('charset.negotiated', displayName, acceptedRequest),
        });

        this.negotiatorFlags = {
            gmcpEnabled,
            mttsEnabled,
            msdpEnabled,
            msspEnabled,
            charsetEnabled,
            mspEnabled,
            mxpEnabled,
            mnesEnabled,
            newEnvironEnabled,
            nawsEnabled,
            screenReaderAdvertised,
            osc8HyperlinksEnabled,
            versionInTTYPE,
            versionInTTYPEPrompted: promptForVersionInTTYPE,
            mxpInBandDetectionEnabled: specialForceMXPProcessorOn || !promptForMXPProcessorOn,
        };
        this.negotiator = new TelnetNegotiator(
            this.negotiatorFlags,
            eventBus,
            {
                sendRaw: (data) => this.sendRaw(data),
                onGmcpNegotiated: () => this.sendGmcpHandshake(),
                getEncoding: () => this.codec.encoding,
                isMccpEnabled: () => this.mccpHandler.enabled,
                onKaVirProtocolDetected: () => this.eventBus.emit('kavir.detected'),
            },
        );

        // The proxy contract is expressed in the URL, so that's where we learn
        // whether a TLS handshake is supposed to be happening on the far side.
        this.tlsRequested = /[?&]tls=1(?:&|$)/.test(url);
        // And likewise whether there is a proxy at all: `?host=…&port=…` is the
        // contract both proxies read, and a direct websocket URL carries the
        // game's own address instead. Only the wording of a connection error
        // rests on this, so deriving it beats plumbing a mode down here.
        this.viaProxy = /[?&]host=/.test(url) && /[?&]port=/.test(url);

        this.gmcpStream = createGmcpStream({
            onEnvelope: ({ path, value, text }) => {
                this.handleCharLogin(path, value);
                (this.eventBus.emit as (event: string, ...args: unknown[]) => void)(`gmcp.${path}`, value);
                this.eventBus.emit('gmcp', { path, value, text });
            },
            onClientGui: (payload) => {
                this.eventBus.emit('clientGui', payload);
            },
            onUndecoded: (payload) => {
                this.eventBus.emit('gmcpUndecoded', payload);
            },
        });

        this.msdpStream = createMsdpStream({
            decode: (bytes) => this.codec.decodeOutOfBand(bytes),
            onEnvelope: ({ path, value }) => {
                (this.eventBus.emit as (event: string, ...args: unknown[]) => void)(`msdp.${path}`, value);
                this.eventBus.emit('msdp', { path, value });
            },
        });

        this.msspStream = createMsspStream({
            decode: (bytes) => this.codec.decodeOutOfBand(bytes),
            onEnvelope: ({ name, value }) => {
                (this.eventBus.emit as (event: string, ...args: unknown[]) => void)(`mssp.${name}`, value);
                this.eventBus.emit('mssp', { name, value });
            },
        });

        // A telnet subnegotiation body opens with its option code; route each
        // to its protocol handler and ignore the rest.
        this.telnetOptionHandler = createTelnetOptionParser((subneg) => {
            const code = subneg.charCodeAt(0);
            if (code === GMCP_COMMAND_CODE) this.gmcpStream(subneg);
            else if (code === MSDP_COMMAND_CODE) this.msdpStream(subneg);
            else if (code === MSSP_COMMAND_CODE) this.msspStream(subneg);
            else if (code === TTYPE_COMMAND_CODE) this.negotiator.handleTtypeSubneg(subneg);
            // Only while the option is live: Mudlet reads a REQUEST under
            // `enableCHARSET`, so a server that has withdrawn CHARSET cannot go
            // on changing the session's encoding with subnegotiations.
            else if (code === CHARSET_COMMAND_CODE && this.negotiator.isCharsetNegotiated()) {
                this.charsetHandler.handleSubneg(subneg);
            }
            else if (code === MSP_COMMAND_CODE) this.handleMspSubneg(subneg);
            else if (code === MXP_COMMAND_CODE) this.negotiator.handleMxpSubneg();
            else if (code === NEW_ENVIRON_COMMAND_CODE) this.negotiator.handleNewEnvironSubneg(subneg);
            else if (code === TELNET_102_COMMAND_CODE) this.handleChannel102Subneg(subneg);
            else if (code === ATCP_COMMAND_CODE) this.handleAtcpSubneg(subneg);
        }, this.telnetParserOpts);
        // The option commands these two handlers send themselves are noted in
        // the negotiator's option bitsets, which Mudlet keeps for every option
        // it answers (they feed the STATUS reply and the repeat-offer checks).
        const sendOptionRaw = (data: string): void => {
            this.negotiator.noteOptionsSent(data);
            this.sendRaw(data);
        };
        // MccpHandler answers every WILL COMPRESS2 it sees; Mudlet answers one
        // only while the option is off (`!hisOptionState`), so a server
        // re-offering compression it already has is not told DO again — an
        // answer to an option already on can start a negotiation loop
        // (mudlet-web#379).
        this.mccpHandler = new MccpHandler((data) => {
            if (data.length === 3 && data.charCodeAt(0) === 0xFF && data.charCodeAt(1) === 0xFD
                && this.negotiator.isServerOptionOn(data.charCodeAt(2))) return;
            sendOptionRaw(data);
        }, () => {
            // The end of a stream leaves both compression options off on
            // desktop (hisOptionState reset in decompressBuffer), so a game
            // offering compression again afterwards is told DO again.
            this.negotiator.forgetServerOption(0x55);
            this.negotiator.forgetServerOption(0x56);
        }, true);
        this.mccpHandler.enabled = mccpEnabled;

        this.echoHandler = new EchoHandler(
            sendOptionRaw,
            (maskInput) => {
                this.eventBus.emit('telnet.echo', maskInput);
                // The server released ECHO right after the masked line, so this
                // was a transient password prompt, not character-at-a-time mode:
                // cancel any pending detection (cTelnet's OPT_ECHO WONT branch).
                if (!this.echoHandler.serverEchoing) this.cancelCharacterModeDetection();
            },
            () => this.eventBus.emit('telnet.echo.anomaly'),
        );
    }

    /** Mudlet-parity character-at-a-time detection (cTelnet::sendData's
     *  `armCharacterModeDetection`). ECHO+SGA on its own is *not* the signature:
     *  an ordinary line-mode server masking a password negotiates exactly the
     *  same pair. The two are told apart by behaviour, so detection is armed
     *  only by a submitted game command and only decides {@link
     *  CHARACTER_MODE_DETECT_MS} later — a password mask sends WONT ECHO right
     *  after the masked line and cancels it first.
     *
     *  Re-armed on every game command so the window always measures from the
     *  most recent submission. */
    private armCharacterModeDetection(): void {
        if (this.charModeDetected) return;
        if (!this.negotiator.sgaRequested || !this.echoHandler.serverEchoing) return;
        if (this.charModeTimer !== null) clearTimeout(this.charModeTimer);
        this.charModeTimer = setTimeout(() => {
            this.charModeTimer = null;
            // An ECHO release the game already sent may still be queued.
            this.drainInbound();
            this.checkCharacterModePattern();
        }, CHARACTER_MODE_DETECT_MS);
    }

    private cancelCharacterModeDetection(): void {
        if (this.charModeTimer === null) return;
        clearTimeout(this.charModeTimer);
        this.charModeTimer = null;
    }

    /** The armed window elapsed with ECHO+SGA still active — a full input line
     *  was submitted without the server releasing echo, which a password prompt
     *  never does. Raise `sysCharacterModeDetected` once per connection so the
     *  UI / scripts can warn the user.
     *
     *  Accepted limitation (same as Mudlet's): this can't tell genuine
     *  character-at-a-time from the rarer cases of a buggy password prompt that
     *  never sends WONT ECHO, or a line-mode server using persistent
     *  server-side echo. We stay in line mode regardless and the message is
     *  only advisory. */
    private checkCharacterModePattern(): void {
        if (this.charModeDetected) return;
        if (!this.negotiator.sgaRequested || !this.echoHandler.serverEchoing) return;
        this.charModeDetected = true;
        this.eventBus.emit('charmode.detected');
    }

    setMccpEnabled(enabled: boolean): void {
        this.mccpHandler.enabled = enabled;
    }

    isMccpEnabled(): boolean {
        return this.mccpHandler.enabled;
    }

    /** Mudlet `setConfig("fixUnnecessaryLinebreaks", …)`. Takes effect on the
     *  next block that ends in a prompt marker; never retroactive. */
    setFixUnnecessaryLinebreaks(enabled: boolean): void {
        this.assembler.setFixUnnecessaryLinebreaks(enabled);
    }

    /**
     * Mudlet `setConfig("specialForceGAOff", …)`. Only an UNCONNECTED client
     * takes the change: a live session has to keep parsing telnet the way it
     * connected, or a GA mid-stream would suddenly mean something else. Mudlet
     * draws the same line — `cacheHostSettings()` is re-run from setConfig only
     * while the socket is unconnected, and otherwise at the next connect.
     */
    setForceGaOff(enabled: boolean): void {
        if (!this.isSocketUnconnected()) return;
        this.forceGaOff = enabled;
        this.telnetParserOpts.promptMarkerAsNewline = enabled;
    }

    /** Mudlet `setConfig("undoServerWrap", …)`. Live: the next server line is
     *  judged under the new setting. */
    setUndoServerWrap(enabled: boolean): void {
        this.assembler.setUndoServerWrap(enabled);
    }

    /** Mudlet `setConfig("undoServerWrapWidth", …)`. */
    setUndoServerWrapWidth(width: number): void {
        this.assembler.setUndoServerWrapWidth(width);
    }

    /** The game's unfinished line, taken out of the line assembler — see
     *  {@link LineAssembler.takePendingLine}. */
    takePendingLine(): string {
        return this.assembler.takePendingLine();
    }

    /** Commit a line held for a wrap continuation whose flush delay has passed.
     *  See {@link LineAssembler.pumpServerWrapDue}. */
    pumpServerWrapDue(now?: number): boolean {
        return this.assembler.pumpServerWrapDue(now);
    }

    /** Mudlet `setConfig("inputLineStrictUnixEndings", …)`. Live: `cTelnet::
     *  sendData` reads the host flag per send, so the next command submitted
     *  uses the new terminator. */
    setInputLineStrictUnixEndings(enabled: boolean): void {
        this.strictUnixEndings = enabled;
    }

    /** Mudlet `addSupportedTelnetOption(option)`. See TelnetNegotiator. */
    addSupportedTelnetOption(option: number): boolean {
        return this.negotiator.addSupportedTelnetOption(option);
    }

    setPromptTimeoutMs(ms: number): void {
        this.assembler.setPromptTimeoutMs(ms);
    }

    getPromptTimeoutMs(): number {
        return this.assembler.getPromptTimeoutMs();
    }

    /** True once the server has sent IAC GA / IAC EOR at least once — Mudlet's
     *  `cTelnet::mGA_Driver`. Prompt-line triggers only ever fire on a game
     *  that sends one, so the editor greys the `prompt` pattern type without it
     *  (dlgTriggerEditor.cpp:7226-7234). */
    get promptMarkerSeen(): boolean {
        return this.assembler.gaDriver;
    }

    connect(): void {
        // A game session the proxy still holds is resumed, never dialled afresh.
        if (this.resumeTransport()) return;
        // What the last socket already delivered goes through first, as it
        // would have before anything else could run on desktop. A trigger
        // there that dialled already did what this call was asked to.
        const before = this.socket;
        this.drainInbound();
        if (this.socket !== before) return;
        this.dropQueuedReads();
        // A disconnect() still waiting on its output is reported first, as
        // cTelnet::connectIt's abort() of a closing socket does.
        if (this.pendingDisconnect !== null) this.finishDisconnect();
        if (this.socket) {
            this.socket.onmessage = null;
            this.socket.onclose = null;
            this.socket.onerror = null;
            this.socket.onopen = null;
            this.socket.ondetach = null;
            this.socket.onresume = null;
            this.socket.onwarning = null;
        }
        this.mccpHandler.reset();
        this.echoHandler.reset();
        this.codec.reset();
        this.pendingEncoding = null;
        this.assembler.reset();
        this.negotiator.reset();
        this.subnegRepair.reset();
        this.charModeDetected = false;
        this.cancelCharacterModeDetection();
        this.latencyStartedAt = null;
        // Redialling re-runs the handshake, so the previous verdict is stale.
        this.tlsResolved = false;
        this.tlsEstablishedThisSocket = false;
        this.charLoginVersion = 1;
        this.gameEstablished = false;
        this.telnetSeen = false;
        this.stopIdleProbe();
        if (this.tlsDeadline !== null) {
            clearTimeout(this.tlsDeadline);
            this.tlsDeadline = null;
        }

        try {
            this.socket = new ResumableSocket(this.url, this.subprotocols);
            const socket = this.socket;
            // Do not reset parsing or emit the game disconnect/connect lifecycle.
            socket.ondetach = () => {
                this.stopIdleProbe();
                this.cancelCharacterModeDetection();
                this.suspendTlsDeadline();
                this.eventBus.emit('client.detached');
            };
            socket.onresume = () => {
                this.armIdleProbe(IDLE_PROBE_MS);
                this.armTlsDeadline();
                this.eventBus.emit('client.resumed');
            };
            socket.onunreachable = () => {
                this.eventBus.emit('client.warning', socket.endPending
                    ? '[ WARN  ]  - The proxy could not be reached to end the game session, so the character may still be logged in. It is retried when this page is next visible.\n'
                    : '[ WARN  ]  - The proxy could not be reached to resume the game session, which it still holds. Use Connect to try again, or Disconnect to end it.\n');
            };
            socket.onwarning = reason => this.eventBus.emit('client.warning', reason);

            this.socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
                const receivedAt = performance.now();
                try {
                    // Text frames are the proxy's out-of-band control channel;
                    // game bytes only ever arrive as binary. Proxies predating
                    // TLS support never send these, so this stays compatible.
                    if (typeof event.data === 'string') {
                        this.handleControlFrame(event.data);
                        return;
                    }
                    if (event.data.byteLength === 0) return;
                    // Any game byte proves the tunnel works end to end, so it
                    // also clears a pending TLS deadline — a proxy that reports
                    // no control frames still can't fake decrypted traffic.
                    if (this.tlsRequested && !this.tlsResolved) this.resolveTls();
                    // …and for the same reason it proves the game leg is up,
                    // which is the fallback for a proxy too old to say so.
                    this.markEstablished();
                    this.lastInboundAt = receivedAt;
                    const decodedData = bytesToLatin1(new Uint8Array(event.data));
                    if (!this.telnetSeen && decodedData.includes('\xff')) this.telnetSeen = true;
                    if (debugTelnetEnabled()) logTelnetNegotiation('raw', decodedData);
                    this.inbound.push({ kind: 'read', data: decodedData, receivedAt });
                    this.pumpInbound();
                } catch (error) {
                    console.error('Error processing incoming message:', error);
                }
            };

            this.socket.onerror = (error: Event) => {
                this.eventBus.emit('error', error);
            };

            this.socket.onclose = (event: CloseEvent) => {
                // Everything the game sent before it closed is handled first —
                // and if a trigger there disconnected or redialled, this
                // socket's close has been dealt with already.
                this.drainInbound();
                if (this.socket !== socket) return;
                // Closing without a single confirmed byte, while TLS was asked
                // for, is the other face of the same ambiguity the deadline
                // covers — report it now rather than waiting it out.
                if (this.tlsRequested && !this.tlsResolved) {
                    this.resolveTls();
                    this.eventBus.emit('tls.timeout', parseHostPort(this.url));
                }
                this.resolveTls();
                this.assembler.flush(Date.now(), true);
                // Before the close and the disconnect it precedes, so a listener
                // can raise dontReconnect in time for the auto-reconnect to see it.
                if (socket.failed) this.eventBus.emit('client.sessionFailed');
                this.eventBus.emit('close', event);
                if (isAbnormalClose(event)) {
                    this.eventBus.emit('client.error', formatCloseError(event, this.opened, this.viaProxy));
                }
                this.emitDisconnect();
                this.opened = false;
                this.mccpHandler.reset();
                this.echoHandler.reset();
                this.pendingTelnet = "";
                this.promptEndedBy = 0;
                this.negotiator.clearMspNegotiated();
                this.cancelCharacterModeDetection();
                this.stopIdleProbe();
            };

            this.socket.onopen = (event: Event) => {
                this.opened = true;
                // Surface which subprotocol the server actually selected (empty
                // string when none was negotiated). Lets the UI/logs confirm a
                // `telnet.mudstandards.org` handshake succeeded vs. fell back.
                if (this.subprotocols.length > 0) {
                    const selected = this.socket?.protocol ?? '';
                    this.eventBus.emit('client.subprotocol', selected);
                    if (debugTelnetEnabled()) {
                        // eslint-disable-next-line no-console
                        console.debug('[mudlet.telnet subprotocol] requested',
                            this.subprotocols.join(', '), '→ selected',
                            selected ? `'${selected}'` : '(none)');
                    }
                }
                if (this.tlsRequested) this.armTlsDeadline();
                this.eventBus.emit('open', event);
                // A direct websocket has only one leg, so opening it *is*
                // reaching the game. Through a proxy it is not: the proxy
                // accepts us first and dials the game afterwards, and the frame
                // or first byte that proves it got there arrives later. Until
                // then nothing is connected — `client.connect` (and with it
                // sysConnectionEvent and the "connected" status) waits for it,
                // so a dial to a closed port or an unknown host is reported as
                // the failed attempt it is (issue #237).
                if (!this.viaProxy) this.markEstablished();
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.eventBus.emit('error', error);
            this.eventBus.emit('client.error', `Failed to open WebSocket: ${message}`);
            // No socket was ever constructed, so no `close` will arrive to end
            // the attempt. Say so anyway: a dial that reports nothing back leaves
            // the session sitting in `connecting` for good, and the session's
            // disconnect notice — which is what carries the error above into the
            // console — would never be posted. cTelnet is equivalent here: a
            // failed connectToHost still reaches slot_socketDisconnected.
            this.emitDisconnect();
        }
    }

    /** Announce that the link to the game itself is up, once per socket —
     *  Mudlet's `slot_socketConnected`, which is both where it says so
     *  (`client.connect` → "Open connection made.", sysConnectionEvent) and
     *  where `mConnectionTimer` starts (`client.established`). */
    private markEstablished(): void {
        if (this.gameEstablished) return;
        this.gameEstablished = true;
        this.lastInboundAt = performance.now();
        this.armIdleProbe(IDLE_PROBE_MS);
        this.eventBus.emit('client.connect');
        this.eventBus.emit('client.established');
    }

    /** Whether the current socket ever reached the game — false for an attempt
     *  that failed before connecting (Mudlet's `slot_socketError` case). */
    get established(): boolean {
        return this.gameEstablished;
    }

    /** Stop policing the TLS deadline — the handshake is accounted for. */
    private resolveTls(): void {
        this.tlsResolved = true;
        this.suspendTlsDeadline();
    }

    /** Stop the running deadline without settling the handshake: a detached
     *  transport was never a TLS verdict, and policing restarts on the resume. */
    private suspendTlsDeadline(): void {
        if (this.tlsDeadline === null) return;
        clearTimeout(this.tlsDeadline);
        this.tlsDeadline = null;
    }

    /** Reuse the TLS-silence warning while attached: some proxies never report failure. */
    private armTlsDeadline(): void {
        if (!this.tlsRequested || this.tlsResolved || this.tlsDeadline !== null) return;
        this.tlsDeadline = setTimeout(() => {
            this.tlsDeadline = null;
            if (this.tlsResolved) return;
            this.eventBus.emit('tls.timeout', parseHostPort(this.url));
        }, TLS_HANDSHAKE_TIMEOUT_MS);
    }

    /** Decode one proxy control frame. Anything unrecognised is ignored so a
     *  newer proxy can add message types without breaking older clients. */
    private handleControlFrame(raw: string): void {
        let msg: Record<string, unknown>;
        try {
            msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
            return; // not our control channel; drop it rather than corrupt the stream
        }
        if (!msg || typeof msg.type !== 'string') return;

        // Both proxies announce the upstream TCP connect (issue #130). A proxy
        // predating it says nothing, and the first game byte stands in.
        if (msg.type === 'game.connected') {
            this.markEstablished();
            return;
        }

        if (msg.type === 'tls.established') {
            this.resolveTls();
            // A resumed session says this again, in case the first was lost with
            // the transport: the same link is secure once, not once per resume.
            if (this.tlsEstablishedThisSocket) return;
            this.tlsEstablishedThisSocket = true;
            // A completed handshake is a connected socket by definition, so an
            // older proxy that sends only this one still dates the session.
            this.markEstablished();
            this.eventBus.emit('tls.established', {
                protocol: typeof msg.protocol === 'string' ? msg.protocol : '',
                cipher: typeof msg.cipher === 'string' ? msg.cipher : '',
                cert: (msg.cert ?? null) as TlsEstablished['cert'],
                certInspection: msg.certInspection !== false,
                acceptedDespite: Array.isArray(msg.acceptedDespite) ? msg.acceptedDespite as string[] : [],
                unsupportedOptions: Array.isArray(msg.unsupportedOptions) ? msg.unsupportedOptions as string[] : [],
            });
            return;
        }

        if (msg.type === 'tls.error') {
            // A reported failure is an answer, so the deadline has served its
            // purpose — let the specific error surface instead of a timeout.
            this.resolveTls();
            this.eventBus.emit('tls.error', {
                code: typeof msg.code === 'string' ? msg.code : 'TLS_ERROR',
                message: typeof msg.message === 'string' ? msg.message : '',
                codes: Array.isArray(msg.codes) ? msg.codes as string[] : [],
                cert: (msg.cert ?? null) as TlsError['cert'],
                certInspection: msg.certInspection !== false,
            });
        }
    }

    disconnect(): void {
        // Reads still queued are handled before the disconnect, as they would
        // already have been on desktop. A trigger calling disconnect() runs
        // inside a slice, and the rest of its read is handled afterwards — as
        // the rest of a read always has been. If a trigger in the drain
        // disconnected or redialled, that stands.
        const before = this.socket;
        this.drainInbound();
        if (this.socket !== before) return;
        this.dropQueuedReads();
        // A second disconnect() — or the teardown before a redial — while the
        // first is still waiting on its output reports that one now, as Qt's
        // abort() does to a socket in ClosingState.
        if (this.pendingDisconnect !== null) {
            this.finishDisconnect();
            return;
        }
        if (!this.socket) return;
        const socket = this.socket;
        // Idempotent on an already-torn-down socket. Without this, a second
        // disconnect() call — e.g. the Lua `disconnect` global re-entering via
        // a sysDisconnectionEvent handler, or teardownClient running after the
        // user clicked Disconnect — would re-emit `client.disconnect` and
        // re-enter the same chain. wasmoon's registry corrupts and the next
        // emitEvent crashes with an out-of-bounds wasm trap.
        const state = socket.readyState;
        if (state === WebSocket.CLOSED || state === WebSocket.CLOSING) return;
        // Null handlers first so a delayed onclose (server doesn't ACK the
        // close frame — happens with Cloudflare tunnels and unresponsive
        // servers) doesn't re-fire the cleanup after we've already
        // synthesized it below.
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        socket.onopen = null;
        socket.ondetach = null;
        socket.onresume = null;
        socket.onwarning = null;
        // Measured before close(), which some implementations settle at once.
        const outputPending = socket.bufferedAmount > 0;
        socket.close();
        this.assembler.flush(Date.now(), true);
        // Let go of the socket rather than watching it finish closing. Every
        // handler is off it and the disconnect has already been synthesized, so
        // nothing here is waiting on the close to complete — but a WebSocket
        // sits in CLOSING for as long as the other end takes to answer (forever,
        // for a connect that never landed), and `isSocketUnconnected()` reads
        // that as still-connected. Qt hands cTelnet the UnconnectedState at
        // once, which is what makes a disconnect()ed profile injectable again.
        this.socket = null;
        // `QAbstractSocket::disconnectFromHost` closes at once only when there
        // is nothing left to write. With a command still on its way out — the
        // usual `send("quit") disconnect()` — the socket lingers in
        // ClosingState until the bytes are gone, and `disconnected()` (and
        // with it sysDisconnectionEvent) arrives from the event loop, after
        // the calling script has returned. A handler that reads a flag the
        // caller sets on the next line (`quitting = true`) depends on that.
        // `bufferedAmount` is exactly the browser's count of bytes queued but
        // not yet handed to the network, so it answers the same question.
        if (outputPending) {
            this.pendingDisconnect = setTimeout(() => {
                this.drainInbound();
                // A redial from a trigger in the drain has reported it already.
                if (this.pendingDisconnect !== null) this.finishDisconnect();
            }, 0);
            return;
        }
        this.finishDisconnect();
    }

    /** The relay holds the game, but the browser transport is lost. */
    transportDetached(): boolean {
        return this.socket?.away ?? false;
    }

    /** True also for an in-flight resume, so callers never dial a second game. */
    resumeTransport(): boolean {
        return this.socket?.resume() ?? false;
    }

    /** A disconnect() whose events are still waiting on unwritten output. */
    private pendingDisconnect: ReturnType<typeof setTimeout> | null = null;

    /** The tail of disconnect(), once the socket is really gone. */
    private finishDisconnect(): void {
        if (this.pendingDisconnect !== null) {
            clearTimeout(this.pendingDisconnect);
            this.pendingDisconnect = null;
        }
        this.emitDisconnect();
        this.opened = false;
        this.mccpHandler.reset();
        this.echoHandler.reset();
        this.pendingTelnet = '';
        this.promptEndedBy = 0;
        this.negotiator.clearMspNegotiated();
        this.cancelCharacterModeDetection();
        this.stopIdleProbe();
        this.latencyStartedAt = null;
    }

    private armIdleProbe(delay: number): void {
        this.stopIdleProbe();
        this.idleProbe = setTimeout(() => {
            this.idleProbe = null;
            this.probeIdleConnection();
        }, delay);
    }

    private stopIdleProbe(): void {
        if (this.idleProbe !== null) {
            clearTimeout(this.idleProbe);
            this.idleProbe = null;
        }
    }

    /** Make a long-silent connection prove it is still there (issue #454). A
     *  game host that dies without closing leaves the WebSocket looking healthy
     *  — through a proxy the browser's leg really is — so nothing ever closes,
     *  nothing reconnects, and the player's next command goes into the dead
     *  socket. An `IAC NOP` costs the game nothing (telnet servers discard it),
     *  but it puts bytes on every leg: a peer that has come back answers them
     *  with a reset, one that is gone fails their retransmission, and either
     *  way the socket errors and closes, which is the ordinary disconnect and
     *  auto-reconnect path. It also keeps a NAT from forgetting a quiet flow.
     *
     *  This is the client's own check, for a direct `ws(s)://` endpoint or a
     *  proxy without TCP keepalive. The bundled proxy keeps that watch on the
     *  game socket itself (`proxy/gameSocket.ts`) and finds a dead peer in about
     *  70 s — before this probe's first NOP, which would otherwise hold off its
     *  keepalive by leaving data unacknowledged. */
    private probeIdleConnection(): void {
        const socket = this.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN || !this.gameEstablished) return;
        const idle = performance.now() - this.lastInboundAt;
        if (idle < IDLE_PROBE_MS) {
            this.armIdleProbe(IDLE_PROBE_MS - idle);
            return;
        }
        if (this.telnetSeen) {
            try {
                this.sendBytes(GMCP_IAC + TELNET_NOP);
            } catch (error) {
                console.error('Error sending idle probe:', error);
            }
        }
        this.armIdleProbe(IDLE_PROBE_MS);
    }

    /** Raise the disconnect, then hand over the text the final flush left in
     *  the message buffer. cTelnet raises sysDisconnectionEvent first and only
     *  then is the unterminated last line printed and its triggers run — a
     *  `"Server full, bye"` sent without a newline before the close still
     *  reaches the screen, the buffer and the trigger engine, just after the
     *  event. Before the notices `client.disconnected` posts, which follow it
     *  on desktop too. */
    private emitDisconnect(): void {
        this.eventBus.emit('client.disconnect');
        this.flushMessageBuffer();
        this.eventBus.emit('client.disconnected');
    }

    /** Whether MSP is live on this connection (negotiated, not merely allowed
     *  by the profile config) — gates Mudlet's receiveMSP. */
    isGmcpEnabled(): boolean {
        return this.negotiator.isGmcpEnabled();
    }

    isMspNegotiated(): boolean {
        return this.negotiator.isMspNegotiated();
    }

    /** Qt's QAbstractSocket::UnconnectedState — no socket at all, or one that
     *  has finished closing. CONNECTING/OPEN/CLOSING are all "not unconnected",
     *  which is the state feedTelnet refuses to inject into. */
    isSocketUnconnected(): boolean {
        return !this.socket || this.socket.readyState === WebSocket.CLOSED;
    }

    isSocketOpen(): boolean {
        return !!this.socket && this.socket.readyState === WebSocket.OPEN;
    }

    isPasswordMode(): boolean {
        return this.isSocketOpen() && this.echoHandler.passwordMode;
    }

    shouldEchoCommand(): boolean {
        if (!this.isSocketOpen()) return true;
        return !this.echoHandler.serverEchoing && this.commandEcho;
    }

    /** `isGameCommand` mirrors `cTelnet::sendData`'s third argument: only a real
     *  game command (typed or from a script's `send()`) may arm
     *  character-at-a-time detection. Credentials and internal protocol replies
     *  route through here too and must not. */
    send(message: string, isGameCommand = true): void {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
            return;
        }
        if (!this.echoHandler.serverEchoing) {
            this.eventBus.emit('socket.outgoing', message);
        }
        try {
            // `cTelnet::sendData`: the CR is appended only when mUSE_UNIX_EOL is
            // off, so strict-Unix mode submits the bare LF telnet would normally
            // pair it with. A 0xFF data byte (`я` in CP1251, `ÿ` in Latin-1) is
            // doubled to IAC IAC as `escapeIac` does there; sent bare, the server
            // reads it as a telnet command and eats the byte after it too.
            const encoded = this.codec.encodeOutgoing(message + (this.strictUnixEndings ? "\n" : "\r\n"));
            this.sendBytes(encoded.replace(/\xFF/g, '\xFF\xFF'));
            if (isGameCommand) {
                this.armCharacterModeDetection();
                this.beginLatencyMeasurement();
            }
        } catch (error) {
            console.error('Error sending message:', error);
            this.eventBus.emit('error', error);
        }
    }

    /** Start timing a command's round trip — only once the server has shown it
     *  marks prompts (GA/EOR latched), since without a marker there is no
     *  "reply arrived" to stop at. See {@link latencyStartedAt}. */
    private beginLatencyMeasurement(): void {
        if (this.latencyStartedAt !== null || this.forceGaOff || !this.assembler.gaDriver) return;
        this.latencyStartedAt = performance.now();
    }

    /** Stop the clock at the first socket read after a timed command and
     *  publish the reading (ms) as `network.latency`. */
    private finishLatencyMeasurement(receivedAt: number): void {
        if (this.latencyStartedAt === null) return;
        const duration = Math.max(0, receivedAt - this.latencyStartedAt);
        this.latencyStartedAt = null;
        this.eventBus.emit('network.latency', duration);
    }

    private sendRaw(data: string): void {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
            return;
        }
        try {
            this.sendBytes(data);
        } catch (error) {
            console.error('Error sending raw data:', error);
        }
    }

    /** Encodes a Latin-1 byte-string to raw bytes and sends it as a binary
     *  WebSocket frame. The proxy worker expects binary, not base64. Every
     *  outbound byte funnels through here, so it's also where `mudlet.debugTelnet`
     *  mirrors what we send. */
    private sendBytes(payload: string): void {
        if (debugTelnetEnabled()) logOutboundBytes(payload);
        const bytes = new Uint8Array(payload.length);
        for (let i = 0; i < payload.length; i++) {
            bytes[i] = payload.charCodeAt(i) & 0xff;
        }
        // Callers already gate on the socket being open; a null one here means
        // the connection went while the bytes were being built.
        this.socket?.send(bytes);
    }

    sendGmcp(path: string, payload: unknown = {}): void {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
            return;
        }
        try {
            this.sendBytes(encodeGmcp(path, payload));
        } catch (error) {
            console.error('Error sending GMCP message:', error);
            this.eventBus.emit('error', error);
        }
    }

    /** Announce ourselves to the server right after GMCP is negotiated, the way
     *  Mudlet does: `Core.Hello` identifies the client (name + version) and
     *  `Core.Supports.Set` lists the GMCP modules we understand. Many servers
     *  won't push any GMCP data (room, char, vitals, …) until they've received
     *  this hello, so without it GMCP effectively does nothing. Every server
     *  offer (IAC WILL GMCP) is answered with it, as Mudlet does: a server that
     *  turned GMCP off and on again — copyover, reboot — has dropped the module
     *  list and would otherwise never send another packet. A server's IAC DO
     *  GMCP is answered with WILL alone, as Mudlet does — the handshake waits
     *  for the server's own offer (mudlet-web#362). Reports our own identity
     *  (see src/version.ts), matching the TTYPE/MNES/MXP handshakes. */
    private sendGmcpHandshake(): void {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
        try {
            this.sendBytes(encodeGmcp('Core.Hello', {
                client: CLIENT_NAME,
                version: CLIENT_VERSION,
            }));
            // Mudlet's default Core.Supports.Set, minus "External.Discord 1"
            // (Mudlet only sends that when its Discord integration is active —
            // we have none) and minus the modules gated on Discord. Char.Login
            // 2 is the browser sign-in / reconnect-token flow (Char.Login.URL,
            // .AuthCode, .Token, .Reconnect — see CharLoginController).
            this.sendBytes(encodeGmcp('Core.Supports.Set', [
                'Char 1',
                'Char.Skills 1',
                'Char.Items 1',
                'Room 1',
                'IRE.Rift 1',
                'IRE.Composer 1',
                'Client.Media 2',
                `Char.Login ${CHAR_LOGIN_CLIENT_VERSION}`,
            ]));
        } catch (error) {
            console.error('Error sending GMCP handshake:', error);
            this.eventBus.emit('error', error);
        }
    }

    /**
     * Whether the link to the *game* is encrypted — Mudlet's
     * `cTelnet::currentlySecure()`, and the gate on every `Char.Login` bearer
     * secret. Not "is the WebSocket wss:": in proxy mode a `wss://` proxy URL
     * only secures the browser↔proxy hop, and the proxy↔game leg is plaintext
     * telnet unless the proxy reports a completed TLS handshake with the game.
     * A direct websocket connection is the game, so its scheme is the answer.
     */
    get gameTransportSecure(): boolean {
        if (this.viaProxy) return this.tlsRequested && this.tlsEstablishedThisSocket;
        return /^wss:/i.test(this.url);
    }

    /** The `Char.Login` version negotiated on this socket. */
    get negotiatedCharLoginVersion(): number {
        return this.charLoginVersion;
    }

    /** Route GMCP `Char.Login.*` messages. The server sends `Char.Login.Default`
     *  to request login and then *waits* for the client to answer — withholding
     *  its normal text "By what name…" prompt until it hears back (servers that
     *  do this gate on the `Char.Login` module we advertise in
     *  `Core.Supports.Set`). Each message is parsed here and surfaced as a
     *  `charLogin.*` event; `CharLoginController` decides what to answer. Path
     *  match is case-insensitive — GMCP module casing varies between servers.
     *
     *  `Char.Login.Token` carries a bearer token that signs the profile in
     *  without a password. It is never logged — a malformed frame reports
     *  nothing of its body. It does still reach the Lua `gmcp` table like any
     *  other message, as it does in Mudlet (cTelnet calls setGMCPTable for
     *  Char.Login too); profile scripts already run with full access to this
     *  profile. JS strings are immutable and garbage-collected, so Mudlet's
     *  SecureStringUtils scrubbing has no equivalent here. */
    private handleCharLogin(path: string, value: unknown): void {
        const p = path.toLowerCase();
        if (p === 'char.login.default') {
            // Re-read from scratch on every ask: the version and method list
            // belong to *this* advertisement, and a later frame that is
            // malformed or drops a method must not leave the previous one's
            // answers driving the decision (Mudlet's saveSupportsSet).
            const caps = parseCharLoginDefault(value, this.gameTransportSecure);
            this.charLoginVersion = caps.version;
            this.eventBus.emit('charLogin.request', caps);
        } else if (p === 'char.login.url') {
            this.eventBus.emit('charLogin.url', parseCharLoginUrl(value));
        } else if (p === 'char.login.token') {
            const token = parseCharLoginToken(value, this.gameTransportSecure);
            if (!token) {
                console.warn('GMCP Char.Login.Token: missing account or token (payload withheld, as it may contain a token)');
                return;
            }
            this.eventBus.emit('charLogin.token', token);
        } else if (p === 'char.login.result') {
            this.eventBus.emit('charLogin.result', parseCharLoginResult(value));
        }
    }

    /** The two fields every client→server `Char.Login` message may carry: the
     *  negotiated version we are acting on, and `token_storage` — whether a
     *  reconnect token minted on this connection would actually be kept. A
     *  version 1 server gets them too: an unknown member is inert to it. */
    private charLoginCommonFields(tokenStorage: boolean): { version: number; token_storage: boolean } {
        return { version: this.charLoginVersion, token_storage: tokenStorage };
    }

    /**
     * Send `Char.Login.Credentials`. With an account, `{account, password}`
     * (account may be `"account:character"` on games with both) plus the common
     * fields. Without one it is the hand-off: from version 2 the message with no
     * account — carrying `token_storage` is the point, since it reaches the game
     * before it writes its sign-in screen, the last moment it can decide whether
     * to offer to remember the player — and on version 1 the bare `{}` Mudlet
     * has always sent such servers. Mudlet Web never stores the password here;
     * it only relays it.
     */
    sendCharLoginCredentials(account?: string, password?: string, tokenStorage = false): void {
        if (account) {
            this.sendGmcp('Char.Login.Credentials', {
                account, password: password ?? '', ...this.charLoginCommonFields(tokenStorage),
            });
        } else if (this.charLoginVersion >= 2) {
            this.sendGmcp('Char.Login.Credentials', this.charLoginCommonFields(tokenStorage));
        } else {
            this.sendGmcp('Char.Login.Credentials', {});
        }
    }

    /**
     * Replay a saved password-less sign-in — `Char.Login.Reconnect`. Returns
     * false when it refused: a token the issuing server scoped to an encrypted
     * transport (`secureOnly`) never goes out in the clear. Re-checked here, at
     * send time, as well as in the decision, in case the transport changed.
     */
    sendCharLoginReconnect(account: string, token: string, secureOnly: boolean, tokenStorage = false): boolean {
        if (secureOnly && !this.gameTransportSecure) {
            console.warn('GMCP Char.Login.Reconnect: refusing to replay the saved sign-in token over an unencrypted connection.');
            return false;
        }
        this.sendGmcp('Char.Login.Reconnect', { account, token, ...this.charLoginCommonFields(tokenStorage) });
        return true;
    }

    /** Ask the game to restart a provider's browser sign-in — the *resume* form
     *  of `Char.Login.Credentials`, `{account, provider}` and no password. */
    sendCharLoginResume(account: string, provider: string, tokenStorage = false): void {
        this.sendGmcp('Char.Login.Credentials', { account, provider, ...this.charLoginCommonFields(tokenStorage) });
    }

    /**
     * Complete a client-driven OAuth sign-in — `Char.Login.AuthCode`. Returns
     * false when it refused: the standard forbids it on a cleartext connection,
     * since the code and PKCE verifier together let an eavesdropper redeem the
     * code at the provider.
     */
    sendCharLoginAuthCode(
        auth: { code: string; codeVerifier: string; redirectUri: string; nonce?: string },
        tokenStorage = false,
    ): boolean {
        if (!this.gameTransportSecure) {
            console.warn('GMCP Char.Login.AuthCode: refusing to send the authorization code over an unencrypted connection.');
            return false;
        }
        this.sendGmcp('Char.Login.AuthCode', {
            code: auth.code,
            code_verifier: auth.codeVerifier,
            redirect_uri: auth.redirectUri,
            ...(auth.nonce ? { nonce: auth.nonce } : {}),
            ...this.charLoginCommonFields(tokenStorage),
        });
        return true;
    }

    sendGmcpRaw(message: string): void {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
            return;
        }
        try {
            this.sendBytes(encodeGmcpRaw(message));
        } catch (error) {
            console.error('Error sending GMCP message:', error);
            this.eventBus.emit('error', error);
        }
    }

    /** Mudlet `sendMSDP(variable, ...values)`. Frames + sends an MSDP
     *  subnegotiation. Returns false when the socket isn't open. */
    sendMSDP(variable: string, values: string[]): boolean {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
            return false;
        }
        try {
            this.sendBytes(encodeMsdp(variable, values, text => this.codec.encodeOutOfBand(text)));
            return true;
        } catch (error) {
            console.error('Error sending MSDP message:', error);
            this.eventBus.emit('error', error);
            return false;
        }
    }

    /** Mudlet `sendATCP(message)`. Frames `IAC SB ATCP <message> IAC SE` (ATCP =
     *  telnet option 200, GMCP's predecessor) and sends it raw. Returns false
     *  when ATCP isn't negotiated or the socket isn't open. */
    sendATCP(message: string): boolean {
        // Mudlet refuses unless the option is live (`isATCPEnabled`), so a
        // send before negotiation or after the server's WONT goes nowhere.
        if (!this.negotiator.isAtcpEnabled()) return false;
        // Transcoded to UTF-8 rather than to the session encoding — the same
        // divergence from Mudlet's `encodeAndCookBytes` that `encodeGmcpRaw`
        // documents, and for the same reason: ATCP bodies are GMCP-shaped. Without
        // it a non-ASCII message went out as truncated Latin-1 bytes, and a U+00FF
        // became a bare IAC that mis-framed the subnegotiation. UTF-8 never emits
        // 0xFF, so the IAC-doubling half of Mudlet's cook step has nothing to do.
        return this.sendSubnegotiation(OPT_ATCP, toByteString(message), 'ATCP');
    }

    /** Mudlet `sendTelnetChannel102(msg)`. Frames `IAC SB 102 <msg> IAC SE`
     *  (the zMUD generic out-of-band channel) and sends it raw. False only
     *  when the server has not enabled the channel: Mudlet gates on that
     *  alone and reports success whatever the socket then does with the
     *  bytes, so a script is told about the option and not the connection. */
    sendTelnetChannel102(msg: string): boolean {
        if (!this.negotiator.isChannel102Enabled()) return false;
        // Not transcoded: the payload is two raw bytes the caller picked, which
        // Mudlet deliberately leaves unencoded, so UTF-8 would re-expand anything
        // above 0x7F. Only 0xFF needs handling, and it needs doubling. Mudlet runs
        // that replace over the whole framed string, doubling the framing IACs too;
        // applying it to the payload alone is what that was meant to be.
        this.sendSubnegotiation(OPT_TELNET_102, msg.replace(/\xFF/g, '\xFF\xFF'), 'telnet channel 102');
        return true;
    }

    /** An `IAC SB 102 <var> <value> IAC SE` body: the option byte, then the
     *  two payload bytes Aardwolf's channel carries. Mudlet reads them as
     *  numbers (`setChannel102Variables`) and ignores anything shorter. */
    private handleChannel102Subneg(subneg: string): void {
        if (subneg.length < 3) return;
        this.eventBus.emit('channel102', {
            variable: subneg.charCodeAt(1) & 0xff,
            value: subneg.charCodeAt(2) & 0xff,
        });
    }

    /** An `IAC SB ATCP <message> IAC SE` body — Mudlet's ATCP branch of
     *  `processTelnetCommand`. The message, decoded under the server encoding,
     *  becomes one `atcp` table entry and event (`setATCPVariables`); an empty
     *  one is ignored. `Auth.Request` is then answered with the hello. Like
     *  desktop, neither depends on ATCP having been negotiated. */
    private handleAtcpSubneg(subneg: string): void {
        const body = subneg.slice(1);
        if (body.length === 0) return;
        const message = parseAtcpMessage(this.codec.decodeOutOfBand(body));
        if (message) this.eventBus.emit('atcp', message);
        if (body.startsWith('Auth.Request')) this.negotiator.sendAtcpHello();
    }

    /** Frame an `IAC SB <opt> <payload> IAC SE` subnegotiation and send it.
     *  `payload` must already be a Latin-1 byte-string (each char → one byte)
     *  with any IAC handled — the framing is all this does, since ATCP and
     *  channel 102 need different byte treatments. Shared by sendATCP /
     *  sendTelnetChannel102. */
    private sendSubnegotiation(opt: string, payload: string, label: string): boolean {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
            return false;
        }
        try {
            this.sendBytes(GMCP_IAC + GMCP_SB + opt + payload + GMCP_IAC + GMCP_SE);
            return true;
        } catch (error) {
            console.error(`Error sending ${label} message:`, error);
            this.eventBus.emit('error', error);
            return false;
        }
    }

    /** Mudlet `getServerEncoding()`. The IANA name of the decoder currently
     *  applied to the inbound stream — 'utf-8' until CHARSET negotiation (or an
     *  explicit setServerEncoding) swaps it. */
    getServerEncoding(): string {
        return this.codec.encoding;
    }

    /** Mudlet `setServerEncoding(name)`. Switch the inbound decoder to `name`
     *  (any value from getServerEncodingsList()). Returns false — leaving the
     *  current encoding untouched — when the name isn't one we can decode.
     *
     *  Asked for while a read's text is being decoded — by one of its
     *  triggers — the switch waits for the next text to be decoded: TBuffer
     *  reads cTelnet's encoding once, at the start of each translateToPlainText,
     *  so the rest of the read keeps the encoding it arrived in. That next text
     *  is the next read, or a feed the trigger makes of its own
     *  ({@link adoptPendingEncoding}), which then applies to the rest of the
     *  read as well. */
    setServerEncoding(name: string): boolean {
        if (this.decodingRead) {
            if (!normalizeCharsetName(String(name ?? ''))) return false;
            this.pendingEncoding = String(name);
            return true;
        }
        this.pendingEncoding = null;
        return this.charsetHandler.setServerEncoding(name);
    }

    /** Apply a setServerEncoding() a trigger made part way through a read —
     *  where TBuffer::translateToPlainText would next read the encoding. */
    adoptPendingEncoding(): void {
        const name = this.pendingEncoding;
        if (name === null) return;
        this.pendingEncoding = null;
        this.charsetHandler.setServerEncoding(name);
    }

    /** True while a read's text is decoded and handed to its triggers. */
    private decodingRead = false;
    /** An encoding a trigger switched to while {@link decodingRead}. */
    private pendingEncoding: string | null = null;

    /** Route an `IAC SB MSP ... IAC SE` body to the MSP parser and dispatch
     *  any parsed commands as `msp` events. Always runs when an MSP subneg
     *  arrives — once the server has bothered to wrap a tag, we trust it. */
    private handleMspSubneg(subneg: string): void {
        const commands = this.mspParser.feedSubneg(subneg);
        if (debugMspEnabled()) {
            if (commands.length === 0) {
                console.debug('[mudlet.msp] subneg arrived but parsed 0 commands; body=', JSON.stringify(subneg.substring(1)));
            } else {
                console.debug(`[mudlet.msp] subneg parsed ${commands.length} command(s):`, commands);
            }
        }
        for (const cmd of commands) this.eventBus.emit('msp', cmd);
    }

    /** Report the main output window's character grid (columns × rows) for NAWS.
     *  The session calls this on every output-area resize. See TelnetNegotiator. */
    setWindowSize(cols: number, rows: number): void {
        this.negotiator.setWindowSize(cols, rows);
    }

    /** Report the main console's wrap column (Mudlet's `Host::mWrapAt`, 0 for
     *  off), which caps the NAWS width and is the NEW-ENVIRON WORD_WRAP. */
    setWrapAt(wrapAt: number): void {
        this.negotiator.setWrapAt(wrapAt);
    }

    /** Report whether the main console draws its timestamp gutter, which comes
     *  off the NAWS width as on desktop. */
    setTimestampsShown(shown: boolean): void {
        this.negotiator.setTimestampsShown(shown);
    }

    /** Mudlet `sendSocket(data)`. Sends literal bytes over the socket with no
     *  telnet/encoding processing (each char becomes one byte). Returns false
     *  when the socket isn't open. */
    sendSocket(data: string): boolean {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
            return false;
        }
        try {
            this.sendBytes(data);
            return true;
        } catch (error) {
            console.error('Error in sendSocket:', error);
            this.eventBus.emit('error', error);
            return false;
        }
    }

    /** Apply changed profile protocol toggles to the live connection. Only
     *  the ones the negotiator reads: the rest of MudClientOptions is either
     *  fixed at dial time (the URL, the subprotocols) or owned by a handler
     *  with a setter of its own (MCCP). */
    setProtocolFlags(flags: Partial<TelnetNegotiatorFlags>): void {
        Object.assign(this.negotiatorFlags, flags);
    }

    /** Mudlet `feedTelnet(data)`. Injects raw bytes into the inbound pipeline
     *  as if they had arrived from the server — they pass through telnet
     *  stripping, ANSI parsing, the trigger pipeline, and rendering. `data` is
     *  treated as a Latin-1 byte-string (matching incoming-frame handling). */
    feedTelnet(data: string): void {
        // Injected bytes are "as if received from the MUD", so they have to
        // reach the protocol handlers the socket path runs and not just the text
        // pipeline. ECHO is scanned separately from the option parser — it walks
        // the stream itself, because a GMCP payload can carry the same three
        // bytes — and that scan hung off the socket's onmessage alone, so an
        // injected password prompt engaged nothing at all.
        // The option negotiator hung off the same place, which left every
        // injected WILL/WONT/DO/DONT inert: no protocol ever came on, so a
        // CHARSET request changed no encoding, MXP stayed off and channel 102
        // stayed shut. Mudlet feeds injected bytes through the whole of
        // processSocketData (cTelnet::loopbackTest), so negotiation is answered
        // exactly as the socket's would be — the replies go nowhere while
        // unconnected, which sendRaw()'s readyState guard already ensures.
        // That includes MCCP: desktop's loopbackTest() runs injected bytes
        // through the same decompression as a socket read, so a script can
        // switch a profile to a compressed stream and back.
        // Queued socket reads arrived first, so they go first — unless this
        // is a trigger in the middle of one, where the injected bytes are
        // handled on the spot, as they always were.
        this.drainInbound();
        this.ingest(data);
    }

    /** A chunk of a replay. A replay holds what the game sent after
     *  decompression, and desktop plays it back through a parser of its own
     *  (cTelnet::slot_processReplayChunk) that knows nothing of MCCP, so
     *  unlike {@link feedTelnet} this skips it. */
    feedReplay(data: string): void {
        this.drainInbound();
        this.processIncomingData(this.subnegRepair.process(data));
    }

    /** One read from the game, or bytes injected as if they were one: split
     *  where compression starts or ends, and each piece run through the
     *  pipeline on its own. Desktop processes the plain text before an MCCP
     *  start (gotRest) before it inflates anything, and the inflated text
     *  before what follows the end of the stream, so a trigger on the last
     *  line of one part never sees GMCP from the next (mudlet-web#384). The
     *  MCCP warnings desktop posts while inflating land between the pieces,
     *  where it posts them. Synchronous: the whole read is through when this
     *  returns. Socket reads go through {@link pumpInbound} instead. */
    private ingest(decodedData: string, receivedAt?: number): void {
        this.runInbound([{ kind: 'read', data: decodedData, receivedAt }], false);
    }

    // ── Inbound queue ─────────────────────────────────────────────────────────
    // A flood can arrive as one large read — thousands of lines once MCCP has
    // inflated it — and every line runs every trigger, so handling a read in
    // one go held the page (input, timers, painting) for seconds (#435).
    // Socket reads are queued here instead and run in slices: a few dozen
    // lines at a time, giving the event loop a turn once a slice has taken
    // INBOUND_READ_BUDGET_MS (INBOUND_SLICE_BUDGET_MS with input waiting).
    // Nothing changes order — the queue is the one way in, so lines,
    // prompts, GMCP and what triggers send stay exactly in stream order —
    // and a pause only ever falls between whole lines, with no partial line,
    // held wrap line or half a telnet sequence pending: a point a read could
    // have ended at anyway, so what runs in a pause is only what could run
    // between two reads. Anything that has to see the stream up to date
    // (close, disconnect, connect, feedTelnet, a replay) drains the queue
    // first. A read of no more than INBOUND_SLICE_LINES lines — any ordinary
    // one — is still handled whole before onmessage returns.
    private readonly inbound: InboundItem[] = [];
    /** A slice is running: a drain from inside one (a trigger calling
     *  disconnect(), say) leaves the rest of the read to the slices. */
    private inboundRunning = false;
    private inboundScheduled = false;

    /** Run a slice of the queued socket reads, and book the next if any are
     *  left. */
    private pumpInbound(): void {
        if (this.inboundRunning) return;
        this.inboundRunning = true;
        let done = true;
        try {
            done = this.runInbound(this.inbound, true);
        } finally {
            this.inboundRunning = false;
        }
        if (!done && !this.inboundScheduled) {
            this.inboundScheduled = true;
            yieldToEventLoop(() => {
                this.inboundScheduled = false;
                try {
                    this.pumpInbound();
                } catch (error) {
                    console.error('Error processing incoming message:', error);
                }
            });
        }
    }

    /** Run every queued socket read now, unless a slice is already running. */
    private drainInbound(): void {
        if (this.inboundRunning || this.inbound.length === 0) return;
        this.inboundRunning = true;
        try {
            this.runInbound(this.inbound, false);
        } finally {
            this.inboundRunning = false;
        }
    }

    /** Forget the queued reads not yet begun, when a trigger in a slice lets
     *  go of the socket: their onmessage would have found its handler gone.
     *  The rest of the read the trigger is in carries on, as it always has. */
    private dropQueuedReads(): void {
        for (let i = this.inbound.length - 1; i >= 0; i--) {
            if (this.inbound[i].kind === 'read') this.inbound.splice(i, 1);
        }
    }

    /** Take reads off the head of `queue` and through the pipeline. In a
     *  `slice`, text goes in INBOUND_SLICE_LINES lines at a time, and this
     *  returns false — the rest still queued — once the slice's time is up
     *  and the stream is at a clean break. */
    private runInbound(queue: InboundItem[], slice: boolean): boolean {
        const started = slice ? performance.now() : 0;
        while (queue.length > 0) {
            const item = queue[0];
            if (item.kind === 'read') {
                queue.shift();
                const pieces = this.mccpHandler.processPieces(item.data);
                // A read that yields no text still goes through, as one empty piece.
                if (!pieces.some(piece => typeof piece === 'string')) pieces.push('');
                const split = pieces.length !== 1 || pieces[0] !== item.data;
                queue.unshift(...pieces.map((piece): InboundItem => typeof piece === 'string'
                    ? { kind: 'piece', data: piece, receivedAt: item.receivedAt, original: item.data, split }
                    : 'notice' in piece ? { kind: 'notice', notice: piece.notice } : { kind: 'streamStart' }));
                continue;
            }
            if (item.kind === 'streamStart') {
                // cTelnet::processSocketData: "compressed data starts in clean
                // state". A subnegotiation left open before the start sequence —
                // a refused MCCP v1 start, which has no IAC before its SE — would
                // otherwise swallow everything the stream inflates to.
                queue.shift();
                this.pendingTelnet = '';
                this.subnegRepair.reset();
                continue;
            }
            if (item.kind === 'notice') {
                queue.shift();
                this.eventBus.emit('client.warning', item.notice);
                continue;
            }
            if (item.kind === 'piece') {
                const data = this.subnegRepair.process(item.data);
                if (debugTelnetEnabled() && (item.split || data !== item.original)) {
                    logTelnetNegotiation('post-mccp', data);
                }
                if (item.receivedAt !== undefined) this.eventBus.emit('socket.incoming', data);
                queue[0] = { kind: 'text', data, receivedAt: item.receivedAt };
                continue;
            }
            let chunk = item.data;
            const cut = slice ? afterLines(chunk, INBOUND_SLICE_LINES) : chunk.length;
            if (cut < chunk.length) {
                // Only the first slice of a piece stops the latency clock: a
                // later one may come after a command the first one's triggers
                // sent.
                queue[0] = { kind: 'text', data: chunk.substring(cut) };
                chunk = chunk.substring(0, cut);
            } else {
                queue.shift();
            }
            try {
                this.processIncomingData(chunk, undefined, item.receivedAt);
            } catch (processingError) {
                console.error('Error during data processing:', processingError);
            }
            if (slice && queue.length > 0 && this.pendingTelnet === '' && this.assembler.idle
                && inboundSliceDue(performance.now() - started)) {
                return false;
            }
        }
        return true;
    }

    output(text?: string | AnsiAwareBuffer, type?: string, timestamp?: number): void {
        const ts = typeof timestamp === 'number' ? timestamp : Date.now();
        this.eventBus.emit('message', text, type, ts);
    }

    /** Push a line directly into the message buffer for trigger processing + rendering via flushLines. */
    pushLine(text: string, type: string): void {
        this.messageBuffer.push({ text, type });
    }

    /** `receivedAt` (`performance.now()`) is given only for bytes read off the
     *  socket, so injected ones (feedTelnet, replay) never stop the latency
     *  clock. */
    private processIncomingData(rawData: string, timestamp?: number, receivedAt?: number): void {
        const data = this.pendingTelnet + rawData;
        const { complete, markers } = scanTelnetFrame(data);
        this.pendingTelnet = data.substring(complete);
        const processable = complete === data.length ? data : data.substring(0, complete);
        const ts = typeof timestamp === 'number' ? timestamp : Date.now();
        // `cTelnet::slot_socketReadyToBeRead`: the first read after a timed
        // write is its reply, whatever it carries — a reply line that arrives
        // before its prompt stops the clock then, not when the prompt does.
        if (receivedAt !== undefined) this.finishLatencyMeasurement(receivedAt);

        // `mFORCE_GA_OFF`: the marker is still received, but it stops meaning
        // "prompt". The session never latches into GA-driven mode, and the
        // option parser has already turned the marker into a newline in the
        // sanitized text (see createTelnetOptionParser), matching the `'\n'`
        // Mudlet pushes in the else branch of its GA handling.
        if (this.forceGaOff || markers.length === 0) {
            if (runHasText(processable)) this.promptEndedBy = 0;
            this.postSegment(processable, false, ts);
            return;
        }
        // Every GA/EOR ends the line it follows, wherever it falls in the
        // frame: a prompt bundled with the next output (or two prompts in one
        // read) are separate lines, the way Mudlet's gotPrompt cuts them —
        // except that the second marker of an EOR + GA pair, with no text
        // between them, ends nothing (cTelnet::processTelnetCommand).
        let start = 0;
        for (const { end, kind } of markers) {
            const run = processable.substring(start, end);
            if (runHasText(run)) this.promptEndedBy = 0;
            let endsPrompt = true;
            if (this.promptEndedBy !== 0 && this.promptEndedBy !== kind) {
                this.promptEndedBy = 0;
                endsPrompt = false;
            } else {
                this.promptEndedBy = kind;
            }
            this.postSegment(run, endsPrompt, ts);
            start = end;
        }
        if (start < processable.length) {
            const rest = processable.substring(start);
            if (runHasText(rest)) this.promptEndedBy = 0;
            this.postSegment(rest, false, ts);
        }
    }

    /** {@link processSegment}, with the marker a prompt ended on set aside
     *  meanwhile: what a trigger feedTelnet()s from in there is not this
     *  stream's text, so it must not part this stream's EOR from the GA that
     *  follows it (cTelnet::gotPrompt around printOnDisplay). */
    private postSegment(processable: string, hasPrompt: boolean, ts: number): void {
        const promptEndedBy = this.promptEndedBy;
        this.promptEndedBy = 0;
        try {
            this.processSegment(processable, hasPrompt, ts);
        } finally {
            this.promptEndedBy = promptEndedBy;
        }
    }

    /** Negotiate, strip, decode and assemble one run of a frame. `hasPrompt`
     *  means the run ends in an IAC GA/EOR. */
    private processSegment(processable: string, hasPrompt: boolean, ts: number): void {
        this.adoptPendingEncoding();
        // Option negotiation is applied run by run, not for the whole frame up
        // front: desktop handles the text up to each GA before the commands
        // that follow it, so a WILL GMCP or WILL ECHO after a prompt must not
        // be in effect while that prompt's triggers run (mudlet-web#384).
        // The run holds only complete sequences — processIncomingData keeps an
        // unfinished one back for the next frame.
        this.negotiator.processFrame(processable);
        this.echoHandler.processData(processable);
        // A subnegotiation's handler — a CHARSET request, or a script's own
        // for GMCP — can change the encoding mid-run. The text ahead of it was
        // sent in the old encoding, so cTelnet::postHeldDataBeforeEncodingChange
        // posts it before the change: the codec calls back here, and it is
        // decoded and shown before the switch drops whatever it left held.
        const textAhead: TextAheadSlot = { take: null };
        let promptStartPosted = false;
        // A trigger on the posted text may feed a run of its own.
        const outerHook = this.codec.onBeforeEncodingChange;
        this.codec.onBeforeEncodingChange = () => {
            if (!textAhead.take) return;
            let ahead = textAhead.take().replace(/\r/g, '');
            if (ahead.length === 0) return;
            // It may open a prompt, whose leading line feed the GA can then no
            // longer see — so the fix-up is applied to it here instead, and
            // not again at the GA.
            const stripped = this.assembler.stripPostedPromptStart(ahead);
            if (stripped !== null) {
                ahead = stripped;
                promptStartPosted = true;
            }
            // Desktop then posts it through printOnDisplay, so translateToPlainText's
            // custom escape pass sees it as it sees the rest of the read: a frame
            // in it is taken out and reported, and one it leaves open (or a
            // delimiter it cuts short) carries on into the text after the change.
            if (this.customEscape?.active) ahead = this.customEscape.process(ahead);
            if (ahead.length === 0) return;
            this.decodeAndAssemble(ahead, false, ts);
            this.flushMessageBuffer();
        };
        let sanitized: string;
        try {
            sanitized = stripTelnetSequences(processable, this.telnetOptionHandler, textAhead).replace(/\r/g, '');
        } finally {
            this.codec.onBeforeEncodingChange = outerHook;
        }
        // `fixUnnecessaryLinebreaks` works on the whole run, before it is
        // decoded or split, because desktop decides it on the raw block at the
        // GA — a run with no marker after it is never touched.
        // TBuffer::translateToPlainText takes a game's own in-band escapes out
        // before any ANSI is parsed, raising sysCustomEscapeReceived for each.
        // Desktop marks a GA/EOR run with a trailing '\xff' byte, and
        // processCustomEscapeStream pops that byte off before it parses, so the
        // marker can never be swallowed into a frame's header or body or held
        // back as the start of a split delimiter. Here the marker never enters
        // the text at all — it is `hasPrompt` — so the same holds by
        // construction: a frame left open at a prompt keeps reading into the
        // next run, a delimiter cut short at it is carried, and the visible
        // text before either is still posted as the prompt. (Desktop then never
        // puts the popped byte back — `strippedPromptMarker` is set and not
        // read — so with delimiters registered its GA prompts stop being
        // prompts. That is a defect, not behaviour to match: no spec asks for
        // it, and losing isPrompt() and prompt triggers would break the game
        // the delimiters exist for.)
        if (this.customEscape?.active) sanitized = this.customEscape.process(sanitized);
        if (hasPrompt && !promptStartPosted) sanitized = this.assembler.stripPromptBlockNewline(sanitized);
        if (hasPrompt && debugGaEnabled()) {
            const marker = processable.endsWith(TELNET_GA) ? 'GA' : 'EOR';
            // eslint-disable-next-line no-console
            console.debug(
                `[mudlet.ga] prompt marker IAC ${marker} received` +
                (this.assembler.gaDriver ? '' : ' — latching into GA-driven prompt mode'),
            );
        }

        // A trigger fires while its packet is still being decoded, and one that
        // calls setServerEncoding() and then feeds a line of its own changes how
        // the REST of that packet reads, as it does in Mudlet (the feed's
        // translateToPlainText settles the decoder the outer read goes on with).
        // Triggers only run when the message buffer is flushed, so the packet is
        // decoded and flushed a line at a time up to the last byte an encoding
        // could read differently. Everything past that is ASCII, which every
        // encoding offered here decodes alike, so an all-ASCII packet — and the
        // ASCII tail of any other — still goes through in one piece.
        let lastHighByte = sanitized.length - 1;
        while (lastHighByte >= 0 && sanitized.charCodeAt(lastHighByte) < 0x80) lastHighByte--;
        // What a trigger feeds in while this run is shown is a read of its own,
        // not the continuation of this one's MXP mode switch.
        const outerDecoding = this.decodingRead;
        this.decodingRead = true;
        try {
            this.negotiator.keepingMxpDetectionTail(() => {
                let start = 0;
                for (let nl = sanitized.indexOf('\n'); nl !== -1 && nl < lastHighByte; nl = sanitized.indexOf('\n', start)) {
                    this.decodeAndAssemble(sanitized.substring(start, nl + 1), false, ts);
                    this.flushMessageBuffer();
                    start = nl + 1;
                }
                this.decodeAndAssemble(start === 0 ? sanitized : sanitized.substring(start), hasPrompt, ts);
                this.flushMessageBuffer();
            });
        } finally {
            this.decodingRead = outerDecoding;
        }
    }

    private decodeAndAssemble(sanitized: string, hasPrompt: boolean, ts: number): void {
        // In-band `!!SOUND(...)` / `!!MUSIC(...)` tags are ordinary text, MSP
        // negotiated or not: Mudlet only takes MSP from `IAC SB MSP` and
        // `receiveMSP()`, never from game text, which is what lets the usual
        // recipe (a trigger on `!!SOUND` that calls receiveMSP and deleteLine)
        // work at all.
        const decoded = this.codec.decode(sanitized, hasPrompt);

        if (debugFramesEnabled() && decoded.length > 0) {
            const endsWithNl = decoded.endsWith('\n');
            const tail = decoded.slice(-40).replace(/\n/g, '\\n').replace(/\x1B/g, '\\e');
            const head = decoded.slice(0, 40).replace(/\n/g, '\\n').replace(/\x1B/g, '\\e');
            // eslint-disable-next-line no-console
            console.debug(
                `[mudlet.frame] bytes=${sanitized.length} chars=${decoded.length} endsWithNl=${endsWithNl} hasPrompt=${hasPrompt}\n  head: ${JSON.stringify(head)}\n  tail: ${JSON.stringify(tail)}`,
            );
        }
        this.assembler.feed(decoded, hasPrompt, ts);
    }

    flushMessageBuffer(): void {
        if (this.messageBuffer.length === 0) return;

        const groups: { text: string; type: string }[] = [];
        let currentType: string | null = null;
        let currentText = '';

        for (const message of this.messageBuffer) {
            if (message.type === currentType) {
                currentText += message.text;
            } else {
                if (currentType !== null) {
                    groups.push({ text: currentText, type: currentType });
                }
                currentType = message.type;
                currentText = message.text;
            }
        }
        if (currentType !== null) {
            groups.push({ text: currentText, type: currentType });
        }

        this.messageBuffer = [];
        this.eventBus.emit('flushLines', groups);
    }
}

/** How long a TLS-requested connection may stay silent before we call it a
 *  failure. Generous, because it also covers a MUD that is simply slow to
 *  greet — but bounded, because on some proxies a rejected certificate produces
 *  no error and no close at all, so silence is the only symptom there is. */
const TLS_HANDSHAKE_TIMEOUT_MS = 12_000;

/** How long the game may stay silent before the client probes the connection
 *  with an `IAC NOP` (and again each time as long again passes). Past the
 *  ~70 s the bundled proxy's keepalive takes, so the two don't overlap. */
export const IDLE_PROBE_MS = 120_000;

/** Telnet NOP (RFC 854). */
const TELNET_NOP = '\xf1';

/** How long ECHO+SGA must survive a submitted input line before it counts as
 *  character-at-a-time rather than a password mask — `cTelnet`'s
 *  CHARACTER_MODE_DETECT. See {@link MudClient.checkCharacterModePattern}. */
const CHARACTER_MODE_DETECT_MS = 3_000;

/** Recover the game's host/port from a proxy URL, for error messages. Falls
 *  back to empty/0 for a direct websocket URL, which carries neither. */
function parseHostPort(url: string): { host: string; port: number } {
    try {
        const params = new URL(url).searchParams;
        return { host: params.get('host') ?? '', port: parseInt(params.get('port') ?? '0', 10) || 0 };
    } catch {
        return { host: '', port: 0 };
    }
}

/**
 * 1000 = normal closure, 1005 = no status received (treat as normal when wasClean).
 * Anything else, or `wasClean=false`, is something the user should know about.
 */
function isAbnormalClose(event: CloseEvent): boolean {
    if (!event.wasClean) return true;
    return event.code !== 1000 && event.code !== 1005;

}

/**
 * What to tell the user about a socket that closed.
 *
 * `viaProxy` distinguishes the two very different things a close can mean. In
 * proxy mode the socket is to the proxy, so "the proxy refused it" is a real
 * possibility; in websocket mode no proxy is involved at all, and blaming one
 * sent people to check infrastructure that was not in the path (issue #56).
 *
 * A connect that never opened also gets the advice Mudlet gives, because the
 * cause is not decidable from here: a Cloudflare-Worker proxy reports the same
 * "cannot connect to the specified address" for a hostname that does not
 * resolve and for a port with nothing listening, and `connect()` exposes
 * nothing finer. Naming both possibilities beats implying one.
 */
export function formatCloseError(event: CloseEvent, wasOpened: boolean, viaProxy: boolean): string {
    const advice = viaProxy
        ? 'Check the address and port for the game, and the proxy URL in this profile.'
        : 'Check the URL for the game, and your internet connection.';
    const reason = event.reason?.trim();
    if (reason) return wasOpened ? reason : `${reason}. ${advice}`;
    if (event.code === 1006) {
        if (wasOpened) return 'Connection lost (no close frame received from server)';
        return viaProxy
            ? `Failed to connect — the proxy was unreachable, blocked, or refused the connection. ${advice}`
            : `Failed to connect — the server was unreachable, blocked, or refused the connection. ${advice}`;
    }
    return wasOpened
        ? `Connection closed (code ${event.code})`
        : `Failed to connect (code ${event.code}). ${advice}`;
}

/**
 * Walk one frame's telnet stream the way stripTelnetSequences
 * will consume it and report two things:
 *
 * - `complete`: where an unfinished telnet sequence starts at the end of the
 *   frame — a lone trailing IAC, `IAC WILL/WONT/DO/DONT` without its option
 *   byte, or `IAC SB` with no `IAC SE` yet — or `data.length` when nothing is
 *   unfinished. Everything from there on belongs with the next frame: TCP can
 *   split a sequence at any byte, and stripping half of one would drop the IAC
 *   and leak the command byte that follows as text (Mudlet's cTelnet keeps its
 *   parse state across reads for the same reason).
 * - `markers`: the index just past each IAC GA / IAC EOR, in order. Each one
 *   ends a line in Mudlet (cTelnet::processSocketData calls gotPrompt right
 *   where the marker sits), so a frame is cut at every one of them rather than
 *   treated as one "has a prompt" blob. Markers inside a subnegotiation
 *   payload are skipped along with it. `kind` is the marker's command byte.
 */
function scanTelnetFrame(data: string): { complete: number; markers: { end: number; kind: number }[] } {
    const SB = 0xFA;
    const WILL = 0xFB;
    const DONT = 0xFE;
    const GA = 0xF9;
    const EOR = 0xEF;
    const markers: { end: number; kind: number }[] = [];
    let i = data.indexOf('\xFF');
    while (i !== -1) {
        if (i + 1 >= data.length) return { complete: i, markers };
        const cmd = data.charCodeAt(i + 1);
        let next: number;
        if (cmd === SB) {
            // Same terminator stripTelnetSequences stops at.
            const se = data.indexOf('\xFF\xF0', i + 2);
            if (se === -1) return { complete: i, markers };
            next = se + 2;
        } else if (cmd >= WILL && cmd <= DONT) {
            if (i + 2 >= data.length) return { complete: i, markers };
            next = i + 3;
        } else {
            next = i + 2;
            if (cmd === GA || cmd === EOR) markers.push({ end: next, kind: cmd });
        }
        i = data.indexOf('\xFF', next);
    }
    return { complete: data.length, markers };
}

/**
 * Whether a run of complete telnet sequences carries any text — anything but a
 * carriage return or a NUL outside a command, or an escaped IAC IAC. Text is
 * what parts a prompt's EOR from a GA after it (cTelnet's forgetPromptEnd);
 * option negotiation and subnegotiations do not.
 */
function runHasText(run: string): boolean {
    const SB = 0xFA;
    const WILL = 0xFB;
    const DONT = 0xFE;
    for (let i = 0; i < run.length; i++) {
        const c = run.charCodeAt(i);
        if (c === 0xFF) {
            const cmd = run.charCodeAt(i + 1);
            if (cmd === 0xFF) return true;
            if (cmd === SB) {
                const se = run.indexOf('\xFF\xF0', i + 2);
                if (se === -1) return false;
                i = se + 1;
            } else if (cmd >= WILL && cmd <= DONT) {
                i += 2;
            } else {
                i += 1;
            }
        } else if (c !== 0x0D && c !== 0x00) {
            return true;
        }
    }
    return false;
}
