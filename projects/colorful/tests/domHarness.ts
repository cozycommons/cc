import React from 'react';
import { createRoot, type Root } from 'react-dom/client';

type EventListenerFn = (event: FakeEvent) => void;

export interface FakeEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  target: FakeNode | null;
  currentTarget: FakeNode | null;
  defaultPrevented: boolean;
  cancelBubble: boolean;
  returnValue: unknown;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

function createFakeEvent(type: string, bubbles = true, cancelable = true): FakeEvent {
  const event: FakeEvent = {
    type,
    bubbles,
    cancelable,
    target: null,
    currentTarget: null,
    defaultPrevented: false,
    cancelBubble: false,
    returnValue: true,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      event.cancelBubble = true;
    },
    stopImmediatePropagation() {
      event.cancelBubble = true;
    },
  };
  return event;
}

export class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  readonly childNodes: FakeNode[] = [];
  private readonly listeners = new Map<string, Set<EventListenerFn>>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }

  get isConnected(): boolean {
    if (this.nodeType === 9) return true;
    let cur: FakeNode | null = this.parentNode;
    while (cur) {
      if (cur.nodeType === 9) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.nodeType === 11) {
      for (const grand of Array.from(child.childNodes)) {
        this.appendChild(grand);
      }
      return child;
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.nodeType === 11) {
      for (const grand of Array.from(child.childNodes)) {
        this.insertBefore(grand, ref);
      }
      return child;
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(type: string, listener: EventListenerFn): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListenerFn): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: FakeEvent): boolean {
    if (!event.target) event.target = this;
    const path: FakeNode[] = [this];
    let cur: FakeNode | null = this.parentNode;
    while (cur) {
      path.push(cur);
      cur = cur.parentNode;
    }
    for (const node of path) {
      event.currentTarget = node;
      const set = node.listeners.get(event.type);
      if (set) {
        for (const fn of Array.from(set)) {
          fn.call(node, event);
        }
      }
      if (!event.bubbles || event.cancelBubble) break;
    }
    return !event.defaultPrevented;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(value: string) {
    for (const child of Array.from(this.childNodes)) {
      this.removeChild(child);
    }
    if (value && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }
}

export class FakeText extends FakeNode {
  private _data: string;

  constructor(data: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this._data = data;
  }

  get nodeValue(): string {
    return this._data;
  }

  set nodeValue(value: string) {
    this._data = value ?? '';
  }

  get data(): string {
    return this._data;
  }

  set data(value: string) {
    this._data = value ?? '';
  }

  override get textContent(): string {
    return this._data;
  }

  override set textContent(value: string) {
    this._data = value ?? '';
  }
}

export class FakeComment extends FakeNode {
  data: string;

  constructor(data: string, ownerDocument: FakeDocument) {
    super(8, '#comment', ownerDocument);
    this.data = data;
  }

  override get textContent(): string {
    return '';
  }
}

export class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  value = '';
  defaultValue = '';
  checked = false;
  defaultChecked = false;
  disabled = false;
  type = '';
  htmlFor = '';
  name = '';
  multiple = false;
  selected = false;
  readOnly = false;
  tabIndex = 0;

  constructor(tagName: string, ownerDocument: FakeDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    const upper = tagName.toUpperCase();
    super(1, upper, ownerDocument);
    this.tagName = upper;
    this.namespaceURI = namespaceURI;
  }

  get id(): string {
    return this.attributes.get('id') ?? '';
  }

  set id(v: string) {
    this.setAttribute('id', v);
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(v: string) {
    this.setAttribute('class', v);
  }

  get innerHTML(): string {
    return this.textContent;
  }

  get options(): FakeElement[] {
    return this.queryAll((el) => el.tagName === 'OPTION');
  }

  get selectedIndex(): number {
    return this.options.findIndex((opt) => opt.selected);
  }

  set selectedIndex(idx: number) {
    this.options.forEach((opt, i) => {
      opt.selected = i === idx;
    });
  }

  closest(selector: string): FakeElement | null {
    const tag = selector.toUpperCase();
    if (this.tagName === tag) return this;
    let cur: FakeElement | null = this.parentElement;
    while (cur) {
      if (cur.tagName === tag) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  set innerHTML(value: string) {
    for (const child of Array.from(this.childNodes)) {
      this.removeChild(child);
    }
    if (value && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = str;
    if (name === 'type') this.type = str;
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }

  focus(): void {}
  blur(): void {}

  getContext(): null {
    return null;
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(createFakeEvent('click', true, true));
  }

  queryAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (predicate(child)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
}

export class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  defaultView: Record<string, unknown> | null = null;
  activeElement: FakeElement | null = null;

  constructor() {
    super(9, '#document', null);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(String(text), this);
  }

  createComment(text: string): FakeComment {
    return new FakeComment(String(text), this);
  }

  createDocumentFragment(): FakeNode {
    return new FakeNode(11, '#document-fragment', this);
  }
}

export interface MountedHarness {
  readonly document: FakeDocument;
  readonly container: FakeElement;
  readonly window: Record<string, unknown>;
  readonly localStorage: Storage;
  render(element: React.ReactElement): Promise<void>;
  clickButton(labelMatch: string | RegExp): Promise<FakeElement>;
  findButtons(labelMatch?: string | RegExp): FakeElement[];
  findByTag(tagName: string): FakeElement[];
  findAlerts(): FakeElement[];
  unmount(): Promise<void>;
}

export function createDomHarness(options?: {
  readonly confirmResult?: boolean;
  readonly bluetooth?: unknown;
}): MountedHarness {
  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    localStorage: (globalThis as Record<string, unknown>).localStorage,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLFieldSetElement: (globalThis as Record<string, unknown>).HTMLFieldSetElement,
    Node: (globalThis as Record<string, unknown>).Node,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  const doc = new FakeDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const storageMap = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return storageMap.size;
    },
    clear() {
      storageMap.clear();
    },
    getItem(key: string) {
      return storageMap.get(key) ?? null;
    },
    key(index: number) {
      return [...storageMap.keys()][index] ?? null;
    },
    removeItem(key: string) {
      storageMap.delete(key);
    },
    setItem(key: string, value: string) {
      storageMap.set(key, String(value));
    },
  };

  const winListeners = new Map<string, Set<EventListenerFn>>();
  const fakeWindow: Record<string, unknown> = {
    document: doc,
    localStorage: storage,
    confirm: () => options?.confirmResult ?? true,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    addEventListener(type: string, fn: EventListenerFn) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListenerFn) {
      winListeners.get(type)?.delete(fn);
    },
    Node: FakeNode,
    HTMLElement: FakeElement,
    Element: FakeElement,
    SVGElement: FakeElement,
    HTMLIFrameElement: class FakeIFrameElement {},
    HTMLFieldSetElement: class FakeFieldSetElement {},
    event: undefined,
  };
  doc.defaultView = fakeWindow;

  const fakeNavigator: Record<string, unknown> = {
    userAgent: 'node-test',
    clipboard: { writeText: async () => {} },
  };
  if (options && 'bluetooth' in options) {
    fakeNavigator.bluetooth = options.bluetooth;
  }

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).window = fakeWindow;
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).localStorage = storage;
  (globalThis as Record<string, unknown>).Node = FakeNode;
  (globalThis as Record<string, unknown>).HTMLElement = FakeElement;
  (globalThis as Record<string, unknown>).HTMLFieldSetElement = fakeWindow.HTMLFieldSetElement;
  Object.defineProperty(globalThis, 'navigator', {
    value: fakeNavigator,
    configurable: true,
    writable: true,
  });

  let root: Root | null = null;

  const matchesLabel = (text: string, matcher?: string | RegExp): boolean => {
    if (!matcher) return true;
    return typeof matcher === 'string' ? text.includes(matcher) : matcher.test(text);
  };

  return {
    document: doc,
    container,
    window: fakeWindow,
    localStorage: storage,
    async render(element: React.ReactElement) {
      if (!root) {
        root = createRoot(container as unknown as Element);
      }
      await React.act(async () => {
        root!.render(element);
      });
    },
    findButtons(labelMatch?: string | RegExp) {
      return container.queryAll(
        (el) => el.tagName === 'BUTTON' && matchesLabel(el.textContent, labelMatch),
      );
    },
    findByTag(tagName: string) {
      const upper = tagName.toUpperCase();
      return container.queryAll((el) => el.tagName === upper);
    },
    findAlerts() {
      return container.queryAll(
        (el) => el.getAttribute('role') === 'alert' || el.getAttribute('role') === 'status',
      );
    },
    async clickButton(labelMatch: string | RegExp) {
      const btn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && matchesLabel(el.textContent, labelMatch),
      )[0];
      if (!btn) {
        const available = container
          .queryAll((el) => el.tagName === 'BUTTON')
          .map((b) => b.textContent.trim());
        throw new Error(
          `Button matching ${String(labelMatch)} not found. Available: ${JSON.stringify(available)}`,
        );
      }
      await React.act(async () => {
        btn.click();
        await Promise.resolve();
      });
      return btn;
    },
    async unmount() {
      if (root) {
        const activeRoot = root;
        root = null;
        await React.act(async () => {
          activeRoot.unmount();
        });
      }
      (globalThis as Record<string, unknown>).window = prevGlobals.window;
      (globalThis as Record<string, unknown>).document = prevGlobals.document;
      (globalThis as Record<string, unknown>).localStorage = prevGlobals.localStorage;
      (globalThis as Record<string, unknown>).Node = prevGlobals.Node;
      (globalThis as Record<string, unknown>).HTMLElement = prevGlobals.HTMLElement;
      (globalThis as Record<string, unknown>).HTMLFieldSetElement = prevGlobals.HTMLFieldSetElement;
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
        prevGlobals.IS_REACT_ACT_ENVIRONMENT;
      if (prevGlobals.navigator) {
        Object.defineProperty(globalThis, 'navigator', prevGlobals.navigator);
      }
    },
  };
}
