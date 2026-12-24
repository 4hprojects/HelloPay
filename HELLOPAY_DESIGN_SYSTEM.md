# HelloPay Design System and Implementation Specification

Version: 1.0 | Status: Proposed implementation baseline | Date: 2026-12-24

## 1. Objective

Build a distinctive payment experience using Heritage Financial Minimalism: restrained, trustworthy, typography-led, mobile-first and accessible. HelloPay Green is reserved for HelloPay within the Hello Ecosystem. This is an internal branding convention, not a claim of legal exclusivity.

This specification governs visual implementation, not changes to payment business rules. The approved payment architecture remains authoritative. No visual mockup has been approved yet.

## 2. Brand tokens

| Token | Value | Role |
|---|---|---|
| brand | #173F35 | Signature HelloPay Green |
| deep | #0D2B23 | Footer, dark surfaces |
| jade | #326354 | Secondary brand |
| gold | #B49A64 | Decorative accent only by default |
| ivory | #F7F5ED | Page background |
| mist | #E7EDE8 | Secondary surface |
| ink | #192B25 | Main text |
| white | #FFFFFF | Content surface |

Green scale: 50 #F0F5F2, 100 #DFEBE4, 200 #C0D7CA, 300 #96BBA9, 400 #689983, 500 #467D67, 600 #326354, 700 #245044, 800 #173F35, 900 #102F27, 950 #081D17.

Use approximately 70% neutral surfaces, 25% brand green, 5% accents as a visual guideline, not a pixel quota. Never substitute generic framework greens for the signature color.

### Reference CSS

```css
:root {
  color-scheme: light;
  --hp-green-50: #F0F5F2;
  --hp-green-100: #DFEBE4;
  --hp-green-200: #C0D7CA;
  --hp-green-300: #96BBA9;
  --hp-green-400: #689983;
  --hp-green-500: #467D67;
  --hp-green-600: #326354;
  --hp-green-700: #245044;
  --hp-green-800: #173F35;
  --hp-green-900: #102F27;
  --hp-green-950: #081D17;
  --hp-brand: var(--hp-green-800);
  --hp-deep: #0D2B23;
  --hp-gold: #B49A64;
  --hp-bg: #F7F5ED;
  --hp-surface: #FFFFFF;
  --hp-muted-surface: #E7EDE8;
  --hp-text: #192B25;
  --hp-muted-text: #52635B;
  --hp-border: #DADFD8;
  --hp-control-border: #718078;
  --hp-action: var(--hp-brand);
  --hp-action-hover: var(--hp-green-700);
  --hp-on-action: #FFFFFF;
  --hp-focus: #2457A7;
  --hp-success: #18794E;
  --hp-pending: #946200;
  --hp-review: #2457A7;
  --hp-error: #B42318;
  --hp-expired: #64748B;
  --hp-unavailable: #6B7280;
  --hp-radius: 6px;
  --hp-space-1: 4px;
  --hp-space-2: 8px;
  --hp-space-3: 12px;
  --hp-space-4: 16px;
  --hp-space-6: 24px;
  --hp-space-8: 32px;
  --hp-space-12: 48px;
  --hp-font-heading: Manrope, system-ui, sans-serif;
  --hp-font-body: 'IBM Plex Sans', system-ui, sans-serif;
  --hp-font-mono: 'IBM Plex Mono', monospace;
}
.hp-button-primary {
  background: var(--hp-action);
  color: var(--hp-on-action);
  border: 1px solid transparent;
  border-radius: var(--hp-radius);
  min-height: 44px;
  padding: 10px 16px;
  font: 500 1rem/1.5 var(--hp-font-body);
}
.hp-button-primary:hover:not(:disabled) { background: var(--hp-action-hover); }
:focus-visible { outline: 3px solid var(--hp-focus); outline-offset: 3px; }
.hp-amount { font-variant-numeric: tabular-nums; }
```

These are baseline tokens. Test every actual foreground/background pair, including hover, focus and dark mode. Gold is not approved for small text on ivory or white. Decorative borders must not be the only visible boundary of controls.

