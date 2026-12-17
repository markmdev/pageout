type TestEvent = { type: string; data: { name: string; nesting: number; file?: string; details?: { duration_ms?: number; error?: { message?: string } } } };

export default async function* jsonReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const tests: { file: string; name: string; passed: boolean; durationMs: number; error: string | null }[] = [];
  for await (const event of source) {
    if ((event.type !== "test:pass" && event.type !== "test:fail") || event.data.nesting !== 0) continue;
    if (event.data.details?.duration_ms === undefined) continue;
    tests.push({
      file: (event.data.file ?? "").replace(/^.*\/test\//, "test/"),
      name: event.data.name,
      passed: event.type === "test:pass",
      durationMs: Math.round(event.data.details.duration_ms),
      error: event.type === "test:fail" ? (event.data.details.error?.message ?? "failed") : null,
    });
  }
  const files = tests.filter((t) => t.file.endsWith(".test.ts"));
  yield JSON.stringify({ generatedAt: new Date().toISOString(), passed: files.filter((t) => t.passed).length, failed: files.filter((t) => !t.passed).length, tests: files }, null, 2) + "\n";
}
