# Circle mail templates

HTML email templates used by `src/utils/mail.js`.

## Files

| Path | Purpose |
|------|---------|
| `templates/verify-email.html` | Signup email verification OTP |
| `templates/password-reset.html` | Forgot-password OTP |
| `templates/welcome.html` | Sent after successful email verification |
| `assets/circle_logo.png` | Header wordmark + mark |
| `assets/circle_mark.png` | Footer mark (CID inline) |

Placeholders: `{{OTP_BOXES}}`, `{{EXPIRES_MINUTES}}`, `{{PRIVACY_URL}}`, `{{SUPPORT_URL}}`, `{{APP_URL}}`, `{{YEAR}}`, `{{NAME_SUFFIX}}`.

Logos are attached as CID images (`cid:circle_logo`, `cid:circle_mark`) so they render without a public CDN.

Optional env: `PUBLIC_WEB_URL`, `APP_DEEP_LINK`, `PRIVACY_URL`, `SUPPORT_URL`, plus existing `SMTP_*`.
