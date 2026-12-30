/** A node tree with just what dom.ts `el` and the panel use: append, listeners, properties. */
export class FakeElement {
  readonly children: (FakeElement | string)[] = [];
  readonly attributes: Record<string, string> = {};
  private readonly listeners = new Map<string, ((ev: unknown) => void)[]>();
  textContent = '';
  className = '';
  id = '';
  type = '';
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  title = '';

  constructor(readonly tagName: string) {}

  append(...nodes: (FakeElement | string)[]): void {
    this.children.push(...nodes);
  }
  prepend(...nodes: (FakeElement | string)[]): void {
    this.children.unshift(...nodes);
  }
  replaceChildren(...nodes: (FakeElement | string)[]): void {
    this.children.splice(0, this.children.length, ...nodes);
  }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  fire(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault: () => undefined });
  }
  /** This node and every descendant element. */
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((c) => (typeof c === 'string' ? [] : c.all()))];
  }
  text(): string {
    return `${this.textContent}${this.children.map((c) => (typeof c === 'string' ? c : c.text())).join('')}`;
  }
}

export const fakeDocument = { createElement: (tag: string) => new FakeElement(tag) };
