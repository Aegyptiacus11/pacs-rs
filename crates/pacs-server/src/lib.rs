//! The server: settings, assembly of the HTTP application, and serving it.
//!
//! Settings come from flags or `PACS_*` environment variables. Secrets (the S3 keys) come
//! only from the environment, or from a file named by the variable with `_FILE` appended
//! (Docker and Portainer secrets), never from flags, which other users can read in `ps`.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use anyhow::{Context, bail};
use axum::Router;
use axum::http::{HeaderName, HeaderValue, Method, header};
use axum::routing::get;
use clap::Parser;
use pacs_archive::{Archive, Compression};
use pacs_dimse::{AeTitle, RemoteAe};
use pacs_index::Index;
use pacs_store::{S3Config, Store};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::trace::{DefaultOnResponse, TraceLayer};
use tracing::Level;

mod annotations;
pub mod api;
pub mod audit;
pub mod audit_forward;
mod audit_routes;
pub mod auth;
pub mod auth_schema;
pub mod checks;
pub mod consistency;
mod dimse_tls;
pub mod forward;
pub mod limits;
pub mod metrics;
mod modalities;
pub mod oidc;
pub mod projects;
mod protocols;
mod scope;
mod server_page;
pub mod trash;
mod ui;
mod window_presets;
mod worklist;

#[derive(Debug, Clone, Parser)]
#[command(
    name = "pacs-server",
    version,
    about = "A PACS: DICOMweb, a REST API and DIMSE"
)]
pub struct Settings {
    /// Address to listen on.
    #[arg(long, env = "PACS_LISTEN", default_value = "127.0.0.1:8080")]
    pub listen: SocketAddr,

    /// Public URL of the DICOMweb root, for Retrieve URLs. Without it they are built from
    /// each request's Host and X-Forwarded-* headers.
    #[arg(long, env = "PACS_BASE_URL")]
    pub base_url: Option<String>,

    /// Path the DICOMweb root is served under.
    #[arg(long, env = "PACS_DICOMWEB_PATH", default_value = "/dicom-web")]
    pub dicomweb_path: String,

    /// The index: a SQLite file (created if missing), or `postgres://user@host/database`
    /// with the password in PACS_INDEX_PASSWORD (or PACS_INDEX_PASSWORD_FILE).
    #[arg(long, env = "PACS_INDEX", default_value = "data/index.sqlite")]
    pub index: String,

    /// TLS to a Postgres index: `prefer` (encrypted when the server offers it, its
    /// certificate not checked), `verify-full` (encrypted, and the certificate must be
    /// good for the host in PACS_INDEX), or `off`.
    #[arg(long, env = "PACS_INDEX_TLS", value_enum, default_value = "prefer")]
    pub index_tls: IndexTls,

    /// The certificate authority (PEM) that signed the Postgres server's certificate, for
    /// `verify-full`. Without it, the web's root certificates.
    #[arg(long, env = "PACS_INDEX_CA_FILE")]
    pub index_ca_file: Option<PathBuf>,

    /// Where files go: `file:<directory>` or `s3://<bucket>[/<prefix>]`.
    #[arg(long, env = "PACS_STORAGE", default_value = "file:data/files")]
    pub storage: String,

    /// S3 endpoint for a non-AWS store, e.g. `http://localhost:8333`.
    #[arg(long, env = "PACS_S3_ENDPOINT")]
    pub s3_endpoint: Option<String>,

    #[arg(long, env = "PACS_S3_REGION", default_value = "us-east-1")]
    pub s3_region: String,

    /// Replace an instance that is sent again, instead of keeping the first copy.
    #[arg(long, env = "PACS_OVERWRITE_INSTANCES", default_value_t = false)]
    pub overwrite_instances: bool,

    /// How uncompressed pixel data is stored: `jpeg-ls` (lossless, each frame checked to
    /// decode back exactly) or `off` (as received). Compressed instances are always kept
    /// as received.
    #[arg(long, env = "PACS_COMPRESSION", value_enum, default_value_t = StoredCompression::JpegLs)]
    pub compression: StoredCompression,

    /// Largest accepted request body, in bytes (STOW-RS, uploads).
    #[arg(long, env = "PACS_MAX_UPLOAD_BYTES", default_value_t = 1 << 30)]
    pub max_upload_bytes: usize,

    /// Memory that reading files may take at once beyond the files themselves, in bytes, by
    /// estimate; a file that would take more alone is refused (see docs/dicomweb.md).
    #[arg(long, env = "PACS_MAX_READ_BYTES", default_value_t = pacs_archive::DEFAULT_READ_LIMIT)]
    pub max_read_bytes: u64,

    /// Check that a server with these settings answers on /healthz, exit 0 if it does and
    /// 1 if not, and do nothing else: a health check for images without a shell or curl.
    #[arg(long)]
    pub healthcheck: bool,

    /// A TOML file of settings, by name without PACS_ and in lower case (`listen =
    /// "0.0.0.0:8080"`, `trash_days = 30`): see `load_settings`. The command line and the
    /// PACS_* variables take precedence over it; secrets are never read from it.
    #[arg(long, env = "PACS_CONFIG")]
    pub config: Option<std::path::PathBuf>,

    /// Write the log to this directory, one file a day (`pacs-server.<date>.log`), rather
    /// than to standard output; a Windows service has no console. RUST_LOG still filters it.
    #[arg(long, env = "PACS_LOG_DIR")]
    pub log_dir: Option<std::path::PathBuf>,

    /// With PACS_LOG_DIR: how many daily files to keep, the oldest removed past it.
    #[arg(long, env = "PACS_LOG_DAYS", default_value_t = 30, value_parser = clap::value_parser!(u64).range(1..))]
    pub log_days: u64,

    /// Windows: install pacs-server as a service that starts with the machine, runs as
    /// its own account (NT SERVICE\<name>) with the settings of --config, and starts again
    /// after a failure; see docs/windows.md. Needs an administrator.
    #[arg(long, requires = "config", conflicts_with_all = ["uninstall_service", "windows_service", "healthcheck", "check_files", "consistency"])]
    pub install_service: bool,

    /// Windows: stop and remove the service of --service-name. Needs an administrator.
    #[arg(long, conflicts_with_all = ["windows_service", "healthcheck", "check_files", "consistency"])]
    pub uninstall_service: bool,

    /// Windows: run as the service, under the service manager. What --install-service
    /// writes in the service's command line, not for a console.
    #[arg(long, requires = "config", conflicts_with_all = ["healthcheck", "check_files", "consistency"])]
    pub windows_service: bool,

    /// Windows: the name of the service for --install-service, --uninstall-service and
    /// --windows-service.
    #[arg(long, default_value = pacs_core::product::PRODUCT)]
    pub service_name: String,

    /// Check every stored file against the index (its size and SHA-256), say what failed,
    /// exit 1 if anything did and 0 if not, and do nothing else: see `pacs_server::checks`.
    #[arg(long)]
    pub check_files: bool,

    /// Compare the store with the index (files no entry names, entries whose file is gone),
    /// say what differs, exit 1 if anything does, and do nothing else: see
    /// `pacs_server::consistency`.
    #[arg(long)]
    pub consistency: bool,

    /// With --consistency: index again the files that read as DICOM, and remove the entries
    /// whose file is gone, in the audit trail. Never deletes a file.
    #[arg(long, requires = "consistency")]
    pub repair: bool,

