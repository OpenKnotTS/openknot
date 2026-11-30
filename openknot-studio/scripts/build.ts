import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const fromPackage = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

// The UI is one self-contained page: the markup partials, the bundled style and the bundled script are inlined.
const { outputFiles } = await build({
  entryPoints: { studio: fromPackage("src/ui/main.ts"), style: fromPackage("src/ui/styles/index.css") },
  outdir: "out",
  bundle: true,
  format: "esm",
  target: "es2024",
  minify: true,
  write: false,
});
const output = (extension: string) => outputFiles.find((file) => file.path.endsWith(extension))!.text;

let page = await readFile(fromPackage("src/ui/studio.html"), "utf8");
for (const [, path] of page.matchAll(/<!-- include (\S+) -->/g)) {
  const markup = await readFile(fromPackage(`src/ui/${path}`), "utf8");
  page = page.replace(`<!-- include ${path} -->`, () => markup);
}

await mkdir(fromPackage("dist"), { recursive: true });
await writeFile(
  fromPackage("dist/studio.html"),
  page
    .replace("<!-- style -->", () => `<style>${output(".css")}</style>`)
    .replace("<!-- script -->", () => `<script type="module">${output(".js")}</script>`),
);
