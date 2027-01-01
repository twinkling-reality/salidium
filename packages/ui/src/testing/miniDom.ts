import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';

/*
 * The part of a browser that React needs to draw, run effects and pass on a press. The suite runs
 * without a browser, and drawing to a string runs no effect and reads the store only as it began.
 * Whoever mounts here calls `vi.unstubAllGlobals()` after each test.
 */

type Listen = (event: unknown) => void;

interface MiniListener {
  fn: Listen;
  capture: boolean;
}

class MiniDomNode {
  readonly nodeType: number;
  readonly tagName: string;
  readonly nodeName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  childNodes: MiniDomNode[] = [];
  parentNode: MiniDomNode | null = null;
  ownerDocument: unknown = null;
  nodeValue: string | null = null;
  attributes = new Map<string, string>();
  listeners: Record<string, MiniListener[]> = {};
  style: Record<string, unknown> = {
    setProperty(k: string, v: string) {
      (this as Record<string, unknown>)[k] = v;
    },
    removeProperty(k: string) {
      delete (this as Record<string, unknown>)[k];
    },
  };

  constructor(nodeType: number, tagName = '') {
    this.nodeType = nodeType;
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName || (nodeType === 8 ? '#comment' : '#text');
  }

  get firstChild(): MiniDomNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniDomNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? '';
    if (this.nodeType === 8) return '';
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(val: string) {
    if (this.nodeType === 3) {
      this.nodeValue = String(val);
      return;
    }
    this.childNodes = [];
    if (val !== '') {
      const textNode = new MiniDomNode(3);
      textNode.nodeValue = String(val);
      textNode.ownerDocument = this.ownerDocument;
      this.appendChild(textNode);
    }
  }

  appendChild(child: MiniDomNode): MiniDomNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child: MiniDomNode): MiniDomNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore(child: MiniDomNode, ref: MiniDomNode | null): MiniDomNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }

  setAttribute(key: string, value: string): void {
    this.attributes.set(key, String(value));
  }

  setAttributeNS(_ns: string | null, key: string, value: string): void {
    this.attributes.set(key, String(value));
  }

  removeAttribute(key: string): void {
    this.attributes.delete(key);
  }

  getAttribute(key: string): string | null {
    return this.attributes.get(key) ?? null;
  }

  hasAttribute(key: string): boolean {
    return this.attributes.has(key);
  }

  contains(target: MiniDomNode | null): boolean {
    let at: MiniDomNode | null = target;
    while (at) {
      if (at === this) return true;
      at = at.parentNode;
    }
    return false;
  }

  /** React sets the chosen one of a select by these. */
  get options(): MiniDomNode[] {
    return this.findAll((one) => one.tagName === 'OPTION');
  }

  /** What a person has chosen from a list. */
  selectedIndex = -1;

  focus(): void {}

  /** Nothing moves here. */
  getAnimations(): [] {
    return [];
  }

  /** These three find nothing. What depends on a selector is tested in a real browser. */
  querySelector(): null {
    return null;
  }

  querySelectorAll(): [] {
    return [];
  }

  closest(): null {
    return null;
  }

  addEventListener(type: string, fn: (event: unknown) => void, capture?: boolean): void {
    const list = this.listeners[type] ?? [];
    list.push({ fn, capture: Boolean(capture) });
    this.listeners[type] = list;
  }

  removeEventListener(type: string, fn: (event: unknown) => void, capture?: boolean): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter(
      (item) => !(item.fn === fn && item.capture === Boolean(capture)),
    );
  }

  /** `detail` counts the clicks that follow each other fast, as a browser does. */
  dispatchClick(detail = 1): void {
    this.dispatch('click', { detail });
  }

  /** Chooses the one that stands at this place of a list. */
  dispatchChoice(at: number): void {
    this.selectedIndex = at;
    this.dispatch('change', {});
  }

  /** Whether somebody took the key, so that the browser does nothing with it. */
  dispatchKey(key: string, more: { repeat?: boolean; altKey?: boolean } = {}): boolean {
    const event = this.dispatch('keydown', { key, ...more });
    const { defaultView } = this.ownerDocument as { defaultView: { keys: Set<Listen> } };
    for (const listen of defaultView.keys) listen(event);
    return event.defaultPrevented;
  }

  private dispatch(type: string, more: object) {
    const path: MiniDomNode[] = [];
    let cur: MiniDomNode | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentNode;
    }
    const ev = {
      type,
      bubbles: true,
      cancelable: true,
      target: this,
      srcElement: this,
      currentTarget: null as MiniDomNode | null,
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      ...more,
    };
    for (const node of [...path].reverse()) {
      ev.currentTarget = node;
      for (const l of (node.listeners[type] ?? []).filter((x) => x.capture)) l.fn(ev);
    }
    for (const node of path) {
      ev.currentTarget = node;
      for (const l of (node.listeners[type] ?? []).filter((x) => !x.capture)) l.fn(ev);
    }
    return ev;
  }

  findAll(predicate: (node: MiniDomNode) => boolean, acc: MiniDomNode[] = []): MiniDomNode[] {
    if (this.nodeType === 1 && predicate(this)) acc.push(this);
    for (const child of this.childNodes) child.findAll(predicate, acc);
    return acc;
  }

  get innerHTML(): string {
    if (this.nodeType === 3) return escapeHtml(this.nodeValue ?? '');
    if (this.nodeType === 8) return '';
    return this.childNodes.map((c) => c.outerHTML).join('');
  }

  get outerHTML(): string {
    if (this.nodeType === 3) return escapeHtml(this.nodeValue ?? '');
    if (this.nodeType === 8) return '';
    const tag = this.tagName.toLowerCase();
    const attrs = [...this.attributes.entries()]
      .map(([k, v]) => `${k}="${escapeAttr(v)}"`)
      .join(' ');
    const open = attrs ? `<${tag} ${attrs}>` : `<${tag}>`;
    return `${open}${this.innerHTML}</${tag}>`;
  }
}