    /// With --consistency: files written this many seconds ago or less are left out, an
    /// instance being stored having its file a moment before its entry. 0 for a copy nothing
    /// writes to, such as a restored backup.
    #[arg(long, requires = "consistency", default_value_t = 600)]
    pub grace: u64,

    /// Days a deleted resource stays in the trash, restorable, before its files go: see
    /// `pacs_server::trash`. 0: deleted at once.
    #[arg(long, env = "PACS_TRASH_DAYS", default_value_t = 30)]
    pub trash_days: u64,

    /// Rules that forward what arrives to other AEs, comma-separated, each
    /// `destination[:Key=value|value;Key=value]`: the destination a remote AE of
    /// PACS_DIMSE_MOVE_DESTINATIONS by its id, the keys among PatientID, PatientName,
    /// AccessionNumber, StudyDescription, StudyID, ReferringPhysicianName, Modality,
    /// SeriesDescription and Project (see `pacs_server::forward`). None by default.
    #[arg(long, env = "PACS_FORWARD", value_delimiter = ',')]
    pub forward: Vec<forward::ForwardRule>,

    /// Seconds a study stays quiet, no instance of it stored, before the rules forward it.
    #[arg(long, env = "PACS_FORWARD_AFTER", default_value_t = 30)]
    pub forward_after: u64,

    /// Check a stored file against the index again once its last check is this many days old,
    /// in the background, one file at a time. 0: no scheduled checks.
    #[arg(long, env = "PACS_CHECK_FILES_DAYS", default_value_t = 30)]
    pub check_files_days: u64,

    /// Origins browsers may call from, comma-separated, or `*`. None by default.
    #[arg(long, env = "PACS_CORS_ORIGINS", value_delimiter = ',')]
    pub cors_origins: Vec<String>,

    /// Serve the web interface at /ui/ (`/` redirects there). Without PACS_AUTH whoever
    /// reaches it can delete, as with the REST API.
    #[arg(long, env = "PACS_UI", default_value_t = true, action = clap::ArgAction::Set)]
    pub ui: bool,

    /// Ask for a login on every HTTP route but /healthz and the web interface's files (see
    /// `pacs_server::auth`). Needs PACS_AUTH_SECRET (or PACS_AUTH_SECRET_FILE), the signing
    /// secret of at least 32 bytes, and for the first start PACS_ADMIN_PASSWORD (or
    /// PACS_ADMIN_PASSWORD_FILE). Off by default: anyone who reaches the server can then read
    /// and delete everything.
    #[arg(long, env = "PACS_AUTH", default_value_t = false, action = clap::ArgAction::Set)]
    pub auth: bool,

    /// The login of the first administrator, made when PACS_AUTH is on and there is no user.
    #[arg(long, env = "PACS_ADMIN_LOGIN", default_value = "admin")]
    pub admin_login: String,

    /// Send the refresh cookie over HTTPS only. Turn off only to try the login over plain
    /// HTTP on localhost.
    #[arg(long, env = "PACS_AUTH_COOKIE_SECURE", default_value_t = true, action = clap::ArgAction::Set)]
    pub auth_cookie_secure: bool,

    /// The path of the refresh cookie as the browser sees it, when a proxy serves this server
    /// under a prefix, e.g. `/pacs/auth`. By default `/auth`.
    #[arg(long, env = "PACS_AUTH_COOKIE_PATH")]
    pub auth_cookie_path: Option<String>,

    /// The name this server gives itself in the access tokens of tools: their issuer (`iss`)
    /// and audience (`aud`), and what a tool may name as `resource` when it asks for one.
    #[arg(long, env = "PACS_AUTH_ISSUER", default_value = pacs_core::product::PRODUCT)]
    pub auth_issuer: String,

    /// Sign in through this OpenID provider (its issuer, exactly as its discovery document
    /// names it) instead of with passwords: see `pacs_server::oidc`. Needs PACS_AUTH, and
    /// PACS_OIDC_CLIENT_ID, PACS_OIDC_CLIENT_SECRET (or ..._FILE) and PACS_OIDC_REDIRECT_URL.
    /// With it, no password signs anyone in.
    #[arg(long, env = "PACS_OIDC_ISSUER")]
    pub oidc_issuer: Option<String>,

    /// This server's client id at the provider.
    #[arg(long, env = "PACS_OIDC_CLIENT_ID")]
    pub oidc_client_id: Option<String>,

    /// Where the provider sends the browser back: this server's `/auth/oidc/callback` as the
    /// browser reaches it, e.g. `https://pacs.example.org/auth/oidc/callback`. Registered as
    /// a redirect URI of the client at the provider.
    #[arg(long, env = "PACS_OIDC_REDIRECT_URL")]
    pub oidc_redirect_url: Option<String>,

    /// The scopes asked for at sign-in, space-separated; `openid` among them.
    #[arg(long, env = "PACS_OIDC_SCOPES", default_value = "openid email profile")]
    pub oidc_scopes: String,

    /// What a tool's access token from the provider must name as its audience (`aud`), and
    /// what the tool asks for as `resource` (RFC 8707). By default the origin of
    /// PACS_OIDC_REDIRECT_URL, e.g. `https://pacs.example.org`.
    #[arg(long, env = "PACS_OIDC_AUDIENCE")]
    pub oidc_audience: Option<String>,

    /// The role of an account made at its first sign-in through the provider.
    #[arg(long, env = "PACS_OIDC_ROLE", default_value = "reader")]
    pub oidc_role: String,

    /// Email addresses, comma-separated, whose accounts get the role admin when they sign in
    /// through the provider and the provider says it verified the address. None by default.
    #[arg(long, env = "PACS_OIDC_ADMINS", value_delimiter = ',')]
    pub oidc_admins: Vec<String>,

    /// Serve `GET /metrics` (Prometheus) on this address, apart from the rest: e.g.
    /// `127.0.0.1:9100`. Off by default.
    #[arg(long, env = "PACS_METRICS_LISTEN")]
    pub metrics_listen: Option<std::net::SocketAddr>,

    /// Seconds a client has to send a request's head (see `pacs_server::limits`); 0: no
    /// limit.
    #[arg(long, env = "PACS_HEADER_TIMEOUT", default_value_t = 30)]
    pub header_timeout: u64,

    /// Seconds a request's body may pause before the request fails; 0: no limit.
    #[arg(long, env = "PACS_BODY_TIMEOUT", default_value_t = 60)]
    pub body_timeout: u64,

    /// Seconds within which a request without a body (GET, HEAD, DELETE, OPTIONS) must be
    /// answered, or it gets 503; 0: no limit.
    #[arg(long, env = "PACS_REQUEST_TIMEOUT", default_value_t = 300)]
    pub request_timeout: u64,

    /// Seconds a write to a client may stall before its connection is closed; 0: no limit.
    #[arg(long, env = "PACS_WRITE_TIMEOUT", default_value_t = 60)]
    pub write_timeout: u64,

    /// Connections open at once; further ones wait to be accepted. 0: no bound.
    #[arg(long, env = "PACS_MAX_CONNECTIONS", default_value_t = 1024)]
    pub max_connections: usize,

    /// Requests served at once; one more gets 503. 0: no bound.
    #[arg(long, env = "PACS_MAX_REQUESTS", default_value_t = 256)]
    pub max_requests: usize,

