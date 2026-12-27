export class TAbstractFile {
  path: string;

  constructor(path: string = "") {
    this.path = path;
  }
}

export class TFile extends TAbstractFile {
  extension: string;
  stat: { size: number; mtime: number };

  constructor(path: string, bytes: Uint8Array = new Uint8Array()) {
    super(path);
    this.extension = path.includes(".") ? path.split(".").pop()?.toLowerCase() ?? "" : "";
    this.stat = { size: bytes.byteLength, mtime: Date.now() };
  }
}

export class TFolder extends TAbstractFile {}

export class Notice {
  static messages: string[] = [];
  static last: Notice | undefined;
  messageEl = new ElementStub();
  hidden = false;

  constructor(message: string) {
    Notice.messages.push(message);
    Notice.last = this;
  }

  hide() { this.hidden = true; }
}

export const modalEvents: string[] = [];
export const modalButtons: Array<{ text: string; click: () => void }> = [];
export function resetModalTestState() {
  modalEvents.length = 0;
  modalButtons.length = 0;
}

export class ElementStub {
  text = "";
  title = "";
  disabled = false;
  onclick?: () => void;
  onpointerdown?: (event: PointerEvent) => void;
  onpointermove?: (event: PointerEvent) => void;
  onpointerup?: (event: PointerEvent) => void;
  onpointercancel?: (event: PointerEvent) => void;
  offsetWidth = 120;
  style: Record<string, string> = {};
  children: ElementStub[] = [];
  attributes: Record<string, string> = {};
  classes = new Set<string>();
  private parent?: ElementStub;
  private readonly root: { mutations: number };
  private ownMutations = 0;

  constructor(root?: { mutations: number }, parent?: ElementStub) {
    this.root = root ?? { mutations: 0 };
    this.parent = parent;
  }

  get mutationCount(): number { return this.root.mutations; }
  get ownMutationCount(): number { return this.ownMutations; }

  private mutate(): void { this.root.mutations++; this.ownMutations++; }

  setText(text: string) {
    this.text = text;
    this.mutate();
  }

  createEl(tag: string, options?: { text?: string; cls?: string; attr?: Record<string, string> }) {
    const child = new ElementStub(this.root, this);
    this.children.push(child);
    this.mutate();
    if (options?.text) child.setText(options.text);
    if (options?.cls) child.addClass(options.cls);
    for (const [name, value] of Object.entries(options?.attr ?? {})) child.setAttribute(name, value);
    if (tag === "button") modalButtons.push({ text: options?.text ?? "", click: () => child.onclick?.() });
    return child;
  }

  createDiv(options?: string | { text?: string; cls?: string }) {
    return this.createEl("div", typeof options === "string" ? { cls: options } : options);
  }

  empty() {
    this.children = [];
    this.text = "";
    this.mutate();
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = undefined;
    this.mutate();
  }

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
    if (name === "title") this.title = value;
    this.mutate();
  }

  addClass(className: string) {
    for (const name of className.split(/\s+/u).filter(Boolean)) this.classes.add(name);
    this.mutate();
  }

  removeClass(className: string) {
    this.classes.delete(className);
    this.mutate();
  }

  flattenText(): string {
    return [this.text, ...this.children.map(child => child.flattenText())].filter(Boolean).join(" ");
  }

  findByText(text: string): ElementStub | undefined {
    if (this.text === text) return this;
    for (const child of this.children) {
      const found = child.findByText(text);
      if (found) return found;
    }
    return undefined;
  }

  findByClass(className: string): ElementStub | undefined {
    if (this.classes.has(className)) return this;
    for (const child of this.children) {
      const found = child.findByClass(className);
      if (found) return found;
    }
    return undefined;
  }

  findByAttribute(name: string, value: string): ElementStub | undefined {
    if (this.attributes[name] === value) return this;
    for (const child of this.children) {
      const found = child.findByAttribute(name, value);
      if (found) return found;
    }
    return undefined;
  }

  getBoundingClientRect() { return { left: 0, width: 300 }; }
  readonly listeners = new Map<string, () => void>();
  addEventListener(type: string, listener: unknown) { this.listeners.set(type, listener as () => void); }
  setPointerCapture(_pointerId: number) {}
  releasePointerCapture(_pointerId: number) {}
}

