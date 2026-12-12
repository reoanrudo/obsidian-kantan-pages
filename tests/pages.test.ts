import assert from "node:assert/strict";
import { test } from "node:test";
import {
  breadcrumbChain,
  pageToOpenForFolder,
  parentFolderOf,
  parentPageOf,
  folderPageCandidates,
  isPageFile,
  pageAddress,
  pathCandidates,
  noteTemplate,
  childFolderPagePath,
  childNotePath,
  childrenOf,
  folderOf,
  folderPagePath,
  folderPageTemplate,
  isFolderPage,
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
  ]);
  assert.deepEqual(pathCandidates("[[メモ]]")[0], "メモ");
  assert.ok(pathCandidates("/メモ/").includes("メモ/メモ.md"));
  assert.ok(pathCandidates("obsidian://kantan-pages?path=A%2FB").includes("A/B/B.md"));
  assert.deepEqual(pathCandidates("   "), []);
});

test("html files can be pages too", () => {
  assert.equal(isPageFile("A/B.md"), true);
  assert.equal(isPageFile("A/B.html"), true);
  assert.equal(isPageFile("A/B.png"), false);
  assert.deepEqual(folderPageCandidates("A/B"), ["A/B/B.md", "A/B/B.html"]);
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

test("the shown address drops the extension", () => {
  assert.equal(pageAddress("プロジェクトA/タスク/タスク.md"), "プロジェクトA/タスク/タスク");
  assert.equal(pageAddress("メモ.md"), "メモ");
  assert.equal(pageAddress("資料.html"), "資料");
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
