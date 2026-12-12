import { App, Modal, Notice, Plugin, PluginSettingTab, Setting, debounce, setIcon, TFile, TFolder, normalizePath } from "obsidian";
import {
  breadcrumbChain,
  childFolderPagePath,
  childNotePath,
  childrenOf,
  folderOf,
  folderPageTemplate,
  isFolderPage,
  noteTemplate,
  filterChildren,
  applyOrder,
  moveInOrder,
  orderFromChildren,
  pageAddress,
  pageConversionTarget,
  pageFolderOf,
  type PageLayout,
  stemOf,
  pageToOpenForFolder,
  parentPageOf,
  pathCandidates,
  splitPath,
} from "./pages.ts";
import type { ChildEntry, VaultEntry } from "./pages.ts";

const BLOCK_LANGUAGE = "kantan-pages";

class NameModal extends Modal {
  private value = "";
  private readonly onSubmit: (name: string) => void;
  private readonly title: string;
  private readonly placeholder: string;

  constructor(app: App, title: string, placeholder: string, onSubmit: (name: string) => void) {
    super(app);
    this.title = title;
    this.placeholder = placeholder;
    this.onSubmit = onSubmit;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: this.title });
    const input = contentEl.createEl("input", { type: "text" });
    input.placeholder = this.placeholder;
    input.style.width = "100%";
    input.addEventListener("input", () => {
      this.value = input.value;
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        this.submit();
      }
    });
    window.setTimeout(() => input.focus(), 0);
    new Setting(contentEl).addButton((button) =>
      button.setButtonText("作成").setCta().onClick(() => this.submit()),
    );
  }

  private submit(): void {
    this.close();
    this.onSubmit(this.value);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

interface PagesData {
  /** Folder path -> child paths, in the order the user arranged. */
  order: Record<string, string[]>;
  /** Where a folder's page lives: inside the folder, or next to it. */
  pageLayout: PageLayout;
  /** Page path -> emoji. Works for Markdown and HTML pages alike. */
  icons: Record<string, string>;
}

export default class KantanPagesPlugin extends Plugin {
  private data: PagesData = { order: {}, pageLayout: "inside", icons: {} };

  override async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<PagesData> | null;
    this.data = {
      order: saved?.order ?? {},
      pageLayout: saved?.pageLayout === "sibling" ? "sibling" : "inside",
      icons: saved?.icons ?? {},
    };
    this.registerObsidianProtocolHandler("kantan-pages", (params) => {
      const target = params.path ?? params.page ?? "";
      void this.openByPath(target);
    });

    this.addCommand({
      id: "open-by-path",
      name: "パスを指定してページを開く",
      callback: () => {
        new NameModal(this.app, "パスで開く", "例: プロジェクトA/タスク", (value) => {
          void this.openByPath(value);
        }).open();
      },
    });

    this.addCommand({
      id: "copy-path",
      name: "このページのパスをコピー",
      checkCallback: (checking) => {
        const file = this.activeFile();
        if (!file) return false;
        if (checking) return true;
        void navigator.clipboard.writeText(pageAddress(file.path));
        new Notice(`コピーしました: ${pageAddress(file.path)}`);
        return true;
      },
    });

    this.addCommand({
      id: "page-info",
      name: "このページの情報（親子・アイコン）",
      checkCallback: (checking) => {
        const file = this.activeFile();
        if (!file) return false;
        if (checking) return true;
        void this.openPageInfo(file.path);
        return true;
      },
    });

    this.addCommand({
      id: "set-icon",
      name: "このページのアイコンを設定",
      checkCallback: (checking) => {
        const file = this.activeFile();
        if (!file) return false;
        if (checking) return true;
        new IconPickerModal(this.app, this.iconOf(file.path) ?? "", async (emoji) => {
          await this.setIcon(file.path, emoji);
        }).open();
        return true;
      },
    });

    this.addCommand({
      id: "convert-to-page",
      name: "このノートをページにする（同名フォルダを作る）",
      checkCallback: (checking) => {
        const file = this.activeFile();
        if (!file || pageConversionTarget(file.path, (target) => this.exists(target)) === null) return false;
        if (checking) return true;
        void this.convertToPage(file);
        return true;
      },
    });

    this.addSettingTab(new KantanPagesSettingTab(this.app, this));

    this.registerMarkdownCodeBlockProcessor(BLOCK_LANGUAGE, (_source, el, ctx) => {
      const path = ctx.sourcePath;
      if (!path) return;
      this.renderBlock(el, path);
    });

    this.addCommand({
      id: "create-folder-page",
      name: "フォルダページを作成",
      callback: () => this.promptFolderPage(""),
    });

    this.addCommand({
      id: "create-child-page",
      name: "このページに子ページ（フォルダ）を作成",
      checkCallback: (checking) => {
        const path = this.activeFilePath();
        if (!path) return false;
        if (checking) return true;
        this.promptFolderPage(this.childFolderFor(path));
        return true;
      },
    });

    this.addCommand({
      id: "create-child-note",
      name: "このページに子ノートを作成",
      checkCallback: (checking) => {
        const path = this.activeFilePath();
        if (!path) return false;
        if (checking) return true;
        this.promptChildNote(this.childFolderFor(path));
        return true;
      },
    });

    this.addCommand({
      id: "insert-block",
      name: "このノートに子ページ区画を追加",
      checkCallback: (checking) => {
        const file = this.activeFile();
        if (!file) return false;
        if (checking) return true;
        void this.insertBlock(file);
        return true;
      },
    });

    this.addRibbonIcon("folder-tree", "かんたんページ: フォルダページを作成", () => this.promptFolderPage(""));

    // Make a folder behave like a note: clicking it opens its page, and the
    // page itself is hidden from inside the folder so it is not listed twice.
    this.registerDomEvent(document, "click", (event) => this.onExplorerClick(event), true);
    // Re-draw the page blocks of open notes when the vault changes, so a new
    // child shows up without reopening the note.
    const refreshBlocks = debounce(() => this.refreshBlocks(), 400, true);
    this.registerEvent(this.app.vault.on("create", () => refreshBlocks()));
    this.registerEvent(this.app.vault.on("delete", () => refreshBlocks()));
    this.registerEvent(this.app.vault.on("rename", () => refreshBlocks()));

    this.app.workspace.onLayoutReady(() => this.decorateExplorer());
    const redecorate = debounce(() => this.decorateExplorer(), 250, true);
    this.registerEvent(this.app.vault.on("create", () => redecorate()));
    this.registerEvent(this.app.vault.on("delete", () => redecorate()));
    this.registerEvent(this.app.vault.on("rename", () => redecorate()));
    this.registerEvent(this.app.workspace.on("layout-change", () => redecorate()));
    // Folders are expanded lazily, so new rows appear without any vault event.
    this.app.workspace.onLayoutReady(() => {
      const container = document.querySelector(".nav-files-container");
      if (!container) return;
      const observer = new MutationObserver(() => redecorate());
      observer.observe(container, { childList: true, subtree: true });
      this.register(() => observer.disconnect());
    });
  }

  /** Opens the folder's own page when the folder row is clicked. */
  private onExplorerClick(event: MouseEvent): void {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (!target) return;
    // The collapse arrow must keep working as a plain folder toggle.
    if (target.closest(".nav-folder-collapse-indicator, .collapse-icon")) return;
    const title = target.closest(".nav-folder-title");
    if (!title) return;
    const folder = title.getAttribute("data-path");
    if (!folder) return;
    const page = pageToOpenForFolder(folder, (path) => this.app.vault.getAbstractFileByPath(path) !== null);
    if (!page) return;
    event.preventDefault();
    event.stopPropagation();
    void this.openPath(page);
  }

  /** Re-renders every open page block. */
  refreshBlocks(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const file = (leaf.view as unknown as { file?: TFile }).file;
      if (!file) continue;
      const containerEl = (leaf.view as unknown as { containerEl: HTMLElement }).containerEl;
      if (!containerEl) continue;
      for (const block of Array.from(containerEl.querySelectorAll<HTMLElement>(".kantan-pages"))) {
        block.empty();
        this.renderBlock(block, file.path);
      }
    }
  }

  /** Marks the row of a folder's own page so CSS can hide it inside the folder. */
  private decorateExplorer(): void {
    const rows = document.querySelectorAll<HTMLElement>(".nav-file-title[data-path]");
    for (const row of Array.from(rows)) {
      const path = row.getAttribute("data-path");
      if (!path) continue;
      row.toggleClass("kantan-pages-self", isFolderPage(path, (target) => this.exists(target)));
    }
  }

  /** Whether a path exists in the vault. */
  private exists(path: string): boolean {
    return this.app.vault.getAbstractFileByPath(path) !== null;
  }

  iconOf(path: string): string | null {
    return this.data.icons[path] ?? null;
  }

  async setIcon(path: string, emoji: string): Promise<void> {
    const trimmed = emoji.trim();
    if (trimmed === "") delete this.data.icons[path];
    else this.data.icons[path] = trimmed;
    await this.saveData(this.data);
  }

  pageLayout(): PageLayout {
    return this.data.pageLayout;
  }

  async setPageLayout(layout: PageLayout): Promise<void> {
    this.data.pageLayout = layout;
    await this.saveData(this.data);
  }

  private activeFile(): TFile | null {
    const file = this.app.workspace.getActiveFile();
    return file && file.extension === "md" ? file : null;
  }

  private activeFilePath(): string | null {
    return this.activeFile()?.path ?? null;
  }

  /** Where children of the given note should be placed. */
  private childFolderFor(path: string): string {
    if (isFolderPage(path, (target) => this.exists(target))) return pageFolderOf(path, (target) => this.exists(target));
    const stem = splitPath(path).pop()?.replace(/\.md$/i, "") ?? "";
    void stem;
    return folderOf(path);
  }

  private promptFolderPage(parentFolder: string): void {
    new NameModal(this.app, "フォルダページを作成", "例: プロジェクトA", (name) => {
      void this.createFolderPage(parentFolder, name);
    }).open();
  }

  private promptChildNote(folder: string): void {
    new NameModal(this.app, "子ノートを作成", "例: 議事録", (name) => {
      void this.createChildNote(folder, name);
    }).open();
  }

  private async createFolderPage(parentFolder: string, name: string): Promise<void> {
    const path = normalizePath(childFolderPagePath(parentFolder, name, "inside"));
    const folder = folderOf(path);
    try {
      await this.ensureFolder(folder);
      await this.app.vault.create(path, folderPageTemplate(splitPath(folder).pop() ?? name));

      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(`フォルダページを作成しました: ${path}`);
    } catch (error) {
      new Notice(`作成できませんでした: ${String(error)}`);
    }
  }

  private async createChildNote(folder: string, name: string): Promise<void> {
    const path = normalizePath(childNotePath(folder, name));
    try {
      await this.ensureFolder(folderOf(path));
      await this.app.vault.create(path, noteTemplate(name));
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(`子ノートを作成しました: ${path}`);
    } catch (error) {
      new Notice(`作成できませんでした: ${String(error)}`);
    }
  }

  /** Moves a note into a same-name folder so it becomes that folder's page. */
  async convertToPage(file: TFile): Promise<boolean> {
    const target = pageConversionTarget(file.path, (target) => this.exists(target));
    if (target === null) {
      new Notice("このノートはすでにページか、ページにできない形式です。");
      return false;
    }
    if (this.app.vault.getAbstractFileByPath(target)) {
      new Notice(`すでにあります: ${target}`);
      return false;
    }
    try {
      await this.ensureFolder(folderOf(target));
      await this.app.fileManager.renameFile(file, target);
      new Notice(`ページにしました: ${pageAddress(target)}`);
      return true;
    } catch (error) {
      new Notice(`移動できませんでした: ${String(error)}`);
      return false;
    }
  }

  private savedOrder(folder: string): string[] {
    return this.data.order[folder] ?? [];
  }

  private async saveOrder(folder: string, order: string[]): Promise<void> {
    this.data.order[folder] = order;
    await this.saveData(this.data);
  }

  /** Moves a child up or down and re-renders the block. */
  private async moveChild(folder: string, path: string, delta: number, container: HTMLElement): Promise<void> {
    const children = childrenOf(folder, this.vaultEntries(), (target) =>
      this.app.vault.getAbstractFileByPath(target) !== null,
    );
    const current = this.savedOrder(folder).length > 0 ? this.savedOrder(folder) : orderFromChildren(children);
    const next = moveInOrder(current, path, delta);
    if (next === current) return;
    await this.saveOrder(folder, next);
    container.empty();
    const path2 = this.app.workspace.getActiveFile()?.path;
    if (path2) this.renderBlock(container, path2);
  }

  private async ensureFolder(folder: string): Promise<void> {
    if (folder === "") return;
    const parts = splitPath(folder);
    let current = "";
    for (const part of parts) {
      current = current === "" ? part : `${current}/${part}`;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof TFolder) continue;
      if (existing) throw new Error(`${current} はファイルです`);
      await this.app.vault.createFolder(current);
    }
  }

  private async insertBlock(file: TFile): Promise<void> {
    const text = await this.app.vault.read(file);
    if (text.includes("```" + BLOCK_LANGUAGE)) {
      new Notice("このノートには既に子ページ区画があります。");
      return;
    }
    await this.app.vault.modify(file, `${text.trimEnd()}\n\n\`\`\`${BLOCK_LANGUAGE}\n\`\`\`\n`);
    new Notice("子ページ区画を追加しました。");
  }

  /** Renders the breadcrumb, the children list, and the create actions. */
  private renderBlock(el: HTMLElement, path: string): void {
    const container = el.createDiv({ cls: "kantan-pages" });
    const exists = (target: string) => this.app.vault.getAbstractFileByPath(target) !== null;

    const crumbs = breadcrumbChain(path, exists);
    if (crumbs.length > 0) {
      const bar = container.createDiv({ cls: "kantan-pages-breadcrumb" });
      crumbs.forEach((crumb, index) => {
        if (index > 0) bar.createSpan({ text: "›" });
        if (crumb.pagePath) {
          const link = bar.createEl("a", { text: crumb.name, href: crumb.pagePath });
          link.addEventListener("click", (event) => {
            event.preventDefault();
            void this.openPath(crumb.pagePath!);
          });
        } else {
          bar.createSpan({ text: crumb.name });
        }
      });
    }

    // A page lists the folder it stands for: the one it sits in, or the one
    // beside it in the sibling layout.
    const folder = pageFolderOf(path, (target) => this.exists(target));
    const entries = this.vaultEntries();
    const children = applyOrder(childrenOf(folder, entries, exists), this.savedOrder(folder));

    const addressRow = container.createDiv({ cls: "kantan-pages-address" });
    const ownEmoji = this.iconOf(path);
    const iconButton = addressRow.createSpan({ cls: "kantan-pages-page-icon", text: ownEmoji ?? "＋" });
    iconButton.title = "アイコンを選ぶ";
    iconButton.addEventListener("click", (event) => {
      event.preventDefault();
      new IconPickerModal(this.app, ownEmoji ?? "", async (emoji) => {
        await this.setIcon(path, emoji);
        container.empty();
        this.renderBlock(container, path);
      }).open();
    });
    setIcon(addressRow.createSpan({ cls: "kantan-pages-icon" }), "link");
    const address = pageAddress(path);
    const addressText = addressRow.createEl("code", { text: address, cls: "kantan-pages-address-text" });
    addressText.title = "クリックでコピー";
    addressText.addEventListener("click", async (event) => {
      event.preventDefault();
      await navigator.clipboard.writeText(address);
      new Notice(`コピーしました: ${address}`);
    });

    const parent = parentPageOf(path, exists);
    if (parent) {
      const parentRow = container.createDiv({ cls: "kantan-pages-parent" });
      setIcon(parentRow.createSpan({ cls: "kantan-pages-icon" }), "corner-left-up");
      parentRow.createSpan({ cls: "kantan-pages-parent-label", text: "親ページ：" });
      const name = stemOf(parent) || parent;
      const link = parentRow.createEl("a", { text: name, href: parent });
      link.addEventListener("click", (event) => {
        event.preventDefault();
        void this.openPath(parent);
      });
    }

    // Only a folder page has a container of its own. A plain note shows where it
    // belongs, without pretending its siblings are its children.
    if (!isFolderPage(path, (target) => this.exists(target))) {
      if (!parent) {
        container.createDiv({ cls: "kantan-pages-empty", text: "このノートはまだどのページにも入っていません。" });
      }
      return;
    }

    container.createDiv({ cls: "kantan-pages-children-title", text: "子ページ" });
    const list = container.createDiv({ cls: "kantan-pages-children" });

    const drawChildren = (query: string) => {
      list.empty();
      const shown = filterChildren(children, query);
      shown.forEach((child) => {
        const index = children.indexOf(child);
        this.renderChild(list, child, folder, container, index, children.length);
      });
      if (shown.length === 0) {
        list.createDiv({
          cls: "kantan-pages-empty",
          text: query === "" ? "まだ子ページがありません。" : "見つかりません。",
        });
      }
      const addFolder = list.createDiv({ cls: "kantan-pages-child is-new" });
    setIcon(addFolder.createSpan({ cls: "kantan-pages-icon" }), "folder-plus");
    addFolder.createSpan({ text: "子ページ（フォルダ）を作成" });
      addFolder.addEventListener("click", () => this.promptFolderPage(folder));

      const addNote = list.createDiv({ cls: "kantan-pages-child is-new" });
      setIcon(addNote.createSpan({ cls: "kantan-pages-icon" }), "file-plus");
      addNote.createSpan({ text: "子ノートを作成" });
      addNote.addEventListener("click", () => this.promptChildNote(folder));
    };

    if (children.length > 4) {
      const filter = container.createEl("input", {
        type: "text",
        cls: "kantan-pages-filter",
        attr: { placeholder: "子ページを絞り込む" },
      });
      filter.addEventListener("input", () => drawChildren(filter.value));
    }
    drawChildren("");
  }

  private renderChild(
    list: HTMLElement,
    child: ChildEntry,
    folder: string,
    container: HTMLElement,
    index: number,
    total: number,
  ): void {
    const row = list.createDiv({ cls: "kantan-pages-child" });
    const emoji = this.iconOf(child.path);
    if (emoji) {
      row.createSpan({ cls: "kantan-pages-emoji", text: emoji });
    } else {
      const fallback = child.kind === "folder" ? "folder" : child.kind === "html" ? "globe" : "file-text";
      setIcon(row.createSpan({ cls: "kantan-pages-icon" }), fallback);
    }
    row.createSpan({ text: child.name });
    if (child.kind === "folder" && !child.hasPage) {
      row.createSpan({ cls: "kantan-pages-empty", text: "（ページなし）" });
    }
    const controls = row.createDiv({ cls: "kantan-pages-order" });
    const up = controls.createSpan({ cls: "kantan-pages-order-button", text: "↑" });
    up.title = "上へ";
    up.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.moveChild(folder, child.path, -1, container);
    });
    const down = controls.createSpan({ cls: "kantan-pages-order-button", text: "↓" });
    down.title = "下へ";
    down.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.moveChild(folder, child.path, 1, container);
    });
    if (index === 0) up.addClass("is-disabled");
    if (index === total - 1) down.addClass("is-disabled");

    row.addEventListener("click", () => {
      if (child.kind === "folder" && !child.hasPage) {
        // A folder without a page: offer to make one from the folder name.
        this.promptFolderPage(folderOf(`${child.path}/x`));
        return;
      }
      void this.openPath(child.path);
    });
  }

  /** Opens the first candidate path that exists. */
  /** Parent and children of any page, for the page-info modal. */
  pageInfo(path: string): { parent: string | null; children: ChildEntry[] } {
    const exists = (target: string) => this.exists(target);
    const folder = pageFolderOf(path, exists);
    const children = applyOrder(childrenOf(folder, this.vaultEntries(), exists), this.savedOrder(folder));
    return { parent: parentPageOf(path, exists), children };
  }

  async openPageInfo(path: string): Promise<void> {
    new PageInfoModal(this.app, this, path).open();
  }

  async openByPath(input: string): Promise<boolean> {
    for (const candidate of pathCandidates(input)) {
      const file = this.app.vault.getAbstractFileByPath(candidate);
      if (file instanceof TFile) {
        await this.app.workspace.getLeaf(false).openFile(file);
        return true;
      }
    }
    new Notice(`見つかりません: ${input.trim()}`);
    return false;
  }

  private async openPath(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
      return;
    }
    new Notice(`見つかりません: ${path}`);
  }

  private vaultEntries(): VaultEntry[] {
    const entries: VaultEntry[] = [];
    for (const file of this.app.vault.getFiles()) entries.push({ path: file.path, kind: "file" });
    const walk = (folder: TFolder) => {
      for (const child of folder.children) {
        if (child instanceof TFolder) {
          entries.push({ path: child.path, kind: "folder" });
          walk(child);
        }
      }
    };
    walk(this.app.vault.getRoot());
    return entries;
  }
}


