# Building and testing

The toolchain is pinned in `rust-toolchain.toml`; rustup picks it up. A few crates build C
(mimalloc, SQLite, ring), so building also needs a C compiler; nothing needs `cmake` or C++.

```bash
cargo test --workspace
```

The web interface is built with Node (24 or later) and embedded when `pacs-server` is compiled
(`crates/pacs-server/build.rs`, from `ui/dist`, or from the directory in `PACS_UI_DIST`).
Without a build, the server still works and `/ui/` says how to make one. The Docker image
builds it in a stage of its own.

```bash
(cd ui && npm ci && npm run build)
cargo build --release -p pacs-server
```

For work on the interface, `npm run dev` in `ui/` serves it with hot reload and sends API
requests to a pacs-server on `PACS_DEV_SERVER` (default `http://127.0.0.1:8080`);
`npm run check` type-checks it. Components from shadcn/ui live in `ui/src/components/ui`.

`npm test` builds it and runs the browser tests (`ui/tests`, Playwright in Chromium; once:
`npx playwright install chromium`). No server is needed: `ui/tests/pacs.ts` answers every
request, from the answers a test gives, by default the ones in `ui/tests/fixtures`. Those were
recorded by `ui/tests/record.mjs` from a pacs-server holding only the DICOM files of this
repository, the viewer's by `ui/tests/record-viewer.mjs` (one data set of `ui/tests/data` at a
time: `prostate-dce` or `kidney-seg`). A request no test answers fails the test.

On Windows, a static build (no Visual C++ runtime needed) is what CI and the release do:

```powershell
$env:RUSTFLAGS = "-C target-feature=+crt-static"
cargo build --release -p pacs-server
```

The Postgres tests run only when `PACS_TEST_POSTGRES_URL` names a server; each test makes a
database of its own there. Every index test, the server tests and the reference comparison then
run on Postgres as well as SQLite:

```bash
docker run -d --rm --name pacs-rs-test-pg -p 127.0.0.1:15432:5432 -e POSTGRES_PASSWORD=test \
  postgres:18.6-alpine
PACS_TEST_POSTGRES_URL=postgres://postgres:test@127.0.0.1:15432 cargo test --workspace
docker stop pacs-rs-test-pg
```

Connections to Postgres are not encrypted yet (no TLS); keep the database on the same host or
private network.

The S3 tests run only when `PACS_TEST_S3_ENDPOINT` is set; against a throwaway SeaweedFS:

```bash
docker run -d --rm --name pacs-rs-test-s3 -p 127.0.0.1:18333:8333 chrislusf/seaweedfs:4.48 server -s3
curl -X PUT http://127.0.0.1:18333/pacs-test
PACS_TEST_S3_ENDPOINT=http://127.0.0.1:18333 cargo test --workspace
docker stop pacs-rs-test-s3
```

The interoperability tests of DIMSE are ignored unless asked for; they need DCMTK (on `PATH`, or
in `PACS_TEST_DCMTK_BIN`) and a Python with pynetdicom (`PACS_TEST_PYTHON`, default `python3`):

```bash
cargo test -p pacs-dimse --test interop -- --ignored
```

## Test data

The tests of query and retrieve over DIMSE store, search and send **real DICOM**: two files
made by scanners, a CT and an MR, taken unchanged from pydicom's test data
(`crates/pacs-core/tests/data/pydicom`, with their origin and terms). They are read by
`pacs_core::real::RealSeries` (feature `real`, for tests only). To get several patients,
studies and series out of one image, it writes the file under other identifiers: the UIDs,
the Patient ID, the Accession Number, the Study ID, the series and instance numbers, and
what a test sets by name (a patient's name, a study's date, a modality). The pixel data and
every other attribute are the scanner's, and the tests compare what arrives with those
pixels. A test that searches thousands of studies and retrieves none fills the index with
the file's header alone.

The sample study of `docs/sample` is for the documentation, not for tests: its pixels are
real, but its DICOM headers were written by a script.

No test makes an image up. The files are in `crates/pacs-core/tests/data/pydicom`, with where
each comes from and under what terms: a CT and an MR of one frame, an MR of ten frames, the
MRs in JPEG-LS, and a nuclear medicine image in lossy JPEG. What no file at hand has is made
by altering one: `RealSeries::refragmented` cuts the real JPEG-LS codestreams into other
fragments, and `AlteredFile` is the CT with elements written wrongly in place of its own
(elements in UN, lengths that lie), for the tests of what a reader must survive.

## TLS to Postgres

`the_index_over_tls` (`crates/pacs-server/tests/server.rs`) needs a Postgres that speaks TLS
with a certificate the test can check. `scripts/postgres-tls.sh` makes an authority and a
certificate for 127.0.0.1, starts the server in Docker and prints the two variables the test
reads:

```bash
export $(scripts/postgres-tls.sh /tmp/pacs-pg-tls)
cargo test -p pacs-server --test server tls
```

Without them the test is skipped; CI sets them.

## Comparing with a reference server

