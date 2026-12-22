import type { CallControls } from "../useCall.ts";

export function CallError({ controls }: { controls: Pick<CallControls, "error"> }) {
  if (!controls.error) return null;
  return (
    <p className="callnote" role="alert" data-testid="call-error">
      {controls.error}
    </p>
  );
}

export function SimulatedCall({ controls }: { controls: Pick<CallControls, "simulated"> }) {
  return controls.simulated ? <small data-testid="simulated-call">Simulated call, no audio</small> : null;
}
