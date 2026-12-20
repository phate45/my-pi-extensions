import path from "node:path";
import { tensorxModelsJson } from "../extensions/my-stuff/lib/tensorx-models.js";

const outputPath = path.resolve(import.meta.dir, "..", "tensorx-models.json");
await Bun.write(outputPath, `${JSON.stringify(tensorxModelsJson(), null, 2)}\n`);
console.log(`Wrote ${outputPath}`);
