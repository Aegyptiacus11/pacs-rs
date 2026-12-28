//! `/ui/api/studies`: the web interface's study list, a page at a time, filtered and sorted by
//! the index rather than in the browser. Query parameters, all optional:
//!
//! - `q`: words, each to be found in the patient's name or ID, the accession number, the
//!   study description, the referring physician or the date;
//! - `from`, `to`: study dates, `YYYYMMDD`, both included;
//! - `modality`, `sex`: comma-separated choices (`sex=O` for anything but F and M);
//! - `age`: the patient's age at the study, comma-separated ranges of whole years, both ends
//!   included, either left open (`0-17,65-`);
//! - `label`: comma-separated labels, the studies with any of them;
//! - `patient`: one patient's studies, by public ID;
//! - `sort`: `patient`, `description`, `modality`, `date` (the default), `series`, `images`
//!   or `received`; `order`: `asc` or `desc` (the default);
//! - `offset`, `limit` (at most 1000, 50 by default);
//! - `summary=true`: also the totals of the whole list and its five last received studies.
//!
//! The answer: `{"Total", "Studies": [...], "Summary"?}`, each study with its ID, its
//! patient's, its and its patient's main tags, modalities, series and image counts, when it
//! last received an image and its labels. `/ui/api/studies/facets` takes the same filters and
//! gives what each can choose, with how many studies choosing it would find, the other
//! filters kept: `{"Modalities", "Sexes", "Dates", "Ages", "Labels"}`.
//!
//! `/ui/api/statistics` takes them too and says what those studies are made of, for charts:
//! `{"Patients", "Studies", "Series", "Instances", "Bytes", "Sexes", "Ages", "Years",
//! "Manufacturers", "Modalities", "Received"}`; the counts are `[value, n]` pairs in order,
//! `""` standing for what the files do not say.
//!
//! `/ui/api/studies/known?uid=1.2.3,1.2.4` (at most 100) answers which of these studies are
//! here, by Study Instance UID: a search of another archive marks them.
//!
//! `/ui/api/patients` lists the patients the same way: `q` (words in the name or Patient ID),
//! `from`, `to`, `modality` and `label` (those with one study that has them all), `sex`,
//! `age` (today's), `sort` (`name`, `last`: the latest study, the default, or `studies`),
//! `order`, `offset`, `limit`; `/ui/api/patients/facets` takes the same filters and counts
//! patients as `/ui/api/studies/facets` counts studies. The list answers `{"Total", "Patients": [...]}`, each with its ID, main tags, study and
//! image counts, modalities and first and last study dates.
//! Part of the web interface: off with it (`PACS_UI=false`).

use std::time::SystemTime;

use crate::scope::Seen;
use axum::Router;
use axum::extract::Query;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use pacs_index::{
    Index, PatientQuery, PatientSort, WorklistFacets, WorklistQuery, WorklistSort, WorklistStudy,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 1000;
const MAX_UIDS: usize = 100;

fn error(status: StatusCode, message: &str) -> Response {
    (status, axum::Json(json!({ "Message": message }))).into_response()
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Params {
    q: String,
    from: Option<String>,
    to: Option<String>,
    modality: String,
    sex: String,
    age: String,
    label: String,
    patient: Option<String>,
    sort: Option<String>,
    order: Option<String>,
    offset: Option<i64>,
    limit: Option<i64>,
    summary: bool,
}

fn list(text: &str) -> Vec<String> {
    text.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Ranges of years, both ends included, either open.
type AgeRanges = Vec<(Option<i64>, Option<i64>)>;

/// `0-17,18-39,65-`: ranges of years, either end open.
fn ages(text: &str) -> Result<AgeRanges, &'static str> {
    let end = |t: &str| -> Result<Option<i64>, &'static str> {
        match t.trim() {
            "" => Ok(None),
            n => n
                .parse::<i64>()
                .map(Some)
                .map_err(|_| "age is ranges of years: 0-17,65-"),
        }
    };
    list(text)
        .iter()
        .map(|range| {
            let (from, to) = range
                .split_once('-')
                .ok_or("age is ranges of years: 0-17,65-")?;
            Ok((end(from)?, end(to)?))
        })
        .collect()
}

fn date(text: Option<String>) -> Result<Option<String>, &'static str> {
    match text.filter(|d| !d.is_empty()) {
        Some(d) if d.len() == 8 && d.bytes().all(|b| b.is_ascii_digit()) => Ok(Some(d)),
        Some(_) => Err("Dates are YYYYMMDD"),
        None => Ok(None),
    }
}

