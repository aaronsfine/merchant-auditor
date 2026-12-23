/*
 * Every assumed rate and date used by the auditor lives here.
 *
 * These values were carried over from the original prototype. No source was
 * recorded for them and they have NOT been checked against a card-network
 * rate table. Treat every figure derived from them as an estimate. When you
 * verify them, update the values, `verifiedOn` and `source` together.
 */
(function (root, factory) {
  const config = factory();
  if (typeof module === "object" && module.exports) module.exports = config;
  else root.AuditConfig = config;
})(typeof self !== "undefined" ? self : this, function () {
  return Object.freeze({
    recordedOn: "2026-12-23",
    verifiedOn: null,
    source: null,

    // Assumed loss per downgraded sale, in basis points (95 = 0.95%).
    lossRatesBps: Object.freeze({ STANDARD: 95, EIRF: 50, LEVEL2: 75 }),

    // Assumed worst-case Visa CEDP penalty, in basis points of sales volume.
    visaExposureBps: 100,

    // The prototype gave a day and month but no year or source.
    level2Cutoff: "April 18",

    // Shorter files are not scaled up to a year or a month.
    minDaysToProject: 25,

    maxFileBytes: 25 * 1024 * 1024,
    maxRows: 200000,
  });
});
