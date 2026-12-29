import { useEffect, useState } from "react";
import { api, problem, type Workspace } from "../api.ts";
import { orderedReads } from "../reads.ts";
export function useWorkspace() {
  const [hash, setHash] = useState(location.hash.slice(1));
  const [data, setData] = useState<Workspace>(),
    [error, setError] = useState(""),
    [revision, refresh] = useState(0);
  const [section, id] = hash.split("/");
  const inApp = location.pathname === "/app",
    sample = new URLSearchParams(location.search).has("sample");
  const reload = () => refresh((n) => n + 1);
  useEffect(() => {
    const go = () => {
      setHash(location.hash.slice(1));
      window.scrollTo(0, 0);
    };
    if (inApp) window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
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
  return { hash, data, error, section, id, inApp, reload };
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
