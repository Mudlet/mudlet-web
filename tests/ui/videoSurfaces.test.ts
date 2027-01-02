import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LabelManager } from '../../src/ui/labels/LabelManager';
import { LabelOverlay } from '../../src/ui/labels/LabelOverlay';
import { WindowManager } from '../../src/ui/windows/WindowManager';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The two places a video is shown in: a label and a window.

const video = () => ({ element: document.createElement('video'), attached: vi.fn(), lost: vi.fn() });
/** Lets the managers tell their overlays, which they do once a frame. */
const frame = () => act(async () => { await new Promise(done => setTimeout(done, 40)); });
const box = { x: 0, y: 0, width: 160, height: 100, fillBackground: true };

describe('a video in a label', () => {
  let labels: LabelManager;
  let roots: Root[];

  const draw = (parent: string) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => root.render(createElement(LabelOverlay, { manager: labels, parent })));
  };
  const label = () => document.querySelector<HTMLElement>('[data-mudlet-label="tv"]');

  beforeEach(() => {
    document.body.innerHTML = '';
    roots = [];
    labels = new LabelManager();
    labels.create('tv', box);
    draw('main');
  });
  afterEach(() => { act(() => roots.forEach(root => root.unmount())); });

  it('is drawn over its text, and shows a hidden label', async () => {
    const v = video();
    labels.hide('tv');
    labels.setHtml('tv', 'No picture');
    await frame();
    expect(label()).toBeNull();
    labels.setVideo('tv', v);
    await frame();
    expect(label()?.contains(v.element)).toBe(true);
    expect(v.attached).toHaveBeenCalledOnce();
    labels.clearVideo('tv', v);
    await frame();
    expect(label()?.contains(v.element)).toBe(false);
    expect(label()?.textContent).toBe('No picture');
    expect(v.lost).not.toHaveBeenCalled();
  });

  it('stays in the page, so it plays on, while its label is hidden', async () => {
    const v = video();
    labels.setVideo('tv', v);
    await frame();
    labels.hide('tv');
    await frame();
    expect(document.contains(v.element)).toBe(true);
    expect(label()?.style.display).toBe('none');
    labels.show('tv');
    await frame();
    expect(label()?.style.display).not.toBe('none');
    expect(v.attached).toHaveBeenCalledOnce();
  });

  it('goes with the label to another window', async () => {
    const v = video();
    labels.setVideo('tv', v);
    await frame();
    draw('uw');
    labels.setParent('tv', 'uw');
    await frame();
    expect(label()?.contains(v.element)).toBe(true);
    expect(v.attached).toHaveBeenCalledTimes(2);
  });

  it('is lost with the label, or when another takes its place', async () => {
    const [a, b, c] = [video(), video(), video()];
    labels.setVideo('tv', a);
    labels.setVideo('tv', b);
    expect(a.lost).toHaveBeenCalledOnce();
    labels.destroy('tv');
    expect(b.lost).toHaveBeenCalledOnce();
    labels.create('tv', box);
    labels.setVideo('tv', c);
    labels.clearAll();
    expect(c.lost).toHaveBeenCalledOnce();
  });

  it('leaves a label alone that a handler of its end makes again', async () => {
    const v = video();
    v.lost.mockImplementation(() => { labels.create('tv', box); });
    labels.setVideo('tv', v);
    await frame();
    labels.destroy('tv');
    await frame();
    expect(labels.list('main').map(l => l.name)).toEqual(['tv']);
    expect(label()).not.toBeNull();
  });
});

describe('a video in a window', () => {
  it('fills the window, follows it to a new element, and is lost with it', () => {
    const windows = new WindowManager();
    windows.open('uw', { title: 'uw' } as Parameters<WindowManager['open']>[1]);
    windows.hide('uw');
    const [first, second] = [document.createElement('div'), document.createElement('div')];
    windows.registerViewport('uw', first);
    const v = video();
    expect(windows.setVideo('uw', v)).toBe(true);
    expect(windows.isVisible('uw')).toBe(true);
    expect(first.contains(v.element)).toBe(true);
    // Docked elsewhere, a window is drawn anew.
    windows.unregister('uw');
    windows.registerViewport('uw', second);
    expect(second.contains(v.element)).toBe(true);
    expect(v.attached).toHaveBeenCalledTimes(2);
    windows.close('uw');
    expect(v.lost).toHaveBeenCalledOnce();
    expect(windows.setVideo('uw', v)).toBe(false);
  });

  it('leaves a window alone that a handler of its end makes again', () => {
    const windows = new WindowManager();
    const open = () => windows.open('uw', { title: 'uw' } as Parameters<WindowManager['open']>[1]);
    const order: string[] = [];
    windows.onWindowClosed = () => { order.push('closed'); };
    open();
    const v = video();
    v.lost.mockImplementation(() => {
      open();
      windows.registerViewport('uw', document.createElement('div'));
      order.push('made again');
    });
    windows.setVideo('uw', v);
    windows.close('uw');
    expect(order).toEqual(['closed', 'made again']);
    const next = video();
    expect(windows.setVideo('uw', next)).toBe(true);
    expect(next.attached).toHaveBeenCalledOnce();
  });
});
