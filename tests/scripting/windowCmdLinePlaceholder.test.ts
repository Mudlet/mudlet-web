// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestRuntime, type TestRuntime } from '../createTestRuntime';

// setCmdLinePlaceholder(name, text) on a user window's own command line goes
// to the window's render state (what TextPanel/HtmlPanel draw on the input),
// not only into the store getCmdLinePlaceholder reads.

describe("setCmdLinePlaceholder on a user window's command line", () => {
    let env: TestRuntime;
    let shown: () => string | undefined;

    beforeEach(async () => {
        env = await createTestRuntime();
        let latest: string | undefined;
        env.session.windows.onWindowsChange = list => { latest = list.find(w => w.id === 'uwph')?.cmdLinePlaceholder; };
        shown = () => latest;
        env.run(`openUserWindow("uwph") enableCommandLine("uwph")`);
    });
    afterEach(() => env.dispose());

    it('draws what it is given, and nothing after a reset', () => {
        env.run(`setCmdLinePlaceholder("uwph", "type here")`);
        expect(shown()).toBe('type here');
        expect(env.run(`return getCmdLinePlaceholder("uwph")`)).toBe('type here');

        env.run(`resetCmdLinePlaceholder("uwph")`);
        expect(shown()).toBeUndefined();
        expect(env.run(`return getCmdLinePlaceholder("uwph")`)).toBe('');
    });

    it('starts a line made again after deleteCommandLine with no hint', () => {
        env.run(`setCmdLinePlaceholder("uwph", "old")`);
        expect(shown()).toBe('old');
        env.run(`deleteCommandLine("uwph") enableCommandLine("uwph")`);
        expect(shown()).toBeUndefined();
        expect(env.run(`return getCmdLinePlaceholder("uwph")`)).toBe('');
    });
});