const COMMON_ICONS = [
  "📄", "📝", "📌", "📁", "🗂️", "📊", "📈", "🗓️", "✅", "🎯",
  "💡", "🔖", "🧭", "🛠️", "🧪", "🚀", "🌱", "🏠", "👥", "💬",
  "🍀", "⭐", "🔥", "❄️", "🌙", "☀️", "🍎", "☕", "🎨", "🎵",
];

class IconPickerModal extends Modal {
  private readonly current: string;
  private readonly onPick: (emoji: string) => void;

  constructor(app: App, current: string, onPick: (emoji: string) => void) {
    super(app);
    this.current = current;
    this.onPick = onPick;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "アイコンを選ぶ" });
    const grid = contentEl.createDiv({ cls: "kantan-pages-icon-grid" });
    for (const emoji of COMMON_ICONS) {
      const button = grid.createEl("button", { text: emoji, cls: "kantan-pages-icon-choice" });
      if (emoji === this.current) button.addClass("is-current");
      button.addEventListener("click", () => {
        this.onPick(emoji);
        this.close();
      });
    }
    new Setting(contentEl)
      .setName("じぶんで入力")
      .addText((text) => {
        text.setPlaceholder("例: 🌾");
        text.inputEl.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            this.onPick(text.getValue());
            this.close();
          }
        });
      })
      .addButton((button) =>
        button.setButtonText("決定").onClick(() => {
          const value = contentEl.querySelector("input")?.value ?? "";
          this.onPick(value);
          this.close();
        }),
      );
    new Setting(contentEl).addButton((button) =>
      button.setButtonText("アイコンを外す").onClick(() => {
        this.onPick("");
        this.close();
      }),
    );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}


