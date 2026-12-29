import { useState } from "react";
import { motion } from "motion/react";
import { ArrowRight, Check, LockKeyhole, PhoneCall, RotateCcw, ShoppingCart } from "lucide-react";
import { Button } from "./components/ui/button";
import { cn } from "./components/ui/utils";
import { Voice } from "./Voice";

const turns = [
  {
    time: "3:01 AM",
    text: "Hi Sam, it’s PageOut. Checkout is failing after version 2.14.2 went out. I’m checking how many orders failed.",
    action: "Is it the database?",
    state: "Open",
  },
  {
    time: "3:02 AM",
    text: "81 of the last 110 orders failed. A background job from version 2.14.2 locked the products table.",
    action: "Roll it back",
    state: "Investigating",
  },
  {
    time: "3:03 AM",
    text: "Use the four-digit code I read you to roll back to 2.14.1. Press pound to confirm.",
    action: "Press # to confirm",
    state: "Approval needed",
  },
  { time: "3:04 AM", text: "Recovered. Checkout is back. All three checks passed.", action: "Replay call", state: "Recovered" },
];
export function Showcase() {
  const [step, go] = useState(0);
  const turn = turns[step]!;
  const done = step === 3;
  return (
    <section aria-label="Sample call" data-testid="preview" className="relative mx-auto w-full max-w-[452px] pb-12 text-left lg:mr-5">
      <div className="relative overflow-hidden rounded-[26px] border border-white/25 bg-linear-to-br from-slate-950/85 to-[#121630]/80 px-5 pt-5 pb-12 shadow-[0_35px_80px_#05092266,inset_0_1px_1px_#ffffff1c] backdrop-blur-2xl sm:px-7 sm:pt-6">
        <div className="flex items-center gap-3">
          <div className="grid size-10 place-items-center rounded-full bg-emerald-300/12 text-emerald-300 ring-1 ring-emerald-200/20 ring-inset">
            <PhoneCall className="size-[18px]" />
          </div>
          <div>
            <h2 className="font-semibold tracking-tight">PageOut</h2>
            <p className="text-xs text-indigo-100/75">Sample call</p>
          </div>
          <div className="ml-auto font-mono text-[13px] text-indigo-100">{turn.time}</div>
        </div>
        <Voice
          active={!done}
          className={cn("my-3 h-16 text-indigo-300 drop-shadow-[0_0_10px_#9c84ff] sm:my-4 sm:h-[76px]", done && "text-emerald-300")}
        />
        <div aria-live="polite">
          <motion.p
            key={step}
            initial={{ opacity: 0, y: 5 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22 }}
            className="min-h-[96px] text-lg leading-[1.48] font-medium tracking-[-.025em] text-balance sm:text-[21px]"
          >
            “{turn.text}”
          </motion.p>
        </div>
        <div className="mt-4 mb-3 flex items-center justify-between gap-1">
          <Button
            data-testid="preview-next"
            variant="outline"
            className="h-10 rounded-full border-white/20 bg-white/10 text-[13px] hover:bg-white/20 hover:text-white"
            onClick={() => go((step + 1) % turns.length)}
          >
            {step === 2 && <LockKeyhole />}
            {turn.action}
            {done ? <RotateCcw /> : <ArrowRight />}
          </Button>
          <div className="flex items-center">
            {turns.map((t, i) => (
              <button
                key={i}
                className="grid h-10 w-5 place-items-center sm:w-6"
                aria-label={t.state}
                aria-pressed={i === step}
                onClick={() => go(i)}
              >
                <span className={cn("h-1 rounded-full transition-all", i === step ? "w-4 bg-white" : "w-1.5 bg-white/35 hover:bg-white")} />
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="relative mx-auto -mt-[34px] w-[91%] rounded-2xl border border-white/80 bg-white p-4 text-foreground shadow-[0_12px_42px_#05092255] sm:p-5">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <ShoppingCart className="text-muted-foreground" />
          Checkout
          <span
            className={cn(
              "ml-auto inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[11px] font-medium",
              done ? "bg-emerald-50 text-emerald-700" : step === 2 ? "bg-amber-50 text-amber-800" : "bg-rose-50 text-rose-700",
            )}
          >
            <i className="size-1.5 rounded-full bg-current" />
            {turn.state}
          </span>
        </div>
        <div className="mt-3 flex items-end gap-3">
          <div className="shrink-0">
            <p className="text-xs text-muted-foreground">{step === 0 ? "Latest release" : "Failed orders"}</p>
            <p className="mt-1 text-2xl leading-none font-semibold tracking-tight tabular-nums">
              {step === 0 ? (
                "2.14.2"
              ) : (
                <>
                  {done ? 0 : 81}
                  <span className="text-sm font-normal text-muted-foreground"> / {done ? 330 : 110}</span>
                </>
              )}
            </p>
          </div>
          {step === 2 ? (
            <div className="ml-auto flex gap-1.5" aria-hidden>
              {["•", "•", "•", "•", "#"].map((x, i) => (
                <motion.span
                  key={i}
                  initial={{ y: 5, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  transition={{ delay: i * 0.08 }}
                  className="grid h-8 w-5 place-items-center rounded-md bg-accent font-semibold text-primary sm:w-7"
                >
                  {x}
                </motion.span>
              ))}
            </div>
          ) : done ? (
            <div className="ml-auto flex gap-1.5">
              {[1, 2, 3].map((i) => (
                <motion.span
                  key={i}
                  initial={{ scale: 0.8 }}
                  animate={{ scale: 1 }}
                  transition={{ delay: i * 0.09 }}
                  className="grid size-8 place-items-center rounded-lg bg-emerald-50 text-emerald-700"
                >
                  <Check />
                </motion.span>
              ))}
            </div>
          ) : (
            <div aria-hidden className="flex h-[43px] flex-1 items-end justify-end gap-[3px]">
              {Array.from({ length: 28 }, (_, i) => (
                <span
                  key={i}
                  className={cn("max-w-1.5 flex-1 rounded-sm", i < 6 ? "bg-slate-200" : "bg-rose-400")}
                  style={{ height: i < 6 ? 4 : 9 + 24 * Math.sin(i * 1.72) ** 2 + 11 * Math.cos(i * 0.5) ** 4 }}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
