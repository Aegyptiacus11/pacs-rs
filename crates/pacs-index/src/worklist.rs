//! The web interface's study list, a page at a time: filtered, sorted, counted and cut in the
//! database, so that the browser never loads the whole archive. Free text matches words in
//! the patient's name and ID, the accession number, the study description, the referring
//! physician and the date; the rest are exact filters. Fields the index keeps only among a
//! study's main tags (description, time, referring physician, sex) are read from that JSON in
//! the query, the dialect's way.

use serde_json::Value;
use sqlx::Row;
use sqlx::any::AnyRow;

use crate::{Dialect, Error, Index, parse};

/// What the list shows.
#[derive(Debug, Clone, Default)]
pub struct WorklistQuery {
    /// Each must appear somewhere in the study (any case).
    pub words: Vec<String>,
    /// Study dates from and to, `YYYYMMDD`, both included; `None` leaves that end open.
    pub from: Option<String>,
    pub to: Option<String>,
    /// Studies with a series of any of these modalities; empty for any.
    pub modalities: Vec<String>,
    /// Patient sex, `O` standing for anything but `F` and `M` (and for none); empty for any.
    pub sexes: Vec<String>,
    /// The patient's age at the study, in whole years: any of these ranges, both ends
    /// included, either open; empty for any. Studies without both dates match none.
    pub ages: Vec<(Option<i64>, Option<i64>)>,
    /// Studies with any of these labels; empty for any.
    pub labels: Vec<String>,
    /// One patient's studies, by the patient's public ID.
    pub patient: Option<String>,
    pub sort: WorklistSort,
    pub descending: bool,
    pub offset: i64,
    pub limit: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum WorklistSort {
    Patient,
    Description,
    Modality,
    #[default]
    Date,
    Series,
    Instances,
    /// When the study's latest instance arrived.
    Received,
}

/// One study of the list, with what a row shows.
#[derive(Debug, Clone, PartialEq)]
pub struct WorklistStudy {
    pub public_id: String,
    pub study_instance_uid: String,
    pub patient_public_id: String,
    pub main_tags: Value,
    pub patient_main_tags: Value,
    pub modalities: Vec<String>,
    pub series: i64,
    pub instances: i64,
    /// When its latest instance arrived, epoch ms.
    pub last_ms: Option<i64>,
    /// Its labels, sorted.
    pub labels: Vec<String>,
}

/// What the whole filtered list holds.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct WorklistSummary {
    pub patients: i64,
    pub studies: i64,
    pub series: i64,
    pub instances: i64,
    /// Studies with each modality, the most first.
    pub by_modality: Vec<(String, i64)>,
}

/// The choices the filters offer, with how many studies choosing each would find: the other
/// filters kept, its own left aside (or every other modality would say 0 once one is
/// chosen). Modalities, sexes (as in [`WorklistQuery::sexes`]), study dates, the patients'
/// ages at the study (whole years, as text) and the studies' labels.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct WorklistFacets {
    pub modalities: Vec<(String, i64)>,
    pub sexes: Vec<(String, i64)>,
    pub dates: Vec<(String, i64)>,
    pub ages: Vec<(String, i64)>,
    pub labels: Vec<(String, i64)>,
}

/// What the studies chosen are made of, for charts. A value the files leave out is counted
/// under `""`, so that every list adds up to the whole.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct WorklistStatistics {
    pub patients: i64,
    pub studies: i64,
    pub series: i64,
    pub instances: i64,
    /// Bytes of their files as stored.
    pub bytes: i64,
    /// Patients of each sex: `F`, `M`, `O` for anything else they carry.
    pub sexes: Vec<(String, i64)>,
    /// Studies by the patient's age then, in whole years.
    pub ages: Vec<(String, i64)>,
    /// Studies by year, `YYYY`.
    pub years: Vec<(String, i64)>,
    /// Studies with a series from each manufacturer, the most first; one from two scanners
    /// counts for both.
    pub manufacturers: Vec<(String, i64)>,
    /// What each modality takes, the most studies first.
    pub modalities: Vec<ModalityShare>,
    /// Files received each month, `YYYY-MM` in UTC, and their bytes.
    pub received: Vec<(String, i64, i64)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ModalityShare {
    pub modality: String,
    pub studies: i64,
    pub instances: i64,
    pub bytes: i64,
}

