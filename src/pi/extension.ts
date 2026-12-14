import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isDreamWriteAllowed } from "../application/dream-guard.js";
import { resolveRuntimePaths } from "../infrastructure/runtime-config.js";
import { createMemoryService, createOperations, createTaskService } from "../presentation/operations-factory.js";

function usage(): string {
  return [
    "Usage: /pi-kit <command> [--tunnel]",
    "Commands: start, stop, restart, status, doctor, memory status, dream, task list, task get, service install",
  ].join("\n");
}

export default function registerPiKit(pi: ExtensionAPI): void {
  pi.registerCommand("pi-kit", {
    description: "Operate the pi-kit engine and Docker services",
    handler: async (args, ctx) => {
      try {
        const [command = "status", subcommand, ...flags] = args.trim().split(/\s+/);
        const operations = createOperations();
        let result: unknown;
        if (command === "start") result = await operations.start(flags.includes("--tunnel"));
        else if (command === "stop") result = await operations.stop();
        else if (command === "restart") result = await operations.restart(flags.includes("--tunnel"));
        else if (command === "status") result = await operations.status();
        else if (command === "doctor") result = await operations.doctor();
        else if (command === "memory" && subcommand === "status") result = operations.memoryStatus();
        else if (command === "dream") result = await operations.dream();
        else if (command === "task" && subcommand === "list") result = operations.listTasks();
        else if (command === "task" && subcommand === "get" && flags[0] !== undefined) result = operations.getTask(flags[0]);
        else if (command === "service" && subcommand === "install") result = await operations.serviceInstall();
        else result = { code: "invalid_command", message: usage() };
        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
      } catch (error) {
        ctx.ui.notify(JSON.stringify({ code: "operation_failed", message: error instanceof Error ? error.message : String(error) }), "error");
      }
    },
  });

  if (process.env.PI_KIT_DREAM_MODE === "1") {
    pi.on("tool_call", (event) => {
      if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
      const input = event.input as { path?: unknown };
      if (typeof input.path !== "string") return undefined;
      if (isDreamWriteAllowed(input.path, resolveRuntimePaths().home)) return undefined;
      return {
        block: true,
        reason: "Dream runs may only modify memory/MEMORY.md, memory/wiki/, and memory/staging/",
      };
    });
  }

  pi.registerTool({
    name: "memory_search",
    label: "Memory Search",
    description: "Search durable memory files (profiles, long-term memory, wiki) by case-insensitive substring.",
    promptSnippet: "Search durable memory files for a query",
    promptGuidelines: [
      "Use memory_search before answering questions about the operator, projects, or past decisions.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Text to search for", minLength: 1 }),
      limit: Type.Optional(Type.Integer({ description: "Maximum matches (default 10, max 50)", minimum: 1, maximum: 50 })),
    }),
    async execute(_toolCallId, params) {
      const service = createMemoryService();
      const matches = service.search(params.query, params.limit ?? 10);
      const text = matches.length === 0
        ? "No memory matches found."
        : matches.map((match) => `${match.path}:${match.line}: ${match.snippet}`).join("\n");
      return {
        content: [{ type: "text", text }],
        details: { matches },
      };
    },
  });

  pi.registerTool({
    name: "memory_propose",
    label: "Memory Propose",
    description: "Stage a proposed memory note under memory/staging. Identity files cannot be proposed.",
    promptSnippet: "Stage a durable memory proposal under memory/staging",
    promptGuidelines: [
      "Use memory_propose to stage durable memory updates under memory/staging; never claim SOUL.md, USER.md, or AGENTS.md were changed.",
    ],
    parameters: Type.Object({
      file: Type.String({ description: "Relative file path inside memory/staging, for example notes/project.md" }),
      content: Type.String({ description: "Proposed memory note content", minLength: 1 }),
    }),
    async execute(_toolCallId, params) {
      const service = createMemoryService();
      const result = service.propose(params.file, params.content);
      return {
        content: [{ type: "text", text: `Proposed memory file: ${result.path} (${result.bytes} bytes)` }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "task_create",
    label: "Task Create",
    description: "Create a task proposal for a configured project. The operator must approve it before any worker runs.",
    promptSnippet: "Create a task proposal awaiting operator approval",
    promptGuidelines: [
      "Use task_create to turn an agreed brief into a task awaiting operator approval; never claim the task is running or done.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: "Short task title", minLength: 1, maxLength: 200 }),
      brief: Type.String({ description: "Task brief with goal, acceptance criteria, and constraints", minLength: 1 }),
      project: Type.String({ description: "Project id from projects.json" }),
    }),
    async execute(_toolCallId, params) {
      const service = createTaskService();
      const task = service.createTask({ title: params.title, brief: params.brief, project: params.project });
      await service.dispose();
      return {
        content: [{ type: "text", text: `Task ${task.id} created with status ${task.status}; waiting for operator approval.` }],
        details: { task },
      };
    },
  });

  pi.registerTool({
    name: "task_list",
    label: "Task List",
    description: "List task proposals and their current statuses.",
    promptSnippet: "List pi-kit tasks and statuses",
    promptGuidelines: [
      "Use task_list to report task status; approval and execution belong to the operator.",
    ],
    parameters: Type.Object({}),
    async execute() {
      const service = createTaskService();
      const tasks = service.listTasks();
      await service.dispose();
      const text = tasks.length === 0
        ? "No tasks found."
        : tasks.map((task) => `${task.id} [${task.status}] ${task.title} (${task.project})`).join("\n");
      return {
        content: [{ type: "text", text }],
        details: { tasks },
      };
    },
  });
}
