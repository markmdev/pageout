import { createContext, useEffect, useRef, useState, type RefObject } from "react";
import { api, problem, type Workspace } from "../api.ts";
import { orderedReads } from "../reads.ts";
type LeaveGuard = (proceed: () => void) => void;
export const CallGuard = createContext<RefObject<LeaveGuard | null> | null>(null);

export function useWorkspace() {
  const guard = useRef<LeaveGuard | null>(null);
  const [hash, setHash] = useState(location.hash.slice(1));
  const [data, setData] = useState<Workspace>(),
    [error, setError] = useState(""),
    [revision, refresh] = useState(0);
  const [section, id] = hash.split("/");
  const inApp = location.pathname === "/app",
    sample = new URLSearchParams(location.search).has("sample");
  const reload = () => refresh((n) => n + 1);
  useEffect(() => {
    if (!inApp) return;
    const go = (event: HashChangeEvent) => {
      if (guard.current) {
        history.replaceState(history.state, "", event.oldURL);
        guard.current(() => location.assign(event.newURL));
        return;
      }
      setHash(location.hash.slice(1));
      window.scrollTo(0, 0);
    };
    const follow = (event: MouseEvent) => {
      if (
        !guard.current ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
      if (!link || link.target || link.download || link.href === location.href) return;
      const href = link.href;
      event.preventDefault();
      guard.current(() => location.assign(href));
    };
    window.addEventListener("hashchange", go);
    window.addEventListener("click", follow);
    return () => {
      window.removeEventListener("hashchange", go);
      window.removeEventListener("click", follow);
    };
  }, [inApp]);
  useEffect(() => {
    if (location.pathname === "/privacy") return;
    let alive = true;
    const reader = orderedReads(
      () => api<Workspace>("workspace" + (sample ? "?sample=1" : "")),
      (response) => {
        if (!alive) return;
        if (response.ok) {
          setData(response.value);
          setError("");
        } else setError(problem(response.failure));
      },
    );
    reader.poll();
    const t = inApp ? setInterval(reader.poll, 6500) : undefined;
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [revision, sample, inApp]);
  return { hash, data, error, section, id, inApp, reload, guard };
}
export function useDial(dial: { id: string; incidentId?: string } | null | undefined, reset: () => void, fail: (message: string) => void) {
  useEffect(() => {
    if (!dial) return;
    let active = true;
    const poll = orderedReads(
      () => api<{ state: string }>("workspace/call?id=" + dial.id),
      (response) => {
        if (!active) return;
        if (!response.ok) {
          fail(problem(response.failure));
          return;
        }
        const { state } = response.value;
        if (state === "verified") {
          history.replaceState(null, "", "/app#on-call");
          location.reload();
        } else if (dial.incidentId && ["answered", "ended"].includes(state)) location.assign("/app?sample=1#incident/" + dial.incidentId);
        else if (!["ringing", "waiting"].includes(state)) {
          reset();
          fail(problem(state));
        }
      },
    );
    const timer = setInterval(poll.poll, 1200);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [dial]);
}
