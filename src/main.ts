import {
  App,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  debounce,
  setIcon,
  TAbstractFile,
  TFile,
  TFolder,
  normalizePath,
} from "obsidian";
import {
  breadcrumbChain,
  childFolderPagePath,
  childNotePath,
  childrenOf,
  countUnder,
  folderOf,
  folderPageTemplate,
  isFolderPage,
  isPageFile,
  noteTemplate,
  filterChildren,
  applyOrder,
  moveInOrder,
  orderFromChildren,
  pageAddress,
  pageConversionTarget,
  pageFolderOf,
  pagePathForFolder,
  pageRenamePlan,
  parentTargetOf,
  pruneStore,
  remapStore,
  type ParentTarget,
  type PageLayout,
  stemOf,
  pageToOpenForFolder,
  pathCandidates,
  splitPath,
} from "./pages.ts";
import type { ChildEntry, VaultEntry } from "./pages.ts";

const BLOCK_LANGUAGE = "kantan-pages";

interface NameModalOptions {
  /** Pre-filled text. Renaming starts from the current name. */
  initial?: string;
  /** Label of the confirming button. */
  submitLabel?: string;
}

class NameModal extends Modal {
  private value = "";
  private readonly onSubmit: (name: string) => void;
  private readonly title: string;
  private readonly placeholder: string;
  private readonly submitLabel: string;

