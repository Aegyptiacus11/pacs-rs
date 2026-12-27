//! This server index: which studies, series and instances exist, the attributes QIDO-RS
//! and WADO-RS metadata answer with, and the storage key of each instance's file.
//!
//! SQLite (a file, or memory for tests) or Postgres, through sqlx's `Any` driver: one code
//! path, and SQL written in the subset both understand - `$1` parameters, `CAST($1 AS
//! TEXT) IS NULL` for optional ones - with a dialect-specific statement only where there is
//! no common one. Each dialect's schema is in `migrations/<dialect>/`, applied on open.

use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use dicom_dictionary_std::tags;
use pacs_core::{Instance, levels, main_tags, public_ids};
use serde_json::Value;
use sqlx::AnyPool;
use sqlx::Row;
use sqlx::any::AnyPoolOptions;

/// SQL: the study `$alias` is one the account bound as `$n` may see. Always true when that
/// is NULL (no limit); otherwise the study's project must be one of the account's, or the
/// project the account itself is ([`Index::project_account`]), so a study without a
/// project is never seen.
macro_rules! seen {
    ($alias:literal, $n:literal) => {
        concat!(
            " (CAST($",
            $n,
            " AS TEXT) IS NULL OR ",
            $alias,
            ".project IN (SELECT project FROM account_projects WHERE account = $",
            $n,
            ") OR ('project:' || ",
            $alias,
            ".project) = $",
            $n,
            ") "
        )
    };
}

