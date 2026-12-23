export interface EmitStep {
  emit: Record<string, unknown>;
}

export interface AppendHistoryStep {
  appendHistory: {
    role: string;
    text: string;
  };
}

export interface WaitForReleaseStep {
  waitForRelease: string;
}

export interface WaitForAbortStep {
  waitForAbort: true;
}

export interface HoldPromptResponseStep {
  holdPromptResponse: string;
}

export interface DelayPromptResponseStep {
  delayPromptResponseMs: number;
}

export interface FailPromptStep {
  failPrompt: { code: string; message: string } | string;
}

export interface PromptDispositionStep {
  promptDisposition: "started" | "queued" | "handled";
}

export type ChatScriptStep =
  | EmitStep
  | AppendHistoryStep
  | WaitForReleaseStep
  | WaitForAbortStep
  | HoldPromptResponseStep
  | DelayPromptResponseStep
  | FailPromptStep
  | PromptDispositionStep;

export interface UiScriptEntry {
  id: string;
  method: "select" | "confirm" | "input" | "editor";
  title: string;
  options?: string[];
  message?: string;
  placeholder?: string;
  prefill?: string;
  timeout?: number;
}

export interface HistorySeed {
  role: string;
  text: string;
  timestamp?: string;
}

export interface NoticeSeed {
  id: string;
  createdAt: string;
  level?: "info" | "warning" | "error";
  title: string;
  body: string;
  operationId?: string | null;
}

function emit(record: Record<string, unknown>): EmitStep {
  return { emit: record };
}

export function userMessage(text: string): EmitStep {
  return emit({
    type: "message_end",
    message: { role: "user", content: [{ type: "text", text }] },
  });
}

export function streamingToolScript(promptText: string): ChatScriptStep[] {
  return [
    emit({ type: "agent_start" }),
    userMessage(promptText),
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "Analyzing the request" },
    }),
    emit({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "read",
      args: { path: "README.md" },
    }),
    emit({
      type: "tool_execution_update",
      toolCallId: "tool-1",
      toolName: "read",
      args: { path: "README.md" },
      partialResult: {
        content: [{ type: "text", text: "reading progress" }],
        details: {},
      },
    }),
    { waitForRelease: "tool-end" },
    emit({
      type: "tool_execution_end",
      toolCallId: "tool-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "tool result: README" }] },
      isError: false,
      durationMs: 1200,
    }),
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Hello from " },
    }),
    { waitForRelease: "text-final" },
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "streamed Pi" },
    }),
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hello from streamed Pi" }],
      },
    }),
    emit({ type: "agent_settled", aborted: false }),
  ];
}

export function cancelRunScript(promptText: string): ChatScriptStep[] {
  return [
    emit({ type: "agent_start" }),
    userMessage(promptText),
    emit({
      type: "tool_execution_start",
      toolCallId: "cancel-tool",
      toolName: "bash",
      args: { command: "sleep 30" },
    }),
    emit({
      type: "tool_execution_update",
      toolCallId: "cancel-tool",
      toolName: "bash",
      args: { command: "sleep 30" },
      partialResult: {
        content: [{ type: "text", text: "running long task" }],
        details: {},
      },
    }),
    { waitForAbort: true },
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "must not appear after cancel" }],
      },
    }),
  ];
}

export function delegatedProgressScript(promptText: string): ChatScriptStep[] {
  const args = {
    role: "developer",
    mode: "plan",
    directory: "/workspace/project",
    task: "Plan the delegated change.",
  };
  return [
    emit({ type: "agent_start" }),
    userMessage(promptText),
    emit({
      type: "tool_execution_start",
      toolCallId: "delegated-1",
      toolName: "developer",
      args,
    }),
    emit({
      type: "tool_execution_update",
      toolCallId: "delegated-1",
      toolName: "developer",
      args,
      partialResult: {
        content: [{ type: "text", text: "developer (plan) started" }],
        details: { progress: { kind: "start" } },
      },
    }),
    { waitForAbort: true },
  ];
}

export function resyncScript(promptText: string): ChatScriptStep[] {
  return [
    emit({ type: "agent_start" }),
    userMessage(promptText),
    emit({
      type: "tool_execution_start",
      toolCallId: "resync-tool",
      toolName: "read",
      args: { path: "README.md" },
    }),
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "partial before reconnect" },
    }),
    { waitForAbort: true },
  ];
}

export const STRUCTURED_TRANSCRIPT_FINAL_TEXT = [
  "## Result",
  "",
  "| Column A | Column B | Column C | Column D | Column E |",
  "| --- | --- | --- | --- | --- |",
  "| alpha value | beta value | `gamma_code` | delta value | epsilon value |",
  "| one | two | three | four | five |",
  "",
  "Done after tools.",
].join("\n");

export function structuredTranscriptScript(promptText: string): ChatScriptStep[] {
  return [
    emit({ type: "agent_start" }),
    userMessage(promptText),
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "Analyzing the request" },
    }),
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Analyzing the request" },
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
        ],
      },
    }),
    emit({
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "README.md" },
    }),
    emit({
      type: "tool_execution_update",
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "README.md" },
      partialResult: { content: [{ type: "text", text: "reading README" }] },
    }),
    emit({
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "README content" }] },
      isError: false,
      durationMs: 1200,
    }),
    emit({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        content: [{ type: "text", text: "README content" }],
        isError: false,
      },
    }),
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-2", name: "bash", arguments: { command: "false" } }],
      },
    }),
    emit({
      type: "tool_execution_start",
      toolCallId: "call-2",
      toolName: "bash",
      args: { command: "false" },
    }),
    emit({
      type: "tool_execution_end",
      toolCallId: "call-2",
      toolName: "bash",
      result: { content: [{ type: "text", text: "permission denied" }] },
      isError: true,
      durationMs: 700,
    }),
    emit({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "call-2",
        content: [{ type: "text", text: "permission denied" }],
        isError: true,
      },
    }),
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "provider failed",
      },
    }),
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: STRUCTURED_TRANSCRIPT_FINAL_TEXT }],
      },
    }),
    emit({ type: "agent_settled", aborted: false }),
  ];
}
