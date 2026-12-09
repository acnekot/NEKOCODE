#!/usr/bin/env node
// Writes the t3.json JSON Schema that T3_PROJECT_FILE_SCHEMA_URL points at.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { buildT3ProjectFileJsonSchema } from "@t3tools/shared/t3ProjectFile";

const target = NodeURL.fileURLToPath(
  new URL("../packages/contracts/schema/t3.json", import.meta.url),
);
NodeFS.writeFileSync(target, `${JSON.stringify(buildT3ProjectFileJsonSchema(), null, 2)}\n`);
