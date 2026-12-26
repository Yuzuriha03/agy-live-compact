import path from "node:path";

// Only the upstream vault sees this read-only Shadow backend. Other DSH
// modules and the host keep their own imports, including the real node:fs.
export function bindVault(builder, root, upstream) {
  const vault = path.join(upstream, "penro-vault.js");
  const storage = path.join(root, "src/host/vault-storage.ts");
  builder.onResolve({ filter: /^(node:fs|\.\/(shadow|raw|penro-ids)\.js)$/ }, ({ importer }) => {
    if (importer === vault) return { path: storage };
  });
}
