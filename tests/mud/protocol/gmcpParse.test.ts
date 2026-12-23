import { describe, it, expect, vi } from 'vitest';
import { createGmcpStream, encodeGmcp, encodeGmcpRaw } from '../../../src/mud/protocol/gmcp';
import { GMCP_COMMAND_CODE } from '../../../src/mud/protocol/constants';

/** Build the subnegotiation body createGmcpStream consumes: the GMCP option
 *  byte (201) followed by the message text. (IAC SB / IAC SE framing is
 *  stripped upstream before the stream sees it.) */
function frame(text: string): string {
  return String.fromCharCode(GMCP_COMMAND_CODE) + text;
}

/** The Latin-1 byte-string MudClient hands the stream: one char per wire byte. */
function utf8Frame(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = String.fromCharCode(GMCP_COMMAND_CODE);
  for (const b of bytes) out += String.fromCharCode(b);
  return out;
}

describe('GMCP payload parsing', () => {
  it('parses a normal message with a JSON body', () => {
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(frame('Char.Vitals {"hp":42}'));
    expect(seen).toEqual([{ path: 'Char.Vitals', value: { hp: 42 } }]);
  });

  it('accepts a bodyless message (no space) instead of dropping it', () => {
    // GMCP spec: the data part is optional. The server's canonical Core.Ping
    // reply has no body at all, and reaches Lua as an empty table — a script
    // reading gmcp.Core.Ping is reading a table (cTelnet passes on "{}").
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(frame('Core.Ping'));
    expect(seen).toEqual([{ path: 'Core.Ping', value: {} }]);
  });

  it('accepts a message with a trailing space but empty body', () => {
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(frame('Core.Ping '));
    expect(seen).toEqual([{ path: 'Core.Ping', value: {} }]);
  });

  it('accepts an explicit empty-string body', () => {
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(frame('Core.Ping ""'));
    expect(seen).toEqual([{ path: 'Core.Ping', value: '' }]);
  });

  // Client.GUI predates the JSON body — Mudlet's cTelnet::setGMCPVariables
  // treats "does not parse as JSON" as the signal to try the older
  // `<version>\n<url>` form, and rebuilds it as the JSON it stands for before
  // setGMCPTable, so gmcp.Client.GUI reads the same whichever form arrived.
  it('gives a raw Client.GUI body to the envelope and onClientGui as the JSON it stands for', () => {
    const order: string[] = [];
    const seen: unknown[] = [];
    const gui: unknown[] = [];
    const stream = createGmcpStream({
      onEnvelope: ({ path, value, text }) => { order.push('envelope'); seen.push({ path, value, text }); },
      onClientGui: p => { order.push('clientGui'); gui.push(p); },
    });
    stream(frame('Client.GUI  39 \r\n https://example.com/gui.mpackage '));
    const value = { version: '39', url: 'https://example.com/gui.mpackage' };
    expect(seen).toEqual([{ path: 'Client.GUI', value, text: JSON.stringify(value) }]);
    expect(gui).toEqual([value]);
    expect(order).toEqual(['envelope', 'clientGui']);
  });

  it('keeps an incomplete raw Client.GUI body out of the gmcp table', () => {
    const seen: unknown[] = [];
    const gui: unknown[] = [];
    const stream = createGmcpStream({ onEnvelope: e => seen.push(e), onClientGui: p => gui.push(p) });
    stream(frame('Client.GUI 39'));
    stream(frame('Client.GUI 39\n   '));
    expect(seen).toEqual([]);
    // handed on raw, for parseClientGuiPayload to refuse
    expect(gui).toEqual(['39', '39\n   ']);
  });

  it('sends a JSON Client.GUI body to both the envelope and onClientGui', () => {
    const order: string[] = [];
    const gui: unknown[] = [];
    const stream = createGmcpStream({
      onEnvelope: () => order.push('envelope'),
      onClientGui: p => { order.push('clientGui'); gui.push(p); },
    });
    stream(frame('Client.GUI {"version":"39","url":"https://example.com/gui.mpackage"}'));
    expect(gui).toEqual([{ version: '39', url: 'https://example.com/gui.mpackage' }]);
    // Envelope first: scripts see the payload before the install acts on it.
    expect(order).toEqual(['envelope', 'clientGui']);
  });

  it('still drops a non-JSON body from any other module', () => {
    // The fallback is Client.GUI-only; everything else with an unparseable
    // body is a server bug and stays dropped-with-a-warning.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(frame('Char.Vitals hp=42'));
    expect(seen).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  // GMCP bodies are JSON, which is always UTF-8 regardless of the session's
  // text encoding (cTelnet::setGMCPVariables). The bytes arrive here as a
  // Latin-1 byte-string, so without decoding, "•" reached scripts as the three
  // mojibake chars "â\x80¢" and Lua pattern matches against it failed.
  it('decodes a UTF-8 body rather than passing raw bytes through', () => {
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(utf8Frame('Game.Players.Info {"route":"Tristeza • Port of Darkhill","emoji":"⛵"}'));
    expect(seen).toEqual([
      { path: 'Game.Players.Info', value: { route: 'Tristeza • Port of Darkhill', emoji: '⛵' } },
    ]);
  });

  it('UTF-8-encodes outgoing bodies and leaves the framing bytes raw', () => {
    // Asserted against the literal bytes, not just via the round-trip: decoding
    // with the same helper that encoded would still pass if both sides were
    // reverted together.
    expect(encodeGmcp('Char.Name', { name: 'Zoë' })).toContain('"name":"Zo\xC3\xAB"');
    expect(encodeGmcpRaw('Char.Name {"name":"Zoë"}')).toContain('"name":"Zo\xC3\xAB"');

    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    for (const wire of [encodeGmcp('Char.Name', { name: 'Zoë' }), encodeGmcpRaw('Char.Name {"name":"Zoë"}')]) {
      expect(wire.startsWith('\xFF\xFA' + String.fromCharCode(GMCP_COMMAND_CODE))).toBe(true);
      expect(wire.endsWith('\xFF\xF0')).toBe(true);
      stream(wire.slice(2, -2));
    }
    expect(seen).toEqual([
      { path: 'Char.Name', value: { name: 'Zoë' } },
      { path: 'Char.Name', value: { name: 'Zoë' } },
    ]);
  });

  // A non-conformant server sending the body in the session encoding rather
  // than UTF-8. Delivering it with replacement characters beats dropping it,
  // but it can't be silent: the bad bytes never break the JSON (every
  // structural character is ASCII), so JSON.parse succeeds and nothing
  // downstream would ever notice.
  it('warns about a body that is not valid UTF-8 rather than corrupting it silently', () => {
    const seen: Array<{ path: string; value: unknown }> = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });

    // 0xE9 is Latin-1 'é' — a bare UTF-8 lead byte with no continuation.
    stream(frame('Room.Info {"name":"Caf\xE9 du Nord"}'));

    expect(seen).toEqual([{ path: 'Room.Info', value: { name: 'Caf\uFFFD du Nord' } }]);
    expect(warn).toHaveBeenCalledOnce();
    // The raw bytes, since the decoded text has already lost them.
    expect(warn.mock.calls[0].join(' ')).toContain('Room.Info');
    expect(warn.mock.calls[0].join(' ')).toContain('e9');

    // Once per module, not once per message.
    stream(frame('Room.Info {"name":"Caf\xE9 du Sud"}'));
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  // Mudlet has no gmcp_msgs special case: it is an ordinary package that
  // reaches the gmcp table and raises gmcp.gmcp_msgs (mudlet-web#362).
  it('delivers gmcp_msgs as an ordinary package, not decoded text', () => {
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(frame('gmcp_msgs {"type":"x","text":"aGVsbG8="}'));
    expect(seen).toEqual([{ path: 'gmcp_msgs', value: { type: 'x', text: 'aGVsbG8=' } }]);
  });

  // cTelnet::setGMCPVariables removes every LF and CR from the body before
  // decoding, so a game leaking raw newlines into a string loses them rather
  // than the whole message (mudlet-web#362).
  it('drops a raw LF inside a JSON string instead of the message', () => {
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(frame('Room.Info {"num":1,"name":"Hall","desc":"A long hall.\nIt goes north."}'));
    expect(seen).toEqual([{ path: 'Room.Info', value: { num: 1, name: 'Hall', desc: 'A long hall.It goes north.' } }]);
  });

  it('drops a raw CR, and an LF inside a key, the same way', () => {
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(frame('Room.Info {"desc":"A long hall.\r\nIt goes north."}'));
    stream(frame('Room.Info {"na\nme":"Hall"}'));
    expect(seen).toEqual([
      { path: 'Room.Info', value: { desc: 'A long hall.It goes north.' } },
      { path: 'Room.Info', value: { name: 'Hall' } },
    ]);
  });

  // The Lua gmcp table is filled by json_to_value from the body itself, so
  // the envelope carries it as decoding sees it, and a body JSON.parse
  // rejects still goes out for a script's own decoder to try.
  it('carries the body json_to_value is handed, and hands on one that is not JSON', () => {
    const seen: Array<{ path: string; text?: string }> = [];
    const undecoded: Array<{ path: string; text: string }> = [];
    const stream = createGmcpStream({
      onEnvelope: ({ path, text }) => seen.push({ path, text }),
      onUndecoded: u => undecoded.push(u),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stream(frame('Char.Vitals {"hp":42,\n"c":"\x1b[0m"}'));
    stream(frame('Core.Ping'));
    stream(frame('Odd.Thing not json'));
    warn.mockRestore();
    expect(seen).toEqual([
      { path: 'Char.Vitals', text: '{"hp":42,"c":"\\u001B[0m"}' },
      { path: 'Core.Ping', text: '{}' },
    ]);
    expect(undecoded).toEqual([{ path: 'Odd.Thing', text: 'not json' }]);
  });

  it('still reads a pretty-printed body separated from its name by a newline', () => {
    const seen: Array<{ path: string; value: unknown }> = [];
    const stream = createGmcpStream({ onEnvelope: ({ path, value }) => seen.push({ path, value }) });
    stream(frame('Char.Vitals\n{\r\n  "hp": 42\r\n}'));
    expect(seen).toEqual([{ path: 'Char.Vitals', value: { hp: 42 } }]);
  });
});
