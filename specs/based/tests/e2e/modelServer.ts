import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

interface ChatRequest {
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
}

/** An endpoint with the OpenAI API, whose answers come from the test. */
export async function startModelServer(on: { embed?: (text: string) => number[]; chat?: (request: ChatRequest) => string | ToolCall }) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const send = (body: unknown) => res.setHeader("content-type", "application/json").end(JSON.stringify(body));
    if (req.url?.endsWith("/models")) return send({ data: [{ id: "e2e" }] });
    const body = JSON.parse(raw);
    if (req.url?.endsWith("/embeddings")) {
      return send({ data: [body.input].flat().map((text: string, index: number) => ({ index, embedding: on.embed!(text) })) });
    }
    const answer = on.chat!(body);
    const delta =
      typeof answer === "string"
        ? { role: "assistant", content: answer }
        : { role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: answer.name, arguments: JSON.stringify(answer.args) } }] };
    if (!body.stream) {
      return send({ id: "1", model: "e2e", choices: [{ index: 0, message: delta, finish_reason: typeof answer === "string" ? "stop" : "tool_calls" }] });
    }
    res.setHeader("content-type", "text/event-stream");
    const chunk = (choice: unknown) => res.write(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", model: "e2e", choices: [choice] })}\n\n`);
    chunk({ index: 0, delta });
    chunk({ index: 0, delta: {}, finish_reason: typeof answer === "string" ? "stop" : "tool_calls" });
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, stop: () => server.close() };
}
