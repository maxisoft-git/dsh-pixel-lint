# Security audit — dsh-pixel-lint

**Version audited:** 0.2.0 · **Date:** 2026-11-28 · **Reviewed by:** the read-only
`security-audit` agent preset in DeepSeek Harness.

**Method:** static review of this repository's Host and Client code, manifest, patch and
packaging, followed by the plugin's own smoke tests after every fix. No code was executed
during the audit itself; nothing outside this repository was reviewed: DSH itself,
`node_modules`, and third-party services are out of scope.

## Data flow

The tool captures a page with headless Chrome (an `http(s)` URL, or a local `.html` file inside
the workspace), runs the external `pixel-validator` scripts on the images, and writes the
screenshots and the report to `<workspace>/.dsh/pixel-lint/`. Nothing is uploaded anywhere.


## Findings and fixes

| id | severity | problem | fix |
|---|---|---|---|
| PL-1 | high | `capture.url` accepted any `scheme://`, including `file://`, so a prompt-injected model could render any readable local file into a PNG and read it back, or probe loopback/LAN hosts. | `resolveCaptureTarget()` allows only `http(s)` and local `.html` files that resolve inside the workspace; every other scheme is refused. |
| PL-2 | high | `capture.chrome` executed an arbitrary binary path supplied by the model. | The parameter is gone. The binary comes from the known candidate list, or from `DSH_PIXEL_LINT_CHROME` when the user sets it. |
| PL-3 | medium | `reference`/`implementation` and the JSON check files could name any path on disk, which was then handed to ImageMagick. | Images must be `.png`/`.jpg`/`.webp` real files under 64 MB; the JSON check files must stay inside the workspace. |
| PL-4 | medium | The external validator scripts run through `/bin/bash` with no integrity check. | Documented as a code-execution boundary (they are third-party and unlicensed, so they are never vendored). `DSH_PIXEL_LINT_VALIDATOR_SHA256` pins their hashes and is verified before every run. |
| PL-5 | low | `GET /api/pixel-lint/last?dir=` answered for any directory, an existence oracle. | `dir` must resolve inside the session workspace. |
| PL-6 | low | The route guard accepted requests with no `Origin` and never checked `Host`. | Full fence: loopback peer, `Host` naming this very port on a loopback name, no cross-site fetch context, same-origin `Origin` on writes. |
| PL-7 | low | Captured screenshots can show an authenticated page, and nothing kept them out of git. | The store writes `.gitignore` with `*` on first use. |
| PL-8 | low | A hard kill leaked the temporary Chrome profile. | The profile lives in `tmpdir()` and crash reporting is disabled for the capture. |

## Verified guarantees

- Every capture uses a fresh throwaway Chrome profile (`--user-data-dir` under `tmpdir()`): no cookies, history or extensions of the user, and no writes into `~/Library`.
- No sandbox weakening: no `--no-sandbox`, `--disable-web-security` or `--allow-file-access-from-files`.
- No shell anywhere: `execFile` with argv arrays only.
- The CDP evaluate expression is fixed; model-supplied selector/text are injected with `JSON.stringify`.
- Report writes are atomic (temp + rename) and use fixed file names.

## Residual risk

The numeric comparison itself is carried out by scripts from `jasny/perfect-agent` that carry no
license and are therefore not bundled: you install them yourself and can read them. Pin
`DSH_PIXEL_LINT_VALIDATOR_SHA256` where that matters. Captures stay on disk and may contain
sensitive pages — keep the store out of commits, which the plugin now does for you.
