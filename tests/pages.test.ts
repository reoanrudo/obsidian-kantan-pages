import assert from "node:assert/strict";
import { test } from "node:test";
import {
  breadcrumbChain,
  pageToOpenForFolder,
  parentFolderOf,
  parentPageOf,
  allFolderPageCandidates,
  applyOrder,
  folderPageCandidates,
  moveInOrder,
  orderFromChildren,
  pageConversionTarget,
  isPageFile,
  pageAddress,
  filterChildren,
  matchPageRows,
  iconFor,
  pageFolderOf,
  pathCandidates,
  siblingPagePath,
  noteTemplate,
  childFolderPagePath,
  childNotePath,
  childrenOf,
  countUnder,
  folderOf,
  folderPagePath,
  folderPageTemplate,
  isFolderPage,
  isUnder,
  linkTargetFor,
  pagePathForFolder,
  pageMovePlan,
  pageRenamePlan,
  moveInChildren,
  reorderChildren,
  noteMovePlan,
  moveTargetPages,
  parentTargetOf,
  pruneMissing,
  pruneStore,
  remapStore,
  sanitizePageName,
  sameGroupNeighbour,
  splitPath,
  stemOf,
} from "../src/pages.ts";

test("paths are split and trimmed", () => {
  assert.deepEqual(splitPath("/a//b/c.md"), ["a", "b", "c.md"]);
  assert.equal(folderOf("a/b/c.md"), "a/b");
  assert.equal(folderOf("c.md"), "");
  assert.equal(stemOf("a/b/c.md"), "c");
  assert.equal(stemOf("a/b/c"), "c");
});

test("a folder page is the note named after its folder", () => {
  assert.equal(folderPagePath("a/b"), "a/b/b.md");
  assert.equal(isFolderPage("a/b/b.md"), true);
  assert.equal(isFolderPage("a/b/note.md"), false);
  assert.equal(isFolderPage("root.md"), false);
});

test("child paths are sanitised", () => {
  assert.equal(childFolderPagePath("", "プロジェクトA"), "プロジェクトA/プロジェクトA.md");
  assert.equal(childFolderPagePath("親", "設計"), "親/設計/設計.md");
  assert.equal(childNotePath("親", "議事録"), "親/議事録.md");
  assert.equal(childNotePath("親", "議事録.md"), "親/議事録.md");
  assert.equal(childNotePath("", "メモ"), "メモ.md");
  assert.equal(childFolderPagePath("", "a/b:c"), "abc/abc.md");
  assert.equal(childNotePath("", "   "), "無題.md");
});

test("a child note also carries the block, so it shows its parent", () => {
  const text = noteTemplate("メモ");
  assert.ok(!text.startsWith("# "), "the note name is the title");
  assert.ok(text.includes("```kantan-pages"));
});

test("the folder page template carries the block but no title", () => {
  const text = folderPageTemplate("設計");
  assert.ok(!text.startsWith("# "), "the note name is the title");
  assert.ok(text.includes("```kantan-pages"));
});

test("a folder page does not list itself as an ancestor", () => {
  const existing = new Set(["親/親.md", "親/子/子.md"]);
  const crumbs = breadcrumbChain("親/子/子.md", (path) => existing.has(path));
  assert.deepEqual(
    crumbs.map((crumb) => crumb.name),
    ["親"],
    "the page's own folder is not a parent",
  );
  const note = breadcrumbChain("親/子/メモ.md", (path) => existing.has(path));
  assert.deepEqual(
    note.map((crumb) => crumb.name),
    ["親", "子"],
    "an ordinary note inside the folder still sees it",
  );
});

test("breadcrumbs list ancestors and link only existing pages", () => {
  const existing = new Set(["プロジェクトA/プロジェクトA.md", "プロジェクトA/設計/設計.md"]);
  const crumbs = breadcrumbChain("プロジェクトA/設計/議事録.md", (path) => existing.has(path));
  assert.deepEqual(
    crumbs.map((crumb) => crumb.name),
    ["プロジェクトA", "設計"],
  );
  assert.equal(crumbs[0]?.pagePath, "プロジェクトA/プロジェクトA.md");
  assert.equal(crumbs[1]?.pagePath, "プロジェクトA/設計/設計.md");

  const missing = breadcrumbChain("未整備/メモ.md", () => false);
  assert.equal(missing[0]?.pagePath, null);
});