/// The index's query from the URL's, or why it can't be one.
fn query(p: Params) -> Result<(WorklistQuery, bool), &'static str> {
    let sort = match p.sort.as_deref().unwrap_or("date") {
        "patient" => WorklistSort::Patient,
        "description" => WorklistSort::Description,
        "modality" => WorklistSort::Modality,
        "date" => WorklistSort::Date,
        "series" => WorklistSort::Series,
        "images" => WorklistSort::Instances,
        "received" => WorklistSort::Received,
        _ => {
            return Err("sort is patient, description, modality, date, series, images or received");
        }
    };
    let descending = match p.order.as_deref().unwrap_or("desc") {
        "desc" => true,
        "asc" => false,
        _ => return Err("order is asc or desc"),
    };
    let limit = p.limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) || p.offset.is_some_and(|o| o < 0) {
        return Err("limit is 1 to 1000, offset 0 or more");
    }
    Ok((
        WorklistQuery {
            words: p.q.split_whitespace().map(str::to_owned).collect(),
            from: date(p.from)?,
            to: date(p.to)?,
            modalities: list(&p.modality),
            sexes: list(&p.sex),
            ages: ages(&p.age)?,
            labels: list(&p.label),
            patient: p.patient.filter(|s| !s.is_empty()),
            sort,
            descending,
            offset: p.offset.unwrap_or(0),
            limit,
        },
        p.summary,
    ))
}

fn study(s: WorklistStudy) -> Value {
    json!({
        "ID": s.public_id,
        "ParentPatient": s.patient_public_id,
        "MainDicomTags": s.main_tags,
        "PatientMainDicomTags": s.patient_main_tags,
        "Modalities": s.modalities,
        "Series": s.series,
        "Instances": s.instances,
        "LastReceived": s.last_ms,
        "Labels": s.labels,
    })
}

fn counts(list: Vec<(String, i64)>) -> Value {
    Value::Object(
        list.into_iter()
            .map(|(k, n)| (k, json!(n)))
            .collect::<Map<_, _>>(),
    )
}

fn failed(what: &str, e: pacs_index::Error) -> Response {
    tracing::error!("the study list: {what}: {e}");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "The study list could not be read",
    )
}