class PageInfoModal extends Modal {
  private readonly pages: KantanPagesPlugin;
  private readonly path: string;

  constructor(app: App, plugin: KantanPagesPlugin, path: string) {
    super(app);
    this.pages = plugin;
    this.path = path;
  }

  override onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: pageAddress(this.path) });

    const iconRow = new Setting(contentEl).setName("アイコン");
    const icon = this.pages.iconOf(this.path);
    iconRow.setDesc(icon ?? "（未設定）");
    iconRow.addButton((button) =>
      button.setButtonText("選ぶ").onClick(() => {
        new IconPickerModal(this.app, icon ?? "", async (emoji) => {
          await this.pages.setIcon(this.path, emoji);
          this.render();
        }).open();
      }),
    );

    const info = this.pages.pageInfo(this.path);
    new Setting(contentEl)
      .setName("親ページ")
      .setDesc(info.parent ? pageAddress(info.parent) : "（なし）")
      .addButton((button) =>
        button.setButtonText("開く").setDisabled(!info.parent).onClick(async () => {
          if (info.parent) await this.pages.openByPath(info.parent);
        }),
      );

    const children = contentEl.createDiv({ cls: "kantan-pages-modal-children" });
    children.createEl("h3", { text: `子ページ（${info.children.length}）` });
    if (info.children.length === 0) {
      children.createEl("p", { text: "まだ子ページがありません。", cls: "kantan-pages-empty" });
    }
    for (const child of info.children) {
      const row = children.createDiv({ cls: "kantan-pages-child" });
      const emoji = this.pages.iconOf(child.path);
      row.createSpan({ text: emoji ?? (child.kind === "html" ? "🌐" : child.kind === "folder" ? "📁" : "📄") });
      row.createSpan({ text: child.name });
      row.addEventListener("click", async () => {
        await this.pages.openByPath(child.path);
        this.close();
      });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class KantanPagesSettingTab extends PluginSettingTab {
  constructor(app: App, plugin: KantanPagesPlugin) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "かんたんページ" });

    new Setting(containerEl)
      .setName("表紙の置き場所")
      .setDesc("フォルダの表紙は、フォルダの中に作ります（プロジェクトA/プロジェクトA.md）。フォルダの隣に表紙がある形は、読み取りだけ対応しています（Notion から書き出した vault など）。");
  }
}