class MiniIFrameElement extends MiniDomNode {}

function escapeHtml(raw: string): string {
  return raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(raw: string): string {
  return escapeHtml(raw).replaceAll('"', '&quot;');
}

/** Draws an element, runs its effects, and gives what then stands on the page. */
export async function mountWithMiniDom(element: ReactElement) {
  const doc = {
    nodeType: 9,
    documentElement: new MiniDomNode(1, 'html'),
    body: new MiniDomNode(1, 'body'),
    activeElement: null,
    defaultView: null as unknown,
    createElement(tag: string) {
      const n = new MiniDomNode(1, tag);
      n.ownerDocument = doc;
      return n;
    },
    createElementNS(ns: string, tag: string) {
      const n = new MiniDomNode(1, tag);
      n.namespaceURI = ns;
      n.ownerDocument = doc;
      return n;
    },
    createTextNode(text: string) {
      const n = new MiniDomNode(3);
      n.nodeValue = String(text);
      n.ownerDocument = doc;
      return n;
    },
    createComment(text: string) {
      const n = new MiniDomNode(8);
      n.nodeValue = String(text);
      n.ownerDocument = doc;
      return n;
    },
    getElementById(id: string) {
      return doc.body.findAll((el) => el.getAttribute('id') === id)[0] ?? null;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement.ownerDocument = doc;
  doc.body.ownerDocument = doc;

  const keys = new Set<Listen>();
  const moves = new Set<Listen>();
  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    location: { hash: '' },
    HTMLElement: MiniDomNode,
    HTMLIFrameElement: MiniIFrameElement,
    /** Of all that reaches a window it hears only the keys, and that the address changed. */
    keys,
    moves,
    addEventListener(type: string, listen: Listen) {
      if (type === 'keydown') keys.add(listen);
      if (type === 'hashchange') moves.add(listen);
    },
    removeEventListener(_: string, listen: Listen) {
      keys.delete(listen);
      moves.delete(listen);
    },
  };
  doc.defaultView = win;

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', win.navigator);
  vi.stubGlobal('HTMLElement', MiniDomNode);
  vi.stubGlobal('HTMLIFrameElement', MiniIFrameElement);
  // It draws no frames.
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  // Whoever watches the document here only leads the keyboard on, and there is none.
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  await act(async () => {
    root.render(element);
  });

  // The whole body, because a surface that has to clear the toolbar is put there and not in the root.
  return {
    html: () => doc.body.innerHTML,
    findByAttr: (attr: string, value: string) =>
      doc.body.findAll((el) => el.getAttribute(attr) === value)[0],
    /** The first list to choose from. */
    findList: () => doc.body.findAll((el) => el.tagName === 'SELECT')[0],
    findButtonByText: (text: string) =>
      doc.body.findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0],
    findAllByTag: (tag: string) => doc.body.findAll((el) => el.tagName === tag.toUpperCase()),
    /** Draws it once more, with other values. */
    update: async (next: ReactElement) => {
      await act(async () => {
        root.render(next);
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
    },
  };
}
