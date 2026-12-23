import { fromByteString, toByteString, toHex } from "./byteString";
import { GMCP_COMMAND_CODE, GMCP_IAC, GMCP_SB, GMCP_SE, TELNET_EOR, TELNET_GA } from "./constants";

export interface GmcpEnvelope {
    path: string;
    value: unknown;
    /** The JSON body `value` was parsed from, as json_to_value is handed it
     *  ("{}" for a message with no body, as desktop hands it). */
    text?: string;
}

/** GMCP module carrying a server package-install request. Both of its wire
 *  formats ride the normal envelope and are then handed to `onClientGui`. */
const CLIENT_GUI_MODULE = "client.gui";

export type TelnetOptionHandler = (data: string) => string;

export const createTelnetOptionParser = (
    onSubnegotiation: (data: string) => void,
    opts: {
        /** When true, an inbound IAC GA / IAC EOR is replaced by a newline
         *  rather than stripped — Mudlet's `mFORCE_GA_OFF` behaviour
         *  (`cTelnet::processSocketData` pushes `'\n'` in place of the marker
         *  instead of treating it as a prompt). Doing the substitution here,
         *  inside the sequence parser, keeps it positional: the newline lands
         *  exactly where the marker was, and a `\xFF\xF9` byte pair inside a
         *  subnegotiation payload is never mistaken for one. */
        promptMarkerAsNewline?: boolean;
    } = {},
): TelnetOptionHandler => {
    return (optionData: string) => {
        // Only IAC SB … IAC SE carries a payload to extract; every other matched
        // sequence (2-byte commands like GA/EOR/NOP, 3-byte WILL/WONT/DO/DONT)
        // is pure control with nothing to process — strip it. Keyed on the byte
        // after IAC being SB rather than on length, since commands are now
        // matched at their true 2- or 3-byte width.
        if (optionData.charCodeAt(1) === GMCP_SB.charCodeAt(0)) {
            onSubnegotiation(optionData.substring(2, optionData.length - 2));
            return "";
        }
        if (opts.promptMarkerAsNewline && (optionData === TELNET_GA || optionData === TELNET_EOR)) {
            return "\n";
        }
        return "";
    };
};

const IAC_SE = GMCP_IAC + GMCP_SE;
const CODE_SB = 0xFA;
const CODE_WILL = 0xFB;
const CODE_DONT = 0xFE;

/**
 * Consume every complete telnet sequence in `data`, replacing each with what
 * `handler` returns, and return the text that is left.
 *
 * A single forward scan with the same semantics as TELNET_OPTION_REGEX
 * (`IAC SB … IAC SE` up to the first IAC SE, else `IAC WILL/WONT/DO/DONT x`,
 * else `IAC x`), so `handler` sees exactly the sequences the regex matched.
 * It replaced the regex because the lazy SB branch rescans to end-of-buffer
 * from every IAC SB whose terminator never comes — quadratic on a run of
 * IAC SB from a hostile server. Here the terminator search runs once: when it
 * fails, no later IAC SB can find one either, so it is not repeated; when it
 * succeeds, the scan resumes past it.
 *
 * Unfinished sequences, as the regex left them: a lone trailing IAC is
 * dropped, `IAC WILL` at the very end is consumed as a two-byte command, and
 * so is an `IAC SB` with no IAC SE after it. (MudClient holds a sequence split
 * across frames back for the next one before calling this — `scanTelnetFrame`.)
 *
 * A NUL goes too. cTelnet::processSocketData drops `\0` from the text stream
 * outside a subnegotiation (it is the padding half of telnet's `CR NUL`), so
 * it never reaches the buffer; kept, it cut `line`, getCurrentLine() and
 * getLines() short at the NUL and shifted every position after it
 * (mudlet-web#272). Subnegotiation payloads go to `handler` intact, so a NUL
 * inside one is untouched.
 */
export interface TextAheadSlot {
    /** While `handler` runs, hands over the text stripped so far — the text
     *  ahead of the sequence being handled — and drops it from what the strip
     *  returns; null otherwise. */
    take: (() => string) | null;
}