## 3. Typography and layout

Self-host Manrope (headings), IBM Plex Sans (body and amounts), IBM Plex Mono (references) using licensed WOFF2 files with license notices and font-display: swap. Use body 16px/1.5, supporting text 14px/1.5, headings 24–32px, and checkout amount 32–40px. Use tabular numerals and right-align amounts in tables. Preserve currency precision from server values.

Use an 8px spacing grid with 4px subdivisions. Default radius 6px. Use Lucide icons with consistent stroke width, accessible labels for icon-only controls, and no decorative illustrations unless approved. Avoid gradients, glassmorphism, glowing shadows, excessive pills, nested cards, generic AI illustrations and unnecessary animations. Prefer open sections, whitespace, rules and clear hierarchy.

Mobile-first: 16px page gutters, 24px at tablet, 32px desktop. Suggested breakpoints 640, 768 and 1024px. Checkout max width 960px, single column on mobile, two columns where space permits. Admin desktop sidebar approximately 240px; collapse into accessible navigation on small screens. No page-wide horizontal overflow at 320px; tables may use labeled scroll containers.

## 4. Reference checkout wireframe

```text
HelloPay                         Secure payment
------------------------------------------------
Pay HelloRun                     Order summary
Amount due                       Event / order reference
PHP 1,099.00                     Total PHP 1,099.00

Choose payment method            Payment status
[ QR PH ] [ PayPal ]              Awaiting payment

Selected bank
[ Available bank selector ]
[       QR image        ]
[ Copy reference ]

Upload payment proof
[ Choose screenshot ]
[ Submit payment proof ]
------------------------------------------------
Help | Privacy | Terms
```

Illustrative amount and layout only. Actual merchant, amount, methods, bank availability and reference must come from trusted server data. On mobile place order summary and amount before payment method and QR. Preserve QR aspect ratio, quiet zone, original payload and high contrast; never recolor or overlay branding on bank QR images. Provide accessible instructions and a supported alternative when available. Do not claim a payment is verified merely because proof was uploaded.

## 5. Components and states

- Header: simple wordmark, merchant context, help link. No unverified security seals.
- Buttons: solid green primary, outlined secondary, text tertiary, explicit destructive action. Include loading, disabled, hover and focus states. Prevent repeated submissions; server idempotency remains required.
- Inputs: persistent labels, help text, visible boundaries, inline errors linked via aria-describedby. Do not use placeholder as label.
- Method selector: radio semantics, clear selected and unavailable states, explain availability without exposing private bank limits.
- Proof uploader: supported file types and size from server policy, progress, preview, replace/remove, retry and error states. No sensitive proof in logs or public URLs.
- Status badge: text plus icon; verified green, pending amber, review blue, rejected red, expired gray, unavailable gray. Map to actual backend states, never invent a state transition.
- Transaction table: reference, merchant, amount, method, status, timestamp, actions. Pagination, filters, empty/loading/error states; redact sensitive data according to role.
- Dialogs: accessible focus trap, Escape dismissal where safe, return focus, explicit confirmation for verification/rejection.
- Notifications: persistent status for critical outcomes, polite live region for updates, no reliance on transient toast alone.
- Email: simple branded header, readable transaction summary, status and safe support link. No proof attachments or sensitive account data by default.

## 6. Required screen coverage

1. Public landing and merchant handoff, if present in scope.
2. Checkout: method selection, bank selection, QR, proof upload, PayPal handoff.
3. Payment submitted, pending review, verified, rejected, expired and recoverable failure screens.
4. Admin overview, verification queue, transaction detail, bank availability and monthly counter views.
5. Email delivery queue and quota status, audit log and settings, where authorized.
6. Authentication, access denied, not found, maintenance and generic error pages.
7. Transactional email templates and originating-platform status integration surfaces.

Use the existing route and role model. Do not create unnecessary public pages or expose admin controls to customers.

## 7. Preserve approved payment behavior

