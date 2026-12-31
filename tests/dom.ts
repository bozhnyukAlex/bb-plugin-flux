// Minimal DOM shim for rendering a few hooks/components in unit tests without
// adding a browser or DOM dependency. It supports the basic element, text,
// attribute, event bubbling and selector operations React DOM needs.

export class DomNode {
  nodeType: number;
  nodeName: string;
  parentNode: DomNode | null = null;
  childNodes: DomNode[] = [];
  ownerDocument: DomDocument;
  listeners = new Map<string, Set<(event: DomEvent) => void>>();
  constructor(nodeType: number, nodeName: string, document: DomDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = document;
  }
  get firstChild(): DomNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): DomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): DomNode | null {
    const parent = this.parentNode;
    if (!parent) return null;
    const index = parent.childNodes.indexOf(this);
    return parent.childNodes[index + 1] ?? null;
  }
  get previousSibling(): DomNode | null {
    const parent = this.parentNode;
    if (!parent) return null;
    const index = parent.childNodes.indexOf(this);
    return parent.childNodes[index - 1] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  }
  appendChild<T extends DomNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends DomNode>(child: T, reference: DomNode | null): T {
    if (!reference) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = this.childNodes.indexOf(reference);
    if (index < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(index, 0, child);
    return child;
  }
  removeChild<T extends DomNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }
  contains(other: DomNode | null): boolean {
    let current = other;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }
  addEventListener(
    type: string,
    listener: (event: DomEvent) => void,
    options?: { once?: boolean },
  ) {
    const listeners = this.listeners.get(type) ?? new Set();
    if (options?.once) {
      const once = (event: DomEvent) => {
        this.removeEventListener(type, once);
        listener(event);
      };
      listeners.add(once);
    } else listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type: string, listener: (event: DomEvent) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: DomEvent): boolean {
    event.target ??= this;
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- ancestor walk starts at this node
    let node: DomNode | null = this;
    while (node) {
      event.currentTarget = node;
      for (const listener of [...(node.listeners.get(event.type) ?? [])])
        listener(event);
      if (event.cancelBubble) break;
      node = node.parentNode;
    }
    return !event.defaultPrevented;
  }
}

export class DomText extends DomNode {
  nodeValue: string;
  constructor(text: string, document: DomDocument) {
    super(3, "#text", document);
    this.nodeValue = text;
  }
  get textContent(): string {
    return this.nodeValue;
  }
  set textContent(value: string) {
    this.nodeValue = value;
  }
  get data(): string {
    return this.nodeValue;
  }
  set data(value: string) {
    this.nodeValue = value;
  }
  get length(): number {
    return this.nodeValue.length;
  }
}

