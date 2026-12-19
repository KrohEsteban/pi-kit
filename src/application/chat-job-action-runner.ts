import type { ChatService } from "./chat-service.js";
import type { JobActionRunner } from "./job-scheduler.js";

export class ChatJobActionRunner implements JobActionRunner {
  public constructor(private readonly chats: ChatService) {}

  public async run(input: { chatId: string; message: string; signal: AbortSignal }): Promise<{ summary: string }> {
    return await this.chats.runTurn(input.chatId, input.message, { signal: input.signal });
  }
}