`crates/pacs-server/tests/reference.rs` stores the same files (those above) in pacs-rs and in a
reference DICOMweb server, makes the same requests to both and compares the answers tag by tag,
frame by frame and file by file. The reference is Orthanc 26.9.1 (core 1.13.0) with its DICOMweb plugin;
pacs-rs aims to be compatible with it. Deliberate differences are listed in the test, each with
its reason. The test runs only when `PACS_TEST_REFERENCE_URL` is set:

```bash
docker run -d --rm --name pacs-rs-reference -p 127.0.0.1:18042:8042 \
  -e DICOM_WEB_PLUGIN_ENABLED=true -e ORTHANC__AUTHENTICATION_ENABLED=false \
  orthancteam/orthanc:26.9.1
PACS_TEST_REFERENCE_URL=http://127.0.0.1:18042/dicom-web cargo test -p pacs-server --test reference
docker stop pacs-rs-reference
```

## The audit schema

Every audit message is validated against the schema of DICOM PS3.15 A.5.1.1
(`crates/pacs-audit/tests/`, with how the file was made) when `PACS_TEST_XMLLINT` names
`xmllint` (Debian and Ubuntu: `libxml2-utils`); without it those checks are skipped:

```bash
PACS_TEST_XMLLINT=xmllint cargo test -p pacs-audit -p pacs-server --test schema --test audit
```

## The documentation's examples

A page of `docs/` shows a request as a `curl` command after `$ ` in a `console` block, and
its answer as the `json` block right after it. `crates/pacs-server/tests/docs.rs` reads the
pages named in its `PAGES`, gives each an empty server, sends the commands in order and
compares each answer with the block: whole, except where the page says `"..."`, which stands
for any value (a time, an address). A command must be answered 2xx, or with the `HttpStatus`
its block shows.

```bash
cargo test -p pacs-server --test docs
```

- A failure prints the server's answer, ready to paste into the page.
- `@name` in a command reads `docs/sample/name`: the three slices of the sample study, which
  the book also publishes for the reader to download. They are three slices
  of a public CT ([The sample study](sample-study.md) says which, and how they were
  made); the test holds each file's SHA-256 and says so when one changes. The script that
  wrote them has its own tests, which need nibabel and pydicom; CI installs both, and here:
  `uv run --with nibabel==5.3.2 --with numpy --with pydicom==3.0.1 python -m unittest scripts/test_sample_from_lits.py`.
- Only the `curl` options the pages use are known (`-s`, `-X`, `-H`, `-d`, `--data-binary`,
  `-o`), and only `http://127.0.0.1:8080`: anything else fails, so that a command is never run
  as something other than what the page says.
- A page with a `$ curl` line that is not in `PAGES` fails the test.
- Commands that cannot be run this way (Docker, a login on another host) go in a `bash` block,
  which is not run.

## The API's description

Each handler of the REST API carries its description in a `#[utoipa::path]` attribute: the
method and path, the parameters, the answers by status. The router is built from those
attributes (`pacs_rest::router_with_api`), so a route cannot be served without a description
or described without being served. The answers' fields are the types of
`crates/pacs-rest/src/schema.rs`.

- **The server** serves the description at `/openapi.json`.
- **The reference page**, `docs/api-reference.md`, is written from it, with each request's
  permission taken from the login's own rule (`auth::right_for`):

  ```bash
  cargo run -p pacs-server --example api_reference
  ```

  `crates/pacs-server/tests/api_reference.rs` fails while the page is not what that command
  writes, so after changing a description, run it and commit the page.
- **The answers are checked against the description**: `crates/pacs-rest/tests/api.rs` reads
  every answer into its type, and the types refuse a field they do not name. A field added
  to an answer fails there until it is described.

## The settings page

`docs/settings.md` is written by hand, and `crates/pacs-server/tests/settings_page.rs` holds
it to the program: every setting the program takes must be on the page, every variable on
the page must be one the program reads, and a default written on the page in code style must
be the program's. After adding a setting, the test says what the page lacks.


## Another name

What the server calls itself is fixed when it is built, by `PACS_PRODUCT_NAME` (default
`pacs-rs`): 1 to 16 letters, digits, `-` and `_`. A build for a double-blind review, say,
names nothing of the project:

```bash
docker build --build-arg PACS_PRODUCT_NAME=PACS -t pacs:review .
PACS_PRODUCT_NAME=PACS cargo build --release -p pacs-server      # without Docker; build ui/ with VITE_PRODUCT_NAME=PACS first
```

The name goes where a program names itself: the Manufacturer of the key-image notes and
documents the server makes, its Implementation Version Name (`PACS 0.19.0`; with the version,
16 characters at most), its default AE title (the name in capitals, letters and digits only:
`PACS`), the agent of its HTTP warnings, the title of its API's description, the defaults of
`PACS_AUTH_ISSUER`, `PACS_AUDIT_SOURCE_ID` and the Windows service, and the prefix of what the
web interface keeps in the browser. Messages, help and the API's descriptions say "this
server". An install built under one name keeps what it stored when it is rebuilt under another;
only the browser's saved settings start afresh.
