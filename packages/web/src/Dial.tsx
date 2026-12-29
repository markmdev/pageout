import { useState, type FormEvent } from "react";
import { ArrowRight, Headphones, Phone, PhoneCall } from "lucide-react";
import { api, problem } from "./api";
import { useDial } from "./shared-hooks/workspace";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Brand, Field, Notice } from "./Controls";
import { cn } from "./components/ui/utils";

export const browserHref = "/app?sample=1#browser";
function usePhone(purpose: string, invite?: string) {
  const [dial, setDial] = useState<{ id: string; code: string; incidentId?: string }>();
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  useDial(dial, () => setDial(undefined), setError);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      setDial(await api("workspace/call", { purpose, invite, ...Object.fromEntries(new FormData(e.currentTarget)) }));
    } catch (e) {
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  };
  return { submit, error, busy, dial };
}
function Verification({ code }: { code: string }) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl bg-accent p-4 text-sm text-accent-foreground">
      <PhoneCall />
      <span>When you answer, key in</span>
      <strong className="text-xl tabular-nums tracking-widest" data-testid="challenge">
        {code.split("").join(" ")}
      </strong>
    </div>
  );
}
export function Sample({ phone, dark = false }: { phone?: string | null; dark?: boolean }) {
  const { submit, error, busy, dial } = usePhone("sample");
  return (
    <div className="grid w-full max-w-[440px] gap-3.5 text-sm">
      {dial ? (
        <Verification code={dial.code} />
      ) : (
        phone && (
          <form
            onSubmit={submit}
            className={cn(
              "flex items-center gap-1 rounded-xl p-1.5 ring-1 ring-inset",
              dark
                ? "bg-white/10 shadow-lg ring-white/25 backdrop-blur-md focus-within:ring-white/60"
                : "bg-muted ring-border focus-within:ring-primary",
            )}
          >
            <Phone className="ml-2.5 opacity-70" />
            <Input
              name="phone"
              type="tel"
              autoComplete="tel"
              aria-label="Your phone number"
              placeholder="+1 415 555 0134"
              required
              className={cn(
                "h-10 flex-1 border-0 bg-transparent px-1.5 text-base font-normal shadow-none focus-visible:ring-0 sm:text-[15px]",
                dark && "placeholder:text-indigo-100/80",
              )}
            />
            <Button
              disabled={busy}
              className={cn("h-10 text-[13px] sm:px-4 sm:text-sm", dark && "bg-white text-night hover:bg-indigo-100 active:bg-indigo-200")}
            >
              {busy ? "Calling…" : "Call my phone"}
              <ArrowRight className="hidden sm:block" />
            </Button>
          </form>
        )
      )}
      <Notice>{error}</Notice>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="lg"
          asChild
          variant={phone ? "ghost" : "default"}
          className={cn(
            "h-10 rounded-lg",
            phone && "px-0 hover:bg-transparent hover:underline has-[>svg]:px-0",
            dark && (phone ? "text-white hover:text-white" : "bg-white text-night hover:bg-indigo-100"),
          )}
        >
          <a href={browserHref}>
            <Headphones />
            Talk in the browser{!phone && <ArrowRight />}
          </a>
        </Button>
        {!phone && dark && (
          <a href="/app" className="inline-flex items-center gap-2 px-2 font-medium hover:underline">
            Open app <ArrowRight />
          </a>
        )}
      </div>
      {phone && (
        <p className={cn("max-w-[386px] text-xs leading-[1.55]", dark ? "text-indigo-100/80" : "text-muted-foreground")}>
          By pressing Call my phone, you agree to a sample call using an AI voice. We use your number for this call and keep a scrambled
          identifier for daily limits and opt-outs.{" "}
          <a href="/privacy" className="underline underline-offset-2">
            Privacy and opt-outs
          </a>
        </p>
      )}
    </div>
  );
}
export function Account({ type, invite }: { type: string; invite?: string }) {
  const { dial, error, busy, submit } = usePhone(type, invite);
  const signin = type === "signin";
  return (
    <main className="relative grid min-h-dvh place-items-center overflow-hidden bg-night p-5 text-sm">
      <img src="/nightfall.webp" alt="" className="absolute inset-0 size-full object-cover" />
      <div className="relative grid w-full max-w-[418px] justify-items-center gap-7 py-7">
        <div className="text-white">
          <Brand />
        </div>
        <form onSubmit={submit} className="grid w-full gap-5 rounded-2xl bg-white p-6 shadow-2xl sm:p-8">
          <h1 className="text-[25px] font-semibold tracking-[-.045em]">
            {type === "create" ? "Create a workspace" : signin ? "Sign in" : "Join your team"}
          </h1>
          {dial ? (
            <Verification code={dial.code} />
          ) : (
            <>
              <p className="-mt-3 leading-relaxed text-muted-foreground">
                We’ll call you with an AI voice to verify your number.
                {!signin && " By joining, you agree to on-call alerts. Calls are transcribed and saved with the incident."}
              </p>
              {!signin && (
                <Field label="Your name">
                  <Input name="name" autoComplete="name" maxLength={60} required />
                </Field>
              )}
              {type === "create" && (
                <Field label="Workspace name">
                  <Input name="workspace" required maxLength={80} />
                </Field>
              )}
              <Field label="Phone number" hint="Include the US or Canadian country code (+1).">
                <Input type="tel" autoComplete="tel" placeholder="+1 415 555 0134" name="phone" required />
              </Field>
              <Button disabled={busy} className="h-10">
                <Phone />
                {busy ? "Calling…" : "Call me to confirm"}
              </Button>
            </>
          )}
          <Notice>{error}</Notice>
          <div className="flex justify-between gap-3 text-[13px] font-medium text-primary">
            <a href="/app">Back to app</a>
            <a href={signin ? "/app#create" : "/app#signin"}>{signin ? "Create a workspace" : "Sign in"}</a>
          </div>
        </form>
        <a href="/privacy" className="text-white hover:underline">
          Privacy
        </a>
      </div>
    </main>
  );
}
