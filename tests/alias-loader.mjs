import { register } from "node:module";
import { pathToFileURL } from "node:url";

const loaderCode = `
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = ${JSON.stringify(process.cwd())};

function resolveWithExtensions(base) {
  const candidates = [
    base,
    base + ".ts",
    base + ".tsx",
    base + ".mts",
    base + ".mjs",
    base + ".js",
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) {
      return pathToFileURL(c).href;
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const resolved = resolveWithExtensions(path.join(root, "src", specifier.slice(2)));
    if (resolved) return nextResolve(resolved, context);
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file://")) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const resolved = resolveWithExtensions(path.resolve(parentDir, specifier));
    if (resolved) return nextResolve(resolved, context);
  }
  return nextResolve(specifier, context);
}
`;

register(`data:text/javascript;base64,${Buffer.from(loaderCode).toString("base64")}`, pathToFileURL("./"));
