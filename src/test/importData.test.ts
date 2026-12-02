import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script without types
import { coerceRow, parseArray, parseCsv } from "../../scripts/import-data.mjs";

describe("data import", () => {
  it("parses quoted CSV with commas, quotes and newlines", () => {
    const rows = parseCsv('id,user_id,body\n1,old,"Hi, ""you""\nthere"\n');
    expect(rows).toEqual([{ id: "1", user_id: "old", body: 'Hi, "you"\nthere' }]);
  });
  it("reads Postgres and JSON arrays", () => {
    expect(parseArray('{HR,"Talent Acquisition"}')).toEqual(["HR", "Talent Acquisition"]);
    expect(parseArray('["a","b"]')).toEqual(["a", "b"]);
    expect(parseArray("")).toEqual([]);
  });
  it("remaps user_id, skips other users and converts empties to null", () => {
    expect(coerceRow({ user_id: "old", auto_enabled: "true", error: "" }, { oldUserId: "old", newUserId: "new" })).toEqual({ user_id: "new", auto_enabled: true, error: null });
    expect(coerceRow({ user_id: "someone-else" }, { oldUserId: "old", newUserId: "new" })).toBeNull();
  });
  it("reads walk-in public_emails arrays and null recipients from the real export layout", () => {
    expect(coerceRow({ id: "1", user_id: "x", public_emails: '{a@x.com,b@x.com}' }, { newUserId: "n" })).toEqual({ id: "1", user_id: "n", public_emails: ["a@x.com", "b@x.com"] });
    expect(coerceRow({ id: "2", user_id: "x", recipient: "", status: "failed" }, { newUserId: "n" })).toMatchObject({ recipient: null, status: "failed" });
  });
});