test("children of a folder list folders first, then notes", () => {
  const entries = [
    { path: "親", kind: "folder" as const },
    { path: "親/親.md", kind: "file" as const },
    { path: "親/メモ.md", kind: "file" as const },
    { path: "親/設計", kind: "folder" as const },
    { path: "親/設計/設計.md", kind: "file" as const },
    { path: "親/画像.png", kind: "file" as const },
    { path: "親/.git", kind: "folder" as const },
    { path: "別/メモ.md", kind: "file" as const },
  ];
  const existing = new Set(["親/親.md", "親/設計/設計.md"]);
  const children = childrenOf("親", entries, (path) => existing.has(path));
  assert.deepEqual(
    children.map((child) => [child.name, child.kind, child.hasPage]),
    [
      ["設計", "folder", true],
      ["メモ", "note", false],
    ],
  );
  // A folder without a page is listed but points at the folder itself.
  const noPage = childrenOf("親", entries, (path) => path === "親/親.md");
  assert.equal(noPage[0]?.hasPage, false);
  assert.equal(noPage[0]?.path, "親/設計");
});

test("clicking a folder opens its page when it has one", () => {
  const existing = new Set(["親/親.md"]);
  assert.equal(pageToOpenForFolder("親", (path) => existing.has(path)), "親/親.md");
  assert.equal(pageToOpenForFolder("親/子", (path) => existing.has(path)), null);
  assert.equal(pageToOpenForFolder("", () => true), null);
});

test("a note's parent page is the page of the folder it sits in", () => {
  const existing = new Set(["A/A.md", "A/B/B.md"]);
  const exists = (path: string) => existing.has(path);
  assert.equal(parentFolderOf("A/B/メモ.md"), "A/B");
  assert.equal(parentPageOf("A/B/メモ.md", exists), "A/B/B.md");
  assert.equal(parentPageOf("A/メモ.md", exists), "A/A.md");
  assert.equal(parentPageOf("メモ.md", exists), null, "top level has no parent");
});

test("a folder page's parent is one level up", () => {
  const existing = new Set(["A/A.md", "A/B/B.md"]);
  const exists = (path: string) => existing.has(path);
  assert.equal(parentFolderOf("A/B/B.md"), "A");
  assert.equal(parentPageOf("A/B/B.md", exists), "A/A.md");
  assert.equal(parentPageOf("A/A.md", exists), null, "a top folder has no parent");
});

test("a path is the address of a page", () => {
  assert.deepEqual(pathCandidates("プロジェクトA/タスク"), [
    "プロジェクトA/タスク",
    "プロジェクトA/タスク.md",
    "プロジェクトA/タスク.html",
    "プロジェクトA/タスク/タスク.md",
    "プロジェクトA/タスク/タスク.html",
  ]);
  assert.deepEqual(pathCandidates("プロジェクトA/タスク/タスク.md"), [
    "プロジェクトA/タスク/タスク.md",
    "プロジェクトA/タスク/タスク/タスク.md",
    "プロジェクトA/タスク/タスク/タスク.html",
    "プロジェクトA/タスク/タスク/タスク.md",
  ].filter((value, index, all) => all.indexOf(value) === index));
  assert.deepEqual(pathCandidates("[[メモ]]")[0], "メモ");
  assert.ok(pathCandidates("/メモ/").includes("メモ/メモ.md"));
  assert.ok(pathCandidates("obsidian://kantan-pages?path=A%2FB").includes("A/B/B.md"));
  assert.deepEqual(pathCandidates("   "), []);
});

