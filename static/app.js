/* Page behaviour. Files are read and audited here; nothing is sent anywhere. */
(function () {
  "use strict";

  const { AuditError, decodeBytes, auditCsv, buildReportCsv } = window.AuditEngine;
  const config = window.AuditConfig;
  const $ = (id) => document.getElementById(id);
  const MAX_TABLE_ROWS = 500;
  const BADGE = "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold border ";
  const BADGE_MUTED = BADGE + "bg-slate-900 text-slate-400 border-slate-700";
  const BADGE_WARN = BADGE + "bg-amber-500/10 text-amber-300 border-amber-400/40";
  const BADGE_GOOD = BADGE + "bg-emerald-500/10 text-emerald-300 border-emerald-400/40";
  const CHOOSER = { amount: "choose-amount", code: "choose-code", date: "choose-date", status: "choose-status", card: "choose-card" };

  const VERDICTS = {
    ok: { badge: "No downgrades found", style: BADGE_GOOD },
    downgrades: { badge: "Action required", style: BADGE_WARN },
    "downgrades-incomplete": { badge: "Action required, incomplete", style: BADGE_WARN },
    incomplete: { badge: "Incomplete", style: BADGE_WARN },
    "cannot-assess": { badge: "Cannot assess", style: BADGE_WARN },
  };

  let current = null; // { name, text, result }
  let latestRead = 0;

  const number = (value) => value.toLocaleString("en-US");
  const plural = (n, word) => `${number(n)} ${word}${n === 1 ? "" : "s"}`;

  function money(cents, currency) {
    if (cents === null) return "Unknown";
    try {
      return (cents / 100).toLocaleString("en-US", { style: "currency", currency });
    } catch (_) {
      return `${(cents / 100).toFixed(2)} ${currency}`;
    }
  }

  function show(state) {
    $("upload-state").classList.toggle("hidden", state !== "upload");
    $("results-state").classList.toggle("hidden", state !== "results");
    requestAnimationFrame(() => {
      $("results-state").classList.toggle("opacity-0", state !== "results");
      $("results-state").classList.toggle("opacity-100", state === "results");
    });
  }

  function fillList(list, items) {
    list.replaceChildren(
      ...items.map((item) => {
        const li = document.createElement("li");
        li.textContent = item;
        return li;
      }),
    );
  }

  function showChooser(headers, columns, message) {
    for (const [role, id] of Object.entries(CHOOSER)) {
      const options = headers.map((header, index) => new Option(header || `(column ${index + 1})`, String(index)));
      $(id).replaceChildren(new Option("Not in this file", ""), ...options);
      $(id).value = columns[role] === null ? "" : String(columns[role]);
    }
    $("chooser-message").textContent = message;
    $("column-chooser").classList.remove("hidden");
  }

  function chosenColumns() {
    return Object.fromEntries(
      Object.entries(CHOOSER).map(([role, id]) => [role, $(id).value === "" ? null : Number($(id).value)]),
    );
  }

  function coverageMessage(r) {
    const left = r.rows.skipped + r.rows.unclassified;
    if (r.verdict === "ok") return `Every row was read and classified (${plural(r.rows.read, "row")}). No downgrades were found under the estimated rules.`;
    if (r.verdict === "cannot-assess") {
      return "No row had an interchange code this tool recognises, so it cannot say whether this file contains downgrades.";
    }
    return left
      ? `${plural(left, "row")} could not be fully checked. The figures below cover only part of this file.`
      : `Every row was read and classified (${plural(r.rows.read, "row")}).`;
  }

  function render(r) {
    const cash = (cents) => money(cents, r.currency);
    const verdict = VERDICTS[r.verdict];

    $("coverage-message").textContent = coverageMessage(r);
    $("rows-read").textContent = number(r.rows.read);
    $("rows-used").textContent = number(r.rows.used);
    $("rows-skipped").textContent = number(r.rows.skipped);
    $("rows-unclassified").textContent = number(r.rows.unclassified);
    fillList($("coverage-reasons"), [
      ...Object.entries(r.skippedReasons).map(([why, n]) => `${number(n)} skipped: ${why}`),
      ...Object.entries(r.unclassifiedReasons).map(([why, n]) => `${number(n)} unclassified: ${why}`),
    ]);

    $("metric-annualized").textContent = cash(r.annualLossCents);
    $("metric-lost-subtext").textContent = [
      r.lossCents === null ? "Loss in this file is unknown." : `Estimated ${cash(r.lossCents)} lost in this file.`,
      r.period ? `Dates run ${r.period.start} to ${r.period.end} (${plural(r.period.days, "day")}).` : "",
      r.periodNote || "",
    ].filter(Boolean).join(" ");
    $("errors-status-badge").textContent = verdict.badge;
    $("errors-status-badge").className = verdict.style;
    $("metric-errors").textContent = r.rows.used ? number(r.downgrades.length) : "Unknown";
    $("metric-volume").textContent = cash(r.salesVolumeCents);
    $("metric-refunds").textContent = r.refunds.count
      ? `Sales only. ${plural(r.refunds.count, "refund")} totalling ${cash(r.refunds.cents)} not included.`
      : "Sales only.";
    $("metric-visa-penalty").textContent = cash(r.monthlyExposureCents);
    $("metric-visa-file").textContent = `${cash(r.exposureCents)} on the sales in this file.`;

    fillList($("recommendations-list"), r.recommendations);
    $("recommendations-section").classList.toggle("hidden", !r.recommendations.length);

    const rows = r.downgrades.slice(0, MAX_TABLE_ROWS).map((d) => {
      const tr = document.createElement("tr");
      tr.className = "hover:bg-slate-900/70";
      const cells = [
        [d.date, "px-4 py-2 whitespace-nowrap"],
        [d.cardType, "px-4 py-2 whitespace-nowrap text-slate-200 text-xs"],
        [cash(d.amountCents), "px-4 py-2 text-right whitespace-nowrap text-slate-100"],
        [d.code, `px-4 py-2 whitespace-nowrap text-xs font-mono ${d.kind === "LEVEL2" ? "text-amber-300" : "text-rose-300"}`],
        [cash(d.lossCents), "px-4 py-2 text-right whitespace-nowrap text-rose-300"],
      ];
      tr.append(
        ...cells.map(([text, className]) => {
          const td = document.createElement("td");
          td.textContent = text;
          td.className = className;
          return td;
        }),
      );
      return tr;
    });
    $("failed-tbody").replaceChildren(...rows);
    $("failed-empty").classList.toggle("hidden", rows.length > 0);
    $("failed-empty").textContent =
      r.verdict === "ok" ? "No downgraded transactions." : "No downgrades among the rows that could be classified.";
    $("failed-count-pill").textContent =
      r.downgrades.length > MAX_TABLE_ROWS
        ? `First ${MAX_TABLE_ROWS} of ${number(r.downgrades.length)} (report has all)`
        : plural(r.downgrades.length, "record");
    $("export-report-btn").disabled = r.downgrades.length === 0;

    const possible = r.possibleCodeColumns.map((i) => `"${r.headers[i]}"`).join(", ");
    showChooser(
      r.headers,
      r.columns,
      r.columns.code !== null
        ? "These are the columns used. Change one and run the audit again if it is wrong."
        : possible
          ? `No interchange column was recognised. If ${possible} holds interchange codes, choose it as the interchange code.`
          : "No interchange column was recognised. If one holds interchange codes, choose it here.",
    );
    show("results");
  }

  function runAudit(columns) {
    try {
      const result = auditCsv(current.text, { columns });
      current.result = result;
      render(result);
      $("audit-status").textContent = `Audit finished for "${current.name}".`;
    } catch (error) {
      current.result = null;
      show("upload");
      $("audit-status").textContent =
        error instanceof AuditError ? error.message : "This file could not be read. Check that it is a CSV export and try again.";
      if (error instanceof AuditError && error.headers) showChooser(error.headers, error.columns, error.message);
      else $("column-chooser").classList.add("hidden");
    }
  }

  async function openFile(file) {
    const read = (latestRead += 1);
    reset();
    if (file.size > config.maxFileBytes) {
      $("audit-status").textContent = `"${file.name}" is larger than ${config.maxFileBytes / 1024 / 1024} MB. Split it into smaller files.`;
      return;
    }
    $("audit-status").textContent = `Reading "${file.name}"…`;
    try {
      const text = decodeBytes(await file.arrayBuffer());
      if (read !== latestRead) return; // a newer file was chosen meanwhile
      current = { name: file.name, text, result: null };
    } catch (_) {
      $("audit-status").textContent = `"${file.name}" could not be opened.`;
      return;
    }
    runAudit();
  }

  function reset() {
    current = null;
    $("column-chooser").classList.add("hidden");
    $("audit-status").textContent = "Drop a CSV or click to browse";
    $("upload-input").value = ""; // lets the same file be chosen again
    show("upload");
  }

  function downloadReport() {
    if (!current?.result) return;
    const blob = new Blob(["\ufeff", buildReportCsv(current.result)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "Interchange_Leak_Report.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const zone = $("upload-zone");
  const highlight = (on) => {
    zone.classList.toggle("border-emerald-500/70", on);
    zone.classList.toggle("bg-slate-900/60", on);
  };
  for (const name of ["dragenter", "dragover", "dragleave", "drop"]) {
    zone.addEventListener(name, (event) => {
      event.preventDefault();
      highlight(name === "dragenter" || name === "dragover");
    });
  }
  zone.addEventListener("drop", (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    // Browsers often report no type for a CSV, so go by the name as well.
    if (/\.csv$/i.test(file.name) || /csv/.test(file.type)) openFile(file);
    else $("audit-status").textContent = `"${file.name}" is not a CSV file.`;
  });
  $("upload-input").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (file) openFile(file);
  });
  $("chooser-run").addEventListener("click", () => current && runAudit(chosenColumns()));
  $("export-report-btn").addEventListener("click", downloadReport);
  $("start-over-link").addEventListener("click", (event) => {
    event.preventDefault();
    latestRead += 1;
    reset();
  });

  const percent = (bps) => `${bps / 100}%`;
  $("estimate-note").textContent =
    `Estimates only. Rates recorded ${config.recordedOn} and not verified: Standard ${percent(config.lossRatesBps.STANDARD)}, ` +
    `EIRF ${percent(config.lossRatesBps.EIRF)}, Level 2 ${percent(config.lossRatesBps.LEVEL2)}, ` +
    `Visa CEDP exposure ${percent(config.visaExposureBps)}, Level 2 cutoff ${config.level2Cutoff}. Confirm them with your processor.`;
  reset();
})();
