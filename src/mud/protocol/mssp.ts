import { MSSP_COMMAND_CODE, MSSP_VAR, MSSP_VAL } from "./constants";
import { fromByteString } from "./byteString";

/** MSSP values are the game's own bytes, so the session's encoding is what
 *  decodes them — but a caller with no session (a parser test, a fixture)
 *  still needs an answer, and UTF-8 is the encoding a session starts in. */
const defaultDecode = (bytes: string): string => fromByteString(bytes).text;

// MSSP control bytes, as numeric codes for the byte-at-a-time parser below.
// They alias MSDP's VAR/VAL bytes (1/2); MSSP simply reuses the framing.
const VAR = MSSP_VAR.charCodeAt(0); // 1
const VAL = MSSP_VAL.charCodeAt(0); // 2

export interface MsspEnvelope {
    /** MSSP variable name (e.g. "PLAYERS", "UPTIME", "HOSTNAME"). */
    name: string;
    /** The reported value. Always a string — Mudlet treats MSSP values as
     *  scalars (the multi-value list form, rare in practice, is collapsed to
     *  the first value). */
    value: string;
}

/**
 * Parse an MSSP subnegotiation body (the `IAC SB MSSP … IAC SE` payload with
 * the leading option byte already stripped). The grammar is a flat run of
 * `MSSP_VAR <name> MSSP_VAL <value>` pairs; names/values are scalar byte runs
 * terminated by the next control byte. Tolerant of truncation and stray bytes.
 *
 * Mirrors Mudlet's TLuaInterpreter::parseMSSP: scalar string values, a
 * variable with no `MSSP_VAL` is skipped, and a variable with several
 * `MSSP_VAL` runs (a game's ports, say) keeps the last one, which MSSP has a
 * server send as the default.
 */
export function parseMssp(body: string, decode: (bytes: string) => string = defaultDecode): MsspEnvelope[] {
    const out: MsspEnvelope[] = [];
    const n = body.length;
    let i = 0;
    while (i < n) {
        if (body.charCodeAt(i) !== VAR) {
            i++; // skip stray bytes before the first/next VAR
            continue;
        }
        i++; // consume VAR
        // Name runs up to the next control byte (VAR or VAL).
        const nameStart = i;
        while (i < n && body.charCodeAt(i) !== VAR && body.charCodeAt(i) !== VAL) i++;
        const name = decode(body.substring(nameStart, i));
        // Mudlet's parseMSSP skips a variable that arrives without a value
        // rather than recording it as empty (#4233), and keeps reading the
        // variables behind it.
        if (i >= n || body.charCodeAt(i) !== VAL) continue;
        i++; // consume VAL
        let value = '';
        // A list-valued variable repeats VAL; each run replaces the one
        // before, so the last — MSSP's default — is what is kept, as in Mudlet.
        for (;;) {
            const valStart = i;
            while (i < n && body.charCodeAt(i) !== VAR && body.charCodeAt(i) !== VAL) i++;
            value = decode(body.substring(valStart, i));
            if (i < n && body.charCodeAt(i) === VAL) { i++; continue; }
            break;
        }
        // A game that writes a value one line at a time (a description, say)
        // ends each line, and sometimes leads the value, with a CRLF. Mudlet
        // keeps the breaks inside a value as plain newlines and drops the ones
        // either side of it.
        value = value.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
        if (name) out.push({ name, value });
    }
    return out;
}

export interface MsspStreamOptions {
    onEnvelope: (payload: MsspEnvelope) => void;
    /** Byte-string to text under the session's game encoding. Defaults to
     *  UTF-8, which is what a session that negotiated nothing else is reading
     *  anyway. */
    decode?: (bytes: string) => string;
}

/** Mirror of createMsdpStream for MSSP subnegotiations. The handler receives a
 *  subnegotiation body whose first byte is the MSSP option code (70); each
 *  variable is emitted as its own envelope. */
export const createMsspStream = ({ onEnvelope, decode }: MsspStreamOptions) => {
    return (data: string) => {
        if (data.length === 0 || data.charCodeAt(0) !== MSSP_COMMAND_CODE) return;
        for (const env of parseMssp(data.substring(1), decode)) onEnvelope(env);
    };
};
