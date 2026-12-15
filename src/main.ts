import {
  App,
  ItemView,
  MarkdownView,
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
  WorkspaceLeaf,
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
  linkTargetFor,
  matchPageRows,
  noteMovePlan,
  noteTemplate,
  filterChildren,
  applyOrder,
  reorderChildren,
  moveInChildren,
  moveTargetPages,
  pageAddress,
  pageConversionTarget,
  pageFolderOf,
  pagePathForFolder,
  pageRenamePlan,
  pageMovePlan,
  parentTargetOf,
  pruneMissing,
  pruneStore,
  remapStore,
  sameGroupNeighbour,
  type ParentTarget,
  type PageLayout,
  type Crumb,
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
  /** Open the page tree in the right sidebar when Obsidian starts. */
  openTreeOnStart?: boolean;
  /** Open child pages in the right overlay (Notion's side peek) instead of the main view. */
  peekChildPages?: boolean;
}

/** One row of the sidebar page tree. */
interface TreeNode {
  kind: "folder" | "note" | "html";
  name: string;
  /** The file to open (the folder page when it has one, the folder path otherwise). */
  path: string;
  /** For folders: the folder this node stands for. */
  folderPath: string;
  hasPage: boolean;
  children: TreeNode[];
}

const TREE_VIEW_TYPE = "kantan-pages-tree";

type TreeDropMode = "before" | "after" | "inside";

/** Everything one page block shows, plus a signature for change detection. */
interface BlockModel {
  path: string;
  crumbs: Crumb[];
  isPage: boolean;
  folder: string;
  address: string;
  parent: ParentTarget | null;
  children: ChildEntry[];
  icon: string | null;
  signature: string;
}

/** A page the move dialog offers as a new parent. */
interface MoveTargetInfo {
  folder: string;
  pagePath: string;
  label: string;
  icon: string | null;
}

export default class KantanPagesPlugin extends Plugin {
  private data: PagesData = { order: {}, pageLayout: "inside", icons: {}, openTreeOnStart: false };
  private readonly treeViews = new Set<PageTreeView>();
  private readonly collapsedFolders = new Set<string>();
  private treeCache: TreeNode[] | null = null;
  private peekLeaf: WorkspaceLeaf | null = null;
  private peekTabsEl: HTMLElement | null = null;
  private peekResizer: HTMLElement | null = null;
  private peekKeyHandler: ((event: KeyboardEvent) => void) | null = null;

  override async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<PagesData> | null;
    this.data = {
      order: saved?.order ?? {},
      pageLayout: saved?.pageLayout === "sibling" ? "sibling" : "inside",
      icons: saved?.icons ?? {},
      openTreeOnStart: saved?.openTreeOnStart === true,
      peekChildPages: saved?.peekChildPages !== false,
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

    this.registerView(TREE_VIEW_TYPE, (leaf) => new PageTreeView(leaf, this));

    this.registerMarkdownCodeBlockProcessor(BLOCK_LANGUAGE, (_source, el, ctx) => {
      const path = ctx.sourcePath;
      if (!path) return;
      const container = el.createDiv({ cls: "kantan-pages" });
      this.updateBlock(container, path, true);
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

    this.addCommand({
      id: "move-page",
      name: "このページを移動（別のページの下へ）",
      checkCallback: (checking) => {
        const file = this.activePageFile();
        if (!file || !isFolderPage(file.path, (target) => this.exists(target))) return false;
        if (checking) return true;
        this.promptMove(file.path);
        return true;
      },
    });

    this.addCommand({
      id: "open-page-search",
      name: "ページを検索して開く",
      callback: () => this.promptPageSearch(),
    });

    this.addCommand({
      id: "open-page-tree",
      name: "ページツリーをサイドバーに表示",
      callback: () => {
        void this.openTree();
      },
    });

    this.addCommand({
      id: "open-page-side-peek",
      name: "このページを右のオーバーレイで開く（サイドピーク）",
      checkCallback: (checking) => {
        const file = this.activePageFile();
        if (!file) return false;
        if (checking) return true;
        void this.openPeek(file.path);
        return true;
      },
    });

    this.addCommand({
      id: "close-side-peek",
      name: "サイドピークを閉じる",
      checkCallback: (checking) => {
        if (!this.peekOpen()) return false;
        if (checking) return true;
        this.closePeek();
        return true;
      },
    });

    this.addCommand({
      id: "side-peek-to-main",
      name: "サイドピークのページをメインで開く",
      checkCallback: (checking) => {
        const file = this.peekFile();
        if (!file) return false;
        if (checking) return true;
        const target = this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit);
        this.closePeek();
        void (target ? target.openFile(file) : this.openPath(file.path));
        return true;
      },
    });

    this.addCommand({
      id: "insert-page-link",
      name: "選択テキストにページのリンクを挿入",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) return false;
        if (checking) return true;
        this.promptLinkInsert(view);
        return true;
      },
    });

    this.addCommand({
      id: "copy-page-link",
      name: "このページのリンクをコピー",
      checkCallback: (checking) => {
        const file = this.activePageFile();
        if (!file) return false;
        if (checking) return true;
        const text = `[[${linkTargetFor(file.path)}]]`;
        void navigator.clipboard.writeText(text);
        new Notice(`コピーしました: ${text}`);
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
    const redecorate = debounce(() => this.decorateExplorer(), 250, true);
    const onVaultChanged = () => {
      this.invalidateTree();
      refreshBlocks();
      redecorate();
    };
    this.registerEvent(this.app.vault.on("create", onVaultChanged));
    this.registerEvent(this.app.vault.on("delete", onVaultChanged));
    this.registerEvent(this.app.vault.on("rename", onVaultChanged));

    this.app.workspace.onLayoutReady(() => {
      this.decorateExplorer();
      void this.cleanStaleData();
      if (this.data.openTreeOnStart) void this.openTree();
    });
    this.registerEvent(this.app.workspace.on("file-open", () => this.highlightTree()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.highlightTree()));
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        const current = this.peekFile();
        if (current && current.path === file.path) this.closePeek();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        if (!this.peekOpen()) return;
        if (this.app.workspace.rightSplit.collapsed) {
          this.closePeek();
          return;
        }
        if (!this.peekLeaf?.view?.containerEl?.isConnected) this.closePeek();
      }),
    );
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

  override onunload(): void {
    this.closePeek();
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

  /** Re-renders only the blocks whose contents actually changed. */
  refreshBlocks(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const file = (leaf.view as unknown as { file?: TFile }).file;
      if (!file) continue;
      const containerEl = (leaf.view as unknown as { containerEl: HTMLElement }).containerEl;
      if (!containerEl) continue;
      for (const block of Array.from(containerEl.querySelectorAll<HTMLElement>(".kantan-pages"))) {
        this.updateBlock(block, file.path);
      }
    }
    this.refreshTree();
  }

  /** Marks the row of a folder's own page so CSS can hide it inside the folder. */
  private decorateExplorer(): void {
    const rows = document.querySelectorAll<HTMLElement>(".nav-file-title[data-path]");
    for (const row of Array.from(rows)) {
      const path = row.getAttribute("data-path");
      if (!path || !isPageFile(path)) continue;
      const hide = isFolderPage(path, (target) => this.exists(target));
      if (row.classList.contains("kantan-pages-self") !== hide) row.toggleClass("kantan-pages-self", hide);
    }
  }

