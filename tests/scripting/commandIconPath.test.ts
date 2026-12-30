// @vitest-environment node

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestRuntime, TEST_CONNECTION_ID, type TestRuntime } from '../createTestRuntime';
import { rewriteVfsUrlsInCss } from '../../src/scripting/vfs/cssRewrite';
import type { ProfileVFS } from '../../src/scripting/vfs/ProfileVFS';

/**
 * Desktop loads a command's icon off the disk with QIcon(path), so a package
 * passes a path in its own folder. The toolbar and the menu draw it with
 * `<img src>`, which needs the address the service worker serves that file at.
 */
describe('command icon paths', () => {
  let t: TestRuntime;
  const home = `/profiles/${TEST_CONNECTION_ID}`;
  const served = `/__vfs/${TEST_CONNECTION_ID}`;
  // Only resolvePath and profilePath are consulted.
  const vfs = {
    profilePath: home,
    resolvePath: (p: string) => (p.startsWith('/') ? p : `${home}/${p}`),
  } as unknown as ProfileVFS;

  const iconOf = (id: unknown) => t.api.addonCommands.get(Number(id))?.icon;
  const placed = (icon: string) => iconOf(t.run(`return (addCommand{name = "Speech", icon = "${icon}"})`));

  beforeAll(async () => {
    t = await createTestRuntime();
    t.api.setHost({
      ...t.api.engineHost,
      rewriteCss: css => rewriteVfsUrlsInCss(css, TEST_CONNECTION_ID, vfs),
    });
  });

  afterAll(() => t?.dispose());

  it('serves an icon in the profile, by its full or its relative path', () => {
    expect(placed(`${home}/STT/icon.svg`)).toBe(`${served}/STT/icon.svg`);
    expect(placed('STT/my icon.svg')).toBe(`${served}/STT/my%20icon.svg`);
  });

  it('does the same for setCommandIcon', () => {
    const id = t.run('return (addCommand{name = "Speech"})');
    expect(t.run(`return setCommandIcon(${id}, "${home}/STT/on.svg")`)).toBe(true);
    expect(iconOf(id)).toBe(`${served}/STT/on.svg`);
  });

  it('leaves no icon, and one that is already an address, alone', () => {
    expect(placed('')).toBe('');
    expect(placed('https://example.com/icon.png')).toBe('https://example.com/icon.png');
    expect(placed('data:image/png;base64,AA==')).toBe('data:image/png;base64,AA==');
  });
});