export class Modal {
  static lastCreated: Modal | undefined;
  titleEl = new ElementStub();
  contentEl = new ElementStub();
  app: unknown;

  constructor(app: unknown) {
    this.app = app;
    Modal.lastCreated = this;
    modalEvents.push("construct");
  }

  onClose(): void {}
  open() { modalEvents.push("open"); }
  close() { modalEvents.push("close"); this.onClose(); }
}

export class WorkspaceLeaf {
  app: unknown;
  constructor(app: unknown = { workspace: { getActiveFile: () => null } }) { this.app = app; }
}

export class ItemView {
  app: any;
  contentEl = new ElementStub();
  constructor(public readonly leaf: WorkspaceLeaf) { this.app = leaf.app; }
}

export class Plugin {}
export class PluginSettingTab {
  app: unknown;
  plugin: unknown;
  containerEl = new ElementStub();

  constructor(app: unknown, plugin: unknown) {
    this.app = app;
    this.plugin = plugin;
  }
}

export const settingSliderControls: Array<{
  min: number; max: number; step: number; value: number;
  change?: (value: number) => void;
}> = [];

export class Setting {
  constructor(private readonly container: ElementStub) {}
  setName(name: string) { this.container.createEl("span", { text: name }); return this; }
  setDesc(desc: string) { this.container.createEl("span", { text: desc }); return this; }
  setHeading() { return this; }
  setClass(_className: string) { return this; }
  addToggle(_cb: unknown) { return this; }
  addText(_cb: unknown) { return this; }
  addTextArea(_cb: unknown) { return this; }
  addDropdown(_cb: unknown) { return this; }
  addButton(cb: (button: {
    setButtonText(text: string): unknown;
    setDisabled(disabled: boolean): unknown;
    setWarning(): unknown;
    setCta(): unknown;
    setTooltip(text: string): unknown;
    setIcon(icon: string): unknown;
    onClick(handler: () => void): unknown;
  }) => void) {
    // Mirror the interactive text, disabled state and onClick of Obsidian's
    // Setting button. Use a span to keep unrelated modalButtons fixture
    // tracking reserved for the modal's own native buttons.
    const target = this.container.createEl("span");
    const button = {
      setButtonText(text: string) { target.setText(text); return this; },
      setDisabled(disabled: boolean) { target.disabled = disabled; return this; },
      setWarning() { return this; },
      setCta() { return this; },
      setTooltip(_text: string) { return this; },
      setIcon(_icon: string) { return this; },
      onClick(handler: () => void) { target.onclick = handler; return this; },
    };
    cb(button);
    return this;
  }
  addSlider(cb: (slider: {
    setLimits(min: number, max: number, step: number): unknown;
    setValue(value: number): unknown;
    setDynamicTooltip(): unknown;
    onChange(handler: (value: number) => void): unknown;
  }) => void) {
    const state: typeof settingSliderControls[number] = { min: 0, max: 0, step: 1, value: 0 };
    settingSliderControls.push(state);
    const slider = {
      setLimits(min: number, max: number, step: number) {
        state.min = min; state.max = max; state.step = step; return this;
      },
      setValue(value: number) { state.value = value; return this; },
      setDynamicTooltip() { return this; },
      onChange(handler: (value: number) => void) { state.change = handler; return this; },
    };
    cb(slider);
    return this;
  }
}

export const Platform = { isDesktopApp: true, isMacOS: false };
export function setIcon(_el: unknown, _icon: string) {}
let requestUrlHandler: ((options: unknown) => Promise<unknown>) | null = null;
export function setRequestUrlHandler(handler: ((options: unknown) => Promise<unknown>) | null) {
  requestUrlHandler = handler;
}
export async function requestUrl(options: unknown): Promise<unknown> {
  if (requestUrlHandler) return requestUrlHandler(options);
  throw new Error("requestUrl is not implemented in tests");
}
export const moment = (value: number) => ({ format: (_format: string) => String(value) });
