import { createContext, runInContext } from 'node:vm';
import { randomUUID } from 'node:crypto';

// A main world with event targets, focusable shadow children and measured host rows.
// Actual Chromium measures CSS boxes in the browser suite.
export function capsuleWindow(address, { titlebar = false, titlebarOnly = false, hasSidecar = false } = {}) {
  const location = new URL(address);
  const hostFlags = { hasSidecar };
  class Node extends EventTarget {
    constructor() {
      super();
      this.children = [];
      this.attributes = new Map();
      this.style = {};
      this.dataset = {};
      this.hidden = false;
      this.textContent = '';
      this.className = '';
      this.classList = {
        contains: token => this.className.split(/\s+/).includes(token),
        add: token => { if (!this.classList.contains(token)) this.className = [this.className, token].filter(Boolean).join(' '); },
        remove: token => { this.className = this.className.split(/\s+/).filter(value => value && value !== token).join(' '); },
      };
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
    querySelector(selector) {
      if (selector.startsWith('#')) return this.getElementById(selector.slice(1));
      if (selector.includes('div.shrink-0')) return this.children.find(child => child.classList.contains('shrink-0')) || null;
      return null;
    }
    querySelectorAll() { return []; }
    matches(selector) {
      return String(selector).split(',').some(part => {
        const value = part.trim();
        if (value.includes('[class*="@container/titlebar"]')) return this.className.includes('@container/titlebar');
        if (value.includes('[data-testid="title-menu-bar"]')) return this.attributes.get('data-testid') === 'title-menu-bar';
        if (value === 'header') return this.tagName === 'HEADER';
        if (value.startsWith('.')) return this.classList.contains(value.slice(1));
        if (value.startsWith('#')) return this.id === value.slice(1);
        return false;
      });
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    getBoundingClientRect() {
      const parsedMax = parseFloat(this.style.maxWidth);
      const width = Number.isFinite(parsedMax) ? Math.min(this.width, parsedMax) : this.width;
      const left = parseFloat(this.style.left) || 0;
      return { x: left, left, right: left + width, width, top: 4, bottom: 28, height: 24 };
    }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    focus() { if (this.parentElement) this.parentElement.activeElement = this; }
    key(key) { this.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key })); }
  }
  const body = new Node();
  let bar, title, group;
  const peer = new Node();
  peer.id = 'agy-codex-bridge-capsule';
  peer.width = 100;
  if (titlebar || titlebarOnly) {
    title = body.appendChild(new Node());
    title.className = '@container/titlebar';
    if (!titlebarOnly) title.setAttribute('data-testid', 'overview-panel-host');
    title.width = 520;
    if (!titlebarOnly) {
      const brand = title.appendChild(new Node());
      brand.width = 180;
    }
    group = title.appendChild(new Node());
    group.className = 'shrink-0';
    group.width = 24;
    group.appendChild(peer);
  } else {
    bar = body.appendChild(new Node());
    bar.width = 500;
    bar.appendChild(peer);
  }
  const document = Object.assign(new EventTarget(), {
    title: 'Fixture - Antigravity', body,
    hasFocus: () => Boolean(hostFlags.focused),
    createElement: tag => { const node = new Node(); node.tagName = String(tag).toUpperCase(); return node; },
    getElementById: id => body.getElementById(id),
    querySelector: selector => {
      if (selector.includes('side-panel-sash') && hostFlags.hasSidecar) return body;
      if (selector.includes('@container/titlebar') && title?.isConnected) return title;
      if (selector.includes('overview-panel-host') && title?.isConnected && !titlebarOnly) return title;
      if (selector.includes('title-menu-bar') && bar?.isConnected) return bar;
      return selector.startsWith('#') ? body.getElementById(selector.slice(1)) : null;
    },
    querySelectorAll: () => [],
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
  return { context, document, bar, title, group, peer, location, intervals, hostFlags,
    evaluate: expression => runInContext(expression, context, { timeout: 1000 }),
    get overlay() { return context.__AGYStepCodeBridgeOverlay; },
    get shadow() { return document.getElementById('agy-stepcode-bridge-capsule')?.shadowRoot; },
  };
}
