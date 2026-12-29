export const GOOD_RELEASE = "v2.14.1";
export const BAD_RELEASE = "v2.14.2";
export const RELEASES = [GOOD_RELEASE, BAD_RELEASE] as const;
export type Release = (typeof RELEASES)[number];

export const RECONCILER_APP_NAME = `checkout-reconciler@${BAD_RELEASE}`;
export const RECONCILER_SQL = "SELECT count(DISTINCT (customer_id, sku)) AS pairs FROM shop.orders";

export function isRelease(value: unknown): value is Release {
  return typeof value === "string" && (RELEASES as readonly string[]).includes(value);
}

export function releaseName(text: string): string {
  return text.replaceAll("v2.14.1-good", GOOD_RELEASE).replaceAll("v2.14.2-bad", BAD_RELEASE)
    .replaceAll("point 14 point 2 bad", "point 14 point 2").replaceAll("point 14 point 1 good", "point 14 point 1");
}
