import { describe, expect, it } from "vitest";
import { wikitextToText } from "../../src/sources/wikitext.js";

/** The shape of the real "Officially assigned code elements" table of ISO 3166-1 alpha-2. */
const ISO_TABLE = [
  "===Officially assigned code elements===",
  "<!--This section is linked from [[ISO 3166-1]]-->",
  "The following is a complete list of the 249 current officially assigned codes:<ref name=\"iso3166-info\"/>",
  "",
  "* '''Code''': ISO 3166-1 alpha-2 code, pointing to its [[ISO 3166-2]] article",
  "* '''Notes''': Any unofficial notes",
  "",
  "{{sort under}}",
  "{{sticky header}}",
  '{|class="wikitable sortable sort-under sticky-header col3tabularnums"',
  "|-",
  "! Code",
  "! Country name (using [[title case]])",
  "! Year",
  "! ccTLD",
  '! class="unsortable" | Notes',
  "|-",
  '<!-- NOTE: id="AD" works fine in general -->',
  '| id="AD" | [[ISO 3166-2:AD|{{mono|AD}}]] || [[Andorra]] || 1974 ||  [[.ad]] ||',
  "|-",
  '| id="VN" | [[ISO 3166-2:VN|{{mono|VN}}]] || [[Vietnam]]<ref>{{cite web|url=http://x.example|title=T}}</ref> || 1974 || [[.vn]] || ISO name follows UN<br>Code used for [[South Vietnam]]',
  "|-",
  '| id="ZA" | [[ISO 3166-2:ZA|{{mono|ZA}}]] || [[South Africa]] || 1974 || [[.za]] || From Dutch: \'\'{{lang|nl|Zuid-Afrika}}\'\'',
  "|}",
  "",
  "===User-assigned code elements===",
  "Codes {{mono|AA}}, {{mono|QM}} to {{mono|QZ}} are free for users.",
].join("\n");

describe("wikitextToText", () => {
  const text = wikitextToText(ISO_TABLE);
  const lines = text.split("\n");

  it("keeps one table row per line, with the header marked", () => {
    expect(lines).toContain("[header] Code | Country name (using title case) | Year | ccTLD | Notes");
    expect(lines).toContain("AD | Andorra | 1974 | .ad");
    expect(lines).toContain("VN | Vietnam | 1974 | .vn | ISO name follows UN Code used for South Vietnam");
    expect(lines).toContain("ZA | South Africa | 1974 | .za | From Dutch: Zuid-Afrika");
  });

  it("keeps headings and lists readable and drops comments, references and maintenance templates", () => {
    expect(lines).toContain("=== Officially assigned code elements ===");
    expect(lines).toContain("- Code: ISO 3166-1 alpha-2 code, pointing to its ISO 3166-2 article");
    expect(text).not.toMatch(/<!--|<ref|sort under|sticky header|cite web|\{\{|\[\[/);
    expect(lines).toContain("The following is a complete list of the 249 current officially assigned codes:");
  });

  it("shows the visible argument of inline templates in prose", () => {
    expect(lines).toContain("Codes AA, QM to QZ are free for users.");
  });

  it("is deterministic and ends with one newline", () => {
    expect(wikitextToText(ISO_TABLE)).toBe(text);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
  });

  it("splits header cells on !! and plain cells on ||, strips cell attributes, joins continuation lines", () => {
    const out = wikitextToText(["{|", '! scope="col" | A !! B', "|-", '| style="x" | one || two', "continued", "| three", "|}"].join("\n"));
    expect(out.split("\n")).toEqual(["[header] A | B", "one | two continued | three", ""]);
  });

  it("drops trailing empty cells but keeps empty cells in the middle", () => {
    expect(wikitextToText("{|\n|-\n| a || || c ||\n|}")).toBe("a |  | c\n");
  });

  it("resolves nested templates, a pipe template and entities", () => {
    const out = wikitextToText("{|\n|-\n| {{nowrap|{{mono|X{{!}}Y}}}} || A&nbsp;B &ndash; C &#65;\n|}");
    expect(out).toBe("X|Y | A B \u2013 C A\n");
  });

  it("shows the word of a yes/no style template and nothing for an unknown argument-less one", () => {
    expect(wikitextToText("{|\n|-\n| {{yes}} || {{no}} || {{reflist}} || {{Unknown thing}}\n|}")).toBe("yes | no\n");
  });

  it("handles links with labels, targets, files and external links", () => {
    const out = wikitextToText("[[Foo|bar]] [[Baz]] [[File:x.png|thumb|caption]] [https://e.example label] [[Category:Y]]");
    expect(out).toBe("bar Baz label\n");
  });
});