mod annotations;
mod audited;
mod checks;
mod clients;
mod delete;
mod forward;
mod jobs;
pub mod labels;
pub mod matching;
mod metadata;
mod modify;
mod originals;
mod protocols;
mod remote_aes;
mod rest;
mod roles;
pub mod search;
mod seen;
mod trash;
mod users;
mod window_presets;
mod worklist;
pub use audited::AuditedStudy;
pub use checks::{CheckCounts, FailedFile, StoredFile};
pub use clients::StoredClient;
pub use delete::{Deleted, IntoTrash, Level};
pub use jobs::{KEPT_FINISHED, StoredJob};
pub use matching::{Kind, Match};
pub use modify::{Moved, Rekey};
pub use originals::OriginalStudy;
pub use protocols::StoredProtocol;
pub use remote_aes::StoredRemoteAe;
pub use rest::{RestInstance, RestPatient, RestSeries, RestStudy, STABLE_AGE_SECONDS, Statistics};
pub use roles::StoredRole;
pub use search::{Key, StudyCursor, StudySearch, first_value};
pub use seen::SeenBy;
pub use trash::{TrashEntry, TrashFile};
pub use users::{ProviderLink, ProviderUser, StoredUser, UserChange};
pub use window_presets::StoredWindowPreset;
pub use worklist::{
    ModalityShare, PatientQuery, PatientSort, WorklistFacets, WorklistPatient, WorklistQuery,
    WorklistSort, WorklistStatistics, WorklistStudy, WorklistSummary,
};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The UIDs disagree with what is already indexed, e.g. a series UID already seen in
    /// another study. The index refuses rather than move things between studies.
    #[error("{0}")]
    Conflict(String),
    #[error(transparent)]
    Database(#[from] sqlx::Error),
    #[error(transparent)]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

/// What the index keeps of one received instance.
#[derive(Debug, Clone)]
pub struct NewInstance {
    pub study_instance_uid: String,
    pub series_instance_uid: String,
    pub sop_instance_uid: String,
    pub sop_class_uid: String,
    pub transfer_syntax_uid: String,
    pub instance_number: Option<i64>,
    pub object_key: String,
    pub size_bytes: i64,
    /// The SHA-256 of the stored file, lower-case hex: what later checks compare it with.
    pub sha256: Option<String>,
    /// An instance already indexed keeps its entry ([`Recorded::Kept`]) instead of being
    /// replaced: decided inside the write, so that two servers storing it at once agree.
    pub keep_existing: bool,
    /// The project the instance came in through; none when it is stored as received.
    pub project: Option<String>,
    /// Its study is to be forwarded by a rule once quiet: noted in the same write
    /// ([`Index::claim_forwards`]).
    pub forward: bool,
    /// A result made on a project's de-identified copy, to be written back once its study
    /// is quiet: noted in the same write ([`Index::claim_write_backs`]).
    pub result: bool,
    patient_id: Option<String>,
    patient_name: Option<String>,
    study_date: Option<String>,
    accession_number: Option<String>,
    modality: Option<String>,
    series_number: Option<i64>,
    study_attributes: Value,
    series_attributes: Value,
    instance_attributes: Value,
    metadata: Value,
    study_public_id: String,
    patient_public_id: String,
    series_public_id: String,
    instance_public_id: String,
    patient_main_tags: Value,
    study_main_tags: Value,
    series_main_tags: Value,
    instance_main_tags: Value,
}

impl NewInstance {
    /// The same instance, with the SHA-256 of its stored file (lower-case hex).
    pub fn with_sha256(mut self, sha256: String) -> Self {
        self.sha256 = Some(sha256);
        self
    }

    /// The same instance, to be recorded only if it is not indexed yet.
    pub fn keeping_existing(mut self, keep: bool) -> Self {
        self.keep_existing = keep;
        self
    }

    /// The same instance, a result to be written back when `result`.
    pub fn a_result(mut self, result: bool) -> Self {
        self.result = result;
        self
    }

    /// The same instance, its study to be forwarded by a rule when `forward`.
    pub fn forwarded(mut self, forward: bool) -> Self {
        self.forward = forward;
        self
    }

    /// The same instance, come in through `project`.
    pub fn in_project(mut self, project: Option<&str>) -> Self {
        self.project = project.map(str::to_owned);
        self
    }

    /// `object_key` is where the store put the file, `size_bytes` the file's length.
    pub fn new(instance: &Instance, object_key: String, size_bytes: usize) -> Result<Self, Error> {
        let key = &instance.key;
        let patient = instance.string(tags::PATIENT_ID).unwrap_or_default();
        let (study, series, sop) = (
            key.study_instance_uid.as_str(),
            key.series_instance_uid.as_str(),
            key.sop_instance_uid.as_str(),
        );
        let main = |tags| Value::Object(instance.main_tags(tags));
        Ok(NewInstance {
            patient_public_id: public_ids::patient(&patient),
            study_public_id: public_ids::study(&patient, study),
            series_public_id: public_ids::series(&patient, study, series),
            instance_public_id: public_ids::instance(&patient, study, series, sop),
            patient_main_tags: main(main_tags::PATIENT),
            study_main_tags: main(main_tags::STUDY),
            series_main_tags: main(main_tags::SERIES),
            instance_main_tags: main(main_tags::INSTANCE),
            study_instance_uid: key.study_instance_uid.clone(),
            series_instance_uid: key.series_instance_uid.clone(),
            sop_instance_uid: key.sop_instance_uid.clone(),
            sop_class_uid: key.sop_class_uid.clone(),
            transfer_syntax_uid: key.transfer_syntax_uid.clone(),
            instance_number: instance.int(tags::INSTANCE_NUMBER),
            object_key,
            size_bytes: size_bytes as i64,
            sha256: None,
            keep_existing: false,
            project: None,
            forward: false,
            result: false,
            patient_id: instance.string(tags::PATIENT_ID),
            patient_name: instance.string(tags::PATIENT_NAME),
            study_date: instance.string(tags::STUDY_DATE),
            accession_number: instance.string(tags::ACCESSION_NUMBER),
            modality: instance.string(tags::MODALITY),
            series_number: instance.int(tags::SERIES_NUMBER),
            study_attributes: instance.attributes_json(levels::STUDY)?,
            series_attributes: instance.attributes_json(levels::SERIES)?,
            instance_attributes: instance.attributes_json(levels::INSTANCE)?,
            metadata: instance.metadata_json()?,
        })
    }
}

/// Whether [`Index::record`] added an instance or replaced one with the same UIDs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Recorded {
    Added,
    /// An entry was there: it names the new file now, and `previous_key` is the file it
    /// named, for the caller to remove.
    Replaced {
        previous_key: String,
    },
    /// An entry was there and [`NewInstance::keeping_existing`] said to keep it: nothing
    /// changed, and the new file is the caller's to remove.
    Kept {
        existing_key: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Study {
    pub study_instance_uid: String,
    /// The REST API's ID; `None` for a study indexed before public IDs existed.
    pub public_id: Option<String>,
    /// DICOM JSON of the study-level attributes.
    pub attributes: Value,
    pub modalities: Vec<String>,
    pub series_count: i64,
    pub instance_count: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Series {
    pub study_instance_uid: String,
    pub series_instance_uid: String,
    pub attributes: Value,
    pub instance_count: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct InstanceEntry {
    pub study_instance_uid: String,
    pub series_instance_uid: String,
    pub sop_instance_uid: String,
    pub sop_class_uid: String,
    pub transfer_syntax_uid: String,
    pub object_key: String,
    pub size_bytes: i64,
    /// When the stored copy was received, in milliseconds since the epoch: it changes
    /// whenever the instance's file does.
    pub received_ms: i64,
    pub attributes: Value,
}

/// Exact-match study search. Fields left `None` match anything.
#[derive(Debug, Clone, Default)]
pub struct StudyFilter {
    pub study_instance_uid: Option<String>,
    pub patient_id: Option<String>,
    pub accession_number: Option<String>,
    pub study_date: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

/// Which database is behind the index.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Debug, Clone)]
pub struct Index {
    pool: AnyPool,
    dialect: Dialect,
    /// The account whose projects bound what this value reads ([`Index::limited_to`]);
    /// none for the whole index.
    account: Option<Arc<str>>,
}

/// The study search, its counts and `$modalities` (separated by `\\`) read from the study's
/// row.
macro_rules! studies_query {
    ($modalities:literal) => {
        concat!(
            "SELECT st.study_instance_uid, st.public_id, st.attributes,
                    st.series_count, st.instance_count, ",
            $modalities,
            " AS modalities
               FROM studies st
              WHERE (CAST($1 AS TEXT) IS NULL OR st.study_instance_uid = $1)
                AND (CAST($2 AS TEXT) IS NULL OR st.patient_id = $2)
                AND (CAST($3 AS TEXT) IS NULL OR st.accession_number = $3)
                AND (CAST($4 AS TEXT) IS NULL OR st.study_date = $4)
                AND",
            seen!("st", "7"),
            "ORDER BY st.study_date DESC NULLS LAST, st.study_instance_uid
              LIMIT $5 OFFSET $6"
        )
    };
}

/// `sqlite:<path, percent-encoded>?mode=rwc`. The Any driver parses the URL before sqlite
/// sees it, and a path pasted in as is does not survive that: `sqlite://C:\Users\...` reads
/// as host `C` with a port, and `?` or `#` in a name would start the query or fragment.
/// Encoded, the path is one opaque segment the parser keeps verbatim; sqlx decodes it back.
fn sqlite_url(path: &Path) -> Result<String, Error> {
    let Some(text) = path.to_str() else {
        return Err(Error::Database(sqlx::Error::Configuration(
            format!("index path is not UTF-8: {}", path.display()).into(),
        )));
    };
    let mut url = String::from("sqlite:");
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            url.push(byte as char);
        } else {
            url.push_str(&format!("%{byte:02X}"));
        }
    }
    url.push_str("?mode=rwc");
    Ok(url)
}

/// Milliseconds since the Unix epoch, now.
/// The SHA-384 of a migration's text, as sqlx takes it.
fn migration_checksum(sql: &str) -> Vec<u8> {
    use sha2::Digest;
    sha2::Sha384::digest(sql.as_bytes()).to_vec()
}

/// An index applied a migration from a build whose copy of it had other line endings: the
/// Windows builds of 0.12.0 and before were made from a checkout with CRLF, and their indexes
/// keep the checksums of that text. The same migration, line endings apart, is taken as
/// applied: its recorded checksum becomes this build's. Any other difference stays an error
/// of the migrator ("previously applied but has been modified").
async fn same_line_endings(
    pool: &sqlx::AnyPool,
    dialect: Dialect,
    migrator: &sqlx::migrate::Migrator,
) -> Result<(), Error> {
    let exists: Option<String> =
        match dialect {
            Dialect::Sqlite => sqlx::query_scalar(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'",
            )
            .fetch_optional(pool)
            .await?,
            Dialect::Postgres => sqlx::query_scalar("SELECT to_regclass('_sqlx_migrations')::text")
                .fetch_optional(pool)
                .await?
                .flatten(),
        };
    if exists.is_none() {
        return Ok(());
    }
    let applied: Vec<(i64, Vec<u8>)> =
        sqlx::query_as("SELECT version, checksum FROM _sqlx_migrations")
            .fetch_all(pool)
            .await?;
    for migration in migrator.iter() {
        let Some((_, recorded)) = applied.iter().find(|(v, _)| *v == migration.version) else {
            continue;
        };
        if recorded.as_slice() == migration.checksum.as_ref() {
            continue;
        }
        let lf = migration.sql.as_str().replace("\r\n", "\n");
        let crlf = lf.replace('\n', "\r\n");
        let other_endings = [migration_checksum(&lf), migration_checksum(&crlf)]
            .iter()
            .any(|sum| sum == recorded);
        if other_endings {
            sqlx::query("UPDATE _sqlx_migrations SET checksum = $1 WHERE version = $2")
                .bind(migration.checksum.to_vec())
                .bind(migration.version)
                .execute(pool)
                .await?;
            tracing::info!(
                version = migration.version,
                "a migration applied by a build with other line endings, taken as applied"
            );
        }
    }
    Ok(())
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// How long a SQLite connection waits for the write lock: a minute.
pub const SQLITE_BUSY_TIMEOUT_MS: u32 = 60_000;

impl Index {
    /// Open (creating if needed) the index in a SQLite file.
    pub async fn open(path: impl AsRef<Path>) -> Result<Self, Error> {
        Self::connect(&sqlite_url(path.as_ref())?).await
    }

    /// Open the index at `url`: `sqlite://<path>?mode=rwc`, `sqlite::memory:` or
    /// `postgres://user:password@host/database`.
    pub async fn connect(url: &str) -> Result<Self, Error> {
        sqlx::any::install_default_drivers();
        let dialect = if url.starts_with("postgres://") || url.starts_with("postgresql://") {
            Dialect::Postgres
        } else if url.starts_with("sqlite:") {
            Dialect::Sqlite
        } else {
            return Err(Error::Database(sqlx::Error::Configuration(
                format!("not a sqlite: or postgres:// URL: {url}").into(),
            )));
        };
        let mut options = AnyPoolOptions::new();
        if url.starts_with("sqlite::memory:") {
            // each in-memory connection would be a database of its own
            options = options.max_connections(1);
        }
        if dialect == Dialect::Sqlite {
            // Writers queue for the one write lock (BEGIN IMMEDIATE, [`Index::begin_write`]):
            // each waits up to this long, not the driver's 5 s, which many uploads at once
            // on a slow disk can pass, answering "database is locked" for a write that only
            // had to wait its turn.
            options = options.after_connect(|connection, _| {
                Box::pin(async move {
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        "PRAGMA busy_timeout = {SQLITE_BUSY_TIMEOUT_MS}"
                    )))
                    .execute(connection)
                    .await?;
                    Ok(())
                })
            });
        }
        if dialect == Dialect::Postgres {
            // No just-in-time compilation: every query here is short, and compiling one costs
            // more than running it. Postgres turns it on by its estimate of a query's cost,
            // which is far too high on tables it has not analysed yet (after a first load, a
            // restore): listing 45 studies then took 33 ms where it takes 5.
            options = options.after_connect(|connection, _| {
                Box::pin(async move {
                    sqlx::query("SET jit = off").execute(connection).await?;
                    Ok(())
                })
            });
        }
        let pool = options.connect(url).await?;
        if dialect == Dialect::Sqlite && !url.starts_with("sqlite::memory:") {
            // write-ahead logging: readers never wait for the writer; it sticks to the file
            sqlx::query("PRAGMA journal_mode = WAL")
                .execute(&pool)
                .await?;
        }
        let migrator = match dialect {
            Dialect::Sqlite => sqlx::migrate!("./migrations/sqlite"),
            Dialect::Postgres => sqlx::migrate!("./migrations/postgres"),
        };
        same_line_endings(&pool, dialect, &migrator).await?;
        migrator.run(&pool).await?;
        Ok(Index {
            pool,
            dialect,
            account: None,
        })
    }

    /// A fresh index in memory, for tests.
    pub async fn in_memory() -> Result<Self, Error> {
        Self::connect("sqlite::memory:").await
    }

    pub fn dialect(&self) -> Dialect {
        self.dialect
    }

    /// A transaction that holds the index's one write lock from its start.
    pub(crate) async fn begin_write(&self) -> Result<sqlx::Transaction<'static, sqlx::Any>, Error> {
        // One writer at a time, taken before the first read. In SQLite, IMMEDIATE takes the
        // write lock: a deferred transaction would read, then fail at once with "database
        // is locked" upgrading while another upload writes. In Postgres, a transaction-wide
        // advisory lock does the same, so a writer's checks see every earlier write.
        let tx = match self.dialect {
            Dialect::Sqlite => self.pool.begin_with("BEGIN IMMEDIATE").await?,
            Dialect::Postgres => {
                let mut tx = self.pool.begin().await?;
                sqlx::query("SELECT CAST(pg_advisory_xact_lock(7461636) AS TEXT)")
                    .execute(&mut *tx)
                    .await?;
                tx
            }
        };
        Ok(tx)
    }

    /// The project of a study: `None` when the index has no such study, `Some(None)` when it
    /// is stored as received.
    pub async fn study_project(
        &self,
        study_instance_uid: &str,
    ) -> Result<Option<Option<String>>, Error> {
        if !self.sees_study(study_instance_uid).await? {
            return Ok(None);
        }
        Ok(
            sqlx::query_scalar("SELECT project FROM studies WHERE study_instance_uid = $1")
                .bind(study_instance_uid)
                .fetch_optional(&self.pool)
                .await?,
        )
    }

    /// Record a stored instance. Re-sending an instance replaces its entry; study and
    /// series attributes follow the latest instance received.
    pub async fn record(&self, new: &NewInstance) -> Result<Recorded, Error> {
        let mut tx = self.begin_write().await?;
        let recorded = record_in(&mut tx, new).await?;
        tx.commit().await?;
        Ok(recorded)
    }

    pub async fn studies(&self, filter: &StudyFilter) -> Result<Vec<Study>, Error> {
        let sql = studies_query!("st.modalities");
        let rows = sqlx::query(sql)
            .bind(&filter.study_instance_uid)
            .bind(&filter.patient_id)
            .bind(&filter.accession_number)
            .bind(&filter.study_date)
            .bind(filter.limit.unwrap_or(i64::MAX))
            .bind(filter.offset.unwrap_or(0))
            .bind(self.account())
            .fetch_all(&self.pool)
            .await?;
        rows.into_iter()
            .map(|row| {
                let modalities: Option<String> = row.try_get("modalities")?;
                Ok(Study {
                    study_instance_uid: row.try_get("study_instance_uid")?,
                    public_id: row.try_get("public_id")?,
                    attributes: parse(row.try_get("attributes")?)?,
                    modalities: modalities
                        .map(|m| m.split('\\').map(str::to_owned).collect())
                        .unwrap_or_default(),
                    series_count: row.try_get("series_count")?,
                    instance_count: row.try_get("instance_count")?,
                })
            })
            .collect()
    }

    pub async fn study(&self, study_instance_uid: &str) -> Result<Option<Study>, Error> {
        let filter = StudyFilter {
            study_instance_uid: Some(study_instance_uid.to_owned()),
            ..StudyFilter::default()
        };
        Ok(self.studies(&filter).await?.into_iter().next())
    }

    /// A study's series, by series number. `series_instance_uid` narrows to one.
    pub async fn series(
        &self,
        study_instance_uid: &str,
        series_instance_uid: Option<&str>,
    ) -> Result<Vec<Series>, Error> {
        if !self.sees_study(study_instance_uid).await? {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            "SELECT se.study_instance_uid, se.series_instance_uid, se.attributes,
                    (SELECT count(*) FROM instances i
                      WHERE i.series_instance_uid = se.series_instance_uid) AS instance_count
               FROM series se
              WHERE se.study_instance_uid = $1
                AND (CAST($2 AS TEXT) IS NULL OR se.series_instance_uid = $2)
              ORDER BY se.series_number IS NULL, se.series_number, se.series_instance_uid",
        )
        .bind(study_instance_uid)
        .bind(series_instance_uid)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(Series {
                    study_instance_uid: row.try_get("study_instance_uid")?,
                    series_instance_uid: row.try_get("series_instance_uid")?,
                    attributes: parse(row.try_get("attributes")?)?,
                    instance_count: row.try_get("instance_count")?,
                })
            })
            .collect()
    }

    /// A series' instances, by instance number. `sop_instance_uid` narrows to one.
    pub async fn instances(
        &self,
        study_instance_uid: &str,
        series_instance_uid: &str,
        sop_instance_uid: Option<&str>,
    ) -> Result<Vec<InstanceEntry>, Error> {
        if !self.sees_study(study_instance_uid).await? {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            "SELECT se.study_instance_uid, i.series_instance_uid, i.sop_instance_uid,
                    i.sop_class_uid, i.transfer_syntax_uid, i.object_key, i.size_bytes,
                    i.received_ms, i.attributes
               FROM instances i JOIN series se USING (series_instance_uid)
              WHERE se.study_instance_uid = $1 AND i.series_instance_uid = $2
                AND (CAST($3 AS TEXT) IS NULL OR i.sop_instance_uid = $3)
              ORDER BY i.instance_number IS NULL, i.instance_number, i.sop_instance_uid",
        )
        .bind(study_instance_uid)
        .bind(series_instance_uid)
        .bind(sop_instance_uid)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(InstanceEntry {
                    study_instance_uid: row.try_get("study_instance_uid")?,
                    series_instance_uid: row.try_get("series_instance_uid")?,
                    sop_instance_uid: row.try_get("sop_instance_uid")?,
                    sop_class_uid: row.try_get("sop_class_uid")?,
                    transfer_syntax_uid: row.try_get("transfer_syntax_uid")?,
                    object_key: row.try_get("object_key")?,
                    size_bytes: row.try_get("size_bytes")?,
                    received_ms: row
                        .try_get::<Option<i64>, _>("received_ms")?
                        .unwrap_or_default(),
                    attributes: parse(row.try_get("attributes")?)?,
                })
            })
            .collect()
    }

    pub async fn instance(
        &self,
        study_instance_uid: &str,
        series_instance_uid: &str,
        sop_instance_uid: &str,
    ) -> Result<Option<InstanceEntry>, Error> {
        Ok(self
            .instances(
                study_instance_uid,
                series_instance_uid,
                Some(sop_instance_uid),
            )
            .await?
            .into_iter()
            .next())
    }

    /// The metadata (data set without pixel data) of every instance in a series, by
    /// instance number: the body of WADO-RS series metadata. `sop_instance_uid` narrows
    /// it to one instance.
    pub async fn metadata(
        &self,
        study_instance_uid: &str,
        series_instance_uid: &str,
        sop_instance_uid: Option<&str>,
    ) -> Result<Vec<Value>, Error> {
        self.metadata_text(study_instance_uid, series_instance_uid, sop_instance_uid)
            .await?
            .into_iter()
            .map(parse)
            .collect()
    }

    /// [`Index::metadata`] as the stored JSON text, one string per instance, for a server
    /// to send without parsing and writing it again.
    pub async fn metadata_text(
        &self,
        study_instance_uid: &str,
        series_instance_uid: &str,
        sop_instance_uid: Option<&str>,
    ) -> Result<Vec<String>, Error> {
        if !self.sees_study(study_instance_uid).await? {
            return Ok(Vec::new());
        }
        Ok(sqlx::query_scalar(
            "SELECT i.metadata
               FROM instances i JOIN series se USING (series_instance_uid)
              WHERE se.study_instance_uid = $1 AND i.series_instance_uid = $2
                AND (CAST($3 AS TEXT) IS NULL OR i.sop_instance_uid = $3)
              ORDER BY i.instance_number IS NULL, i.instance_number, i.sop_instance_uid",
        )
        .bind(study_instance_uid)
        .bind(series_instance_uid)
        .bind(sop_instance_uid)
        .fetch_all(&self.pool)
        .await?)
    }
}

