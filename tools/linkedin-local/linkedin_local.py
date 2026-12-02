"""Role Radar — local LinkedIn job fetcher (Python standard library only).

Runs on YOUR computer (home IP, which LinkedIn blocks far less than cloud servers), finds jobs posted in the
last 24 hours for your saved keywords, drops senior roles / your employer / anything above your experience
cap, and saves new jobs straight into your Role Radar dashboard.

Security: your dashboard password is used once at `login` and never stored. Only the Supabase refresh
token is kept, in ~/.role-radar-linkedin/session.json (readable only by you).

Usage:
  python linkedin_local.py login          # once; asks for your dashboard email + password
  python linkedin_local.py run            # fetch + save new jobs
  python linkedin_local.py run --dry-run  # show what would be saved
"""
import argparse
import getpass
import html as htmllib
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
HOME = Path.home() / ".role-radar-linkedin"
SESSION = HOME / "session.json"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"

SENIOR_TITLE = re.compile(
    r"\b(lead|leads|principal|staff|architect|architects|director|directors|head|heads|vp|vice president|chief|fellow|"
    r"distinguished|manager|managers|sde\s*[-\s]?3\b|sde\s*iii\b|software\s*engineer\s*[-\s]?(3|iii)\b|senior\s+sde|"
    r"sr\.?\s+sde|senior\s+staff|sr\.?\s*staff|tech lead|technical lead|team lead)\b",
    re.I,
)
OWN_COMPANY = re.compile(r"dassault|3ds\.com|\b3dexperience\b|solidworks|\bcatia\b|\bbiovia\b|\bsimulia\b|\bmedidata\b|\benovia\b", re.I)


# ───────────── config ─────────────
def load_config(path=None):
    """config.json next to this script, overridden by ROLE_RADAR_SUPABASE_URL / ROLE_RADAR_SUPABASE_KEY."""
    cfg_path = Path(path) if path else HERE / "config.json"
    cfg = {}
    if cfg_path.exists():
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    cfg["supabase_url"] = (os.environ.get("ROLE_RADAR_SUPABASE_URL") or cfg.get("supabase_url") or "").rstrip("/")
    cfg["supabase_key"] = os.environ.get("ROLE_RADAR_SUPABASE_KEY") or cfg.get("supabase_key") or ""
    if not cfg["supabase_url"] or not cfg["supabase_key"]:
        raise SystemExit("Set supabase_url and supabase_key (the PUBLISHABLE/anon key) in config.json — copy config.example.json.")
    if "service_role" in cfg["supabase_key"] or cfg["supabase_key"].startswith("sb_secret_"):
        raise SystemExit("config.json must contain the publishable (anon) key, never the service-role/secret key.")
    return cfg


# ───────────── pure helpers (unit-tested) ─────────────
def is_within_24h(text):
    t = (text or "").lower()
    if re.search(r"\b(week|weeks|month|months|year|years)\s+ago\b", t):
        return False
    if re.search(r"30\+\s*days", t):
        return False
    m = re.search(r"(\d+)\s*days?\s+ago", t)
    return not (m and int(m.group(1)) >= 2)


def max_years_mentioned(text):
    return max([int(m) for m in re.findall(r"\b(\d{1,2})\s*\+?\s*years?\b", text or "", re.I)] or [0])


def is_above_band(title, text, max_years=5):
    return bool(SENIOR_TITLE.search(title or "")) or max_years_mentioned(text) > (max_years or 5)


def is_excluded(company, excluded=()):
    c = (company or "").lower()
    if OWN_COMPANY.search(c):
        return True
    return any(len(x.strip()) >= 2 and x.strip().lower() in c for x in excluded or ())


def _clean(s):
    return re.sub(r"\s+", " ", htmllib.unescape(re.sub(r"<[^>]+>", "", s or ""))).strip()


def parse_cards(html):
    """LinkedIn guest search cards -> list of dicts; URLs normalised to www and stripped of tracking."""
    out = []
    for card in html.split("<li>")[1:]:
        m = re.search(r'href="(https://[a-z]{2,3}\.linkedin\.com/jobs/view/[^"?]+)', card)
        if not m:
            continue
        title = _clean((re.search(r'base-search-card__title">([\s\S]*?)</h3>', card) or [None, ""])[1])
        company = _clean((re.search(r'base-search-card__subtitle">([\s\S]*?)</h4>', card) or [None, ""])[1])
        location = _clean((re.search(r'job-search-card__location">([\s\S]*?)</span>', card) or [None, ""])[1])
        ago = _clean((re.search(r"<time[^>]*>([\s\S]*?)</time>", card) or [None, ""])[1])
        posted = (re.search(r'<time[^>]*datetime="([^"]+)"', card) or [None, None])[1]
        if not title or not company or not is_within_24h(ago):
            continue
        url = re.sub(r"^https://[a-z]{2,3}\.", "https://www.", m.group(1))
        out.append({"url": url, "title": title, "company": company, "location": location, "ago": ago, "posted": posted,
                    "description": "%s at %s, %s. Posted %s." % (title, company, location, ago)})
    return out


def filter_jobs(jobs, max_years=5, excluded=()):
    seen, keep = set(), []
    for j in jobs:
        if j["url"] in seen:
            continue
        seen.add(j["url"])
        if is_excluded(j["company"], excluded) or is_above_band(j["title"], j["title"] + ". " + j["description"], max_years):
            continue
        keep.append(j)
    return keep


