## Merchant Statement Auditor (Prototype)

Estimates interchange downgrade costs from a processor's CSV export.

**The figures are unverified estimates.** The loss rates, the 1% Visa CEDP figure and
the "April 18" Level 2 cutoff have no confirmed source yet.

The CSV is read, parsed and audited in the browser. It is never uploaded: the
server only delivers the page, and the page's security policy blocks outgoing
requests. Once the page has loaded it works with the network off.

### Layout

- `main.py`: FastAPI server for the page and `/health`
- `static/audit-engine.js`: CSV parsing, column detection, classification, totals
- `static/audit-config.js`: assumed rates and dates, all **unverified estimates**
- `static/app.js`: page behaviour
- `static/tailwind.css`: generated; rebuild after changing classes with
  `npx tailwindcss@3 --content "./static/*.{html,js}" -o static/tailwind.css --minify`

### How rows are counted

Rows read = used + unclassified + skipped. Skipped rows are in no figure and are
listed with a reason. Unclassified rows count towards sales volume, but their
interchange code is blank or not recognised. The page only reports "No
downgrades found" when every row was used. Refunds are shown separately and do
not change the estimated loss.

Yearly and monthly figures are projected from the dates in the file. They show
"Unknown" when dates are missing, ambiguous (such as only `01/02/2026`) or cover
less than the minimum in `audit-config.js`.

### Running locally

```bash
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
uvicorn main:app --reload
```

Open `http://127.0.0.1:8000/`. Health check: `http://127.0.0.1:8000/health`.

### Tests

```bash
node --test
pip install -r requirements-dev.txt
python -m unittest discover tests
```