  /** Drops saved order/icons whose files or folders were removed outside the plugin. */
  private async cleanStaleData(): Promise<void> {
    const next = pruneMissing({ order: this.data.order, icons: this.data.icons }, (target) => this.exists(target));
    if (
      JSON.stringify(next.order) === JSON.stringify(this.data.order) &&
      JSON.stringify(next.icons) === JSON.stringify(this.data.icons)
    ) {
      return;
    }
    this.data.order = next.order;
    this.data.icons = next.icons;
    await this.saveData(this.data);
    this.invalidateTree();
    this.refreshTree();
  }

  /** Whether a path exists in the vault. */
  private exists(path: string): boolean {
    return this.app.vault.getAbstractFileByPath(path) !== null;
  }

  iconOf(path: string): string | null {
    return this.data.icons[path] ?? null;
  }

  openTreeOnStart(): boolean {
    return this.data.openTreeOnStart === true;
  }

  peekChildPages(): boolean {
    return this.data.peekChildPages !== false;
  }

  async setPeekChildPages(value: boolean): Promise<void> {
    this.data.peekChildPages = value;
    await this.saveData(this.data);
  }

  async setOpenTreeOnStart(value: boolean): Promise<void> {
    this.data.openTreeOnStart = value;
    await this.saveData(this.data);
  }

