# Self-hosting a Chrome extension in 2026

What is true today about installing a Chrome extension that Google does not host, and what that
means for the browser-bridge install command.

Measured on 2026-09-20 against Google Chrome **153.0.8010.52** (current stable, matching
`chromiumdash.appspot.com/fetch_releases?channel=Stable&platform=Mac`) and Google Chrome
**148.0.7778.178** on the devvm. Source quotes are from Chromium `main` on the same day.

## Answer first

| platform | silent install path | needs root | what the person sees | if it fails |
|---|---|---|---|---|
| Linux | `ExtensionInstallForcelist` in `/etc/opt/chrome/policies/managed/browser-bridge.json`, pointing at our own update URL | **yes**, `/etc` is root-owned | nothing. The extension appears, and Chrome will not let them remove it | unpacked install, two clicks in `chrome://extensions` |
| macOS | none on an unmanaged Mac | not applicable | not applicable | unpacked install, two clicks, or enrol the Mac in Chrome Enterprise Core |

The Linux row is measured, end to end, in a container running current stable Chrome. The macOS
row is read from the documentation and the source, not measured, because no Mac was available in
this session. Section 8 has the run.

**The one-command install works on both. The silent part only works on Linux.** A Mac that is not
enrolled in MDM, not bound to a directory via MCX, and not enrolled in Chrome Enterprise Core
cannot force-install an extension from outside the Chrome Web Store, with or without `sudo`.
That is a deliberate Chrome behaviour with a documented statement and matching code, not a
configuration mistake we can work around. Section 2 has the chain.

What the install script can still do on macOS in one command: fetch the extension, unpack it to a
stable path, write the manifest `key` that pins the extension ID, open `chrome://extensions`, and
print the two clicks. That is one command plus two clicks, not one command plus nothing.

## 1. Force-install from a self-hosted update URL

Supported since Chrome 9 (`supported_on: chrome.*:9-`) and unchanged in M153. The policy takes a
list of strings:

```
<extension_id>;<update_url>
```

From the policy definition, `components/policy/resources/templates/policy_definitions/Extensions/ExtensionInstallForcelist.yaml`:

> Each list item of the policy is a string that contains an extension ID and, optionally, an
> update URL separated by a semicolon (;). [...] If specified, the update URL should point to an
> Update Manifest XML document. The update URL should use one of the following schemes: http,
> https or file. By default, the Chrome Web Store's update URL is used. **The update URL set in
> this policy is only used for the initial installation; subsequent updates of the extension use
> the update URL in the extension's manifest.**

Two consequences for us.

1. `manifest.json` must carry `"update_url": "https://browser-bridge.viktorbarzin.me/crx/update.xml"`.
   Without it, the extension installs once and never updates again.
2. Changing the URL later does not move an already-installed extension. The installed copy keeps
   asking the URL baked into its own manifest.

The same file carries the platform restriction, verbatim:

> On Microsoft Windows instances, apps and extensions from outside the Chrome Web Store can only
> be forced installed if the instance is joined to a Microsoft Active Directory domain, joined to
> Microsoft Azure Active Directory or enrolled in Chrome Enterprise Core.
>
> On macOS instances, apps and extensions from outside the Chrome Web Store can only be force
> installed if the instance is managed via MDM, joined to a domain via MCX or enrolled in Chrome
> Enterprise Core.

Linux is absent from that list, and the code agrees. `chrome/browser/extensions/extension_management.cc`:

```cpp
bool ExtensionManagement::ShouldBlockForceInstalledOffstoreExtension(
    const Extension& extension) {
#if BUILDFLAG(IS_WIN) || BUILDFLAG(IS_MAC)
  ... if (extension.from_webstore() || UpdatesFromWebstore(extension)) return false;
  ... if (GetInstallationMode(&extension) != ManagedInstallationMode::kForced) return false;
#endif
  return IsLowTrustEnforcementActive();
}

bool ExtensionManagement::IsLowTrustEnforcementActive() const {
#if BUILDFLAG(IS_WIN) || BUILDFLAG(IS_MAC)
  return GetHigherManagementAuthorityTrustworthinessForPolicyLoading(profile_) <
         policy::ManagementAuthorityTrustworthiness::TRUSTED;
#else
  return false;
#endif
}
```

