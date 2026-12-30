import type { AnsiAwareBuffer } from './text/FormatState';
import type { MspCommand } from './protocol';
import type { ScriptLogSource } from './MudSession';
import type {
    CharLoginCapabilities, CharLoginResult, CharLoginToken, CharLoginUrl,
} from './protocol/charLoginFlow';

export type SessionStatus = 'disconnected' | 'connecting' | 'connected';

/** The peer certificate as reported by the proxy. Mirrors the four fields
 *  Mudlet shows (issuer / issued-to / expiry / serial) plus a little extra for
 *  diagnostics. All strings, already formatted for display. */
export interface TlsCertInfo {
    subject: string;
    subjectOrg: string;
    issuer: string;
    issuerOrg: string;
    validFrom: string;
    validTo: string;
    serial: string;
    fingerprint: string;
    altNames: string;
}

export interface TlsEstablished {
    /** Negotiated protocol, e.g. `TLSv1.3`. Empty when the proxy can't report it. */
    protocol: string;
    /** Negotiated cipher suite name. Empty when the proxy can't report it. */
    cipher: string;
    cert: TlsCertInfo | null;
    /** False when the proxy runtime cannot inspect certificates at all. */
    certInspection: boolean;
    /** Certificate faults tolerated because of the profile's ignore-flags. */
    acceptedDespite: string[];
    /** Cert-tolerance options this proxy was asked for but cannot honour. */
    unsupportedOptions: string[];
}

/** What the UI knows about the current connection's TLS state. */
export type TlsStatus =
    | { kind: 'established'; info: TlsEstablished }
    | { kind: 'error'; info: TlsError }
    /** TLS was asked for but nothing came back — see the `tls.timeout` event. */
    | { kind: 'timeout'; host: string; port: number };

export interface TlsError {
    /** Primary blocking fault, e.g. `CERT_HAS_EXPIRED`. */
    code: string;
    message: string;
    codes: string[];
    cert: TlsCertInfo | null;
    certInspection: boolean;
}

/** A pending Mudlet `invokeFileDialog(...)` request. The Lua handler that
 *  called it is suspended (parked coroutine) until `onPick` fires, so the UI
 *  must always resolve it eventually — pass the picked VFS path, or '' for
 *  cancel (Mudlet returns '' when the native dialog is dismissed too). */
export interface FileDialogRequest {
    /** What the script asked to pick: a file or a directory. */
    mode: 'file' | 'folder';
    /** Dialog title supplied by the script (may be ''). */
    title: string;
    /** VFS path to start browsing at; '' means the profile root. */
    location: string;
    /** Resolve the dialog. Must be called exactly once. */
    onPick: (path: string) => void;
}

