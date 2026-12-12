import { createCodingTools } from "pi-src/coding-agent/src/core/tools/index.ts";
console.log(createCodingTools(process.cwd()).map((t) => t.name).join(","));
