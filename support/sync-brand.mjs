// node support/sync-brand.mjs /path/to/extracted/nanoodle-brand-kit
// Keep the privacy pages independent of branding.nanoodle.com, including on a cache miss.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const kit = process.argv[2];
if (!kit) throw Error("Provide the path to an extracted Nanoodle brand kit.");
const files = {
  CONNECTOR_IMAGE: "connector.png",
  WORDMARK: "wordmark-gradient.svg",
  SHORT_LINK: "short-link.svg",
};
const version = JSON.parse(readFileSync(join(kit, "tokens/tokens.json"), "utf8")).version;
const lines = [
  `// Nanoodle brand kit v${version}. Generated with support/sync-brand.mjs.`,
];
for (const [name, file] of Object.entries(files)) {
  const mime = file.endsWith(".png") ? "image/png" : "image/svg+xml";
  const data = readFileSync(join(kit, "assets", file)).toString("base64");
  lines.push(`export const ${name} = "data:${mime};base64,${data}";`);
}
writeFileSync(new URL("../src/brand-images.mjs", import.meta.url), lines.join("\n") + "\n");
