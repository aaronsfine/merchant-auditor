// Run with: node --test
// All data here is synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const engine = require(process.env.AUDIT_ENGINE || "../static/audit-engine.js");
const { auditCsv, buildReportCsv } = engine;

const csv = (header, ...rows) => [header, ...rows].join("\r\n") + "\r\n";
const H = "Date,Amount,Interchange Code";

function assertRowsAddUp(result) {
  const { read, used, skipped, unclassified } = result.rows;
  assert.equal(read, used + skipped + unclassified);
}

test("M2: free-text descriptions are never read as interchange codes", () => {
  const r = auditCsv(csv(
    "Created date (UTC),Amount,Description,Fee,Status,Card Brand",
    "2026-01-01,1000.00,Standard plan subscription,29.30,Paid,Visa",
    "2026-01-02,1000.00,MP3 STND downgrade,29.30,Paid,Visa",
  ));
  assert.equal(r.downgrades.length, 0);
  assert.equal(r.rows.unclassified, 2);
  assert.equal(r.verdict, "cannot-assess");
  assert.equal(r.lossCents, null, "unknown loss must not be shown as zero");
});

test("M2: codes match whole words only", () => {
  const r = auditCsv(csv(H, "2026-01-01,1000,MP3 STND", "2026-01-01,1000,XL2 THING"));
  assert.equal(r.downgrades.length, 1);
  assert.equal(r.downgrades[0].kind, "STANDARD");
  assert.equal(r.rows.unclassified, 1);
});

test("M3: an interchange column wins over a payment status column", () => {
  const r = auditCsv(csv(H + ",Status", "2026-01-01,1000,VISA BUSN STND,Settled"));
  assert.equal(r.lossCents, 950);
  assert.equal(r.verdict, "downgrades");
});

test("M3: a file with only an interchange column works", () => {
  for (const name of ["Interchange", "Interchange Code", "Qual Code", "interchange_code", "Interchange Status"]) {
    assert.equal(auditCsv(csv(`Date,Amount,${name}`, "2026-01-01,1000,EIRF")).lossCents, 500, name);
  }
});

test("M3: unknown codes and status-only files are never reported as clean", () => {
  const status = auditCsv(csv("Transaction ID,Transaction Status,Settlement Amount,Submit Date/Time", "1,Settled Successfully,500.00,01-Jan-2026 10:00:00 PST"));
  assert.equal(status.verdict, "cannot-assess");
  assert.equal(status.salesVolumeCents, 50000);
  const mixed = auditCsv(csv(H, "2026-01-01,10,VISA L3", "2026-01-01,10,SOMETHING NEW"));
  assert.equal(mixed.verdict, "incomplete");
  assert.deepEqual(mixed.rows, { read: 2, used: 1, skipped: 0, unclassified: 1 });
});

test("M3: 'ok' needs every row used", () => {
  assert.equal(auditCsv(csv(H, "2026-01-01,10,VISA L3")).verdict, "ok");
  assert.equal(auditCsv(csv(H, "2026-01-01,10,VISA L3", "2026-01-01,,VISA L3")).verdict, "incomplete");
  assert.equal(auditCsv(csv(H, "2026-01-01,10,EIRF", "2026-01-01,,VISA L3")).verdict, "downgrades-incomplete");
});

test("M4: rows with a blank code still count in volume and are reported", () => {
  const rows = Array.from({ length: 100 }, (_, i) => `2026-01-01,100.00,${i ? "" : "VISA L3"}`);
  const r = auditCsv(csv(H, ...rows));
  assert.equal(r.salesVolumeCents, 1000000);
  assert.deepEqual(r.rows, { read: 100, used: 1, skipped: 0, unclassified: 99 });
});

test("M4: every skipped row has a reason", () => {
  const r = auditCsv(csv(H, "2026-01-01,,EIRF", "2026-01-01,abc,EIRF", "2026-01-01,5", "2026-01-01,5,EIRF,extra", '2026-01-01,5,"EI"RF', "Total,500,", "2026-01-01,5,EIRF"));
  assert.equal(r.rows.skipped, 6);
  assert.equal(Object.values(r.skippedReasons).reduce((a, b) => a + b), 6);
  assert.equal(r.salesVolumeCents, 500);
  assertRowsAddUp(r);
});

