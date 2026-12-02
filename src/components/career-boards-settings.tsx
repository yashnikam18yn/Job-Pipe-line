import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { detectCareerBoardsFn } from "@/lib/outreach.functions";
import { parseBoard } from "@/lib/careerBoards";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Building2, Loader2, Plus, Search } from "lucide-react";
import { toast } from "sonner";

type Found = { company: string; board: string; provider: string; openJobs: number };

/** Company career sites searched on every "Find jobs" / scheduled run, with auto-detection. */
export function CareerBoardsSettings({ value, onSave }: { value: string[]; onSave: (boards: string[]) => Promise<void> }) {
  const detect = useServerFn(detectCareerBoardsFn);
  const [text, setText] = useState(value.join("\n"));
  const [busy, setBusy] = useState<"save" | "detect" | null>(null);
  const [found, setFound] = useState<{ checked: number; list: Found[] } | null>(null);
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const invalid = lines.filter((l) => !parseBoard(l));
  const known = new Set(lines.map((l) => parseBoard(l)?.url).filter(Boolean));

  async function save(next: string[]) {
    setBusy("save");
    try { await onSave([...new Set(next)]); toast.success(`Saved ${next.length} career site${next.length === 1 ? "" : "s"}`); }
    catch (e) { toast.error((e as Error).message); }
    finally { setBusy(null); }
  }

  return (
    <div className="card-elevated space-y-3 p-5">
      <div className="flex items-center gap-2">
        <Building2 className="size-4 text-muted-foreground" />
        <p className="label-mono">Company career sites (free, no key)</p>
      </div>
      <p className="text-sm text-muted-foreground">
        Fresh jobs (last 24 h) straight from companies' own career pages, matched to your keywords and location. Paste one link per line —
        Greenhouse (<span className="font-mono text-xs">boards.greenhouse.io/acme</span>), Lever (<span className="font-mono text-xs">jobs.lever.co/acme</span>),
        Ashby (<span className="font-mono text-xs">jobs.ashbyhq.com/acme</span>) or Workday (<span className="font-mono text-xs">acme.wd5.myworkdayjobs.com/External</span>).
      </p>
      <div className="space-y-1.5">
        <Label htmlFor="boards">Career sites ({lines.length})</Label>
        <Textarea id="boards" rows={5} className="font-mono text-xs" value={text} onChange={(e) => setText(e.target.value)} placeholder="https://boards.greenhouse.io/acme" />
        {invalid.length > 0 && <p className="text-xs text-destructive">Not recognised: {invalid.slice(0, 3).join(", ")}{invalid.length > 3 ? "…" : ""}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!!busy || invalid.length > 0} onClick={() => save(lines)}>
          {busy === "save" && <Loader2 className="animate-spin" />} Save career sites
        </Button>
        <Button size="sm" variant="outline" disabled={!!busy} onClick={async () => {
          setBusy("detect");
          try { const r = await detect(); setFound({ checked: r.checked, list: r.found }); if (!r.found.length) toast.info(`Checked ${r.checked} companies — no public Greenhouse/Lever/Ashby boards found. Paste Workday links manually.`); }
          catch (e) { toast.error((e as Error).message); }
          finally { setBusy(null); }
        }}>
          {busy === "detect" ? <Loader2 className="animate-spin" /> : <Search />} Find career sites for my companies
        </Button>
      </div>
      {found && found.list.length > 0 && (
        <div className="rounded-md border p-3">
          <p className="text-xs text-muted-foreground">Checked {found.checked} companies from your jobs and HR lists. Check the company name matches before adding.</p>
          <ul className="mt-2 space-y-1 text-sm">
            {found.list.map((f) => (
              <li key={f.board} className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{f.company}</span>
                <span className="font-mono text-xs text-muted-foreground">{f.provider} · {f.openJobs} open jobs</span>
                <a className="font-mono text-xs text-primary underline" href={f.board} target="_blank" rel="noreferrer">{f.board.replace(/^https:\/\//, "")}</a>
                {known.has(f.board)
                  ? <span className="text-xs text-success">added</span>
                  : <Button size="sm" variant="ghost" className="h-7" onClick={() => setText((t) => `${t.trim()}${t.trim() ? "\n" : ""}${f.board}`)}><Plus /> Add</Button>}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">Click Add, then Save career sites.</p>
        </div>
      )}
    </div>
  );
}
