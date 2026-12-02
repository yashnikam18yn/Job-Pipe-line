import { describe, expect, it } from "vitest";
import { lastNameFromSlug, parseJobPoster } from "@/lib/linkedinPoster";

const card = (shown: string, slug: string) => `<section><div class="message-the-recruiter"><p>Meet the hiring team</p>
<div class="base-card base-main-card"><a class="base-card__full-link" href="https://in.linkedin.com/in/${slug}" data-x>
<span class="sr-only">${shown}</span></a><img alt="Click here to view ${shown}’s profile">
<div class="base-main-card__info"><h3 class="base-main-card__title line-clamp-1">
  ${shown}
  <!----></h3></div><div><a aria-label="Message ${shown}" class="message-the-recruiter__cta" href="https://www.linkedin.com/login"></a></div></div></div></section>`;

describe("recruiter from a public LinkedIn job page", () => {
  it("rebuilds the full last name from the profile link", () => {
    expect(parseJobPoster(card("Asha K.", "ashakulkarni"))).toEqual({ first_name: "Asha", last_name: "Kulkarni", linkedin_url: "https://www.linkedin.com/in/ashakulkarni" });
    expect(parseJobPoster(card("Ravi M.", "ravi-mehta-9b1a2c3"))).toMatchObject({ first_name: "Ravi", last_name: "Mehta" });
  });
  it("uses a full last name when the page shows one", () => {
    expect(parseJobPoster(card("Neha Verma", "nv-hr-123"))).toMatchObject({ first_name: "Neha", last_name: "Verma" });
  });
  it("gives up rather than guessing when the link doesn't reveal the last name", () => {
    expect(parseJobPoster(card("Asha K.", "talent-team-india"))).toBeNull();
    expect(lastNameFromSlug("Asha", "K", "ashk")).toBeNull();
  });
  it("returns null when the page has no hiring team", () => {
    expect(parseJobPoster("<html><body>No recruiter here</body></html>")).toBeNull();
  });
});
