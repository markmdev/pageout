import { lazy, Suspense } from "react";
import { Home, Privacy } from "./Home";
import { Account } from "./Dial";
import { Brand, Jump, Loading, Notice } from "./Controls";
import { Button } from "./components/ui/button";
import { CallGuard, useWorkspace } from "./shared-hooks/workspace";
const Workspace = lazy(() => import("./Workspace"));
export function App() {
  const { hash, data, error, section, id, inApp, reload, guard } = useWorkspace();
  if (location.pathname === "/privacy") return <Privacy />;
  if (location.pathname === "/") return <Home data={data} error={error} />;
  if (!inApp || !data)
    return (
      <main className="grid min-h-dvh place-content-center justify-items-center gap-5 p-4">
        <Brand />
        {!inApp ? (
          <>
            <h1>Page not found</h1>
            <Jump href="/">Go home</Jump>
          </>
        ) : error ? (
          <>
            <Notice>{error}</Notice>
            <Button onClick={reload}>Try again</Button>
          </>
        ) : (
          <Loading>Opening workspace…</Loading>
        )}
      </main>
    );
  if (data.phone && ["signin", "join", "create"].includes(section!)) return <Account key={hash} type={section!} invite={id} />;
  return (
    <Suspense fallback={<Loading>Opening workspace…</Loading>}>
      <CallGuard value={guard}>
        <Workspace key={data.team?.id ?? "sample"} {...{ data, reload, error, section, id, hash }} />
      </CallGuard>
    </Suspense>
  );
}
