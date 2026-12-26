import { buildHost } from "../scripts/build.mjs";
import path from "node:path";

// Unit-test internal host helpers without exporting them from the plugin.
export async function importHost(name) {
  const result = await buildHost({
    entryPoints: [path.resolve(import.meta.dirname, "../src/host", name + ".ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  return import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
}