  async setIcon(path: string, emoji: string): Promise<void> {
    const trimmed = emoji.trim();
    if (trimmed === "") delete this.data.icons[path];
    else this.data.icons[path] = trimmed;
    await this.saveData(this.data);
    this.invalidateTree();
    this.refreshTree();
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

  /** A new top-level page, from the "新しいページ" button in the tree. */
  promptNewPage(): void {
    this.promptFolderPage("");
  }

  promptFolderPage(parentFolder: string): void {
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
    const from = file.path;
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
      const next = remapStore({ order: this.data.order, icons: this.data.icons }, [{ from, to: target }]);
      this.data.order = next.order;
      this.data.icons = next.icons;
      await this.saveData(this.data);
      this.invalidateTree();
      this.refreshBlocks();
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
      this.invalidateTree();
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
    const scope = countUnder(folder, this.entriesUnder(folder));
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
      this.invalidateTree();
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

  private async saveOrder(folder: string, order: string[], refreshBlocks = false): Promise<void> {
    this.data.order[folder] = order;
    await this.saveData(this.data);
    this.invalidateTree();
    if (refreshBlocks) this.refreshBlocks();
    else this.refreshTree();
  }

  /** The folder a tree row lives in. */
  treeNodeParentFolder(node: TreeNode): string {
    return folderOf(node.kind === "folder" ? node.folderPath : node.path);
  }

  /** True when a tree row may be dropped inside the target folder. */
  canDropIntoFolder(dragged: TreeNode, targetFolder: string): boolean {
    if (targetFolder === "" || !this.exists(targetFolder)) return false;
    if (targetFolder === this.treeNodeParentFolder(dragged)) return false;
    if (dragged.kind === "folder") {
      const source = dragged.folderPath;
      if (targetFolder === source || targetFolder.startsWith(source + "/")) return false;
    }
    return true;
  }

  /** Moves a plain note or HTML page under another folder. */
  private async moveNote(path: string, targetFolder: string): Promise<boolean> {
    const plan = noteMovePlan(path, targetFolder, (target) => this.exists(target));
    if (!plan) {
      new Notice("その場所には移動できません。");
      return false;
    }
    if (plan.parentTo !== "") {
      const destination = this.app.vault.getAbstractFileByPath(plan.parentTo);
      if (!(destination instanceof TFolder)) {
        new Notice(`移動先のフォルダが見つかりません: ${plan.parentTo}`);
        return false;
      }
    }
    if (this.exists(plan.to)) {
      new Notice(`すでにあります: ${plan.to}`);
      return false;
    }
    try {
      const file = this.app.vault.getAbstractFileByPath(plan.from);
      if (!(file instanceof TFile)) throw new Error(`ファイルが見つかりません: ${plan.from}`);
      await this.app.fileManager.renameFile(file, plan.to);
      const next = remapStore({ order: this.data.order, icons: this.data.icons }, [
        { from: plan.from, to: plan.to },
      ]);
      const oldList = next.order[plan.parentFrom];
      if (oldList) {
        const kept = oldList.filter((item) => item !== plan.to);
        if (kept.length > 0) next.order[plan.parentFrom] = kept;
        else delete next.order[plan.parentFrom];
      }
      const newList = next.order[plan.parentTo];
      if (newList && !newList.includes(plan.to)) newList.push(plan.to);
      this.data.order = next.order;
      this.data.icons = next.icons;
      await this.saveData(this.data);
      this.invalidateTree();
      this.refreshBlocks();
      new Notice(`移動しました: ${pageAddress(plan.to)}`);
      return true;
    } catch (error) {
      new Notice(`移動できませんでした: ${String(error)}`);
      return false;
    }
  }

  /** Applies a drag-and-drop move from the page tree. */
  async dropTreeNode(dragged: TreeNode, target: TreeNode, mode: TreeDropMode): Promise<boolean> {
    if (dragged.path === target.path) return false;
    if (mode === "inside") {
      if (target.kind !== "folder" || !this.canDropIntoFolder(dragged, target.folderPath)) return false;
      if (dragged.kind === "folder") return this.movePage(dragged.path, target.folderPath);
      return this.moveNote(dragged.path, target.folderPath);
    }
    const parent = this.treeNodeParentFolder(dragged);
    if (parent !== this.treeNodeParentFolder(target)) return false;
    const exists = (candidate: string) => this.exists(candidate);
    const children = childrenOf(parent, this.childEntries(parent), exists);
    const next = reorderChildren(children, this.savedOrder(parent), dragged.path, target.path, mode);
    if (!next) return false;
    await this.saveOrder(parent, next, true);
    return true;
  }

  /** Other pages this page can move under (its current parent excluded). */
  moveTargetsFor(path: string): MoveTargetInfo[] {
    const folders = this.app.vault
      .getAllLoadedFiles()
      .filter((file): file is TFolder => file instanceof TFolder && file.path !== "/" && file.path !== "")
      .map((folder) => folder.path);
    return moveTargetPages(path, folders, (target) => this.exists(target)).map((target) => ({
      folder: target.folder,
      pagePath: target.pagePath,
      label: pageAddress(target.pagePath),
      icon: this.iconOf(target.pagePath),
    }));
  }

  promptMove(path: string): void {
    const targets = this.moveTargetsFor(path);
    new MovePageModal(this.app, this, path, targets).open();
  }

  /** Moves the folder and its page under another parent, keeping icon and order. */
  async movePage(path: string, targetFolder: string): Promise<boolean> {
    const plan = pageMovePlan(path, targetFolder, (target) => this.exists(target));
    if (!plan) {
      new Notice("その場所には移動できません。");
      return false;
    }
    if (plan.parentTo !== "") {
      const destination = this.app.vault.getAbstractFileByPath(plan.parentTo);
      if (!(destination instanceof TFolder)) {
        new Notice(`移動先のフォルダが見つかりません: ${plan.parentTo}`);
        return false;
      }
    }
    if (plan.folderFrom !== plan.folderTo && this.exists(plan.folderTo)) {
      new Notice(`すでにあります: ${plan.folderTo}`);
      return false;
    }
    if (plan.pageFrom !== plan.pageTo && this.exists(plan.pageTo)) {
      new Notice(`すでにあります: ${plan.pageTo}`);
      return false;
    }
    try {
      if (plan.folderFrom !== plan.folderTo) {
        const folder = this.app.vault.getAbstractFileByPath(plan.folderFrom);
        if (!(folder instanceof TFolder)) throw new Error(`フォルダが見つかりません: ${plan.folderFrom}`);
        await this.app.fileManager.renameFile(folder, plan.folderTo);
      }
      const movedWithFolder =
        plan.pageFrom === plan.folderFrom || plan.pageFrom.startsWith(`${plan.folderFrom}/`);
      const intermediate = movedWithFolder
        ? plan.folderTo + plan.pageFrom.slice(plan.folderFrom.length)
        : plan.pageFrom;
      if (intermediate !== plan.pageTo) {
        const page = this.app.vault.getAbstractFileByPath(intermediate);
        if (!(page instanceof TFile)) throw new Error(`ページが見つかりません: ${intermediate}`);
        await this.app.fileManager.renameFile(page, plan.pageTo);
      }
      const next = remapStore({ order: this.data.order, icons: this.data.icons }, [
        { from: plan.folderFrom, to: plan.folderTo },
        { from: plan.pageFrom, to: plan.pageTo },
      ]);
      // Leave the old parent's order and join the end of the new parent's order.
      const oldList = next.order[plan.parentFrom];
      if (oldList) {
        const kept = oldList.filter((item) => item !== plan.pageTo);
        if (kept.length > 0) next.order[plan.parentFrom] = kept;
        else delete next.order[plan.parentFrom];
      }
      const newList = next.order[plan.parentTo];
      if (newList && !newList.includes(plan.pageTo)) newList.push(plan.pageTo);
      this.data.order = next.order;
      this.data.icons = next.icons;
      await this.saveData(this.data);
      this.invalidateTree();
      this.refreshBlocks();
      new Notice(`移動しました: ${pageAddress(plan.pageTo)}`);
      return true;
    } catch (error) {
      new Notice(`移動できませんでした: ${String(error)}`);
      return false;
    }
  }

  /** Quick search across pages (Markdown, HTML, and folder pages). */
  promptPageSearch(): void {
    new PageSwitcherModal(this.app, this).open();
  }

  /** Pick a page and put a [[link]] on the selected text (or at the cursor). */
  promptLinkInsert(view: MarkdownView): void {
    const selection = view.editor.getSelection();
    new PageSwitcherModal(this.app, this, {
      title: selection === "" ? "ページへのリンクを挿入" : "選択テキストにページのリンクを挿入",
      onPick: (path) => {
        const target = linkTargetFor(path);
        view.editor.replaceSelection(selection === "" ? `[[${target}]]` : `[[${target}|${selection}]]`);
      },
    }).open();
  }

  /** Opens (or reveals) the page tree in the left sidebar, where Notion keeps its tree. */
  async openTree(): Promise<void> {
    const workspace = this.app.workspace;
    const leftEl = (workspace.leftSplit as { containerEl?: HTMLElement }).containerEl;
    const existing = workspace.getLeavesOfType(TREE_VIEW_TYPE);
    for (const leaf of existing) {
      if (leftEl?.contains(leaf.view.containerEl)) {
        await workspace.revealLeaf(leaf);
        return;
      }
      // A tree that ended up in the right sidebar is moved to the left one.
      leaf.detach();
    }
    if (typeof workspace.ensureSideLeaf === "function") {
      const leaf = await workspace.ensureSideLeaf(TREE_VIEW_TYPE, "left", { active: true, reveal: true });
      await workspace.revealLeaf(leaf);
      return;
    }
    const leaf = workspace.getLeftLeaf(true);
    if (!leaf) {
      new Notice("サイドバーを開けませんでした。");
      return;
    }
    await leaf.setViewState({ type: TREE_VIEW_TYPE, active: true });
    await workspace.revealLeaf(leaf);
  }

  registerTreeView(view: PageTreeView): void {
    this.treeViews.add(view);
  }

  unregisterTreeView(view: PageTreeView): void {
    this.treeViews.delete(view);
  }

  refreshTree(): void {
    for (const view of this.treeViews) view.renderList();
  }

  highlightTree(): void {
    for (const view of this.treeViews) view.updateActive(this.app.workspace.getActiveFile()?.path ?? null);
  }

  isTreeCollapsed(folder: string): boolean {
    return this.collapsedFolders.has(folder);
  }

  toggleTreeFolder(folder: string): void {
    if (this.collapsedFolders.has(folder)) this.collapsedFolders.delete(folder);
    else this.collapsedFolders.add(folder);
    this.refreshTree();
  }

  /** Top-level rows of the sidebar page tree. */
  treeRoots(): TreeNode[] {
    if (!this.treeCache) this.treeCache = this.buildTreeChildren("");
    return this.treeCache;
  }

  /** Drops the cached tree after the vault layout, order, or icons change. */
  private invalidateTree(): void {
    this.treeCache = null;
  }

  private buildTreeChildren(folder: string): TreeNode[] {
    const exists = (target: string) => this.exists(target);
    const children = applyOrder(childrenOf(folder, this.childEntries(folder), exists), this.savedOrder(folder));
    return children.map((child) => {
      if (child.kind === "folder") {
        const folderPath = child.hasPage ? pageFolderOf(child.path, exists) : child.path;
        return {
          kind: "folder" as const,
          name: child.name,
          path: child.path,
          folderPath,
          hasPage: child.hasPage,
          children: this.buildTreeChildren(folderPath),
        };
      }
      return {
        kind: child.kind,
        name: child.name,
        path: child.path,
        folderPath: "",
        hasPage: false,
        children: [],
      };
    });
  }

  /** Moves a child up or down inside its own group and repaints the block. */
  private async moveChild(
    folder: string,
    path: string,
    delta: number,
    container: HTMLElement,
    sourcePath: string,
  ): Promise<void> {
    const exists = (target: string) => this.exists(target);
    const children = childrenOf(folder, this.childEntries(folder), exists);
    const next = moveInChildren(children, this.savedOrder(folder), path, delta);
    if (next === null) return;
    await this.saveOrder(folder, next);
    this.updateBlock(container, sourcePath, true);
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

  /** Everything a block shows, plus a signature used to skip unchanged repaints. */
  private buildBlockModel(path: string): BlockModel {
    const exists = (target: string) => this.exists(target);
    const crumbs = breadcrumbChain(path, exists);
    const isPage = isFolderPage(path, exists);
    const folder = pageFolderOf(path, exists);
    const children = isPage
      ? applyOrder(childrenOf(folder, this.childEntries(folder), exists), this.savedOrder(folder))
      : [];
    const parent = parentTargetOf(path, exists);
    const icon = this.iconOf(path);
    const signature = JSON.stringify({
      path,
      crumbs: crumbs.map((crumb) => [crumb.name, crumb.pagePath]),
      isPage,
      folder,
      parent,
      icon,
      children: children.map((child) => [child.path, child.name, child.kind, child.hasPage, this.iconOf(child.path)]),
    });
    return { path, crumbs, isPage, folder, address: pageAddress(path), parent, children, icon, signature };
  }

  /** Repaints a block only when something it shows has changed; keeps the filter text. */
  private updateBlock(container: HTMLElement, path: string, force = false): void {
    const model = this.buildBlockModel(path);
    if (!force && container.dataset.kantanPath === path && container.dataset.kantanSig === model.signature) {
      return;
    }
    const query = container.querySelector<HTMLInputElement>(".kantan-pages-filter")?.value ?? "";
    container.dataset.kantanPath = path;
    container.dataset.kantanSig = model.signature;
    this.paintBlock(container, model, query);
  }

  private paintBlock(container: HTMLElement, model: BlockModel, query: string): void {
    container.empty();
    const { path, crumbs, isPage, folder, address, parent, children, icon } = model;

    if (crumbs.length > 0) {
      const bar = container.createDiv({ cls: "kantan-pages-breadcrumb" });
      crumbs.forEach((crumb, index) => {
        if (index > 0) bar.createSpan({ text: "›" });
        const crumbPath = crumb.pagePath;
        if (crumbPath) {
          const link = bar.createEl("a", { text: crumb.name, href: crumbPath });
          link.addEventListener("click", (event) => {
            event.preventDefault();
            void this.openPath(crumbPath);
          });
        } else {
          bar.createSpan({ text: crumb.name });
        }
      });
    }

    const addressRow = container.createDiv({ cls: "kantan-pages-address" });
    const iconButton = addressRow.createEl("button", {
      cls: "kantan-pages-page-icon",
      text: icon ?? "＋",
      attr: { type: "button", "aria-label": "アイコンを選ぶ" },
    });
    iconButton.title = "アイコンを選ぶ";
    iconButton.addEventListener("click", (event) => {
      event.preventDefault();
      new IconPickerModal(this.app, icon ?? "", async (emoji) => {
        await this.setIcon(path, emoji);
        this.updateBlock(container, path, true);
      }).open();
    });
    setIcon(addressRow.createSpan({ cls: "kantan-pages-icon" }), "link");
    const addressText = addressRow.createEl("code", {
      text: address,
      cls: "kantan-pages-address-text",
      attr: { role: "button", tabindex: "0", "aria-label": `${address} をコピー` },
    });
    addressText.title = "クリックでコピー";
    addressText.addEventListener("click", async (event) => {
      event.preventDefault();
      await navigator.clipboard.writeText(address);
      new Notice(`コピーしました: ${address}`);
    });
    addressText.addEventListener("keydown", async (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      await navigator.clipboard.writeText(address);
      new Notice(`コピーしました: ${address}`);
    });

    // The page menu, in Notion's "…" position: rename, move and delete live here.
    const more = addressRow.createEl("button", {
      cls: "kantan-pages-more",
      attr: { type: "button", "aria-label": "ページのメニュー（名前の変更・移動・削除）" },
    });
    setIcon(more, "more-horizontal");
    more.title = "ページのメニュー（名前の変更・移動・削除）";
    more.addEventListener("click", (event) => {
      event.preventDefault();
      void this.openPageInfo(path);
    });

    const parentInfo = parent;
    if (parentInfo) {
      const parentRow = container.createDiv({
        cls: parentInfo.pagePath ? "kantan-pages-parent" : "kantan-pages-parent is-missing",
      });
      setIcon(parentRow.createSpan({ cls: "kantan-pages-icon" }), "corner-left-up");
      parentRow.createSpan({ cls: "kantan-pages-parent-label", text: "親ページ：" });
      const target = parentInfo.pagePath;
      if (target) {
        const link = parentRow.createEl("a", { text: parentInfo.name, href: target });
        link.addEventListener("click", (event) => {
          event.preventDefault();
          void this.openPath(target);
        });
      } else {
        // The folder above has no page yet: offer to make one from here.
        parentRow.createSpan({ cls: "kantan-pages-parent-missing", text: `${parentInfo.name}（ページなし）` });
        const create = parentRow.createEl("a", { text: "つくる", cls: "kantan-pages-parent-create" });
        create.title = `${parentInfo.folder} のページを作る`;
        create.addEventListener("click", (event) => {
          event.preventDefault();
          void this.createPageForFolder(parentInfo.folder);
        });
      }
    }

    // Only a folder page has a container of its own. A plain note shows where it
    // belongs, without pretending its siblings are its children.
    if (!isPage) {
      if (!parentInfo) {
        container.createDiv({ cls: "kantan-pages-empty", text: "このノートはまだどのページにも入っていません。" });
      }
      return;
    }

    container.createDiv({ cls: "kantan-pages-children-title", text: "子ページ" });
    const list = container.createDiv({ cls: "kantan-pages-children" });
    const indexByPath = new Map<string, number>();
    children.forEach((child, index) => indexByPath.set(child.path, index));

    const drawChildren = (filterText: string) => {
      list.empty();
      const shown = filterChildren(children, filterText);
      for (const child of shown) {
        const index = indexByPath.get(child.path) ?? -1;
        this.renderChild({
          list,
          child,
          folder,
          container,
          sourcePath: path,
          canUp: sameGroupNeighbour(children, index, -1) >= 0,
          canDown: sameGroupNeighbour(children, index, 1) >= 0,
        });
      }
      if (shown.length === 0) {
        list.createDiv({
          cls: "kantan-pages-empty",
          text: filterText === "" ? "まだ子ページがありません。" : "見つかりません。",
        });
      }
      const addFolder = list.createEl("button", {
        cls: "kantan-pages-child is-new",
        attr: { type: "button" },
      });
      setIcon(addFolder.createSpan({ cls: "kantan-pages-icon" }), "folder-plus");
      addFolder.createSpan({ text: "子ページ（フォルダ）を作成" });
      addFolder.addEventListener("click", () => this.promptFolderPage(folder));

      const addNote = list.createEl("button", {
        cls: "kantan-pages-child is-new",
        attr: { type: "button" },
      });
      setIcon(addNote.createSpan({ cls: "kantan-pages-icon" }), "file-plus");
      addNote.createSpan({ text: "子ノートを作成" });
      addNote.addEventListener("click", () => this.promptChildNote(folder));
    };

    const showFilter = children.length > 4;
    let filterText = "";
    if (showFilter) {
      const filter = container.createEl("input", {
        type: "text",
        cls: "kantan-pages-filter",
        attr: { placeholder: "子ページを絞り込む", "aria-label": "子ページを絞り込む" },
      });
      filter.value = query;
      filterText = query;
      filter.addEventListener("input", () => drawChildren(filter.value));
    }
    drawChildren(filterText);
  }

  private renderChild(args: {
    list: HTMLElement;
    child: ChildEntry;
    folder: string;
    container: HTMLElement;
    sourcePath: string;
    canUp: boolean;
    canDown: boolean;
  }): void {
    const { list, child, folder, container, sourcePath, canUp, canDown } = args;
    const row = list.createDiv({
      cls: "kantan-pages-child",
      attr: { role: "button", tabindex: "0" },
    });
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
    const up = controls.createEl("button", {
      cls: canUp ? "kantan-pages-order-button" : "kantan-pages-order-button is-disabled",
      text: "↑",
      attr: { type: "button", "aria-label": `${child.name} を上へ` },
    });
    up.title = "上へ";
    up.disabled = !canUp;
    up.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.moveChild(folder, child.path, -1, container, sourcePath);
    });
    const down = controls.createEl("button", {
      cls: canDown ? "kantan-pages-order-button" : "kantan-pages-order-button is-disabled",
      text: "↓",
      attr: { type: "button", "aria-label": `${child.name} を下へ` },
    });
    down.title = "下へ";
    down.disabled = !canDown;
    down.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.moveChild(folder, child.path, 1, container, sourcePath);
    });