HelloPay is the centralized payment service for Hello Ecosystem projects such as HelloRun, planned at hellopay.hellodeploy.online. Preserve the approved local QR PH and international PayPal paths. QR proof scanning and intelligent pre-validation assist manual payment-admin verification; they do not independently establish receipt of funds. Show submitted and verified as distinct states.

Preserve the planned PHP 250,000 monthly cap per bank (CIMB and MariBank under evaluation), with backend-enforced availability. The cap is an internal policy, not a verified bank limit. Do not alter counter semantics or concurrency controls in a styling change. Preserve centralized Resend email delivery with the planned 100/day budget and durable deferred queue. Originating platforms must receive verified status independently of email delivery. Provider terms, bank eligibility and production integration readiness are outside this design specification and require separate verification.

## 8. Accessibility and dark mode

Target WCAG 2.2 AA. Normal text contrast >= 4.5:1, large text >= 3:1, meaningful control boundaries and icons >= 3:1 where applicable. Prefer 44px touch targets. Support keyboard navigation, visible unobscured focus, semantic landmarks, skip link, reduced motion, 200% zoom and screen-reader status announcements. Never encode status solely by color. Test QR usability on real devices.

Dark mode is a planned design capability, not permission to ship an untested theme. Use semantic token overrides, not global color inversion. Suggested starting surfaces: background #081D17, surface #102F27, text #F7F5ED, muted text #C0D7CA, action #96BBA9 with ink text. Keep QR panel white. Define and test all semantic status, border, focus and disabled tokens before enabling. Respect system preference and provide persistent user override if implemented.

## 9. Implementation instructions for Codex / Claude Code

Phase 0: inspect repository, current routes, templates, CSS, components, existing screenshots, tests and payment contracts. Record baseline and conflicts. The expected ecosystem stack is Node.js/Express/EJS with vanilla JS and CSS, but repository evidence takes precedence. Do not introduce a new frontend framework solely for styling.

Phase 1: centralize tokens and typography, establish shared layouts and reusable components. Use existing asset pipeline. Preserve existing accessibility and behavior.

Phase 2: implement checkout and all payment states first. Produce desktop and mobile screenshots for review using fictional fixtures, not real customer data.

Phase 3: apply the same system to admin screens, responsive tables, verification dialogs and email templates. Preserve permissions, audit events and API contracts.

Phase 4: run existing tests, add regression and accessibility tests using existing tooling (Playwright/axe if appropriate), validate contrast, keyboard flow, responsive layouts and QR readability. Test 320, 375, 768, 1024 and 1440px viewports. Test success, rejection, expiry, bank unavailable, quota delay, network failure and repeated submit scenarios using sandbox or mocks.

Phase 5: document changed files, design decisions, screenshots, test results, unresolved issues and owner actions. Keep changes reviewable and avoid unrelated refactoring.

Agent authority: make reversible implementation decisions consistent with this specification. Continue unblocked work when owner input is needed and maintain an owner-action list. Do not change financial policies, deploy to production, perform real transactions, expose secrets, or modify live payment data without explicit authorization. Do not claim tests passed unless executed.

## 10. Definition of done

- [ ] Exact signature green is centralized and used consistently.
- [ ] No unauthorized gradients, generic theme substitutions or unnecessary decorative UI.
- [ ] Checkout and admin states are implemented and responsive.
- [ ] QR payload and scan usability are preserved.
- [ ] Payment, permission, notification and quota behavior passes regression tests.
- [ ] Actual color pairings and keyboard flows meet accessibility target.
- [ ] Desktop and mobile screenshots are available for owner review.
- [ ] Dark mode is tested before activation, or explicitly deferred.
- [ ] Existing tests pass, or failures are documented with evidence.
- [ ] Owner receives implementation report and outstanding decisions.

## 11. Owner review and limitations

The signature shade and palette are the proposed baseline from the design discussion. Supporting typography sizes, breakpoints, control borders and dark-mode starting tokens are implementation defaults selected for this specification. No repository audit, rendered mockup, contrast audit or live payment testing has been performed in preparing this document. Validate these during implementation. Final visual approval and any production rollout remain owner decisions.