  constructor(
    app: App,
    title: string,
    placeholder: string,
    onSubmit: (name: string) => void,
    options: NameModalOptions = {},
  ) {
    super(app);
    this.title = title;
    this.placeholder = placeholder;
    this.onSubmit = onSubmit;
    this.value = options.initial ?? "";
    this.submitLabel = options.submitLabel ?? "作成";
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: this.title });
    const input = contentEl.createEl("input", { type: "text" });
    input.placeholder = this.placeholder;
    input.value = this.value;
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
    // Select the current name so a rename can be typed over straight away.
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
    new Setting(contentEl).addButton((button) =>
      button.setButtonText(this.submitLabel).setCta().onClick(() => this.submit()),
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
        const file = this.activePageFile();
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
        const file = this.activePageFile();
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

    this.addCommand({
      id: "rename-page",
      name: "このページの名前を変更（フォルダごと）",
      checkCallback: (checking) => {
        const file = this.activePageFile();
        if (!file || !isFolderPage(file.path, (target) => this.exists(target))) return false;
        if (checking) return true;
        this.promptRename(file.path);
        return true;
      },
    });

    this.addCommand({
      id: "delete-page",
      name: "このページを削除（フォルダごと）",
      checkCallback: (checking) => {
        const file = this.activePageFile();
        if (!file || !isFolderPage(file.path, (target) => this.exists(target))) return false;
        if (checking) return true;
        this.promptDelete(file.path);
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

  /** The open file when it can hold a page (Markdown or HTML). */
  private activePageFile(): TFile | null {
    const file = this.app.workspace.getActiveFile();
    return file && isPageFile(file.path) ? file : null;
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

  /** Asks for a new name; the folder and the page move together. */
  promptRename(path: string): void {
    new NameModal(
      this.app,
      "ページ名を変更",
      "例: プロジェクトB",
      (name) => {
        void this.renamePage(path, name);
      },
      { initial: stemOf(path), submitLabel: "変更" },
    ).open();
  }

  async renamePage(path: string, name: string): Promise<boolean> {
    const plan = pageRenamePlan(path, name, (target) => this.exists(target));
    if (!plan) {
      new Notice("名前を変えられるのはフォルダページだけです。");
      return false;
    }
    if (plan.folderFrom === plan.folderTo && plan.pageFrom === plan.pageTo) return true;
    if (plan.folderFrom !== plan.folderTo && this.exists(plan.folderTo)) {
      new Notice(`すでにあります: ${plan.folderTo}`);
      return false;
    }
    if (plan.pageFrom !== plan.pageTo && this.exists(plan.pageTo)) {
      new Notice(`すでにあります: ${plan.pageTo}`);
      return false;
    }
    try {
      // The folder first, so the page's new home exists when it moves there.
      if (plan.folderFrom !== plan.folderTo) {
        const folder = this.app.vault.getAbstractFileByPath(plan.folderFrom);
        if (!(folder instanceof TFolder)) throw new Error(`フォルダが見つかりません: ${plan.folderFrom}`);
        await this.app.fileManager.renameFile(folder, plan.folderTo);
      }
      const pageMovedWithFolder =
        plan.pageFrom === plan.folderFrom || plan.pageFrom.startsWith(`${plan.folderFrom}/`);
      const intermediate = pageMovedWithFolder
        ? plan.folderTo + plan.pageFrom.slice(plan.folderFrom.length)
        : plan.pageFrom;
      if (intermediate !== plan.pageTo) {
        const page = this.app.vault.getAbstractFileByPath(intermediate);
        if (!(page instanceof TFile)) throw new Error(`ページが見つかりません: ${intermediate}`);
        await this.app.fileManager.renameFile(page, plan.pageTo);
      }
      // Icons and the saved order are keyed by path, so they move too.
      const next = remapStore({ order: this.data.order, icons: this.data.icons }, [
        { from: plan.folderFrom, to: plan.folderTo },
        { from: plan.pageFrom, to: plan.pageTo },
      ]);
      this.data.order = next.order;
      this.data.icons = next.icons;
      await this.saveData(this.data);
      this.refreshBlocks();
      new Notice(`名前を変更しました: ${pageAddress(plan.pageTo)}`);
      return true;
    } catch (error) {
      new Notice(`変更できませんでした: ${String(error)}`);
      return false;
    }
  }

  /** Asks before taking the folder and everything in it to the trash. */
  promptDelete(path: string): void {
    const folder = pageFolderOf(path, (target) => this.exists(target));
    if (folder === "") return;
    const scope = countUnder(folder, this.vaultEntries());
    const pageOutside = folderOf(path) !== folder;
    new DeletePageModal(this.app, pageAddress(folder), scope, pageOutside, async () => {
      await this.deletePage(path);
    }).open();
  }

  async deletePage(path: string): Promise<boolean> {
    const folder = pageFolderOf(path, (target) => this.exists(target));
    if (folder === "") return false;
    const pageOutside = folderOf(path) !== folder;
    try {
      const folderFile = this.app.vault.getAbstractFileByPath(folder);
      if (folderFile) await this.trash(folderFile);
      // The sibling layout keeps the page outside its folder, so it goes too.
      if (pageOutside) {
        const page = this.app.vault.getAbstractFileByPath(path);
        if (page) await this.trash(page);
      }
      const next = pruneStore({ order: this.data.order, icons: this.data.icons }, [folder, path]);
      this.data.order = next.order;
      this.data.icons = next.icons;
      await this.saveData(this.data);
      this.refreshBlocks();
      new Notice(`削除しました（ゴミ箱）: ${pageAddress(folder)}`);
      return true;
    } catch (error) {
      new Notice(`削除できませんでした: ${String(error)}`);
      return false;
    }
  }

  /** Moves a file or folder to the trash, where Obsidian can restore it. */
  private async trash(file: TAbstractFile): Promise<void> {
    const manager = this.app.fileManager as {
      trashFile?: (target: TAbstractFile) => Promise<boolean>;
    };
    if (typeof manager.trashFile === "function") {
      await manager.trashFile(file);
      return;
    }
    await this.app.vault.trash(file, true);
  }

  /** Creates the page a folder is missing, then opens it. */
  async createPageForFolder(folder: string): Promise<string | null> {
    if (folder === "") return null;
    const target = pagePathForFolder(folder, "inside");
    if (target === "") return null;
    if (this.exists(target)) {
      await this.openPath(target);
      return target;
    }
    try {
      await this.ensureFolder(folderOf(target));
      await this.app.vault.create(target, folderPageTemplate(splitPath(folder).pop() ?? ""));
      const file = this.app.vault.getAbstractFileByPath(target);
      if (file instanceof TFile) await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(`ページを作成しました: ${pageAddress(target)}`);
      return target;
    } catch (error) {
      new Notice(`作成できませんでした: ${String(error)}`);
      return null;
    }
  }

  private async saveOrder(folder: string, order: string[]): Promise<void> {
    this.data.order[folder] = order;
    await this.saveData(this.data);
  }

  /** Moves a child up or down and re-renders the block. */
  private async moveChild(
    folder: string,
    path: string,
    delta: number,
    container: HTMLElement,
    sourcePath: string,
  ): Promise<void> {
    const children = childrenOf(folder, this.vaultEntries(), (target) =>
      this.app.vault.getAbstractFileByPath(target) !== null,
    );
    const current = this.savedOrder(folder).length > 0 ? this.savedOrder(folder) : orderFromChildren(children);
    const next = moveInOrder(current, path, delta);
    if (next === current) return;
    await this.saveOrder(folder, next);
    container.empty();
    // Re-render the block's own note, not whichever note happens to be active.
    this.renderBlock(container, sourcePath);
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

    // The page menu, in Notion's "…" position: rename and delete live here.
    const more = addressRow.createSpan({ cls: "kantan-pages-more" });
    setIcon(more, "more-horizontal");
    more.title = "ページのメニュー（名前の変更・削除）";
    more.addEventListener("click", (event) => {
      event.preventDefault();
      void this.openPageInfo(path);
    });

    const parent = parentTargetOf(path, exists);
    if (parent) {
      const parentRow = container.createDiv({
        cls: parent.pagePath ? "kantan-pages-parent" : "kantan-pages-parent is-missing",
      });
      setIcon(parentRow.createSpan({ cls: "kantan-pages-icon" }), "corner-left-up");
      parentRow.createSpan({ cls: "kantan-pages-parent-label", text: "親ページ：" });
      const target = parent.pagePath;
      if (target) {
        const link = parentRow.createEl("a", { text: parent.name, href: target });
        link.addEventListener("click", (event) => {
          event.preventDefault();
          void this.openPath(target);
        });
      } else {
        // The folder above has no page yet: offer to make one from here.
        parentRow.createSpan({ cls: "kantan-pages-parent-missing", text: `${parent.name}（ページなし）` });
        const create = parentRow.createEl("a", { text: "つくる", cls: "kantan-pages-parent-create" });
        create.title = `${parent.folder} のページを作る`;
        create.addEventListener("click", (event) => {
          event.preventDefault();
          void this.createPageForFolder(parent.folder);
        });
      }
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
        this.renderChild(list, child, folder, container, path, index, children.length);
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
    sourcePath: string,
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
      void this.moveChild(folder, child.path, -1, container, sourcePath);
    });
    const down = controls.createSpan({ cls: "kantan-pages-order-button", text: "↓" });
    down.title = "下へ";
    down.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.moveChild(folder, child.path, 1, container, sourcePath);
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
  pageInfo(path: string): { parent: ParentTarget | null; children: ChildEntry[] } {
    const exists = (target: string) => this.exists(target);
    const folder = pageFolderOf(path, exists);
    const children = applyOrder(childrenOf(folder, this.vaultEntries(), exists), this.savedOrder(folder));
    return { parent: parentTargetOf(path, exists), children };
  }

  /** True when the path is a folder's own page, so it can be renamed or deleted. */
  isPagePath(path: string): boolean {
    return isFolderPage(path, (target) => this.exists(target));
  }

  async openPageInfo(path: string): Promise<void> {
    new PageInfoModal(this.app, this, path, this.isPagePath(path)).open();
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
  private readonly canManage: boolean;

  constructor(app: App, plugin: KantanPagesPlugin, path: string, canManage: boolean) {
    super(app);
    this.pages = plugin;
    this.path = path;
    this.canManage = canManage;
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
    const parentRow = new Setting(contentEl).setName("親ページ");
    if (!info.parent) {
      parentRow.setDesc("（なし・最上位）");
    } else if (info.parent.pagePath) {
      const target = info.parent.pagePath;
      parentRow.setDesc(pageAddress(target));
      parentRow.addButton((button) =>
        button.setButtonText("開く").onClick(async () => {
          await this.pages.openByPath(target);
          this.close();
        }),
      );
    } else {
      const folder = info.parent.folder;
      parentRow.setDesc(`${info.parent.name}（ページなし）`);
      parentRow.addButton((button) =>
        button.setButtonText("つくる").setCta().onClick(async () => {
          await this.pages.createPageForFolder(folder);
          this.render();
        }),
      );
    }

    if (this.canManage) {
      new Setting(contentEl)
        .setName("名前の変更")
        .setDesc("フォルダとページを同じ名前に変えます。")
        .addButton((button) =>
          button.setButtonText("変更").onClick(() => {
            this.close();
            this.pages.promptRename(this.path);
          }),
        );
      new Setting(contentEl)
        .setName("削除")
        .setDesc("フォルダの中身ごとゴミ箱へ移します。")
        .addButton((button) =>
          button.setButtonText("削除").setWarning().onClick(() => {
            this.close();
            this.pages.promptDelete(this.path);
          }),
        );
    }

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

class DeletePageModal extends Modal {
  private readonly label: string;
  private readonly counts: { notes: number; folders: number };
  private readonly pageOutside: boolean;
  private readonly onConfirm: () => Promise<void>;

  constructor(
    app: App,
    label: string,
    counts: { notes: number; folders: number },
    pageOutside: boolean,
    onConfirm: () => Promise<void>,
  ) {
    super(app);
    this.label = label;
    this.counts = counts;
    this.pageOutside = pageOutside;
    this.onConfirm = onConfirm;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "ページを削除" });
    contentEl.createEl("p", { text: `${this.label} をフォルダごとゴミ箱へ移します。` });
    const notes = this.counts.notes + (this.pageOutside ? 1 : 0);
    const parts: string[] = [];
    if (this.counts.folders > 0) parts.push(`フォルダ ${this.counts.folders} 件`);
    if (notes > 0) parts.push(`ノート ${notes} 件`);
    contentEl.createEl("p", {
      cls: "kantan-pages-confirm-note",
      text: parts.length > 0 ? `中の${parts.join("・")}も一緒に移ります。` : "中のファイルはありません。",
    });
    contentEl.createEl("p", { cls: "kantan-pages-empty", text: "ゴミ箱からは戻せます。" });
    new Setting(contentEl)
      .addButton((button) => button.setButtonText("やめる").onClick(() => this.close()))
      .addButton((button) =>
        button.setButtonText("ゴミ箱へ").setWarning().onClick(() => {
          this.close();
          void this.onConfirm();
        }),
      );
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

    containerEl.createEl("p", {
      text: "フォルダの表紙は、フォルダの中に作ります（プロジェクトA/プロジェクトA.md）。フォルダの隣に表紙がある形は、読み取りだけ対応しています（Notion から書き出した vault など）。",
    });
    containerEl.createEl("p", {
      cls: "kantan-pages-empty",
      text: "ページの名前の変更と削除は、ページの「…」メニューかコマンドから行います。フォルダと表紙は一緒に移り、アイコンと並び順もついてきます。",
    });
  }
}