    const open = (peek: boolean) => {
      if (child.kind === "folder" && !child.hasPage) {
        // A folder without a page: offer to make one from the folder name.
        this.promptFolderPage(folderOf(`${child.path}/x`));
        return;
      }
      if (peek && this.peekChildPages()) void this.openPeek(child.path);
      else void this.openPath(child.path);
    };
    row.title = "Option+クリック（Mac）で右のオーバーレイに開く";
    row.addEventListener("click", (event) => {
      open(event.altKey || event.metaKey || event.ctrlKey);
    });
    row.addEventListener("keydown", (event) => {
      if (event.target !== row) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open(event.altKey || event.metaKey || event.ctrlKey);
      }
    });
  }

  /** Opens the first candidate path that exists. */
  /** Parent and children of any page, for the page-info modal. */
  pageInfo(path: string): { parent: ParentTarget | null; children: ChildEntry[] } {
    const exists = (target: string) => this.exists(target);
    const folder = pageFolderOf(path, exists);
    const children = applyOrder(childrenOf(folder, this.childEntries(folder), exists), this.savedOrder(folder));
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

  /**
   * Notion's side peek: open the page in a real editor inside the right
   * sidebar, floated over the workspace so the page behind it stays visible.
   */
  async openPeek(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      new Notice(`見つかりません: ${path}`);
      return;
    }
    if (!path.toLowerCase().endsWith(".md")) {
      // HTML pages cannot be edited as markdown; open them in the main view.
      await this.openPath(path);
      this.closePeek();
      return;
    }
    const workspace = this.app.workspace;
    let leaf = this.peekLeaf;
    if (!leaf || !leaf.view?.containerEl?.isConnected) {
      leaf = workspace.getRightLeaf(true);
      if (!leaf) {
        new Notice("右サイドバーを開けませんでした。");
        return;
      }
      this.peekLeaf = leaf;
    }
    await leaf.openFile(file, { active: false });
    const tabs = leaf.view.containerEl.closest<HTMLElement>(".workspace-tabs");
    if (tabs) {
      tabs.addClass("kantan-pages-peek-tabs");
      this.peekTabsEl = tabs;
    }
    const rightSplit = workspace.rightSplit as { expand?: () => void; collapsed?: boolean };
    if (rightSplit.collapsed) {
      if (typeof rightSplit.expand === "function") rightSplit.expand();
      else await workspace.revealLeaf(leaf);
    }
    document.body.addClass("kantan-pages-peek-open");
    this.ensurePeekResizer();
    this.registerPeekKey();
  }

  closePeek(): void {
    document.body.removeClass("kantan-pages-peek-open");
    document.body.style.removeProperty("--kantan-peek-width");
    if (this.peekTabsEl) {
      this.peekTabsEl.removeClass("kantan-pages-peek-tabs");
      this.peekTabsEl = null;
    }
    if (this.peekLeaf) {
      try {
        this.peekLeaf.detach();
      } catch {
        // Already closed by the user.
      }
      this.peekLeaf = null;
    }
    this.peekResizer?.remove();
    this.peekResizer = null;
    if (this.peekKeyHandler) {
      document.removeEventListener("keydown", this.peekKeyHandler, true);
      this.peekKeyHandler = null;
    }
  }

  peekOpen(): boolean {
    return (
      document.body.hasClass("kantan-pages-peek-open") &&
      !!this.peekLeaf &&
      !!this.peekLeaf.view?.containerEl?.isConnected
    );
  }

  private peekFile(): TFile | null {
    const view = this.peekLeaf?.view as { file?: TFile } | undefined;
    return view?.file instanceof TFile ? view.file : null;
  }

  /** A drag handle on the left edge so the overlay can be resized like Notion's peek. */
  private ensurePeekResizer(): void {
    if (this.peekResizer?.isConnected) return;
    const split = (this.app.workspace.rightSplit as { containerEl?: HTMLElement }).containerEl;
    if (!split) return;
    const resizer = split.createDiv({ cls: "kantan-pages-peek-resizer" });
    this.peekResizer = resizer;
    resizer.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = split.getBoundingClientRect().width;
      const onMove = (move: PointerEvent) => {
        const wanted = startWidth + (startX - move.clientX);
        const max = Math.max(420, window.innerWidth - 360);
        const width = Math.min(Math.max(wanted, 360), max);
        document.body.style.setProperty("--kantan-peek-width", `${Math.round(width)}px`);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
  }

  private registerPeekKey(): void {
    if (this.peekKeyHandler) return;
    this.peekKeyHandler = (event) => {
      if (event.key !== "Escape") return;
      const active = document.activeElement as HTMLElement | null;
      // While typing in the peek, Escape belongs to the editor (autocomplete etc.).
      if (active?.closest(".kantan-pages-peek-tabs")) return;
      this.closePeek();
    };
    document.addEventListener("keydown", this.peekKeyHandler, true);
  }
  /** Direct children of one folder, read from the folder node (no vault-wide scan). */
  private childEntries(folder: string): VaultEntry[] {
    const node = folder === "" ? this.app.vault.getRoot() : this.app.vault.getAbstractFileByPath(folder);
    if (!(node instanceof TFolder)) return [];
    return node.children.map((child) => ({
      path: child.path,
      kind: child instanceof TFolder ? "folder" : "file",
    }));
  }

  /** All entries below one folder, for the delete confirmation count. */
  private entriesUnder(folder: string): VaultEntry[] {
    const node = this.app.vault.getAbstractFileByPath(folder);
    if (!(node instanceof TFolder)) return [];
    const entries: VaultEntry[] = [];
    const walk = (dir: TFolder) => {
      for (const child of dir.children) {
        if (child instanceof TFolder) {
          entries.push({ path: child.path, kind: "folder" });
          walk(child);
        } else {
          entries.push({ path: child.path, kind: "file" });
        }
      }
    };
    walk(node);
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
        .setName("移動")
        .setDesc("別のページの下へ、フォルダごと移します。")
        .addButton((button) =>
          button.setButtonText("移動").onClick(() => {
            this.close();
            this.pages.promptMove(this.path);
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

class MovePageModal extends Modal {
  private readonly pages: KantanPagesPlugin;
  private readonly path: string;
  private readonly targets: MoveTargetInfo[];

  constructor(app: App, pages: KantanPagesPlugin, path: string, targets: MoveTargetInfo[]) {
    super(app);
    this.pages = pages;
    this.path = path;
    this.targets = targets;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "ページを移動" });
    contentEl.createEl("p", {
      cls: "kantan-pages-empty",
      text: `${pageAddress(this.path)} を別のページの下に移します。`,
    });
    const filter = contentEl.createEl("input", {
      type: "text",
      cls: "kantan-pages-filter",
      attr: { placeholder: "移動先のページを絞り込む", "aria-label": "移動先を絞り込む" },
    });
    const list = contentEl.createDiv({ cls: "kantan-pages-children" });

    const draw = (query: string) => {
      list.empty();
      const text = query.trim().toLowerCase();
      // Always offered: back to the top level.
      const rootRow = list.createDiv({ cls: "kantan-pages-child", attr: { role: "button", tabindex: "0" } });
      setIcon(rootRow.createSpan({ cls: "kantan-pages-icon" }), "corner-left-up");
      rootRow.createSpan({ text: "（最上位）" });
      const chooseRoot = () => {
        void this.choose("");
      };
      rootRow.addEventListener("click", chooseRoot);
      rootRow.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          chooseRoot();
        }
      });
      const shown = this.targets.filter(
        (target) => text === "" || target.label.toLowerCase().includes(text) || target.folder.toLowerCase().includes(text),
      );
      for (const target of shown) {
        const row = list.createDiv({ cls: "kantan-pages-child", attr: { role: "button", tabindex: "0" } });
        if (target.icon) row.createSpan({ cls: "kantan-pages-emoji", text: target.icon });
        else setIcon(row.createSpan({ cls: "kantan-pages-icon" }), "folder");
        row.createSpan({ text: target.label });
        const choose = () => {
          void this.choose(target.folder);
        };
        row.addEventListener("click", choose);
        row.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            choose();
          }
        });
      }
      if (shown.length === 0 && text !== "") {
        list.createDiv({ cls: "kantan-pages-empty", text: "見つかりません。" });
      }
    };
    filter.addEventListener("input", () => draw(filter.value));
    draw("");
    window.setTimeout(() => filter.focus(), 0);
  }

  private async choose(folder: string): Promise<void> {
    const moved = await this.pages.movePage(this.path, folder);
    if (moved) this.close();
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

interface PageSwitcherOptions {
  title?: string;
  onPick?: (path: string) => void;
}

class PageSwitcherModal extends Modal {
  private readonly pages: KantanPagesPlugin;
  private readonly title: string;
  private readonly onPick?: (path: string) => void;
  private pagesIndex: Array<{ path: string; lower: string; label: string; icon: string | null }> = [];
  private rows: Array<{ path: string; label: string; icon: string | null }> = [];
  private rowEls: HTMLElement[] = [];
  private selected = 0;
  private listEl!: HTMLElement;

  constructor(app: App, pages: KantanPagesPlugin, options: PageSwitcherOptions = {}) {
    super(app);
    this.pages = pages;
    this.title = options.title ?? "ページを検索して開く";
    this.onPick = options.onPick;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: this.title });
    const input = contentEl.createEl("input", {
      type: "text",
      cls: "kantan-pages-filter",
      attr: { placeholder: "ページ名またはパス（例: タスク）", "aria-label": "ページを検索" },
    });
    this.listEl = contentEl.createDiv({ cls: "kantan-pages-children kantan-pages-switcher" });
    // Sort once: the list is pre-sorted and only filtered while typing.
    this.pagesIndex = this.app.vault
      .getFiles()
      .filter((file) => isPageFile(file.path))
      .sort((left, right) => left.path.localeCompare(right.path, "ja"))
      .map((file) => ({
        path: file.path,
        lower: file.path.toLowerCase(),
        label: pageAddress(file.path),
        icon: this.pages.iconOf(file.path),
      }));
    input.addEventListener("input", () => {
      this.selected = 0;
      this.render(input.value);
    });
    input.addEventListener("keydown", (event) => this.onKey(event));
    this.render("");
    window.setTimeout(() => input.focus(), 0);
  }

  private render(query: string): void {
    this.listEl.empty();
    this.rowEls = [];
    const { shown, total } = matchPageRows(this.pagesIndex, query);
    this.rows = shown;
    if (this.selected >= this.rows.length) this.selected = 0;
    this.rows.forEach((row, index) => {
      const el = this.listEl.createDiv({
        cls: index === this.selected ? "kantan-pages-child is-selected" : "kantan-pages-child",
        attr: { role: "option" },
      });
      if (row.icon) el.createSpan({ cls: "kantan-pages-emoji", text: row.icon });
      else setIcon(el.createSpan({ cls: "kantan-pages-icon" }), row.path.toLowerCase().endsWith(".html") ? "globe" : "file-text");
      el.createSpan({ text: row.label });
      el.addEventListener("click", () => this.openFile(row.path));
      this.rowEls.push(el);
    });
    if (this.rows.length === 0) {
      this.listEl.createDiv({ cls: "kantan-pages-empty", text: "見つかりません。" });
    }
    if (total > shown.length) {
      this.listEl.createDiv({
        cls: "kantan-pages-empty",
        text: `ほかに ${total - shown.length} 件あります。絞り込んでください。`,
      });
    }
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (this.rows.length === 0) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      this.selected = (this.selected + delta + this.rows.length) % this.rows.length;
      // Move the highlight without rebuilding the rows.
      this.rowEls.forEach((el, index) => el.toggleClass("is-selected", index === this.selected));
      this.rowEls[this.selected]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = this.rows[this.selected];
      if (row) this.openFile(row.path);
    }
  }

  private openFile(path: string): void {
    this.close();
    if (this.onPick) this.onPick(path);
    else void this.pages.openByPath(path);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class PageTreeView extends ItemView {
  private readonly pages: KantanPagesPlugin;
  private query = "";
  private listEl: HTMLElement | null = null;
  private readonly rowByPath = new Map<string, HTMLElement>();
  private readonly nodeByPath = new Map<string, TreeNode>();
  private activePath: string | null = null;
  private hoverActionsEl: HTMLElement | null = null;
  private addButton: HTMLButtonElement | null = null;
  private moreButton: HTMLButtonElement | null = null;
  private hoveredPath: string | null = null;
  private draggingPath: string | null = null;
  private dropTargetPath: string | null = null;
  private dropMode: TreeDropMode | null = null;

  constructor(leaf: WorkspaceLeaf, pages: KantanPagesPlugin) {
    super(leaf);
    this.pages = pages;
  }

  override getViewType(): string {
    return TREE_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "かんたんページ";
  }

  override getIcon(): string {
    return "folder-tree";
  }

  override async onOpen(): Promise<void> {
    this.pages.registerTreeView(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("kantan-pages-tree");
    const header = contentEl.createDiv({ cls: "kantan-pages-tree-header" });
    const input = header.createEl("input", {
      type: "text",
      cls: "kantan-pages-filter",
      attr: { placeholder: "ページを絞り込む", "aria-label": "ページを絞り込む" },
    });
    input.addEventListener("input", () => {
      this.query = input.value;
      this.renderList();
    });
    this.listEl = contentEl.createDiv({ cls: "kantan-pages-tree-list" });
    // One hover toolbar is moved between rows, so rows stay light.
    const actions = contentEl.createDiv({ cls: "kantan-pages-tree-actions" });
    this.hoverActionsEl = actions;
    this.addButton = actions.createEl("button", {
      cls: "kantan-pages-tree-action",
      text: "+",
      attr: { type: "button", "data-kantan-action": "add", "aria-label": "子ページを作成", title: "子ページを作成" },
    });
    this.moreButton = actions.createEl("button", {
      cls: "kantan-pages-tree-action",
      text: "⋯",
      attr: { type: "button", "data-kantan-action": "more", "aria-label": "ページのメニュー", title: "ページのメニュー" },
    });
    // One delegated listener set for every row (no per-row listeners).
    this.listEl.addEventListener("click", (event) => this.onListClick(event));
    this.listEl.addEventListener("pointerover", (event) => this.onPointerOver(event));
    this.listEl.addEventListener("dragstart", (event) => this.onDragStart(event));
    this.listEl.addEventListener("dragover", (event) => this.onDragOver(event));
    this.listEl.addEventListener("dragleave", (event) => this.onDragLeave(event));
    this.listEl.addEventListener("drop", (event) => this.onDrop(event));
    this.listEl.addEventListener("dragend", () => this.clearDragState());
    this.renderList();
    const footer = contentEl.createDiv({ cls: "kantan-pages-tree-footer" });
    const newButton = footer.createEl("button", {
      cls: "kantan-pages-tree-new",
      attr: { type: "button" },
    });
    setIcon(newButton.createSpan({ cls: "kantan-pages-icon" }), "plus");
    newButton.createSpan({ text: "新しいページ" });
    newButton.addEventListener("click", () => this.pages.promptNewPage());
  }

  override async onClose(): Promise<void> {
    this.pages.unregisterTreeView(this);
  }

  /** Rebuilds the tree, keeping the filter text. */
  renderList(): void {
    const list = this.listEl;
    if (!list) return;
    list.empty();
    this.rowByPath.clear();
    this.nodeByPath.clear();
    this.dropTargetPath = null;
    this.dropMode = null;
    const query = this.query.trim().toLowerCase();
    const roots = this.pages.treeRoots();
    const shown = query === "" ? roots : this.filterTree(roots, query);
    const active = this.app.workspace.getActiveFile()?.path ?? null;
    this.activePath = active;
    if (shown.length === 0) {
      this.hoveredPath = null;
      list.createDiv({ cls: "kantan-pages-empty", text: query === "" ? "ページがありません。" : "見つかりません。" });
      return;
    }
    for (const node of shown) this.renderNode(list, node, 0, query, active);
    if (this.hoveredPath) {
      const row = this.rowByPath.get(this.hoveredPath);
      const node = this.nodeByPath.get(this.hoveredPath);
      if (row && node) this.attachActions(row, node);
      else this.hoveredPath = null;
    }
  }

  updateActive(activePath: string | null): void {
    if (!this.listEl) return;
    if (this.activePath === activePath) return;
    if (this.activePath) this.rowByPath.get(this.activePath)?.removeClass("is-active");
    if (activePath) this.rowByPath.get(activePath)?.addClass("is-active");
    this.activePath = activePath;
  }

  /** Filters the tree once, keeping only matching rows and their ancestors. */
  private filterTree(nodes: TreeNode[], query: string): TreeNode[] {
    const result: TreeNode[] = [];
    for (const node of nodes) {
      const children = this.filterTree(node.children, query);
      const self = node.name.toLowerCase().includes(query) || node.path.toLowerCase().includes(query);
      if (self || children.length > 0) result.push({ ...node, children });
    }
    return result;
  }

  private renderNode(list: HTMLElement, node: TreeNode, depth: number, query: string, active: string | null): void {
    const row = list.createDiv({ cls: "kantan-pages-tree-row" });
    row.dataset.path = node.path;
    this.rowByPath.set(node.path, row);
    this.nodeByPath.set(node.path, node);
    row.style.setProperty("--kantan-depth", String(depth));
    if (node.path === active) row.addClass("is-active");
    if (node.kind === "folder" && !node.hasPage) row.addClass("is-unpaged");
    const hasChildren = node.kind === "folder" && node.children.length > 0;
    const collapsed = query === "" && node.kind === "folder" && this.pages.isTreeCollapsed(node.folderPath);
    const twist = row.createEl("button", {
      cls: "kantan-pages-tree-twist",
      attr: {
        type: "button",
        "data-kantan-action": "toggle",
        "aria-label": hasChildren ? (collapsed ? "展開" : "折りたたむ") : "",
      },
    });
    if (hasChildren) setIcon(twist, collapsed ? "chevron-right" : "chevron-down");
    else twist.addClass("is-empty");
    const emoji = this.pages.iconOf(node.path);
    if (emoji) row.createSpan({ cls: "kantan-pages-emoji", text: emoji });
    else setIcon(row.createSpan({ cls: "kantan-pages-icon" }), node.kind === "folder" ? "folder" : node.kind === "html" ? "globe" : "file-text");
    row.createSpan({ cls: "kantan-pages-tree-name", text: node.name });
    const draggable = node.kind !== "folder" || node.hasPage;
    if (draggable) {
      row.draggable = true;
      row.addClass("is-draggable");
      row.title = "ドラッグで並び替え・移動／Option+クリックで右のオーバーレイ";
    } else {
      row.title = "クリックで開閉";
    }
    if (hasChildren && !collapsed) {
      for (const child of node.children) this.renderNode(list, child, depth + 1, query, active);
    }
  }

  private attachActions(row: HTMLElement, node: TreeNode): void {
    const actions = this.hoverActionsEl;
    if (!actions) return;
    if (actions.parentElement !== row) row.appendChild(actions);
    this.hoveredPath = node.path;
    const canAdd = node.kind === "folder";
    const canMore = node.kind !== "folder" || node.hasPage;
    if (this.addButton) {
      this.addButton.hidden = !canAdd;
      this.addButton.setAttribute("aria-label", node.name + " に子ページを作成");
    }
    if (this.moreButton) {
      this.moreButton.hidden = !canMore;
      this.moreButton.setAttribute("aria-label", node.name + " のメニュー");
    }
  }

  private onPointerOver(event: Event): void {
    const target = event.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>(".kantan-pages-tree-row");
    if (!row || !this.listEl?.contains(row)) return;
    const node = this.nodeByPath.get(row.dataset.path ?? "");
    if (!node) return;
    if (this.hoveredPath === node.path && this.hoverActionsEl?.parentElement === row) return;
    this.attachActions(row, node);
  }

  private onListClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const row = target.closest<HTMLElement>(".kantan-pages-tree-row");
    if (!row || !this.listEl?.contains(row)) return;
    const node = this.nodeByPath.get(row.dataset.path ?? "");
    if (!node) return;
    const actionEl = target.closest<HTMLElement>("[data-kantan-action]");
    const action = actionEl?.dataset.kantanAction;
    if (action === "toggle") {
      event.stopPropagation();
      if (node.kind === "folder" && node.children.length > 0) this.pages.toggleTreeFolder(node.folderPath);
      return;
    }
    if (action === "add") {
      event.stopPropagation();
      if (node.kind === "folder") this.pages.promptFolderPage(node.folderPath);
      return;
    }
    if (action === "more") {
      event.stopPropagation();
      if (node.kind !== "folder" || node.hasPage) void this.pages.openPageInfo(node.path);
      return;
    }
    if (target.closest(".kantan-pages-tree-actions")) return;
    if (node.kind === "folder" && !node.hasPage) {
      this.pages.toggleTreeFolder(node.folderPath);
      return;
    }
    const peek = event.altKey || event.metaKey || event.ctrlKey;
    if (peek && this.pages.peekChildPages()) void this.pages.openPeek(node.path);
    else void this.pages.openByPath(node.path);
  }

  private nodeHit(event: Event): { node: TreeNode; row: HTMLElement } | null {
    const target = event.target as HTMLElement | null;
    if (!target) return null;
    const row = target.closest<HTMLElement>(".kantan-pages-tree-row");
    if (!row || !this.listEl?.contains(row)) return null;
    const node = this.nodeByPath.get(row.dataset.path ?? "");
    return node ? { node, row } : null;
  }

  private onDragStart(event: DragEvent): void {
    const hit = this.nodeHit(event);
    if (!hit || !hit.row.draggable) {
      event.preventDefault();
      return;
    }
    this.draggingPath = hit.node.path;
    this.clearDropIndicator();
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", hit.node.path);
    }
    window.setTimeout(() => {
      if (this.draggingPath === hit.node.path) this.rowByPath.get(hit.node.path)?.addClass("is-dragging");
    }, 0);
  }

  private onDragOver(event: DragEvent): void {
    if (!this.draggingPath) return;
    const dragged = this.nodeByPath.get(this.draggingPath);
    if (!dragged) return;
    const hit = this.nodeHit(event);
    if (!hit) {
      this.clearDropIndicator();
      return;
    }
    const mode = this.dropModeFor(dragged, hit.node, hit.row, event.clientY);
    if (!mode) {
      this.clearDropIndicator();
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    this.setDropIndicator(hit.node.path, mode);
  }

  private onDragLeave(event: DragEvent): void {
    const related = event.relatedTarget as Node | null;
    if (!related || !this.listEl?.contains(related)) this.clearDropIndicator();
  }

  private onDrop(event: DragEvent): void {
    if (!this.draggingPath) return;
    const dragged = this.nodeByPath.get(this.draggingPath);
    const hit = this.nodeHit(event);
    if (!dragged || !hit) {
      this.clearDragState();
      return;
    }
    const mode = this.dropModeFor(dragged, hit.node, hit.row, event.clientY);
    this.clearDragState();
    if (!mode) return;
    event.preventDefault();
    void this.performDrop(dragged, hit.node, mode);
  }

  private async performDrop(dragged: TreeNode, target: TreeNode, mode: TreeDropMode): Promise<void> {
    const moved = await this.pages.dropTreeNode(dragged, target, mode);
    if (moved && mode === "inside" && target.kind === "folder" && this.pages.isTreeCollapsed(target.folderPath)) {
      this.pages.toggleTreeFolder(target.folderPath);
    }
  }

  private dropModeFor(
    dragged: TreeNode,
    target: TreeNode,
    row: HTMLElement,
    clientY: number,
  ): TreeDropMode | null {
    if (dragged.path === target.path) return null;
    const sameParent =
      this.pages.treeNodeParentFolder(dragged) === this.pages.treeNodeParentFolder(target);
    const sameGroup = (dragged.kind === "folder") === (target.kind === "folder");
    if (target.kind === "folder") {
      const canInside = this.pages.canDropIntoFolder(dragged, target.folderPath);
      if (!sameParent) return canInside ? "inside" : null;
      const rect = row.getBoundingClientRect();
      const ratio = (clientY - rect.top) / Math.max(rect.height, 1);
      if (sameGroup) {
        if (ratio < 0.25) return "before";
        if (ratio > 0.75) return "after";
      }
      return canInside ? "inside" : null;
    }
    if (!sameParent || !sameGroup) return null;
    const rect = row.getBoundingClientRect();
    const ratio = (clientY - rect.top) / Math.max(rect.height, 1);
    return ratio < 0.5 ? "before" : "after";
  }

  private setDropIndicator(path: string, mode: TreeDropMode): void {
    if (this.dropTargetPath === path && this.dropMode === mode) return;
    this.clearDropIndicator();
    const row = this.rowByPath.get(path);
    if (!row) return;
    this.dropTargetPath = path;
    this.dropMode = mode;
    row.addClass(mode === "before" ? "is-drop-before" : mode === "after" ? "is-drop-after" : "is-drop-inside");
  }

  private clearDropIndicator(): void {
    if (this.dropTargetPath) {
      const row = this.rowByPath.get(this.dropTargetPath);
      if (row) {
        row.removeClass("is-drop-before");
        row.removeClass("is-drop-after");
        row.removeClass("is-drop-inside");
      }
    }
    this.dropTargetPath = null;
    this.dropMode = null;
  }

  private clearDragState(): void {
    if (this.draggingPath) this.rowByPath.get(this.draggingPath)?.removeClass("is-dragging");
    this.draggingPath = null;
    this.clearDropIndicator();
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
      .setName("起動時にページツリーをサイドバーに開く")
      .setDesc("左サイドバーにページの階層を出します（Notion と同じ位置）。コマンド「ページツリーをサイドバーに表示」からも開けます。")
      .addToggle((toggle) =>
        toggle.setValue(this.pages.openTreeOnStart()).onChange(async (value) => {
          await this.pages.setOpenTreeOnStart(value);
        }),
      );

    new Setting(containerEl)
      .setName("Option+クリックで右のオーバーレイに開く（サイドピーク）")
      .setDesc("Notion と同じく、ページを Option+クリック（Mac）／Alt+クリックで、メインを残したまま右のオーバーレイ（編集できるエディタ）で開きます。通常のクリックはメインで開きます。")
      .addToggle((toggle) =>
        toggle.setValue(this.pages.peekChildPages()).onChange(async (value) => {
          await this.pages.setPeekChildPages(value);
        }),
      );

    containerEl.createEl("p", {
      text: "フォルダの表紙は、フォルダの中に作ります（プロジェクトA/プロジェクトA.md）。フォルダの隣に表紙がある形は、読み取りだけ対応しています（Notion から書き出した vault など）。",
    });
    containerEl.createEl("p", {
      cls: "kantan-pages-empty",
      text: "ページの名前の変更・移動・削除は、ページの「…」メニューかコマンドから行います。フォルダと表紙は一緒に移り、アイコンと並び順もついてきます。",
    });
  }
}
