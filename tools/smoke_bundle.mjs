import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

/** Loading the bundle must not touch Node built-ins: it also runs on phones. */
const source = readFileSync(new URL("../build/main.js", import.meta.url), "utf8");

const obsidianStub = new Proxy(
  {},
  {
    get: (_target, name) => {
      if (name === "Plugin") return class {};
      if (name === "PluginSettingTab") return class {};
      if (name === "ItemView") return class {};
      if (name === "MarkdownView") return class {};
      if (name === "WorkspaceLeaf") return class {};
      if (name === "Setting") return class { setName() { return this; } setDesc() { return this; } addDropdown() { return this; } addButton() { return this; } };
      if (name === "Modal") return class {};
      if (name === "Setting") return class {};
      if (name === "Notice") return class {};
      if (name === "TFile") return class {};
      if (name === "TFolder") return class {};
      if (name === "normalizePath") return (path) => path;
      if (name === "setIcon") return () => undefined;
      return () => undefined;
    },
  },
);

const loaded = [];
const sandbox = {
  module: { exports: {} },
  exports: {},
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  TextDecoder,
  TextEncoder,
  URL,
  URLSearchParams,
  Uint8Array,
  ArrayBuffer,
  Date,
  Math,
  Promise,
  Map,
  Set,
  Error,
  Object,
  Array,
  String,
  Number,
  JSON,
  RegExp,
  Symbol,
  require: (id) => {
    loaded.push(id);
    if (id === "obsidian") return obsidianStub;
    throw new Error(`unexpected require at load time: ${id}`);
  },
};
sandbox.exports = sandbox.module.exports;
sandbox.globalThis = sandbox;

vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: "main.js" });

assert.deepEqual([...new Set(loaded)], ["obsidian"], "only obsidian is required when the plugin loads");
assert.ok(sandbox.module.exports.default, "the bundle exports the plugin class");
console.log(`ok   loader: requires ${loaded.join(", ")} only; default export present`);