    /// Requests served at once for one address; one more gets 429. Behind a reverse proxy
    /// every request has the proxy's address: raise it, or 0 for no bound.
    #[arg(long, env = "PACS_MAX_REQUESTS_PER_CLIENT", default_value_t = 64)]
    pub max_requests_per_client: usize,

    /// Keep an audit trail in this file (see `pacs_server::audit`): one line per event,
    /// appended, in the format a hospital's audit repository reads. None by default: no
    /// trail. A file that cannot be opened stops the start.
    #[arg(long, env = "PACS_AUDIT_FILE")]
    pub audit_file: Option<PathBuf>,

    /// The name this server reports under in its audit messages (`AuditSourceID`).
    #[arg(long, env = "PACS_AUDIT_SOURCE_ID", default_value = pacs_core::product::PRODUCT)]
    pub audit_source_id: String,

    /// Send the audit trail to this audit record repository as well, over TLS: `host` or
    /// `host:port` (6514 unless given). Needs PACS_AUDIT_FILE, which is what is sent.
    #[arg(long, env = "PACS_AUDIT_REPOSITORY")]
    pub audit_repository: Option<String>,

    /// The certificate authorities (PEM) that sign the repository's certificate.
    #[arg(long, env = "PACS_AUDIT_REPOSITORY_CA_FILE")]
    pub audit_repository_ca_file: Option<PathBuf>,

    /// The certificate this server shows the repository, with its chain (PEM), and
    #[arg(long, env = "PACS_AUDIT_REPOSITORY_CERT_FILE")]
    pub audit_repository_cert_file: Option<PathBuf>,

    /// its private key (PEM).
    #[arg(long, env = "PACS_AUDIT_REPOSITORY_KEY_FILE")]
    pub audit_repository_key_file: Option<PathBuf>,

    /// Address DIMSE (C-ECHO, C-STORE) listens on, e.g. `0.0.0.0:11112`. None by default:
    /// no DIMSE port is opened.
    #[arg(long, env = "PACS_DIMSE_LISTEN")]
    pub dimse_listen: Option<SocketAddr>,

    /// This server's AE title: what remote AEs call it, and what it calls them as.
    #[arg(long, env = "PACS_DIMSE_AE_TITLE", default_value = pacs_core::product::DEFAULT_AE_TITLE)]
    pub dimse_ae_title: AeTitle,

    /// Further AE titles accepted on the same port, comma-separated.
    #[arg(long, env = "PACS_DIMSE_EXTRA_AE_TITLES", value_delimiter = ',')]
    pub dimse_extra_ae_titles: Vec<AeTitle>,

    /// The AEs this server can call, comma-separated, each `id=AE_TITLE@host:port`; the id names
    /// it in the REST API (`/modalities/{id}`).
    #[arg(long, env = "PACS_DIMSE_REMOTES", value_delimiter = ',')]
    pub dimse_remotes: Vec<RemoteAe>,

    /// The remote AEs as the server runs: those of PACS_DIMSE_REMOTES, then those added in
    /// the web interface (kept in the index, read when the archive opens). Every clone of
    /// these settings shares it, so the DIMSE server, the REST API and the retriever see one
    /// list, changed while they run.
    #[arg(skip)]
    pub remote_directory: pacs_dimse::Directory,

    /// The remote AEs studies may be sent to, by the id each has in PACS_DIMSE_REMOTES,
    /// comma-separated: the destinations a C-MOVE asked of this server may name. None
    /// unless named.
    #[arg(long, env = "PACS_DIMSE_MOVE_DESTINATIONS", value_delimiter = ',')]
    pub dimse_move_destinations: Vec<String>,

    /// What some of this server's AE titles offer, comma-separated, each
    /// `AE_TITLE=service+service[/syntax|syntax]`: the services among verification, storage,
    /// find, move and get, the transfer syntaxes by UID or `uncompressed`. An AE title not
    /// listed offers every service in every transfer syntax.
    #[arg(long, env = "PACS_DIMSE_CAPABILITIES", value_delimiter = ',')]
    pub dimse_capabilities: Vec<pacs_dimse::Capabilities>,

    /// A C-STORE's data set larger than this many bytes is written to disk as it arrives
    /// (PACS_DIMSE_SPOOL_DIR), so that memory does not grow with it. 0: kept in memory.
    #[arg(long, env = "PACS_DIMSE_SPOOL_FROM", default_value_t = 64 << 20)]
    pub dimse_spool_from: usize,

    /// Where those data sets are written; the system's temporary folder unless set. Checked
    /// at start when this server listens for DIMSE.
    #[arg(long, env = "PACS_DIMSE_SPOOL_DIR")]
    pub dimse_spool_dir: Option<PathBuf>,

    /// Accept associations only from the AE titles of PACS_DIMSE_REMOTES.
    #[arg(long, env = "PACS_DIMSE_KNOWN_CALLERS_ONLY", default_value_t = false)]
    pub dimse_known_callers_only: bool,

    /// Associations served at once; further ones are rejected as busy, to be retried.
    #[arg(long, env = "PACS_DIMSE_MAX_ASSOCIATIONS", default_value_t = 16)]
    pub dimse_max_associations: usize,

    /// Seconds to wait for a remote AE: to connect, for its next message, for an answer.
    #[arg(long, env = "PACS_DIMSE_TIMEOUT", default_value_t = 30)]
    pub dimse_timeout: u64,

    /// A JSON file listing projects: each an AE title whose instances are de-identified on
    /// the way in by its profile (see `pacs_server::projects`). None by default: everything is
    /// stored as received.
    #[arg(long, env = "PACS_PROJECTS")]
    pub projects: Option<PathBuf>,

    /// Where instances a project quarantines are kept, identified, never indexed or served:
    /// `file:<directory>` or `s3://<bucket>[/<prefix>]`. Without it they are refused.
    #[arg(long, env = "PACS_QUARANTINE")]
    pub quarantine: Option<String>,

    /// Seconds to wait between two C-MOVE responses: a remote AE may send none while it sends
    /// a large study to this server.
    #[arg(long, env = "PACS_DIMSE_MOVE_TIMEOUT", default_value_t = 600)]
    pub dimse_move_timeout: u64,

    /// This server's certificate for DIMSE over TLS, with its chain (PEM). With it and its key
    /// the DIMSE port speaks TLS only, and this server shows this certificate to the remote AEs
    /// it calls over TLS.
    #[arg(long, env = "PACS_DIMSE_TLS_CERT_FILE")]
    pub dimse_tls_cert_file: Option<PathBuf>,

    /// The private key of that certificate (PEM).
    #[arg(long, env = "PACS_DIMSE_TLS_KEY_FILE")]
    pub dimse_tls_key_file: Option<PathBuf>,

    /// The certificate authorities (PEM) this server accepts its DIMSE peers by: the callers'
    /// certificates, and those of the remote AEs it calls over TLS.
    #[arg(long, env = "PACS_DIMSE_TLS_CA_FILE")]
    pub dimse_tls_ca_file: Option<PathBuf>,

    /// Whether a caller must show a certificate signed by one of those authorities:
    /// `required`, or `off` to take any caller that speaks TLS.
    #[arg(
        long,
        env = "PACS_DIMSE_TLS_CLIENT_AUTH",
        value_enum,
        default_value = "required"
    )]
    pub dimse_tls_client_auth: ClientAuth,
}

/// Whether the DIMSE listener asks its callers for a certificate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum ClientAuth {
    /// A caller without a certificate signed by a known authority is refused.
    Required,
    /// Any caller that speaks TLS is taken: the connection is encrypted, the caller is
    /// not identified.
    Off,
}

