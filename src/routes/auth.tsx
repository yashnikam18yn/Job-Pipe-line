import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

export const Route = createFileRoute("/auth")({
  head: () => ({
    meta: [
      { title: "Sign in — Role Radar Outreach" },
      { name: "description", content: "Sign in to your personal job outreach dashboard." },
    ],
  }),
  component: AuthPage,
});

type Mode = "in" | "up" | "forgot" | "reset";

function AuthPage() {
  const nav = useNavigate();
  const [mode, setMode] = useState<Mode>("in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  // Local single-user mode (VITE_LOCAL_AUTO_LOGIN, localhost only): sign in automatically, no form.
  const autoLogin = typeof window !== "undefined"
    && import.meta.env["VITE_LOCAL_AUTO_LOGIN"] === "true"
    && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname)
    && !!import.meta.env["VITE_LOCAL_LOGIN_EMAIL"] && !!import.meta.env["VITE_LOCAL_LOGIN_PASSWORD"];
  const [autoError, setAutoError] = useState("");
  useEffect(() => {
    if (!autoLogin) return;
    supabase.auth.signInWithPassword({ email: String(import.meta.env["VITE_LOCAL_LOGIN_EMAIL"]), password: String(import.meta.env["VITE_LOCAL_LOGIN_PASSWORD"]) })
      .then(({ error }) => { if (error) setAutoError(error.message); else nav({ to: "/" }); });
  }, [autoLogin, nav]);

  useEffect(() => {
    // A password-reset link lands here with a recovery session; show the "new password" form instead of redirecting.
    const recovering = typeof window !== "undefined" && /type=recovery/.test(window.location.hash + window.location.search);
    if (recovering) setMode("reset");
    supabase.auth.getSession().then(({ data }) => { if (data.session && !recovering) nav({ to: "/" }); });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      if (event === "PASSWORD_RECOVERY") { setMode("reset"); return; }
      if (s && event === "SIGNED_IN" && !recovering) nav({ to: "/" });
    });
    return () => sub.subscription.unsubscribe();
  }, [nav]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      if (mode === "in") {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      } else if (mode === "up") {
        const { error } = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: `${window.location.origin}/auth` } });
        if (error) throw error;
        toast.success("Check your inbox to confirm your email.");
      } else if (mode === "forgot") {
        const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${window.location.origin}/auth` });
        if (error) throw error;
        toast.success("If that account exists, a reset link is on its way.");
        setMode("in");
      } else {
        const { error } = await supabase.auth.updateUser({ password });
        if (error) throw error;
        toast.success("Password updated");
        nav({ to: "/" });
      }
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const heading = { in: "Welcome back", up: "Create account", forgot: "Reset your password", reset: "Choose a new password" }[mode];
  const cta = { in: "Sign in", up: "Sign up", forgot: "Send reset link", reset: "Save new password" }[mode];

  if (autoLogin && !autoError) {
    return (
      <main className="flex min-h-screen items-center justify-center px-4">
        <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Opening your dashboard…</p>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="card-elevated w-full max-w-sm p-8">
        {autoError && <p role="alert" className="mb-4 text-sm text-destructive">Automatic local sign-in failed: {autoError}</p>}
        <p className="label-mono">Role Radar Outreach</p>
        <h1 className="mt-2 text-2xl font-semibold">{heading}</h1>
        <form onSubmit={submit} className="mt-6 space-y-4">
          {mode !== "reset" && (
            <div className="space-y-1.5">
              <Label htmlFor="email">Email</Label>
              <Input id="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
          )}
          {mode !== "forgot" && (
            <div className="space-y-1.5">
              <Label htmlFor="pw">{mode === "reset" ? "New password" : "Password"}</Label>
              <Input id="pw" type="password" autoComplete={mode === "in" ? "current-password" : "new-password"} required minLength={6} value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
          )}
          <Button type="submit" className="w-full" disabled={busy}>
            {busy && <Loader2 className="animate-spin" />} {cta}
          </Button>
        </form>
        <div className="mt-4 flex flex-col gap-2 text-sm">
          {mode === "in" && <button className="text-muted-foreground hover:text-foreground" onClick={() => setMode("forgot")}>Forgot password?</button>}
          {mode !== "reset" && (
            <button className="text-muted-foreground hover:text-foreground" onClick={() => setMode(mode === "in" ? "up" : "in")}>
              {mode === "in" ? "No account? Sign up" : "Have an account? Sign in"}
            </button>
          )}
        </div>
      </div>
    </main>
  );
}
