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

/** Where a folder's page lives: inside the folder, or next to it. */
export type PageLayout = "inside" | "sibling";

/**
 * Every file that can represent a folder.
 *
 * "inside"  is `A/B/B.md` inside the folder — what Folder Notes calls
 *           Inside-Folder.
 * "sibling" is `A/B.md` next to `A/B/` — what Notion exports and what
 *           Nested Pages merges.
 * Both are accepted everywhere; the order says which one wins.
 */
export function folderPageCandidates(folder: string, layout: PageLayout = "inside"): string[] {
  const parts = splitPath(folder);
  const name = parts[parts.length - 1] ?? "";
  if (parts.length === 0) return [];
  const parent = parts.slice(0, -1).join("/");
  const inside = PAGE_EXTENSIONS.map((extension) => `${parts.join("/")}/${name}${extension}`);
  const sibling = PAGE_EXTENSIONS.map((extension) =>
    parent === "" ? `${name}${extension}` : `${parent}/${name}${extension}`,
  );
  return layout === "sibling" ? sibling : inside;
}

/** Both layouts, ordered by preference. */
export function allFolderPageCandidates(folder: string): string[] {
  return [...new Set([...folderPageCandidates(folder, "inside"), ...folderPageCandidates(folder, "sibling")])];
}

/** The sibling page path for a folder (the Notion export layout). */
export function siblingPagePath(folder: string): string {
  const parts = splitPath(folder);
  const name = parts[parts.length - 1] ?? "";
  if (parts.length === 0) return "";
  const parent = parts.slice(0, -1).join("/");
  return parent === "" ? `${name}.md` : `${parent}/${name}.md`;
}

/** True when this path is the page representing its own folder. */
export function isFolderPage(path: string, exists: (path: string) => boolean = () => false): boolean {
  const folder = folderOf(path);
  if (folder !== "" && allFolderPageCandidates(folder).includes(path)) return true;
  // Sibling layout: "A/B.md" is the page of the folder "A/B".
  const stem = stemOf(path);
  const parent = folderOf(path);
  const siblingFolder = parent === "" ? stem : `${parent}/${stem}`;
  if (siblingFolder === folder) return false;
  return exists(siblingFolder);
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
    const pagePath = allFolderPageCandidates(current).find((candidate) => exists(candidate)) ?? null;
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
      if (folder !== "" && entry.path === folder) continue;
      const pagePath = allFolderPageCandidates(entry.path).find((candidate) => exists(candidate)) ?? null;
      folders.push({ name, path: pagePath ?? entry.path, kind: "folder", hasPage: pagePath !== null });
      continue;
    }
    if (!isPageFile(entry.path)) continue;
    if (isFolderPage(entry.path, exists)) continue;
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

