import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createOperations } from "../presentation/operations-factory.js";

function usage(): string {
  return [
    "Usage: /pi-kit <command> [--tunnel]",
    "Commands: start, stop, restart, status, doctor, service install",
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
        else if (command === "service" && subcommand === "install") result = await operations.serviceInstall();
        else result = { code: "invalid_command", message: usage() };
        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
      } catch (error) {
        ctx.ui.notify(JSON.stringify({ code: "operation_failed", message: error instanceof Error ? error.message : String(error) }), "error");
      }
    },
  });
}