The feature flag behind it, `kDisableOffstoreForceInstalledExtensionsInLowTrustEnviroment`, is
`FEATURE_ENABLED_BY_DEFAULT`. On Linux the function returns false before anything else runs, so
no trust check applies.

Measured on Linux with Chrome 153.0.8010.52: the policy file was read, the update manifest was
fetched from our own host, the CRX was downloaded and the extension was running two seconds after
Chrome started.

```
[WARNING:force_installed_metrics.cc:543] All forced extensions seem to be installed
[INFO:CONSOLE:1] "probe alive", source: chrome-extension://mmpcobindploihdlfckgfbafcoafggco/sw.js
```

The profile recorded it as `location=7`, which is `EXTERNAL_POLICY_DOWNLOAD`, with
`from_webstore=False`.

Trust comes from `components/policy/core/common/management/management_service.cc`:

| authority | trustworthiness | what produces it on macOS |
|---|---|---|
| `CLOUD_DOMAIN` | `FULLY_TRUSTED` | Chrome Enterprise Core enrollment |
| `CLOUD` | `TRUSTED` | MDM enrollment |
| `DOMAIN_LOCAL` | `TRUSTED` | directory binding via MCX |
| `COMPUTER_LOCAL` | `LOW` | local files, a local plist, `/etc` |

`COMPUTER_LOCAL` is commented in the enum as "local GPO or registry, /etc files, local root
profile". A file we write is always `LOW`, and the gate blocks everything below `TRUSTED`.

## 2. Why `defaults write` does not reach the forcelist on macOS

Two separate walls, and each one alone is enough.

**Wall one, the level.** `components/policy/core/common/policy_loader_mac.mm` decides mandatory
against recommended from whether the preference is forced:

```cpp
bool forced = preferences_->AppValueIsForced(name.get(), application_id_.get());
PolicyLevel level = forced ? POLICY_LEVEL_MANDATORY : POLICY_LEVEL_RECOMMENDED;
```

A user-level `defaults write com.google.Chrome ...` writes `~/Library/Preferences`, which
`CFPreferencesAppValueIsForced` reports as not forced, so the value arrives as recommended.
chromium.org's own Mac Quick Start says the same in one line: "the policy will be set at the
recommended level, not mandatory", and "it is not recommended to use this method for production
purposes".

Recommended is not enough, because the forcelist is read with `force_managed` set:

```cpp
// extension_management.cc
const base::DictValue* forced_list_pref =
    LoadDictPreference(pref_names::kInstallForceList, true);
...
if (pref && !pref->IsDefaultValue() && (!force_managed || pref->IsManaged())) { ... }
```

`IsManaged()` is true only for mandatory-level policy, so a recommended forcelist is dropped.

**Wall two, the trust level.** Suppose we use `sudo` and place a forced plist in
`/Library/Managed Preferences/com.google.Chrome.plist`. The level problem goes away and the
low-trust gate from section 1 takes over. Chrome asks the OS whether the device is managed, and
it asks by running a binary, `base/enterprise_util_mac.mm`:

```cpp
std::vector<std::string> profiles_argv{"/usr/bin/profiles", "status", "-type", "enrollment"};
...
// Enrolled via DEP: Yes
// MDM enrollment: Yes (User Approved)
```

Only DEP or MDM enrollment answers yes. A plist we wrote, however privileged, does not change
that output, so trustworthiness stays `LOW` and the off-store force-install stays blocked.

**Confidence.** Wall one is measured, on Linux, where the same `force_managed` code runs. The
identical forcelist placed in `/etc/opt/chrome/policies/recommended/` instead of `managed/`
produced zero HTTP requests and no install, while the `managed/` copy installed in two seconds.
Recommended-level really is ignored by this policy.

Wall two is read, not measured: two official statements and four source files that agree, and no
Mac in this session. The iOS test rig has a Mac
(`infra/docs/runbooks/ios-test-rig.md`), and a five minute check there would turn this from
"documented and read in the source" into "measured". Worth doing before we write the macOS branch
of the installer.