test("M4: an unclosed quote stops the audit instead of swallowing rows", () => {
  const rows = Array.from({ length: 9 }, () => "2026-01-02,100,EIRF");
  assert.throws(() => auditCsv(csv(H, '2026-01-01,100,"EIRF 19 inch', ...rows)), { code: "unclosed-quote" });
  assert.throws(() => auditCsv(csv(H, '2026-01-01,100,"EIRF', ...rows, '2026-01-03,1,EIRF"')), { code: "swallowed-rows" });
});

test("a legitimate multi-line quoted value is accepted", () => {
  const r = auditCsv(csv(H + ",Memo", '2026-01-01,100,EIRF,"two\r\nlines, ""quoted"""'));
  assert.equal(r.rows.used, 1);
});

test("M5: loss is annualised from the dates in the file", () => {
  const year = auditCsv(csv(H, "2025-01-01,1000,STND", "2025-12-31,1000,STND"));
  assert.equal(year.period.days, 365);
  assert.equal(year.annualLossCents, 1900);
  const month = auditCsv(csv(H, "2026-01-01,1000,STND", "2026-01-31,1000,STND"));
  assert.equal(month.annualLossCents, Math.round((1900 * 365) / 31));
  assert.equal(month.monthlyExposureCents, Math.round((2000 * (365 / 12)) / 31));
});

test("M5: nothing is projected when the period is unknown or too short", () => {
  const cases = {
    "no date column": csv("Amount,Interchange Code", "1000,STND"),
    "blank date": csv(H, "2026-01-01,1000,STND", ",1000,STND"),
    "ambiguous day and month": csv(H, "01/02/2026,1000,STND", "03/04/2026,1000,STND"),
    "impossible date": csv(H, "2026-02-31,1000,STND", "2026-04-30,1,STND"),
  };
  for (const [name, text] of Object.entries(cases)) {
    const r = auditCsv(text);
    assert.equal(r.period, null, name);
    assert.equal(r.annualLossCents, null, name);
    assert.equal(r.monthlyExposureCents, null, name);
    assert.ok(r.periodNote, name);
  }
  const week = auditCsv(csv(H, "2026-01-01,1000,STND", "2026-01-07,1000,STND"));
  assert.equal(week.period.days, 7);
  assert.equal(week.annualLossCents, null);
});

test("M5: month-first and day-first dates are told apart", () => {
  assert.deepEqual(auditCsv(csv(H, "01/02/2026,1,L3", "01/31/2026,1,L3")).period, { start: "2026-01-02", end: "2026-01-31", days: 30 });
  assert.deepEqual(auditCsv(csv(H, "02/01/2026,1,L3", "31/01/2026,1,L3")).period, { start: "2026-01-02", end: "2026-01-31", days: 30 });
});

test("M8: refunds are separate and neither add to nor cancel loss", () => {
  const r = auditCsv(csv(H, "2026-01-01,1000,STND", "2026-01-02,-1000,STND"));
  assert.equal(r.salesVolumeCents, 100000);
  assert.deepEqual(r.refunds, { count: 1, cents: 100000 });
  assert.equal(r.lossCents, 950);
});

test("M8: payments that did not complete are left out and counted", () => {
  const r = auditCsv(csv(H + ",Status", "2026-01-01,1000,STND,Failed", "2026-01-01,1000,STND,Declined", "2026-01-01,1000,STND,Captured/Pending Settlement", "2026-01-01,1000,STND,Mystery", "2026-01-01,10,STND,Paid"));
  assert.equal(r.salesVolumeCents, 1000);
  assert.equal(r.rows.skipped, 4);
});

test("M9: number formats", () => {
  const amount = (...values) => auditCsv("Date;Amount;Interchange Code\n" + values.map((v) => `2026-01-01;${v};EIRF`).join("\n"));
  assert.equal(amount("1.234,56", "12,50").salesVolumeCents, 124706);
  assert.equal(amount("$1,234.56", "1,234").salesVolumeCents, 246856);
  assert.equal(amount("1.234", "12,50").salesVolumeCents, 124650);
  assert.equal(amount("1,234").salesVolumeCents, 123400);
  assert.equal(amount("0.125").salesVolumeCents, 13);
  assert.equal(amount("USD 50.00").salesVolumeCents, 5000);
  for (const bad of ["1.234", "nan", "inf", "1e5", "12,34,5", "(-5.00)", "--5"]) {
    assert.equal(amount(bad, "7").rows.skipped, 1, bad);
  }
  for (const refund of ["(25.00)", "-25.00", "25.00-", "-$25.00", "$-25.00", "\u221225.00"]) {
    assert.deepEqual(amount(refund, "100").refunds, { count: 1, cents: 2500 }, refund);
  }
});