export class DomElement extends DomNode {
  tagName: string;
  namespaceURI: string | null;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = "";
  disabled = false;
  checked = false;
  tabIndex = 0;
  constructor(tag: string, document: DomDocument, namespace: string | null) {
    super(1, tag.toUpperCase(), document);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = namespace;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === "style") {
      for (const part of String(value).split(";")) {
        const [key, item] = part.split(":");
        if (key && item) this.style[key.trim()] = item.trim();
      }
    }
    if (name.startsWith("on")) {
      (this as unknown as Record<string, string>)[name.toLowerCase()] = value;
    }
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(value: string) {
    this.attributes.set("class", value);
  }
  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(value: string) {
    this.attributes.set("id", value);
  }
  get innerHTML(): string {
    return this.textContent;
  }
  set innerHTML(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  }
  get children(): DomElement[] {
    return this.childNodes.filter(
      (child): child is DomElement => child instanceof DomElement,
    );
  }
  get childElementCount(): number {
    return this.children.length;
  }
  get options(): DomElement[] {
    return this.children.filter((child) => child.tagName === "OPTION");
  }
  private walk(visit: (element: DomElement) => boolean): DomElement | null {
    for (const child of this.childNodes) {
      if (child instanceof DomElement) {
        if (visit(child)) return child;
        const nested = child.walk(visit);
        if (nested) return nested;
      }
    }
    return null;
  }
  matches(selector: string): boolean {
    const first = selector.split(",")[0].trim();
    if (first.startsWith("."))
      return this.className.split(/\s+/).includes(first.slice(1));
    if (first.startsWith("#")) return this.id === first.slice(1);
    if (first.includes("[")) {
      const name = first.slice(first.indexOf("[") + 1, first.indexOf("]"));
      const [key, raw] = name.split("=");
      if (raw === undefined) return this.attributes.has(key);
      return this.attributes.get(key) === raw.replace(/^["']|["']$/g, "");
    }
    return this.tagName === first.toUpperCase();
  }
  querySelector(selector: string): DomElement | null {
    return this.walk((element) => element.matches(selector));
  }
  querySelectorAll(selector: string): DomElement[] {
    const result: DomElement[] = [];
    const visit = (element: DomElement) => {
      for (const child of element.childNodes)
        if (child instanceof DomElement) {
          if (child.matches(selector)) result.push(child);
          visit(child);
        }
    };
    visit(this);
    return result;
  }
  closest(selector: string): DomElement | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- ancestor walk starts at this element
    let element: DomElement | null = this;
    while (element) {
      if (element.matches(selector)) return element;
      element = element.parentNode as DomElement | null;
    }
    return null;
  }
  getContext() {
    const gradient = { addColorStop() {} };
    return {
      createLinearGradient: () => gradient,
      clearRect() {},
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      stroke() {},
      globalCompositeOperation: "source-over",
      globalAlpha: 1,
      lineWidth: 1,
      strokeStyle: "",
    };
  }
  focus() {}
  blur() {}
  pauseAnimations() {}
  unpauseAnimations() {}
  showModal() {
    this.setAttribute("open", "");
  }
  close() {
    this.removeAttribute("open");
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  getBoundingClientRect() {
    return {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      toJSON() {
        return {};
      },
    };
  }
}

export type DomEvent = {
  type: string;
  bubbles: boolean;
  cancelBubble: boolean;
  defaultPrevented: boolean;
  target?: unknown;
  currentTarget?: unknown;
  preventDefault(): void;
  stopPropagation(): void;
  nativeEvent?: DomEvent;
};

class SimpleEvent implements DomEvent {
  bubbles = true;
  cancelBubble = false;
  defaultPrevented = false;
  target?: unknown;
  currentTarget?: unknown;
  nativeEvent?: DomEvent;
  constructor(readonly type: string) {}
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.cancelBubble = true;
  }
}

export class DomDocument extends DomNode {
  documentElement: DomElement;
  body: DomElement;
  activeElement: DomElement;
  defaultView: unknown;
  hidden = false;
  visibilityState = "visible";
  constructor() {
    super(9, "#document", null as unknown as DomDocument);
    this.ownerDocument = this;
    this.documentElement = new DomElement("html", this, null);
    this.body = new DomElement("body", this, null);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  createElement(tag: string) {
    return new DomElement(tag, this, null);
  }
  createElementNS(namespace: string | null, tag: string) {
    return new DomElement(tag, this, namespace);
  }
  createTextNode(text: string) {
    return new DomText(text, this);
  }
  createComment(text: string) {
    return new DomText(text, this);
  }
  querySelector(selector: string) {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string) {
    return this.documentElement.querySelectorAll(selector);
  }
  getElementById(id: string) {
    return this.querySelector("#" + id);
  }
}

class MemoryStorage {
  private data = new Map<string, string>();
  get length() {
    return this.data.size;
  }
  key(index: number) {
    return Array.from(this.data.keys())[index] ?? null;
  }
  getItem(key: string) {
    return this.data.has(key) ? this.data.get(key)! : null;
  }
  setItem(key: string, value: string) {
    this.data.set(String(key), String(value));
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
  clear() {
    this.data.clear();
  }
}

export function installDom() {
  const document = new DomDocument();
  const window = {
    document,
    localStorage: new MemoryStorage(),
    navigator: { userAgent: "node", platform: "Linux" },
    location: { href: "http://localhost/" },
    addEventListener(
      type: string,
      listener: (event: DomEvent) => void,
      options?: { once?: boolean },
    ) {
      document.addEventListener(type, listener, options);
    },
    removeEventListener(type: string, listener: (event: DomEvent) => void) {
      document.removeEventListener(type, listener);
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(0), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
    HTMLElement: DomElement,
    HTMLIFrameElement: class {},
    Element: DomElement,
    Node: DomNode,
    Text: DomText,
    Event: SimpleEvent,
    matchMedia: () => ({ matches: true }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  document.defaultView = window;
  const setGlobal = (key: string, value: unknown) => {
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  };
  setGlobal("window", window);
  setGlobal("document", document);
  setGlobal("navigator", window.navigator);
  setGlobal("HTMLElement", DomElement);
  setGlobal("Element", DomElement);
  setGlobal("Node", DomNode);
  setGlobal("Text", DomText);
  setGlobal("Event", SimpleEvent);
  setGlobal("MutationObserver", window.MutationObserver);
  setGlobal("requestAnimationFrame", window.requestAnimationFrame);
  setGlobal("cancelAnimationFrame", window.cancelAnimationFrame);
  setGlobal("getComputedStyle", window.getComputedStyle);
  setGlobal("matchMedia", window.matchMedia);
  setGlobal("location", window.location);
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { document, window, Event: SimpleEvent };
}
