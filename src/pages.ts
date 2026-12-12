/**
 * Pure helpers for the folder-page model. A "folder page" is a note inside a
 * folder that carries the folder's name, so the folder itself becomes a page:
 *   Projects/Projects.md      ← the page for Projects/
 *   Projects/会議.md          ← a child note
 *   Projects/設計/設計.md     ← the page for a child folder
 * No metadata is needed: the relationship is the path itself.
 */

/** Strips empty and "." segments. */
export function splitPath(path: string): string[] {
  return path
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".");
}

/** The folder a note sits in ("" for the vault root). */
export function folderOf(path: string): string {
  const parts = splitPath(path);
  parts.pop();
  return parts.join("/");
}

/** Extensions that can act as a page. HTML pages render through HTML Docs. */
export const PAGE_EXTENSIONS = [".md", ".html"];

/** The file name without a page extension. */
export function stemOf(path: string): string {
  const name = splitPath(path).pop() ?? "";
  return name.replace(/\.(md|html)$/i, "");
}

/** True when the file can hold a page. */
export function isPageFile(path: string): boolean {
  return PAGE_EXTENSIONS.some((extension) => path.toLowerCase().endsWith(extension));
}

/** The note that represents a folder, as Markdown (what creation uses). */
export function folderPagePath(folder: string): string {
  const parts = splitPath(folder);
  const name = parts[parts.length - 1] ?? "";
  return parts.length === 0 ? "" : `${parts.join("/")}/${name}.md`;
}

/** Every file that can represent a folder: Markdown first, then HTML. */
export function folderPageCandidates(folder: string): string[] {
  const parts = splitPath(folder);
  const name = parts[parts.length - 1] ?? "";
  if (parts.length === 0) return [];
  return PAGE_EXTENSIONS.map((extension) => `${parts.join("/")}/${name}${extension}`);
}

/** True when this path is the page representing its own folder. */
export function isFolderPage(path: string): boolean {
  const folder = folderOf(path);
  if (folder === "") return false;
  return folderPageCandidates(folder).includes(path);
}

/** A folder path and the note that represents it (null when there is none). */
export interface Crumb {
  folder: string;
  name: string;
  pagePath: string | null;
}

/**
 * The chain of folders above a note, outermost first, skipping the folder the
 * note itself represents. `exists` tells whether a folder page is present.
 */
export function breadcrumbChain(
  path: string,
  exists: (path: string) => boolean,
): Crumb[] {
  const folder = folderOf(path);
  if (folder === "") return [];
  const parts = splitPath(folder);
  // A folder page represents its own folder, so that folder is not an ancestor
  // of itself: show the folders above it instead.
  if (isFolderPage(path)) parts.pop();
  const crumbs: Crumb[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const current = parts.slice(0, index + 1).join("/");
    const pagePath = folderPageCandidates(current).find((candidate) => exists(candidate)) ?? null;
    crumbs.push({ folder: current, name: parts[index] ?? "", pagePath });
  }
  return crumbs;
}

export interface ChildEntry {
  /** Display name without the extension */
  name: string;
  /** Path of the file that should open (the folder page for a folder). */
  path: string;
  kind: "note" | "folder" | "html";
  /** True when the folder has its own page. */
  hasPage: boolean;
}

export interface VaultEntry {
  path: string;
  kind: "file" | "folder";
}

/**
 * Immediate children of a folder, folders first. The folder's own page and
 * hidden paths (dot folders) are skipped. A folder is listed whether or not it
 * has a page; `hasPage` says whether opening it goes to a note.
 */
export function childrenOf(folder: string, entries: VaultEntry[], exists: (path: string) => boolean): ChildEntry[] {
  const target = splitPath(folder).join("/");
  const folders: ChildEntry[] = [];
  const notes: ChildEntry[] = [];
  for (const entry of entries) {
    const parent = folderOf(entry.path);
    if (parent !== target) continue;
    const name = splitPath(entry.path).pop() ?? "";
    if (entry.kind === "folder") {
      if (name.startsWith(".")) continue;
      const pagePath = folderPageCandidates(entry.path).find((candidate) => exists(candidate)) ?? null;
      folders.push({ name, path: pagePath ?? entry.path, kind: "folder", hasPage: pagePath !== null });
      continue;
    }
    if (!isPageFile(entry.path)) continue;
    if (isFolderPage(entry.path)) continue;
    const isHtml = entry.path.toLowerCase().endsWith(".html");
    notes.push({
      name: stemOf(entry.path),
      path: entry.path,
      kind: isHtml ? "html" : "note",
      hasPage: false,
    });
  }
  const byName = (left: ChildEntry, right: ChildEntry) =>
    left.name.localeCompare(right.name, "ja");
  return [...folders.sort(byName), ...notes.sort(byName)];
}

