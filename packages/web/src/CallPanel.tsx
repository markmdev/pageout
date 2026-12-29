import { useSyncExternalStore } from "react";
import { motion } from "motion/react";
import { ArrowUp, Grid3X3, LockKeyhole, Mic, MicOff, PhoneOff, PhoneCall } from "lucide-react";
import type { useCall } from "./shared-hooks/useCall";
import { cn } from "./components/ui/utils";
import { Button } from "./components/ui/button";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogHeader,
  AlertDialogDescription,
  AlertDialogCancel,
  AlertDialogFooter,
  AlertDialogAction,
} from "./components/ui/alert-dialog";
import { Notice } from "./Controls";
import { Voice } from "./Voice";

type Call = ReturnType<typeof useCall>;
function watchClock(update: () => void) {
  const timer = setInterval(update, 1000);
  return () => clearInterval(timer);
}
function Timer({ from, until }: { from?: number; until?: string }) {
  const seconds = useSyncExternalStore(watchClock, () => {
    const now = Date.now();
    return Math.max(0, until ? Math.ceil((Date.parse(until) - now) / 1000) : Math.floor((now - (from ?? now)) / 1000));
  });
  return (
    <span className="font-mono text-[13px] tabular-nums">
      {until && !seconds ? "Expired" : Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")}
    </span>
  );
}
const digits = [..."123456789*0#"];
const letters = ["", "ABC", "DEF", "GHI", "JKL", "MNO", "PQRS", "TUV", "WXYZ", "Clear", "+", "Send"];
function Keypad({ call }: { call: Call }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 5 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15 }}
      className="shrink-0 px-5 pb-5"
    >
      <div aria-label={call.digitCount + " digits entered"} className="mb-3 flex h-4 items-center justify-center gap-2">
        {Array.from({ length: Math.max(4, call.digitCount) }, (_, i) => (
          <span key={i} className={cn("size-2 rounded-full bg-white/20", i < call.digitCount && "bg-indigo-300")} />
        ))}
      </div>
      <div className="grid grid-cols-3 gap-2">
        {digits.map((digit, i) => (
          <motion.button
            type="button"
            className={cn(
              "flex h-[clamp(44px,6.6dvh,56px)] touch-manipulation select-none flex-col items-center justify-center gap-0.5 rounded-xl bg-white/[.095] font-medium text-white shadow-[inset_0_1px_0_#ffffff21,0_2px_2px_#070a2255] transition-colors hover:bg-white/20 active:bg-indigo-500",
              digit === "#" && "bg-[#aea7fc] text-[#171639] hover:bg-indigo-200 active:bg-indigo-300",
            )}
            key={digit}
            data-key={digit}
            aria-label={digit}
            whileTap={{ scale: 0.93 }}
            onClick={() => call.act("dtmf", { digits: digit })}
          >
            <span className="text-xl leading-5 tabular-nums">{digit}</span>
            <span className="text-[9px] leading-3 font-semibold tracking-widest uppercase opacity-75">{letters[i]}</span>
          </motion.button>
        ))}
      </div>
    </motion.div>
  );
}
export function CallPanel({ call, suggestions }: { call: Call; suggestions: string[] }) {
  const { toggle, mute, pad, record, local, speak, connected, lines, log } = call;
  const pending = record?.pending;
  return (
    <section
      aria-label="Browser call"
      className="flex max-h-[calc(100dvh-92px)] flex-col overflow-y-auto rounded-[20px] bg-[#12152a] text-white shadow-[0_12px_42px_-14px_#19214655] ring-1 ring-black/10"
    >
      <AlertDialog
        open={!!call.leaving}
        onOpenChange={(open) => {
          if (!open) call.cancelLeave();
        }}
      >
        <AlertDialogContent className="rounded-2xl">
          <AlertDialogHeader>
            <AlertDialogTitle>End this call and leave?</AlertDialogTitle>
            <AlertDialogDescription>
              {pending
                ? "Hanging up cancels your pending approval. Stay on the call to enter the code."
                : "Leaving this page will disconnect your browser call."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay on call</AlertDialogCancel>
            <AlertDialogAction variant="destructive" data-testid="confirm" onClick={call.confirmLeave}>
              Hang up and leave
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <div className="relative isolate shrink-0 overflow-hidden border-b border-white/10 px-4 pt-4 pb-3 sm:px-5">
        <img src="/nightfall.webp" alt="" className="absolute inset-0 -z-10 size-full object-cover object-[50%_74%] opacity-50" />
        <div className="flex items-center gap-2.5">
          <div className="grid size-8 shrink-0 place-items-center rounded-full bg-emerald-300/15 text-emerald-300">
            <PhoneCall />
          </div>
          <strong className="font-medium">PageOut</strong>
          <Voice active={connected && !mute} className="mx-1 h-9 min-w-0 grow gap-px text-indigo-200" />
          <Timer from={call.startedAt} />
        </div>
        <div className="mt-4 flex justify-center gap-7">
          <button className="group grid justify-items-center gap-1 text-[11px] font-medium" aria-pressed={mute} onClick={call.toggleMute}>
            <span className="grid size-10 place-items-center rounded-full bg-white/15 ring-1 ring-white/15 ring-inset transition-colors group-hover:bg-white/30 group-aria-pressed:bg-white group-aria-pressed:text-night">
              {mute ? <MicOff /> : <Mic />}
            </span>
            {mute ? "Unmute" : "Mute"}
          </button>
          <button
            data-testid="keypad"
            className="group grid justify-items-center gap-1 text-[11px] font-medium"
            aria-pressed={pad}
            onClick={() => toggle(!pad)}
          >
            <span className="grid size-10 place-items-center rounded-full bg-white/15 ring-1 ring-white/15 ring-inset transition-colors group-hover:bg-white/30 group-aria-pressed:bg-white group-aria-pressed:text-night">
              <Grid3X3 />
            </span>
            Keypad
          </button>
          <button
            className="group grid justify-items-center gap-1 text-[11px] font-medium"
            data-testid="hangup"
            onClick={() => call.act("hangup")}
          >
            <span className="grid size-10 place-items-center rounded-full bg-rose-500 transition-colors group-hover:bg-rose-600">
              <PhoneOff />
            </span>
            Hang up
          </button>
        </div>
      </div>
      <Notice className="m-2">{call.error}</Notice>
      {!connected && (
        <span role="status" className="px-5 py-2 text-xs">
          Reconnecting live updates…
        </span>
      )}
      {pending && (
        <div className="mx-3 mt-3 rounded-xl bg-indigo-400/15 p-3 text-xs leading-5 text-indigo-100" role="status">
          <div className="flex items-start gap-1.5 font-medium text-white">
            <LockKeyhole className="mt-0.5 size-3.5" />
            <strong className="mr-auto max-h-14 overflow-auto font-medium">{pending.name}</strong>
            <Timer until={pending.expires} />
          </div>
          <p className="mt-1">{pending.rejected ? "That didn’t match. Nothing changed. " : ""}Key in the code you heard, then press #.</p>
        </div>
      )}
      <div
        data-testid="live"
        ref={log}
        className={cn(
          "my-3 min-h-16 space-y-3 [mask-image:linear-gradient(to_bottom,transparent,black_10px)] overflow-y-auto overscroll-contain px-5 pt-2 pb-1 text-[13px] leading-5 [scrollbar-width:thin] [scrollbar-color:#636681_transparent]",
          pad ? "h-[clamp(92px,16dvh,152px)]" : "h-[clamp(145px,26dvh,260px)]",
        )}
      >
        {lines.map((l) => (
          <div key={l.id} className={cn("flex flex-col items-start gap-1", l.kind === "caller" && "items-end")}>
            <b className="text-[11px] font-medium text-indigo-200">{l.kind === "caller" ? "You" : "PageOut"}</b>
            <p className={cn("whitespace-pre-line", l.kind === "caller" && "rounded-xl rounded-tr-sm bg-indigo-400/20 px-3 py-1.5")}>
              {l.text}
            </p>
          </div>
        ))}
      </div>
      {pad ? (
        <Keypad call={call} />
      ) : (
        <div className="grid gap-3 px-4 pb-4">
          <div className="max-h-28 overflow-y-auto">
            <p className="mb-2 text-xs text-indigo-200">Try asking</p>
            <div className="flex flex-wrap gap-1.5">
              {suggestions.map((q, i) =>
                local ? (
                  <button
                    disabled={mute}
                    data-prompt={i}
                    className="rounded-full border border-white/15 bg-white/5 px-3 py-1.5 text-xs wrap-anywhere hover:bg-white/15 disabled:opacity-50"
                    onClick={() => speak(q)}
                    key={i}
                  >
                    {q}
                  </button>
                ) : (
                  <span key={i} className="text-xs wrap-anywhere text-indigo-50">
                    “{q}”
                  </span>
                ),
              )}
            </div>
          </div>
          {local && (
            <form
              className="flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-1.5 py-1.5 focus-within:ring-2 focus-within:ring-indigo-300"
              onSubmit={(e) => {
                e.preventDefault();
                speak(String(new FormData(e.currentTarget).get("line")));
                e.currentTarget.reset();
              }}
            >
              <input
                name="line"
                aria-label="Your question"
                placeholder={mute ? "Muted" : "Ask PageOut…"}
                disabled={mute}
                required
                className="min-w-0 grow bg-transparent px-2 text-base outline-none placeholder:text-indigo-100/70 sm:text-sm"
              />
              <Button size="icon-sm" className="bg-white text-night hover:bg-indigo-100" aria-label="Send" disabled={mute}>
                <ArrowUp />
              </Button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
