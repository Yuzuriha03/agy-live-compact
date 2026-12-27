import { readFileSync, statSync } from "node:fs";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const tag = process.argv[2] ?? "v" + JSON.parse(read("package.json")).version;
if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("Expected a stable vX.Y.Z tag");

for (const file of ["package.json", "package-lock.json", "plugin.json", "src/upstream/source.json"]) {
  const manifest = JSON.parse(read(file));
  if ("v" + manifest.version !== tag ||
      (file === "package-lock.json" && "v" + manifest.packages[""].version !== tag)) {
    throw new Error(file + " version does not match " + tag);
  }
}

const directory = "docs/releases/";
const heading = "# agy-live-compact " + tag + "\n";
const english = read(directory + tag + ".md");
const chinese = read(directory + tag + ".zh-CN.md");
if (!english.startsWith(heading) || !english.includes("[简体中文](./" + tag + ".zh-CN.md)") ||
    !chinese.startsWith(heading) || !chinese.includes("[English](./" + tag + ".md)")) {
  throw new Error("Expected matching English and Chinese release notes with reciprocal links");
}

const base = process.env.GITHUB_SERVER_URL + "/" + process.env.GITHUB_REPOSITORY + "/blob/" + tag + "/" + directory;
const local = new URL("../" + directory, import.meta.url);
const relativeLink = /\]\((\.\.?\/[^)\n]+)\)/g;
for (const notes of [english, chinese]) {
  for (const [, link] of notes.matchAll(relativeLink)) {
    const file = new URL(link, local);
    if (!file.href.startsWith(new URL("../", import.meta.url).href) || !statSync(file).isFile()) {
      throw new Error("Invalid release link " + link);
    }
  }
}
process.stdout.write(english.replace(relativeLink, (_, link) => "](" + new URL(link, base).href + ")"));
