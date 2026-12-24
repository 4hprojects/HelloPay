# OCR and normalization

Use private R2 original, SHA-256, proposed 10 MB JPEG/PNG/WebP maximum, magic bytes, decoded pixel limits, isolated image processing. Strip metadata from working copy, retain original only with authorized retention. Sharp orientation/crop/contrast/resize; Tesseract.js worker with bounded concurrency/timeouts. Record engine/parser versions, raw text, bounding boxes and per-field confidence. Never log full OCR text publicly.

Provider-specific parsers distinguish sending app (GCash, Maya, banks, PayPal) from receiving account. Fallback generic parser returns null when unclear. Normalize amountMinor, currency, transactionReference (preserve original and leading zeros), receiptAt UTC with source timezone, senderProvider, recipientProvider, masked recipient/sender, detectedStatus, fieldConfidences, parseWarnings. Preserve original text separately. Never infer absent digits or currency from expected payment. A screenshot's successful label is not actual settlement.

Build redacted/synthetic fixtures for varying layouts, languages, compression and ambiguous values. Measure exact field accuracy, unknown rate, false flags and manual review duration; calibrate thresholds during audit/implementation, not hardcoded as an untested guarantee. No external AI processing of financial proofs by default. Version parser updates and keep prior results auditable.