/** A safe page name: trimmed, no path or file-system characters, never empty. */
export function sanitizePageName(name: string): string {
  const trimmed = name.trim().replace(/[\\/:*?"<>|]/g, "").replace(/^\.+/, "");
  return trimmed === "" ? "無題" : trimmed;
}

/** Where a new child folder page should live. */
export function childFolderPagePath(folder: string, name: string, layout: PageLayout = "inside"): string {
  const safe = sanitizePageName(name);
  if (layout === "sibling") return folder === "" ? `${safe}.md` : `${folder}/${safe}.md`;
  return folder === "" ? `${safe}/${safe}.md` : `${folder}/${safe}/${safe}.md`;
}

/** Where a new child note should live. */
export function childNotePath(folder: string, name: string): string {
  const safe = sanitizePageName(name).replace(/\.(md|html)$/i, "");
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
  return allFolderPageCandidates(folder).find((candidate) => exists(candidate)) ?? null;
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
  return allFolderPageCandidates(folder).find((candidate) => exists(candidate)) ?? null;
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

/** The target to put inside [[...]] for a page: .md is dropped, other extensions stay. */
export function linkTargetFor(path: string): string {
  return path.toLowerCase().endsWith(".md") ? path.slice(0, -3) : path;
}

/** Where a note should move to become its own folder's page. */
export function pageConversionTarget(path: string, exists: (path: string) => boolean = () => false): string | null {
  if (!isPageFile(path) || isFolderPage(path, exists)) return null;
  const folder = folderOf(path);
  const stem = stemOf(path);
  const extension = path.toLowerCase().endsWith(".html") ? ".html" : ".md";
  const targetFolder = folder === "" ? stem : `${folder}/${stem}`;
  return `${targetFolder}/${stem}${extension}`;
}

/**
 * Applies a saved manual order to a children list. Children without a saved
 * position keep their alphabetical place after the ones that have one.
 */
export function applyOrder(children: ChildEntry[], order: string[]): ChildEntry[] {
  if (order.length === 0) return children;
  const rank = new Map<string, number>();
  order.forEach((path, index) => rank.set(path, index));
  const known = children.filter((child) => rank.has(child.path));
  const unknown = children.filter((child) => !rank.has(child.path));
  known.sort((left, right) => (rank.get(left.path) ?? 0) - (rank.get(right.path) ?? 0));
  // Folders stay above notes, and each group keeps its own order.
  const folders = [...known, ...unknown].filter((child) => child.kind === "folder");
  const rest = [...known, ...unknown].filter((child) => child.kind !== "folder");
  return [...folders, ...rest];
}

/** Moves one path inside an order list, returning a new list. */
export function moveInOrder(order: string[], path: string, delta: number): string[] {
  const index = order.indexOf(path);
  if (index < 0) return order;
  const next = index + delta;
  if (next < 0 || next >= order.length) return order;
  const copy = [...order];
  const [item] = copy.splice(index, 1);
  if (item === undefined) return order;
  copy.splice(next, 0, item);
  return copy;
}

/** Builds an order list from the current children when none is saved yet. */
export function orderFromChildren(children: ChildEntry[]): string[] {
  return children.map((child) => child.path);
}

/**
 * The folder a page stands for. A note inside its folder uses that folder; a
 * note next to a same-name folder uses the folder beside it.
 */
export function pageFolderOf(path: string, exists: (path: string) => boolean): string {
  const inside = folderOf(path);
  if (inside !== "" && allFolderPageCandidates(inside).includes(path)) return inside;
  const address = pageAddress(path);
  if (exists(address)) return address;
  return inside;
}

/** Filters children by name. An empty query keeps everything. */
export function filterChildren(children: ChildEntry[], query: string): ChildEntry[] {
  const text = query.trim().toLowerCase();
  if (text === "") return children;
  return children.filter((child) => child.name.toLowerCase().includes(text));
}

/**
 * Narrows an already-sorted page list while the search box changes.
 * Each row carries its lowercased path so keystrokes do not re-sort or
 * re-lowercase the whole vault.
 */
export function matchPageRows<T extends { lower: string }>(
  rows: T[],
  query: string,
  limit = 60,
): { shown: T[]; total: number } {
  const text = query.trim().toLowerCase();
  const matched = text === "" ? rows : rows.filter((row) => row.lower.includes(text));
  return { shown: matched.slice(0, limit), total: matched.length };
}

/** The icon to show for a page: a saved emoji, or a fallback by kind. */
export function iconFor(path: string, icons: Record<string, string>, fallback: string): string {
  return icons[path] ?? fallback;
}

/** The page path a folder should get, in the requested layout. */
export function pagePathForFolder(folder: string, layout: PageLayout = "inside"): string {
  return folderPageCandidates(folder, layout)[0] ?? "";
}

/**
 * Renaming a page moves the folder and the page together, so the two keep the
 * same name. Returns null when the path is not a page.
 */
export interface RenamePlan {
  folderFrom: string;
  folderTo: string;
  pageFrom: string;
  pageTo: string;
}

export function pageRenamePlan(
  path: string,
  name: string,
  exists: (path: string) => boolean = () => false,
): RenamePlan | null {
  if (!isPageFile(path) || !isFolderPage(path, exists)) return null;
  const folder = pageFolderOf(path, exists);
  if (folder === "") return null;
  const extension = path.toLowerCase().endsWith(".html") ? ".html" : ".md";
  const safe = sanitizePageName(name);
  const parent = folderOf(folder);
  const folderTo = parent === "" ? safe : `${parent}/${safe}`;
  // Inside layout: the page follows the folder. Sibling layout: it stays beside it.
  const pageTo =
    folderOf(path) === folder
      ? `${folderTo}/${safe}${extension}`
      : (parent === "" ? safe : `${parent}/${safe}`) + extension;
  return { folderFrom: folder, folderTo, pageFrom: path, pageTo };
}

/** True when a stored path points at a folder or anything inside it. */
export function isUnder(value: string, prefix: string): boolean {
  if (prefix === "") return false;
  return value === prefix || value.startsWith(`${prefix}/`);
}

/** What the plugin remembers between sessions, keyed by path. */
export interface PageStore {
  order: Record<string, string[]>;
  icons: Record<string, string>;
}

/**
 * Rewrites every stored path through the given moves. The longest matching
 * source wins, so a folder move also covers the paths inside it.
 */
export function remapStore(store: PageStore, moves: Array<{ from: string; to: string }>): PageStore {
  const ordered = moves
    .filter((move) => move.from !== "" && move.from !== move.to)
    .sort((left, right) => right.from.length - left.from.length);
  const rewrite = (value: string): string => {
    for (const move of ordered) {
      if (value === move.from) return move.to;
      if (value.startsWith(`${move.from}/`)) return move.to + value.slice(move.from.length);
    }
    return value;
  };
  const order: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(store.order)) order[rewrite(key)] = list.map(rewrite);
  const icons: Record<string, string> = {};
  for (const [key, value] of Object.entries(store.icons)) icons[rewrite(key)] = value;
  return { order, icons };
}

/** Drops every stored path that points at one of the given folders or inside them. */
export function pruneStore(store: PageStore, prefixes: string[]): PageStore {
  const gone = (value: string) => prefixes.some((prefix) => isUnder(value, prefix));
  const order: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(store.order)) {
    if (gone(key)) continue;
    order[key] = list.filter((value) => !gone(value));
  }
  const icons: Record<string, string> = {};
  for (const [key, value] of Object.entries(store.icons)) if (!gone(key)) icons[key] = value;
  return { order, icons };
}

/** The folder above a page, and the page that folder should have (if any). */
export interface ParentTarget {
  folder: string;
  name: string;
  pagePath: string | null;
}

/**
 * Where "親ページ" leads, even when that folder has no page yet: the block then
 * offers to create one instead of saying nothing. Null at the vault root.
 */
export function parentTargetOf(path: string, exists: (path: string) => boolean): ParentTarget | null {
  const folder = parentFolderOf(path);
  if (folder === "") return null;
  const parts = splitPath(folder);
  const pagePath = allFolderPageCandidates(folder).find((candidate) => exists(candidate)) ?? null;
  return { folder, name: parts[parts.length - 1] ?? folder, pagePath };
}

/** How much a delete would take with it, for the confirmation dialog. */
export function countUnder(prefix: string, entries: VaultEntry[]): { notes: number; folders: number } {
  let notes = 0;
  let folders = 0;
  for (const entry of entries) {
    if (entry.path === prefix || !isUnder(entry.path, prefix)) continue;
    if (entry.kind === "folder") folders += 1;
    else notes += 1;
  }
  return { notes, folders };
}

/** The neighbour (up or down) in the same group: folders stay with folders, notes with notes. */
export function sameGroupNeighbour(children: ChildEntry[], index: number, delta: number): number {
  const group = children[index]?.kind === "folder";
  let target = index + delta;
  while (target >= 0 && target < children.length && (children[target]?.kind === "folder") !== group) {
    target += delta;
  }
  return target >= 0 && target < children.length ? target : -1;
}

/**
 * Moves a child up/down inside the list the user actually sees. Returns the
 * new saved order, or null when it is already at the end of its group.
 */
export function moveInChildren(children: ChildEntry[], order: string[], path: string, delta: number): string[] | null {
  const ordered = applyOrder(children, order.length > 0 ? order : orderFromChildren(children));
  const index = ordered.findIndex((child) => child.path === path);
  if (index < 0) return null;
  const target = sameGroupNeighbour(ordered, index, delta);
  if (target < 0) return null;
  const paths = ordered.map((child) => child.path);
  const first = paths[index];
  const second = paths[target];
  if (first === undefined || second === undefined) return null;
  paths[index] = second;
  paths[target] = first;
  return paths;
}

/**
 * Moves one child before/after another inside the same parent, keeping
 * folders above notes. Returns the new saved order, or null when the move
 * crosses the folder/note boundary or a path is missing.
 */
export function reorderChildren(
  children: ChildEntry[],
  order: string[],
  movedPath: string,
  targetPath: string,
  position: "before" | "after",
): string[] | null {
  if (movedPath === targetPath) return null;
  const ordered = applyOrder(children, order.length > 0 ? order : orderFromChildren(children));
  const moved = ordered.find((child) => child.path === movedPath);
  const target = ordered.find((child) => child.path === targetPath);
  if (!moved || !target) return null;
  if ((moved.kind === "folder") !== (target.kind === "folder")) return null;
  const paths = ordered.map((child) => child.path).filter((path) => path !== movedPath);
  const targetIndex = paths.indexOf(targetPath);
  if (targetIndex < 0) return null;
  paths.splice(position === "before" ? targetIndex : targetIndex + 1, 0, movedPath);
  return paths;
}

/** Where a plain note (not a folder page) goes when moved under a folder. */
export interface NoteMovePlan {
  from: string;
  to: string;
  parentFrom: string;
  parentTo: string;
}

export function noteMovePlan(
  path: string,
  targetFolder: string,
  exists: (path: string) => boolean,
): NoteMovePlan | null {
  if (!isPageFile(path) || isFolderPage(path, exists)) return null;
  const parentFrom = folderOf(path);
  const parentTo = splitPath(targetFolder).join("/");
  if (parentTo === parentFrom) return null;
  if (parentTo !== "" && !exists(parentTo)) return null;
  const name = splitPath(path).pop() ?? "";
  const to = parentTo === "" ? name : `${parentTo}/${name}`;
  if (exists(to)) return null;
  return { from: path, to, parentFrom, parentTo };
}

/** Where a page goes when it moves under another parent folder. */
export interface MovePlan {
  folderFrom: string;
  folderTo: string;
  pageFrom: string;
  pageTo: string;
  /** The folder whose children list currently holds the page. */
  parentFrom: string;
  /** The folder it moves into ("" = vault root). */
  parentTo: string;
}

export function pageMovePlan(
  path: string,
  targetParent: string,
  exists: (path: string) => boolean = () => false,
): MovePlan | null {
  if (!isPageFile(path) || !isFolderPage(path, exists)) return null;
  const folder = pageFolderOf(path, exists);
  if (folder === "") return null;
  const target = splitPath(targetParent).join("/");
  const parentFrom = folderOf(folder);
  if (target === parentFrom) return null;
  // Not into itself or into a folder below itself, and the target must exist.
  if (target === folder || target.startsWith(folder + "/")) return null;
  if (target !== "" && !exists(target)) return null;
  const extension = path.toLowerCase().endsWith(".html") ? ".html" : ".md";
  const name = splitPath(folder).pop() ?? "";
  const folderTo = target === "" ? name : target + "/" + name;
  const inside = folderOf(path) === folder;
  const pageTo = inside
    ? folderTo + "/" + name + extension
    : (target === "" ? name : target + "/" + name) + extension;
  return { folderFrom: folder, folderTo, pageFrom: path, pageTo, parentFrom, parentTo: target };
}

/** Another page a page can be moved under (its current parent and itself excluded). */
export interface MoveTarget {
  folder: string;
  pagePath: string;
}

export function moveTargetPages(
  path: string,
  folders: string[],
  exists: (path: string) => boolean,
): MoveTarget[] {
  if (!isFolderPage(path, exists)) return [];
  const folder = pageFolderOf(path, exists);
  if (folder === "") return [];
  const parent = folderOf(folder);
  const targets: MoveTarget[] = [];
  for (const raw of folders) {
    const candidate = splitPath(raw).join("/");
    if (candidate === "" || candidate === folder || candidate.startsWith(folder + "/")) continue;
    if (candidate === parent) continue;
    if (!exists(candidate)) continue;
    const pagePath = allFolderPageCandidates(candidate).find((candidatePath) => exists(candidatePath));
    if (!pagePath) continue;
    targets.push({ folder: candidate, pagePath });
  }
  targets.sort((left, right) => left.pagePath.localeCompare(right.pagePath, "ja"));
  return targets;
}

/** Drops saved entries whose folders or files are no longer in the vault. */
export function pruneMissing(store: PageStore, exists: (path: string) => boolean): PageStore {
  const order: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(store.order)) {
    if (key !== "" && !exists(key)) continue;
    const kept = list.filter((value) => exists(value));
    if (kept.length > 0) order[key] = kept;
  }
  const icons: Record<string, string> = {};
  for (const [key, value] of Object.entries(store.icons)) {
    if (exists(key)) icons[key] = value;
  }
  return { order, icons };
}
