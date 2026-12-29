import { useState, type ReactNode, type ComponentProps } from "react";
import { ArrowLeft, Check, Copy as CopyIcon, CircleAlert, LoaderCircle, ArrowRight } from "lucide-react";
import type { Workspace } from "./api";
import { Button } from "./components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./components/ui/alert-dialog";
import { cn } from "./components/ui/utils";
import { problem } from "./api";

export type PageProps = { data: Workspace; reload: () => void };
export function useAction() {
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}
export function Brand({ small = false }: { small?: boolean }) {
  return (
    <a
      className={cn(
        "inline-flex w-fit items-center font-display font-extrabold tracking-[-.055em]",
        small ? "gap-2 text-[19px]" : "gap-2.5 text-[23px]",
      )}
      href="/"
    >
      <img src="/favicon.svg" alt="" className={small ? "size-7" : "size-8"} />
      PageOut
    </a>
  );
}
export function Notice({ children, className }: { children: ReactNode; className?: string }) {
  if (!children) return null;
  return (
    <div role="alert" className={cn("flex items-start gap-2 rounded-lg bg-rose-50 p-3 text-sm text-rose-900", className)}>
      <CircleAlert className="mt-0.5" />
      <div>{children}</div>
    </div>
  );
}
export function Loading({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="flex items-center justify-center gap-2 py-14 text-sm text-muted-foreground">
      <LoaderCircle className="motion-safe:animate-spin" />
      {children}
    </div>
  );
}
export function Copy({ value, children, testId }: { value: string; children: ReactNode; testId?: string }) {
  const [done, set] = useState(false),
    [error, fail] = useState(false);
  return (
    <>
      <Button
        data-testid={testId}
        size="sm"
        type="button"
        variant="outline"
        onBlur={() => set(false)}
        onClick={async () => {
          if (!navigator.clipboard) return fail(true);
          try {
            await navigator.clipboard.writeText(value);
            set(true);
            fail(false);
          } catch (e) {
            if (!(e instanceof DOMException)) throw e;
            fail(true);
            set(false);
          }
        }}
      >
        {done ? <Check className="text-emerald-600" /> : <CopyIcon />}
        {done ? "Copied" : children}
      </Button>
      {error && <Notice>Allow clipboard access and try again.</Notice>}
    </>
  );
}
export function Confirm({
  title,
  body,
  action,
  children,
  onConfirm,
  destructive = true,
}: {
  title: string;
  body: string;
  action: string;
  children: ReactNode;
  onConfirm: () => void;
  destructive?: boolean;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>{children}</AlertDialogTrigger>
      <AlertDialogContent className="max-h-[90dvh] overflow-auto rounded-2xl sm:max-w-sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction data-testid="confirm" variant={destructive ? "destructive" : "default"} onClick={onConfirm}>
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
export function Back({ href = "#incidents", children = "Incidents" }: { href?: string; children?: ReactNode }) {
  return (
    <a href={href} className="mb-5 inline-flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground hover:text-primary">
      <ArrowLeft />
      {children}
    </a>
  );
}
export function Jump({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button asChild>
      <a href={href}>
        {children}
        <ArrowRight />
      </a>
    </Button>
  );
}
export function Title({ children, actions, description }: { children: ReactNode; actions?: ReactNode; description?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-[26px] leading-tight font-semibold tracking-[-.045em]">{children}</h1>
        {description && <p className="mt-1.5 text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
export function Panel({ className, ...props }: ComponentProps<"section">) {
  return <section className={cn("rounded-xl border bg-white p-5 shadow-panel sm:p-6", className)} {...props} />;
}
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="grid min-w-0 gap-2 font-medium">
      {label}
      {children}
      {hint && <span className="text-[13px] leading-5 font-normal text-muted-foreground">{hint}</span>}
    </label>
  );
}
export function Avatar({ name, className }: { name: string; className?: string }) {
  const tint = ["bg-sky-100 text-sky-800", "bg-violet-100 text-violet-800", "bg-amber-100 text-amber-800", "bg-teal-100 text-teal-800"];
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-full text-xs font-semibold ring-1 ring-black/5 ring-inset",
        tint[name.charCodeAt(0) % 4],
        className,
      )}
    >
      {name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((s) => s[0])
        .join("")
        .toUpperCase()}
    </span>
  );
}
