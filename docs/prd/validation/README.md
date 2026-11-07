# Validation v2.1

Run from the package root in a test environment (Python 3.11–3.13 recommended; PyYAML has no wheel for 3.15 yet, use `PYYAML_FORCE_LIBYAML=0` there). `format: uri` is enforced via rfc3986-validator; reports are written with LF so manifest hashes stay stable on Windows:

```sh
python3 -m pip install -r validation/requirements.txt
python3 validation/bundle_desktop_bridge.py
python3 -m unittest discover -s validation -p 'test_*.py'
python3 validation/validate_package.py
npm install --no-save jsdom
node validation/check-reader.cjs
```

Python checks: traceability/DAG/phase, CSV and JSON consistency, old75REQ mapping, authored contracts/acceptance, all P1–P3 operations, full Draft2020-12 schema/example validation, OpenAPI3.1 validation and malformed payload rejection. Node checks: reader DOM/events, offline downloads and print selector/content/CSS rules.

Reports describe actual document checks only. No live Revit/Windows/shared backend/AI tests were executed by this spec update.220 product test designs remain NOT_RUN. No browser print/PDF rendering was available; print mode/complete appendix counts and CSS inclusion were verified with DOM tests.8 SVG diagrams retain their vector layout; updated receipt labels were rendered and visually checked.

Source v2.0 ZIP was truncated;116 source files were restored and verified against its archived SHA-256 manifest. source-recovery.json records this repair. New v2.1 archive is packaged and CRC/hash checked before delivery.
