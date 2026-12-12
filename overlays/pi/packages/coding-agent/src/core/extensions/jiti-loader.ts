// pi-scriptc overlay: the native build has no jiti. Extensions are imported through the Node extension host, whose
// factories register into Pi's real `pi` (see pi-scriptc/ext-sidecar.ts and docs/plugins.md).
export { createJiti } from "../../pi-scriptc/ext-sidecar.ts";