export const stripTelnetSequences = (data: string, handler: TelnetOptionHandler, textAhead?: TextAheadSlot): string => {
    let iac = data.indexOf(GMCP_IAC);
    if (iac === -1) return data.includes("\0") ? data.replace(/\0/g, "") : data;

    const len = data.length;
    let out = "";
    let last = 0;
    // Set once a search for IAC SE from some point has failed: none exists
    // past it, so no later IAC SB can be terminated.
    let noTerminator = false;
    while (iac !== -1) {
        if (iac > last) out += data.substring(last, iac);
        const next = iac + 1;
        if (next >= len) {
            // Lone trailing IAC.
            last = len;
            break;
        }
        const cmd = data.charCodeAt(next);
        let end = -1;
        if (cmd === CODE_SB && !noTerminator) {
            const se = data.indexOf(IAC_SE, iac + 2);
            if (se === -1) noTerminator = true;
            else end = se + 2;
        }
        if (end === -1) end = cmd >= CODE_WILL && cmd <= CODE_DONT && next + 1 < len ? iac + 3 : iac + 2;
        let replacement: string;
        if (textAhead && cmd === CODE_SB) {
            // A handler can change the encoding, and the text ahead of the
            // sequence must then be posted under the old one (cTelnet::
            // processSubnegotiation), so it can be taken while the handler runs.
            textAhead.take = () => {
                const ahead = out.includes("\0") ? out.replace(/\0/g, "") : out;
                out = "";
                return ahead;
            };
            try {
                replacement = handler(data.substring(iac, end));
            } finally {
                textAhead.take = null;
            }
        } else {
            replacement = handler(data.substring(iac, end));
        }
        // An IAC in a replacement is stripped like any other stray IAC; its
        // NULs go with the text's below.
        if (replacement) out += replacement.includes(GMCP_IAC) ? replacement.replace(/\xFF/g, "") : replacement;
        last = end;
        iac = data.indexOf(GMCP_IAC, end);
    }
    if (last < len) out += data.substring(last);
    // Text between sequences holds no IAC: every one starts a sequence or is
    // the trailing one dropped above.
    return out.includes("\0") ? out.replace(/\0/g, "") : out;
};

