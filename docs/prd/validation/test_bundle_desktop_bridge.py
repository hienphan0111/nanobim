"""Keep the standalone bridge artifact reproducible from its source contracts."""

import unittest

from bundle_desktop_bridge import CONTRACTS, generate_bundle


class BridgeBundleTests(unittest.TestCase):
    def test_committed_bundle_matches_all_source_entries(self):
        self.assertEqual(
            (CONTRACTS / "desktop-bridge.bundled.json").read_text(encoding="utf-8"),
            generate_bundle(),
        )


if __name__ == "__main__":
    unittest.main()
