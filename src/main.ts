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
}

export default class KantanPagesPlugin extends Plugin {
  private data: PagesData = { order: {}, pageLayout: "inside" };

  override async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<PagesData> | null;
    this.data = { order: saved?.order ?? {}, pageLayout: saved?.pageLayout === "sibling" ? "sibling" : "inside" };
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
    const path = normalizePath(childFolderPagePath(parentFolder, name, this.data.pageLayout));
    const folder = folderOf(path);
    try {
      await this.ensureFolder(folder);
      await this.app.vault.create(path, folderPageTemplate(splitPath(folder).pop() ?? name));
      // The sibling layout needs the empty folder too, so the pair exists from
      // the start (and Nested Pages can merge them).
      if (this.data.pageLayout === "sibling") await this.ensureFolder(pageAddress(path));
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
    children.forEach((child, index) => {
      this.renderChild(list, child, folder, container, index, children.length);
    });
    if (children.length === 0) {
      list.createDiv({ cls: "kantan-pages-empty", text: "まだ子ページがありません。" });
    }

    const addFolder = list.createDiv({ cls: "kantan-pages-child is-new" });
    setIcon(addFolder.createSpan({ cls: "kantan-pages-icon" }), "folder-plus");
    addFolder.createSpan({ text: "子ページ（フォルダ）を作成" });
    addFolder.addEventListener("click", () => this.promptFolderPage(folder));

    const addNote = list.createDiv({ cls: "kantan-pages-child is-new" });
    setIcon(addNote.createSpan({ cls: "kantan-pages-icon" }), "file-plus");
    addNote.createSpan({ text: "子ノートを作成" });
    addNote.addEventListener("click", () => this.promptChildNote(folder));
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
    setIcon(row.createSpan({ cls: "kantan-pages-icon" }), child.kind === "folder" ? "folder" : "file-text");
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

class KantanPagesSettingTab extends PluginSettingTab {
  private readonly pages: KantanPagesPlugin;

  constructor(app: App, plugin: KantanPagesPlugin) {
    super(app, plugin);
    this.pages = plugin;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "かんたんページ" });

    new Setting(containerEl)
      .setName("フォルダページの置き場所")
      .setDesc("フォルダの表紙になるノートを、フォルダの中に置くか、隣に置くか。既存のものは、どちらでも自動で見つけます。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("inside", "フォルダの中（プロジェクトA/プロジェクトA.md）")
          .addOption("sibling", "フォルダの隣（プロジェクトA.md ＋ プロジェクトA/）")
          .setValue(this.pages.pageLayout())
          .onChange(async (value) => {
            await this.pages.setPageLayout(value === "sibling" ? "sibling" : "inside");
            new Notice("保存しました。次に作るページから適用されます。");
          }),
      );

    new Setting(containerEl)
      .setName("フォルダの隣の方式について")
      .setDesc("Notion から書き出した vault や Nested Pages プラグインと同じ並びになります。フォルダの中の方式は Folder Notes と同じです。");
  }
}
