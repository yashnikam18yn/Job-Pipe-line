import { describe, expect, it } from "vitest";
import { filterBoardJobs, locationMatches, parseBoard, parseBoardJobs, titleMatchesKeyword, workdayPostedAt } from "@/lib/careerBoards";

const now = new Date("2026-12-02T12:00:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();

describe("career site links", () => {
  it.each([
    ["https://boards.greenhouse.io/stripe", "greenhouse", "stripe"],
    ["https://job-boards.greenhouse.io/embed/job_board?for=acme", "greenhouse", "acme"],
    ["jobs.lever.co/Razorpay/abc-123", "lever", "razorpay"],
    ["https://jobs.ashbyhq.com/Zepto", "ashby", "Zepto"],
    ["lever:paytm", "lever", "paytm"],
  ])("reads %s", (url, provider, token) => {
    expect(parseBoard(url)).toMatchObject({ provider, token });
  });
  it("reads Workday tenant, data center and site", () => {
    expect(parseBoard("https://mastercard.wd1.myworkdayjobs.com/en-US/CorporateCareers")).toMatchObject({ provider: "workday", token: "mastercard", host: "mastercard.wd1.myworkdayjobs.com", site: "CorporateCareers" });
  });
  it("rejects unsupported links", () => {
    expect(parseBoard("https://careers.example.com/jobs")).toBeNull();
    expect(parseBoard("")).toBeNull();
  });
});

describe("provider responses", () => {
  it("normalises Greenhouse, Lever, Ashby and Workday", () => {
    expect(parseBoardJobs(parseBoard("greenhouse:acme")!, { jobs: [{ absolute_url: "https://x/1", title: "Backend Engineer", location: { name: "Pune" }, first_published: hoursAgo(2) }] }, "Acme Inc")[0])
      .toMatchObject({ url: "https://x/1", company: "Acme Inc", location: "Pune" });
    expect(parseBoardJobs(parseBoard("lever:acme")!, [{ hostedUrl: "https://x/2", text: "SDE 2", categories: { location: "Bengaluru" }, createdAt: now.getTime() }])[0])
      .toMatchObject({ title: "SDE 2", company: "Acme", postedAt: now.toISOString() });
    expect(parseBoardJobs(parseBoard("ashby:acme")!, { jobs: [{ jobUrl: "https://x/3", title: "Java Dev", location: "Remote - IN", publishedAt: hoursAgo(1) }, { isListed: false, title: "hidden" }] })).toHaveLength(1);
    const wd = parseBoard("https://acme.wd5.myworkdayjobs.com/External")!;
    expect(parseBoardJobs(wd, { jobPostings: [{ title: "Software Engineer II", externalPath: "/job/Pune/SE-II_R123", locationsText: "Pune, India", postedOn: "Posted Today" }] })[0])
      .toMatchObject({ url: "https://acme.wd5.myworkdayjobs.com/External/job/Pune/SE-II_R123" });
  });
  it("reads Workday posting ages", () => {
    expect(workdayPostedAt("Posted Today", now)).toBe(now.toISOString());
    expect(workdayPostedAt("Posted 3 Days Ago", now)).toBe(hoursAgo(72));
    expect(workdayPostedAt("Posted 30+ Days Ago", now)).toBe(hoursAgo(720));
  });
});

describe("matching", () => {
  it("matches titles on the specific words of a keyword", () => {
    expect(titleMatchesKeyword("Backend Engineer (Java)", "Java Backend Developer")).toBe(true);
    expect(titleMatchesKeyword("Software Engineer II", "Software Engineer")).toBe(true);
    expect(titleMatchesKeyword("SDE 2 - Payments", "SDE2")).toBe(true);
    expect(titleMatchesKeyword("Data Analyst", "Java Backend Developer")).toBe(false);
    expect(titleMatchesKeyword("Frontend Engineer", "React Developer")).toBe(false);
  });
  it("treats Indian cities as India", () => {
    expect(locationMatches("Bengaluru, Karnataka", "India")).toBe(true);
    expect(locationMatches("San Francisco, CA", "India")).toBe(false);
    expect(locationMatches("Anywhere", "")).toBe(true);
  });
  it("keeps only fresh, relevant, local jobs and drops undated ones", () => {
    const base = { company: "Acme", location: "Pune" };
    const jobs = [
      { ...base, url: "a", title: "Java Developer", postedAt: hoursAgo(3) },
      { ...base, url: "b", title: "Java Developer", postedAt: hoursAgo(30) },
      { ...base, url: "c", title: "Java Developer", postedAt: null },
      { ...base, url: "d", title: "Sales Manager", postedAt: hoursAgo(1) },
      { ...base, url: "e", title: "Java Developer", location: "London", postedAt: hoursAgo(1) },
      { ...base, url: "a", title: "Java Developer", postedAt: hoursAgo(3) },
    ];
    expect(filterBoardJobs(jobs, ["Java Developer"], "India", now).map((j) => j.url)).toEqual(["a"]);
  });
});