**The macOS escape hatches, for the record.**

| option | cost | what it needs |
|---|---|---|
| Chrome Enterprise Core enrollment | free tier | a Google Admin console, a verified domain, and `sudo` to write `/Library/Google/Chrome/CloudManagementEnrollmentToken`. The forcelist then comes from Google's console, not from our script |
| MDM enrollment | an Apple MDM vendor certificate, which needs a paid Apple Developer membership | out, by the zero-cost rule |
| Chrome Web Store, unlisted | 5 USD one-time developer registration | out unless Viktor approves the 5 USD. It would make every platform work, including force-install on macOS |
| unpacked install, two clicks | free | developer mode on, and the `key` field to pin the ID |

## 3. The managed policy directory on Linux

`components/policy/core/common/policy_paths.cc`:

```cpp
#if BUILDFLAG(GOOGLE_CHROME_BRANDING)
const char kPolicyPath[] = "/etc/opt/chrome/policies";
#elif BUILDFLAG(GOOGLE_CHROME_FOR_TESTING_BRANDING)
const char kPolicyPath[] = "/etc/opt/chrome_for_testing/policies";
#else
const char kPolicyPath[] = "/etc/chromium/policies";
#endif
```

`grep -a` on the installed `/opt/google/chrome/chrome` finds `/etc/opt/chrome/policies` in the
binary, so the installed build reads that path too, not only the tree at `main`.
`config_dir_policy_loader.cc` appends `managed` for mandatory and `recommended` for recommended,
and watches both directories with a `FilePathWatcher`, so a written file is picked up without a
restart. The loader performs no ownership or permission check of its own. Root is needed only
because `/etc` is root-owned.

So the Linux install step is:

```sh
sudo install -d -m 0755 /etc/opt/chrome/policies/managed
sudo tee /etc/opt/chrome/policies/managed/browser-bridge.json >/dev/null <<'JSON'
{ "ExtensionInstallForcelist": ["<id>;https://browser-bridge.viktorbarzin.me/crx/update.xml"] }
JSON
```

There is no user-level equivalent on branded Chrome for Linux. The per-user external extensions
directory exists only where `chrome/browser/extensions/external_provider_impl.cc` registers it:

```cpp
#if BUILDFLAG(IS_MAC) || ((BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)) && \
                          BUILDFLAG(CHROMIUM_BRANDING))
```

Chromium on Linux has it, Google Chrome on Linux does not. On macOS it exists, at
`~/Library/Application Support/Google/Chrome/External Extensions/`, but the same page that
documents it says "On Windows and macOS, the `update_URL` must point to the Chrome Web Store", so
it does not carry our own URL.

## 4. Signing a CRX3

The layout is documented in the proto itself, `components/crx_file/crx3.proto`:

```
[4 octets]: "Cr24", a magic number.
[4 octets]: The version of the *.crx file format used (currently 3).
[4 octets]: N, little-endian, the length of the header section.
[N octets]: The header (the binary encoding of a CrxFileHeader).
[M octets]: The ZIP archive.
```

Each signature covers `"CRX3 SignedData\x00"` plus the little-endian 4-byte length of the
`SignedData` message, plus the `SignedData` bytes, plus the whole zip. `CrxFileHeader` has two
fields we need: `sha256_with_rsa` (field 2, a repeated `AsymmetricKeyProof` of `public_key` and
`signature`) and `signed_header_data` (field **10000**, the serialised `SignedData`, whose only
field is a 16-byte `crx_id`).

**The padding is PKCS#1 v1.5, not PSS.** The proto comment says "PSS signature with RSA public
key" and that comment is wrong for what Chrome writes and reads. `crx_creator.cc` and
`crx_verifier.cc` both use `crypto::sign::SignatureKind::RSA_PKCS1_SHA256`. Measured: a CRX
produced by `google-chrome --pack-extension` verifies with plain `openssl dgst -sha256 -verify`
and fails with `-sigopt rsa_padding_mode:pss`.

