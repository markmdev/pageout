export const GOOD_RELEASE = "v2.14.1-good";
export const BAD_RELEASE = "v2.14.2-bad";
export const RELEASES = [GOOD_RELEASE, BAD_RELEASE] as const;
export type Release = (typeof RELEASES)[number];

export const RECONCILER_APP_NAME = `checkout-reconciler@${BAD_RELEASE}`;
export const RECONCILER_SQL = "SELECT count(DISTINCT (customer_id, sku)) AS pairs FROM shop.orders";

export function isRelease(value: unknown): value is Release {
  return typeof value === "string" && (RELEASES as readonly string[]).includes(value);
}