export type MudClientEvents = {
    'open': [event: Event];
    'close': [event: CloseEvent];
    'error': [error: unknown];
    /** The link to the game is up — Mudlet's `slot_socketConnected`. Through
     *  the proxy this waits for the proxy to reach the game (see
     *  `client.established`, which always follows it), so a dial that never
     *  gets there never raises it. */
    'client.connect': void;
    /** The connection, or the attempt at one, is over. Raised for an attempt
     *  that failed too — Mudlet raises sysDisconnectionEvent for both — which
     *  listeners tell apart by whether `client.connect` came first. */
    'client.disconnect': void;
    /** Raised straight after `client.disconnect`, once every listener on it has
     *  run. Mudlet reports a lost connection *after* sysDisconnectionEvent
     *  (ctelnet.cpp slot_socketDisconnected), so the notice hangs off this. */
    'client.disconnected': void;
    'client.error': [message: string];
    /** One of cTelnet's `[ WARN  ]` notices about the data stream (a broken
     *  MCCP stream, a read too big to inflate), in desktop's words: the first
     *  line carries the prefix, any after a `\n` are its continuation. */
    'client.warning': [message: string];
    /** The link to the *game* is up — the point in Mudlet's
     *  `slot_socketConnected` where `mConnectionTimer` starts (ctelnet.cpp:723).
     *  Emitted immediately after `client.connect`, for the same socket; kept as
     *  its own event for the things that time a session (the proxy accepts our
     *  WebSocket before it dials the game, so the WebSocket opening is never the
     *  moment to measure from). Fires at most once per socket,
     *  on whichever comes first of the proxy's `game.connected` control frame, a
     *  completed TLS handshake, or the first byte of game traffic — and
     *  immediately on open for a direct websocket, where there is no second leg.
     *  Anything measuring how long a session lasted wants this one. */
    'client.established': void;
    /** The WebSocket subprotocol the server selected from our advertised list
     *  (RFC 6455), or '' if none — only emitted when we advertised any. */
    'client.subprotocol': [protocol: string];
    /** The proxy completed a TLS handshake with the game and the link is
     *  carrying decrypted traffic. `cert` is null when the proxy cannot inspect
     *  certificates (the Cloudflare Worker runtime can't), in which case
     *  `certInspection` is false. `acceptedDespite` lists any certificate faults
     *  the profile's ignore-flags waved through — non-empty means encrypted but
     *  not authenticated. */
    'tls.established': [info: TlsEstablished];
    /** The proxy refused the game's certificate, or the TLS handshake failed.
     *  The connection is closing; `codes` carries every blocking fault. */
    'tls.error': [info: TlsError];
    /** TLS was requested but the link produced no evidence of a handshake before
     *  the deadline. Distinct from `tls.error` because the cause is ambiguous:
     *  a proxy too old to understand `&tls=1`, or a Cloudflare-Worker-backed
     *  proxy where a rejected certificate hangs silently instead of reporting. */
    'tls.timeout': [info: { host: string; port: number }];
    'gmcp.negotiated': void;
    /** Round trip (ms) from a game command to the next GA/EOR prompt marker —
     *  Mudlet's command-reply network latency measurement. */
    'network.latency': [duration: number];
    'msdp.negotiated': void;
    'mssp.negotiated': void;
    'msp.negotiated': void;
    /** Fires when MNES / NEW-ENVIRON (telnet option 39) negotiation starts — the
     *  server sent IAC DO NEW-ENVIRON and the client agreed (IAC WILL). The
     *  client then answers the server's SEND request with its environment
     *  variables. The payload names the active mode — `'MNES'` (restricted core
     *  set) or `'NEW-ENVIRON'` (extended capability set) — so scripts can hook
     *  the right `sysProtocolEnabled` name. */
    'mnes.negotiated': string;
    /** Fires when NAWS (telnet option 31) negotiation completes — the client
     *  offered IAC WILL NAWS and the server replied IAC DO NAWS. From then on
     *  the client reports the main output area's character grid (columns × rows)
     *  and re-sends it whenever the window resizes. */
    'naws.negotiated': void;
    /** Fires when MXP (telnet option 91) starts for the session. The scripting
     *  engine flips its `mxpActive` flag on this so in-band MXP markup starts
     *  being parsed, and mirrors Mudlet's `sysProtocolEnabled('MXP')`.
     *  `viaTelnet` is true when started by a real option-91 handshake (server
     *  WILL/DO MXP) and false when inferred from in-band `ESC[<n>z` line modes
     *  on a server that skipped negotiation. Only telnet-negotiated MXP gets the
     *  `<SUPPORTS>`/`<VERSION>` handshake replies — an in-band-only server's
     *  inbound MXP channel isn't confirmed, so replying would spam it with
     *  invalid commands. `viaSubnegotiation` marks a bare `IAC SB MXP IAC SE`,
     *  which is reported every time it arrives — each one puts the processor
     *  back in locked mode — where the rest are reported once. */
    'mxp.negotiated': [viaTelnet: boolean, viaSubnegotiation?: boolean];
    /** Fired for every `!!SOUND` / `!!MUSIC` tag parsed from the in-band text
     *  stream (or an `IAC SB MSP ... IAC SE` subnegotiation body). The
     *  scripting engine wires this to the SoundManager. */
    'msp': [command: MspCommand];
    /** Fires when a CHARSET (RFC 2066) negotiation completes — either the
     *  server's REQUEST was ACCEPTED or our advertised REQUEST was ACCEPTED.
     *  Argument is the IANA charset name as agreed (the wire spelling, e.g.
     *  "UTF-8"). `acceptedRequest` is true only when it was the server's
     *  REQUEST that this client ACCEPTED — the one case Mudlet saves. */
    'charset.negotiated': [encoding: string, acceptedRequest?: boolean];
    'socket.incoming': [data: string];
    'socket.outgoing': [data: string];
    /** `joinedTo`: the buffer lines this text was written onto instead of a
     *  line of its own — a command echoed onto the GA prompt line it was typed
     *  at (TConsole::printCommand's insertInLine branch). */
    'message': [text?: string | AnsiAwareBuffer, type?: string, timestamp?: number, isPrompt?: boolean, joinedTo?: AnsiAwareBuffer[]];
    /** A line from the game that a trigger deleted before it was shown, so
     *  no `message` carries it (TBuffer::commitLine's gagged branch). */
    'line.gagged': [];
    /** A trigger on `outer` fed a line of its own (feedTriggers), which is
     *  about to go into the buffer below it. The fed line is shown before the
     *  outer one is (that waits for the outer pass to end), but desktop's log
     *  writes a line as the next one is appended (TBuffer::commitLine), so
     *  `outer` is logged now, above what it fed. */
    'line.nested': [outer: AnsiAwareBuffer];
    'flushLines': [groups: { text: string; type: string }[]];
    /** A GMCP message: `value` is its body as JSON.parse read it, `text` the
     *  body itself, which the Lua `gmcp` table is filled from by
     *  json_to_value, as desktop fills it. */
    'gmcp': [payload: { path: string; value: unknown; text?: string }];
    /** A GMCP message whose body JSON.parse rejected. Nothing JS-side reads
     *  it; it is there for the Lua `gmcp` table, whose json_to_value a script
     *  may have replaced with a decoder that takes it. */
    'gmcpUndecoded': [payload: { path: string; text: string }];
    /** A `Client.GUI` server package-install request, in either wire format:
     *  the parsed `{url, version}` object, or the legacy raw `<version>\n<url>`
     *  string. Carried separately from `gmcp` because the legacy form never
     *  becomes a GMCP table entry — decoding both shapes is the install
     *  handler's job (parseClientGuiPayload), not this bus's. */
    'clientGui': [payload: unknown];
    'msdp': [payload: { path: string; value: unknown }];
    'mssp': [payload: { name: string; value: string }];
    /** A zMUD channel-102 subnegotiation (telnet option 102), which carries
     *  exactly two bytes: Aardwolf's variable number and its value. Reaches Lua
     *  as the `channel102` table plus a `channel102Message` event. */
    'channel102': [payload: { variable: number; value: number }];
    /** An inbound ATCP message (telnet option 200), split as desktop's
     *  `setATCPVariables` does: `name` keys the Lua `atcp` table and is the
     *  event raised, `value` the string both carry. */
    'atcp': [payload: { name: string; value: string }];
    /** Fires when the server requests GMCP login (Char.Login.Default), with
     *  everything the frame advertised: the negotiated version, the methods
     *  (e.g. `["password-credentials", "oauth"]`) and any client-driven OAuth
     *  capability. `CharLoginController` decides how to answer. */
    'charLogin.request': [capabilities: CharLoginCapabilities];
    /** Fires on `Char.Login.URL` — the game offering a page to sign in on.
     *  `null` when the address was missing, unparseable or not http(s), which
     *  is reported rather than rendered: it arrives unauthenticated. Can arrive
     *  at any point in a session, not just at login. */
    'charLogin.url': [link: CharLoginUrl | null];
    /** Fires on `Char.Login.Token` — a password-less reconnect token, issued at
     *  the game's discretion. A bearer secret: never log it. A malformed frame
     *  raises nothing. */
    'charLogin.token': [token: CharLoginToken];
    /** Fires when the server reports a GMCP login outcome (Char.Login.Result).
     *  `success` is true on a successful authentication; on failure `message`
     *  carries the server's human-readable reason (e.g. "Invalid credentials"). */
    'charLogin.result': [result: CharLoginResult];
    /** Fires when the command input should switch in/out of password masking.
     *  True only for a genuine password prompt (server enabled ECHO *after* it
     *  began sending output); a connect-time server-wide ECHO suppresses local
     *  echo without masking, so it does not raise this with `true`. */
    'telnet.echo': [maskInput: boolean];
    /** Mirror of Mudlet's `sysEchoAnomalyDetected`. Fires once per session when
     *  the server toggles `IAC WILL/WONT ECHO` ≥5 times within 5 s; at that
     *  point the client sends `IAC DONT ECHO` and refuses any further ECHO
     *  negotiation for the rest of the connection. */
    'telnet.echo.anomaly': void;
    /** Mudlet `sysTelnetEvent(type, option, message)` — fired for every
     *  telnet IAC command except GA/EOR, handled options included. `type` is
     *  the command byte (251 WILL, 252 WONT, 253 DO, 254 DONT, 250 SB, …),
     *  `message` a byte-string: a subnegotiation's unescaped payload without
     *  its framing, any other command whole. */
    'telnet.event': [type: number, option: number, message: string];
    /** Mudlet `raiseProtocolEvent("sysProtocolRejected", name)` — a telnet
     *  option Mudlet Web deliberately refuses. Mudlet Web, like Mudlet, operates in line
     *  mode only, so it rejects SUPPRESS_GO_AHEAD (option 3) and LINEMODE
     *  (option 34) rather than let the server switch it into character-at-a-
     *  time / server-driven line editing. The payload is the protocol name
     *  (`'SUPPRESS_GO_AHEAD'` or `'LINEMODE'`). */
    'protocol.rejected': [protocol: string];
    /** Mudlet `raiseProtocolEvent("sysProtocolEnabled", name)` — a telnet
     *  option the client has just agreed to (the server offered it with WILL,
     *  or asked for it with DO, and the profile allows it). The payload is
     *  Mudlet's name for the protocol, which is what reaches Lua as the second
     *  argument of `sysProtocolEnabled`: `GMCP`, `MSDP`, `MSSP`, `MSP`, `MXP`,
     *  `CHARSET`, `NEW_ENVIRON`, `NAWS` or `channel102`. */
    'protocol.enabled': [protocol: string];
    /** The other half of the pair: the option is off again, because the server
     *  withdrew it (WONT/DONT) or because the profile refuses an offer it had
     *  previously taken up. Same names as `protocol.enabled`. */
    'protocol.disabled': [protocol: string];
    /** Mudlet `sysCharacterModeDetected`. Fires once per connection when the
     *  server has both asked to suppress go-ahead (IAC WILL SGA) *and* kept
     *  server-side echo on across a submitted game command — the
     *  character-at-a-time signature that Mudlet Web, a line-based client, can't
     *  drive well. The three-second delay is what separates it from an ordinary
     *  password mask, which negotiates the same pair but releases echo as soon
     *  as the masked line is in. Lets scripts / the UI warn the user that input
     *  may not behave as expected. */
    'charmode.detected': void;
    /** The server's telnet option-negotiation order matched KaVir's protocol
     *  snippet (Mudlet `cTelnet::trackKaVirNegotiation`). Such servers read a
     *  decimal version out of our TTYPE client-name reply and fall back to 16
     *  colours without one, so the owner switches `versionInTTYPE` on and
     *  redials. Fires at most once per connection, and never once the profile's
     *  `promptForVersionInTTYPE` latch is set. */
    'kavir.detected': void;
    /** Transport lost; the relay still holds the game. No disconnect/login. */
    'client.detached': void;
    /** Reattached to the same game, without a new client.connect. */
    'client.resumed': void;
    /** Before client.disconnect: do not auto-reconnect a failed retained session. */
    'client.sessionFailed': void;
    /** An IAC GA/EOR arrived. The next line flushed is the one it ended — an
     *  empty one for a bare marker, as in Mudlet. */
    'prompt': void;
} & Record<string, any>;