impl Index {
    /// The metadata of one instance of a study, or of one of its series when
    /// `series_instance_uid` is given: the first by instance number. What a search's
    /// `includefield` takes the attributes of a study or a series from that the index does
    /// not keep at that level. `None` for a study or series it does not have.
    pub async fn representative_metadata(
        &self,
        study_instance_uid: &str,
        series_instance_uid: Option<&str>,
    ) -> Result<Option<Value>, Error> {
        if !self.sees_study(study_instance_uid).await? {
            return Ok(None);
        }
        let text: Option<String> = sqlx::query_scalar(
            "SELECT i.metadata
               FROM instances i JOIN series se USING (series_instance_uid)
              WHERE se.study_instance_uid = $1
                AND (CAST($2 AS TEXT) IS NULL OR i.series_instance_uid = $2)
              ORDER BY i.instance_number IS NULL, i.instance_number, i.sop_instance_uid
              LIMIT 1",
        )
        .bind(study_instance_uid)
        .bind(series_instance_uid)
        .fetch_optional(&self.pool)
        .await?;
        text.map(parse).transpose()
    }
}

fn parse(text: String) -> Result<Value, Error> {
    Ok(serde_json::from_str(&text)?)
}

/// The study's series count and modalities on its row, from its series: a few rows read
/// through `series_by_study`, whatever the number of its images.
pub(crate) async fn refresh_study_series(
    conn: &mut sqlx::AnyConnection,
    study_instance_uid: &str,
) -> Result<(), Error> {
    let modalities: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT modality FROM series
          WHERE study_instance_uid = $1 AND modality IS NOT NULL ORDER BY modality",
    )
    .bind(study_instance_uid)
    .fetch_all(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE studies SET
            series_count = (SELECT count(*) FROM series WHERE study_instance_uid = $1),
            modalities = $2
          WHERE study_instance_uid = $1",
    )
    .bind(study_instance_uid)
    .bind((!modalities.is_empty()).then(|| modalities.join("\\")))
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Every count of the study's row counted again from its series and instances, after some
/// of them were deleted.
pub(crate) async fn refresh_study(
    conn: &mut sqlx::AnyConnection,
    study_instance_uid: &str,
) -> Result<(), Error> {
    sqlx::query(
        "UPDATE studies SET
            instance_count = (SELECT count(*) FROM instances i
                                JOIN series se USING (series_instance_uid)
                               WHERE se.study_instance_uid = $1),
            last_ms = (SELECT max(i.received_ms) FROM instances i
                         JOIN series se USING (series_instance_uid)
                        WHERE se.study_instance_uid = $1)
          WHERE study_instance_uid = $1",
    )
    .bind(study_instance_uid)
    .execute(&mut *conn)
    .await?;
    refresh_study_series(conn, study_instance_uid).await
}