```
--- verify signature with openssl (PKCS#1 v1.5 default) ---
Verified OK
--- try PSS to show it is NOT pss ---
Verification failure
```

**Minimal signer.** The whole header is five length-delimited protobuf fields, so no protobuf
library is needed. Measured: rebuilding the header with `openssl` for the key work and about forty lines
of hand-written varint assembly reproduces Chrome's own output exactly.

```
chrome crx bytes: 817  my crx bytes: 817
BYTE-IDENTICAL TO CHROME OUTPUT: True
cmp: files identical
```

Chrome accepted it. The CRX that force-installed in the Linux run above was produced by that
script, signed with an `openssl genpkey` RSA key, never touched by Chrome's packer.

The working script is `scratchpad/crxlab/pack.py` from this session, and it is 30 lines. For the
repo I would write the same thing in Go, in the release build, rather than take a dependency:

| option | verdict |
|---|---|
| Go, hand-rolled, in our release job | recommended. Five protobuf fields, `crypto/rsa.SignPKCS1v15`, no dependency, and the signing key stays in Vault |
| `google-chrome --pack-extension=<dir> --pack-extension-key=<key.pem>` | works today, both switches are still in the Chromium switch list. Costs a Chrome in CI and writes the key to disk |
| `crx3-utils` (node) | does the job by all accounts, but it puts npm in a repo that decided against Node, and I did not test it |
| `openssl` alone | cannot do it. The header is protobuf, so something must assemble bytes |

## 5. Extension ID from the public key

`components/crx_file/id_util.cc`:

```cpp
// First 16 bytes of SHA256 hashed public key.
constexpr size_t kIdSize = 16;
std::string GenerateIdFromHash(base::span<const uint8_t> hash) {
  std::string result = base::HexEncode(hash.first(kIdSize));
  ConvertHexadecimalToIDAlphabet(&result);   // '0'-'f' becomes 'a'-'p'
  return result;
}
```

So: DER-encode the public key as X.509 `SubjectPublicKeyInfo`, SHA-256 it, take the first 16
bytes, hex them, and shift each hex digit into `a`-`p`. Thirty-two characters out.

```sh
openssl pkey -in key.pem -pubout -outform DER \
  | openssl dgst -sha256 -binary | head -c16 | xxd -p | tr -d '\n' \
  | tr '0-9a-f' 'a-p'
```

Run against the probe key, that prints `mmpcobindploihdlfckgfbafcoafggco`, which is the id Chrome
then installed under.

Measured against a CRX packed by Chrome: the 16 bytes the algorithm produces are byte-identical to
the `crx_id` Chrome embedded in `SignedData`, and the derived id was
`elmbhenckifemopdlkmeoehgkfjamihc`.

For the unpacked fallback, the same key pins the same id. Put `"key": "<base64 of the SPKI DER>"`
in `manifest.json` and a Load unpacked install gets the id the CRX would have had. That is what
makes the fallback path usable, because the forcelist, the enrolment record and the docs can all
name one id.

## 6. The update manifest

```xml
<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'>
    <updatecheck codebase='https://browser-bridge.viktorbarzin.me/crx/browser_bridge.crx'
                 version='2.0' />
  </app>
</gupdate>
```

`codebase` is an HTTPS URL to the `.crx`. `version` must match the version inside the CRX's
manifest, and Chrome installs it when it is higher than the installed one. `prodversionmin`
(for example `prodversionmin='3.0.193.0'`) is optional and restricts the update to Chrome
versions at or above it.

Chrome checks "every few hours" per the documentation, and asks with the extension id and
current version in the query string:

```
?x=id%3D<32-char-id>%26v%3D<version>%26uc
```

The real thing, captured from Chrome 153 asking for an extension it did not yet have:

```
GET /crx/update.xml?os=linux&arch=x64&prod=chromecrx&prodchannel=&prodversion=153.0.8010.52
    &lang=en-US&acceptformat=crx3,puff
    &x=id%3Dmmpcobindploihdlfckgfbafcoafggco%26v%3D0.0.0.0
      %26installsource%3Dnotfromwebstore%26installedby%3Dpolicy%26uc
```

