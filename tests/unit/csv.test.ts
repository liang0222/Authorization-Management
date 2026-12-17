import { describe, expect, it } from "vitest";
import { csvCell } from "@/lib/http/csv";

describe("CSV cells", () => {
  it.each(["=1+1", "+SUM(A1:A2)", "-1+2", "@SUM(A1)", "\t=1+1", "  =1+1"])(
    "neutralizes spreadsheet formula prefix %j",
    (value) => expect(csvCell(value)).toBe("'" + value),
  );

  it("preserves numbers as numbers while applying standard CSV quoting", () => {
    expect(csvCell(-42)).toBe("-42");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell(null)).toBe("");
  });
});