/// How the connection to a Postgres index is protected.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum IndexTls {
    /// Never encrypted.
    Off,
    /// Encrypted when the server offers it; who the server is, is not checked.
    Prefer,
    /// Encrypted, and the server's certificate must chain to a known authority and name
    /// the host connected to. Refused otherwise.
    VerifyFull,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum StoredCompression {
    JpegLs,
    Off,
}

impl From<StoredCompression> for Compression {
    fn from(c: StoredCompression) -> Self {
        match c {
            StoredCompression::JpegLs => Compression::JpegLs,
            StoredCompression::Off => Compression::Off,
        }
    }
}

/// Where the files are kept, parsed from `--storage`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StorageLocation {
    Directory(PathBuf),
    S3 { bucket: String, prefix: String },
}

impl StorageLocation {
    pub fn parse(text: &str) -> anyhow::Result<Self> {
        if let Some(path) = text.strip_prefix("file:") {
            if path.is_empty() {
                bail!("file: storage needs a directory, e.g. file:data/files");
            }
            return Ok(StorageLocation::Directory(PathBuf::from(path)));
        }
        if let Some(rest) = text.strip_prefix("s3://") {
            let (bucket, prefix) = rest.split_once('/').unwrap_or((rest, ""));
            if bucket.is_empty() {
                bail!("s3 storage needs a bucket, e.g. s3://dicom");
            }
            return Ok(StorageLocation::S3 {
                bucket: bucket.to_owned(),
                prefix: prefix.trim_matches('/').to_owned(),
            });
        }
        bail!("storage must be file:<directory> or s3://<bucket>[/<prefix>], not {text:?}")
    }
}

/// A secret from `NAME`, or from the file `NAME_FILE` points to (trailing newline dropped).
pub fn secret(name: &str, env: impl Fn(&str) -> Option<String>) -> anyhow::Result<Option<String>> {
    if let Some(value) = env(name) {
        return Ok(Some(value));
    }
    let file_var = format!("{name}_FILE");
    match env(&file_var) {
        Some(path) => {
            let value = std::fs::read_to_string(&path)
                .with_context(|| format!("reading {file_var} ({path})"))?;
            Ok(Some(value.trim_end_matches(['\n', '\r']).to_owned()))
        }
        None => Ok(None),
    }
}

/// Settings that are secrets: the environment only (or a `_FILE` beside it), never a file of
/// settings that may be read by more people, or kept in a repository.
const SECRET_SETTINGS: [&str; 6] = [
    "index_password",
    "s3_access_key_id",
    "s3_secret_access_key",
    "auth_secret",
    "admin_password",
    "oidc_client_secret",
];

/// How many letters to add, remove or change to make `a` into `b`: what a typo is.
fn edits(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.chars().enumerate() {
        let mut previous = row[0];
        row[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let replaced = previous + usize::from(ca != *cb);
            previous = row[j + 1];
            row[j + 1] = replaced.min(row[j] + 1).min(row[j + 1] + 1);
        }
    }
    row[b.len()]
}

/// The settings from the command line, the `PACS_*` variables and the file of `PACS_CONFIG`
/// (or `--config`), in that order of precedence, then the defaults.
///
/// The file is checked whole before anything starts: a key that names no setting, a value a
/// setting does not take, a secret, or a file that is not TOML stops the start, with every
/// problem in the one error.
pub fn load_settings<I, T>(args: I) -> anyhow::Result<Settings>
where
    I: IntoIterator<Item = T>,
    T: Into<std::ffi::OsString> + Clone,
{
    use clap::{CommandFactory, FromArgMatches, parser::ValueSource};
    let args: Vec<std::ffi::OsString> = args.into_iter().map(Into::into).collect();
    let command = Settings::command();
    let matches = command.clone().try_get_matches_from(&args)?;
    let Some(path) = matches.get_one::<std::path::PathBuf>("config").cloned() else {
        return Ok(Settings::from_arg_matches(&matches)?);
    };
    let at = path.display();
    let text =
        std::fs::read_to_string(&path).with_context(|| format!("PACS_CONFIG: reading {at}"))?;
    let table: toml::Table = text
        .parse()
        .map_err(|e| anyhow::anyhow!("PACS_CONFIG: {at} is not TOML: {e}"))?;
    // each setting with a variable, by its name in the file
    let settings: std::collections::BTreeMap<String, &clap::Arg> = command
        .get_arguments()
        .filter_map(|arg| {
            let env = arg.get_env()?.to_str()?;
            Some((env.strip_prefix("PACS_")?.to_lowercase(), arg))
        })
        .collect();
    let mut problems = Vec::new();
    let mut from_file = Vec::new();
    for (key, value) in &table {
        if SECRET_SETTINGS.contains(&key.as_str()) || key.starts_with("project_secret_") {
            problems.push(format!(
                "{key}: a secret, read from the environment only (PACS_{0} or PACS_{0}_FILE)",
                key.to_uppercase()
            ));
            continue;
        }
        if key == "config" {
            problems.push("config: a file of settings cannot name another".into());
            continue;
        }
        let Some(arg) = settings.get(key) else {
            let close: Vec<&str> = settings
                .keys()
                .filter(|known| edits(known, key) <= 2)
                .map(String::as_str)
                .take(3)
                .collect();
            problems.push(if close.is_empty() {
                format!("{key}: not a setting")
            } else {
                format!("{key}: not a setting (perhaps {})", close.join(", "))
            });
            continue;
        };
        let text = match value {
            toml::Value::String(s) => s.clone(),
            toml::Value::Integer(i) => i.to_string(),
            toml::Value::Boolean(b) => b.to_string(),
            toml::Value::Float(f) => f.to_string(),
            toml::Value::Array(items) => {
                let parts: Option<Vec<String>> = items
                    .iter()
                    .map(|item| match item {
                        toml::Value::String(s) => Some(s.clone()),
                        toml::Value::Integer(i) => Some(i.to_string()),
                        _ => None,
                    })
                    .collect();
                match parts {
                    Some(parts) if arg.get_value_delimiter().is_some() => parts.join(","),
                    Some(_) => {
                        problems.push(format!("{key}: one value, not a list"));
                        continue;
                    }
                    None => {
                        problems.push(format!("{key}: a list of strings or numbers"));
                        continue;
                    }
                }
            }
            other => {
                problems.push(format!(
                    "{key}: a string, a number, true or false, not {}",
                    other.type_str()
                ));
                continue;
            }
        };
        // the value as the command line would take it, alone, so that a wrong one is said now
        let long = arg.get_long().context("a setting without its long name")?;
        let alone = [
            std::ffi::OsString::from("pacs-server"),
            std::ffi::OsString::from(format!("--{long}={text}")),
        ];
        if let Err(e) = Settings::command().try_get_matches_from(alone) {
            let said = e.to_string();
            let first = said
                .lines()
                .next()
                .unwrap_or("")
                .trim_start_matches("error: ");
            problems.push(format!("{key}: {first}"));
            continue;
        }
        // the command line and the variables come first
        let id = arg.get_id().as_str();
        if matches!(
            matches.value_source(id),
            Some(ValueSource::CommandLine | ValueSource::EnvVariable)
        ) {
            continue;
        }
        from_file.push(std::ffi::OsString::from(format!("--{long}={text}")));
    }
    if !problems.is_empty() {
        bail!("PACS_CONFIG: {at}:\n  {}", problems.join("\n  "));
    }
    let mut all = args;
    all.extend(from_file);
    let matches = Settings::command().try_get_matches_from(all)?;
    Ok(Settings::from_arg_matches(&matches)?)
}

