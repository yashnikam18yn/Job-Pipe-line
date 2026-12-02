// Minimal chainable Supabase stand-in for server-logic tests.
export type Op = { method: string; args: unknown[] };
export type Call = { table: string; ops: Op[] };
type Result = { data?: unknown; error?: unknown; count?: number | null };

export function fakeSupabase(resolve: (call: Call) => Result) {
  const calls: Call[] = [];
  const builder = (call: Call): any => {
    const b: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === "then") {
          const r = resolve(call);
          return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve({ data: r.data ?? null, error: r.error ?? null, count: r.count ?? null }).then(ok, bad);
        }
        return (...args: unknown[]) => { call.ops.push({ method: prop, args }); return b; };
      },
    });
    return b;
  };
  const client: any = {
    from(table: string) { const call = { table, ops: [] as Op[] }; calls.push(call); return builder(call); },
    storage: { from: () => ({ download: async () => ({ data: null }) }) },
  };
  return { client, calls };
}

export const has = (c: Call, method: string, ...args: unknown[]) =>
  c.ops.some((o) => o.method === method && args.every((a, i) => JSON.stringify(o.args[i]) === JSON.stringify(a)));