const parseGmcpPayload = (
    data: string,
    onMessage: (type: string, payload: unknown, text: string) => void,
    onRawClientGui?: (payload: string) => void,
    onMalformedEncoding?: (type: string, rawBody: string) => void,
    onUndecoded?: (type: string, text: string) => void,
): void => {
    if (data.length === 0) return;

    const firstChar = data.charCodeAt(0);
    if (firstChar !== GMCP_COMMAND_CODE) {
        return;
    }

    // GMCP bodies are JSON, which RFC 8259 §8.1 and Mudlet's
    // `cTelnet::setGMCPVariables` both take as always UTF-8, independent of the
    // session's text encoding. A non-conformant server may still send another
    // encoding, and only we can notice: a bad sequence never breaks the JSON
    // (every structural character is ASCII, continuation bytes are all >= 0x80),
    // so `JSON.parse` succeeds and the corruption stays inside string values.
    // As cTelnet keeps a subnegotiation: a doubled IAC is one data byte 0xFF
    // (which is not UTF-8, so it decodes to one U+FFFD below, not two).
    let rawBody = data.substring(1);
    if (rawBody.includes("\xFF\xFF")) rawBody = rawBody.replace(/\xFF\xFF/g, "\xFF");
    // A NUL ends the message: desktop measures the command from its c_str()
    // and then strips the two bytes of IAC SE it expects at the end, so the
    // two bytes ahead of the NUL go as well, and a NUL within the first three
    // leaves nothing at all (processTelnetCommand's OPT_GMCP case).
    const nul = rawBody.indexOf("\0");
    if (nul !== -1) {
        if (nul < 3) return;
        rawBody = rawBody.substring(0, nul - 2);
    }
    const { text: gmcpData, malformed } = fromByteString(rawBody);
    if (!gmcpData.length) return;

    // Name and body are separated by the first space — or newline, whichever
    // comes first. Games do pretty-print
    // their GMCP, and `Room.Info\n{...}` is a name and a body, not a module name
    // with a newline in it (cTelnet::setGMCPVariables makes the same choice).
    // A tab or the CR of a CRLF separates them the same way, and none of the
    // separator is kept in the name.
    const sep = gmcpData.search(/[ \t\r\n]/);
    const type = (sep === -1 ? gmcpData : gmcpData.substring(0, sep)).trim();
    let payload = sep === -1 ? "" : gmcpData.substring(sep + 1);

    if (malformed) onMalformedEncoding?.(type, rawBody);

    // The data part is optional per the GMCP spec — a message may be just a
    // module name with no body (`Core.Ping` is the one every game sends). An
    // empty object, not an empty string: a script reading gmcp.Core.Ping is
    // reading a table, and Mudlet hands it `{}` — json_to_value is handed
    // the text "{}" (cTelnet::setGMCPVariables).
    if (payload.trim() === "") {
        onMessage(type, {}, "{}");
        return;
    }

    // A raw ESC is not valid inside a JSON string, and games leak them —
    // colour codes inside a message's text. Escaping rather than stripping keeps
    // the byte the game sent, which the script can then act on; without it
    // JSON.parse rejects the whole message over one character it could have
    // read. Mudlet does the same replace, for every module and not just one.
    //
    // A raw LF or CR is just as invalid there, and games leak those too —
    // unescaped newlines in a room description or a channel line. Mudlet
    // removes every one from the body before decoding (cTelnet::setGMCPVariables
    // — "yajl doesn't like it"), so `"A long hall.\nIt goes north."` arrives as
    // `A long hall.It goes north.` rather than dropping the whole message
    // (mudlet-web#362). Outside a string they are whitespace, so pretty-printed
    // JSON loses nothing. The raw body is kept for Client.GUI's line-based form.
    const rawPayload = payload;
    payload = payload.replace(/[\n\r]/g, "").replace(/\x1B/g, "\\u001B");

    // Client.GUI has a second, pre-JSON wire format — `<version>\n<url>` —
    // so for this module a body that is not a JSON object isn't necessarily
    // malformed. Mudlet (cTelnet::setGMCPVariables) treats "not a JSON object"
    // as the signal to try that form, and only this module gets the fallback.
    // A complete one (a version line and a URL line, each non-empty once
    // trimmed) then goes on as if the game had sent `{"version": ..., "url":
    // ...}`: desktop rebuilds the message as that JSON before setGMCPTable, so
    // gmcp.Client.GUI reads the same whichever form arrived. Anything else is
    // dropped whole — no table, no event, no install — as desktop returns
    // before any of them; it is still handed to onRawClientGui, raw, for the
    // install to refuse.
    if (type.toLowerCase() === CLIENT_GUI_MODULE) {
        let parsed: unknown;
        try { parsed = JSON.parse(payload); } catch { parsed = undefined; }
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            onMessage(type, parsed, payload);
            return;
        }
        const lines = rawPayload.split("\n");
        const version = lines[0]?.trim() ?? "";
        const url = lines[1]?.trim() ?? "";
        if (lines.length >= 2 && version && url) {
            const value = { version, url };
            onMessage(type, value, JSON.stringify(value));
        } else {
            onRawClientGui?.(rawPayload);
        }
        return;
    }

    let gmcp: unknown;
    try {
        gmcp = JSON.parse(payload);
    } catch (error) {
        // A non-conformant server can send a GMCP body that isn't valid JSON.
        // Nothing we can do but drop it — log the module name, the decoded body
        // and the wire bytes (not just the error) so the offending message is
        // identifiable, and use warn rather than error since it's the server's
        // fault, not a bug here. The hex matters when the body is the problem:
        // by this point every bad sequence has decoded to the same U+FFFD.
        console.warn(
            `Error parsing GMCP JSON for "${type}":`,
            JSON.stringify(payload),
            `raw bytes: ${toHex(rawBody)}`,
            error,
        );
        onUndecoded?.(type, payload);
        return;
    }

    // Outside the try: it guards the parse, not the consumer. An error thrown
    // downstream would otherwise be
    // caught here and reported as the server sending bad JSON — blaming the
    // wrong party for a bug of ours, and demoting it to a warn for the same
    // reason.
    onMessage(type, gmcp, payload);
};