`installedby=policy` and `installsource=notfromwebstore` are worth knowing. The server can tell a
policy install from a manual one, and `acceptformat=crx3,puff` says CRX3 is what it wants.

`chrome.runtime.requestUpdateCheck()` from inside the extension forces a check, which is worth
wiring into the popup so a person can pull a fix without waiting.

## 7. What the updater sends, and Cloudflare

From `extensions/browser/updater/extension_downloader.cc`, the manifest fetch:

```cpp
if (extension_urls::IsWebstoreUpdateUrl(active_request->full_url())) {
    ... headers.SetHeader(kUpdateInteractivityHeader, ...);   // X-Goog-Update-Interactivity
    ... headers.SetHeader(kUpdateAppIdHeader, id_list);       // X-Goog-Update-AppId
    ... headers.SetHeader(kUpdateUpdaterHeader, ...);         // X-Goog-Update-Updater
    resource_request->credentials_mode = CredentialsMode::kOmit;
} else {
    // Non-webstore sources may require HTTP auth.
    resource_request->credentials_mode = CredentialsMode::kInclude;
    resource_request->site_for_cookies = net::SiteForCookies::FromUrl(...);
}
```

Three things follow, and two of them are useful.

1. The `X-Goog-Update-*` headers go to the Chrome Web Store only. We cannot fingerprint on them,
   so a Traefik rule that wanted to recognise "this is the updater" has nothing distinctive to
   match beyond the path and the query shape.
2. **The manifest fetch sends cookies to our own host.** `credentials_mode` is `kInclude` with
   `site_for_cookies` set to the update URL, so a live Authentik session cookie in that Chrome
   profile does travel with the update check.
3. The CRX download starts with no credentials, and `IterateFetchCredentialsAfterFailure` retries
   **with cookies after a 401 or a 403**. So a cookie-gated CRX path is not impossible, provided
   the gate answers 403 rather than redirecting. Authentik's forward-auth answers a missing
   session with a 302 to a login page by default, and the updater would follow it and read HTML
   as a CRX.

This does not overturn the decision to leave `/crx/update.xml` and `/crx/browser_bridge.crx`
unauthenticated, because the first install happens before any Authentik session exists in that
profile and a background update must work when the cookie has expired. It does mean we can harden
the carve-out later without touching Chrome. Return 403 rather than 302 on that path and it will
retry with the cookie.

There is no `User-Agent` override anywhere in `extension_downloader.cc`, so the request carries
the network context's ordinary Chrome UA (`NetworkContextParams.user_agent`). Measured, both the
manifest fetch and the CRX fetch sent exactly these headers and nothing else:

```
Accept-Encoding: gzip, deflate, br, zstd
Accept-Language: en-US,en;q=0.9
Connection: keep-alive
Sec-Fetch-Dest: empty
Sec-Fetch-Mode: no-cors
Sec-Fetch-Site: none
User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)
            HeadlessChrome/153.0.0.0 Safari/537.36
```

That is an ordinary browser fingerprint. No `X-Goog-*`, and no `Accept` header at all. The UA says
`HeadlessChrome` only because the probe ran headless; a person's Chrome sends `Chrome/153.0.0.0`.

On Cloudflare, the short version, with the long version in `docs/research-cloudflare.md` which
covers the zone itself. Cloudflare's docs, on the page updated 2026-08-03:

> Bot Fight Mode does not use the Ruleset Engine. It operates outside this phase system and
> cannot be skipped with custom rules.
>
> Super Bot Fight Mode (SBFM) is available on Pro, Business, and Enterprise plans [...] You can
> skip SBFM for specific requests using the Skip action in custom rules.

So the plan's "Cloudflare bot skip for `/crx/*`" is not available on the free plan. The choices
are to turn Bot Fight Mode off for the zone, to pay for Pro, or to accept the risk. Bot Fight Mode
challenges requests it scores as automated, and the updater sends a normal Chrome UA from a
residential address, which is the profile it is least likely to flag, but nothing documents a
guarantee. The failure mode is quiet. Updates stop, the installed extension keeps working, and
nobody notices. A probe from the CLI that fetches `/crx/update.xml` and reports a non-XML answer
covers it cheaply.

