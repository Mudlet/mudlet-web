/**
 * Desktop bounds every coordinate and size a script hands a widget to ±2^29
 * (Mudlet's `qBound(-(1 << 29), value, 1 << 29)`): near the int limits the
 * widget's QRect would overflow — `x + width` past INT_MAX wraps negative —
 * so a label created at 2147483647 sits at 536870912, and getWindowGeometry
 * reports that. Lua numbers are doubles here, so `1e300` arrives intact and
 * is bounded the same way the C++ int conversion plus qBound would leave it.
 */
export const PIXEL_BOUND = 1 << 29;

/** Truncate to whole pixels (C++ int parameters) and bound to ±2^29. */
export function boundPx(v: unknown): number {
    const n = Math.trunc(Number(v));
    if (Number.isNaN(n)) return n;
    return Math.max(-PIXEL_BOUND, Math.min(PIXEL_BOUND, n));
}