/// The daily log files of PACS_LOG_DIR (`pacs-server.<date>.log`, PACS_LOG_DAYS of them
/// kept), or `None` to log to standard output. The directory is made if it is missing; one
/// that cannot be made or written stops the start.
pub fn log_files(
    settings: &Settings,
) -> anyhow::Result<Option<tracing_appender::rolling::RollingFileAppender>> {
    let Some(dir) = &settings.log_dir else {
        return Ok(None);
    };
    let keep = usize::try_from(settings.log_days).context("PACS_LOG_DAYS: too large")?;
    let files = tracing_appender::rolling::RollingFileAppender::builder()
        .rotation(tracing_appender::rolling::Rotation::DAILY)
        .filename_prefix("pacs-server")
        .filename_suffix("log")
        .max_log_files(keep)
        // opens today's file now: a directory that cannot be written to fails here
        .build(dir)
        .with_context(|| format!("PACS_LOG_DIR: {}", dir.display()))?;
    Ok(Some(files))
}

pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// Take up now the moves a stopped server left running, whose heartbeat is older than
/// `stale_after` (see `modalities::jobs`). How many start again.
pub async fn resume_jobs(
    settings: &Settings,
    archive: &Archive,
    stale_after: std::time::Duration,
) -> anyhow::Result<usize> {
    let retriever = retriever(settings, archive, None)?;
    Ok(modalities::jobs::take_up_stale(archive.index(), retriever, stale_after).await?)
}

/// Look for moves left running for the life of the server (see `modalities::jobs`), what a
/// C-GET of theirs brings written to `audit`.
pub fn spawn_job_sweeps(
    settings: &Settings,
    archive: &Archive,
    audit: &audit::Audit,
) -> anyhow::Result<()> {
    let observer: Option<std::sync::Arc<dyn pacs_dimse::Observer>> = audit
        .is_on()
        .then(|| std::sync::Arc::new(audit.clone()) as _);
    let retriever = retriever(settings, archive, observer)?;
    modalities::jobs::spawn_sweeps(archive.index().clone(), retriever);
    Ok(())
}

/// What retrievals from remote AEs go through: the DIMSE settings, and where a C-GET stores
/// what it brings. Projects whose secret is missing are kept as that reason, so that only a
/// retrieval into one of them fails.
fn retriever(
    settings: &Settings,
    archive: &Archive,
    observer: Option<std::sync::Arc<dyn pacs_dimse::Observer>>,
) -> anyhow::Result<std::sync::Arc<modalities::retriever::Retriever>> {
    let projects =
        projects::open_projects_from_env(settings, archive).map_err(|e| format!("{e:#}"));
    Ok(std::sync::Arc::new(modalities::retriever::Retriever::new(
        dimse_config(settings)?,
        settings.dimse_listen.is_some(),
        archive.clone(),
        projects,
        observer,
    )))
}

/// The store `location` names (`file:` or `s3://`), with the S3 settings and keys.
pub fn open_store(location: &str, settings: &Settings) -> anyhow::Result<Store> {
    Ok(match StorageLocation::parse(location)? {
        StorageLocation::Directory(dir) => {
            std::fs::create_dir_all(&dir)
                .with_context(|| format!("creating the storage directory {}", dir.display()))?;
            Store::local(&dir, "")?
        }
        StorageLocation::S3 { bucket, prefix } => {
            let key = |name| {
                secret(name, process_env)?
                    .with_context(|| format!("{name} (or {name}_FILE) is needed for S3 storage"))
            };
            let config = S3Config {
                endpoint: settings.s3_endpoint.clone(),
                region: settings.s3_region.clone(),
                bucket,
                access_key_id: key("PACS_S3_ACCESS_KEY_ID")?,
                secret_access_key: key("PACS_S3_SECRET_ACCESS_KEY")?,
            };
            Store::s3(&config, &prefix)?
        }
    })
}

/// The remote AEs added in the web interface, from the index into the settings' directory,
/// after those of PACS_DIMSE_REMOTES. One with an id or a destination AE title the settings
/// already have stops the server: which one to keep is not for it to guess.
async fn load_remote_aes(settings: &Settings, index: &Index) -> anyhow::Result<()> {
    let directory = dimse_config(settings)?.directory;
    for stored in index
        .remote_aes()
        .await
        .context("reading the remote AEs added in the web interface")?
    {
        if directory.remote(&stored.id).is_some() {
            bail!(
                "remote AE {} is in PACS_DIMSE_REMOTES and was also added in the web interface: remove one of them",
                stored.id
            );
        }
        let remote = modalities::manage::stored_remote(&stored).map_err(|why| {
            anyhow::anyhow!("the remote AE {} kept in the index: {why}", stored.id)
        })?;
        if remote.secure && settings.dimse_tls_ca_file.is_none() {
            bail!(
                "the remote AE {} added in the web interface is reached over TLS: name the \
                 authorities that sign its certificate in PACS_DIMSE_TLS_CA_FILE",
                stored.id
            );
        }
        if stored.may_receive
            && let Some(other) = directory.move_destination(remote.ae_title.as_str())
        {
            bail!(
                "remote AEs {} and {} may both receive studies under the AE title {}: remove one of them",
                other.id,
                stored.id,
                remote.ae_title
            );
        }
        directory.set(remote, stored.may_receive);
    }
    Ok(())
}

/// Open the store and the index the settings name.
pub async fn open_archive(settings: &Settings) -> anyhow::Result<Archive> {
    let store = open_store(&settings.storage, settings)?;
    let index = match IndexLocation::parse(&settings.index) {
        IndexLocation::Postgres(url) => {
            let url = match secret("PACS_INDEX_PASSWORD", process_env)? {
                Some(password) => with_password(&url, &password)?,
                None => url,
            };
            let url = with_tls(&url, settings.index_tls, settings.index_ca_file.as_deref())?;
            Index::connect(&url)
                .await
                .with_context(|| format!("opening the Postgres index {}", without_password(&url)))?
        }
        IndexLocation::Sqlite(path) => {
            if settings.index_tls == IndexTls::VerifyFull || settings.index_ca_file.is_some() {
                bail!(
                    "PACS_INDEX_TLS=verify-full and PACS_INDEX_CA_FILE are for a Postgres index; \
                     PACS_INDEX names a SQLite file"
                );
            }
            if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent).with_context(|| {
                    format!("creating the index directory {}", parent.display())
                })?;
            }
            Index::open(&path)
                .await
                .with_context(|| format!("opening the index {}", path.display()))?
        }
    };
    load_remote_aes(settings, &index).await?;
    Ok(Archive::new(store, index)
        .with_overwrite(settings.overwrite_instances)
        .with_compression(settings.compression.into())
        .with_read_limit(settings.max_read_bytes)
        .with_trash(settings.trash_days)
        .with_forwarding(!settings.forward.is_empty()))
}

