import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { validateAgentWrite } from "../application/agent-path-guard.js";
import { analyzeBashCommand } from "../application/bash-guard.js";
import { isDreamWriteAllowed } from "../application/dream-guard.js";
import { DEFAULT_WEB_FETCH_MAX_CHARS, MAX_WEB_FETCH_MAX_CHARS, fetchPage } from "../application/web-fetch.js";
import { AppError } from "../domain/errors.js";
import { readSearxngBaseUrl, resolveRuntimePaths } from "../infrastructure/runtime-config.js";
import { parseCommandArgs } from "../presentation/command-args.js";
import { createMemoryService, createOperations } from "../presentation/operations-factory.js";

function usage(): string {
  return [
    "Usage: /pi-kit <command> [--tunnel]",
    "Commands: start, stop, restart, status, doctor, memory status, dream, backup, service install",
  ].join("\n");
}

interface DelegationChannel {
  url: string;
  token: string;
}

function delegationChannel(): DelegationChannel {
  const url = process.env.PI_KIT_DELEGATION_URL;
  const token = process.env.PI_KIT_DELEGATION_TOKEN;
  if (url === undefined || url.trim() === "" || token === undefined || token.trim() === "") {
    throw new Error("Delegation channel is not configured for this chat session");
  }
  return { url: url.replace(/\/$/, ""), token };
}

