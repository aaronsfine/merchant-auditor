"""Run with: python -m unittest discover tests"""
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)

    def test_page_and_its_assets_are_served(self):
        page = self.client.get("/")
        self.assertEqual(page.status_code, 200)
        assets = re.findall(r'(?:src|href)="(/static/[^"]+)"', page.text)
        self.assertEqual(len(assets), 4)
        for asset in assets:
            self.assertEqual(self.client.get(asset).status_code, 200, asset)

    def test_nothing_accepts_a_statement(self):
        for path in ("/", "/api/upload", "/static/index.html"):
            response = self.client.post(path, files={"file": ("a.csv", b"Date,Amount\n")})
            self.assertIn(response.status_code, (404, 405), path)

    def test_removed_routes_stay_removed(self):
        for path in ("/test-bug-report", "/api/audit", "/docs", "/openapi.json"):
            self.assertEqual(self.client.get(path).status_code, 404, path)

    def test_browser_is_told_to_block_outgoing_requests(self):
        response = self.client.get("/", headers={"Origin": "https://other.test"})
        self.assertIn("connect-src 'none'", response.headers["content-security-policy"])
        self.assertNotIn("access-control-allow-origin", response.headers)

    def test_page_has_no_network_code_or_third_party_assets(self):
        for name in ("index.html", "app.js", "audit-engine.js", "audit-config.js"):
            text = (ROOT / "static" / name).read_text(encoding="utf-8")
            self.assertNotRegex(text, r"\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|127\.0\.0\.1", name)
            self.assertNotRegex(text, r'(?:src|href)="(?:https?:)?//(?!calendly\.com/)', name)


if __name__ == "__main__":
    unittest.main()
