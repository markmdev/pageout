export function simulatedRunScope(calls: { route: string }[]): string {
  const routes = [...new Set(calls.map((call) => call.route))];
  return `Local Sandbox Bridge · Simulated Voice Transport. Typed Conversation Relay frames over a real WebSocket and signed TwiML webhooks. The calls' ${routes.join(" and ")} route${routes.length === 1 ? "" : "s"} and CA… SIDs are simulated: no phone network, no Twilio account, no speech audio.`;
}
