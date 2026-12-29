import type { ChatMessage, ContentBlock } from "./planner.ts";

export type LlmConfig = { apiKey: string; model: string; baseUrl: string; capMicros: number; inputMicrosPerToken: number; outputMicrosPerToken: number };

export type MessageRequest = { model: string; max_tokens: number; system: string; messages: ChatMessage[]; tools: { name: string; description: string; input_schema: Record<string, unknown> }[] };

export type StreamResult = {
  blocks: ContentBlock[];
  stopReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  ttftMs: number | null;
  aborted: boolean;
};

type StreamEvent = {
  type: string;
  index?: number;
  message?: { usage?: { input_tokens?: number } };
  content_block?: { type: string; id?: string; name?: string };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
  usage?: { output_tokens?: number };
  error?: { type?: string; message?: string };
};

type OpenBlock = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; json: string };

function closed(block: OpenBlock): ContentBlock | null {
  if (block.type === "text") return block.text ? block : null;
  return { type: "tool_use", id: block.id, name: block.name, input: block.json ? (JSON.parse(block.json) as Record<string, unknown>) : {} };
}

export async function streamMessage(config: LlmConfig, request: MessageRequest, signal: AbortSignal, onText: (delta: string) => void): Promise<StreamResult> {
  const startedAt = performance.now();
  const result: StreamResult = { blocks: [], stopReason: null, inputTokens: null, outputTokens: null, ttftMs: null, aborted: false };
  const open = new Map<number, OpenBlock>();
  const apply = (event: StreamEvent) => {
    switch (event.type) {
      case "message_start":
        result.inputTokens = event.message?.usage?.input_tokens ?? null;
        return;
      case "content_block_start":
        if (event.content_block?.type === "tool_use") open.set(event.index!, { type: "tool_use", id: event.content_block.id!, name: event.content_block.name!, json: "" });
        else if (event.content_block?.type === "text") open.set(event.index!, { type: "text", text: "" });
        return;
      case "content_block_delta": {
        const block = open.get(event.index!);
        result.ttftMs ??= Math.round((performance.now() - startedAt) * 10) / 10;
        if (block?.type === "text" && event.delta?.type === "text_delta") {
          block.text += event.delta.text ?? "";
          onText(event.delta.text ?? "");
        } else if (block?.type === "tool_use" && event.delta?.type === "input_json_delta") block.json += event.delta.partial_json ?? "";
        return;
      }
      case "content_block_stop": {
        const block = open.get(event.index!);
        const done = block && closed(block);
        if (done) result.blocks.push(done);
        open.delete(event.index!);
        return;
      }
      case "message_delta":
        result.stopReason = event.delta?.stop_reason ?? result.stopReason;
        result.outputTokens = event.usage?.output_tokens ?? result.outputTokens;
        return;
      case "error":
        throw new Error(`Anthropic stream error: ${event.error?.type ?? "unknown"}`);
    }
  };
  try {
    const res = await fetch(`${config.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": config.apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ ...request, thinking: { type: "disabled" }, stream: true }),
      signal,
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`Anthropic Messages API answered ${res.status}`);
    }
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of res.body) {
      buffered += decoder.decode(chunk, { stream: true }).replaceAll("\r\n", "\n");
      let boundary: number;
      while ((boundary = buffered.indexOf("\n\n")) >= 0) {
        const data = buffered
          .slice(0, boundary)
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("");
        buffered = buffered.slice(boundary + 2);
        if (data) apply(JSON.parse(data) as StreamEvent);
      }
    }
    if (result.stopReason === null) throw new Error("Anthropic stream ended before the message finished");
  } catch (error) {
    if (!signal.aborted) throw error;
    result.aborted = true;
    for (const block of open.values()) if (block.type === "text" && block.text) result.blocks.push(block);
  }
  return result;
}
