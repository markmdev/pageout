import { describe, expect, test } from "vitest";
import { median, phone, stamp } from "./format.ts";

describe("numbers a judge can recount", () => {
  test("an even number of samples reports the midpoint of the two middle values, not the upper one", () => {
    const firstTokenMs = [3.65, 5.83, 7.4, 200.49, 4.69, 17.82, 11.81, 859.56, 5.37, 13.6];
    expect(median(firstTokenMs)).toBeCloseTo(9.605, 6);
    expect(median([1, 3])).toBe(2);
  });

  test("an odd number of samples reports the middle value, and no samples report zero", () => {
    expect(median([9, 1, 5])).toBe(5);
    expect(median([])).toBe(0);
  });
});

describe("what the bridge shows about a line and a moment", () => {
  test("a US number is shown in the +1- international form the dial pad takes", () => {
    expect(phone("+14155550142")).toBe("+1-415-555-0142");
    expect(phone("+442071838750")).toBe("+442071838750");
  });

  test("a moment always carries its date, so an incident that is days old never looks like today's", () => {
    expect(stamp("2026-12-19T22:03:43.000Z")).toBe("19 Dec 2026, 22:03:43");
  });

  test("a September date reads the same whether the runtime abbreviates it Sep or Sept", () => {
    expect(stamp("2026-09-10T12:53:11.000Z")).toMatch(/^10 Sept? 2026, 12:53:11$/);
  });
});