async function postToEngine(
  path: string,
  payload: unknown,
  signal: AbortSignal | undefined,
  onProgress?: (message: string) => void,
): Promise<unknown> {
  if (signal?.aborted === true) throw new Error("Delegation request aborted");
  const channel = delegationChannel();
  const target = new URL(`${channel.url}${path}`);
  const bodyText = JSON.stringify(payload);
  return await new Promise<unknown>((resolvePromise, rejectPromise) => {
    let settled = false;
    let abortHandler = (): void => {};
    const finish = (error?: Error, value?: unknown): void => {
      if (settled) return;
      settled = true;
      if (signal !== undefined) signal.removeEventListener("abort", abortHandler);
      if (error !== undefined) rejectPromise(error);
      else resolvePromise(value);
    };
    const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
    const req = transport(target, {
      method: "POST",
      headers: {
        authorization: `Bearer ${channel.token}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(bodyText),
      },
    }, (res) => {
      const statusCode = res.statusCode ?? 0;
      const header = res.headers["content-type"];
      const contentType = typeof header === "string" ? header : "";
      res.setEncoding("utf8");
      let responseBody = "";
      if (statusCode < 200 || statusCode >= 300) {
        res.on("data", (chunk: string) => { responseBody += chunk; });
        res.once("end", () => {
          let message = `Engine request failed with status ${statusCode}`;
          try {
            const data = JSON.parse(responseBody) as { message?: unknown };
            if (typeof data.message === "string" && data.message.length > 0) message = data.message;
          } catch {
            // Keep the generic status message when the body is not JSON.
          }
          finish(new Error(message));
        });
        res.once("error", (error) => finish(new Error(error.message)));
        return;
      }
      if (!contentType.includes("application/x-ndjson")) {
        res.on("data", (chunk: string) => { responseBody += chunk; });
        res.once("end", () => {
          try {
            const data = JSON.parse(responseBody) as { result?: unknown };
            if (data.result === undefined) finish(new Error("Engine did not return a result"));
            else finish(undefined, data.result);
          } catch {
            finish(new Error("Engine returned invalid JSON"));
          }
        });
        res.once("error", (error) => finish(new Error(error.message)));
        return;
      }
      let buffer = "";
      let result: unknown;
      let streamError: string | null = null;
      const processLine = (line: string): void => {
        if (line.trim() === "") return;
        let record: { type?: unknown; message?: unknown; result?: unknown };
        try {
          record = JSON.parse(line) as { type?: unknown; message?: unknown; result?: unknown };
        } catch {
          streamError = "Engine returned an invalid stream record";
          return;
        }
        if (record.type === "progress" && typeof record.message === "string") {
          try {
            onProgress?.(record.message);
          } catch (error) {
            streamError = error instanceof Error ? error.message : String(error);
          }
        } else if (record.type === "result") {
          result = record.result;
        } else if (record.type === "error") {
          streamError = typeof record.message === "string" ? record.message : "Delegated run failed";
        }
      };
      res.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          processLine(line);
          if (streamError !== null) break;
        }
        if (streamError !== null) {
          finish(new Error(streamError));
          res.destroy();
          req.destroy();
        }
      });
      res.once("end", () => {
        if (streamError === null && buffer.trim() !== "") processLine(buffer);
        if (streamError !== null) finish(new Error(streamError));
        else if (result === undefined) finish(new Error("Engine did not return a result"));
        else finish(undefined, result);
      });
      res.once("error", (error) => finish(new Error(error.message)));
    });
    abortHandler = (): void => {
      finish(new Error("Delegation request aborted"));
      req.destroy();
    };
    req.once("error", (error) => {
      if (signal?.aborted === true) finish(new Error("Delegation request aborted"));
      else finish(new Error(error.message));
    });
    if (signal !== undefined) signal.addEventListener("abort", abortHandler, { once: true });
    req.end(bodyText);
  });
}

interface ReviewDecisionRecord {
  verdict: string | null;
  parseStatus: string;
  verdictLine: string | null;
  blocking: string[];
  nonBlocking: string[];
  outOfScope: string[];
  action: string;
  escalationReason: string | null;
  question: string | null;
  rounds: number;
  reworkRounds: number;
  maxReworkRounds: number;
  reviewRunIds: string[];
  reworkRunIds: string[];
}

interface DelegationResultRecord {
  runId: string;
  role: string;
  mode: string | null;
  directory: string;
  baseSha: string | null;
  artifactDirectory: string;
  output: string;
  review?: ReviewDecisionRecord | null;
}

interface DeliveryResultRecord {
  mode: string;
  directory: string;
  branch: string;
  baseBranch: string | null;
  commit: string;
  prUrl: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatFindings(label: string, findings: string[]): string[] {
  if (findings.length === 0) return [`${label}: none.`];
  return [`${label}:`, ...findings.map((finding) => `- ${finding}`)];
}

function formatDelegationResult(result: DelegationResultRecord): string {
  const label = result.role === "developer" ? `developer (${result.mode ?? "plan"})` : "reviewer";
  const header = [
    `${label} completed in ${result.directory}.`,
    result.baseSha === null ? null : `Base commit: ${result.baseSha}`,
    `Run artifacts: ${result.artifactDirectory}`,
  ].filter((line): line is string => line !== null);
  if (result.role === "reviewer" && result.review !== undefined && result.review !== null) {
    const review = result.review;
    return [
      ...header,
      "",
      "Structured review:",
      `- Verdict: ${review.verdict ?? review.parseStatus}`,
      `- Action: ${review.action}`,
      ...(review.escalationReason === null ? [] : [`- Escalation reason: ${review.escalationReason}`]),
      `- Reviewer rounds: ${review.rounds}; developer rework rounds: ${review.reworkRounds} (limit ${review.maxReworkRounds})`,
      ...formatFindings("Blocking findings", review.blocking),
      ...formatFindings("Non-blocking findings", review.nonBlocking),
      ...formatFindings("Out-of-scope findings", review.outOfScope),
      ...(review.question === null ? [] : ["", `Question for operator: ${review.question}`]),
      "",
      "Raw review:",
      result.output,
    ].join("\n");
  }
  return [...header, "", result.output].join("\n");
}

function formatDeliveryResult(result: DeliveryResultRecord): string {
  const lines = [
    `Delivery completed (${result.mode}) in ${result.directory}.`,
    `Branch: ${result.branch}`,
  ];
  if (result.baseBranch !== null) lines.push(`Base branch: ${result.baseBranch}`);
  lines.push(`Commit: ${result.commit}`);
  if (result.prUrl !== null) lines.push(`PR: ${result.prUrl}`);
  return lines.join("\n");
}

export default function registerPiKit(pi: ExtensionAPI): void {
  pi.registerCommand("pi-kit", {
    description: "Operate the pi-kit engine and Docker services",
    handler: async (args, ctx) => {
      try {
        const { command, subcommand, args: restArgs, tunnel } = parseCommandArgs(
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

  if (process.env.PI_KIT_DEVELOPER_MODE === "1") {
    pi.on("tool_call", (event) => {
      if (event.toolName === "write" || event.toolName === "edit") {
        const input = event.input as { path?: unknown };
        if (typeof input.path !== "string") return undefined;
        const workspace = process.env.PI_KIT_DELEGATION_CWD;
        if (workspace === undefined || workspace === "") {
          return { block: true, reason: "Blocked by the pi-kit developer guard: PI_KIT_DELEGATION_CWD is not configured" };
        }
        const verdict = validateAgentWrite(input.path, workspace, [resolveRuntimePaths().home]);
        if (verdict.blocked) {
          return { block: true, reason: verdict.reason ?? "Blocked by the pi-kit developer guard" };
        }
        return undefined;
      }
      if (event.toolName === "bash") {
        const input = event.input as { command?: unknown };
        if (typeof input.command !== "string") return undefined;
        const verdict = analyzeBashCommand(input.command, "developer");
        if (verdict.blocked) {
          return { block: true, reason: verdict.reason ?? "Blocked by the pi-kit developer guard" };
        }
        return undefined;
      }
      return undefined;
    });
  }

  if (process.env.PI_KIT_REVIEWER_MODE === "1") {
    pi.on("tool_call", (event) => {
      if (event.toolName === "write" || event.toolName === "edit") {
        return { block: true, reason: "Blocked by the pi-kit reviewer guard: reviewer runs are read-only" };
      }
      if (event.toolName !== "bash") return undefined;
      const input = event.input as { command?: unknown };
      if (typeof input.command !== "string") return undefined;
      const verdict = analyzeBashCommand(input.command, "reviewer");
      if (!verdict.blocked) return undefined;
      return {
        block: true,
        reason: verdict.reason ?? "Blocked by the pi-kit reviewer guard: only read-only git commands are allowed",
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
      const query = params.query.trim();
      if (query.length === 0) {
        throw new AppError("invalid_query", "query must not be empty after trimming", 400);
      }
      const baseUrl = readSearxngBaseUrl(resolveRuntimePaths());
      const url = new URL("/search", baseUrl);
      url.searchParams.set("q", query);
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
    name: "web_fetch",
    label: "Web Fetch",
    description: "Fetch an http or https URL and return readable text, page title, and final URL. Blocks non-HTTP schemes, credentials, loopback, private, link-local, and cloud metadata addresses by default.",
    promptSnippet: "Fetch and read a web page by URL",
    promptGuidelines: [
      "Use web_fetch to read a page returned by web_search before relying on details not present in the snippet; cite the final URL.",
      "Only http and https URLs are allowed; localhost, private, link-local, metadata addresses, and embedded-credential URLs are blocked.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "http or https URL to fetch", minLength: 1, maxLength: 2048 }),
      max_chars: Type.Optional(Type.Integer({
        description: `Maximum characters to return (default ${DEFAULT_WEB_FETCH_MAX_CHARS}, max ${MAX_WEB_FETCH_MAX_CHARS})`,
        minimum: 100,
        maximum: MAX_WEB_FETCH_MAX_CHARS,
      })),
    }),
    async execute(_toolCallId, params) {
      const result = await fetchPage(params.url, {
        maxChars: params.max_chars ?? DEFAULT_WEB_FETCH_MAX_CHARS,
      });
      const lines: string[] = [];
      if (result.title !== null) lines.push(`Title: ${result.title}`);
      lines.push(`Final URL: ${result.url}`, `Content-Type: ${result.contentType}`, "", result.text);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "developer",
    label: "Developer Agent",
    description: "Delegate planning or implementation to the developer agent in a project directory. Plan mode is read-only; build mode writes code and runs checks using the operator-approved plan.",
    promptSnippet: "Delegate plan or build work to the developer agent",
    promptGuidelines: [
      "Call developer with mode=plan first, present the plan to the operator, and call mode=build only after the operator approves it.",
      "For plan revisions, call developer with mode=plan and pass the operator's feedback.",
      "Automatic review rework is performed by the engine inside the reviewer call; do not call developer for review rework unless the operator asks.",
    ],
    parameters: Type.Object({
      directory: Type.String({ description: "Project directory to work in", minLength: 1 }),
      mode: StringEnum(["plan", "build"] as const, { description: "Plan (read-only) or build (write and verify)" }),
      task: Type.String({ description: "Task description and constraints", minLength: 1 }),
      plan: Type.Optional(Type.String({ description: "Approved plan; required for mode=build" })),
      feedback: Type.Optional(Type.String({ description: "Operator feedback for a plan revision or review findings for build rework" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      try {
        const result = await postToEngine(
          "/v1/delegations",
          {
            role: "developer",
            directory: params.directory,
            mode: params.mode,
            task: params.task,
            ...(params.plan === undefined ? {} : { plan: params.plan }),
            ...(params.feedback === undefined ? {} : { feedback: params.feedback }),
          },
          signal,
          (message) => onUpdate?.({
            content: [{ type: "text", text: message }],
            details: { progress: message },
          }),
        );
        const delegation = result as DelegationResultRecord;
        return {
          content: [{ type: "text", text: formatDelegationResult(delegation) }],
          details: delegation,
        };
      } catch (error) {
        throw new Error(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "reviewer",
    label: "Reviewer Agent",
    description: "Delegate a clean-context read-only review of working-tree changes against the approved plan and captured base commit.",
    promptSnippet: "Delegate a read-only review to the reviewer agent",
    promptGuidelines: [
      "Call reviewer once after developer build finishes and pass the operator-approved plan.",
      "The engine automatically sends in-scope blocking findings back to developer and re-runs reviewer up to the configured limit; it returns a structured review result.",
      "If the structured review action is escalate, stop and ask the operator the explicit question included in the result; if approved, show non-blocking/out-of-scope notes and ask about delivery.",
    ],
    parameters: Type.Object({
      directory: Type.String({ description: "Project directory whose working tree was changed", minLength: 1 }),
      task: Type.String({ description: "Task description and constraints", minLength: 1 }),
      plan: Type.String({ description: "The operator-approved plan", minLength: 1 }),
      baseSha: Type.Optional(Type.String({ description: "Optional base git commit; the engine uses the captured base SHA by default" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      try {
        const result = await postToEngine(
          "/v1/delegations",
          {
            role: "reviewer",
            directory: params.directory,
            task: params.task,
            plan: params.plan,
            ...(params.baseSha === undefined ? {} : { baseSha: params.baseSha }),
          },
          signal,
          (message) => onUpdate?.({
            content: [{ type: "text", text: message }],
            details: { progress: message },
          }),
        );
        const delegation = result as DelegationResultRecord;
        return {
          content: [{ type: "text", text: formatDelegationResult(delegation) }],
          details: delegation,
        };
      } catch (error) {
        throw new Error(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "deliver",
    label: "Deliver Changes",
    description: "Engine-side delivery of confirmed changes: commit, push, or open a pull request (default). Call only after the operator explicitly confirms delivery.",
    promptSnippet: "Deliver confirmed changes via the engine (PR by default)",
    promptGuidelines: [
      "Call deliver only after the operator explicitly confirms delivery.",
      "When the operator does not specify a delivery form, use the default mode=pr.",
    ],
    parameters: Type.Object({
      directory: Type.String({ description: "Git repository directory to deliver", minLength: 1 }),
      title: Type.String({ description: "Commit and PR title", minLength: 1 }),
      body: Type.Optional(Type.String({ description: "Optional PR body" })),
      mode: Type.Optional(StringEnum(["commit", "push", "pr"] as const, { description: "Delivery mode; defaults to pr" })),
      branch: Type.Optional(Type.String({ description: "Optional branch name for PR delivery" })),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const result = await postToEngine(
          "/v1/deliveries",
          {
            directory: params.directory,
            title: params.title,
            ...(params.body === undefined ? {} : { body: params.body }),
            ...(params.mode === undefined ? {} : { mode: params.mode }),
            ...(params.branch === undefined ? {} : { branch: params.branch }),
          },
          signal,
        );
        const delivery = result as DeliveryResultRecord;
        return {
          content: [{ type: "text", text: formatDeliveryResult(delivery) }],
          details: delivery,
        };
      } catch (error) {
        throw new Error(errorMessage(error));
      }
    },
  });
}
