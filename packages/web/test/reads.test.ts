import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { orderedReads } from "../src/reads.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const answering = (delays: number[]) => {
  let asked = 0;
  return () => {
    const turn = ++asked;
    return new Promise<number>((resolve) => setTimeout(() => resolve(turn), delays[turn - 1] ?? 0));
  };
};

test("answers that each take longer than the poll interval are all used", async () => {
  const used: number[] = [];
  const reads = orderedReads(answering(Array(10).fill(3400)), (answer) => answer.ok && used.push(answer.value));
  void reads.read();
  const timer = setInterval(reads.poll, 3000);
  await vi.advanceTimersByTimeAsync(10_100);
  clearInterval(timer);
  expect(used).toEqual([1, 2, 3]);
});

test("an answer asked for earlier never replaces one asked for later", async () => {
  const used: number[] = [];
  const reads = orderedReads(answering([900, 100, 100]), (answer) => answer.ok && used.push(answer.value));
  void reads.read();
  void reads.read();
  await vi.advanceTimersByTimeAsync(1000);
  expect(used).toEqual([2]);
  void reads.read();
  await vi.advanceTimersByTimeAsync(1000);
  expect(used).toEqual([2, 3]);
});

test("a late failure does not mark newer data as stale, and stuck reads do not pile up behind polls", async () => {
  const used: string[] = [];
  let asked = 0;
  const reads = orderedReads(
    () => (++asked === 1 ? new Promise<string>((_, reject) => setTimeout(() => reject(new Error("late")), 500)) : asked === 2 ? Promise.resolve("fresh") : new Promise<string>(() => {})),
    (answer) => used.push(answer.ok ? answer.value : "failed"),
  );
  void reads.read();
  void reads.read();
  await vi.advanceTimersByTimeAsync(600);
  expect(used).toEqual(["fresh"]);
  for (let i = 0; i < 5; i++) reads.poll();
  expect(asked).toBe(4);
});