async fn studies(Seen(index): Seen, Query(params): Query<Params>) -> Response {
    let (q, with_summary) = match query(params) {
        Ok(q) => q,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let (page, total) = match index.worklist(&q).await {
        Ok(found) => found,
        Err(e) => return failed("a page", e),
    };
    let mut body =
        json!({ "Total": total, "Studies": page.into_iter().map(study).collect::<Vec<_>>() });
    if with_summary {
        let summary = match index.worklist_summary(&q).await {
            Ok(s) => s,
            Err(e) => return failed("its summary", e),
        };
        let recent = WorklistQuery {
            sort: WorklistSort::Received,
            descending: true,
            offset: 0,
            limit: 5,
            ..q
        };
        let recent = match index.worklist(&recent).await {
            Ok((r, _)) => r,
            Err(e) => return failed("its latest studies", e),
        };
        body["Summary"] = json!({
            "Patients": summary.patients,
            "Studies": summary.studies,
            "Series": summary.series,
            "Instances": summary.instances,
            "Modalities": summary.by_modality.into_iter().map(|(m, n)| json!([m, n])).collect::<Vec<_>>(),
            "Recent": recent.into_iter().map(study).collect::<Vec<_>>(),
        });
    }
    ([(header::CACHE_CONTROL, "no-store")], axum::Json(body)).into_response()
}

async fn facets(Seen(index): Seen, Query(params): Query<Params>) -> Response {
    let (q, _) = match query(params) {
        Ok(q) => q,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    match index.worklist_facets(&q).await {
        Ok(f) => choices(f),
        Err(e) => failed("its filters", e),
    }
}

fn choices(f: WorklistFacets) -> Response {
    (
        [(header::CACHE_CONTROL, "no-store")],
        axum::Json(json!({
            "Modalities": counts(f.modalities),
            "Sexes": counts(f.sexes),
            "Dates": counts(f.dates),
            "Ages": counts(f.ages),
            "Labels": counts(f.labels),
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
struct Known {
    uid: String,
}

async fn known(Seen(index): Seen, Query(params): Query<Known>) -> Response {
    let uids = list(&params.uid);
    if uids.len() > MAX_UIDS {
        return error(
            StatusCode::BAD_REQUEST,
            "At most 100 studies are asked for at once",
        );
    }
    match index.known_studies(&uids).await {
        Ok(here) => ([(header::CACHE_CONTROL, "no-store")], axum::Json(here)).into_response(),
        Err(e) => failed("which studies are here", e),
    }
}

async fn statistics(Seen(index): Seen, Query(params): Query<Params>) -> Response {
    let (q, _) = match query(params) {
        Ok(q) => q,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    match index.worklist_statistics(&q).await {
        Ok(s) => (
            [(header::CACHE_CONTROL, "no-store")],
            axum::Json(json!({
                "Patients": s.patients,
                "Studies": s.studies,
                "Series": s.series,
                "Instances": s.instances,
                "Bytes": s.bytes,
                "Sexes": s.sexes,
                "Ages": s.ages,
                "Years": s.years,
                "Manufacturers": s.manufacturers,
                "Modalities": s.modalities.iter().map(|m| json!({
                    "Modality": m.modality,
                    "Studies": m.studies,
                    "Instances": m.instances,
                    "Bytes": m.bytes,
                })).collect::<Vec<_>>(),
                "Received": s.received.iter().map(|(month, n, bytes)| json!({
                    "Month": month,
                    "Instances": n,
                    "Bytes": bytes,
                })).collect::<Vec<_>>(),
            })),
        )
            .into_response(),
        Err(e) => failed("its statistics", e),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct PatientParams {
    q: String,
    from: Option<String>,
    to: Option<String>,
    modality: String,
    sex: String,
    age: String,
    label: String,
    sort: Option<String>,
    order: Option<String>,
    offset: Option<i64>,
    limit: Option<i64>,
}

fn patient_query(p: PatientParams) -> Result<PatientQuery, &'static str> {
    let sort = match p.sort.as_deref().unwrap_or("last") {
        "name" => PatientSort::Name,
        "last" => PatientSort::LastStudy,
        "studies" => PatientSort::Studies,
        _ => return Err("sort is name, last or studies"),
    };
    let descending = match p.order.as_deref().unwrap_or("desc") {
        "desc" => true,
        "asc" => false,
        _ => return Err("order is asc or desc"),
    };
    let limit = p.limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) || p.offset.is_some_and(|o| o < 0) {
        return Err("limit is 1 to 1000, offset 0 or more");
    }
    Ok(PatientQuery {
        words: p.q.split_whitespace().map(str::to_owned).collect(),
        from: date(p.from)?,
        to: date(p.to)?,
        modalities: list(&p.modality),
        labels: list(&p.label),
        sexes: list(&p.sex),
        ages: ages(&p.age)?,
        today: pacs_core::document::utc(SystemTime::now()).0,
        sort,
        descending,
        offset: p.offset.unwrap_or(0),
        limit,
    })
}

async fn patients(Seen(index): Seen, Query(params): Query<PatientParams>) -> Response {
    let q = match patient_query(params) {
        Ok(q) => q,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    match index.worklist_patients(&q).await {
        Ok((list, total)) => {
            let list: Vec<Value> = list
                .into_iter()
                .map(|p| {
                    json!({
                        "ID": p.public_id,
                        "MainDicomTags": p.main_tags,
                        "Studies": p.studies,
                        "Instances": p.instances,
                        "Modalities": p.modalities,
                        "FirstStudy": p.first_study,
                        "LastStudy": p.last_study,
                    })
                })
                .collect();
            (
                [(header::CACHE_CONTROL, "no-store")],
                axum::Json(json!({ "Total": total, "Patients": list })),
            )
                .into_response()
        }
        Err(e) => failed("the patients", e),
    }
}

async fn patient_facets(Seen(index): Seen, Query(params): Query<PatientParams>) -> Response {
    let q = match patient_query(params) {
        Ok(q) => q,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    match index.patient_facets(&q).await {
        Ok(f) => choices(f),
        Err(e) => failed("the patients' filters", e),
    }
}

pub fn router(index: Index) -> Router {
    Router::new()
        .route("/ui/api/patients", get(patients))
        .route("/ui/api/patients/facets", get(patient_facets))
        .route("/ui/api/studies", get(studies))
        .route("/ui/api/studies/facets", get(facets))
        .route("/ui/api/studies/known", get(known))
        .route("/ui/api/statistics", get(statistics))
        .with_state(crate::scope::Whole::new(index))
}