/// The forwarding rules of the settings, each to a remote AE studies may be sent to.
pub fn forward_rules(settings: &Settings) -> anyhow::Result<Vec<forward::ForwardRule>> {
    let config = dimse_config(settings)?;
    for rule in &settings.forward {
        if config.remote(&rule.destination).is_none() {
            bail!(
                "PACS_FORWARD sends to {}, which is not a remote AE of PACS_DIMSE_REMOTES",
                rule.destination
            );
        }
        if !config.directory.may_receive(&rule.destination) {
            bail!(
                "PACS_FORWARD sends to {}, which is not in PACS_DIMSE_MOVE_DESTINATIONS",
                rule.destination
            );
        }
    }
    Ok(settings.forward.clone())
}

/// Where each project writes its results back: project name to a remote AE studies may be
/// sent to; projects without `write_back` are left out.
pub fn write_backs(
    settings: &Settings,
) -> anyhow::Result<std::collections::HashMap<String, String>> {
    let projects = projects::project_configs(settings)?;
    let mut write_backs = std::collections::HashMap::new();
    if projects.iter().all(|p| p.write_back.is_none()) {
        return Ok(write_backs);
    }
    let config = dimse_config(settings)?;
    for project in projects {
        let Some(remote) = project.write_back else {
            continue;
        };
        let name = &project.profile.name;
        if config.remote(&remote).is_none() {
            bail!(
                "project {name} writes back to {remote}, which is not a remote AE of PACS_DIMSE_REMOTES"
            );
        }
        if !config.directory.may_receive(&remote) {
            bail!(
                "project {name} writes back to {remote}, which is not in PACS_DIMSE_MOVE_DESTINATIONS"
            );
        }
        write_backs.insert(name.clone(), remote);
    }
    Ok(write_backs)
}

/// Write back the results of the studies quiet for `PACS_FORWARD_AFTER` now: how many jobs
/// started (see [`forward`]).
pub async fn write_back_now(settings: &Settings, archive: &Archive) -> anyhow::Result<usize> {
    let write_backs = write_backs(settings)?;
    Ok(forward::write_back_due(
        archive.index(),
        retriever(settings, archive, None)?,
        &write_backs,
        std::time::Duration::from_secs(settings.forward_after),
    )
    .await?)
}

/// Write results back for the life of the server; nothing when no project writes back.
pub fn spawn_write_back(
    settings: &Settings,
    archive: &Archive,
    audit: &audit::Audit,
) -> anyhow::Result<()> {
    let write_backs = write_backs(settings)?;
    if write_backs.is_empty() {
        return Ok(());
    }
    let observer: Option<std::sync::Arc<dyn pacs_dimse::Observer>> = audit
        .is_on()
        .then(|| std::sync::Arc::new(audit.clone()) as _);
    forward::spawn_write_back(
        archive.index().clone(),
        retriever(settings, archive, observer)?,
        write_backs,
        std::time::Duration::from_secs(settings.forward_after),
    );
    Ok(())
}

/// Forward the studies quiet for `PACS_FORWARD_AFTER` now, by the rules: how many jobs of
/// sending started (see [`forward`]).
pub async fn forward_now(settings: &Settings, archive: &Archive) -> anyhow::Result<usize> {
    let rules = forward_rules(settings)?;
    Ok(forward::forward_due(
        archive.index(),
        retriever(settings, archive, None)?,
        &rules,
        std::time::Duration::from_secs(settings.forward_after),
    )
    .await?)
}

/// Forward studies by the rules for the life of the server; nothing without rules.
pub fn spawn_forwarding(
    settings: &Settings,
    archive: &Archive,
    audit: &audit::Audit,
) -> anyhow::Result<()> {
    let rules = forward_rules(settings)?;
    if rules.is_empty() {
        return Ok(());
    }
    let observer: Option<std::sync::Arc<dyn pacs_dimse::Observer>> = audit
        .is_on()
        .then(|| std::sync::Arc::new(audit.clone()) as _);
    forward::spawn_forwarding(
        archive.index().clone(),
        retriever(settings, archive, observer)?,
        rules,
        std::time::Duration::from_secs(settings.forward_after),
    );
    Ok(())
}

/// The DIMSE side's configuration, from the settings. A remote AE named twice is an error.
pub fn dimse_config(settings: &Settings) -> anyhow::Result<pacs_dimse::Config> {
    let mut config = pacs_dimse::Config::new(settings.dimse_ae_title.clone());
    config.extra_ae_titles = settings.dimse_extra_ae_titles.clone();
    // the settings' remote AEs go in once; every later call shares what is there by then
    let fill = !settings.remote_directory.is_filled();
    config.directory = if fill {
        pacs_dimse::Directory::default()
    } else {
        settings.remote_directory.clone()
    };
    for remote in settings.dimse_remotes.iter().filter(|_| fill) {
        if config.remote(&remote.id).is_some() {
            bail!(
                "remote AE {} is named twice in PACS_DIMSE_REMOTES",
                remote.id
            );
        }
        config.directory.set(remote.clone(), false);
    }
    for id in settings.dimse_move_destinations.iter().filter(|_| fill) {
        let Some(remote) = config.remote(id) else {
            bail!(
                "PACS_DIMSE_MOVE_DESTINATIONS names {id}, which is not a remote AE of PACS_DIMSE_REMOTES"
            );
        };
        // a destination is asked for by its AE title: two under one title would be one
        if let Some(other) = config.move_destination(remote.ae_title.as_str()) {
            bail!(
                "PACS_DIMSE_MOVE_DESTINATIONS names {id} and {}, which have the same AE title {}",
                other.id,
                remote.ae_title
            );
        }
        config.directory.set_may_receive(id, true);
    }
    if fill {
        // checked: now shared
        for remote in config.directory.remotes() {
            let may = config.directory.may_receive(&remote.id);
            settings.remote_directory.set(remote, may);
        }
        settings.remote_directory.mark_filled();
        config.directory = settings.remote_directory.clone();
    }
    config.known_callers_only = settings.dimse_known_callers_only;
    if settings.dimse_max_associations == 0 {
        bail!("PACS_DIMSE_MAX_ASSOCIATIONS must be at least 1");
    }
    config.max_associations = settings.dimse_max_associations;
    config.timeout = std::time::Duration::from_secs(settings.dimse_timeout.max(1));
    config.move_timeout = std::time::Duration::from_secs(settings.dimse_move_timeout.max(1));
    config.max_data_set_bytes = settings.max_upload_bytes;
    let own: Vec<pacs_dimse::AeTitle> = std::iter::once(config.ae_title.clone())
        .chain(config.extra_ae_titles.iter().cloned())
        .chain(
            projects::project_configs(settings)?
                .into_iter()
                .map(|p| p.ae_title),
        )
        .collect();
    for capabilities in &settings.dimse_capabilities {
        if !own.contains(&capabilities.ae_title) {
            bail!(
                "PACS_DIMSE_CAPABILITIES names {}, which is not one of this server's AE titles (PACS_DIMSE_AE_TITLE, PACS_DIMSE_EXTRA_AE_TITLES, a project's)",
                capabilities.ae_title
            );
        }
        if config
            .capabilities
            .iter()
            .any(|known| known.ae_title == capabilities.ae_title)
        {
            bail!(
                "PACS_DIMSE_CAPABILITIES names {} twice",
                capabilities.ae_title
            );
        }
        config.capabilities.push(capabilities.clone());
    }
    if settings.dimse_spool_from > 0 {
        let dir = settings
            .dimse_spool_dir
            .clone()
            .unwrap_or_else(std::env::temp_dir);
        if settings.dimse_listen.is_some() {
            // a folder that cannot take a file would end the association of the first large
            // C-STORE: said now, not then
            tempfile::Builder::new()
                .prefix("pacs-spool-check-")
                .tempfile_in(&dir)
                .with_context(|| {
                    format!(
                        "PACS_DIMSE_SPOOL_DIR ({}) cannot take a file; set it to a folder that can, or PACS_DIMSE_SPOOL_FROM=0",
                        dir.display()
                    )
                })?;
        }
        config.spool = Some(pacs_dimse::SpoolTo {
            dir,
            from_bytes: settings.dimse_spool_from,
        });
    }
    let tls = dimse_tls::open(
        settings,
        config
            .directory
            .remotes()
            .iter()
            .any(|remote| remote.secure),
    )?;
    config.tls = tls.listener;
    config.directory.set_client_tls(tls.caller.clone());
    Ok(config)
}

