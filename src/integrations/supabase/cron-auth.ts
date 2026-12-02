/** Constant-time string comparison that works in Workers and Node (no node:crypto needed). */
export async function secretsEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

/**
 * Scheduler calls must send `Authorization: Bearer <CRON_SECRET>`.
 * CRON_SECRET_PREVIOUS (optional) lets you rotate the secret without downtime.
 * Returns a Response to send back on failure, or null when the caller is allowed.
 */
export async function authenticateCronRequest(request: Request, env: Record<string, string | undefined> = process.env): Promise<Response | null> {
  const current = env["CRON_SECRET"];
  const previous = env["CRON_SECRET_PREVIOUS"];
  if (!current) return new Response("Server configuration error: CRON_SECRET is not set", { status: 500 });

  const token = /^Bearer ([^\s,]+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return new Response("Unauthorized", { status: 401 });

  const okCurrent = await secretsEqual(token, current);
  const okPrevious = previous ? await secretsEqual(token, previous) : false;
  if (!okCurrent && !okPrevious) return new Response("Unauthorized", { status: 401 });
  return null;
}
