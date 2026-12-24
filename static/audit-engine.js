/*
 * Merchant statement audit engine: CSV parsing, column mapping, classification
 * and totals. Pure functions: no DOM, network or storage access. Runs in the
 * browser (window.AuditEngine) and in Node (tests/audit-engine.test.js).
 *
 * Row accounting: rowsRead = used + unclassified + skipped, always.
 *   used          amount and interchange code were both understood
 *   unclassified  amount counted, but the interchange code is blank or unknown
 *   skipped       row left out of every figure, with a reason
 */
(function (root, factory) {
  const engine = factory(
    typeof module === "object" && module.exports
      ? require("./audit-config.js")
      : root.AuditConfig,
  );
  if (typeof module === "object" && module.exports) module.exports = engine;
  else root.AuditEngine = engine;
})(typeof self !== "undefined" ? self : this, function (defaultConfig) {
  "use strict";

  /** An error whose message is safe and useful to show to the user. */
  class AuditError extends Error {
    constructor(code, message) {
      super(message);
      this.name = "AuditError";
      this.code = code;
    }
  }

  // ---------------------------------------------------------------- decoding

  function decodeBytes(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder("utf-16le").decode(bytes);
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder("utf-16be").decode(bytes);
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (_) {
      return new TextDecoder("windows-1252").decode(bytes);
    }
  }

  // --------------------------------------------------------------------- CSV

  function detectDelimiter(text) {
    const counts = { ",": 0, ";": 0, "\t": 0, "|": 0 };
    let quoted = false;
    for (const ch of text) {
      if (ch === '"') quoted = !quoted;
      else if (!quoted && (ch === "\n" || ch === "\r")) break;
      else if (!quoted && ch in counts) counts[ch] += 1;
    }
    return Object.keys(counts).reduce((a, b) => (counts[b] > counts[a] ? b : a));
  }

  /** Returns [{ line, cells, malformed, multiline }], blank lines removed. */
  function parseCsv(text, delimiter) {
    const records = [];
    let cells = [];
    let field = "";
    let line = 1;
    let startLine = 1;
    let quoteLine = 0;
    let state = "start"; // start | plain | quoted | closed
    let malformed = false;
    let multiline = [];
    let fieldHasNewline = false;

    const endField = () => {
      if (fieldHasNewline) multiline.push(field);
      cells.push(field);
      field = "";
      fieldHasNewline = false;
      state = "start";
    };
    const endRecord = () => {
      endField();
      if (cells.some((cell) => cell.trim() !== "")) {
        records.push({ line: startLine, cells, malformed, multiline });
      }
      cells = [];
      malformed = false;
      multiline = [];
    };

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      const isNewline = ch === "\n" || ch === "\r";
      if (isNewline && ch === "\r" && text[i + 1] === "\n") i += 1;
      if (isNewline) line += 1;

      if (state === "quoted") {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 1;
          } else state = "closed";
        } else if (isNewline) {
          field += "\n";
          fieldHasNewline = true;
        } else field += ch;
      } else if (isNewline) {
        endRecord();
        startLine = line;
      } else if (ch === delimiter) {
        endField();
      } else if (state === "start" && ch === '"') {
        state = "quoted";
        quoteLine = line;
      } else {
        if (state === "closed" && ch.trim() !== "") malformed = true;
        if (state === "start") state = "plain";
        field += ch;
      }
    }
    if (state === "quoted") {
      throw new AuditError(
        "unclosed-quote",
        `Line ${quoteLine}: a quoted value is never closed, so the rows after it cannot be read reliably. Fix that line or export the file again.`,
      );
    }
    if (field !== "" || cells.length) endRecord();
    return records;
  }

  // ----------------------------------------------------------------- columns

  const normalize = (value) =>
    String(value ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  const COLUMN_RULES = {
    amount: {
      exact: [
        "amount", "total amount", "transaction amount", "settle amount",
        "settlement amount", "gross", "gross amount", "gross sales", "total",
        "auth amount",
      ],
      contains: ["amount"],
      // "Discount Amount" and similar must never stand in for the sale amount.
      reject: [
        "discount", "refund", "refunded", "tax", "fee", "fees", "tip", "net",
        "balance", "converted", "interchange", "surcharge", "shipping",
      ],
    },
    code: {
      exact: [
        "interchange", "interchange code", "interchange status",
        "interchange category", "interchange qualification", "qual code",
        "qualification code",
      ],
      contains: ["interchange"],
      reject: ["fee", "fees", "amount", "rate", "cost", "total", "percent"],
    },
    date: {
      exact: [
        "date", "transaction date", "txn date", "settlement date",
        "created utc", "created date utc", "created", "submit date time",
        "date paid",
      ],
      contains: ["date"],
      reject: ["refunded", "refund", "due", "expiration", "expiry", "payout"],
      preferFirst: true,
    },
    status: {
      exact: ["transaction status", "payment status", "status"],
      contains: [],
      reject: [],
      preferFirst: true,
    },
    card: {
      exact: ["card brand", "card type", "card network", "network", "brand", "payment method"],
      contains: ["card brand", "card type"],
      reject: [],
      preferFirst: true,
    },
    currency: { exact: ["currency"], contains: [], reject: [], preferFirst: true },
  };

  // Generic names that might hold interchange codes. Offered, never assumed.
  const POSSIBLE_CODE_COLUMNS = ["reason code", "category", "description", "status"];

  function findColumn(headers, rule) {
    const names = headers.map(normalize);
    const exact = rule.exact.flatMap((want) =>
      names.flatMap((name, index) => (name === want ? [index] : [])),
    );
    const partial = names.flatMap((name, index) => {
      const words = name.split(" ");
      const hit = rule.contains.some((want) => ` ${name} `.includes(` ${want} `));
      return hit && !rule.reject.some((word) => words.includes(word)) ? [index] : [];
    });
    const matches = exact.length ? exact : partial;
    if (matches.length === 1 || (matches.length && rule.preferFirst)) {
      return { index: matches[0], candidates: matches };
    }
    return { index: null, candidates: matches };
  }

  function detectColumns(headers) {
    const columns = {};
    const ambiguous = {};
    for (const [role, rule] of Object.entries(COLUMN_RULES)) {
      const { index, candidates } = findColumn(headers, rule);
      columns[role] = index;
      if (index === null && candidates.length > 1) ambiguous[role] = candidates;
    }
    const possibleCodeColumns =
      columns.code === null
        ? headers.flatMap((h, i) =>
            POSSIBLE_CODE_COLUMNS.includes(normalize(h)) ? [i] : [],
          )
        : [];
    return { columns, ambiguous, possibleCodeColumns };
  }

  // ------------------------------------------------------------------- money
  // Amounts are BigInt ten-thousandths of a currency unit, so sums are exact.

  const UNITS = 10000n;
  const SYMBOLS = { $: "USD", "€": "EUR", "£": "GBP" };

  function stripMoney(raw) {
    let text = String(raw ?? "").replace(/[\s\u00a0\u202f]/g, "").replace(/\u2212/g, "-");
    let negative = false;
    const parens = /^\((.*)\)$/.exec(text);
    if (parens) {
      negative = true;
      text = parens[1];
    }
    const symbol = /[$€£]/.exec(text);
    text = text.replace(/[$€£]/, "").replace(/^[A-Z]{3}(?=[-\d])|(?<=\d)[A-Z]{3}$/, "");
    const sign = /^([-+])(.*)$/.exec(text) || /^(.*?)(-)$/.exec(text);
    if (sign) {
      const minusFirst = sign[1] === "-" || sign[1] === "+";
      const mark = minusFirst ? sign[1] : sign[2];
      text = minusFirst ? sign[2] : sign[1];
      if (mark === "-") {
        if (negative) return null; // "(-5)" has no agreed meaning
        negative = true;
      }
    }
    if (!/^\d[\d.,']*$/.test(text) && !/^[.,]\d+$/.test(text)) return null;
    return { digits: text.replace(/'/g, ""), negative, currency: symbol ? SYMBOLS[symbol[0]] : null };
  }

  const US = /^(\d+|\d{1,3}(,\d{3})+)?(\.\d{1,4})?$/;
  const EU = /^(\d+|\d{1,3}(\.\d{3})+)?(,\d{1,4})?$/;

  /** "us" (1,234.56), "eu" (1.234,56), "any" (1234), "ambiguous" or null. */
  function moneyStyle(digits) {
    if (/^\d+$/.test(digits)) return "any";
    if (/^[1-9]\d{0,2}[.,]\d{3}$/.test(digits)) return "ambiguous";
    if (US.test(digits)) return "us";
    if (EU.test(digits)) return "eu";
    return null;
  }

  /** What the unambiguous values in a column say about its number format. */
  function detectMoneyStyle(values) {
    let us = false;
    let eu = false;
    for (const value of values) {
      const parsed = stripMoney(value);
      const style = parsed && moneyStyle(parsed.digits);
      if (style === "us") us = true;
      if (style === "eu") eu = true;
    }
    if (us && eu) return "mixed";
    return eu ? "eu" : us ? "us" : "unknown";
  }

  /** Returns { units: BigInt, currency } or null when the value is not safe to use. */
  function parseMoney(raw, columnStyle = "unknown") {
    const parsed = stripMoney(raw);
    if (!parsed) return null;
    let style = moneyStyle(parsed.digits);
    if (style === null) return null;
    if (style === "ambiguous") {
      if (columnStyle === "us" || columnStyle === "eu") style = columnStyle;
      // With no other evidence "1,234" is a US thousand; "1.234" is a guess.
      else if (columnStyle === "unknown" && parsed.digits.includes(",")) style = "us";
      else return null;
    }
    const plain =
      style === "eu"
        ? parsed.digits.replace(/\./g, "").replace(",", ".")
        : parsed.digits.replace(/,/g, "");
    const [whole, fraction = ""] = plain.split(".");
    const units = BigInt(whole || "0") * UNITS + BigInt(fraction.padEnd(4, "0"));
    return { units: parsed.negative ? -units : units, currency: parsed.currency };
  }

  /** Rounds an exact fraction to whole cents, half away from zero. */
  function roundToCents(numerator, unitsPerCent) {
    const negative = numerator < 0n;
    const n = negative ? -numerator : numerator;
    const cents = Number((n * 2n + unitsPerCent) / (unitsPerCent * 2n));
    return negative && cents ? -cents : cents;
  }
  const unitsToCents = (units) => roundToCents(units, 100n);
  const lossToCents = (loss) => roundToCents(loss, 1000000n); // units x bps

  // ------------------------------------------------------------------- dates

  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

  function toDay(year, month, day) {
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
      ? date.getTime() / 86400000
      : null;
  }

  /** Day numbers for the values, or null if any is unreadable or ambiguous. */
  function parseDates(values) {
    const parsed = [];
    let monthFirst = false;
    let dayFirst = false;
    for (const value of values) {
      const text = String(value ?? "").trim();
      const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)/.exec(text);
      const numeric = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?!\d)/.exec(text);
      const dayName = /^(\d{1,2})[- ]([A-Za-z]{3})[a-z]*[- ,]+(\d{4})(?!\d)/.exec(text);
      const nameDay = /^([A-Za-z]{3})[a-z]*\.? (\d{1,2}),? +(\d{4})(?!\d)/.exec(text);
      if (iso) parsed.push([+iso[1], +iso[2], +iso[3]]);
      else if (dayName) parsed.push([+dayName[3], MONTHS.indexOf(dayName[2].toLowerCase()) + 1, +dayName[1]]);
      else if (nameDay) parsed.push([+nameDay[3], MONTHS.indexOf(nameDay[1].toLowerCase()) + 1, +nameDay[2]]);
      else if (numeric) {
        const [a, b] = [+numeric[1], +numeric[2]];
        const year = numeric[3].length === 2 ? 2000 + +numeric[3] : +numeric[3];
        if (a > 12) dayFirst = true;
        if (b > 12) monthFirst = true;
        parsed.push({ year, a, b });
      } else return null;
    }
    const hasNumeric = parsed.some((d) => !Array.isArray(d));
    if (hasNumeric && monthFirst === dayFirst) return null;
    const days = parsed.map((d) =>
      Array.isArray(d)
        ? toDay(...d)
        : monthFirst
          ? toDay(d.year, d.a, d.b)
          : toDay(d.year, d.b, d.a),
    );
    return days.includes(null) ? null : days;
  }

  function derivePeriod(values) {
    const days = values.length ? parseDates(values) : null;
    if (!days) return null;
    const first = days.reduce((a, b) => Math.min(a, b));
    const last = days.reduce((a, b) => Math.max(a, b));
    const iso = (day) => new Date(day * 86400000).toISOString().slice(0, 10);
    return { start: iso(first), end: iso(last), days: last - first + 1 };
  }

  // ---------------------------------------------------------- classification

  /** "PASS", "STANDARD", "EIRF", "LEVEL2" or null. Matches whole words only. */
  function classifyCode(raw) {
    const text = ` ${String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim()} `
      .replace(/ (?:LEVEL|LVL) (?:3|III) /g, " L3 ")
      .replace(/ (?:LEVEL|LVL) (?:2|II) /g, " L2 ");
    const has = (...words) => words.some((word) => text.includes(` ${word} `));
    // "NO L3 DATA" is not a Level 3 pass; leave it for a person to read.
    if (has("NO", "NOT", "NON", "MISSING", "WITHOUT")) return null;
    if (has("L3", "P3", "CEDP")) return "PASS";
    if (has("STND", "STANDARD")) return "STANDARD";
    if (has("EIRF")) return "EIRF";
    if (has("L2")) return "LEVEL2";
    return null;
  }

  const FAILED_STATUS =
    /\b(fail(ed|ure)?|declined?|void(ed)?|cancell?ed|expired|blocked|error|incomplete|pending|uncaptured|requires|unpaid|unsuccessful|rejected|not)\b/;
  const PAID_STATUS =
    /\b(paid|succeeded|success(ful(ly)?)?|settled|completed?|captured|approved|refund(ed)?|processed|cleared)\b/;

  function paymentStatus(raw) {
    const text = normalize(raw);
    if (FAILED_STATUS.test(text)) return "failed";
    return PAID_STATUS.test(text) ? "paid" : "unknown";
  }

  const RESULT_LABELS = {
    STANDARD: "DOWNGRADE: STANDARD",
    EIRF: "DOWNGRADE: EIRF",
    LEVEL2: "WARNING: LEVEL 2",
  };

  const actionsFor = (config) => ({
    STANDARD:
      "Investigate STANDARD downgrades: check that Level 3/CEDP data and authorization parameters are passed.",
    EIRF: "Investigate EIRF downgrades: check settlement timeliness and AVS data quality.",
    LEVEL2: `Review Level 2 interchange: ask your processor whether a Level 3/CEDP upgrade is needed (assumed cutoff ${config.level2Cutoff}, unverified).`,
  });

  // ------------------------------------------------------------------- audit

  function readTable(text, config) {
    const clean = text.replace(/^\ufeff/, "");
    const records = parseCsv(clean, detectDelimiter(clean));
    if (!records.length) throw new AuditError("empty", "The file is empty.");
    const headers = records[0].cells.map((cell) => cell.trim());
    const rows = records.slice(1);
    if (!rows.length) throw new AuditError("no-rows", "The file has a header row but no transactions.");
    if (rows.length > config.maxRows) {
      throw new AuditError("too-many-rows", `The file has more than ${config.maxRows.toLocaleString("en-US")} rows. Split it into smaller files.`);
    }
    // A stray quote can swallow whole rows into one field without a parse error.
    const delimiter = detectDelimiter(clean);
    for (const row of rows) {
      const swallowed = row.multiline.some((value) =>
        value.split("\n").slice(1).some((part) => part.split(delimiter).length >= Math.max(2, headers.length - 1)),
      );
      if (swallowed) {
        throw new AuditError(
          "swallowed-rows",
          `Line ${row.line}: one quoted value contains what look like whole rows, probably because of a stray quote mark. Fix that line or export the file again.`,
        );
      }
    }
    return { headers, rows };
  }

  /**
   * Audits CSV text. `options.columns` overrides detected columns by index
   * (null means "not in this file"). Throws AuditError when no figure would be
   * trustworthy; the error carries `headers` and `detected` so a caller can ask
   * the user to choose columns.
   */
  function auditCsv(text, options = {}) {
    const config = options.config || defaultConfig;
    const { headers, rows } = readTable(text, config);
    const detected = detectColumns(headers);
    const columns = { ...detected.columns, ...(options.columns || {}) };
    const fail = (code, message) => {
      const error = new AuditError(code, message);
      Object.assign(error, { headers, detected, columns });
      throw error;
    };
    const cell = (row, role) =>
      columns[role] === null || columns[role] === undefined
        ? ""
        : (row.cells[columns[role]] ?? "").trim();

    if (columns.amount === null) {
      const choices = (detected.ambiguous.amount || []).map((i) => `"${headers[i]}"`);
      fail(
        "choose-amount",
        choices.length
          ? `More than one column could be the sale amount (${choices.join(", ")}). Choose the right one below.`
          : "No sale amount column was found. Choose it below.",
      );
    }

    const moneyFormat = detectMoneyStyle(rows.map((row) => cell(row, "amount")));
    const skippedReasons = {};
    const unclassifiedReasons = {};
    const count = (bucket, reason) => {
      bucket[reason] = (bucket[reason] || 0) + 1;
    };
    const currencies = new Set();
    const dates = [];
    const downgrades = [];
    const kinds = new Set();
    let used = 0;
    let unclassified = 0;
    let skipped = 0;
    let refundCount = 0;
    let refundUnits = 0n;
    let salesUnits = 0n;
    let loss = 0n;

    for (const row of rows) {
      const skip = (reason) => {
        skipped += 1;
        count(skippedReasons, reason);
      };
      const extra = row.cells.slice(headers.length);
      if (row.malformed) {
        skip("Broken quote marks");
        continue;
      }
      if (row.cells.length < headers.length || extra.some((value) => value.trim())) {
        skip("Wrong number of columns");
        continue;
      }
      if (/^(grand |sub ?)?totals?:?$/i.test(row.cells.find((value) => value.trim()).trim())) {
        skip("Total line, not a transaction");
        continue;
      }
      if (!cell(row, "amount")) {
        skip("No amount");
        continue;
      }
      const money = parseMoney(cell(row, "amount"), moneyFormat);
      if (!money) {
        skip("Amount could not be read");
        continue;
      }
      if (columns.status !== null && columns.status !== columns.code) {
        const status = paymentStatus(cell(row, "status"));
        if (status !== "paid") {
          skip(status === "failed" ? "Payment did not complete" : "Payment status not recognised");
          continue;
        }
      }

      const currency = cell(row, "currency").toUpperCase() || money.currency;
      if (currency) currencies.add(currency);
      dates.push(cell(row, "date"));

      const code = cell(row, "code");
      const kind = classifyCode(code);
      if (kind) used += 1;
      else {
        unclassified += 1;
        count(
          unclassifiedReasons,
          columns.code === null
            ? "No interchange column in this file"
            : code
              ? "Interchange code not recognised"
              : "Interchange code is blank",
        );
      }

      // Refunds are reported on their own. They neither add nor cancel loss:
      // the original sale was still downgraded.
      if (money.units < 0n) {
        refundCount += 1;
        refundUnits -= money.units;
        continue;
      }
      salesUnits += money.units;
      if (!kind || kind === "PASS" || money.units === 0n) continue;

      const rowLoss = money.units * BigInt(config.lossRatesBps[kind]);
      loss += rowLoss;
      kinds.add(kind);
      downgrades.push({
        line: row.line,
        date: cell(row, "date"),
        cardType: cell(row, "card") || "UNKNOWN",
        code,
        kind,
        result: RESULT_LABELS[kind],
        amountCents: unitsToCents(money.units),
        lossCents: lossToCents(rowLoss),
      });
    }

    if (currencies.size > 1) {
      fail("mixed-currencies", `The file mixes currencies (${[...currencies].sort().join(", ")}), which cannot be added together. Export one currency at a time.`);
    }

    const counted = used + unclassified;
    const period = columns.date === null ? null : derivePeriod(dates);
    const projectable = period !== null && period.days >= config.minDaysToProject;
    const complete = skipped === 0 && unclassified === 0;
    const verdict = !counted || !used
      ? "cannot-assess"
      : !complete
        ? downgrades.length ? "downgrades-incomplete" : "incomplete"
        : downgrades.length ? "downgrades" : "ok";
    const exposure = salesUnits * BigInt(config.visaExposureBps);
    const scale = (value, days) =>
      projectable
        ? lossToCents((value * BigInt(Math.round(days * 10000))) / BigInt(period.days * 10000))
        : null;
    const actions = actionsFor(config);

    return {
      headers,
      columns,
      possibleCodeColumns: detected.possibleCodeColumns,
      verdict,
      rows: { read: rows.length, used, skipped, unclassified },
      skippedReasons,
      unclassifiedReasons,
      currency: [...currencies][0] || "USD",
      salesVolumeCents: unitsToCents(salesUnits),
      refunds: { count: refundCount, cents: unitsToCents(refundUnits) },
      // With nothing classified a loss of 0 would be a claim, not a result.
      lossCents: used ? lossToCents(loss) : null,
      annualLossCents: used ? scale(loss, 365) : null,
      exposureCents: lossToCents(exposure),
      monthlyExposureCents: scale(exposure, 365 / 12),
      period,
      periodNote: !period
        ? "Period unknown: dates are missing, unreadable or could be read two ways, so nothing is projected."
        : projectable
          ? null
          : `The file covers only ${period.days} day${period.days === 1 ? "" : "s"}, too short to project.`,
      downgrades,
      recommendations: ["STANDARD", "EIRF", "LEVEL2"].filter((k) => kinds.has(k)).map((k) => actions[k]),
    };
  }

  // ------------------------------------------------------------------ export

  /** Quotes a CSV cell and stops spreadsheets from running text as a formula. */
  function csvCell(value) {
    let text = String(value ?? "");
    if (typeof value === "string" && /^\s*[=+\-@]|^[\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function buildReportCsv(result, config = defaultConfig) {
    const actions = actionsFor(config);
    const dollars = (cents) => Number((cents / 100).toFixed(2));
    const lines = [
      ["Date", "Amount", "Card Type", "Interchange Code", "Result", "Estimated Loss", "Action Required"],
      ...result.downgrades.map((d) => [
        d.date, dollars(d.amountCents), d.cardType, d.code, d.result, dollars(d.lossCents), actions[d.kind],
      ]),
      [],
      ["Rows read", result.rows.read],
      ["Rows used", result.rows.used],
      ["Rows unclassified", result.rows.unclassified],
      ["Rows skipped", result.rows.skipped],
      ["Currency", result.currency],
      ["Note", `Losses are estimates from unverified rates recorded ${config.recordedOn}.`],
    ];
    return lines.map((line) => line.map(csvCell).join(",")).join("\r\n") + "\r\n";
  }

  return {
    AuditError, decodeBytes, parseCsv, detectColumns, detectMoneyStyle, parseMoney,
    derivePeriod, classifyCode, paymentStatus, auditCsv, csvCell, buildReportCsv,
  };
});
