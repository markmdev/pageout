import type { Service } from "./api";
export const sampleMembers = ["Sam", "Priya", "Leo"].map((name, i) => ({ name, id: String(i) }));
export const samples: Service[] = ["Checkout", "Search", "Email"].map((name, i) => ({
  name,
  id: String(i),
  health: "",
  runbook: [
    "Check the products table for a blocking job. Roll checkout back to version 2.14.1 and verify that orders go through.",
    "Check the search index and queue depth.",
    "Check the delivery queue and the last release.",
  ][i]!,
  releases: [],
  requests: [],
}));
export const archives = [
  ["Checkout is returning errors", "Rolled back to 2.14.1 by Priya", "Checkout", "4 min", "12 Dec"],
  ["Search results are slow", "Cleared before the first call", "Search", "1 min", "9 Dec"],
  ["Emails are going out late", "Leo cleared the delivery queue", "Email", "18 min", "6 Dec"],
] as const;
