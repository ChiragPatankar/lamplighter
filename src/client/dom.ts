/** The element with this id, typed; undefined when the page has none. */
export function byId<T extends HTMLElement = HTMLElement>(id: string): T | undefined {
  return (document.getElementById(id) as T | null) ?? undefined;
}

/** A new element with a class and text, both optional. Text is set as text, never parsed as markup. */
export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  if (className) {
    created.className = className;
  }
  if (text !== undefined) {
    created.textContent = text;
  }
  return created;
}

/** The last part of a path: "source/internal/_curry1.js" is "_curry1.js". */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function prefersReducedMotion(): boolean {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}
