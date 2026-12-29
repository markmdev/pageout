export const redactSid = (sid: string) => (sid.length <= 7 ? sid : sid.slice(0, 2) + "…" + sid.slice(-4));
