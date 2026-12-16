export const DEFAULT_BODY_LIMIT = 1_000_000;

export type BodyReadResult = { ok: true; text: string } | { ok: false; response: Response };

function tooLarge(): Response {
  return Response.json(
    { code: "body_too_large", message: "Request body is too large" },
    { status: 413 },
  );
}

export async function readBody(request: Request, limit: number): Promise<BodyReadResult> {
  const stream = request.body;
  if (stream === null) return { ok: true, text: "" };
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, response: tooLarge() };
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return { ok: true, text };
}
