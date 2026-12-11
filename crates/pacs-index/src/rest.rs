//! Lookups by public ID, for the REST API.

use std::collections::HashMap;

use serde_json::Value;
use sqlx::Row;
use sqlx::any::AnyRow;

use crate::{Error, Index, now_ms, parse};

/// A study or series is stable once nothing new has arrived for this long, the reference
/// server's default `StableAge`.
pub const STABLE_AGE_SECONDS: i64 = 60;

/// The latest arrival among `$instances`, in epoch milliseconds, as `last_ms`.
macro_rules! last_arrival {
    ($instances:literal) => {
        concat!("(SELECT max(i.received_ms) ", $instances, ") AS last_ms")
    };
}

/// `YYYYMMDDTHHMMSS` in UTC, the reference server's LastUpdate format, from epoch ms.
pub(crate) fn last_update_text(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil date from days since 1970-01-01 (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}{month:02}{day:02}T{:02}{:02}{:02}",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// LastUpdate and IsStable from the latest arrival.
fn freshness(last_ms: Option<i64>) -> (String, bool) {
    match last_ms {
        Some(ms) => (
            last_update_text(ms),
            now_ms() - ms > STABLE_AGE_SECONDS * 1000,
        ),
        None => (String::new(), true),
    }
}

/// A patient: the studies with its patient ID.
#[derive(Debug, Clone, PartialEq)]
pub struct RestPatient {
    pub public_id: String,
    /// The patient's main tags as its first study brought them.
    pub main_tags: Value,
    /// Public IDs of its studies, by study date.
    pub studies: Vec<String>,
    pub last_update: String,
    pub is_stable: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RestStudy {
    pub public_id: String,
    pub study_instance_uid: String,
    pub patient_public_id: String,
    pub main_tags: Value,
    pub patient_main_tags: Value,
    /// Public IDs of its series, by series number.
    pub series: Vec<String>,
    /// When its latest instance arrived, UTC, `YYYYMMDDTHHMMSS`.
    pub last_update: String,
    /// Whether nothing has arrived for [`STABLE_AGE_SECONDS`].
    pub is_stable: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RestSeries {
    pub public_id: String,
    pub series_instance_uid: String,
    pub study_instance_uid: String,
    pub parent_study: String,
    pub main_tags: Value,
    /// Public IDs of its instances, by instance number.
    pub instances: Vec<String>,
    pub last_update: String,
    pub is_stable: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RestInstance {
    pub public_id: String,
    pub sop_instance_uid: String,
    pub series_instance_uid: String,
    pub study_instance_uid: String,
    pub parent_series: String,
    pub parent_study: String,
    pub parent_patient: String,
    pub main_tags: Value,
    pub instance_number: Option<i64>,
    pub transfer_syntax_uid: String,
    pub object_key: String,
    pub size_bytes: i64,
    pub sop_class_uid: String,
    /// When its stored file was received, `YYYYMMDDTHHMMSS` in UTC.
    pub reception_date: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Statistics {
    /// 1 for a study.
    pub studies: i64,
    pub series: i64,
    pub instances: i64,
    pub size_bytes: i64,
}

/// An instance query: the columns `instance` reads, then `$where` on `$1` and `$order`
/// (literals), all fixed at compile time as sqlx wants. `$2` is the account.
macro_rules! instance_query {
    ($where:literal) => {
        instance_query!($where, "")
    };
    ($where:literal, $order:literal) => {
        concat!(
            "SELECT i.public_id, i.sop_instance_uid, i.series_instance_uid,
                    se.study_instance_uid, se.public_id AS parent_series,
                    st.public_id AS parent_study, st.patient_public_id AS parent_patient,
                    i.main_tags, i.instance_number, i.transfer_syntax_uid, i.object_key,
                    i.size_bytes, i.sop_class_uid, i.received_ms
               FROM instances i
               JOIN series se USING (series_instance_uid)
               JOIN studies st ON st.study_instance_uid = se.study_instance_uid ",
            $where,
            " AND",
            seen!("st", "2"),
            $order
        )
    };
}

/// Series under the studies where `$key = $1`, with their latest arrival, by study date,
/// study, then series number.
macro_rules! series_query {
    ($key:literal) => {
        concat!(
            "SELECT se.public_id, se.series_instance_uid, se.study_instance_uid,
                    se.main_tags, st.public_id AS parent_study, ",
            last_arrival!("FROM instances i WHERE i.series_instance_uid = se.series_instance_uid"),
            " FROM series se JOIN studies st USING (study_instance_uid)
              WHERE ",
            $key,
            " = $1 AND se.public_id IS NOT NULL AND",
            seen!("st", "2"),
            "ORDER BY st.study_date NULLS LAST, st.study_instance_uid,
                      se.series_number IS NULL, se.series_number, se.series_instance_uid"
        )
    };
}

/// The public IDs of the instances under the studies where `$key = $1`, each with its
/// series UID, by instance number: a series' list in one query for all of them.
macro_rules! instance_ids_query {
    ($key:literal) => {
        concat!(
            "SELECT i.series_instance_uid, i.public_id FROM instances i
               JOIN series se USING (series_instance_uid)
               JOIN studies st ON st.study_instance_uid = se.study_instance_uid
              WHERE ",
            $key,
            " = $1 AND",
            seen!("st", "2"),
            "ORDER BY i.instance_number IS NULL, i.instance_number, i.sop_instance_uid"
        )
    };
}

/// Totals under the studies where `$key = $1`.
macro_rules! statistics_query {
    ($key:literal) => {
        concat!(
            "SELECT count(DISTINCT st.study_instance_uid) AS studies,
                    count(DISTINCT se.series_instance_uid) AS series,
                    count(i.sop_instance_uid) AS instances,
                    CAST(coalesce(sum(i.size_bytes), 0) AS BIGINT) AS size_bytes,
                    count(st.study_instance_uid) AS found
               FROM studies st
               LEFT JOIN series se ON se.study_instance_uid = st.study_instance_uid
               LEFT JOIN instances i ON i.series_instance_uid = se.series_instance_uid
              WHERE ",
            $key,
            " = $1 AND",
            seen!("st", "2")
        )
    };
}

fn instance(row: AnyRow) -> Result<RestInstance, Error> {
    Ok(RestInstance {
        public_id: row.try_get("public_id")?,
        sop_instance_uid: row.try_get("sop_instance_uid")?,
        series_instance_uid: row.try_get("series_instance_uid")?,
        study_instance_uid: row.try_get("study_instance_uid")?,
        parent_series: row.try_get("parent_series")?,
        parent_study: row.try_get("parent_study")?,
        parent_patient: row.try_get("parent_patient")?,
        main_tags: parse(row.try_get("main_tags")?)?,
        instance_number: row.try_get("instance_number")?,
        transfer_syntax_uid: row.try_get("transfer_syntax_uid")?,
        object_key: row.try_get("object_key")?,
        size_bytes: row.try_get("size_bytes")?,
        sop_class_uid: row.try_get("sop_class_uid")?,
        reception_date: last_update_text(row.try_get("received_ms")?),
    })
}

impl Index {
    /// Public IDs of every patient, or of those with Patient ID `patient_id`.
    pub async fn patient_public_ids(&self, patient_id: Option<&str>) -> Result<Vec<String>, Error> {
        Ok(sqlx::query_scalar(concat!(
            "SELECT DISTINCT st.patient_public_id FROM studies st
              WHERE st.patient_public_id IS NOT NULL
                AND (CAST($1 AS TEXT) IS NULL OR st.patient_id = $1)
                AND",
            seen!("st", "2"),
            "ORDER BY st.patient_public_id"
        ))
        .bind(patient_id)
        .bind(self.account())
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn rest_patient(&self, public_id: &str) -> Result<Option<RestPatient>, Error> {
        // the first study to arrive gives the patient's main tags, as the patient was
        // created with it
        let rows = sqlx::query(concat!(
            "SELECT st.public_id, st.patient_main_tags,
                    (SELECT min(i.received_ms) FROM instances i JOIN series se
                       USING (series_instance_uid)
                      WHERE se.study_instance_uid = st.study_instance_uid) AS first_ms,
                    (SELECT max(i.received_ms) FROM instances i JOIN series se
                       USING (series_instance_uid)
                      WHERE se.study_instance_uid = st.study_instance_uid) AS last_ms
               FROM studies st WHERE st.patient_public_id = $1 AND",
            seen!("st", "2"),
            "ORDER BY st.study_date NULLS LAST, st.study_instance_uid"
        ))
        .bind(public_id)
        .bind(self.account())
        .fetch_all(&self.pool)
        .await?;
        let mut first: Option<(i64, &AnyRow)> = None;
        let mut last_ms: Option<i64> = None;
        let mut studies = Vec::with_capacity(rows.len());
        for row in &rows {
            let first_ms: Option<i64> = row.try_get("first_ms")?;
            let first_ms = first_ms.unwrap_or(i64::MAX);
            if first.is_none_or(|(ms, _)| first_ms < ms) {
                first = Some((first_ms, row));
            }
            let row_last: Option<i64> = row.try_get("last_ms")?;
            last_ms = last_ms.max(row_last);
            if let Some(id) = row.try_get::<Option<String>, _>("public_id")? {
                studies.push(id);
            }
        }
        let Some((_, first)) = first else {
            return Ok(None);
        };
        let (last_update, is_stable) = freshness(last_ms);
        Ok(Some(RestPatient {
            public_id: public_id.to_owned(),
            main_tags: parse(first.try_get("patient_main_tags")?)?,
            studies,
            last_update,
            is_stable,
        }))
    }

    /// A patient's instances, by study date, series number then instance number.
    pub async fn rest_patient_instances(
        &self,
        patient_public_id: &str,
    ) -> Result<Vec<RestInstance>, Error> {
        sqlx::query(instance_query!(
            "WHERE st.patient_public_id = $1",
            "ORDER BY st.study_date NULLS LAST, st.study_instance_uid,
                       se.series_number IS NULL, se.series_number, se.series_instance_uid,
                       i.instance_number IS NULL, i.instance_number, i.sop_instance_uid"
        ))
        .bind(patient_public_id)
        .bind(self.account())
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(instance)
        .collect()
    }

    /// Public IDs of every study.
    pub async fn study_public_ids(&self) -> Result<Vec<String>, Error> {
        Ok(sqlx::query_scalar(concat!(
            "SELECT st.public_id FROM studies st WHERE st.public_id IS NOT NULL AND",
            seen!("st", "1"),
            "ORDER BY st.public_id"
        ))
        .bind(self.account())
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn rest_study(&self, public_id: &str) -> Result<Option<RestStudy>, Error> {
        let Some(row) = sqlx::query(concat!(
            "SELECT st.public_id, st.study_instance_uid, st.patient_public_id, st.main_tags,
                        st.patient_main_tags, ",
            last_arrival!(
                "FROM instances i JOIN series se USING (series_instance_uid)
                      WHERE se.study_instance_uid = st.study_instance_uid"
            ),
            " FROM studies st WHERE st.public_id = $1 AND",
            seen!("st", "2")
        ))
        .bind(public_id)
        .bind(self.account())
        .fetch_optional(&self.pool)
        .await?
        else {
            return Ok(None);
        };
        let study_instance_uid: String = row.try_get("study_instance_uid")?;
        let series = sqlx::query_scalar(
            "SELECT public_id FROM series WHERE study_instance_uid = $1
              ORDER BY series_number IS NULL, series_number, series_instance_uid",
        )
        .bind(&study_instance_uid)
        .fetch_all(&self.pool)
        .await?;
        let (last_update, is_stable) = freshness(row.try_get("last_ms")?);
        Ok(Some(RestStudy {
            public_id: row.try_get("public_id")?,
            study_instance_uid,
            patient_public_id: row.try_get("patient_public_id")?,
            main_tags: parse(row.try_get("main_tags")?)?,
            patient_main_tags: parse(row.try_get("patient_main_tags")?)?,
            series,
            last_update,
            is_stable,
        }))
    }

    pub async fn rest_series(&self, public_id: &str) -> Result<Option<RestSeries>, Error> {
        let Some(row) = sqlx::query(concat!(
            "SELECT se.public_id, se.series_instance_uid, se.study_instance_uid,
                        se.main_tags, st.public_id AS parent_study, ",
            last_arrival!("FROM instances i WHERE i.series_instance_uid = se.series_instance_uid"),
            " FROM series se JOIN studies st USING (study_instance_uid)
                  WHERE se.public_id = $1 AND",
            seen!("st", "2")
        ))
        .bind(public_id)
        .bind(self.account())
        .fetch_optional(&self.pool)
        .await?
        else {
            return Ok(None);
        };
        let series_instance_uid: String = row.try_get("series_instance_uid")?;
        let instances = sqlx::query_scalar(
            "SELECT public_id FROM instances WHERE series_instance_uid = $1
              ORDER BY instance_number IS NULL, instance_number, sop_instance_uid",
        )
        .bind(&series_instance_uid)
        .fetch_all(&self.pool)
        .await?;
        let (last_update, is_stable) = freshness(row.try_get("last_ms")?);
        Ok(Some(RestSeries {
            public_id: row.try_get("public_id")?,
            series_instance_uid,
            study_instance_uid: row.try_get("study_instance_uid")?,
            parent_study: row.try_get("parent_study")?,
            main_tags: parse(row.try_get("main_tags")?)?,
            instances,
            last_update,
            is_stable,
        }))
    }

    pub async fn rest_instance(&self, public_id: &str) -> Result<Option<RestInstance>, Error> {
        sqlx::query(instance_query!("WHERE i.public_id = $1"))
            .bind(public_id)
            .bind(self.account())
            .fetch_optional(&self.pool)
            .await?
            .map(instance)
            .transpose()
    }

    /// The public ID of the series with this UID.
    pub async fn series_public_id(
        &self,
        series_instance_uid: &str,
    ) -> Result<Option<String>, Error> {
        Ok(sqlx::query_scalar(concat!(
            "SELECT se.public_id FROM series se JOIN studies st USING (study_instance_uid)
                  WHERE se.series_instance_uid = $1 AND",
            seen!("st", "2")
        ))
        .bind(series_instance_uid)
        .bind(self.account())
        .fetch_optional(&self.pool)
        .await?
        .flatten())
    }

    pub async fn rest_instance_by_uid(
        &self,
        sop_instance_uid: &str,
    ) -> Result<Option<RestInstance>, Error> {
        sqlx::query(instance_query!("WHERE i.sop_instance_uid = $1"))
            .bind(sop_instance_uid)
            .bind(self.account())
            .fetch_optional(&self.pool)
            .await?
            .map(instance)
            .transpose()
    }

    /// Whether a series the account sees has this public ID.
    pub async fn series_public_id_exists(&self, public_id: &str) -> Result<bool, Error> {
        Ok(sqlx::query_scalar::<_, i64>(concat!(
            "SELECT count(*) FROM series se JOIN studies st USING (study_instance_uid)
              WHERE se.public_id = $1 AND",
            seen!("st", "2")
        ))
        .bind(public_id)
        .bind(self.account())
        .fetch_one(&self.pool)
        .await?
            > 0)
    }

    /// A series' instances, by instance number, in one query.
    pub async fn rest_series_instances(
        &self,
        series_public_id: &str,
    ) -> Result<Vec<RestInstance>, Error> {
        sqlx::query(instance_query!(
            "WHERE se.public_id = $1",
            "ORDER BY i.instance_number IS NULL, i.instance_number, i.sop_instance_uid"
        ))
        .bind(series_public_id)
        .bind(self.account())
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(instance)
        .collect()
    }

    /// A study's series, by series number: two queries whatever their number.
    pub async fn rest_study_series(&self, study_public_id: &str) -> Result<Vec<RestSeries>, Error> {
        self.series_under(
            series_query!("st.public_id"),
            instance_ids_query!("st.public_id"),
            study_public_id,
        )
        .await
    }

    /// A patient's series, by study date then series number: two queries whatever their
    /// number.
    pub async fn rest_patient_series(
        &self,
        patient_public_id: &str,
    ) -> Result<Vec<RestSeries>, Error> {
        self.series_under(
            series_query!("st.patient_public_id"),
            instance_ids_query!("st.patient_public_id"),
            patient_public_id,
        )
        .await
    }

    async fn series_under(
        &self,
        series_sql: &'static str,
        ids_sql: &'static str,
        id: &str,
    ) -> Result<Vec<RestSeries>, Error> {
        let rows = sqlx::query(series_sql)
            .bind(id)
            .bind(self.account())
            .fetch_all(&self.pool)
            .await?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let mut instances: HashMap<String, Vec<String>> = HashMap::new();
        for row in sqlx::query(ids_sql)
            .bind(id)
            .bind(self.account())
            .fetch_all(&self.pool)
            .await?
        {
            instances
                .entry(row.try_get("series_instance_uid")?)
                .or_default()
                .push(row.try_get("public_id")?);
        }
        rows.into_iter()
            .map(|row| {
                let series_instance_uid: String = row.try_get("series_instance_uid")?;
                let (last_update, is_stable) = freshness(row.try_get("last_ms")?);
                Ok(RestSeries {
                    public_id: row.try_get("public_id")?,
                    instances: instances.remove(&series_instance_uid).unwrap_or_default(),
                    series_instance_uid,
                    study_instance_uid: row.try_get("study_instance_uid")?,
                    parent_study: row.try_get("parent_study")?,
                    main_tags: parse(row.try_get("main_tags")?)?,
                    last_update,
                    is_stable,
                })
            })
            .collect()
    }

    /// A patient's studies, by study date: two queries whatever their number.
    pub async fn rest_patient_studies(
        &self,
        patient_public_id: &str,
    ) -> Result<Vec<RestStudy>, Error> {
        let rows = sqlx::query(concat!(
            "SELECT st.public_id, st.study_instance_uid, st.patient_public_id, st.main_tags,
                        st.patient_main_tags, ",
            last_arrival!(
                "FROM instances i JOIN series se USING (series_instance_uid)
                      WHERE se.study_instance_uid = st.study_instance_uid"
            ),
            " FROM studies st
              WHERE st.patient_public_id = $1 AND st.public_id IS NOT NULL AND",
            seen!("st", "2"),
            "ORDER BY st.study_date NULLS LAST, st.study_instance_uid"
        ))
        .bind(patient_public_id)
        .bind(self.account())
        .fetch_all(&self.pool)
        .await?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let mut series: HashMap<String, Vec<String>> = HashMap::new();
        for row in sqlx::query(concat!(
            "SELECT se.study_instance_uid, se.public_id FROM series se
               JOIN studies st USING (study_instance_uid)
              WHERE st.patient_public_id = $1 AND",
            seen!("st", "2"),
            "ORDER BY se.series_number IS NULL, se.series_number, se.series_instance_uid"
        ))
        .bind(patient_public_id)
        .bind(self.account())
        .fetch_all(&self.pool)
        .await?
        {
            series
                .entry(row.try_get("study_instance_uid")?)
                .or_default()
                .push(row.try_get("public_id")?);
        }
        rows.into_iter()
            .map(|row| {
                let study_instance_uid: String = row.try_get("study_instance_uid")?;
                let (last_update, is_stable) = freshness(row.try_get("last_ms")?);
                Ok(RestStudy {
                    public_id: row.try_get("public_id")?,
                    series: series.remove(&study_instance_uid).unwrap_or_default(),
                    study_instance_uid,
                    patient_public_id: row.try_get("patient_public_id")?,
                    main_tags: parse(row.try_get("main_tags")?)?,
                    patient_main_tags: parse(row.try_get("patient_main_tags")?)?,
                    last_update,
                    is_stable,
                })
            })
            .collect()
    }

    /// A study's instances, by series number then instance number.
    pub async fn rest_study_instances(
        &self,
        study_public_id: &str,
    ) -> Result<Vec<RestInstance>, Error> {
        sqlx::query(instance_query!(
            "WHERE st.public_id = $1",
            "ORDER BY se.series_number IS NULL, se.series_number, se.series_instance_uid,
                       i.instance_number IS NULL, i.instance_number, i.sop_instance_uid"
        ))
        .bind(study_public_id)
        .bind(self.account())
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(instance)
        .collect()
    }

    pub async fn study_statistics(
        &self,
        study_public_id: &str,
    ) -> Result<Option<Statistics>, Error> {
        self.statistics(statistics_query!("st.public_id"), study_public_id)
            .await
    }

    /// Totals over a patient's studies.
    pub async fn patient_statistics(
        &self,
        patient_public_id: &str,
    ) -> Result<Option<Statistics>, Error> {
        self.statistics(statistics_query!("st.patient_public_id"), patient_public_id)
            .await
    }

    async fn statistics(&self, sql: &'static str, id: &str) -> Result<Option<Statistics>, Error> {
        let row = sqlx::query(sql)
            .bind(id)
            .bind(self.account())
            .fetch_one(&self.pool)
            .await?;
        let found: i64 = row.try_get("found")?;
        if found == 0 {
            return Ok(None);
        }
        Ok(Some(Statistics {
            studies: row.try_get("studies")?,
            series: row.try_get("series")?,
            instances: row.try_get("instances")?,
            size_bytes: row.try_get("size_bytes")?,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::last_update_text;

    #[test]
    fn last_update_is_utc_civil_time() {
        assert_eq!(last_update_text(0), "19700101T000000");
        // 2026-10-24T17:53:00.123Z
        assert_eq!(last_update_text(1_792_864_380_123), "20261024T175300");
        // a leap day
        assert_eq!(last_update_text(951_782_400_000), "20000229T000000");
    }
}