/// Serve DIMSE on `listener` until `shutdown` completes: C-ECHO, and C-STORE into
/// `archive` exactly as a REST upload, or through a project's de-identification for its AE
/// title.
pub async fn serve_dimse(
    listener: tokio::net::TcpListener,
    archive: Archive,
    config: pacs_dimse::Config,
    projects: Vec<std::sync::Arc<pacs_dimse::Project>>,
    shutdown: impl Future<Output = ()> + Send,
) {
    serve_dimse_audited(
        listener,
        archive,
        config,
        projects,
        audit::Audit::off(),
        shutdown,
    )
    .await
}

/// [`serve_dimse`], with what associations do written to `audit` (see [`audit`]).
pub async fn serve_dimse_audited(
    listener: tokio::net::TcpListener,
    archive: Archive,
    config: pacs_dimse::Config,
    projects: Vec<std::sync::Arc<pacs_dimse::Project>>,
    audit: audit::Audit,
    shutdown: impl Future<Output = ()> + Send,
) {
    let mut scp = pacs_dimse::Scp::new(config, pacs_dimse::Destination::Archive(archive));
    if audit.is_on() {
        scp = scp.with_observer(std::sync::Arc::new(audit));
    }
    for project in projects {
        scp = scp.with_route(
            project.ae_title.clone(),
            pacs_dimse::Destination::Project(project),
        );
    }
    std::sync::Arc::new(scp).serve(listener, shutdown).await;
}

/// Where the index is, parsed from `--index`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IndexLocation {
    Sqlite(PathBuf),
    Postgres(String),
}

impl IndexLocation {
    pub fn parse(text: &str) -> Self {
        if text.starts_with("postgres://") || text.starts_with("postgresql://") {
            IndexLocation::Postgres(text.to_owned())
        } else {
            IndexLocation::Sqlite(PathBuf::from(text.strip_prefix("sqlite:").unwrap_or(text)))
        }
    }
}

/// A Postgres URL with the TLS of `PACS_INDEX_TLS` put in, as the `sslmode` and
/// `sslrootcert` parameters. An error when the URL sets them itself (one place is enough),
/// when a certificate authority is given without `verify-full`, which is all that reads
/// it, or when its file cannot be read.
pub fn with_tls(url: &str, tls: IndexTls, ca_file: Option<&Path>) -> anyhow::Result<String> {
    let query = url.split_once('?').map_or("", |(_, query)| query);
    for parameter in ["sslmode", "sslrootcert", "ssl-mode", "ssl-root-cert"] {
        if query
            .split('&')
            .any(|pair| pair.split('=').next() == Some(parameter))
        {
            bail!(
                "the Postgres URL sets {parameter}; set the index's TLS with PACS_INDEX_TLS only"
            );
        }
    }
    let mut parameters = vec![format!(
        "sslmode={}",
        match tls {
            IndexTls::Off => "disable",
            IndexTls::Prefer => "prefer",
            IndexTls::VerifyFull => "verify-full",
        }
    )];
    if let Some(file) = ca_file {
        if tls != IndexTls::VerifyFull {
            bail!("PACS_INDEX_CA_FILE is read only with PACS_INDEX_TLS=verify-full");
        }
        std::fs::read(file)
            .with_context(|| format!("reading PACS_INDEX_CA_FILE {}", file.display()))?;
        let path = file
            .to_str()
            .with_context(|| format!("PACS_INDEX_CA_FILE is not UTF-8: {}", file.display()))?;
        let encoded: String = path
            .bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                    (b as char).to_string()
                }
                _ => format!("%{b:02X}"),
            })
            .collect();
        parameters.push(format!("sslrootcert={encoded}"));
    }
    let separator = if url.contains('?') { '&' } else { '?' };
    Ok(format!("{url}{separator}{}", parameters.join("&")))
}

/// `postgres://user@host/db` with `password` put in, percent-encoded. A URL that already
/// has a password is an error: one place for it is enough.
pub fn with_password(url: &str, password: &str) -> anyhow::Result<String> {
    let (scheme, rest) = url
        .split_once("://")
        .context("a Postgres URL looks like postgres://user@host/database")?;
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    let Some((user, host)) = authority.rsplit_once('@') else {
        bail!("the Postgres URL needs a user (postgres://user@host/database) for its password");
    };
    if user.contains(':') {
        bail!("the Postgres URL has a password already; set it in one place only");
    }
    let encoded: String = password
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect();
    let path = if path.is_empty() {
        String::new()
    } else {
        format!("/{path}")
    };
    Ok(format!("{scheme}://{user}:{encoded}@{host}{path}"))
}

/// A Postgres URL fit for logs.
pub fn without_password(url: &str) -> String {
    match url.split_once("://") {
        Some((scheme, rest)) => match rest.split_once('@') {
            Some((user, host)) => {
                let user = user.split(':').next().unwrap_or(user);
                format!("{scheme}://{user}:***@{host}")
            }
            None => url.to_owned(),
        },
        None => url.to_owned(),
    }
}

/// The whole HTTP application: `/healthz`, the REST API at `/` (with the remote AEs at
/// `/modalities`), DICOMweb under
/// `dicomweb_path` and, unless turned off, the web interface at `/ui/` with its shared
/// hanging protocols at `/ui/api/protocols`, its window presets at `/ui/api/window-presets`,
/// the viewer's measurements at
/// `/ui/api/annotations` and the paged study list at `/ui/api/studies`.
///
/// Without a login: with `PACS_AUTH` on, use [`app_with_login`], and this refuses.
pub fn app(archive: Archive, settings: &Settings) -> anyhow::Result<Router> {
    if settings.auth {
        bail!("PACS_AUTH is on: the application needs its login (open_login, app_with_login)");
    }
    app_with_login(archive, settings, None)
}

/// [`app`] behind `login`, when there is one: its routes are added and every route is
/// guarded (see [`auth`]). Without an audit trail: with `PACS_AUDIT_FILE` set, use
/// [`app_with_audit`], and this refuses.
pub fn app_with_login(
    archive: Archive,
    settings: &Settings,
    login: Option<auth::Login>,
) -> anyhow::Result<Router> {
    if settings.audit_file.is_some() {
        bail!(
            "PACS_AUDIT_FILE is set: the application needs its audit trail (open_audit, app_with_audit)"
        );
    }
    app_with_audit(archive, settings, login, audit::Audit::off())
}

