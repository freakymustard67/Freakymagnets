# GitHub offload: how open-source projects store large files on GitHub

Research for the "move cached files to GitHub as encrypted ~2 GB chunks" feature.
All limits below were checked against GitHub's documentation and live repository
data on **2027-01-02**; limits can change, so re-check before relying on them.
Nothing in this document contains real credentials or passphrase values.

## Verdict and flags

**The agreed design holds.** GitHub Releases assets are the only GitHub storage
surface that fits ~2 GB encrypted chunks: each asset must be **under 2 GiB**,
a release can hold **up to 1,000 assets**, and GitHub states there is **no limit
on total release size or bandwidth** ([About releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)).
Git repository files are capped at 100 MiB, Git LFS caps files at 2 GB on Free/Pro
and is metered, Actions artifacts expire and share a small plan quota, and
Packages/Container registry has its own quotas plus a 10 GB per-layer / 10-minute
upload limit.

Nothing contradicts the contract. Four nuances worth recording:

1. **Git LFS data packs are gone.** GitHub's current billing docs say pre-paid
   data packs "have been removed and replaced with metered billing"; Free/Pro now
   include **10 GiB storage + 10 GiB bandwidth** (Team/Enterprise 250 GiB), and the
   per-file LFS limit is plan-dependent: **2 GB Free/Pro, 4 GB Team, 5 GB Enterprise**
   ([Git LFS billing](https://docs.github.com/en/billing/concepts/product-billing/git-lfs),
   [About Git LFS](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-git-large-file-storage)).
   LFS is still the wrong store for 2 GB chunks.
2. **Two GitHub docs pages word the release-asset limit differently.** "About
   releases" says each file must be **under 2 GiB**; "About large files" says each
   file must be smaller than the plan's Git LFS per-file maximum (2–5 GB). Real
   uploads fail at 2 GiB (see [§2.4](#24-github-releases-as-storagebackup-community-tools-and-write-ups)),
   so the design correctly follows the stricter 2 GiB cap.
3. **API version header.** The latest REST API version is `2026-03-10`, but
   requests without `X-GitHub-Api-Version` still default to `2022-11-28`, and
   previous versions stay supported for at least 24 months after a new release
   ([API versions](https://docs.github.com/en/rest/about-the-rest-api/api-versions)).
   The contract's `X-GitHub-Api-Version: 2022-11-28` is valid; bump it if GitHub
   ever returns `410 Gone`.
4. **Policy risk, not a technical blocker.** GitHub's Acceptable Use Policies §9
   reserve the right to "suspend your Account, throttle your file hosting, or
   otherwise limit your activity" for significantly excessive use, and point to
   "About large files" for acceptable use of object storage; that page also says
   "Git is not designed to serve as a backup tool"
   ([AUP](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies),
   [About large files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)).
   A single self-hosted user offloading their own cache to a private repo is far
   from "significantly excessive", but this should be treated as best-effort
   off-box storage, not a guaranteed backup or a public CDN. Keep volumes modest
   and never expose the storage repo as a download mirror.

## 1. GitHub storage surfaces and hard limits

| Surface | Per-file / per-asset limit | Capacity, quota, retention | Fit for encrypted ~2 GB chunks |
| --- | --- | --- | --- |
| **Git repository files** | 50 MiB push warning, **100 MiB hard block** (25 MiB via browser) | Repos ideally < 1 GB, < 5 GB strongly recommended; "Git is not designed to serve as a backup tool" | No — hard 100 MiB cap ([About large files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)) |
| **Git LFS** | **2 GB** Free/Pro, 4 GB Team, 5 GB Enterprise | Metered billing: Free/Pro 10 GiB storage + 10 GiB bandwidth; Team/Enterprise 250 GiB each; downloads count as bandwidth; fork pulls count against the parent; over quota without a payment method blocks new pushes | No — at/near the per-file cap, tiny quota, every restore consumes bandwidth, and 2 GB chunks would blow the quota immediately ([About Git LFS](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-git-large-file-storage), [LFS billing](https://docs.github.com/en/billing/concepts/product-billing/git-lfs)) |
| **Releases assets** | **Under 2 GiB** per asset; up to **1,000 assets per release** | "No limit on the total size of a release, nor bandwidth usage"; no separate release storage quota | **Yes — chosen.** Single-request upload API, no LFS quota, no expiry ([About releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases), [Release assets API](https://docs.github.com/en/rest/releases/assets?apiVersion=2022-11-28)) |
| **GitHub Packages** (npm, Maven, NuGet, RubyGems, Container registry) | Container registry: **10 GB per layer**, **10-minute upload timeout** | Private Packages included: Free 500 MB storage / 1 GB transfer, Pro & Team 2 GB / 10 GB, Enterprise 50 GB / 100 GB; storage shared with Actions artifacts. Container image storage/bandwidth currently free (1 month notice before any change) | Not chosen — workable via OCI/ORAS for arbitrary blobs, but needs registry auth/protocol, has a 10-minute upload timeout, and is also subject to AUP bandwidth limits ([Packages billing](https://docs.github.com/en/billing/concepts/product-billing/github-packages), [Container registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry), [ORAS + GHCR](https://oras.land/docs/compatible_oci_registries/)) |
| **Actions artifacts / cache** | Artifact storage included: Free 500 MB, Pro 1 GB, Team 2 GB, Enterprise 50 GB (shared with Packages); cache 10 GB per repository (separate allowance) | Artifacts/logs retained **90 days by default** (configurable); caches auto-evicted per eviction policy | No — not durable storage, expires, and quotas are tiny ([Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), [Actions limits](https://docs.github.com/en/actions/reference/limits), [Removing workflow artifacts](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/remove-workflow-artifacts)) |

Release asset upload specifics (from the [Release assets REST docs](https://docs.github.com/en/rest/releases/assets?apiVersion=2022-11-28)):

- Upload endpoint: `POST https://uploads.github.com/repos/{owner}/{repo}/releases/{release_id}/assets?name=...`
  (the docs say to use the `upload_url` returned by Create a release; the URL shape
  is equivalent). Raw binary body, required `Content-Type` (e.g.
  `application/octet-stream`), `Content-Length`, and normal auth headers.
- Responses: `201` on success; `422` if an asset with the same filename already
  exists (delete the old asset first); `502 Bad Gateway` on upstream failure,
  which "may leave an empty asset with a state of `starter`" that can be deleted.
- GitHub renames asset filenames containing special characters, non-alphanumeric
  characters, or leading/trailing periods. `chunk-0000.enc` and `manifest.enc` are
  safe names.
- **No resumable/multipart upload**: the API is one `POST` with the whole body
  and a `Content-Length`; there is no documented resume token or chunked-upload
  session. A failed asset upload restarts that asset from byte 0.
- Downloading an asset via `GET /repos/{owner}/{repo}/releases/assets/{asset_id}`
  with `Accept: application/octet-stream` returns `200` or a `302` redirect to a
  short-lived signed URL on a different host. Do not forward `Authorization` to
  that host.
- The upload response example now includes a `digest` field (`sha256:...`), which
  can be cross-checked against the manifest's ciphertext hash in addition to the
  required `size` check.

## 2. What real open-source projects and tools do

### 2.1 Distribution: release assets are the standard for big binaries

Verified via `GET https://api.github.com/repos/<repo>/releases/latest` on
2027-01-02:

| Repository (latest release) | Assets | Total size | Largest asset |
| --- | --- | --- | --- |
| [ollama/ollama](https://github.com/ollama/ollama/releases) `v0.40.26` | 16 | 12.4 GB | `OllamaSetup.exe` **2,109.4 MB** (~1.96 GiB) |
| [electron/electron](https://github.com/electron/electron/releases) `v45.8.3` | 68 | 12.8 GB | `electron-v45.8.3-win32-x64-pdb.zip` **2,114.6 MB** (~1.97 GiB) |
| [godotengine/godot](https://github.com/godotengine/godot/releases) `4.8-stable` | 34 | 6.1 GB | `Godot_v4.8-stable_export_templates.tpz` 1,351.0 MB |
| [obsproject/obs-studio](https://github.com/obsproject/obs-studio/releases) `33.1.0` | 12 | 1.85 GB | Ubuntu debug symbols 386.3 MB; Windows zip 236.4 MB |
| [git-for-windows/git](https://github.com/git-for-windows/git/releases) `v2.56.1.windows.2` | 14 | 1.04 GB | arm64 tar.bz2 231.2 MB |
| [NationalSecurityAgency/ghidra](https://github.com/NationalSecurityAgency/ghidra/releases) `Ghidra_12.2_build` | 1 | 570 MB | `ghidra_12.2_PUBLIC_20261016.zip` 569.7 MB |

The pattern is consistent: projects ship multi-hundred-MB to ~2 GiB binaries as
release assets, keep total release sizes in the multi-GB range, and split a
release into multiple assets whenever one artifact would exceed 2 GiB. Ollama's
`OllamaSetup.exe` and Electron's PDB zip sit just under the 2 GiB line — the same
headroom the offload chunk size targets.

### 2.2 Versioned binaries: Git LFS

LFS is used when binaries must be checked out with the source tree, not for
bulk storage:

- [Revolutionary-Games/Thrive](https://github.com/Revolutionary-Games/Thrive)
  tracks `*.asset`, `*.png`, `*.mkv`, `*.ogg`, `*.ico` with
  `filter=lfs diff=lfs merge=lfs` in `.gitattributes` and tells contributors to
  install Git LFS.
- [CopilotKit/CopilotKit#3238](https://github.com/CopilotKit/CopilotKit/pull/3238)
  converted 66 binary files (~197 MB) to LFS pointers.
- [EdwinZhanCN/Lumilio-Assets](https://github.com/EdwinZhanCN/Lumilio-Assets)
  stores versioned media fixtures under LFS.

GitHub's own guidance points the other way for distribution: "If you need to
distribute large files within your repository, you can create releases on
GitHub.com instead of tracking the files" ([About large files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)).

### 2.3 Release-upload tooling

- **GitHub CLI**: `gh release upload <tag> <files>...` uploads assets; `--clobber`
  deletes existing assets first and warns that a failed upload loses the originals
  ([manual](https://cli.github.com/manual/gh_release_upload)). The CLI also has
  `gh release verify-asset` for signed asset attestations/digest checks.
- **CI/CD publishers**: GoReleaser ([goreleaser.com](https://goreleaser.com/)),
  electron-builder's GitHub publish provider
  ([docs](https://www.electron.build/docs/publish/)),
  [softprops/action-gh-release](https://github.com/softprops/action-gh-release),
  [ncipollo/release-action](https://github.com/ncipollo/release-action), and
  [tauri-apps/tauri-action](https://github.com/tauri-apps/tauri-action) all create
  releases and upload assets through the same REST API.
- **Known failure mode — upload timeouts.** Long uploads routinely hit client
  HTTP timeouts: `HeadersTimeoutError` in
  [softprops/action-gh-release#549](https://github.com/softprops/action-gh-release/issues/549)
  and [tauri-action#605](https://github.com/tauri-apps/tauri-action/issues/605),
  read timeouts in [PyGithub#693](https://github.com/PyGithub/PyGithub/issues/693),
  [octokit.net#2045](https://github.com/octokit/octokit.net/issues/2045),
  [cli/cli#3252](https://github.com/cli/cli/issues/3252), and
  [travis-ci/dpl#796](https://github.com/travis-ci/dpl/issues/796). Node's built-in
  `fetch` (undici) defaults `headersTimeout` and `bodyTimeout` to `300e3` ms
  (5 minutes) ([undici Client docs](https://undici.nodejs.org/api/Client)), which
  is shorter than a 2 GB upload on typical residential uplinks — hence the need
  to set long/zero timeouts (or use `node:https`) for uploads.

### 2.4 GitHub Releases as storage/backup: community tools and write-ups

There is no first-party "GitHub Releases as a disk" product, but small
community projects do exactly this pattern:

- [Xzar-x/github-release-dotfiles-backup](https://github.com/Xzar-x/github-release-dotfiles-backup) —
  archives dotfiles, optionally GPG-encrypts, uploads via `gh`, keeps the latest N
  releases, and restores from releases.
- [NickoScope `backup_offsite.sh`](https://github.com/NickoScope/nickol-knx-mcp/blob/main/skills/ha-git-backup/scripts/backup_offsite.sh) —
  Home Assistant backup → `age` encryption → GitHub Release, rotating to keep the
  latest releases, using a fine-grained PAT with Contents read/write on one repo.
  Very close to this feature's architecture (age instead of chunked AES-GCM).
- [AaronConlon/upy](https://github.com/AaronConlon/upy) — stores encrypted bundles
  in public organization Releases.
- [teleplank/teledrop](https://github.com/teleplank/teledrop) — pushes files and
  directories to GitHub Releases.
- [Aitherium/awrtifact](https://github.com/Aitherium/awrtifact) — deliberately
  chunks artifacts into GitHub release assets and fetches them back
  byte-verified.
- [TiSenT001/assetforge-team-library](https://github.com/TiSenT001/assetforge-team-library) —
  content-addressed 64 MiB chunks as release assets, catalog in git.
- [itsabdullahaamir/coursevault-files](https://github.com/itsabdullahaamir/coursevault-files) —
  "files live only as GitHub Release assets".
- [Minecraft server backup notes](https://daviddwlee84.github.io/Minecraft/java-server/backup) —
  zip the world, attach it to a release with `gh`, restore by downloading.

Community discussion and cautionary write-ups:

- Hacker News: "GH is essentially an unlimited storage space. There are countless
  scripts which makes it possible to even use it as an unlimited mounted storage"
  ([HN 45714002](https://news.ycombinator.com/item?id=45714002)); "A huge number of
  projects seem to use GitHub as a sort of free file hosting service"
  ([HN 29368378](https://news.ycombinator.com/item?id=29368378)).
- "Exploit GitHub as infinite storage" (FTP frontend + rclone, Dec 2024)
  ([buzzheavier.com/blog/exploit_github](https://buzzheavier.com/blog/exploit_github)) —
  an example of the gray-area "unlimited drive" projects that motivate GitHub's
  excessive-use clause.
- Stack Overflow on using gists as free file hosting: "that's not fair use" and
  GitHub can take it down at any time
  ([SO 71999732](https://stackoverflow.com/questions/71999732/why-not-use-a-github-gist-to-distribute-files)).
- Real failure reports at the 2 GiB boundary:
  [flashinfer#3257](https://github.com/flashinfer-ai/flashinfer/issues/3257),
  [vyos-ls1046a-build#23](https://github.com/mihakralj/vyos-ls1046a-build/issues/23).
- Creating a release in a repo with no commits fails; a backup tool had to reject
  empty storage repos ([Soroka#3](https://github.com/AndyShaman/Soroka/issues/3)) —
  initialize the storage repo with a README/commit before offloading.

### 2.5 Established backup tools: none ship a GitHub Releases backend

Checked against current docs; do not claim these tools support GitHub Releases:

- **restic** — local, sftp, REST server, S3-compatible, Swift, B2, Azure Blob,
  GCS, and other services via rclone ([restic README](https://github.com/restic/restic#backends)).
- **rclone** — large provider list (S3, Drive, B2, Azure, Dropbox, WebDAV, SFTP,
  etc.); GitHub is only linked as its source repository, not a backend
  ([rclone overview](https://rclone.org/overview/)).
- **Kopia** — S3, Azure Blob, B2, GCS, Google Drive, WebDAV, SFTP, rclone, local
  ([Kopia repositories](https://kopia.io/docs/repositories/)). **Backrest** is a
  web UI for restic, so it inherits restic's backends
  ([backrest](https://github.com/garethgeorge/backrest)).
- **git-annex** — built-in special remotes: adb, Amazon Glacier, bittorrent, borg,
  bup, compute, ddar, directory, gcrypt, git-lfs, git, hook, httpalso, p2p, rclone,
  rsync, S3, tahoe, tor, web, webdav; no GitHub Releases remote
  ([git-annex special remotes](https://git-annex.branchable.com/special_remotes/)).
- `github-backup`-style tools (e.g. [Didstopia/githubby](https://github.com/Didstopia/githubby))
  back up **from** GitHub to local/S3, the opposite direction.

So the feature is necessarily a small self-built client over the Releases REST
API, like the community scripts above — there is no mature drop-in backend to
adopt.

### 2.6 Takeaways for "how open-source projects do it"

1. Large binaries are **not** committed to git; they are published as **Releases
   assets** (the de facto standard distribution channel) or, when versioned with
   source, tracked with **Git LFS** under plan quotas.
2. Anything that must exceed 2 GiB per blob is either split into multiple assets,
   or moved to GHCR/OCI (10 GB layers), external object storage, or a model hub.
3. GitHub Releases used as private off-box storage is a recognized community
   pattern implemented with small REST/CLI scripts, with two real risks:
   client-side upload timeouts (no resumable uploads) and GitHub's acceptable-use
   / excessive-use discretion. It works well for modest, personal volumes; it is
   not a backup product and has no SLA.

## 3. Encryption in the wild

### 3.1 Established chunked-encryption patterns

- **age** ([spec](https://age-encryption.org/v1), [repo](https://github.com/FiloSottile/age)):
  passphrase recipients use **scrypt with a fresh 16-byte CSPRNG salt per file**
  (`N = 2^work factor`, `r = 8`, `p = 1`, `dkLen = 32`, salt domain-separated with
  `age-encryption.org/v1/scrypt`), wrapping a per-file file key. The payload uses
  a STREAM construction: **64 KiB chunks**, each ChaCha20-Poly1305 with a 12-byte
  nonce made of an 11-byte big-endian chunk counter plus a final-chunk flag.
  Streaming decryption fails if the final chunk is missing, and the payload is
  seekable in chunk increments.
- **libsodium `secretstream`**
  ([docs](https://doc.libsodium.org/secret-key_cryptography/secretstream)):
  XChaCha20-Poly1305 chunks with per-message tags and optional associated data;
  "messages cannot be truncated, removed, reordered, duplicated or modified
  without this being detected"; corruption is detected early; ratcheting lets the
  key rotate mid-stream; no practical limit on stream length.
- **Google Tink streaming AEAD**
  ([docs](https://developers.google.com/tink/streaming-aead)):
  AES-GCM-HKDF-STREAMING with 4 KiB or 1 MiB segments, ~4 KiB / ~1 MiB memory
  respectively, supporting up to 2^64 files of up to 2^51 bytes with per-segment
  authentication and final-segment validation.
- **restic** ([design](https://restic.readthedocs.io/en/stable/100_references.html)):
  AES-256-CTR + Poly1305-AES per blob and pack header, random IV stored with the
  ciphertext, scrypt key derivation (example `N=65536, r=8, p=1`), packs kept
  under 8 MiB.

### 3.2 Why chunked AEAD instead of one whole-file blob

- **Per-chunk integrity and localization**: a corrupted or truncated chunk fails
  its own authentication tag instead of poisoning the whole file; each chunk can
  be verified independently against a manifest hash.
- **Random access / future flexibility**: restore can seek or parallelize at
  chunk granularity; a single corrupt chunk does not force re-downloading the
  rest. (age and Tink explicitly support seeking/streaming per segment.)
- **Bounded memory**: encrypting/decrypting streams chunk-by-chunk with a block
  cipher stream (AES-GCM in Node) uses O(1) memory regardless of file size; no
  whole-file buffering or temp plaintext copy.
- **Retry granularity**: a failed upload/download retries one chunk, not the
  whole file (and GitHub forces chunking anyway because of the 2 GiB asset cap).
- **Cost**: a header per chunk (43 bytes here), plus a manifest to bind chunks
  together and carry the whole-file hash. GCM's authentication tag is only
  checked after a chunk has streamed through the decipher, so a failed chunk
  leaves a `.part` file to discard.

### 3.3 What the freakymagnets design uses (agreed contract)

- **Key derivation**: per-file 32-byte key =
  `scrypt(passphrase, fileSalt, 32)` using Node's `crypto.scryptSync` defaults,
  with a random 16-byte `fileSalt` stored (base64) in the encrypted manifest.
  Node 24 defaults are `cost/N = 16384`, `blockSize/r = 8`, `parallelization/p = 1`,
  `maxmem = 32 MiB` ([Node crypto docs](https://nodejs.org/docs/latest-v24.x/api/crypto.html));
  a local `scryptSync` on this machine took ~45 ms. This mirrors age's scrypt
  passphrase recipient (per-file random salt, scrypt, 32-byte output), minus age's
  salt domain separation.
- **Chunk asset (`chunk-NNNN.enc`)**:
  `"FMOFF1"` (6 bytes) | version `1` (1) | `chunkIndex` uint32 BE (4) |
  `chunkCount` uint32 BE (4) | IV (12 random bytes) | AES-256-GCM ciphertext |
  GCM tag (16 bytes). Overhead = **43 bytes**.
  AAD = `fm-offload:v1:<id>:<chunkIndex>:<chunkCount>`.
- **Manifest asset (`manifest.enc`, uploaded last)**:
  `"FMMAN1"` (6) | version `1` (1) | IV (12) | ciphertext | tag (16).
  Overhead = **35 bytes**. Same per-file key; AAD = `fm-offload:v1:<id>:manifest`.
  Plaintext JSON: `{"v":1,"id":...,"filename":...,"sizeBytes":...,"sha256":<hex of
  plaintext file>,"createdAt":<epochMs>,"chunkBytes":...,"salt":<base64>,
  "chunks":[{"index":0,"name":"chunk-0000.enc","plaintextBytes":...,
  "ciphertextBytes":...,"sha256":<hex of ciphertext asset>}]}`.
- **Release layout**: one release per file, tag `offload-<id>-<epochMs>`, name
  `offload <id>`, body `{"fmOffload":1,"id":"<id>","chunks":N}`; chunks uploaded
  sequentially as `chunk-0000.enc`, `chunk-0001.enc`, …, manifest last.
- **Verification**: each upload response's asset `size` must equal the expected
  `ciphertextBytes`; on restore the ciphertext `sha256` is checked against the
  manifest before decrypting, and the reassembled plaintext is checked against
  the manifest's whole-file `sha256` before the `.part` file is renamed into place.

### 3.4 How the design compares and safety notes

- **Per-chunk random 96-bit IVs vs STREAM counters.** age/Tink derive per-chunk
  nonces from a counter so one key can encrypt huge streams. This design instead
  uses a fresh random 12-byte IV per chunk under a **per-file** key. NIST SP 800-38D
  §8.3 limits random-IV AES-GCM to at most **2^32 invocations per key**
  ([SP 800-38D](https://nvlpubs.nist.gov/nistpubs/legacy/sp/nistspecialpublication800-38d.pdf)).
  Each file key encrypts at most 999 chunks + 1 manifest (≤ 1,000 invocations),
  and the key is never reused across files, so the margin is enormous.
- **AAD binding prevents mix-and-match.** Binding `id`, `chunkIndex`, and
  `chunkCount` into the AAD (and `id` into the manifest AAD) stops chunk swapping
  between files/releases, reordering, and truncation within a release; the
  manifest being uploaded last means a partial release cannot be restored.
- **GCM tag size**: 16 bytes (`authTagLength: 16`), the standard full tag.
- **Format depends on Node scrypt defaults.** The contract specifies
  `scryptSync` defaults; because the manifest does not record `N/r/p`, the format
  relies on those defaults staying stable across Node versions. They have been
  stable for years, but future maintainers should treat `N=16384, r=8, p=1` as
  part of the format (recording them in a future manifest version would be
  hardening, not a contract change).
- **Filename hygiene**: the manifest's `filename` comes from encrypted data; on
  restore, reduce it to a safe basename inside the entry directory (never trust it
  as a path) even though tampering would already require the passphrase.

## 4. Recommended design for freakymagnets

### 4.1 Release layout and chunk sizing

- One release per offloaded file: `tag_name = offload-<id>-<epochMs>`,
  `name = offload <id>`, `body = {"fmOffload":1,"id":"<id>","chunks":N}`.
  Cache ids are already restricted to valid job-id characters (hex/hyphen), so the
  tag is a valid git ref. `epochMs` keeps re-offloads after a restore on a fresh
  tag, avoiding GitHub's `422` duplicate-asset-name error.
- Default plaintext chunk = **2,000,000,000 bytes** (decimal 2 GB). Ciphertext =
  2,000,000,043 bytes, which is 147,483,605 bytes (~140.6 MiB) below the 2 GiB
  (2,147,483,648) cap. Clamp `GITHUB_OFFLOAD_CHUNK_BYTES` to at most
  `2147483648 - 1024 = 2,147,482,624` (worst-case ciphertext 2,147,482,667, still
  981 bytes under 2 GiB). Manifest overhead is 35 bytes.
- Capacity per release: 1 manifest + up to 999 chunks. At the default chunk size
  that is **999 × 2,000,000,000 = 1,998,000,000,000 bytes (~1.998 TB)** per file;
  at the clamped maximum ~2.145 TB. A configured chunk size below
  `sizeBytes / 999` cannot be represented in one release and should fail cleanly
  with a readable error.

### 4.2 Upload flow

1. `POST {api}/repos/{repo}/releases` with the tag/name/body; capture `id`.
2. For each chunk index `0..N-1` sequentially: read the plaintext slice as a
   stream, feed it through AES-256-GCM (writing the 27-byte header first, AAD
   set, tag appended), and stream the result as the request body to
   `POST {uploads}/repos/{repo}/releases/{release_id}/assets?name=chunk-0000.enc`
   with `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`,
   `X-GitHub-Api-Version: 2022-11-28`, `Content-Type: application/octet-stream`,
   and an exact `Content-Length` (no temp copy on disk).
3. Verify the `201` response's `size === ciphertextBytes` (optionally compare the
   response `digest` to the ciphertext SHA-256). Record
   `{index,name,plaintextBytes,ciphertextBytes,sha256}`.
4. Upload `manifest.enc` **last**, with the same verification.
5. Only after every chunk and the manifest are verified: delete the local cached
   file, keep the cache entry listed as offloaded (local size 0, excluded from
   `usedBytes`, never evicted/pruned), and expose the offload state.
6. On any failure: keep the local file, set state `error` with a redacted message,
   and best-effort `DELETE /repos/{repo}/releases/{release_id}`.

### 4.3 Restore flow

1. Resolve the release by tag (`GET /repos/{repo}/releases/tags/{tag}`), find the
   `manifest.enc` asset, and download it with `Accept: application/octet-stream`
   (handle `200` or `302`; never send `Authorization` to the redirected host).
2. Decrypt and authenticate the manifest with the same per-file key and AAD.
3. For each chunk in manifest order: download the asset, verify its ciphertext
   `sha256` against the manifest, decrypt and stream to a `.part` file inside the
   entry directory, verifying the GCM tag at the end of the chunk.
4. Verify the whole-file plaintext `sha256` and size, rename `.part` into place,
   update the cache entry and job so the item is playable/downloadable, and clear
   the offload record (the remote release stays).

### 4.4 Risks and limits

- **No resumable asset uploads.** Each asset is a single `POST`; if a chunk upload
  dies (network drop, timeout, `502`), that chunk restarts from zero. Sequential
  uploads keep it simple; retries and best-effort release deletion handle
  failures. If uplinks are slow or flaky, a smaller `GITHUB_OFFLOAD_CHUNK_BYTES`
  reduces wasted work per failure at the cost of more requests.
- **Client and server timeouts.** undici defaults to 300 s headers/body timeouts,
  and real-world reports show `HeadersTimeoutError` on large release uploads.
  Configure a long/zero-timeout undici `Agent` (or use `node:https`) for uploads
  and downloads. A `502` may leave an empty `starter` asset; deleting the release
  cleans it up.
- **2 GiB hard cap.** Confirmed by docs ("under 2 GiB") and by real failures at
  the boundary. The default and clamp keep every ciphertext asset safely below
  it. If GitHub ever lowers the cap, lower the default chunk size.
- **1,000 assets per release.** 999 chunks + manifest; a tiny configured chunk
  size limits max file size per release. Splitting one file across releases is
  not in the contract; fail with a clear error instead.
- **Rate limits.** Primary: 5,000 authenticated requests/hour. Secondary limits
  include 100 concurrent requests, 900 points/minute per endpoint, **80
  content-generating requests/minute and 500 content-generating requests/hour**
  (release creation and asset uploads are `POST`s), and are "subject to change
  without notice" ([Rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).
  With 2 GB chunks, upload time dominates and request counts are tiny; with many
  small chunks or rapid `offload-all` bursts, throttle/queue (the single sequential
  queue already does this).
- **Acceptable use / no SLA.** GitHub can throttle file hosting or suspend
  accounts for significantly excessive use, and says Git is not a backup tool.
  Keep the storage repo private, use it for modest personal offload, do not turn
  it into a public mirror/CDN, and do not treat the remote as the only copy of
  anything irreplaceable. Download URLs have broken before
  ([HN 29368378](https://news.ycombinator.com/item?id=29368378)).
- **Private-repo token scopes.** Use a **fine-grained PAT** limited to the single
  storage repo with **Contents: read/write** (release creation/asset upload/delete
  need Contents write; asset download needs Contents read
  ([release assets API](https://docs.github.com/en/rest/releases/assets?apiVersion=2022-11-28),
  [fine-grained permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens))),
  or a classic PAT with the broad `repo` scope. The token is server-side only and
  must never appear in API responses, logs, or error messages. The passphrase is
  a separate secret: GitHub only ever sees ciphertext, and the token cannot
  decrypt anything; losing the passphrase makes the offloaded data unrecoverable.
- **Redirect handling.** Download endpoints redirect to a signed URL on another
  host. Node 24's `fetch` strips `Authorization` on cross-origin redirects
  (verified locally: a redirect from `127.0.0.1` to `localhost` delivered
  `auth: null`), but the server should still handle redirects explicitly
  (`redirect: "manual"` then re-request the signed URL without auth) so the
  behavior does not depend on client internals or test fakes. Never log the signed
  URL.
- **Storage repo must not be empty.** Create it with a README/initial commit;
  creating a release on an empty repo fails (see [Soroka#3](https://github.com/AndyShaman/Soroka/issues/3)).
- **Orphaned releases.** Restore leaves the remote release in place by contract.
  Deleting an offloaded cache entry drops the record and best-effort deletes the
  release (look it up by tag or persist `release_id` internally). If the delete
  fails, or if a file is restored and then offloaded again (new tag), the old
  release remains until cleaned up manually or by a future pruning task. Partial
  releases from failed uploads that could not be deleted lack a manifest and are
  not restorable.

### 4.5 Why Releases win over the alternatives here

- **vs git files**: 100 MiB hard block; history bloat; "Git is not designed to
  serve as a backup tool".
- **vs Git LFS**: 2 GB per-file cap on Free/Pro, 10 GiB quota, every download
  burns metered bandwidth, and LFS pointers still live in git history.
- **vs Packages / GHCR (ORAS)**: GHCR container storage/bandwidth is currently
  free and allows 10 GB layers, but needs OCI registry auth/protocol, has a
  documented 10-minute upload timeout, and is also bounded by AUP bandwidth rules.
  It is the fallback if single blobs > 2 GiB were ever required.
- **vs Actions artifacts/cache**: expire (90 days default), small quotas, not a
  storage product.
- **Releases assets**: single REST API, no extra protocol, 2 GiB per asset is a
  good fit for the 2 GB chunk target, no quota or expiry, and the same mechanism
  open-source projects already use to ship multi-GB binaries.

## 5. Operational notes

### 5.1 Environment variables (server-side only; values never logged or returned)

| Variable | Default | Notes |
| --- | --- | --- |
| `GITHUB_OFFLOAD_TOKEN` | _(unset)_ | Fine-grained PAT scoped to the storage repo with **Contents: read/write**, or classic PAT with `repo` scope. Never expose in API responses, logs, or errors. |
| `GITHUB_OFFLOAD_REPO` | _(unset)_ | `owner/name` of the private storage repo. |
| `GITHUB_OFFLOAD_PASSPHRASE` | _(unset)_ | Client-side encryption passphrase; kept separate from the token; never sent to GitHub. |
| `GITHUB_OFFLOAD_CHUNK_BYTES` | `2000000000` | Plaintext bytes per chunk; clamped to at most `2147483648 - 1024 = 2147482624`. |
| `GITHUB_OFFLOAD_API_URL` | `https://api.github.com` | Overridable for tests/fake GitHub. |
| `GITHUB_OFFLOAD_UPLOADS_URL` | `https://uploads.github.com` | Overridable for tests/fake GitHub. |

Configured = token + repo + passphrase all set. `GET /api/github/status` returns
`{"configured":bool,"repo":string|null,"chunkBytes":number,"maxChunkBytes":number,"reason":string|null}`
where `reason` names missing variables, never values. `.env.example` should carry
placeholders only.

### 5.2 Creating the private storage repo

1. Create a **private** repo with an initial commit, e.g.
   `gh repo create <owner>/<repo> --private --add-readme` (a dedicated repo is
   cleanest; it holds no code, only `offload-*` releases/tags).
2. Create a fine-grained PAT limited to that repo with **Contents: read/write**
   (or a classic token with `repo` scope if fine-grained tokens are unavailable).
   Fine-grained tokens are preferable because they cannot touch other repos.
3. Generate a long random passphrase and store it separately from the token (for
   example in the server's environment/secret store, never in the storage repo).
4. Configure the env vars, restart, and check `GET /api/github/status`.

### 5.3 Delete, restore, and cache behavior

- `GET /dl/:id` (and `/dl/:id/:filename`) on an offloaded entry with no local file
  returns `409` JSON `{"error":"File is stored on GitHub - restore it first","code":"OFFLOADED"}`.
- `POST /api/github/offload` / `offload-all` queue ready local entries; the single
  background queue processes one file at a time; offload state is persisted across
  restarts and attached to jobs, SSE snapshots, and cache entries.
- `POST /api/github/restore` downloads, decrypts, verifies, and re-materializes
  the local file; on success the offload record is cleared and the entry returns
  to normal local state. **The remote release stays.**
- Deleting an offloaded cache entry (`DELETE /api/cache/:id`, `DELETE /api/jobs/:id`)
  drops the record and best-effort deletes the remote release. `POST
  /api/cache/purge` skips offloaded entries because they use no local disk.
- Re-offloading a restored file creates a new release with a new `epochMs` tag;
  the old release is not deleted automatically — clean it up manually or add a
  future pruner that deletes `offload-*` releases whose id is no longer in the
  offload store.

### 5.4 First-run checklist

- [ ] Storage repo is private, has an initial commit, and the token is scoped to
      it (Contents read/write).
- [ ] `GET /api/github/status` reports `configured: true` with the expected repo
      and chunk size.
- [ ] Offload one small file; confirm the release has `chunk-0000.enc` and
      `manifest.enc`, sizes match, and the local file was removed only after both
      uploaded.
- [ ] Restore that file; confirm the SHA-256 matches, the item plays/downloads
      again, and the release remains.
- [ ] Delete an offloaded entry; confirm the release is removed (or note the
      orphan if deletion fails).
- [ ] Check server logs for any accidental token/passphrase/signed-URL output
      (there must be none).

## References

- GitHub Docs — About large files on GitHub: https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github
- GitHub Docs — About Git Large File Storage: https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-git-large-file-storage
- GitHub Docs — Git LFS billing: https://docs.github.com/en/billing/concepts/product-billing/git-lfs
- GitHub Docs — About releases: https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases
- GitHub Docs — REST API release assets: https://docs.github.com/en/rest/releases/assets?apiVersion=2022-11-28
- GitHub Docs — REST API releases: https://docs.github.com/en/rest/releases/releases?apiVersion=2022-11-28
- GitHub Docs — API versions: https://docs.github.com/en/rest/about-the-rest-api/api-versions
- GitHub Docs — Rate limits for the REST API: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- GitHub Docs — Acceptable Use Policies: https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies
- GitHub Docs — Terms for Additional Products and Features: https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features
- GitHub Docs — GitHub Packages billing: https://docs.github.com/en/billing/concepts/product-billing/github-packages
- GitHub Docs — Working with the Container registry: https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry
- GitHub Docs — GitHub Actions billing: https://docs.github.com/en/billing/concepts/product-billing/github-actions
- GitHub Docs — Actions limits: https://docs.github.com/en/actions/reference/limits
- GitHub Docs — Removing workflow artifacts (90-day default): https://docs.github.com/en/actions/how-tos/manage-workflow-runs/remove-workflow-artifacts
- GitHub Docs — Managing personal access tokens: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens
- GitHub Docs — Fine-grained PAT permissions: https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
- GitHub CLI — `gh release upload`: https://cli.github.com/manual/gh_release_upload
- Node.js docs — Crypto (scrypt defaults, AES-GCM): https://nodejs.org/docs/latest-v24.x/api/crypto.html
- undici docs — Client timeouts: https://undici.nodejs.org/api/Client
- NIST SP 800-38D (AES-GCM): https://nvlpubs.nist.gov/nistpubs/legacy/sp/nistspecialpublication800-38d.pdf
- age spec: https://age-encryption.org/v1
- libsodium secretstream: https://doc.libsodium.org/secret-key_cryptography/secretstream
- Google Tink streaming AEAD: https://developers.google.com/tink/streaming-aead
- restic design: https://restic.readthedocs.io/en/stable/100_references.html
- ORAS + GHCR: https://oras.land/docs/compatible_oci_registries/
- Release-upload tools: https://goreleaser.com/, https://www.electron.build/docs/publish/, https://github.com/softprops/action-gh-release, https://github.com/ncipollo/release-action, https://github.com/tauri-apps/tauri-action
- Upload-timeout reports: https://github.com/softprops/action-gh-release/issues/549, https://github.com/tauri-apps/tauri-action/issues/605, https://github.com/PyGithub/PyGithub/issues/693, https://github.com/octokit/octokit.net/issues/2045, https://github.com/cli/cli/issues/3252, https://github.com/travis-ci/dpl/issues/796
- Release-as-storage community projects: https://github.com/Xzar-x/github-release-dotfiles-backup, https://github.com/NickoScope/nickol-knx-mcp/blob/main/skills/ha-git-backup/scripts/backup_offsite.sh, https://github.com/AaronConlon/upy, https://github.com/teleplank/teledrop, https://github.com/Aitherium/awrtifact, https://github.com/TiSenT001/assetforge-team-library, https://github.com/itsabdullahaamir/coursevault-files, https://daviddwlee84.github.io/Minecraft/java-server/backup
- Community discussion: https://news.ycombinator.com/item?id=45714002, https://buzzheavier.com/blog/exploit_github, https://news.ycombinator.com/item?id=29368378, https://stackoverflow.com/questions/71999732/why-not-use-a-github-gist-to-distribute-files
- 2 GiB / empty-repo failures: https://github.com/flashinfer-ai/flashinfer/issues/3257, https://github.com/mihakralj/vyos-ls1046a-build/issues/23, https://github.com/AndyShaman/Soroka/issues/3
- Backup-tool backend docs: https://github.com/restic/restic#backends, https://rclone.org/overview/, https://kopia.io/docs/repositories/, https://git-annex.branchable.com/special_remotes/, https://github.com/garethgeorge/backrest
- Live release data (`releases/latest` API, 2027-01-02): https://github.com/ollama/ollama/releases, https://github.com/electron/electron/releases, https://github.com/godotengine/godot/releases, https://github.com/obsproject/obs-studio/releases, https://github.com/git-for-windows/git/releases, https://github.com/NationalSecurityAgency/ghidra/releases
- LFS examples: https://github.com/Revolutionary-Games/Thrive, https://github.com/CopilotKit/CopilotKit/pull/3238, https://github.com/EdwinZhanCN/Lumilio-Assets
