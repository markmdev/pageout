export function optionalEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env[name];
  return value === undefined || value === "" ? null : value;
}

export function requireEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = optionalEnv(name, env);
  if (value === null) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export function intEnv(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = optionalEnv(name, env);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer, got ${raw}`);
  return value;
}
