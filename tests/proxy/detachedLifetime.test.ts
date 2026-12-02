// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { RelaySession } from '../../proxy/sessions';

class Front {
    readyState = WebSocket.OPEN;
    messages: (string | Buffer)[] = [];
    send(data: string | Buffer): void { this.messages.push(data); }
    close = vi.fn();
    terminate = vi.fn();
}
const socket = (front: Front): WebSocket => front as unknown as WebSocket;
const control = (session: RelaySession, front: Front, value: object): void => session.fromClient(socket(front), Buffer.from(JSON.stringify(value)), false);
const marker = (front: Front, type: string): Record<string, unknown> => front.messages.filter((v): v is string => typeof v === 'string').map(v => JSON.parse(v)).find(v => v.type === type);
function enabled(version = 2): { session: RelaySession; front: Front; resume: Record<string, unknown>; destroy: ReturnType<typeof vi.fn> } {
    const front = new Front();
    const session = new RelaySession(socket(front), 'origin', true);
    const destroy = vi.fn();
    session.tcp = { destroy } as unknown as RelaySession['tcp'];
    control(session, front, { type: 'session.accept', offerId: marker(front, 'session.offer').offerId, version });
    const m = marker(front, 'session.enabled');
    if (version === 2) control(session, front, { type: 'session.confirm' });
    return { session, front, destroy, resume: { output: '0', inputAcked: '0', inputEnd: '0', secret: m.secret } };
}

afterEach(() => { vi.useRealTimers(); });
describe('detached relay lifetime', () => {
    it('does not expire attached idleness, cancels on resume and starts a fresh deadline on the next loss', () => {
        vi.useFakeTimers();
        const { session, front, resume, destroy } = enabled();
        vi.advanceTimersByTime(60 * 60 * 1000);
        expect(destroy).not.toHaveBeenCalled();
        session.frontClosed(socket(front));
        vi.advanceTimersByTime(29 * 60 * 1000);
        const second = new Front();
        expect(session.resume(socket(second), resume)).toBe(true);
        vi.advanceTimersByTime(2 * 60 * 1000);
        expect(destroy).not.toHaveBeenCalled();
        session.frontClosed(socket(second));
        vi.advanceTimersByTime(30 * 60 * 1000 - 1);
        expect(destroy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(destroy).toHaveBeenCalledOnce();
    });
    it.each([1, 2])('replays final output before a detached backend close (v%s)', version => {
        vi.useFakeTimers();
        const { session, front, resume, destroy } = enabled(version);
        session.frontClosed(socket(front));
        session.fromGame(Buffer.from('goodbye'));
        session.backendClosed(1000, 'TCP connection closed');
        expect(destroy).toHaveBeenCalledOnce();
        const next = new Front();
        expect(session.resume(socket(next), resume)).toBe(true);
        control(session, next, { type: 'session.ack', output: '7' });
        expect(next.messages.map(v => typeof v === 'string' ? JSON.parse(v).type : v.subarray(8).toString())).toEqual(['session.resumed', 'goodbye', 'session.ended']);
        expect(marker(next, 'session.ended').failed).toBe(false);
        expect(next.close).toHaveBeenCalledWith(1000, 'TCP connection closed');
    });
    it('does not extend the original deadline for a closed backend or a refused resume', () => {
        vi.useFakeTimers();
        const { session, front, resume } = enabled();
        session.frontClosed(socket(front));
        vi.advanceTimersByTime(29 * 60 * 1000);
        session.backendClosed(1011, 'broken stream', true);
        const next = new Front();
        expect(session.resume(socket(next), { ...resume, output: '1' })).toBe(false);
        vi.advanceTimersByTime(60 * 1000);
        // Expiry consumed the sole timer rather than granting a new period.
        expect(vi.getTimerCount()).toBe(0);
    });
    it('retains a failed terminal reason', () => {
        vi.useFakeTimers();
        const { session, front, resume } = enabled();
        session.frontClosed(socket(front));
        session.backendClosed(1011, 'broken stream', true);
        const next = new Front();
        expect(session.resume(socket(next), resume)).toBe(true);
        expect(marker(next, 'session.ended').failed).toBe(true);
        expect(next.close).toHaveBeenCalledWith(1011, 'broken stream');
    });
    it('finishes immediately when the resume cursor already covers final output', () => {
        vi.useFakeTimers();
        const { session, front, resume } = enabled();
        session.frontClosed(socket(front));
        session.fromGame(Buffer.from('done'));
        session.backendClosed(1000, 'TCP connection closed');
        const next = new Front();
        expect(session.resume(socket(next), { ...resume, output: '4' })).toBe(true);
        expect(next.messages.map(v => typeof v === 'string' ? JSON.parse(v).type : 'frame')).toEqual(['session.resumed', 'session.ended']);
        expect(next.close).toHaveBeenCalledWith(1000, 'TCP connection closed');
    });
});