def parse_keywords(value):
    seen, out = set(), []
    for w in re.split(r"[,\n]+", value or ""):
        w = w.strip()
        if w and w.lower() not in seen:
            seen.add(w.lower())
            out.append(w)
    return out


# ───────────── HTTP ─────────────
def http(method, url, headers=None, body=None, timeout=20):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=dict(headers or {}, **({"Content-Type": "application/json"} if data else {})))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "replace")
            return r.status, raw
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def linkedin_search(keyword, location, pages=3):
    jobs = []
    for p in range(pages):
        q = urllib.parse.urlencode({"keywords": keyword, "location": location, "f_TPR": "r86400", "sortBy": "DD", "start": p * 10})
        url = "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?" + q
        status, text = 0, ""
        for attempt in range(3):  # read-only retries with backoff + jitter
            status, text = http("GET", url, {"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"})
            if status not in (408, 429, 500, 502, 503, 504):
                break
            time.sleep(2 ** attempt + random.random())
        if status == 429:
            print("  LinkedIn is rate limiting (429) — stopping for now; partial results kept.")
            return jobs, True
        if status != 200:
            print("  LinkedIn returned %s for '%s' page %d; partial results kept." % (status, keyword, p + 1))
            break
        batch = parse_cards(text)
        if not batch:
            break
        jobs.extend(batch)
        time.sleep(1 + random.random())
    return jobs, False


# ───────────── Supabase auth + REST ─────────────
def save_session(data):
    HOME.mkdir(mode=0o700, parents=True, exist_ok=True)
    SESSION.write_text(json.dumps({"refresh_token": data["refresh_token"], "user_id": data["user"]["id"]}))
    try:
        os.chmod(SESSION, 0o600)
    except OSError:
        pass


def login(cfg):
    email = input("Dashboard email: ").strip()
    password = getpass.getpass("Dashboard password (not stored): ")
    status, text = http("POST", cfg["supabase_url"] + "/auth/v1/token?grant_type=password", {"apikey": cfg["supabase_key"]}, {"email": email, "password": password})
    if status != 200:
        raise SystemExit("Sign-in failed (%s): %s" % (status, text[:200]))
    save_session(json.loads(text))
    print("Signed in. Only a refresh token was saved to %s." % SESSION)


def access_token(cfg):
    if not SESSION.exists():
        raise SystemExit("Run `python linkedin_local.py login` first.")
    sess = json.loads(SESSION.read_text())
    status, text = http("POST", cfg["supabase_url"] + "/auth/v1/token?grant_type=refresh_token", {"apikey": cfg["supabase_key"]}, {"refresh_token": sess["refresh_token"]})
    if status != 200:
        raise SystemExit("Session expired — run `python linkedin_local.py login` again.")
    data = json.loads(text)
    save_session(data)  # refresh tokens rotate
    return data["access_token"], data["user"]["id"]


def rest(cfg, token, method, path, body=None, prefer=None):
    headers = {"apikey": cfg["supabase_key"], "Authorization": "Bearer " + token}
    if prefer:
        headers["Prefer"] = prefer
    return http(method, cfg["supabase_url"] + "/rest/v1/" + path, headers, body)


def run(cfg, dry_run=False):
    token, user_id = access_token(cfg)
    status, text = rest(cfg, token, "GET", "outreach_settings?select=keywords,location,max_experience_years,excluded_companies&user_id=eq." + user_id)
    settings = (json.loads(text) or [{}])[0] if status == 200 else {}
    keywords = parse_keywords(cfg.get("keywords") or settings.get("keywords") or "Java Backend Developer")
    location = cfg.get("location") or settings.get("location") or "India"
    max_years = int(cfg.get("max_experience_years") or settings.get("max_experience_years") or 5)
    excluded = list(cfg.get("excluded_companies") or settings.get("excluded_companies") or [])
    found = []
    for kw in keywords:  # sequential, never parallel
        print("Searching LinkedIn: %s / %s" % (kw, location))
        jobs, limited = linkedin_search(kw, location)
        found.extend(jobs)
        if limited:
            break
    keep = filter_jobs(found, max_years, excluded)
    print("Found %d listings, %d after filters." % (len(found), len(keep)))
    if dry_run:
        for j in keep:
            print(" -", j["title"], "|", j["company"], "|", j["url"])
        return 0
    rows = [{"user_id": user_id, "url": j["url"], "title": j["title"], "company": j["company"], "description": j["description"],
             "source": "linkedin", "posted_at": j["posted"]} for j in keep]
    added = 0
    for i in range(0, len(rows), 50):
        status, text = rest(cfg, token, "POST", "jobs?on_conflict=user_id,url", rows[i:i + 50], "resolution=ignore-duplicates,return=representation")
        if status not in (200, 201):
            raise SystemExit("Saving jobs failed (%s): %s" % (status, text[:300]))
        added += len(json.loads(text or "[]"))
    print("Saved %d new jobs (duplicates skipped). Open the dashboard → Jobs → Find contacts." % added)
    return added


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["login", "run"])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--config")
    a = ap.parse_args(argv)
    cfg = load_config(a.config)
    if a.command == "login":
        login(cfg)
    else:
        run(cfg, a.dry_run)


if __name__ == "__main__":
    sys.exit(main())