pub(crate) enum Arg {
    Text(String),
    Int(i64),
}

/// SQL text and its arguments, each placed as the next `$n`.
#[derive(Default)]
pub(crate) struct Sql {
    pub(crate) text: String,
    pub(crate) args: Vec<Arg>,
}

impl Sql {
    pub(crate) fn arg(&mut self, arg: Arg) -> String {
        self.args.push(arg);
        format!("${}", self.args.len())
    }
    pub(crate) fn text(&mut self, s: impl Into<String>) -> String {
        self.arg(Arg::Text(s.into()))
    }
    pub(crate) fn query(self) -> sqlx::query::Query<'static, sqlx::Any, sqlx::any::AnyArguments> {
        let mut q = sqlx::query(sqlx::AssertSqlSafe(self.text));
        for arg in self.args {
            q = match arg {
                Arg::Text(s) => q.bind(s),
                Arg::Int(n) => q.bind(n),
            };
        }
        q
    }
}

/// `%` and `_` (and the escape itself) matched as themselves in a LIKE pattern.
fn like_escape(word: &str) -> String {
    let mut out = String::with_capacity(word.len() + 2);
    out.push('%');
    for c in word.to_lowercase().chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// The condition that `age` (SQL text) is in one of `ranges`.
fn aged(age: &str, ranges: &[(Option<i64>, Option<i64>)], sql: &mut Sql) -> String {
    let any: Vec<String> = ranges
        .iter()
        .map(|&(from, to)| {
            let mut both = vec![format!("{age} IS NOT NULL")];
            if let Some(from) = from {
                both.push(format!("{age} >= {}", sql.arg(Arg::Int(from))));
            }
            if let Some(to) = to {
                both.push(format!("{age} <= {}", sql.arg(Arg::Int(to))));
            }
            format!("({})", both.join(" AND "))
        })
        .collect();
    format!("({})", any.join(" OR "))
}

impl Index {
    /// The condition that `studies st` is one this value's account may see; none without
    /// an account.
    pub(crate) fn seen_clause(&self, sql: &mut Sql) -> Option<String> {
        self.seen_as("st", sql)
    }

    /// The same for `studies` under another name in the query.
    fn seen_as(&self, alias: &str, sql: &mut Sql) -> Option<String> {
        let account = sql.text(self.account()?);
        Some(format!(
            "({alias}.project IN (SELECT project FROM account_projects WHERE account = {account})
              OR ('project:' || {alias}.project) = {account})"
        ))
    }

    /// A main tag of `column` (a JSON object of strings), as SQL text.
    fn main_tag(&self, column: &str, key: &str) -> String {
        match self.dialect {
            Dialect::Sqlite => format!("json_extract({column}, '$.{key}')"),
            Dialect::Postgres => format!("(({column})::jsonb ->> '{key}')"),
        }
    }

    fn sex(&self) -> String {
        format!(
            "coalesce(nullif({}, ''), 'O')",
            self.main_tag("st.patient_main_tags", "PatientSex")
        )
    }

    /// The patient's age at the study in whole years, NULL unless both dates are YYYYMMDD.
    fn age(&self) -> String {
        self.age_on("st.study_date")
    }

    /// The patient's age on a day (`day`, SQL text) in whole years, NULL unless it and the
    /// birth date are YYYYMMDD: the dates as numbers, one subtracted from the other, in ten
    /// thousands.
    fn age_on(&self, day: &str) -> String {
        let birth = self.main_tag("st.patient_main_tags", "PatientBirthDate");
        let is_date = |text: &str| match self.dialect {
            Dialect::Sqlite => {
                format!("{text} GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'")
            }
            Dialect::Postgres => format!("{text} ~ '^[0-9]{{8}}$'"),
        };
        format!(
            "(CASE WHEN {} AND {}
                   THEN (CAST({day} AS INTEGER) - CAST({birth} AS INTEGER)) / 10000 END)",
            is_date(day),
            is_date(&birth)
        )
    }

    /// The conditions of `query` on `studies st`, its arguments added to `sql`.
    fn worklist_where(&self, query: &WorklistQuery, sql: &mut Sql) -> String {
        let mut and = vec!["st.public_id IS NOT NULL".to_owned()];
        and.extend(self.seen_clause(sql));
        if let Some(patient) = &query.patient {
            and.push(format!("st.patient_public_id = {}", sql.text(patient)));
        }
        if let Some(from) = &query.from {
            and.push(format!("st.study_date >= {}", sql.text(from)));
        }
        if let Some(to) = &query.to {
            and.push(format!("st.study_date <= {}", sql.text(to)));
        }
        if !query.modalities.is_empty() {
            let list: Vec<String> = query.modalities.iter().map(|m| sql.text(m)).collect();
            and.push(format!(
                "EXISTS (SELECT 1 FROM series se WHERE se.study_instance_uid = st.study_instance_uid
                           AND se.modality IN ({}))",
                list.join(", ")
            ));
        }
        if !query.labels.is_empty() {
            let list: Vec<String> = query.labels.iter().map(|l| sql.text(l)).collect();
            and.push(format!(
                "EXISTS (SELECT 1 FROM labels l WHERE l.public_id = st.public_id
                           AND l.label IN ({}))",
                list.join(", ")
            ));
        }
        if !query.sexes.is_empty() {
            let list: Vec<String> = query.sexes.iter().map(|s| sql.text(s)).collect();
            let known = "('F', 'M')";
            // "O": whatever is neither F nor M
            let other = query.sexes.iter().any(|s| s == "O");
            and.push(format!(
                "({sex} IN ({list}){or})",
                sex = self.sex(),
                list = list.join(", "),
                or = if other {
                    format!(" OR {} NOT IN {known}", self.sex())
                } else {
                    String::new()
                }
            ));
        }
        if !query.ages.is_empty() {
            and.push(aged(&self.age(), &query.ages, sql));
        }
        let fields = [
            "coalesce(st.patient_name, '')".to_owned(),
            "coalesce(st.patient_id, '')".to_owned(),
            "coalesce(st.accession_number, '')".to_owned(),
            "coalesce(st.study_date, '')".to_owned(),
            format!(
                "coalesce({}, '')",
                self.main_tag("st.main_tags", "StudyDescription")
            ),
            format!(
                "coalesce({}, '')",
                self.main_tag("st.main_tags", "ReferringPhysicianName")
            ),
        ];
        for word in query.words.iter().filter(|w| !w.is_empty()) {
            let pattern = sql.text(like_escape(word));
            let any: Vec<String> = fields
                .iter()
                .map(|f| format!("lower({f}) LIKE {pattern} ESCAPE '\\'"))
                .collect();
            and.push(format!("({})", any.join(" OR ")));
        }
        and.join(" AND ")
    }

    /// One page of the list, and how many studies the whole list has.
    pub async fn worklist(
        &self,
        query: &WorklistQuery,
    ) -> Result<(Vec<WorklistStudy>, i64), Error> {
        let mut count = Sql::default();
        let filter = self.worklist_where(query, &mut count);
        count.text = format!("SELECT count(*) AS n FROM studies st WHERE {filter}");
        let total: i64 = count.query().fetch_one(&self.pool).await?.try_get("n")?;

        let mut sql = Sql::default();
        let filter = self.worklist_where(query, &mut sql);
        let direction = if query.descending { "DESC" } else { "ASC" };
        let key = match query.sort {
            WorklistSort::Patient => "lower(st.patient_name)".to_owned(),
            WorklistSort::Description => format!(
                "lower({})",
                self.main_tag("st.main_tags", "StudyDescription")
            ),
            WorklistSort::Modality => "st.modalities".to_owned(),
            WorklistSort::Date => format!(
                "st.study_date {direction} NULLS LAST, {}",
                self.main_tag("st.main_tags", "StudyTime")
            ),
            WorklistSort::Series => "st.series_count".to_owned(),
            WorklistSort::Instances => "st.instance_count".to_owned(),
            WorklistSort::Received => "st.last_ms".to_owned(),
        };
        let limit = sql.arg(Arg::Int(query.limit.clamp(1, 1000)));
        let offset = sql.arg(Arg::Int(query.offset.max(0)));
        sql.text = format!(
            "SELECT st.public_id, st.study_instance_uid, st.patient_public_id, st.main_tags,
                    st.patient_main_tags, st.series_count, st.instance_count, st.last_ms,
                    st.modalities
               FROM studies st
              WHERE {filter}
              ORDER BY {key} {direction} NULLS LAST, st.public_id
              LIMIT {limit} OFFSET {offset}"
        );
        let mut studies: Vec<WorklistStudy> = sql
            .query()
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(worklist_study)
            .collect::<Result<_, _>>()?;
        let ids: Vec<String> = studies.iter().map(|s| s.public_id.clone()).collect();
        let mut labels = self.labels_of(&ids).await?;
        for study in &mut studies {
            study.labels = labels.remove(&study.public_id).unwrap_or_default();
        }
        Ok((studies, total))
    }

    /// Totals over the whole filtered list (its paging aside).
    pub async fn worklist_summary(&self, query: &WorklistQuery) -> Result<WorklistSummary, Error> {
        let mut sql = Sql::default();
        let filter = self.worklist_where(query, &mut sql);
        let chosen = format!(
            "WITH chosen AS (SELECT st.study_instance_uid, st.patient_public_id, st.series_count,
                                    st.instance_count FROM studies st WHERE {filter})"
        );
        let args = std::mem::take(&mut sql.args);
        let mut totals = Sql {
            args,
            ..Sql::default()
        };
        totals.text = format!(
            "{chosen}
             SELECT (SELECT count(*) FROM chosen) AS studies,
                    (SELECT count(DISTINCT patient_public_id) FROM chosen) AS patients,
                    (SELECT CAST(coalesce(sum(series_count), 0) AS BIGINT) FROM chosen) AS series,
                    (SELECT CAST(coalesce(sum(instance_count), 0) AS BIGINT) FROM chosen) AS instances"
        );
        let row = totals.query().fetch_one(&self.pool).await?;
        let mut by = Sql::default();
        self.worklist_where(query, &mut by);
        by.text = format!(
            "{chosen}
             SELECT se.modality AS value, count(DISTINCT se.study_instance_uid) AS n
               FROM series se JOIN chosen c ON c.study_instance_uid = se.study_instance_uid
              WHERE se.modality IS NOT NULL
              GROUP BY se.modality ORDER BY n DESC, se.modality"
        );
        Ok(WorklistSummary {
            studies: row.try_get("studies")?,
            patients: row.try_get("patients")?,
            series: row.try_get("series")?,
            instances: row.try_get("instances")?,
            by_modality: counts(by.query().fetch_all(&self.pool).await?)?,
        })
    }

    /// Which of these studies, by Study Instance UID, are here for this account to see.
    pub async fn known_studies(&self, uids: &[String]) -> Result<Vec<String>, Error> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let mut sql = Sql::default();
        let seen = self
            .seen_clause(&mut sql)
            .map_or_else(String::new, |seen| format!(" AND {seen}"));
        let list: Vec<String> = uids.iter().map(|uid| sql.text(uid)).collect();
        sql.text = format!(
            "SELECT st.study_instance_uid AS uid FROM studies st
              WHERE st.study_instance_uid IN ({}){seen} ORDER BY st.study_instance_uid",
            list.join(", ")
        );
        sql.query()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(|row| Ok(row.try_get("uid")?))
            .collect()
    }

    /// `sql` with `text` over the studies `query` chooses, as `chosen`: their UID, their
    /// patient, their counts and what `more` adds.
    fn over_chosen(&self, query: &WorklistQuery, more: &str, text: &str) -> Sql {
        let mut sql = Sql::default();
        let filter = self.worklist_where(query, &mut sql);
        sql.text = format!(
            "WITH chosen AS (SELECT st.study_instance_uid, st.patient_public_id, st.series_count,
                                    st.instance_count{more} FROM studies st WHERE {filter})
             {text}"
        );
        sql
    }

    async fn counted(&self, sql: Sql) -> Result<Vec<(String, i64)>, Error> {
        counts(sql.query().fetch_all(&self.pool).await?)
    }

    /// What each filter can choose, with how many studies choosing it would find: `query`'s
    /// other filters kept, its own left aside.
    pub async fn worklist_facets(&self, query: &WorklistQuery) -> Result<WorklistFacets, Error> {
        let without = |change: fn(&mut WorklistQuery)| {
            let mut q = query.clone();
            change(&mut q);
            q
        };
        let modalities = self.over_chosen(
            &without(|q| q.modalities.clear()),
            "",
            "SELECT se.modality AS value, count(DISTINCT se.study_instance_uid) AS n
               FROM series se JOIN chosen c ON c.study_instance_uid = se.study_instance_uid
              WHERE se.modality IS NOT NULL
              GROUP BY se.modality ORDER BY se.modality",
        );
        let sexes = self.over_chosen(
            &without(|q| q.sexes.clear()),
            &format!(
                ", CASE WHEN {sex} IN ('F', 'M') THEN {sex} ELSE 'O' END AS sex",
                sex = self.sex()
            ),
            "SELECT sex AS value, count(*) AS n FROM chosen GROUP BY sex ORDER BY sex",
        );
        let dates = self.over_chosen(
            &without(|q| (q.from, q.to) = (None, None)),
            ", st.study_date",
            "SELECT study_date AS value, count(*) AS n FROM chosen
              WHERE study_date IS NOT NULL AND study_date <> ''
              GROUP BY study_date ORDER BY study_date",
        );
        let ages = self.over_chosen(
            &without(|q| q.ages.clear()),
            &format!(", {} AS age", self.age()),
            "SELECT CAST(age AS TEXT) AS value, count(*) AS n FROM chosen
              WHERE age IS NOT NULL GROUP BY age ORDER BY age",
        );
        let labels = self.over_chosen(
            &without(|q| q.labels.clear()),
            ", st.public_id",
            "SELECT l.label AS value, count(*) AS n
               FROM labels l JOIN chosen c ON c.public_id = l.public_id
              GROUP BY l.label ORDER BY l.label",
        );
        Ok(WorklistFacets {
            modalities: self.counted(modalities).await?,
            sexes: self.counted(sexes).await?,
            dates: self.counted(dates).await?,
            ages: self.counted(ages).await?,
            labels: self.counted(labels).await?,
        })
    }

    /// What the studies `query` chooses are made of (its order and paging aside).
    pub async fn worklist_statistics(
        &self,
        query: &WorklistQuery,
    ) -> Result<WorklistStatistics, Error> {
        let totals = self.over_chosen(
            query,
            "",
            "SELECT count(*) AS studies, count(DISTINCT patient_public_id) AS patients,
                    CAST(coalesce(sum(series_count), 0) AS BIGINT) AS series,
                    CAST(coalesce(sum(instance_count), 0) AS BIGINT) AS instances
               FROM chosen",
        );
        let totals = totals.query().fetch_one(&self.pool).await?;

        // one sex a patient, though their studies may not all say it
        let sex = self.main_tag("st.patient_main_tags", "PatientSex");
        let sexes = self.over_chosen(
            query,
            &format!(
                ", CASE WHEN coalesce({sex}, '') = '' THEN ''
                        WHEN {sex} IN ('F', 'M') THEN {sex} ELSE 'O' END AS sex"
            ),
            "SELECT p.sex AS value, count(*) AS n
               FROM (SELECT max(sex) AS sex FROM chosen GROUP BY patient_public_id) p
              GROUP BY p.sex ORDER BY n DESC, p.sex",
        );
        let ages = self.over_chosen(
            query,
            &format!(", {} AS age", self.age()),
            "SELECT coalesce(CAST(age AS TEXT), '') AS value, count(*) AS n
               FROM chosen GROUP BY age ORDER BY age",
        );
        let years = self.over_chosen(
            query,
            ", substr(coalesce(st.study_date, ''), 1, 4) AS year",
            "SELECT year AS value, count(*) AS n FROM chosen GROUP BY year ORDER BY year",
        );
        let maker = self.main_tag("se.main_tags", "Manufacturer");
        let manufacturers = self.over_chosen(
            query,
            "",
            &format!(
                "SELECT m.maker AS value, count(DISTINCT m.uid) AS n
                   FROM (SELECT coalesce({maker}, '') AS maker, se.study_instance_uid AS uid
                           FROM series se
                           JOIN chosen c ON c.study_instance_uid = se.study_instance_uid) m
                  GROUP BY m.maker ORDER BY n DESC, m.maker"
            ),
        );
        let modalities = self.over_chosen(
            query,
            "",
            "SELECT coalesce(se.modality, '') AS value,
                    count(DISTINCT se.study_instance_uid) AS n, count(*) AS images,
                    CAST(sum(i.size_bytes) AS BIGINT) AS bytes
               FROM chosen c
               JOIN series se ON se.study_instance_uid = c.study_instance_uid
               JOIN instances i ON i.series_instance_uid = se.series_instance_uid
              GROUP BY coalesce(se.modality, '') ORDER BY n DESC, value",
        );
        let modalities = modalities
            .query()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(|r| {
                Ok(ModalityShare {
                    modality: r.try_get("value")?,
                    studies: r.try_get("n")?,
                    instances: r.try_get("images")?,
                    bytes: r.try_get("bytes")?,
                })
            })
            .collect::<Result<Vec<_>, Error>>()?;
        let month = match self.dialect {
            Dialect::Sqlite => "strftime('%Y-%m', i.received_ms / 1000, 'unixepoch')",
            Dialect::Postgres => {
                "to_char(to_timestamp(i.received_ms / 1000) AT TIME ZONE 'UTC', 'YYYY-MM')"
            }
        };
        let received = self.over_chosen(
            query,
            "",
            &format!(
                "SELECT coalesce({month}, '') AS value, count(*) AS n,
                        CAST(sum(i.size_bytes) AS BIGINT) AS bytes
                   FROM chosen c
                   JOIN series se ON se.study_instance_uid = c.study_instance_uid
                   JOIN instances i ON i.series_instance_uid = se.series_instance_uid
                  GROUP BY 1 ORDER BY 1"
            ),
        );
        let received = received
            .query()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(|r| Ok((r.try_get("value")?, r.try_get("n")?, r.try_get("bytes")?)))
            .collect::<Result<Vec<_>, Error>>()?;
        Ok(WorklistStatistics {
            patients: totals.try_get("patients")?,
            studies: totals.try_get("studies")?,
            series: totals.try_get("series")?,
            instances: totals.try_get("instances")?,
            bytes: modalities.iter().map(|m| m.bytes).sum(),
            sexes: self.counted(sexes).await?,
            ages: self.counted(ages).await?,
            years: self.counted(years).await?,
            manufacturers: self.counted(manufacturers).await?,
            modalities,
            received,
        })
    }
}

