import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { listen, readBody } from "../src/shared/http.ts";

export type StubMessage = { role: string; content: string | { type: string; text?: string; name?: string; tool_use_id?: string; content?: string }[] };
export type StubBody = { model: string; max_tokens: number; stream: boolean; system: string; messages: StubMessage[]; tools: { name: string }[] };
export type StubReply = { refusal?: boolean; status?: number; text?: string[]; tool?: string | string[]; deltaDelayMs?: number; inputTokens?: number; outputTokens?: number };
export type StubRequest = { body: StubBody; raw: string; apiKey: string | undefined; version: string | undefined; finished: boolean; closedAt: number | null; deltasSent: number };

export type AnthropicStub = { url: string; server: Server; requests: StubRequest[]; reply: (body: StubBody, index: number) => StubReply };

export function lastUserText(body: StubBody): string {
  const last = body.messages.findLast((m) => m.role === "user" && typeof m.content === "string");
  return last ? (last.content as string) : "";
}

export function toolResults(body: StubBody): string[] {
  return body.messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content.filter((b) => b.type === "tool_result").map((b) => b.content ?? "")));
}

export async function startAnthropicStub(): Promise<AnthropicStub> {
  const stub: Pick<AnthropicStub, "requests" | "reply"> = { requests: [], reply: () => ({ text: ["Okay."] }) };
  const server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as StubBody;
      const seen: StubRequest = { body, raw, apiKey: req.headers["x-api-key"]?.toString(), version: req.headers["anthropic-version"]?.toString(), finished: false, closedAt: null, deltasSent: 0 };
      stub.requests.push(seen);
      res.on("close", () => (seen.closedAt = performance.now()));
      if (req.method !== "POST" || req.url !== "/v1/messages") return void res.writeHead(404).end();
      const reply = stub.reply(body, stub.requests.length - 1);
      if (reply.status && reply.status !== 200) {
        res.writeHead(reply.status, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "stubbed failure" } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = async (event: Record<string, unknown>) => {
        const frame = `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
        const cut = Math.floor(frame.length / 2);
        res.write(frame.slice(0, cut));
        await delay(1);
        res.write(frame.slice(cut));
      };
      await send({ type: "message_start", message: { id: "msg_stub", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: reply.inputTokens ?? 500, output_tokens: 1 } } });
      let index = 0;
      if (reply.text?.length) {
        await send({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
        await send({ type: "ping" });
        for (const text of reply.text) {
          if (res.destroyed) return;
          await send({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
          seen.deltasSent++;
          if (reply.deltaDelayMs) await delay(reply.deltaDelayMs);
        }
        await send({ type: "content_block_stop", index });
        index++;
      }
      const tools = typeof reply.tool === "string" ? [reply.tool] : reply.tool ?? [];
      for (const name of tools) {
        await send({ type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_stub_${stub.requests.length}_${index}`, name, input: {} } });
        await send({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "" } });
        await send({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "{}" } });
        await send({ type: "content_block_stop", index });
        index++;
      }
      await send({ type: "message_delta", delta: { stop_reason: reply.refusal ? "refusal" : tools.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: reply.outputTokens ?? 40 } });
      await send({ type: "message_stop" });
      seen.finished = true;
      res.end();
    })().catch((error: Error) => res.destroy(error));
  });
  return Object.assign(stub, { server, url: `http://127.0.0.1:${await listen(server, 0)}` });
}
