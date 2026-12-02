import { describe, it, expect } from "vitest";
import { buildEmail, inferPattern, linkedinNote } from "./emailGuess";
describe("emailGuess", () => {
  it("defaults to first.last", () => expect(buildEmail(inferPattern([], "cgi.com"), "Priya", "Sharma", "cgi.com")).toBe("priya.sharma@cgi.com"));
  it("learns f.last from examples, ignoring role inboxes", () => expect(inferPattern(["hr@x.com", "a.kumar@x.com", "r.shah@x.com", "john.doe@x.com"], "x.com")).toBe("f.last"));
  it("ignores other domains", () => expect(inferPattern(["a.b@y.com", "a.kumar@y.com"], "x.com")).toBe("first.last"));
  it("note fits LinkedIn 300-char limit", () => expect(linkedinNote("A", "B".repeat(400), null).length).toBeLessThanOrEqual(300));
});

import { chooseFormat, classifyLocal, learnFormats, splitName } from "./emailGuess";
describe("learning email formats from send history", () => {
  it("recognises which format an address uses", () => {
    expect(classifyLocal("psharma@x.com", "Priya", "Sharma")).toBe("flast");
    expect(classifyLocal("priya.sharma@x.com", "Priya", "Sharma")).toBe("first.last");
    expect(classifyLocal("ps123@x.com", "Priya", "Sharma")).toBeNull();
    expect(splitName("Priya R. Sharma")).toEqual({ first: "Priya", last: "Sharma" });
  });
  const sent = (email: string, name: string, bounced = false) => ({ email, name, send_status: "sent", delivery_status: bounced ? "bounced" : "sent" });
  it("counts delivered vs bounced per domain and format, ignoring unsent rows", () => {
    const f = learnFormats([
      sent("a.kumar@x.com", "Amit Kumar", true), sent("ravi.shah@x.com", "Ravi Shah", true),
      sent("nshah@x.com", "Neha Shah"), { email: "z.z@x.com", name: "Zed Zed", send_status: "approved" },
    ]);
    expect(f["x.com"]).toEqual({ "first.last": { ok: 0, bounced: 1 }, "f.last": { ok: 0, bounced: 1 }, flast: { ok: 1, bounced: 0 } });
  });
  it("prefers the format proven by past sends", () => {
    expect(chooseFormat({ flast: { ok: 4, bounced: 0 }, "first.last": { ok: 0, bounced: 3 } }, ["john.doe@x.com"], "x.com")).toMatchObject({ pattern: "flast", source: "history" });
  });
  it("skips a format that mostly bounced, even if public examples suggest it", () => {
    expect(chooseFormat({ "first.last": { ok: 2, bounced: 13 } }, ["john.doe@x.com"], "x.com").pattern).not.toBe("first.last");
    expect(chooseFormat({ "first.last": { ok: 0, bounced: 5 } }, [], "x.com").pattern).toBe("flast");
  });
  it("falls back to examples, then the default, with no history", () => {
    expect(chooseFormat(undefined, ["a.kumar@x.com", "r.shah@x.com"], "x.com")).toMatchObject({ pattern: "f.last", source: "examples" });
    expect(chooseFormat(undefined, [], "x.com")).toMatchObject({ pattern: "first.last", source: "default" });
  });
});