fn counts(rows: Vec<AnyRow>) -> Result<Vec<(String, i64)>, Error> {
    rows.iter()
        .map(|r| Ok((r.try_get("value")?, r.try_get("n")?)))
        .collect()
}

fn worklist_study(row: AnyRow) -> Result<WorklistStudy, Error> {
    let modalities: Option<String> = row.try_get("modalities")?;
    Ok(WorklistStudy {
        public_id: row.try_get("public_id")?,
        study_instance_uid: row.try_get("study_instance_uid")?,
        patient_public_id: row.try_get("patient_public_id")?,
        main_tags: parse(row.try_get("main_tags")?)?,
        patient_main_tags: parse(row.try_get("patient_main_tags")?)?,
        modalities: modalities
            .map(|m| m.split('\\').map(str::to_owned).collect())
            .unwrap_or_default(),
        series: row.try_get("series_count")?,
        instances: row.try_get("instance_count")?,
        last_ms: row.try_get("last_ms")?,
        labels: Vec::new(),
    })
}

/// The patients' list, a page at a time: those with a study that passes every filter, their
/// own sex and age among them.
#[derive(Debug, Clone, Default)]
pub struct PatientQuery {
    /// Each in the patient's name or Patient ID (any case).
    pub words: Vec<String>,
    /// Study dates from and to, as in [`WorklistQuery`].
    pub from: Option<String>,
    pub to: Option<String>,
    /// A study with a series of any of these modalities; empty for any.
    pub modalities: Vec<String>,
    /// A study with any of these labels; empty for any.
    pub labels: Vec<String>,
    /// As in [`WorklistQuery::sexes`].
    pub sexes: Vec<String>,
    /// The patient's age on `today`, in ranges as in [`WorklistQuery::ages`]. Patients with
    /// no birth date match none.
    pub ages: Vec<(Option<i64>, Option<i64>)>,
    /// The day ages are told on, `YYYYMMDD`; without it no patient has an age.
    pub today: String,
    pub sort: PatientSort,
    pub descending: bool,
    pub offset: i64,
    pub limit: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PatientSort {
    Name,
    /// The date of the latest study.
    #[default]
    LastStudy,
    Studies,
}

/// One patient of the list: their main tags (as a study of theirs brought them), how many
/// studies and images, the modalities, the first and last study dates.
#[derive(Debug, Clone, PartialEq)]
pub struct WorklistPatient {
    pub public_id: String,
    pub main_tags: Value,
    pub studies: i64,
    pub instances: i64,
    pub modalities: Vec<String>,
    pub first_study: Option<String>,
    pub last_study: Option<String>,
}

impl Index {
    /// The conditions of `query` on `studies st`: a patient of the list has a study that
    /// passes them all.
    fn patient_where(&self, query: &PatientQuery, sql: &mut Sql) -> String {
        let studies = WorklistQuery {
            from: query.from.clone(),
            to: query.to.clone(),
            modalities: query.modalities.clone(),
            labels: query.labels.clone(),
            sexes: query.sexes.clone(),
            ..WorklistQuery::default()
        };
        let mut and = vec![self.worklist_where(&studies, sql)];
        if !query.ages.is_empty() {
            and.push(aged(&self.age_today(query), &query.ages, sql));
        }
        for word in query.words.iter().filter(|w| !w.is_empty()) {
            let pattern = sql.text(like_escape(word));
            and.push(format!(
                "(lower(coalesce(st.patient_name, '')) LIKE {pattern} ESCAPE '\\'
                  OR lower(coalesce(st.patient_id, '')) LIKE {pattern} ESCAPE '\\')"
            ));
        }
        and.join(" AND ")
    }

