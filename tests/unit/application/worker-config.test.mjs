import assert from "node:assert/strict";
import test from "node:test";
import { workerConfigFor } from "../../../dist/infrastructure/pi-task-runner.js";

const PACKAGE_ROOT = "/opt/pi-kit";
const CODE_TOOLS = "read,write,edit,grep,find,ls,bash";

test("selects role and tools by task kind", () => {
  assert.deepEqual(workerConfigFor("research", PACKAGE_ROOT), {
    role: "/opt/pi-kit/roles/researcher.md",
    tools: "read,grep,find,ls,memory_search,web_search",
    loadExtension: true,
  });
  assert.deepEqual(workerConfigFor("prototype", PACKAGE_ROOT), {
    role: "/opt/pi-kit/roles/prototyper.md",
    tools: CODE_TOOLS,
    loadExtension: false,
  });
  assert.deepEqual(workerConfigFor("personal", PACKAGE_ROOT), {
    role: "/opt/pi-kit/roles/personal.md",
    tools: CODE_TOOLS,
    loadExtension: false,
  });
  assert.deepEqual(workerConfigFor("repo_change", PACKAGE_ROOT), {
    role: "/opt/pi-kit/roles/worker.md",
    tools: CODE_TOOLS,
    loadExtension: false,
  });
});
