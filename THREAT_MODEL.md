# Threat Model

This is an honest accounting of what the wallet protects, who it protects
against, what each control buys, and where each control stops. The tone follows
the decision document (`docs/ARCHITECTURE_RESEARCH.md`): OS app-binding raises
the cost of accessing a saved KEK. The password-derived Argon2id KEK protects
stolen wallet envelopes while the attacker lacks that KEK. Whoever obtains
the KEK can decrypt both recovery envelopes without the password.

Runtime baseline: Electron 44, locked to 44.13.3 (Chromium 152.0.7977.169, Node 24.24.0).
The [upgrade review](docs/ELECTRON_44_UPGRADE.md) covers the Electron 43/44
changes against these boundaries.
The [1.4.3 security notes](CHANGELOG.md#143---2026-10-22) distinguish the
included eMudhra mitigation from the confirmed gaps in October Node.js security coverage.

## Assets

| Asset | Where it lives | Sensitivity |
|---|---|---|
| Mnemonic (recovery phrase) | Encrypted at rest; generated or recovered in the signer; shown once in the renderer for a new account's backup, read by import forms or recovered by renderer-side wallet-file decryption, and brokered through main. | Critical: full account recovery. |
| Hex extended seed (51 bytes) | Encrypted at rest; decrypted in the signer for unlock/signing; read by import forms or recovered by renderer-side wallet-file decryption, and brokered through main. | Critical: derives the ML-DSA-87 secret key, can sign any spend. |
| ML-DSA-87 secret key (4896 bytes) | Derived in the signer from the hex seed, per operation, zeroized immediately. | Critical: signs transactions/messages. |
| KEK (256-bit) | Derived from the password via Argon2id; held in the signer session while unlocked; optionally stored in the OS keychain and transits main during provisioning and keychain unlock. | Critical: decrypts both recovery envelopes without the password. |
| User password | Supplied per unlock; never persisted, never logged. | Critical: derives the KEK. |
| Encrypted seed file | `userData` dir, `0600`, AES-256-GCM, salt + KDF params alongside. | Sensitive at rest: an Argon2id-hardened blob. |

## Trust boundaries

Trust runs lowest to highest. Each arrow is a boundary that is sender-validated
and schema-validated.

```
network/dApp -> renderer -> [contextBridge] -> preload -> [IPC] -> main -> [parentPort] -> signer
  (untrusted)  (untrusted)                     (bridge)            (broker)               (key holder)
```

- Renderer is treated as fully untrusted (it renders network content and runs a
  large dependency tree).
- The contextBridge exposes only `QrlWalletApi` (`src/shared/bridge.ts`).
- Main validates every IPC sender (`isTrustedSender`) and parses every argument
  (zod, `.strict()`) before acting (`src/main/ipc.ts`).
- The signer is reachable only from main, over `parentPort`. The renderer has no
  handle to it.

Once an account exists, the signer holds decrypted keys and performs signing.
During account setup, the renderer shows a new account's recovery phrase once
for backup. Import forms read typed recovery phrases and hex seeds, and encrypted
wallet files are decrypted in the renderer or its worker. Main brokers these
secrets between the renderer and the signer. A compromised renderer during setup
or import can recover that account.

### Native language selection

`window.qrlWallet.setLanguage(language)` is the renderer's sole native language
control. `IPC.SET_LANGUAGE` uses the same `isTrustedSender` top-frame gate and
zod argument validation as other wallet IPC calls. The schema accepts exactly
`en`, `de`, `es`, `ru`, and `zh-CN`. A renderer can only select one of five static
catalogs bundled with the application. It cannot inject label text, catalog
paths, placeholders, code, markup or translation URLs.

Desktop-owned unlock and settings windows, custom menu items, and wallet-owned
error and startup notices use these static catalogs. Platform menu roles,
including About and Quit, retain their OS-provided behavior and localization.
Trusted transaction, message, typed-data and Remove wallet confirmations remain
English in every language for now. Language selection leaves their page
boundaries, acceptance limits and approval behavior unchanged. Confirmation translation is deferred
to a separate change after the page-visibility fix.

Before any window opens on each launch, main reads the saved language. If no
choice is saved, main resolves the OS preferred languages (or OS locale), with
English as the fallback. Accepted choices are
persisted as the optional `language` field of `userData/settings.json`. Store
updates are serialized so concurrent language and security-setting writes
preserve each other's fields. The wallet renderer gains no access to auto-lock,
biometric preferences or other settings through this method.

The isolated unlock and settings surfaces receive two validated values from
main: a language code, through their narrow read/subscription bridges, and a
resolved colour theme, `dark` or `light`, which selects one of two bundled
colour sets and nothing else (see
[Native colour theme](#native-colour-theme)). Each surface renders its own
bundled catalog. A live change updates those surfaces and custom menu items
without a reload. Open and arming trusted confirmations stay OS-drawn and in
English and continue under the existing lifecycle and abort checks.

Translation interpolation uses one replacement pass, so data containing
placeholder syntax remains data. External error details retain their original
text. Quanta, QRL, QRL 2.0 and MyQRLWallet remain unchanged.

### Native colour theme

`window.qrlWallet.setTheme(theme)` is the renderer's sole theme control.
`IPC.SET_THEME` uses the same `isTrustedSender` top-frame gate and zod argument
validation as `IPC.SET_LANGUAGE`; the schema accepts exactly `dark`, `light`
and `system`. Main owns the choice: it stores it as the optional `theme` field
of `userData/settings.json` only when the user picks one, reads a missing or
any other stored value as the default (`system`) without touching the other
preferences, sets `nativeTheme.themeSource` to it (`system` is also Electron's
own default), and resolves `system` from the OS appearance.

The wallet preload reads main's `{ theme, resolved }` once per document start
through one synchronous call (`SYNC.GET_THEME`). Main answers it from memory,
behind the same `isTrustedSender` gate, with `null` for any other sender, and
the preload exposes only the validated, frozen result as
`window.qrlWallet.theme`; later changes arrive through `onThemeChanged`. The
unlock window and the settings view take the resolved value from a
creation-time argument, a sender-gated pull (`unlock:getTheme`,
`settings:getTheme`) and main's push. Their preloads accept `dark` or `light`
only and set one attribute on `<html>` that selects one of two bundled colour
sets. Nothing is exposed to those pages.

Apart from main's own wallet records (the accounts on disk and the active one,
which the renderer changes only through the sender-gated, schema-checked
wallet calls), exactly two values the renderer selects reach the unlock window
and the settings view, and main validates both as enums: the language code,
which selects one of the bundled text catalogs (see
[Native language selection](#native-language-selection)), and the theme, which
selects one of the two bundled colour sets. The trusted
confirmations stay OS-drawn and in English: the language choice leaves their
text unchanged, and the theme reaches them only as the operating system
appearance described below. Appearance and language never establish
authenticity.

Through `nativeTheme.themeSource` the choice also selects the light or dark
appearance the operating system gives the app's window frames, menus and
OS-drawn dialogs, the trusted confirmations included, where the platform
applies the app's appearance to them. Their text, pages, buttons, default
button and arming delay are unchanged. A compromised renderer can therefore
switch the unlock window, the settings view and those OS-drawn parts between
the two appearances. Appearance never establishes authenticity; see the unlock
phishing limit below.

## Attacker model and what each control buys (and its limits)

### A. Same-user malware / infostealer (no code injection)

Other code running as the same OS user, reading files and calling OS APIs, but
not injecting into our signed process.

- Control: encrypted seed at rest. AES-256-GCM under an Argon2id-derived KEK
  (`KDF_DEFAULTS`: Argon2id, 256 MiB, t=3; `src/shared/constants.ts`,
  `src/signer/kdf.ts`, `src/signer/aead.ts`). File is `0600`
  (`src/main/seedFile.ts`). The wallet store, logs and safeStorage
  directories are created at `0700`, and the log and safeStorage files at
  `0600` (`src/main/seedFile.ts`, `src/main/log.ts`,
  `src/keyvault/safeStorageVault.ts`). A mode is set only when its directory
  or file is created, so an existing install keeps its earlier modes until
  then. Windows ignores these modes. On every unlock the signer derives the
  deployed `Q` + 128 address from the authenticated seed and rejects an
  envelope whose plaintext address metadata names a different account
  (`src/signer/session.ts`).
- Buys: stealing the file without the KEK leaves a password-guessing attack
  subject to Argon2id's memory and time cost.
- Limit: a weak password is crackable offline once the file is exfiltrated.
  Recovering the KEK bypasses password guessing and decrypts both recovery
  envelopes directly. `calibrate:kdf` measures the password-guessing cost;
  its parameters must be frozen near 500 ms on target hardware.

- Control: OS app-binding of the KEK as defense-in-depth.
  - macOS `MacKeychainVault` (`src/keyvault/macKeychainVault.ts`): KEK stored
    with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, an ACL bound to our
    Designated Requirement (Team ID + cdhash, automatic for the signed app), and
    `kSecAccessControlUserPresence` (Touch ID / passcode).
  - Windows/Linux `SafeStorageVault` (`src/keyvault/safeStorageVault.ts`): DPAPI
    / login-keychain / libsecret wrap, off by default
    (`QRL_ALLOW_SAFESTORAGE=1`, `src/main/index.ts`).
- Buys: on macOS, a same-user infostealer that does not inject into our signed
  binary cannot export the KEK, and user-presence forces an interactive Touch ID
  prompt. This is where app-binding genuinely pulls its weight.
- Limits, stated honestly:
  - The OS keychain protects access to the saved KEK according to its platform
    policy. It provides no additional password barrier after the KEK is
    recovered, including through same-context code execution or main-process
    memory access during provisioning or keychain unlock.
  - (c) Linux libsecret has NO per-application access control (CVE-2018-19358,
    ruled a desktop design problem, not a bug): any app can read any secret while
    the keyring is unlocked. So the default vault on Linux (and Windows, unless
    opted in) is `NullVault` (`src/keyvault/nullVault.ts`, selected by
    `src/keyvault/factory.ts`): the user types the password on every unlock and
    no KEK is stored. We do not lean on libsecret for anti-exfiltration.
  - (d) macOS user-presence and DR binding only work reliably in a properly
    code-signed + notarized build. `MacKeychainVault.isAvailable()` returns false
    in unsigned/dev runs (`signed: app.isPackaged`), so the app falls back to
    password-only unlock there.

### B. Renderer remote code execution (renderer RCE)

A malicious page or injected script achieves arbitrary code execution inside the
renderer (the failure class behind the competitor-wallet RCE that motivated this
design).

- Control: the renderer has no Node, is sandboxed, and reaches native wallet
  operations through `QrlWalletApi`. Ordinary desktop unlock and signing
  decrypt keys in the signer. Containment is the full hardening
  checklist (`SECURITY.md`): `contextIsolation`, `sandbox`,
  `nodeIntegration: false`, CSP with no document-script `unsafe-inline` or JS
  `unsafe-eval`, IPC sender + schema validation, navigation lockdown, fuses,
  and ASAR integrity enforcement on macOS and Windows. Linux runs modified
  JavaScript inside the ASAR with the release fuses enabled.
- Buys: a fully compromised renderer can request a signature, but only over a
  specific payload that the user must approve in the main-drawn confirmation
  modal (`src/main/confirm.ts`). The two renderer-reachable DESTRUCTIVE
  primitives are gated the same way: signing and wallet removal
  (`REMOVE_WALLET`) each require a main-drawn confirmation (`confirmSignature` /
  `confirmRemoveWallet`, `src/main/confirm.ts`), so a compromised renderer can
  neither sign nor irreversibly wipe the encrypted seed without a trusted prompt
  it cannot draw over. The genuine unlock password input stays isolated in a
  separate main-owned native window (`src/unlock/`, `src/main/unlockWindow.ts`).
  The wallet renderer cannot read that window's DOM or keystrokes and has no
  direct signer handle or unrestricted filesystem API.
- Setup/import limit: the renderer shows a new account's recovery phrase once
  for backup, reads typed recovery phrases and hex seeds, and decrypts encrypted
  wallet files in the renderer or its worker. Main brokers these secrets to or
  from the signer. A compromised renderer during setup or import can recover
  that account.
- CSP limit: `img-src 'self' data: https://<SERVER_HOST>` restricts artwork to
  bundled/data images and the configured backend, including its IPFS gateway.
  The pinned renderer has no executable public IPFS fallback or explorer-host
  image dependency. Artwork from other hosts uses the existing placeholder,
  including in the Add NFT picker. `worker-src 'self'` permits the
  bundled workers (wallet crypto, and the file fingerprint of the Proof page)
  and blocks generated blob workers. Other directives
  retain their values. Allowed backend/RPC/explorer/relay URLs can still carry
  secrets in requests, including CSS image requests to allowed destinations.
  Automatic DNS prefetch is disabled by header/meta; explicit DNS/preconnect
  hints remain a residual risk. WebRTC's direct UDP path is restricted with
  `disable_non_proxied_udp`; TCP/proxy paths remain. Denied media permissions
  do not gate WebRTC data channels. Navigation and window-open handlers block
  new Electron documents, but allowed external URLs can send data through the
  OS browser, including their paths, queries, subdomains and redirects. The
  CSP supplies no general exfiltration guarantee. See the
  [channel review](SECURITY.md#remaining-outbound-channels) and
  [Xvfb request inventory](docs/RENDERER_CSP_INVENTORY.md).
- Unlock phishing limit: compromised wallet code can draw a lookalike password
  prompt inside the wallet window and read what is typed there. The genuine
  prompt is the separate native window titled `Unlock MyQRLWallet` (localized
  in the other supported languages), which the wallet window cannot draw into.
  A matching title or appearance alone cannot establish authenticity: other
  software on the computer can imitate both, and since 1.4.11 the wallet
  renderer chooses the unlock window's colour set (dark or light), so its
  colours carry no authenticity either. Main hides the wallet window while
  locked. Every transaction and signature still requires approval in the native
  confirmation window, so a captured password alone authorizes no transaction
  or signature.
  Version 1.4.6 showed a personal phrase in the unlock window; 1.4.7 removed it
  because it looked like recovery words and confused users.
- Limit: the renderer can still ask for signatures. The trusted confirmation
  modal is the backstop. If the user blindly approves a malicious payload, the
  signature is produced. Also, context isolation can be defeated by an unpatched
  V8 type-confusion bug (the "V8 patch gap"), so keeping Electron/Chromium
  current is itself a control.

### C. Evil dApp payload

A connected dApp sends a crafted signing request hoping the wallet signs
something the user did not intend.

- Control: all signing requests are zod-validated discriminated unions
  (`SignatureRequestSchema`, `src/shared/schemas.ts`), bounded in size, and
  routed through the trusted main-drawn confirmation modal before signing.
  Domain-separation context tags (`SCHEME.TAG_MSG` / `TAG_TYPED`) byte-match the
  wallet/SDK so a message signature cannot be repurposed as a transaction
  signature.
- Buys: malformed/oversized inputs are rejected at the boundary; the user sees
  what is being signed in a context the dApp cannot draw over.

#### Trusted dialog layout

Main wraps every confirmation detail line, including transaction and
wallet-removal reviews, at `DETAIL_LINE_COLUMNS = 48`
(`src/main/confirmSummary.ts`). The conservative glyph-width model is calibrated
against DejaVu Sans, the default GTK sans font in the review environment.
All 95 printable ASCII advances were checked against DejaVu Sans 2.37's `hmtx`
metrics at 2048 units per em.
The characters above 0.8 em count as two columns: `#`, `%`, `+`, `<`, `=`, `>`,
`@`, `M`, `W`, `^`, `m`, `w` and `~`. `O`, `Q`, `G`, `D`, `H`, `N`, `U` and `&`
also count as two columns because hinting can round their advances past a
single column. Non-ASCII BMP code points count as two columns, with three columns
for entries in the calibrated width table. Every code point above U+FFFF
counts as three columns, covering native six-digit hex fallback boxes when a
usable font is missing. The width table contains the 96 code points whose
DejaVu Sans advance exceeds 1.27 em, derived with fontTools from
`DejaVuSans.ttf` 2.37's Unicode cmap and `hmtx` metrics. U+20A7 and U+20AF
meet this cutoff at exactly two digit widths
(1.27246 em); the other 94 exceed two digit widths. Main's leading U+200E
LEFT-TO-RIGHT MARK has zero width.
Known ultra-wide glyphs use atomic visible `\u{...}` escapes: U+2E3A-U+2E3B
(two- and three-em dashes), U+FDFA-U+FDFD (Arabic ligatures), and
U+12000-U+1254F (Cuneiform blocks). Escaped characters use the width of their
visible escape text.

Residual risk: rows made of unusually wide glyphs can still wrap in some fonts.
The wrapped overflow then shows without a main-written marker and can resemble
dialog chrome. Native font metrics and scaling vary by platform. The native
bold page label and approval flow are unaffected.

Trusted text continues with a plain four-space indent and breaks at word
boundaries where possible. This includes static headings and notes, field
labels, the main-verified signer account (`Account:` or transaction `From:`),
the wallet-removal account, wallet-renderer provenance, and numbers formatted
by main such as transaction amounts, fees, gas limits and chain IDs.

Rows containing dApp or renderer text begin with a main-written U+200E followed
by a fixed app-owned label; typed-data fields use `message.` and their path/type
prefix. Their continuations begin with U+200E followed by `    | `. This includes
origin name, URL and channel values, typed-data metadata, paths and values
(including addresses and integers), and transaction recipient and data. Callers
select the source when formatting each row, before page assembly and budget accounting. Plain
continuations contain only trusted text. Message body rows use U+200E followed
by `| ` on every line. The mark gives each paragraph a left-to-right direction,
keeping the marker on the left even when its text begins with Hebrew or Arabic.
U+200E supplied by the dApp is escaped. The pipe identifies dApp or renderer text
on every main-wrapped continuation and message body row.

The wrapper preserves complete escape sequences, code points and boundary
spaces. Full addresses and long path/type prefixes retain their row's
continuation style. Code-side wrapping keeps each main-created continuation
visibly attached to its source row, subject to the native-wrapping residual
risk above.

The only page indicator is in the native bold `message` field:
`Request N, page k of n` for multi-page reviews, or `Request N` for one page.
The detail field has no app-generated page counter. A forged counter inside
dApp text stays in the detail field and cannot reach the bold label, including
when the toolkit adds a continuation.

#### Transaction pages and qualified visibility

Main sizes transaction reviews from
`screen.getDisplayMatching(parent.getBounds()).workArea` in DIP. Display scale
factors are never multiplied into this budget, and runtime reads no OS font
settings. The fixed geometry comes from GTK 3 on Xvfb with DejaVu Sans:

| Font / text scale | Detail line | Bold heading line | Chrome |
|---|---:|---:|---:|
| 12 pt / 100% | 19 px | 23 px | 76 px |
| 10 pt / 125% | 20 px | 24 px | 76 px |
| 12 pt / 125% (budget) | 24 px | 29 px | 76 px |

The vertical margin is 48 DIP, two worst-case detail lines, reserved for native
layout and placement slack. Heading width uses 20 DIP per existing display
column, with 96 DIP reserved horizontally for padding and placement. The fixed
width is `min(46, max(24, floor((workArea.width - 96) / 20)))` columns: 46 in both
qualified work areas. The cap uses the qualified 1024-wide budget because GTK
adds word wraps to wider explicit lines even when the work area could fit them.
Overwide `Send {amount}?` and `Max cost {max cost}.` headings gain line
breaks between existing characters. Every digit, space and punctuation mark is
retained, with no truncation or rounding; headings within the budget remain
byte-identical to 1.4.3.

For `h` wrapped heading lines, every page's body allowance is
`max(4, floor((workArea.height - 76 - 48 - 29 * (h + 1)) / 24) - 3)`.
The extra heading line is the main-owned request/page label. The final three
detail lines reserve the blank separator and the complete wrapped approval
note. An ordinary two-line heading allows 20 body lines at 1024x768 and 18 at
1280x720. Longer headings reduce the allowance on every page. The four-body-line
floor leaves room for a continuation label and three original lines. If that
floor or the heading-width floor cannot fit a tiny work area, the native dialog
is shown anyway, as in 1.4.3.

One-page preservation is defined against this conservative allowance: a
transaction whose original heading and complete body fit retains its 1.4.3
summary, rows, text, buttons, `defaultId` and `cancelId`. Longer reviews paginate
even when a smaller font could show the original on one page. Rows that fit a
whole page stay complete. Only a taller row splits between its existing wrapped
lines, and each continuation page starts with that row's main-owned label plus
` (continued)`. Removing those labels and concatenating pages recovers every
1.4.3 detail line byte for byte, in order. The origin block stays last in that
order and ends on the final page. Transactions have no page cap and gain no
display-size rejection path. Message and typed-data summaries retain their
existing budgets, text and rejection limits.

The qualified guarantee covers **every transaction page of the regression
corpus on Linux GTK 3, Xvfb work areas 1024x768 and 1280x720, DejaVu Sans 8 to
12 pt at 100% and 125% text**: all lines and both buttons are visible inside the
work area, horizontally and vertically. The corpus includes the 80-digit
heading, invisible-character URL, gas warning and `40 18 1 0` fixtures, plus a
short transaction within the allowance. The native sweep inspects each live
GTK/Pango line allocation and both button rectangles. This is a bounded corpus
qualification. Outside that band, including larger fonts, higher text scaling,
smaller work areas and unqualified Windows/macOS native geometry, a page can
still overflow as in 1.4.3; its buttons then leave the screen and Enter cancels.
An app-drawn confirmation window is the proposed long-term fix, with the owner
decision pending.

Pages before the last offer `Next` and `Cancel`; only the last offers
`Cancel` and `Approve & sign`. Cancel remains both the default and Escape target.
The shared one-at-a-time gate and 1000 ms arming delay are unchanged. A display
metrics/topology change or moving the parent to another display aborts the open
review or its arming timer, including a racing approval. Continuing requires a
fresh review. Existing lock, navigation, renderer and signer aborts still apply.

#### Message signatures

Main presents the complete message from the validated request in sequential
trusted native dialogs (`src/main/confirmSummary.ts`, `src/main/confirm.ts`).
Every byte appears exactly once across the message bodies, in order. Valid
UTF-8 uses `Message (text, N bytes):` and a dedicated message escaper. Double
quotes stay literal so JSON is readable; backslashes become `\\`. Controls,
invisible characters and bidirectional marks use the visible escapes described
below, as do the known ultra-wide glyphs. Removing only the main-written leading
direction mark and body gutter, then decoding those escapes, recovers the exact
signed UTF-8 bytes. A leading UTF-8 BOM is retained and escaped. Every
main-wrapped text and hex body row begins
with U+200E and the fixed ASCII gutter `| `, including the final row and rows
containing only spaces. Main's markers keep dApp-chosen account labels, page
counters, headings and approval instructions visibly inside those rows. Space
padding, including Unicode space separators, retains the gutter on each
main-wrapped row. An empty message shows U+200E followed by `| (empty message)`.
Toolkit-created continuations carry the residual risk described above.
The gutter uses two of the 48 display columns, leaving 46 for content. Text
wraps with complete escape sequences and Unicode code points. Invalid UTF-8
uses `Message (hex, N bytes):` and hexadecimal rows of up to 46 hex characters
(23 complete bytes).

Every page repeats the full grouped account, unverified dApp origin block
(or wallet-renderer provenance) and byte count. The bold label carries the
request number and page indicator. The existing 30-line budget counts explicit
detail lines, including blank lines, metadata continuations and the wrapped
approval note. Preparation
stops at the 10-page cap; an oversized review fails with
`message too long to review in the trusted dialog` before a dialog opens or
the signer is called. Pages before the last offer `Next` and `Cancel`.
Only the final page offers `Approve & sign`, with Cancel as the default.
Cancelling a page rejects the entire request. The shared confirmation gate
also applies its request numbering, arming delay and lifecycle aborts.

#### Typed-data signatures

`qrl_signTypedData` uses the web wallet and Connect SDK's QRL-SIGN-TYPED v1/v2
encoding. A reachable address field (including arrays and the domain's
`verifyingContract`) selects v2 for the whole payload: 64-byte slots for atomic
values, matching the QRVM word size. Address-free payloads use v1's 32-byte
slots. Both schemes use 64-byte SHAKE256 type, struct, array and dynamic-value
hashes. The scheme tag binds both the final digest and the ML-DSA-87 context.

- **What the user sees:** main computes the trusted dialog from the validated
  request (`src/main/confirmSummary.ts`). It shows the requested account,
  dApp provenance, full scheme tag, domain name/version/chainId/verifyingContract
  and salt, primary type, and message values labelled with types and nested
  paths or array indices. Addresses retain every character in eight-character
  groups. Strings are quoted. Unicode controls, format characters, private-use
  and unassigned code points, line/paragraph separators, default-ignorable
  code points (including tags, variation selectors and Hangul fillers), and
  braille blank are escaped in domain/message text and dApp names/URLs.
  Known ultra-wide glyphs from the ranges listed above are also escaped.
  Escaped supplementary code points and known ultra-wide glyphs use visible `\u{...}`
  escapes. Other punctuation supplied by a dApp is preserved. Review uses
  sequential OS-native `dialog.showMessageBox` pages. Every page's native
  message header includes
  `Request N`, plus `page k of n` when there are multiple pages, in its bold
  label. The request number comes from a main-process counter shared by signing
  and wallet removal. It increases for each accepted confirmation request, remains
  the same across its pages, and survives locks and renderer reloads during the
  main-process lifetime. dApps cannot choose this number. The detail starts with
  the unverified dApp
  name/URL (or wallet-renderer provenance), full grouped account, scheme,
  and a `Signing:` row with the primary type and a bounded domain-name preview.
  Page one also shows the full domain block, primary type, wallet chain ID
  and all chain warnings. Oversized mandatory metadata rejects
  before any dialog opens.
  Each page, including the approval note, has a budget of 30 explicit lines at
  `DETAIL_LINE_COLUMNS` (48 display columns). Both continuation styles, word
  boundaries, unbroken tokens and blank lines consume that budget; wide ASCII
  glyphs and non-ASCII code points use the two- and three-column classes above,
  except main's zero-width leading U+200E. The budget covers main-wrapped lines;
  unusually wide fonts or glyphs can add toolkit-created continuations as
  described above.
  This leaves room for native dialog controls within roughly 700 logical
  pixels at common desktop font sizes. Exact height depends on OS font metrics
  and scaling. Every message row appears once, in order, and stays on one page.
  Each `Message fields:` heading stays on the same page as its first complete
  row. When that row cannot fit on page one, the heading moves with it to the
  next page, leaving the mandatory metadata on page one.
  All addresses and integers are shown in full. Labels over 80 characters
  elide the middle of the path, preserve the complete leaf name and array
  indices, and include a unique row number to distinguish hidden ancestors.
  A long leaf with many indices can exceed the label target and still counts
  toward the page budget.
  String/byte previews use a 64-character budget including an ellipsis and
  the original character/byte length. Preview truncation and wrapping preserve
  complete escape sequences and code points. Formatting escapes only bounded input
  prefixes; full metadata is size-checked before escaping. Preview tails still
  participate in the signature. Rows are generated lazily and preparation
  stops when an eleventh page would be required. Such requests fail closed
  with a desktop review-size error before any dialog is shown.
  QuantaVault requests add a main-computed decoded block before all raw message
  rows (`src/main/confirmVault.ts`, `src/shared/quantaVault*.ts`). Recognition
  requires the exact four-field QRLDomain schema and domain keys, name
  `QuantaVault`, version `1`, and ordered field identities for VaultTx,
  VaultMessage or VaultApproval. VaultApproval requires exactly QRLDomain,
  VaultApproval and VaultTx in its types map. A QuantaVault-named mismatch
  receives a warning and the raw review. Every decoded value, including an
  address, amount, operation, selector, date, role or batch entry, uses a fixed
  `Vault` label and the dApp U+200E/pipe continuation style. Only static labels
  and warnings are trusted text. No RPC lookup, QNS name or renderer-supplied
  token metadata contributes to this block. All decoded addresses use full
  QIP-55 checksum case through the shared public-address helper; ABI decoding
  retains canonical lowercase addresses for protocol parity. Amounts use base
  units. The approve and transferFrom selectors identify either a QRC-20 amount
  or an NFT token ID. A trusted note states that decoding assumes a genuine QuantaVault
  at verifyingContract, which main cannot verify.
  The decoder uses precomputed selectors, 64-byte QRVM words and complete
  canonical ABI validation. It explains vault administration, module execution,
  simulation, opaque approvals, token calls, ownership and timelocks, expanding
  one level of enclosed calls. Unknown and deeper calldata warnings explain the
  first-byte preview and require full calldata verification in the QuantaVault
  app before approval. Single-child and batch arguments represented by expanded
  entries appear once. Zero-address MultiSend destinations show the effective
  executing contract and a note about the original zero target. DelegateCall
  uses verifyingContract for VaultTx and the outer vault for VaultApproval.
  The block names both vaults for VaultApproval and flags DelegateCall, opaque
  64-byte messages, security changes including updateDelay, grantRole to the
  zero address, invalid operations separately from invalid calldata, and
  maximum QRC-20 allowances with the token-standard qualification. It shows
  nonce and validUntil with date-range, maximum, 30-day and already-expired
  warnings. Expiry uses the device clock and explains that the vault rejects an
  expired request. A nonzero txGas warning stays with its decoded row: a failed
  inner call can complete and spend the nonce, and anyone executing can force
  that failure when txGas is below what the call needs. These warnings preserve
  approval availability and the refund refusal below.
  Each child entry stays together on one page. Decoded and raw rows share the
  existing 30-line and 10-page budgets and the same bounded byte-preview helper.
  If the combined review exceeds ten pages, or an entire entry cannot fit on
  one page, only child entry groups collapse to one explicit entry-count and
  child-DelegateCall-count row. All top-level rows and every warning remain,
  including approval kind, vault identities, destination, value, operation,
  method, nonce, validUntil and txGas. The top-level operation has its own row.
  Requests without children have no entry count. The reduced view is built
  only after pagination overflows; already-generated raw rows are reused. Raw
  message rows retain their order, complete row boundaries and bounded value
  previews. If the reduced review also exceeds the cap, preparation fails
  before any dialog opens.
  Vault pages therefore keep the typed-data native envelope.
  `test:native:confirm -- --vault` shows every line and both buttons of the vault
  corpus on Linux GTK 3 under Xvfb at 1024x768 and 1280x720, DejaVu Sans 8 to
  12 pt at 100% text and 8 to 9 pt at 125% text. Larger text can move a full
  page's last lines and both buttons below the work area, as for any 30-line
  typed-data page; Enter then cancels.
  Main's `signWithConfirmation` rejects every recognized VaultTx or nested
  VaultApproval tx with nonzero baseGas, gasPrice, gasToken or refundReceiver
  before calling confirm. The layout rejects these requests as a second check.
  The signer retains generic structural re-validation and typed-data signing.
  Pages before the last offer `Next` and `Cancel`. Only the last offers
  `Cancel` at index 0 and `Approve & sign` at index 1; a single-page request
  uses the same order. Cancel is the default and Escape cancels on every page.
  Cancelling at any point rejects the entire request, and the signer is called
  only after the last page is approved.
  Signing and wallet removal allow one open or arming confirmation at a time.
  Concurrent requests fail visibly with `another confirmation is already open`;
  there is no queue of waiting confirmations. A shared monotonic clock enforces
  `ARM_DELAY_MS = 1000`: no confirmation dialog opens sooner than this delay
  after the request arrived or after the previous dialog closed, whichever
  happened later. This covers the first page after idle, subsequent pages and
  later requests. Approval, cancellation, abort and native-dialog errors all
  start the delay from dialog closure. During each arming interval, a second
  click has no confirmation page to act on. Native message boxes cannot ignore
  early input once open, so sustained clicking at a fixed spot is out of scope.
  Main checks the abort signal again after waiting and immediately before
  opening each page.
  Main-frame navigation or reload (`did-start-navigation`, `did-navigate`) and
  renderer crashes (`render-process-gone`) abort an open dialog or its arming
  timer and reject through the existing failure path. A stale confirmation
  cannot open its next page after these events. Subframe and same-document
  navigation preserve the current request. Lock, autolock and signer exit also
  abort the open or arming confirmation; continuing requires a fresh request.
- **What main trusts:** the IPC sender check, strict request schema, and its
  own pinned network identity. That identity is the row of the network table
  (`src/main/config.ts` `NETWORKS`) chosen by `QRL_NETWORK_PROFILE` when the app
  is built: `testnet` pins chain ID 32382 (the QRL v2.0 RC1 Testnet) and its
  genesis hash; `mainnet` pins nothing yet, so a mainnet build stops at build
  time and a main process built for it exits before it creates a data
  directory or makes an RPC call.
  The profile is a build-time constant that the launch environment cannot
  change, and each profile keeps its own `userData` directory (`v3-private`,
  `v3-mainnet`). The domain chain ID is compared numerically
  with the `Wallet network chainId` and a mismatch raises a warning. A domain
  without a chain ID warns that the signature is not bound to a chain and can
  be replayed on other chains. The requested domain is preserved in the
  signature. Main's domain comparison uses its configured chain ID. Before
  either message or typed-data signing reaches main, the bundled renderer calls
  `assertNetworkReady`, which checks `qrl_chainId` and genesis over RPC and
  refuses signing while RPC is unavailable. This also applies to typed data
  without a domain chain ID. A domain chain ID additionally makes approval wait
  for a successful RPC lookup and comparison with the wallet chain; a mismatch
  is shown as a warning. The signer's cryptographic operation uses supplied
  network data, so a direct signer unit test bypasses these UI prerequisites.
  dApp name, URL and channel remain
  explicitly unverified renderer-supplied metadata. Main
  authenticates neither domain ownership nor contract behavior. Renderer
  display text, precomputed digests and scheme choices are rejected as extra
  request fields.
- **Input limits:** the same deterministic limits as the web wallet apply
  before hashing: 32 struct types, 32 fields per type, 256 declared fields,
  type-graph depth 12, array-type nesting 12, 256 elements per array, 2048
  encoded values (including containers), and value depth 24. Identifiers are
  at most 64 characters; field types at most 128. The field-type cap runs
  before dependency traversal, and removing array suffixes uses a linear
  scan. Diagnostics echo at most a 64-character prefix of unbounded input.
  The typed-data IPC arm also caps aggregate JSON-equivalent size at 256 MiB
  before semantic validation, counting escaped UTF-8 text and hex expansion
  without allocating a complete serialization. The allowed 2048 values at
  16 KiB each need at most 192 MiB with six-byte JSON escapes; declarations,
  keys and delimiters keep the conservative maximum below 193 MiB. This cap
  preserves every payload allowed by the semantic limits. Aggregate traversal
  also bounds raw nesting at 64 levels and node visits at 2851 (the encoded
  value budget plus type-map metadata), covering valid payloads while bounding
  work on wide or repeatedly shared malformed trees. Strings and dynamic bytes
  are at most 16 KiB each, including UTF-8 expansion. Integer strings are
  at most 80 characters; numbers must be safe integers. Signed and unsigned
  widths are multiples of eight from 8 to 256 and values must fit that width.
  Fixed bytes have exact lengths from 1 to 32. Missing, unknown, duplicate,
  unsafe, cyclic, unreachable and reserved-shadowing declarations fail closed.
  `QRLDomain` requires `name` and fixes each optional domain field's type.
- **Signer boundary:** `src/shared/typedData.ts` validates structure and bounds,
  and the private signer protocol re-runs the schema. Main checks QIP-55
  address casing before confirmation through the same public checksum helper
  used by the signer. Uniform-case bodies are accepted; mixed-case bodies must
  match the checksum. The helper imports only public SHAKE256 hashing and
  address-shape logic; it also derives public Ledger addresses from public keys.
  The crypto import lint fence includes package subpaths
  and allows only `@noble/hashes/sha3.js` in `src/shared/addressCase.ts` outside
  the signer and test scopes. Key derivation and signing remain isolated. The
  signer validates and hashes the complete payload and selects its scheme before
  `signRequest` enters `session.withSeed` to decrypt the seed and sign. Signing
  requires an unlocked session and `assertSessionSigner` must match the request
  account. Wallet secret-key buffers are wiped in `finally`. Main's response
  parser also binds the returned account, request kind and scheme. Production
  uses hedged ML-DSA-87 signing; deterministic mode is confined to direct test
  calls and has no IPC field.

These signatures attest to the encoded data. Contract authorization, expiry,
nonce consumption and replay policies remain the responsibility of the dApp
verifier. Approval can authorize a malicious request; the dialog cannot infer
application intent or authenticate a claimed dApp origin.

**dApp-supplied gas limits.** `BuildTransactionRequest.gas` lets a dApp ask for
a gas limit above the wallet's own estimate, which contract settlement flows
need (QuantaSwap's HTLCv3 claim asks for `estimateGas + 250000`, and a
settlement that runs out of gas defers the payout into a credit).

- Control: the field is a canonical positive decimal string capped at 18 digits
  (`GasLimitSchema`, `src/shared/schemas.ts`), so there is exactly one spelling
  of any limit and no second rendering of the same number can be shown. The
  builder uses `max(request, its own buffered estimate)` and refuses a request
  above the latest block's gas limit (`resolveGasLimit`, `src/main/rpc.ts`).
  `REQUEST_SIGNATURE` re-checks the block gas limit next to the chain id, so the
  bound holds for every signature, including a transaction the renderer
  assembled itself. The trusted confirm window names the limit's source ("set by
  the dApp; wallet estimate N"), warns when the request exceeds
  `max(4x estimate, estimate + 1,000,000)`, prices the worst case as gas limit x
  maxFeePerGas, and repeats the max cost on its own line of the bold message
  (`Send 1 Quanta?` then `Max cost ... Quanta.`), because for a zero-value
  contract call the fee is the whole cost. The explicit line break keeps the
  toolkit from wrapping the label for ordinary amounts. Longer headings use the
  explicit character-boundary wrapping and per-page height budget above.
- Buys: the fee the user approves is computed from the gas limit that will be
  signed, and an inflated limit is visible and priced before approval. Unused
  gas is refunded; a call that fails out of gas or burns gas can consume the
  whole limit, so the max fee shown is a reachable worst case.
- Limit: the gas limit is renderer-supplied like the rest of the transaction.
  Main's own build record (`src/main/buildRecords.ts`, bounded FIFO with a
  10-minute TTL) is what lets the dialog attribute the limit; on a miss the
  dialog states plainly that the fee fields were not assembled by this wallet,
  and flags a limit claiming more than a tenth of a block. A dApp can still ask
  for a limit inside the warning allowance, so the user remains the decision
  point.

**Node-supplied fees.** Main prices every transaction from two node reads:
the suggested tip (`qrl_maxPriorityFeePerGas`, scaled 1.0x / 1.5x / 2.0x by
fee level) and the latest block's `baseFeePerGas`, with
`maxFeePerGas = 2 x baseFee + tip` (`quoteFees` / `marketFees`,
`src/main/rpc.ts`). When either read fails or is not an RPC quantity, it falls
back to the `qrl_gasPrice` tiers, and to 1 gwei when that read fails too; each
fallback logs a warning.

- Control: both values must be `0x` quantities; the IPC schema caps every
  decimal amount at 80 digits; the trusted confirm window prices the worst
  case as gas limit x maxFeePerGas, shows the priority fee next to it, and
  repeats the max cost on its own line of the bold message.
- Buys: the 2x base-fee headroom keeps a transaction includable through
  several full blocks of base-fee rises; unused headroom is refunded.
- Control: main lowers the suggested tip before it applies the fee level, to
  half of the larger of 20 x base fee and 50 Gplanck, and never above 500
  Gplanck (`capSuggestedTip`, `src/main/rpc.ts`), so one sender with a large
  tip on a quiet chain cannot make every build fail. The `qrl_gasPrice`
  fallback caps its tip the same way, at 25 Gplanck. The cap only lowers.
- Control: main refuses a fee quote of its own above the web wallet's ceilings
  (`feeQuoteViolation`, `src/main/rpc.ts`): a tip above 20 x base fee or 50
  Gplanck, whichever is larger; a max fee above 10 x base fee plus that tip
  allowance; and, whatever the base fee, a tip above 1,000 Gplanck or a max
  fee above 10,000 Gplanck. The `qrl_gasPrice` fallback reports no base fee,
  so only the two absolute ceilings apply to it here. With the cap above, a
  refusal means a base fee or gas price beyond the ceilings. It stops the
  build with `FeeQuoteOutOfPolicyError` and no fallback quote. There is no
  override: no setting, variable or request field lifts a ceiling.
- Limit: the RPC endpoint is trusted for fee levels inside those ceilings, as
  it was for `qrl_gasPrice` before. A hostile or broken endpoint can still
  inflate the tip, which is paid in full, and the base fee, which inflates the
  cap, up to the ceilings. The ceilings apply to the fees main quotes. Fee
  fields the renderer sends back for signing are checked against the IPC
  schema and for a tip no larger than the max fee
  (`src/main/signatureRequest.ts`); no ceiling applies to them. In both
  cases the priced max cost in the confirm window is the control, so the user
  remains the decision point.

**`window.qrlWallet.features` is a compatibility hint.** It tells a renderer
which optional request fields this shell's schemas understand, so a newer
renderer can omit a field an older shell would reject. The control stays where
it was: every value the hint describes is zod-validated at the IPC boundary, so
a renderer that ignores or forges the hint gains nothing. The schema decides.

**`window.qrlWallet.network` is compatibility metadata.** It names the network
the build was made for, in the shape of the mobile app's capability record:
`networkProfile` (`v3-private` on testnet, `v3-mainnet` on mainnet), the hex
`chainId` and the `genesisHash`. A renderer can use it to check that it was
bundled for the same network. It is a build-time constant from the same table
main enforces, and main never reads it back: endpoint qualification and the
chain ID of every signature stay pinned in main. A mainnet build also stops
when the staged renderer does not contain the mainnet genesis hash and
`v3-mainnet` (`scripts/build-renderer.sh`), so a frontend that lists only
testnet cannot ship next to a main process pinned to mainnet.

### D. Supply chain

A malicious dependency or a tampered build artifact.

- Control: lockfile-pinned deps; pure-NAPI/JS crypto (no native build step to
  subvert); the spend path is confined to the Halborn-audited `@theqrl/mldsa87`;
  unaudited `@noble/post-quantum` is kept off the spend path entirely. Current
  Windows/Linux releases are unsigned and provide SHA-256 checksums. Hooks for
  Authenticode, macOS notarization and PGP signing are available when their
  credentials are configured. `OnlyLoadAppFromAsar` restricts application
  entry-point loading. Electron enforces embedded ASAR integrity on macOS and
  Windows. Linux runs modified JavaScript inside the ASAR: a synthetic probe on
  Electron 44.9.3 with the release fuse hook executed a changed payload without
  updating its integrity hashes. No installer was built for that probe.
- Buys: a swapped dependency is caught by the lockfile; users can verify
  downloaded artifacts against the published checksums. Signed builds can
  additionally provide independently verifiable publisher provenance.
- Limit: signing proves provenance, not the absence of a malicious upstream
  commit. Dependency review and reproducible builds (a Stage 3 goal) are the
  real defenses against a compromised upstream.

### E. Hostile qrlconnect:// protocol launch (drive-by pairing)

The app registers the OS-wide `qrlconnect://` scheme (dApp-connect ingress), so
ANY webpage or same-user process can fire connection URIs at the wallet without
the physical-scan consent the mobile flow gets for free. The attacker's goals:
pair silently (learn the active account address via the handshake's
WALLET_INFO), or spam the wallet with pairing prompts.

- Control, layered (`src/main/dappUri.ts`, `src/main/index.ts`): the browser's
  own "open MyQRLWallet?" prompt; main shape-validates the URI (scheme, 4KB
  cap, visible-ASCII only) and never parses the payload; a 2s rate limit drops
  launch floods (buffer depth 1); the renderer then shows an explicit consent
  modal BEFORE any relay contact. Only after consent does the audited
  dApp-connect stack (fingerprint pinning, ML-KEM handshake) run.
- Windows shell form: when Windows starts the registered program it adds the
  path "/" after the empty host, so the link arrives as `qrlconnect:///?q=...`
  (or `?wake=...`). Main accepts exactly that literal prefix followed by `q=` or
  `wake=` on every platform and on every way in (argv at cold start, a second
  instance, macOS open-url), rewrites it to the canonical `qrlconnect://?` form
  and then runs the unchanged shape check, so the renderer and the buffer only
  see the canonical form. The 4KB cap applies to the canonical form, so the raw
  shell form may be one character longer. Every other variant stays refused,
  and the log describes a `qrlconnect:` argument by shape only (lengths, slashes
  after the colon, whether the rewrite applied, refusing rule).
- Buys: no silent pairing, no address disclosure without a user click, no
  consent-modal spam, and main cannot be crashed by a malformed URI (parsing
  stays in the renderer's single hostile-input parser).
- Limit: the consent modal cannot verify WHO is asking (dApp identity arrives
  only after the handshake, in ORIGINATOR_INFO), so it shows the relay origin
  and asks "did you just click Connect in a dApp?". A user who consents to an
  unexpected prompt has paired with the attacker's channel; the signature
  confirm modal (which shows the dApp-supplied identity and main-computed tx
  facts) remains the gate for anything that spends. Signature-request
  provenance is renderer-supplied and labelled unverified in the confirm
  dialog (`DAppOriginSchema`, `src/main/confirm.ts`).
- Lock interaction: while the wallet is locked the ingress buffers the URI and
  surfaces only the unlock window; delivery (which reveals and focuses the
  wallet window) happens after a successful unlock. A protocol launch must
  never become a lock-screen bypass. Signature and remove-wallet confirmations
  share one busy slot and the same arming delay from request arrival and between
  dialog pages. A lock, autolock or signer exit aborts the open or arming
  confirmation. Renderer
  navigation, reload or crash also aborts that confirmation. After
  unlocking, confirmations require fresh requests; aborted requests stay rejected.
- Liveness invariant the renderer relies on: `REQUEST_SIGNATURE` must always
  settle (approve, reject, error, or signer-exit rejection). The renderer's
  approval card deliberately blocks all dismissal while a signing call is in
  flight (double-answer race), so a never-settling request would wedge it;
  `signerBridge` enforces this via per-request timeouts and rejecting all
  pending requests on signer exit.

## The settings panel and the settings store

The desktop's security-relevant preferences (auto-lock timeout, biometric
quick-unlock) live outside the renderer's reach, in a separate app-owned
surface. That surface is an embedded view: a `WebContentsView` main attaches to
the wallet window and stacks above the wallet renderer, sized to the window's
content area and re-laid-out on resize. One window, one title, one taskbar
entry; the trust boundary is the same one the earlier separate settings window
had, and none of it depends on being a window:

- **Settings is main-owned** (`src/main/settingsView.ts`, its pure decision
  helpers in `src/main/settingsViewPolicy.ts`, and `src/settings/`): its own
  web contents with the same `hardenedWebPreferences`, its own preload exposing
  only `window.settingsBridge` (`get`/`set`/`action`/`removeWallet`/`close`, plus
  `getLanguage`/`onLanguageChanged`), a
  no-network meta CSP, and every IPC handler gated by a live-sender check
  (`fromSettingsView`: the event sender must be this view's live web contents,
  with its main frame at the settings app entry point) plus
  a zod-strict argument parse. The wallet renderer is a different web contents
  underneath: it cannot draw into the panel, script it, read its DOM, or
  read/write its security settings. It can select a bundled language through
  the separate validated method above and ask main to show the panel
  (`IPC.OPEN_DESKTOP_SETTINGS`, sender-gated, no data in either direction).
  Keyboard focus moves into the panel when it opens and returns to the wallet
  renderer when it closes; tab traversal does not cross web contents, so it
  cannot reach the covered renderer.
- **Cannot open while locked, and is destroyed when the lock takes over**: when
  the unlock window owns the display (`isUnlockWindowShown()`), both the menu
  entry and the renderer request refuse and focus the unlock window instead
  (`resolveOpenAction` checks the lock ahead of everything else); the refusal
  path never touches the hidden main window, and a panel that finishes loading
  after a lock landed is discarded and never attached. Conversely, every
  `showUnlockWindow` call fires the `setOnUnlockShown` hook, which removes and
  destroys the view: the lock screen is the ONLY surface while locked, and no
  settings action (autolock change, wallet removal) stays reachable. Closing
  the panel only ever removes a view from a window that is already on screen,
  so it can never reveal a wallet window the lock hid, and it declines to hand
  focus back to a hidden or locked window (`shouldRestoreWalletFocus`). A
  qrlconnect:// delivery or a dApp attention request closes the panel first, so
  the consent/approval UI is never hidden behind it.
- **Wallet removal from settings uses the same trusted gate**: the panel's
  remove-account action runs the identical flow as the renderer's
  `REMOVE_WALLET` (`src/main/walletRemoval.ts`): a main-drawn confirmation
  (default Cancel) precedes any deletion, the ciphertext is deleted before the
  keychain entry, and the unlock window is raised when the removed account
  owned the open session. The confirmation is parented to the wallet window
  (the panel has no window of its own), so it outlives its surface: an approval
  is therefore re-checked against the live state and abandoned when the panel
  was torn down mid-dialog or the lock screen took over
  (`isRemovalStillAuthorized`). The wallet renderer is reloaded afterwards so
  its account list re-hydrates from the signer's seed files; it never has to be
  trusted to clean up after a removal it did not perform.
- **Settings store holds no secrets** (`src/main/settingsFile.ts`,
  `userData/settings.json`): a versioned, zod-strict envelope
  (`autolockMs`, `biometricUnlock`, `language`, `legacyNoticeAckV1`,
  `walletOriginMigrationV1`) written
  atomically at mode `0600` like the
  seed store, self-healing on corruption (any unparsable content degrades to
  defaults; startup never throws). Same-user malware reading it learns only a
  timeout, language and feature preferences. Autolock resolves env
  `QRL_AUTOLOCK_MS` > store >
  default; a live change re-arms the open signer session via the private
  `signer:setAutolock` message, which is never exposed on the renderer bridge.
  Disabling biometric unlock deletes every wallet's stored KEK from the OS
  vault; enabling it only persists the preference (the KEK provisions at the
  next password unlock, never from settings).

## Honest tradeoffs already noted in the code

These are the specific, acknowledged weaknesses. Each maps to a code path.

### (a) The KEK transits main during keychain provisioning and unlock

When setup/import requests keychain use, or password unlock provisions an
explicitly enabled vault, the signer returns the derived KEK as hex to main,
which calls `keyVault.store`. Keychain unlock retrieves that same KEK into main
and passes it to the signer (`src/main/ipc.ts`, `src/main/unlockWindow.ts`).
During both provisioning and retrieval the KEK exists as a JS string in main,
outside the signer isolation boundary.

- Why it is accepted: main owns OS-keychain access and brokers the KEK for
  quick unlock. The references are short-lived, but V8 strings cannot be
  reliably zeroized.
- Residual risk: whoever obtains the KEK can decrypt both recovery envelopes
  without knowing or cracking the password. A main-process compromise during
  provisioning or keychain unlock can recover it. The synthetic production-KDF
  probe recovered the seed and recovery phrase using only the KEK and envelopes.
  Password strength protects stolen envelopes only while the KEK remains secret.

### (b) The hex seed is an un-zeroizable V8 string during a signature

The hex extended seed is handled as a JavaScript string in the signer for the
duration of a signature (`src/signer/signing.ts`; passed to
`web3.qrl.accounts.signTransaction` and `newWalletFromExtendedSeed`). V8 strings
are immutable and garbage-collected; they cannot be reliably overwritten in
place.

- Why it is accepted: the audited `@theqrl/*` and web3 APIs take the seed as a
  string; converting around that would diverge from the audited path. The
  `Wallet` object's secret-key buffer IS zeroized (`wallet.zeroize()` in every
  `finally`), and the KEK and the decrypted seed buffer ARE wiped
  (`src/signer/zeroize.ts`).
- Scope is deliberately minimised: the recovery mnemonic and the hex signing
  seed are encrypted in SEPARATE envelopes under the same KEK
  (`EncryptedSeed.seed` vs `EncryptedSeed.mnemonic`, `src/shared/protocol.ts`).
  The signing path decrypts and string-materialises ONLY the hex seed
  (`SignerSession.withSeed`/`withSeedAsync`). The recovery phrase is shown once
  for backup during creation and handled during import; it is not decrypted on
  the hot signing path. Either representation is sufficient to recover the
  account.
- Residual risk: a memory scrape of the signer during a signature could recover
  the hex seed string before GC reclaims it. This is the residual that hardware
  signing (a future stage) would close.

### (c) Linux libsecret has no per-app access control: default is NullVault

Covered under attacker model A above. `src/keyvault/factory.ts` selects
`NullVault` on Linux by default, so the user enters the password on every unlock
and no KEK is stored where another app could read it.

### (d) macOS user-presence only works in signed + notarized builds

Covered under attacker model A above. `MacKeychainVault.isAvailable()` gates on
`app.isPackaged`, so dev/unsigned builds transparently fall back to
password-only unlock there.

`app.isPackaged` is a COARSE proxy: an ad-hoc-signed packaged build would also
pass it without a stable Developer ID Designated Requirement. This does not
create a leak, because the macOS Keychain enforces the DR binding at access time
(items created without a stable DR fail to round-trip; another identity cannot
read them). A hardening follow-up is to verify the running code signature
(SecCode / `codesign`) before declaring the vault available
(`src/keyvault/factory.ts`).

### (e) OS app-binding is defeatable by same-context code execution

This is the central honest caveat. App-binding (ours, and Chrome's
App-Bound Encryption that inspired it) is defeated once an attacker executes code
in, or injects into, the trusted process. The historical record is explicit:
Chrome's ABE has been bypassed in the wild by DLL/COM injection into the trusted
process, by Chrome's own remote-debugging port, by VoidStealer's
hardware-breakpoint read of the key while briefly in plaintext, and by CyberArk's
C4 padding-oracle attack that peeled the CBC-mode SYSTEM-DPAPI layer in roughly
16 hours. Google's own framing is that ABE shifts attacker behavior toward more
observable techniques (injection, memory scraping), which is why they are moving
to hardware binding (TPM / Secure Enclave, DBSC).

- Implication for this wallet: treat `MacKeychainVault` and `SafeStorageVault` as
  access controls around a saved KEK. Same-context malware that recovers the KEK
  can decrypt the wallet envelopes without the password. Argon2id protects a
  stolen encrypted file when the attacker lacks that KEK; OS app-binding does
  not preserve a password barrier after KEK recovery.
- Steering: high-value Linux users should use full-disk encryption plus a
  hardware wallet; hardware-wallet / air-gapped signing is a planned stage for
  all platforms.

### (f) Resolved: app origins and disabled file-protocol privileges

The production UI uses the privileged `app` scheme registered before readiness:
`app://wallet`, `app://unlock` and `app://settings` have independent origin
storage, BroadcastChannel namespaces and worker scopes. The handler serves
only realpath-contained files from the selected surface's bundled directory,
with CSP, nosniff and DNS-prefetch headers on successes and errors. Wallet
root-absolute assets stay under the wallet origin. `worker-src 'self'` admits
only bundled wallet workers. `app://unlock` and `app://settings` carry their
own stricter policy: bundled same-origin assets only, no workers
(`worker-src 'none'`), and `base-uri` and `form-action` `'none'`.
`GrantFileProtocolExtraPrivileges` is now false; all nine Electron 44 fuse
choices remain explicit and strictly checked.
This is the move recommended by
[Electron's security checklist](https://www.electronjs.org/docs/latest/tutorial/security#18-avoid-usage-of-the-file-protocol-and-prefer-usage-of-custom-protocols).

The default session denies file loads from UI documents, frames and workers.
A one-time startup helper reads legacy file-origin localStorage before any UI
exists. It serves only an inert bundled page, has a dedicated preload with no
public bridge, and its sole IPC channel checks the live helper's web contents,
main frame, exact document and migration phase. The reader uses the constant
`file:///qrlwallet-storage-migration.html` URL, served from memory, independently
of the install path. It copies every localStorage entry with no key filter,
preserving strings including empty keys and values. Existing destination keys
are never overwritten. It verifies that every legacy key exists and each key
written by this run holds its legacy value, flushes storage and records the
optional `walletOriginMigrationV1` setting through the serialized atomic queue.
The file exception and IPC channel are revoked when the helper closes. The
legacy source remains intact. Failures are non-fatal: startup continues on the
new origin, completion stays unset and the next launch retries while preserving
existing destination values. The helpers retain a 30-second bound, and failures
log one fixed line without stored keys, values or error details. A completed
migration never recopies.
Electron 44 blocks file-origin localStorage when the file fuse is off. The
legacy reader alone uses `webSecurity: false`, with sandboxing, context
isolation, disabled Node integration and disabled insecure content retained.
Its response adds a `default-src 'none'` policy and the request filter permits
only its exact main-frame helper document. Main destroys this reader before
creating the destination helper with `webSecurity: true`. The wallet, unlock
and settings surfaces always retain `webSecurity: true`. This temporary
compatibility exception has no frontend scripts or public bridge.

Stored values and keys are excluded from logs. See the
[storage move](SECURITY.md#one-time-wallet-storage-move) and its runtime tests.

The existing setup/import exposure, allowed outbound destinations and
platform-specific ASAR limitations retain their scope. Same-user filesystem
mutation remains outside the renderer containment boundary, including races
between realpath validation and opening a bundled file.