export type MudEvents = MudClientEvents & {
    'status': [status: SessionStatus];
    /** The client ACCEPTed a server's CHARSET REQUEST and that changed the
     *  session's encoding. Argument is the `SUPPORTED_SERVER_ENCODINGS`
     *  spelling. Raised by MudSession for ScriptingAPI to save to the profile,
     *  as cTelnet does with `setEncoding(acceptedEncoding, true)`. */
    'charset.accepted': [encoding: string];
    'ping': [duration: number | null];
    'script.log': [text: string, level: 'error' | 'info', source?: ScriptLogSource];
    'output.ready': void;
    'script.deleteline': void;
    'script.clearwindow': void;
    'script.appendcmd': [text: string];
    /** `selectAll`: sendCmdLine and link PROMPTs select what they put there;
     *  printCmdLine and appendCmdLine leave the caret at the end. */
    'script.setcmd': [text: string, selectAll?: boolean];
    'script.clearcmd': void;
    'script.selectcmd': void;
    'script.cmdlinesuggestions': [items: string[]];
    /** Words Tab completion must never offer, whatever list they came from. */
    'script.cmdlineblacklist': [items: string[]];
    /** The main command bar's placeholder (setCmdLinePlaceholder); null puts
     *  the bar's own prompt back (resetCmdLinePlaceholder). */
    'script.cmdlineplaceholder': [text: string | null];
    /** Whether the main command bar's history is persisted at all
     *  (setSaveCommandHistory); the size cap stays a separate setting. */
    'script.savecommandhistory': [save: boolean];
    'script.openvfs': [path: string];
    /** Fired by ScriptingAPI when Lua calls `invokeFileDialog(...)`. The UI
     *  (ProfileSession) shows the in-app VFS picker and resolves the request
     *  via `request.onPick`. See {@link FileDialogRequest}. */
    'script.filedialog': [request: FileDialogRequest];
    'script.movecursorup': void;
    'script.movecursordown': void;
    /** A Mudlet-format replay started playing. Payload is the recording's
     *  total duration in milliseconds (sum of chunk offsets, at 1× speed). */
    'replay.start': [durationMs: number];
    /** The active replay finished or was aborted. */
    'replay.over': void;
    /** Replay recording was toggled on/off (the toolbar Record button state). */
    'replay.recording': [recording: boolean];
    /** The replay playback speed divisor changed (1..1024). */
    'replay.speed': [speed: number];
};