/// [`Index::record`] within a transaction that holds the write lock.
pub(crate) async fn record_in(
    conn: &mut sqlx::AnyConnection,
    new: &NewInstance,
) -> Result<Recorded, Error> {
    let series_study: Option<String> =
        sqlx::query_scalar("SELECT study_instance_uid FROM series WHERE series_instance_uid = $1")
            .bind(&new.series_instance_uid)
            .fetch_optional(&mut *conn)
            .await?;
    if let Some(study) = series_study.filter(|s| *s != new.study_instance_uid) {
        return Err(Error::Conflict(format!(
            "series {} is already in study {study}, not {}",
            new.series_instance_uid, new.study_instance_uid
        )));
    }
    let existing: Option<(String, String)> = sqlx::query_as(
        "SELECT series_instance_uid, object_key FROM instances WHERE sop_instance_uid = $1",
    )
    .bind(&new.sop_instance_uid)
    .fetch_optional(&mut *conn)
    .await?;
    let instance_series = existing.as_ref().map(|(series, _)| series.clone());
    if let Some(series) = instance_series
        .as_ref()
        .filter(|s| **s != new.series_instance_uid)
    {
        return Err(Error::Conflict(format!(
            "instance {} is already in series {series}, not {}",
            new.sop_instance_uid, new.series_instance_uid
        )));
    }

    if new.keep_existing
        && let Some((_, existing_key)) = &existing
    {
        return Ok(Recorded::Kept {
            existing_key: existing_key.clone(),
        });
    }

    // A study is in one project, or in none, from its first instance on: an instance that
    // comes another way would put identified and de-identified data in one study, or
    // move the study out of what its readers may see.
    let study_project: Option<Option<String>> =
        sqlx::query_scalar("SELECT project FROM studies WHERE study_instance_uid = $1")
            .bind(&new.study_instance_uid)
            .fetch_optional(&mut *conn)
            .await?;
    if let Some(project) = study_project.filter(|project| *project != new.project) {
        let named = |project: &Option<String>| match project {
            Some(name) => format!("in project {name}"),
            None => "stored as received, in no project".to_owned(),
        };
        return Err(Error::Conflict(format!(
            "study {} is {}, and this instance comes {}",
            new.study_instance_uid,
            named(&project),
            match &new.project {
                Some(name) => format!("for project {name}"),
                None => "for no project".to_owned(),
            }
        )));
    }

    sqlx::query(
        "INSERT INTO studies (study_instance_uid, patient_id, patient_name, study_date,
                              accession_number, attributes, public_id, patient_public_id,
                              main_tags, patient_main_tags, project)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (study_instance_uid) DO UPDATE SET
            patient_id = excluded.patient_id, patient_name = excluded.patient_name,
            study_date = excluded.study_date, accession_number = excluded.accession_number,
            attributes = excluded.attributes, public_id = excluded.public_id,
            patient_public_id = excluded.patient_public_id,
            main_tags = excluded.main_tags, patient_main_tags = excluded.patient_main_tags",
    )
    .bind(&new.study_instance_uid)
    .bind(&new.patient_id)
    .bind(&new.patient_name)
    .bind(&new.study_date)
    .bind(&new.accession_number)
    .bind(new.study_attributes.to_string())
    .bind(&new.study_public_id)
    .bind(&new.patient_public_id)
    .bind(new.study_main_tags.to_string())
    .bind(new.patient_main_tags.to_string())
    .bind(&new.project)
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "INSERT INTO series (series_instance_uid, study_instance_uid, modality, series_number,
                             attributes, public_id, main_tags)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (series_instance_uid) DO UPDATE SET
            modality = excluded.modality, series_number = excluded.series_number,
            attributes = excluded.attributes, public_id = excluded.public_id,
            main_tags = excluded.main_tags",
    )
    .bind(&new.series_instance_uid)
    .bind(&new.study_instance_uid)
    .bind(&new.modality)
    .bind(new.series_number)
    .bind(new.series_attributes.to_string())
    .bind(&new.series_public_id)
    .bind(new.series_main_tags.to_string())
    .execute(&mut *conn)
    .await?;

    let received_ms = now_ms();
    sqlx::query(
        "INSERT INTO instances (sop_instance_uid, series_instance_uid, sop_class_uid,
                                instance_number, transfer_syntax_uid, object_key, size_bytes,
                                attributes, metadata, public_id, main_tags, received_ms,
                                sha256, checked_ms, check_failure)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NULL)
         ON CONFLICT (sop_instance_uid) DO UPDATE SET
            sop_class_uid = excluded.sop_class_uid,
            instance_number = excluded.instance_number,
            transfer_syntax_uid = excluded.transfer_syntax_uid,
            object_key = excluded.object_key, size_bytes = excluded.size_bytes,
            attributes = excluded.attributes, metadata = excluded.metadata,
            public_id = excluded.public_id, main_tags = excluded.main_tags,
            received_ms = excluded.received_ms, sha256 = excluded.sha256,
            checked_ms = excluded.checked_ms, check_failure = NULL",
    )
    .bind(&new.sop_instance_uid)
    .bind(&new.series_instance_uid)
    .bind(&new.sop_class_uid)
    .bind(new.instance_number)
    .bind(&new.transfer_syntax_uid)
    .bind(&new.object_key)
    .bind(new.size_bytes)
    .bind(new.instance_attributes.to_string())
    .bind(new.metadata.to_string())
    .bind(&new.instance_public_id)
    .bind(new.instance_main_tags.to_string())
    .bind(received_ms)
    .bind(&new.sha256)
    // a file hashed as it is stored is checked then; one without a hash never was
    .bind(new.sha256.as_ref().map(|_| now_ms()))
    .execute(&mut *conn)
    .await?;
    // the study's counts on its row: one image more unless this one replaced itself, and
    // received now, the latest of its images
    sqlx::query(
        "UPDATE studies SET instance_count = instance_count + $2, last_ms = $3
          WHERE study_instance_uid = $1",
    )
    .bind(&new.study_instance_uid)
    .bind(i64::from(existing.is_none()))
    .bind(received_ms)
    .execute(&mut *conn)
    .await?;
    refresh_study_series(conn, &new.study_instance_uid).await?;
    if new.forward {
        sqlx::query(
            "INSERT INTO forward_due (study_instance_uid, touched_ms) VALUES ($1, $2)
             ON CONFLICT (study_instance_uid) DO UPDATE SET touched_ms = excluded.touched_ms",
        )
        .bind(&new.study_instance_uid)
        .bind(now_ms())
        .execute(&mut *conn)
        .await?;
    }
    if new.result {
        sqlx::query(
            "INSERT INTO write_back_due (study_instance_uid, touched_ms) VALUES ($1, $2)
             ON CONFLICT (study_instance_uid) DO UPDATE SET touched_ms = excluded.touched_ms",
        )
        .bind(&new.study_instance_uid)
        .bind(now_ms())
        .execute(&mut *conn)
        .await?;
    }

    Ok(match existing {
        Some((_, previous_key)) => Recorded::Replaced { previous_key },
        None => Recorded::Added,
    })
}
