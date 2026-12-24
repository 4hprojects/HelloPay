# Provider management

| Provider | Initial mode | Eligibility / cap |
|---|---|---|
| MariBank | Genuine static QR Ph, manual proof and actual credit verification | Commercial permission pending; PHP 250,000 internal monthly gross cap |
| CIMB | Genuine static QR Ph, manual proof and actual credit verification | Commercial permission pending; PHP 250,000 internal monthly gross cap |
| PayPal | Eligible commercial merchant flow, manual evidence or official API | Account eligibility, currencies, fees and limits pending verification |
| PayMongo/Maya | Future sandbox adapters | Merchant approval required |

Admin versioned settings: payee, masked account, authentic QR asset, currency, projects, limits, safety buffer, eligibility, kill switch, instructions and reason. Never fabricate QR Ph payload or assume static QR supports amount/reference. Prefer MariBank as proposed primary, CIMB secondary, both visible if eligible. Do not automatically switch to evade bank restrictions. A provider restriction must pause affected operations and trigger review; if concern applies globally, pause all relevant methods.

Adapter contract proposal: eligibility(context), createInstructions(session), normalizeEvidence(raw), verifyProviderEvent(raw, headers), fetchStatus(id) only if supported, normalizeLedger(entry). Manual methods do not claim provider API access. PayPal commercial transactions only, not Friends and Family; verify completed actual merchant credit/order/capture as appropriate, record gross/fee/net/currency/FX, dispute and reversal. Official APIs/webhooks preferred after eligibility and sandbox verification. No automatic withdrawals or payouts in MVP. Record provider terms/approval and official docs links during audit, not assumed by this package.