test("html files can be pages too", () => {
  assert.equal(isPageFile("A/B.md"), true);
  assert.equal(isPageFile("A/B.html"), true);
  assert.equal(isPageFile("A/B.png"), false);
  assert.deepEqual(folderPageCandidates("A/B"), ["A/B/B.md", "A/B/B.html"], "inside (default)");
  assert.deepEqual(folderPageCandidates("A/B", "sibling"), ["A/B.md", "A/B.html"], "next to the folder");
  assert.deepEqual(folderPageCandidates("A/B", "inside"), ["A/B/B.md", "A/B/B.html"]);
  assert.deepEqual(
    allFolderPageCandidates("A/B"),
    ["A/B/B.md", "A/B/B.html", "A/B.md", "A/B.html"],
    "both layouts, inside first",
  );
  assert.equal(isFolderPage("A/B/B.html"), true);
  assert.equal(isFolderPage("A/B/その他.html"), false);
  // A folder whose page is HTML resolves through the same helpers.
  const existing = new Set(["A/A.html", "A/B/B.html"]);
  const exists = (path: string) => existing.has(path);
  assert.equal(pageToOpenForFolder("A/B", exists), "A/B/B.html");
  assert.equal(parentPageOf("A/B/メモ.md", exists), "A/B/B.html");
  assert.equal(parentPageOf("A/B/B.html", exists), "A/A.html");
});

test("html children are listed with their own kind", () => {
  const entries = [
    { path: "A", kind: "folder" as const },
    { path: "A/A.md", kind: "file" as const },
    { path: "A/資料.html", kind: "file" as const },
    { path: "A/画像.png", kind: "file" as const },
  ];
  const children = childrenOf("A", entries, (path) => path === "A/A.md");
  assert.deepEqual(
    children.map((child) => [child.name, child.kind]),
    [["資料", "html"]],
  );
});

test("the sibling layout is recognised too (Notion export / Nested Pages)", () => {
  const existing = new Set(["A/B.md", "A/B"]);
  const exists = (path: string) => existing.has(path);
  // A note next to a folder of the same name represents that folder.
  assert.equal(isFolderPage("A/B.md", exists), true);
  assert.equal(isFolderPage("A/B.md", () => false), false, "no folder, no page");
  assert.equal(pageToOpenForFolder("A/B", exists), "A/B.md");
  assert.equal(siblingPagePath("A/B"), "A/B.md");
  assert.equal(siblingPagePath("A"), "A.md");
  assert.equal(childFolderPagePath("A", "B", "sibling"), "A/B.md");
  assert.equal(childFolderPagePath("A", "B", "inside"), "A/B/B.md");
});

test("a page knows which folder it stands for", () => {
  const existing = new Set(["A/B.md", "A/B", "C/C.md"]);
  const exists = (path: string) => existing.has(path);
  assert.equal(pageFolderOf("A/B.md", exists), "A/B", "sibling layout");
  assert.equal(pageFolderOf("C/C.md", exists), "C", "inside layout");
  assert.equal(pageFolderOf("A/メモ.md", exists), "A", "a plain note keeps its folder");
});

test("children can be filtered by name", () => {
  const rows = [
    { name: "議事録", path: "A/議事録.md", kind: "note" as const, hasPage: false },
    { name: "タスク", path: "A/タスク", kind: "folder" as const, hasPage: true },
  ];
  assert.equal(filterChildren(rows, "").length, 2);
  assert.deepEqual(filterChildren(rows, "議").map((row) => row.name), ["議事録"]);
  assert.deepEqual(filterChildren(rows, "  タ  ").map((row) => row.name), ["タスク"]);
  assert.deepEqual(filterChildren(rows, "zzz"), []);
});

test("an icon falls back when none is saved", () => {
  const icons = { "A/タスク": "📁" };
  assert.equal(iconFor("A/タスク", icons, "folder"), "📁");
  assert.equal(iconFor("A/メモ.md", icons, "file-text"), "file-text");
});

test("the shown address drops the extension", () => {
  assert.equal(pageAddress("プロジェクトA/タスク/タスク.md"), "プロジェクトA/タスク/タスク");
  assert.equal(pageAddress("メモ.md"), "メモ");
  assert.equal(pageAddress("資料.html"), "資料");
});

