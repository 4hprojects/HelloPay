# Intelligent pre-validation

Deterministic rules first, no paid AI required. Each finding records rule ID/version, observed/expected masked value, severity, rationale and proof ID. Separate OCR confidence from fraud risk and actual payment status.

| Rule | Finding |
|---|---|
| VAL01 | amount/currency mismatch or unknown |
| VAL02 | receiving account/name mismatch or ambiguous alias |
| VAL03 | timestamp outside session window or unknown (late review allowed) |
| VAL04 | detected failed/pending status |
| VAL05 | duplicate reference scoped to bank/provider, cross-project detection |
| VAL06 | exact SHA-256 duplicate proof |
| VAL07 | similar perceptual hash candidate; not definitive fraud |
| VAL08 | low field confidence or inconsistent extraction |
| VAL09 | actual ledger missing, ambiguous, allocated or amount mismatch |

Low risk: expected evidence matches, still manual review. Medium: unclear/missing fields. High: discrepancies or suspicious evidence. Critical: already allocated actual transaction, block duplicate approval; investigate. Do not label customer fraudulent solely from OCR/image similarity. Same amounts from different users are not unique identifiers. Reference normalization preserves original and provider scope. Human override requires reason and actual funds evidence, additional approval for high-risk exceptions where staffing permits. Never auto-approve manual payment. Calibrate on labeled fixtures and track false positives/negatives.