## 8. What I actually ran

Everything above that says "measured" comes from one throwaway rig, built on the devvm on
2026-09-20. No shared state changed. The policy files and the profile lived inside a container,
and the extension that installed was a two-file probe, not ours.

```
apt-get download google-chrome-stable          # 153.0.8010.52-1, 142 MB, no sudo
docker build -t crxprobe:1 .                   # FROM ubuntu:24.04 + that .deb
```

Inside the container, as root, with `--network none` so nothing could reach the internet:

1. Write `/etc/opt/chrome/policies/managed/bb.json` holding
   `{"ExtensionInstallForcelist": ["<id>;http://127.0.0.1:8899/crx/update.xml"]}`.
2. Serve `crx/update.xml` and `crx/browser_bridge.crx` from a logging Python server on
   `127.0.0.1:8899`.
3. `google-chrome --headless=new --no-sandbox --user-data-dir=/tmp/prof about:blank`.
4. Poll for `/tmp/prof/Default/Extensions/<id>`.

Results, in the order they matter:

| test | result |
|---|---|
| forcelist in `managed/`, self-hosted update URL | installed in 2 s, service worker ran |
| the same file in `recommended/` | no request, no install, no log line |
| CRX signed by the 30-line openssl script | accepted by Chrome 153 |
| CRX byte layout rebuilt from Chrome's own output | identical, `cmp` clean |
| id derived from the public key | matched the `crx_id` Chrome embedded |
| `http://` codebase URL | worked to `127.0.0.1`. The docs say HTTPS, and our real URL is HTTPS |
| updater headers | ordinary Chrome UA, no `X-Goog-*`, no `Accept` |

One false start worth keeping: the first run failed with `network_error_code: 379`, which is
`ERR_HTTP_RESPONSE_CODE_FAILURE`. That was my own 404, because the files sat one directory above
where the update URL pointed. Chrome reports a missing update manifest and a broken one the same
way, through `force_installed_metrics.cc`, so the server's access log is the faster place to look
when an install does not happen.

## What this means for the installer

```mermaid
flowchart TD
    A["curl -fsSL https://browser-bridge.viktorbarzin.me/install | sh"] --> B{"uname"}
    B -->|Linux| C["fetch the CRX id and the key fingerprint"]
    C --> D["sudo write /etc/opt/chrome/policies/managed/browser-bridge.json"]
    D --> E["Chrome reads it live, no restart, installs in seconds"]
    B -->|Darwin| F{"profiles status -type enrollment"}
    F -->|"MDM or DEP"| G["same forcelist, delivered by the MDM profile"]
    F -->|"not enrolled"| H["unpack to ~/Library/Application Support/browser-bridge/extension"]
    H --> I["open chrome://extensions and print the two clicks"]
    I --> J["the manifest key pins the same 32-char id"]
```

Concrete asks this research puts on the rest of the build:

1. `manifest.json` carries `update_url` pointing at our own host, or the extension installs once
   and never updates.
2. The signing key is generated once, kept in Vault, and its public key pins the id everywhere:
   the forcelist string, the manifest `key` for the unpacked path, and the docs.
3. The release job signs the CRX in Go and publishes `update.xml` with the same version as the tag.
4. The installer detects `profiles status -type enrollment` on macOS and picks the branch, rather
   than writing a plist that will be ignored.
5. Someone with the iOS rig's Mac should run the macOS branch once before we call it done. The
   documented behaviour is clear, but I have not watched it happen.

## Open questions

- No macOS measurement of any kind here. If a Mac turns out to be MDM-enrolled, the Linux path
  applies unchanged and the two-click fallback disappears.
- Whether Bot Fight Mode actually challenges the updater on our zone is untested. The request
  looks like an ordinary browser, which argues against, and nothing documents a guarantee.
- Chrome Enterprise Core would make macOS silent and is free, at the price of enrolling a
  personal browser into a Google admin console. That is a call for Viktor, not a technical
  blocker.