test("a note becomes the page of its own folder", () => {
  assert.equal(pageConversionTarget("メモ.md"), "メモ/メモ.md");
  assert.equal(pageConversionTarget("A/メモ.md"), "A/メモ/メモ.md");
  assert.equal(pageConversionTarget("A/資料.html"), "A/資料/資料.html");
  // Already a page, or not a page file.
  assert.equal(pageConversionTarget("A/A.md"), null);
  assert.equal(pageConversionTarget("A/画像.png"), null);
});

const rows = [
  { name: "B", path: "F/B.md", kind: "note" as const, hasPage: false },
  { name: "A", path: "F/A.md", kind: "note" as const, hasPage: false },
  { name: "Z", path: "F/Z", kind: "folder" as const, hasPage: true },
];

test("saved order wins over the alphabetical one", () => {
  const ordered = applyOrder(rows, ["F/B.md", "F/A.md"]);
  assert.deepEqual(
    ordered.map((child) => child.name),
    ["Z", "B", "A"],
    "folders first, then the saved order",
  );
});

test("children without a saved position keep their place after", () => {
  const ordered = applyOrder(rows, ["F/A.md"]);
  assert.deepEqual(
    ordered.map((child) => child.name),
    ["Z", "A", "B"],
  );
});

test("moving inside the order respects the ends", () => {
  assert.deepEqual(moveInOrder(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moveInOrder(["a", "b", "c"], "b", 1), ["a", "c", "b"]);
  assert.deepEqual(moveInOrder(["a", "b", "c"], "a", -1), ["a", "b", "c"]);
  assert.deepEqual(moveInOrder(["a", "b", "c"], "c", 1), ["a", "b", "c"]);
  assert.deepEqual(moveInOrder(["a", "b"], "x", 1), ["a", "b"]);
  assert.deepEqual(orderFromChildren(rows), ["F/B.md", "F/A.md", "F/Z"]);
});

test("children of the vault root work too", () => {
  const entries = [
    { path: "トップ.md", kind: "file" as const },
    { path: "フォルダ", kind: "folder" as const },
  ];
  const children = childrenOf("", entries, () => false);
  assert.deepEqual(
    children.map((child) => child.name),
    ["フォルダ", "トップ"],
  );
});

test("page names are sanitised before they become paths", () => {
  assert.equal(sanitizePageName("  設計  "), "設計");
  assert.equal(sanitizePageName("a/b:c"), "abc");
  assert.equal(sanitizePageName("...メモ"), "メモ");
  assert.equal(sanitizePageName("   "), "無題");
  assert.equal(pagePathForFolder("A/B"), "A/B/B.md");
  assert.equal(pagePathForFolder("A/B", "sibling"), "A/B.md");
});

test("renaming a page moves the folder and the page together", () => {
  const exists = (path: string) => path === "A/B" || path === "A/B/B.md";
  assert.deepEqual(pageRenamePlan("A/B/B.md", "C", exists), {
    folderFrom: "A/B",
    folderTo: "A/C",
    pageFrom: "A/B/B.md",
    pageTo: "A/C/C.md",
  });
  assert.deepEqual(pageRenamePlan("A/B/B.html", "C", exists), {
    folderFrom: "A/B",
    folderTo: "A/C",
    pageFrom: "A/B/B.html",
    pageTo: "A/C/C.html",
  });
  assert.deepEqual(pageRenamePlan("B/B.md", "C", exists), {
    folderFrom: "B",
    folderTo: "C",
    pageFrom: "B/B.md",
    pageTo: "C/C.md",
  });
  // A plain note and a non-page file are not renamed this way.
  assert.equal(pageRenamePlan("A/B/メモ.md", "C", exists), null);
  assert.equal(pageRenamePlan("A/B/画像.png", "C", exists), null);
});

test("the sibling layout is renamed beside its folder", () => {
  const exists = (path: string) => path === "A/B" || path === "A/B.md";
  assert.deepEqual(pageRenamePlan("A/B.md", "C", exists), {
    folderFrom: "A/B",
    folderTo: "A/C",
    pageFrom: "A/B.md",
    pageTo: "A/C.md",
  });
});

test("saved paths follow a rename", () => {
  const store = {
    order: { "A/B": ["A/B/B.md", "A/B/メモ.md"], Z: ["A/B/B.md"] },
    icons: { "A/B/B.md": "🎯", "別/メモ.md": "📄" },
  };
  const moved = remapStore(store, [{ from: "A/B", to: "A/C" }]);
  assert.deepEqual(moved.order, { "A/C": ["A/C/B.md", "A/C/メモ.md"], Z: ["A/C/B.md"] });
  assert.deepEqual(moved.icons, { "A/C/B.md": "🎯", "別/メモ.md": "📄" });
  // A sibling page is outside the folder, so it moves on its own.
  const sibling = remapStore(
    { order: { A: ["A/B.md"] }, icons: { "A/B.md": "🌐" } },
    [
      { from: "A/B", to: "A/C" },
      { from: "A/B.md", to: "A/C.md" },
    ],
  );
  assert.deepEqual(sibling.order, { A: ["A/C.md"] });
  assert.deepEqual(sibling.icons, { "A/C.md": "🌐" });
});

test("deleting a page drops only what belonged to it", () => {
  const store = {
    order: { "A/B": ["A/B/B.md"], A: ["A/B/B.md", "A/メモ.md"] },
    icons: { "A/B/B.md": "🎯", "A/メモ.md": "📄" },
  };
  const pruned = pruneStore(store, ["A/B"]);
  assert.deepEqual(pruned.order, { A: ["A/メモ.md"] });
  assert.deepEqual(pruned.icons, { "A/メモ.md": "📄" });
  assert.equal(isUnder("A/B/B.md", "A/B"), true);
  assert.equal(isUnder("A/BC.md", "A/B"), false);
});

test("a parent is shown even when its folder has no page", () => {
  const exists = (path: string) => path === "A/A.md" || path === "A/B/B.md";
  assert.deepEqual(parentTargetOf("A/B/B.md", exists), {
    folder: "A",
    name: "A",
    pagePath: "A/A.md",
  });
  assert.deepEqual(parentTargetOf("A/B/メモ.md", exists), {
    folder: "A/B",
    name: "B",
    pagePath: "A/B/B.md",
  });
  // The parent folder exists but has no page: the block offers to make one.
  assert.deepEqual(parentTargetOf("A/未整備/メモ.md", exists), {
    folder: "A/未整備",
    name: "未整備",
    pagePath: null,
  });
  assert.equal(parentTargetOf("トップ.md", exists), null);
});

test("a delete knows how much it takes with it", () => {
  const entries = [
    { path: "A", kind: "folder" as const },
    { path: "A/B", kind: "folder" as const },
    { path: "A/B/B.md", kind: "file" as const },
    { path: "A/B/メモ.md", kind: "file" as const },
    { path: "A/B/孫", kind: "folder" as const },
    { path: "A/B/孫/孫.md", kind: "file" as const },
    { path: "A/別.md", kind: "file" as const },
  ];
  const count = countUnder("A/B", entries);
  assert.equal(count.notes, 3);
  assert.equal(count.folders, 1);
  assert.deepEqual(countUnder("A/B", []), { notes: 0, folders: 0 });
});

test("moving a child keeps it inside its own group", () => {
  // The order the block shows: folders first (Z), then notes (B, A).
  const shown = [
    { name: "Z", path: "F/Z", kind: "folder" as const, hasPage: true },
    { name: "B", path: "F/B.md", kind: "note" as const, hasPage: false },
    { name: "A", path: "F/A.md", kind: "note" as const, hasPage: false },
  ];
  assert.equal(sameGroupNeighbour(shown, 0, 1), -1, "the only folder cannot move down past the notes");
  assert.equal(sameGroupNeighbour(shown, 2, -1), 1, "the last note can move up to the note above it");
  assert.equal(sameGroupNeighbour(shown, 1, -1), -1, "the first note cannot move above the folder");
  assert.deepEqual(moveInChildren(shown, [], "F/A.md", -1), ["F/Z", "F/A.md", "F/B.md"]);
  assert.equal(moveInChildren(shown, [], "F/Z", 1), null);
  assert.equal(moveInChildren(shown, [], "F/Z", -1), null);
  // The saved order is what the user saw, so moving works the same after reload.
  assert.deepEqual(moveInChildren(shown, ["F/B.md", "F/A.md"], "F/A.md", -1), ["F/Z", "F/A.md", "F/B.md"]);
  assert.equal(moveInChildren(shown, [], "F/unknown.md", 1), null);
});

test("moving a page brings its folder and page under a new parent", () => {
  const existing = new Set(["A", "A/Sub", "A/Sub/Sub.md", "A/Sub/Inner", "B", "B/B.md", "Z"]);
  const exists = (path: string) => existing.has(path);
  assert.deepEqual(pageMovePlan("A/Sub/Sub.md", "B", exists), {
    folderFrom: "A/Sub",
    folderTo: "B/Sub",
    pageFrom: "A/Sub/Sub.md",
    pageTo: "B/Sub/Sub.md",
    parentFrom: "A",
    parentTo: "B",
  });
  // To the top level: the folder loses its parent.
  assert.deepEqual(pageMovePlan("A/Sub/Sub.md", "", exists), {
    folderFrom: "A/Sub",
    folderTo: "Sub",
    pageFrom: "A/Sub/Sub.md",
    pageTo: "Sub/Sub.md",
    parentFrom: "A",
    parentTo: "",
  });
  // HTML pages keep their extension.
  const html = new Set(["A", "A/H", "A/H/H.html", "B"]);
  assert.equal(pageMovePlan("A/H/H.html", "B", (path) => html.has(path))?.pageTo, "B/H/H.html");
  // Not into itself, below itself, under the same parent, or a missing folder.
  assert.equal(pageMovePlan("A/Sub/Sub.md", "A/Sub", exists), null);
  assert.equal(pageMovePlan("A/Sub/Sub.md", "A/Sub/Inner", exists), null);
  assert.equal(pageMovePlan("A/Sub/Sub.md", "A", exists), null);
  assert.equal(pageMovePlan("A/Sub/Sub.md", "Missing", exists), null);
  // A plain note is not a page to move.
  assert.equal(pageMovePlan("A/メモ.md", "B", exists), null);
});

test("the sibling layout moves its page beside the folder", () => {
  const existing = new Set(["A", "A/Sub", "A/Sub.md", "B", "B/B.md"]);
  assert.deepEqual(pageMovePlan("A/Sub.md", "B", (path) => existing.has(path)), {
    folderFrom: "A/Sub",
    folderTo: "B/Sub",
    pageFrom: "A/Sub.md",
    pageTo: "B/Sub.md",
    parentFrom: "A",
    parentTo: "B",
  });
});

test("move destinations are other pages, never itself or below it", () => {
  const existing = new Set([
    "A", "A/A.md", "A/Sub", "A/Sub/Sub.md", "A/Sub/Inner", "A/Sub/Inner/Inner.md",
    "B", "B/B.md", "NoPage",
  ]);
  const exists = (path: string) => existing.has(path);
  const targets = moveTargetPages("A/Sub/Sub.md", ["A", "A/Sub", "A/Sub/Inner", "B", "NoPage", "Missing"], exists);
  assert.deepEqual(targets, [{ folder: "B", pagePath: "B/B.md" }]);
  assert.deepEqual(moveTargetPages("A/メモ.md", ["B"], exists), []);
});

test("stale saved paths are cleaned on load", () => {
  const exists = (path: string) => path === "A" || path === "A/A.md" || path === "A/メモ.md";
  const store = {
    order: {
      A: ["A/A.md", "A/メモ.md", "A/Gone.md"],
      Gone: ["Gone/x.md"],
      Empty: ["Empty/y.md"],
    },
    icons: { "A/A.md": "🎯", "A/メモ.md": "📄", "Z/none.md": "❌" },
  };
  assert.deepEqual(pruneMissing(store, exists), {
    order: { A: ["A/A.md", "A/メモ.md"] },
    icons: { "A/A.md": "🎯", "A/メモ.md": "📄" },
  });
});

test("a link target drops .md but keeps other extensions", () => {
  assert.equal(linkTargetFor("A/タスク/タスク.md"), "A/タスク/タスク");
  assert.equal(linkTargetFor("メモ.md"), "メモ");
  assert.equal(linkTargetFor("A/資料.html"), "A/資料.html");
  assert.equal(linkTargetFor("A/B.MD"), "A/B");
});

test("page search filters the pre-sorted rows and caps the list", () => {
  const rows = [
    { path: "A/タスク.md", lower: "a/タスク.md" },
    { path: "A/タスク2.md", lower: "a/タスク2.md" },
    { path: "B/資料.md", lower: "b/資料.md" },
  ];
  assert.deepEqual(matchPageRows(rows, "タスク").shown.map((row) => row.path), ["A/タスク.md", "A/タスク2.md"]);
  assert.equal(matchPageRows(rows, "タスク").total, 2);
  assert.deepEqual(matchPageRows(rows, "  タスク  ").shown.map((row) => row.path), ["A/タスク.md", "A/タスク2.md"]);
  assert.deepEqual(matchPageRows(rows, "").shown.map((row) => row.path), rows.map((row) => row.path));
  assert.equal(matchPageRows(rows, "存在しない").total, 0);
  assert.deepEqual(matchPageRows(rows, "", 1).shown.map((row) => row.path), ["A/タスク.md"]);
});

test("children can be reordered before or after a sibling in the same group", () => {
  const children = [
    { name: "A", path: "A/A.md", kind: "folder" as const, hasPage: true },
    { name: "B", path: "B/B.md", kind: "folder" as const, hasPage: true },
    { name: "メモ", path: "A/メモ.md", kind: "note" as const, hasPage: false },
    { name: "資料", path: "A/資料.html", kind: "html" as const, hasPage: false },
  ];
  const order = ["A/A.md", "B/B.md", "A/メモ.md", "A/資料.html"];
  assert.deepEqual(
    reorderChildren(children, order, "A/メモ.md", "A/資料.html", "after"),
    ["A/A.md", "B/B.md", "A/資料.html", "A/メモ.md"],
  );
  assert.deepEqual(
    reorderChildren(children, order, "B/B.md", "A/A.md", "before"),
    ["B/B.md", "A/A.md", "A/メモ.md", "A/資料.html"],
  );
  // Folders stay above notes; crossing the boundary or a missing path is rejected.
  assert.equal(reorderChildren(children, order, "A/メモ.md", "A/A.md", "before"), null);
  assert.equal(reorderChildren(children, order, "A/メモ.md", "A/メモ.md", "before"), null);
  assert.equal(reorderChildren(children, order, "A/なし.md", "A/メモ.md", "before"), null);
});

test("a plain note can move under another folder", () => {
  const existing = new Set(["A", "B"]);
  const exists = (path: string) => existing.has(path);
  assert.deepEqual(noteMovePlan("A/メモ.md", "B", exists), {
    from: "A/メモ.md",
    to: "B/メモ.md",
    parentFrom: "A",
    parentTo: "B",
  });
  assert.deepEqual(noteMovePlan("A/メモ.md", "", exists), {
    from: "A/メモ.md",
    to: "メモ.md",
    parentFrom: "A",
    parentTo: "",
  });
  assert.equal(noteMovePlan("A/メモ.md", "A", exists), null);
  assert.equal(noteMovePlan("A/メモ.md", "Missing", exists), null);
  // A folder page is moved as a folder, not as a plain note.
  assert.equal(noteMovePlan("A/A.md", "B", (path) => path === "A" || path === "B"), null);
  // A name clash at the destination is rejected.
  const clash = new Set(["A", "B", "B/メモ.md"]);
  assert.equal(noteMovePlan("A/メモ.md", "B", (path) => clash.has(path)), null);
});
