import { createContext, runInContext } from 'node:vm';
import { randomUUID } from 'node:crypto';

// A main world with event targets, focusable shadow children and measured host rows.
// Actual Chromium measures CSS boxes in the browser suite.
export function capsuleWindow(address) {
  const location = new URL(address);
  class Node extends EventTarget {
    constructor() {
      super();
      this.children = [];
      this.attributes = new Map();
      this.style = {};
      this.dataset = {};
      this.hidden = false;
      this.textContent = '';
      this.width = 120;
    }
    get isConnected() { return this === body || Boolean(this.parentElement?.isConnected); }
    get lastElementChild() { return this.children.at(-1); }
    get firstElementChild() { return this.children[0]; }
    get childElementCount() { return this.children.length; }
    get nextElementSibling() {
      const siblings = this.parentElement?.children;
      return siblings?.[siblings.indexOf(this) + 1] ?? null;
    }
    insertBefore(node, next) {
      node.remove();
      this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, node);
      node.parentElement = this;
    }
    appendChild(node) { this.insertBefore(node, null); return node; }
    remove() {
      if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
      this.parentElement = null;
    }
    attachShadow() { return this.shadowRoot = new Node(); }
    set innerHTML(source) {
      this.markup = source;
      for (const match of source.matchAll(/<[\w-]+\b[^<>]*?\bid="([^"]+)"[^<>]*>/g)) {
        const child = this.appendChild(new Node());
        child.id = match[1];
        child.hidden = /\bhidden\b/.test(match[0]);
      }
    }
    getElementById(id) {
      for (const child of this.children) {
        if (child.id === id) return child;
        const found = child.getElementById(id);
        if (found) return found;
      }
      return null;
    }
    querySelector(selector) { return selector.startsWith('#') ? this.getElementById(selector.slice(1)) : null; }
    querySelectorAll() { return []; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    getBoundingClientRect() {
      const width = Math.min(this.width, parseFloat(this.style.maxWidth ?? this.width));
      const left = parseFloat(this.style.left) || 0;
      return { x: left, left, right: left + width, width, top: 4, bottom: 28, height: 24 };
    }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    focus() { if (this.parentElement) this.parentElement.activeElement = this; }
    key(key) { this.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key })); }
  }
  const body = new Node(), bar = body.appendChild(new Node());
  bar.width = 500;
  const peer = bar.appendChild(new Node());
  peer.id = 'agy-codex-bridge-capsule';
  peer.width = 100;
  const document = Object.assign(new EventTarget(), {
    title: 'Fixture - Antigravity', body, createElement: () => new Node(),
    getElementById: id => body.getElementById(id),
    querySelector: s => bar.isConnected && s.includes('title-menu-bar') ? bar : null, querySelectorAll: () => [],
  });
  const intervals = new Map();
  const context = createContext(Object.assign(new EventTarget(), {
    document, location, crypto: { randomUUID }, innerWidth: 800, innerHeight: 600,
    setTimeout, clearTimeout, setInterval(fn, ms) { intervals.set(fn, ms); return fn; }, clearInterval(fn) { intervals.delete(fn); },
    getComputedStyle: node => node.style,
    requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
  }));
  // Use the same global object for the top window and for identifiers such as location.
  runInContext('globalThis.window = globalThis; globalThis.top = globalThis;', context);
  return { context, document, bar, peer, location, intervals,
    evaluate: expression => runInContext(expression, context, { timeout: 1000 }),
    get overlay() { return context.__AGYStepCodeBridgeOverlay; },
    get shadow() { return document.getElementById('agy-stepcode-bridge-capsule')?.shadowRoot; },
  };
}