/// [`app_with_login`] with `audit` around every route (see [`audit`]).
pub fn app_with_audit(
    archive: Archive,
    settings: &Settings,
    login: Option<auth::Login>,
    audit: audit::Audit,
) -> anyhow::Result<Router> {
    if settings.auth != login.is_some() {
        bail!("PACS_AUTH and the login given to the application disagree");
    }
    if settings.audit_file.is_some() != audit.is_on() {
        bail!("PACS_AUDIT_FILE and the audit trail given to the application disagree");
    }
    let path = format!("/{}", settings.dicomweb_path.trim_matches('/'));
    if path == "/" {
        bail!("the DICOMweb path cannot be /: the REST API is served there");
    }
    let dimse = dimse_config(settings)?;
    let project_titles: Vec<(String, pacs_dimse::AeTitle)> = projects::project_configs(settings)?
        .into_iter()
        .map(|p| (p.profile.name, p.ae_title))
        .collect();
    let observer: Option<std::sync::Arc<dyn pacs_dimse::Observer>> = audit
        .is_on()
        .then(|| std::sync::Arc::new(audit.clone()) as _);
    // the remote AEs the settings send to on their own, not to be removed while they do
    let mut in_use: Vec<(String, String)> = forward_rules(settings)?
        .into_iter()
        .map(|rule| (rule.destination, "PACS_FORWARD".to_owned()))
        .collect();
    in_use.extend(
        write_backs(settings)?
            .into_iter()
            .map(|(project, remote)| (remote, format!("project {project}'s write-back"))),
    );
    let rest =
        pacs_rest::router(archive.clone(), settings.max_upload_bytes).merge(modalities::router(
            retriever(settings, &archive, observer)?,
            project_titles.clone(),
            archive.index().clone(),
            in_use,
            settings.ui.then(|| modalities::OwnAddress {
                port: settings.dimse_listen.map(|address| address.port()),
                tls: settings.dimse_tls_cert_file.is_some(),
            }),
        ));
    let index = archive.index().clone();
    let audit_index = index.clone();
    let ready_archive = archive.clone();
    let page_archive = archive.clone();
    let quarantine = match &settings.quarantine {
        Some(location) => Some(open_store(location, settings).context("opening PACS_QUARANTINE")?),
        None => None,
    };
    let checks = checks::router(archive.clone()).merge(trash::router(archive.clone()));
    let dicomweb = pacs_dicomweb::router(
        archive,
        pacs_dicomweb::Config {
            base_url: settings.base_url.clone(),
            mount_path: path.clone(),
            max_upload_bytes: settings.max_upload_bytes,
        },
    );
    let mut app = Router::new()
        .route("/healthz", get(|| async { "ok\n" }))
        .route("/readyz", get(ready).with_state(ready_archive))
        .route(
            "/openapi.json",
            get(|| async { axum::Json(api::description()) }),
        )
        .merge(rest)
        .merge(checks)
        .nest(&path, dicomweb);
    if settings.ui {
        if !ui::built() {
            tracing::warn!(
                "the web interface was not built into this binary; /ui/ says how to build it"
            );
        }
        app = app
            .merge(ui::router(
                &path,
                login.is_some(),
                login.as_ref().is_some_and(auth::Login::has_provider),
                settings.trash_days,
            ))
            .merge(server_page::router(page_archive, quarantine))
            .merge(protocols::router(index.clone()))
            .merge(window_presets::router(index.clone()))
            .merge(annotations::router(index.clone()))
            .merge(worklist::router(index));
    }
    if let Some(login) = &login {
        // the guard goes on after every route is there, and inside CORS, which answers
        // preflight requests itself
        app = login.protect(app.merge(login.router()?));
    }
    // outside the guard, which it watches; inside CORS, whose preflights are no events
    app = audit.observe(app, audit_index, &path, dimse, project_titles);
    if !settings.cors_origins.is_empty() {
        app = app.layer(cors(&settings.cors_origins)?);
    }
    // every request counted, refused by the limits or not
    app = app.layer(axum::middleware::from_fn(metrics::count_requests));
    // outside everything that works for a request, inside the line that logs it
    app = limits::Limits::from_settings(settings).layer(app);
    // one line per request at INFO; tower-http's default is DEBUG
    let trace = TraceLayer::new_for_http()
        // as tower-http's default span at INFO, but without a download token in the URI
        .make_span_with(|request: &axum::http::Request<axum::body::Body>| {
            tracing::info_span!(
                "request",
                method = %request.method(),
                uri = %auth::for_log(request.uri()),
                version = ?request.version(),
            )
        })
        .on_response(DefaultOnResponse::new().level(Level::INFO));
    Ok(app.layer(trace))
}

fn cors(origins: &[String]) -> anyhow::Result<CorsLayer> {
    let allow = if origins.iter().any(|o| o == "*") {
        AllowOrigin::any()
    } else {
        let origins = origins
            .iter()
            .map(|o| HeaderValue::from_str(o.trim()).with_context(|| format!("CORS origin {o:?}")))
            .collect::<anyhow::Result<Vec<_>>>()?;
        AllowOrigin::list(origins)
    };
    Ok(CorsLayer::new()
        .allow_origin(allow)
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([
            header::ACCEPT,
            header::CONTENT_TYPE,
            header::AUTHORIZATION,
            HeaderName::from_static("x-requested-with"),
        ])
        .expose_headers([header::CONTENT_TYPE, header::CONTENT_LENGTH]))
}

/// Serve `app` on `listener` until `shutdown` completes, then finish open requests, with
/// the default limits on connections ([`limits::serve`] takes others).
pub async fn serve(
    listener: tokio::net::TcpListener,
    app: Router,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> anyhow::Result<()> {
    limits::serve(listener, app, limits::Limits::default(), shutdown).await
}

/// `GET /readyz`: 200 when the index and the store both answer within 5 seconds, 503 with
/// what failed when not. `/healthz` says the process is up; this says it can serve.
async fn ready(
    axum::extract::State(archive): axum::extract::State<Archive>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let (index, store) = archive.ready(std::time::Duration::from_secs(5)).await;
    let ok = index.is_ok() && store.is_ok();
    let said = |part: Result<(), String>| part.map_or_else(|e| e, |()| "ok".to_owned());
    let body = serde_json::json!({ "index": said(index), "store": said(store) });
    if !ok {
        tracing::warn!(%body, "not ready");
    }
    let status = if ok {
        axum::http::StatusCode::OK
    } else {
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    };
    (status, axum::Json(body)).into_response()
}

/// Whether the server listening at `listen` answers 200 on `/healthz` within 5 seconds.
/// A wildcard address (0.0.0.0, ::) is reached on loopback.
pub async fn healthy(listen: SocketAddr) -> bool {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut target = listen;
    if target.ip().is_unspecified() {
        target.set_ip(if target.is_ipv4() {
            std::net::Ipv4Addr::LOCALHOST.into()
        } else {
            std::net::Ipv6Addr::LOCALHOST.into()
        });
    }
    let check = async {
        let mut stream = tokio::net::TcpStream::connect(target).await.ok()?;
        let request =
            format!("GET /healthz HTTP/1.1\r\nHost: {target}\r\nConnection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut head = [0u8; 12];
        stream.read_exact(&mut head).await.ok()?;
        Some(head.starts_with(b"HTTP/1.1 200"))
    };
    matches!(
        tokio::time::timeout(std::time::Duration::from_secs(5), check).await,
        Ok(Some(true))
    )
}

/// Ctrl-C, or SIGTERM from Docker and systemd.
pub async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
    tracing::info!("shutting down");
}