/** Where a new child folder page should live. */
export function childFolderPagePath(folder: string, name: string): string {
  const trimmed = name.trim().replace(/[\\/:*?"<>|]/g, "").replace(/^\.+/, "");
  const safe = trimmed === "" ? "無題" : trimmed;
  return folder === "" ? `${safe}/${safe}.md` : `${folder}/${safe}/${safe}.md`;
}

/** Where a new child note should live. */
export function childNotePath(folder: string, name: string): string {
  const trimmed = name.trim().replace(/[\\/:*?"<>|]/g, "").replace(/^\.+/, "");
  const safe = trimmed === "" ? "無題" : trimmed.replace(/\.(md|html)$/i, "");
  return folder === "" ? `${safe}.md` : `${folder}/${safe}.md`;
}

/** The body a new child note starts with, so it shows its parent page too. */
export function noteTemplate(_name: string): string {
  return `ここに書きます。

\`\`\`kantan-pages
\`\`\`
`;
}

/** The body a new folder page starts with. */
export function folderPageTemplate(_name: string): string {
  // The note's own name already shows as the title, so no heading here.
  return `ここに説明を書きます。

\`\`\`kantan-pages
\`\`\`
`;
}

/** True when the explorer row for this note is the note that represents its folder. */
export function isSelfPageRow(path: string): boolean {
  return isFolderPage(path);
}

/** The note to open when a folder row is clicked, or null when it has no page. */
export function pageToOpenForFolder(folder: string, exists: (path: string) => boolean): string | null {
  return folderPageCandidates(folder).find((candidate) => exists(candidate)) ?? null;
}

/** The folder whose page is the parent of this note, or "" at the top. */
export function parentFolderOf(path: string): string {
  const folder = folderOf(path);
  // A folder page belongs to its own folder; its parent is one level higher.
  return isFolderPage(path) ? folderOf(folder) : folder;
}

/** The page that should be shown as "親ページ", or null when there is none. */
export function parentPageOf(path: string, exists: (path: string) => boolean): string | null {
  const folder = parentFolderOf(path);
  if (folder === "") return null;
  return folderPageCandidates(folder).find((candidate) => exists(candidate)) ?? null;
}

/**
 * Candidates to try when the user types a path. Notion has page URLs; here the
 * path is the address, so accept it with or without ".md", with a leading
 * slash, as a folder, or as an obsidian:// or markdown link.
 */
export function pathCandidates(input: string): string[] {
  let text = input.trim();
  if (text === "") return [];
  // Accept "[[note]]", "obsidian://kantan-pages?path=...", or a plain path.
  const wiki = /^\[\[(.+?)\]\]$/.exec(text);
  if (wiki) text = wiki[1] ?? "";
  const at = text.indexOf("path=");
  if (text.startsWith("obsidian://") && at >= 0) {
    text = decodeURIComponent(text.slice(at + 5).split("&")[0] ?? "");
  }
  text = text.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "").trim();
  if (text === "") return [];
  const withoutExtension = text.replace(/\.md$/i, "");
  const candidates = [text];
  // A folder means its page; a page name means the same-named folder's page.
  for (const extension of PAGE_EXTENSIONS) {
    if (!isPageFile(text)) candidates.push(`${text}${extension}`);
  }
  candidates.push(...folderPageCandidates(withoutExtension));
  return [...new Set(candidates.filter((candidate) => candidate !== ""))];
}

/** The address to show for a page: its vault path without the extension. */
export function pageAddress(path: string): string {
  return path.replace(/\.(md|html)$/i, "");
}