test("M9: an unreadable fee does not affect the audit", () => {
  assert.equal(auditCsv(csv(H + ",Fee", "2026-01-01,100,EIRF,N/A")).lossCents, 50);
});

test("M9: sums are exact", () => {
  const r = auditCsv(csv(H, ...Array.from({ length: 1000 }, () => "2026-01-01,0.10,STND")));
  assert.equal(r.salesVolumeCents, 10000);
  assert.equal(r.lossCents, 95);
});

test("M10: Level 3 spellings pass, Level 2 spellings warn, negations stay open", () => {
  const kind = (code) => engine.classifyCode(code);
  for (const c of ["VISA LEVEL 3 STANDARD TICKET", "VISA BUSN L3", "LEVEL III", "LEVEL-3", "CEDP"]) assert.equal(kind(c), "PASS", c);
  for (const c of ["LEVEL 2", "MC L2", "Level II"]) assert.equal(kind(c), "LEVEL2", c);
  for (const c of ["NO L3 DATA", "NON-STANDARD", "", "MC CONS L1"]) assert.equal(kind(c), null, c);
  assert.equal(auditCsv(csv(H, "2026-01-01,1000,VISA LEVEL 3 STANDARD TICKET")).lossCents, 0);
});

test("M11: a discount column is never used as the sale amount", () => {
  const r = auditCsv(csv("Date,Discount Amount,Transaction Amount,Interchange Code", "2026-01-01,0,1000,STND"));
  assert.equal(r.salesVolumeCents, 100000);
});

test("M11: several possible amount columns need a choice, which is then used", () => {
  const text = csv("Date,Amount,Gross,Interchange Code", "2026-01-01,900,1000,STND");
  assert.throws(() => auditCsv(text), (e) => e.code === "choose-amount" && e.headers.length === 4 && e.detected.ambiguous.amount.length === 2);
  assert.equal(auditCsv(text, { columns: { amount: 2 } }).salesVolumeCents, 100000);
});

test("M12: row limit", () => {
  const config = { ...require("../static/audit-config.js"), maxRows: 2 };
  assert.throws(() => auditCsv(csv(H, "2026-01-01,1,L3", "2026-01-01,1,L3", "2026-01-01,1,L3"), { config }), { code: "too-many-rows" });
});

test("M14/M16: the report is formula-safe and complete", () => {
  const r = auditCsv(csv(H + ",Card Brand", '2026-01-01,1000,STANDARD,"=HYPERLINK(""http://x.test"")"', "2026-01-01,100,L2,@SUM(A1)"));
  const lines = buildReportCsv(r).split("\r\n");
  assert.match(lines[0], /Estimated Loss/);
  assert.ok(lines[1].includes(`"'=HYPERLINK(""http://x.test"")"`), lines[1]);
  assert.ok(lines[1].includes(",9.5,Investigate STANDARD"), lines[1]);
  assert.ok(lines[2].includes(",'@SUM(A1),"), lines[2]);
  assert.ok(lines.includes("Rows skipped,0"));
});

test("mixed currencies are refused; a single currency is reported", () => {
  assert.throws(() => auditCsv(csv(H + ",Currency", "2026-01-01,1,L3,usd", "2026-01-01,1,L3,eur")), { code: "mixed-currencies" });
  assert.equal(auditCsv(csv(H, "2026-01-01,€5,L3")).currency, "EUR");
});

test("encodings: UTF-8 with BOM, UTF-16 and Windows-1252", () => {
  const text = csv(H, "2026-01-01,€5,L3");
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  const cp1252 = Buffer.from(text.replace("€", "\u0080"), "latin1");
  for (const bytes of [Buffer.from("\ufeff" + text), utf16, cp1252]) {
    assert.equal(auditCsv(engine.decodeBytes(bytes)).currency, "EUR");
  }
});

test("empty and header-only files are refused", () => {
  assert.throws(() => auditCsv(""), { code: "empty" });
  assert.throws(() => auditCsv(H), { code: "no-rows" });
});