    /// The patient's age on the query's day, put in the text only when it is eight digits:
    /// Postgres works out a constant's cast ahead of the CASE that would keep it from one.
    fn age_today(&self, query: &PatientQuery) -> String {
        let day = &query.today;
        if day.len() == 8 && day.bytes().all(|b| b.is_ascii_digit()) {
            self.age_on(&format!("'{day}'"))
        } else {
            "CAST(NULL AS INTEGER)".to_owned()
        }
    }

    /// What each filter of the patients can choose, with how many patients choosing it would
    /// find: `query`'s other filters kept, its own left aside. Ages are those of
    /// [`PatientQuery::ages`]; a patient seen on two dates counts for both.
    pub async fn patient_facets(&self, query: &PatientQuery) -> Result<WorklistFacets, Error> {
        let over = |change: fn(&mut PatientQuery), more: &str, value: &str, from: &str| {
            let mut q = query.clone();
            change(&mut q);
            let mut sql = Sql::default();
            let filter = self.patient_where(&q, &mut sql);
            sql.text = format!(
                "WITH chosen AS (SELECT st.study_instance_uid, st.public_id, st.patient_public_id,
                                        {more} AS own FROM studies st WHERE {filter})
                 SELECT {value} AS value, count(DISTINCT c.patient_public_id) AS n
                   FROM chosen c {from}
                  GROUP BY {value} ORDER BY {value}"
            );
            sql
        };
        let modalities = over(
            |q| q.modalities.clear(),
            "NULL",
            "se.modality",
            "JOIN series se ON se.study_instance_uid = c.study_instance_uid
                  WHERE se.modality IS NOT NULL",
        );
        let sex = self.sex();
        let sexes = over(
            |q| q.sexes.clear(),
            &format!("CASE WHEN {sex} IN ('F', 'M') THEN {sex} ELSE 'O' END"),
            "c.own",
            "",
        );
        let dates = over(
            |q| (q.from, q.to) = (None, None),
            "st.study_date",
            "c.own",
            "WHERE c.own IS NOT NULL AND c.own <> ''",
        );
        let ages = over(
            |q| q.ages.clear(),
            &format!("CAST({} AS TEXT)", self.age_today(query)),
            "c.own",
            "WHERE c.own IS NOT NULL",
        );
        let labels = over(
            |q| q.labels.clear(),
            "NULL",
            "l.label",
            "JOIN labels l ON l.public_id = c.public_id",
        );
        Ok(WorklistFacets {
            modalities: self.counted(modalities).await?,
            sexes: self.counted(sexes).await?,
            dates: self.counted(dates).await?,
            ages: self.counted(ages).await?,
            labels: self.counted(labels).await?,
        })
    }

    /// One page of patients, and how many patients the whole list has.
    pub async fn worklist_patients(
        &self,
        query: &PatientQuery,
    ) -> Result<(Vec<WorklistPatient>, i64), Error> {
        let mut count = Sql::default();
        let filter = self.patient_where(query, &mut count);
        count.text = format!(
            "SELECT count(DISTINCT st.patient_public_id) AS n FROM studies st WHERE {filter}"
        );
        let total: i64 = count.query().fetch_one(&self.pool).await?.try_get("n")?;

        // the filters choose the patients; each then shows all their studies this account sees
        let mut sql = Sql::default();
        let chosen = self.patient_where(query, &mut sql);
        let mut and = vec!["st.public_id IS NOT NULL".to_owned()];
        and.extend(self.seen_clause(&mut sql));
        and.push(format!(
            "st.patient_public_id IN (SELECT st.patient_public_id FROM studies st WHERE {chosen})"
        ));
        let filter = and.join(" AND ");
        let direction = if query.descending { "DESC" } else { "ASC" };
        let key = match query.sort {
            PatientSort::Name => "lower(max(st.patient_name))",
            PatientSort::LastStudy => "last_study",
            PatientSort::Studies => "studies",
        };
        // the patient's other studies are counted within the same bounds
        let also = match self.seen_as("s2", &mut sql) {
            Some(seen) => format!(" AND {seen}"),
            None => String::new(),
        };
        let modalities = match self.dialect {
            Dialect::Sqlite => format!(
                "(SELECT group_concat(modality, char(92)) FROM
                   (SELECT DISTINCT se.modality FROM series se
                      JOIN studies s2 ON s2.study_instance_uid = se.study_instance_uid
                     WHERE s2.patient_public_id = st.patient_public_id{also}
                       AND se.modality IS NOT NULL ORDER BY se.modality))"
            ),
            Dialect::Postgres => format!(
                "(SELECT string_agg(DISTINCT se.modality, chr(92) ORDER BY se.modality)
                    FROM series se JOIN studies s2 ON s2.study_instance_uid = se.study_instance_uid
                   WHERE s2.patient_public_id = st.patient_public_id{also})"
            ),
        };
        let limit = sql.arg(Arg::Int(query.limit.clamp(1, 1000)));
        let offset = sql.arg(Arg::Int(query.offset.max(0)));
        sql.text = format!(
            "SELECT st.patient_public_id AS id, max(st.patient_main_tags) AS tags,
                    count(*) AS studies,
                    min(nullif(st.study_date, '')) AS first_study,
                    max(nullif(st.study_date, '')) AS last_study,
                    (SELECT CAST(coalesce(sum(s2.instance_count), 0) AS BIGINT) FROM studies s2
                      WHERE s2.patient_public_id = st.patient_public_id{also}) AS instances,
                    {modalities} AS modalities
               FROM studies st
              WHERE {filter}
              GROUP BY st.patient_public_id
              ORDER BY {key} {direction} NULLS LAST, st.patient_public_id
              LIMIT {limit} OFFSET {offset}"
        );
        let patients = sql
            .query()
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| {
                let modalities: Option<String> = row.try_get("modalities")?;
                Ok(WorklistPatient {
                    public_id: row.try_get("id")?,
                    main_tags: parse(row.try_get("tags")?)?,
                    studies: row.try_get("studies")?,
                    instances: row.try_get("instances")?,
                    modalities: modalities
                        .map(|m| m.split('\\').map(str::to_owned).collect())
                        .unwrap_or_default(),
                    first_study: row.try_get("first_study")?,
                    last_study: row.try_get("last_study")?,
                })
            })
            .collect::<Result<_, Error>>()?;
        Ok((patients, total))
    }
}
