import * as React from 'react'

// DSH 0.3's client primitives ship their source as classic-runtime TSX. Tests
// import that source directly (their built /client entry needs the browser
// module loader), so expose React where the transpiled source expects it.
;(globalThis as unknown as { React?: unknown }).React ??= React

// jsdom has no layout engine. DSH 0.3 tooltips disable themselves without a
// ResizeObserver, so provide the minimal measurement callback the client suite
// already uses elsewhere.
globalThis.ResizeObserver ??= class {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element): void {
    this.callback([{ target, borderBoxSize: [{ inlineSize: 0, blockSize: 0 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
  }
  unobserve(): void {}
  disconnect(): void {}
} as unknown as typeof ResizeObserver
