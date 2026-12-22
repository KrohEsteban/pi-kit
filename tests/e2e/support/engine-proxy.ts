import { createServer, request as httpRequest, type Server } from "node:http";

export interface EngineProxyOptions {
  port: number;
  targetHost: string;
  targetPort: number;
}

export interface EngineProxy {
  url: string;
  activeEventStreams(): number;
  cutEvents(): number;
  setEventsHeld(held: boolean): void;
  close(): Promise<void>;
}

interface ActiveEventStream {
  downstream: import("node:http").ServerResponse;
  upstreamRequest: import("node:http").ClientRequest;
}

function isEventStreamRequest(method: string | undefined, url: string | undefined): boolean {
  if (method !== "GET" || url === undefined) return false;
  return new URL(url, "http://proxy.invalid").pathname === "/v1/events";
}

export async function startEngineProxy(options: EngineProxyOptions): Promise<EngineProxy> {
  const activeStreams = new Set<ActiveEventStream>();
  // Held SSE responses bypass activeStreams, so activeEventStreams() only tracks proxied streams.
  const heldStreams = new Set<import("node:http").ServerResponse>();
  let eventsHeld = false;

  const endHeldStreams = (): void => {
    for (const response of heldStreams) {
      if (!response.writableEnded) response.end();
    }
    heldStreams.clear();
  };

  const server: Server = createServer((request, response) => {
    if (eventsHeld && isEventStreamRequest(request.method, request.url)) {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.write(": held\n\n");
      heldStreams.add(response);
      response.once("close", () => { heldStreams.delete(response); });
      return;
    }
    const upstreamRequest = httpRequest({
      host: options.targetHost,
      port: options.targetPort,
      method: request.method,
      path: request.url,
      headers: {
        ...request.headers,
        host: `${options.targetHost}:${options.targetPort}`,
      },
    }, (upstreamResponse) => {
      const headers = { ...upstreamResponse.headers };
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, headers);

      if (isEventStreamRequest(request.method, request.url)) {
        const stream: ActiveEventStream = { downstream: response, upstreamRequest };
        activeStreams.add(stream);
        const remove = (): void => { activeStreams.delete(stream); };
        response.once("finish", remove);
        response.once("close", remove);
      }

      upstreamResponse.on("error", () => {
        if (!response.writableEnded) response.end();
      });
      upstreamResponse.pipe(response);
    });

    upstreamRequest.on("error", () => {
      if (response.destroyed) return;
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "application/json" });
        response.end(JSON.stringify({ code: "engine_unavailable", message: "Engine proxy request failed" }));
        return;
      }
      if (!response.writableEnded) response.end();
    });

    request.on("error", () => {
      if (!upstreamRequest.destroyed) upstreamRequest.destroy();
    });
    response.on("close", () => {
      if (!response.writableEnded && !upstreamRequest.destroyed) upstreamRequest.destroy();
    });
    request.pipe(upstreamRequest);
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const url = `http://127.0.0.1:${options.port}`;

  return {
    url,
    activeEventStreams(): number {
      return activeStreams.size;
    },
    cutEvents(): number {
      const streams = [...activeStreams];
      activeStreams.clear();
      for (const { downstream, upstreamRequest } of streams) {
        if (!downstream.writableEnded) downstream.end();
        if (!upstreamRequest.destroyed) upstreamRequest.destroy();
      }
      return streams.length;
    },
    setEventsHeld(held: boolean): void {
      eventsHeld = held;
      if (!held) endHeldStreams();
    },
    async close(): Promise<void> {
      endHeldStreams();
      for (const { downstream, upstreamRequest } of activeStreams) {
        if (!downstream.writableEnded) downstream.end();
        if (!upstreamRequest.destroyed) upstreamRequest.destroy();
      }
      activeStreams.clear();
      await new Promise<void>((resolvePromise) => {
        server.close(() => { resolvePromise(); });
        server.closeAllConnections();
      });
    },
  };
}
