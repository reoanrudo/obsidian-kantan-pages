import esbuild from "esbuild";
const production = process.argv[2] === "production";
const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "@codemirror/*"],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  minify: production,
  treeShaking: true,
  outfile: "build/main.js",
});
if (production) { await context.rebuild(); await context.dispose(); } else { await context.watch(); }
