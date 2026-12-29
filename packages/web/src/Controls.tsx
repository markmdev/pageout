import { useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Check, Copy as CopyIcon } from "lucide-react";
import type { Member, Workspace } from "./api.ts";
export function Copy({ value, children, testId }: { value: string; children: ReactNode; testId?: string }) {
  const [done, set] = useState(false);
  return (
    <button
      data-testid={testId}
      className="subtle"
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        set(true);
        setTimeout(() => set(false), 1800);
      }}
    >
      {done ? <Check /> : <CopyIcon />}
      {done ? "Copied" : children}
    </button>
  );
}
export function Jump({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="btn dark" href={href}>
      {children}
      <ArrowRight />
    </a>
  );
}
export function Back({ href = "#incidents", children = "Incidents" }: { href?: string; children?: ReactNode }) {
  return (
    <a href={href} className="back">
      <ArrowLeft />
      {children}
    </a>
  );
}
export type PageProps = { data: Workspace; reload: () => void };
export type Roster = Member[];