export const encodeGmcp = (path: string, payload: unknown): string => {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
    return `${GMCP_IAC}${GMCP_SB}${String.fromCharCode(GMCP_COMMAND_CODE)}${toByteString(`${path} ${data}`)}${GMCP_IAC}${GMCP_SE}`;
};

/** Encode a GMCP frame from a single pre-formatted body (e.g. `"Module.Sub args"`).
 *  Mudlet's `sendGMCP` semantics — the caller controls the body between IAC SB
 *  GMCP and IAC SE — except that the body is transcoded to UTF-8 rather than to
 *  the session's outgoing encoding, so a JS caller can't use it to place arbitrary
 *  raw bytes on the wire: `U+00FF` goes out as `c3 bf`, not as `ff`. UTF-8 is what
 *  the GMCP spec asks for, and it's also what keeps a 0xFF byte (which would need
 *  IAC-escaping inside a subnegotiation) out of the body in the first place.
 *
 *  From Lua the same limit holds, but it isn't this call that imposes it — the
 *  bytes are gone a layer earlier. wasmoon marshals Lua→JS strings through
 *  `UTF8ToString`, which UTF-8-*decodes* them, so `"\1\200"` reaches `sendGMCP`
 *  as `U+0001 U+0200` and `"\1\255"` as a lone surrogate. Re-encoding here
 *  restores the caller's original Lua bytes rather than destroying them.
 *  Carrying genuinely arbitrary bytes across that bridge needs numbers, or the
 *  `%XX` armoring the VFS io path uses. */
export const encodeGmcpRaw = (message: string): string => {
    return `${GMCP_IAC}${GMCP_SB}${String.fromCharCode(GMCP_COMMAND_CODE)}${toByteString(message)}${GMCP_IAC}${GMCP_SE}`;
};

export interface GmcpStreamOptions {
    /** Every message that reaches the `gmcp` table — `gmcp_msgs` included,
     *  which Mudlet treats as an ordinary package rather than decoding and
     *  printing its base64 `text` (mudlet-web#362). */
    onEnvelope: (payload: GmcpEnvelope) => void;
    /** Called for every `Client.GUI` request, after its envelope, so scripts
     *  observe it before the install runs. A complete legacy raw
     *  `<version>\n<url>` body arrives as the `{version, url}` object desktop
     *  rebuilds it into (and its envelope carries the same object); an
     *  incomplete one arrives as the raw string, with no envelope, for the
     *  install to refuse. */
    onClientGui?: (payload: unknown) => void;
    /** A message whose body is not JSON that JSON.parse reads (Client.GUI's
     *  line-based form aside, see `onClientGui`): the module and the
     *  body, for a decoder of a script's own to try. */
    onUndecoded?: (payload: { path: string; text: string }) => void;
}

export const createGmcpStream = ({
    onEnvelope,
    onClientGui,
    onUndecoded,
}: GmcpStreamOptions) => {
    // Once per module rather than once per message, mirroring Mudlet's
    // `mEncodingWarningIssued`: a server that mis-encodes every `Room.Info`
    // would otherwise paper the console. Per-stream, so reconnecting reports
    // it again.
    const malformedWarned = new Set<string>();

    return (data: string) => {
        parseGmcpPayload(
            data,
            (type, payload, text) => {
                onEnvelope({ path: type, value: payload, text });
                if (type.toLowerCase() === CLIENT_GUI_MODULE) onClientGui?.(payload);
            },
            raw => onClientGui?.(raw),
            (type, rawBody) => {
                if (malformedWarned.has(type)) return;
                malformedWarned.add(type);
                console.warn(
                    `GMCP body for "${type}" is not valid UTF-8 — GMCP is always UTF-8,`
                    + ` independent of the session encoding. Some characters were replaced.`,
                    `raw bytes: ${toHex(rawBody)}`,
                );
            },
            (type, text) => onUndecoded?.({ path: type, text }),
        );
    };
};
