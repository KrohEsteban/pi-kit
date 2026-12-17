import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { analyzeBashCommand } from "../application/bash-guard.js";
import { isDreamWriteAllowed } from "../application/dream-guard.js";
import { validateWorkerWrite } from "../application/worker-path-guard.js";
import { TASK_KINDS, type TaskKind } from "../domain/task.js";
import { AppError } from "../domain/errors.js";
import { readSearxngBaseUrl, resolveRuntimePaths } from "../infrastructure/runtime-config.js";
import { parseCommandArgs } from "../presentation/command-args.js";
import { createMemoryService, createOperations, createTaskService } from "../presentation/operations-factory.js";

function usage(): string {
  return [
    "Usage: /pi-kit <command> [--tunnel]",
    "Commands: start, stop, restart, status, doctor, memory status, dream, task list, task get, task approve, task cancel, task publish, project list, project add, project remove, backup, service install",
  ].join("\n");
}

export default function registerPiKit(pi: ExtensionAPI): void {
  pi.registerCommand("pi-kit", {
    description: "Operate the pi-kit engine and Docker services",
    handler: async (args, ctx) => {
      try {
        const { command, subcommand, flags, args: restArgs, tunnel } = parseCommandArgs(
          args.trim().split(/\s+/).filter(Boolean),
        );
        const operations = createOperations();
        let result: unknown;
        if (command === "start") result = await operations.start(tunnel);
        else if (command === "stop") result = await operations.stop();
        else if (command === "restart") result = await operations.restart(tunnel);
        else if (command === "status") result = await operations.status();
        else if (command === "doctor") result = await operations.doctor();
        else if (command === "memory" && subcommand === "status") result = operations.memoryStatus();
        else if (command === "dream") result = await operations.dream();
        else if (command === "task" && subcommand === "list") result = operations.listTasks();
        else if (command === "task" && subcommand === "get" && flags[0] !== undefined) result = operations.getTask(flags[0]);
        else if (command === "task" && subcommand === "approve" && flags[0] !== undefined) result = operations.approveTaskQueued(flags[0]);
        else if (command === "task" && subcommand === "cancel" && flags[0] !== undefined) result = operations.cancelTask(flags[0]);
        else if (command === "task" && subcommand === "publish" && flags[0] !== undefined) result = await operations.publishTask(flags[0]);
        else if (command === "project" && subcommand === "list") result = operations.listProjects();
        else if (command === "project" && subcommand === "add" && flags[0] !== undefined && flags[1] !== undefined) {
          result = operations.addProject(flags[0], flags[1], flags[2]);
        }
        else if (command === "project" && subcommand === "remove" && flags[0] !== undefined) result = operations.removeProject(flags[0]);
        else if (command === "backup") result = await operations.backup(restArgs[0]);
        else if (command === "service" && subcommand === "install") result = await operations.serviceInstall();
        else result = { code: "invalid_command", message: usage() };
        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
      } catch (error) {
        ctx.ui.notify(JSON.stringify({
          code: error instanceof AppError ? error.code : "operation_failed",
          message: error instanceof Error ? error.message : String(error),
        }), "error");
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

  if (process.env.PI_KIT_WORKER_MODE === "1") {
    pi.on("tool_call", (event) => {
      if (event.toolName === "write" || event.toolName === "edit") {
        const input = event.input as { path?: unknown };
        if (typeof input.path !== "string") return undefined;
        const workspace = process.env.PI_KIT_WORKER_CWD;
        if (workspace === undefined || workspace === "") {
          return { block: true, reason: "Blocked by the pi-kit worker guard: PI_KIT_WORKER_CWD is not configured" };
        }
        const verdict = validateWorkerWrite(input.path, workspace, [resolveRuntimePaths().home]);
        if (verdict.blocked) {
          return { block: true, reason: verdict.reason ?? "Blocked by the pi-kit worker guard" };
        }
        return undefined;
      }
      if (event.toolName === "bash") {
        const input = event.input as { command?: unknown };
        if (typeof input.command !== "string") return undefined;
        const verdict = analyzeBashCommand(input.command, "worker");
        if (verdict.blocked) {
          return { block: true, reason: verdict.reason ?? "Blocked by the pi-kit worker guard" };
        }
        return undefined;
      }
      return undefined;
    });
  }

  if (process.env.PI_KIT_PHASE_MODE) {
    pi.on("tool_call", (event) => {
      if (event.toolName !== "bash") return undefined;
      const input = event.input as { command?: unknown };
      if (typeof input.command !== "string") return undefined;
      const verdict = analyzeBashCommand(input.command, "phase");
      if (!verdict.blocked) return undefined;
      return {
        block: true,
        reason: verdict.reason ?? "Phase runs cannot push, commit, merge, switch branches, or call gh pr/issue/api",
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
    name: "web_search",
    label: "Web Search",
    description: "Search the web through the configured local SearXNG instance and return titles, URLs, and snippets.",
    promptSnippet: "Search the web through the local SearXNG instance",
    promptGuidelines: [
      "Use web_search for research that needs external sources; cite returned URLs and never invent sources.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Search query", minLength: 1, maxLength: 500 }),
      limit: Type.Optional(Type.Integer({ description: "Maximum results (default 5, max 10)", minimum: 1, maximum: 10 })),
    }),
    async execute(_toolCallId, params) {
      const baseUrl = readSearxngBaseUrl(resolveRuntimePaths());
      const url = new URL("/search", baseUrl);
      url.searchParams.set("q", params.query.trim());
      url.searchParams.set("format", "json");
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`SearXNG request failed with status ${response.status}`);
      const payload = await response.json() as unknown;
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw new Error("SearXNG returned an invalid payload");
      }
      const rawResults = (payload as { results?: unknown }).results;
      if (!Array.isArray(rawResults)) throw new Error("SearXNG returned an invalid payload");
      const limit = params.limit ?? 5;
      const results = rawResults.slice(0, limit).flatMap((item) => {
        if (typeof item !== "object" || item === null) return [];
        const record = item as Record<string, unknown>;
        if (typeof record.title !== "string" || typeof record.url !== "string") return [];
        return [{
          title: record.title,
          url: record.url,
          snippet: typeof record.content === "string" ? record.content : "",
        }];
      });
      const text = results.length === 0
        ? "No web results found."
        : results.map((result) => `- ${result.title}\n  ${result.url}\n  ${result.snippet}`.trimEnd()).join("\n");
      return {
        content: [{ type: "text", text }],
        details: { results },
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
      kind: Type.Optional(StringEnum(["repo_change", "local"] as const, {
        description: "Task kind; defaults to repo_change for projects with a repository and local otherwise",
      })),
    }),
    async execute(_toolCallId, params) {
      const service = createTaskService();
      const rawKind = typeof params.kind === "string" ? params.kind : undefined;
      const kind = rawKind !== undefined && (TASK_KINDS as readonly string[]).includes(rawKind)
        ? (rawKind as TaskKind)
        : undefined;
      const task = service.createTask({
        title: params.title,
        brief: params.brief,
        project: params.project,
        ...(kind === undefined ? {} : { kind }),
      });
      await service.dispose();
      return {
        content: [{ type: "text", text: `Task ${task.id} created with kind ${task.kind} and status ${task.status}; waiting for operator review.` }],
        details: { task },
      };
    },
  });

  pi.registerTool({
    name: "task_update",
    label: "Task Update",
    description: "Edit the title, brief, or project of an awaiting_approval task draft.",
    promptSnippet: "Edit a task draft before approval",
    promptGuidelines: [
      "Use task_update only on awaiting_approval tasks the operator asked to revise.",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "Task id" }),
      title: Type.Optional(Type.String({ description: "New task title", minLength: 1, maxLength: 200 })),
      brief: Type.Optional(Type.String({ description: "New task brief", minLength: 1 })),
      project: Type.Optional(Type.String({ description: "New project id from projects.json" })),
    }),
    async execute(_toolCallId, params) {
      const service = createTaskService();
      const task = service.updateTask(params.id, {
        ...(params.title === undefined ? {} : { title: params.title }),
        ...(params.brief === undefined ? {} : { brief: params.brief }),
        ...(params.project === undefined ? {} : { project: params.project }),
      });
      await service.dispose();
      return {
        content: [{ type: "text", text: `Task ${task.id} updated while awaiting approval.` }],
        details: { task },
      };
    },
  });

  pi.registerTool({
    name: "task_split",
    label: "Task Split",
    description: "Replace an awaiting_approval draft with multiple child task drafts.",
    promptSnippet: "Split a task draft into smaller child drafts",
    promptGuidelines: [
      "Use task_split when an awaiting_approval task is too large; the parent is marked superseded.",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "Parent task id" }),
      tasks: Type.Array(
        Type.Object({
          title: Type.String({ description: "Child task title", minLength: 1, maxLength: 200 }),
          brief: Type.String({ description: "Child task brief", minLength: 1 }),
        }),
        { minItems: 1, maxItems: 20 },
      ),
    }),
    async execute(_toolCallId, params) {
      const service = createTaskService();
      const result = service.splitTask(params.id, params.tasks);
      await service.dispose();
      return {
        content: [{
          type: "text",
          text: `Task ${result.parent.id} superseded by ${result.children.map((child) => child.id).join(", ")}.`,
        }],
        details: result,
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
        : tasks.map((task) => {
          const issue = task.issueNumber === null ? "" : ` issue #${task.issueNumber}`;
          return `${task.id} [${task.status}] ${task.kind} ${task.title} (${task.project}${issue})`;
        }).join("\n");
      return {
        content: [{ type: "text", text }],
        details: { tasks },
      };
    },
  });
}
