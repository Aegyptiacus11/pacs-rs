//! The remote AEs this server can call: `GET /modalities[?expand]`, a C-ECHO to test the link
//! to one (`POST /modalities/{id}/echo`), and the operations on its studies, one module
//! each: [`studies`] (C-FIND), [`retrieve`] (C-MOVE), with moves in the background as
//! [`jobs`]. The web interface has two of its own here: `GET /ui/api/jobs[?limit=&offset=]`, the
//! jobs a page at a time, newest first (`{"Total", "Running", "Jobs"}`), and
//! `GET /ui/api/connection`, this server's AE title and port for the other side to register.

pub(crate) mod jobs;
pub(crate) mod manage;
mod retrieve;
pub(crate) mod retriever;
pub mod schema;
mod send;
mod studies;

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use pacs_dimse::{AeTitle, Config, RemoteAe};
use pacs_rest::RestError;
use serde_json::{Value, json};
use utoipa::openapi::OpenApi;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use schema::{Echo, Error, RemoteAes};

/// What the routes share: the DIMSE configuration, what retrievals go through, and the
/// jobs running in the background.
pub(crate) struct Remotes {
    pub config: Config,
    /// What a move or a get from a remote AE goes through.
    pub retriever: Arc<retriever::Retriever>,
    /// Project names and their AE titles, the destinations a move may name.
    pub projects: Vec<(String, AeTitle)>,
    /// Where the jobs, and the remote AEs added through the API, are kept.
    index: pacs_index::Index,
    /// The remote AEs the settings send to on their own (forwarding, projects' write-back),
    /// each with why: not removed while they do.
    in_use: Vec<(String, String)>,
    /// Held by each change of the remote AEs, from its checks to the index and the
    /// directory: two at once could pass the same check, or leave the index and the directory
    /// apart.
    changes: tokio::sync::Mutex<()>,
}

/// The routes, each one by its `#[utoipa::path]`, so that none is served that the API's
/// description does not have.
fn described() -> OpenApiRouter<Arc<Remotes>> {
    OpenApiRouter::new()
        .routes(routes!(list))
        .routes(routes!(echo))
        .routes(routes!(manage::put, manage::delete))
        .routes(routes!(studies::studies))
        .routes(routes!(retrieve::move_studies))
        .routes(routes!(send::send))
        .routes(routes!(jobs::list))
        .routes(routes!(jobs::get))
        .routes(routes!(jobs::cancel))
}

/// The description alone, for writing the reference.
pub(crate) fn api() -> OpenApi {
    described().into_openapi()
}

pub(crate) fn router(
    retriever: Arc<retriever::Retriever>,
    projects: Vec<(String, AeTitle)>,
    index: pacs_index::Index,
    in_use: Vec<(String, String)>,
    web: Option<OwnAddress>,
) -> Router {
    let remotes = Arc::new(Remotes {
        config: retriever.config.clone(),
        retriever,
        projects,
        index,
        in_use,
        changes: tokio::sync::Mutex::new(()),
    });
    let rest = described().with_state(remotes.clone()).split_for_parts().0;
    let Some(address) = web else { return rest };
    let own = Json(json!({
        "AETitle": remotes.config.ae_title.as_str(),
        "Port": address.port,
        "TLS": address.tls,
    }));
    rest.merge(
        Router::new()
            .route("/ui/api/jobs", get(jobs::page))
            .route("/ui/api/connection", get(move || async move { own }))
            .with_state(remotes),
    )
}

/// How other systems reach this server over DICOM, for the web interface to say: the other
/// side registers it. No port when it does not listen.
#[derive(Debug, Clone, Copy)]
pub(crate) struct OwnAddress {
    pub port: Option<u16>,
    pub tls: bool,
}

fn describe(remote: &RemoteAe, directory: &pacs_dimse::Directory) -> Value {
    json!({
        "AET": remote.ae_title.as_str(),
        "Host": remote.host,
        "Port": remote.port,
        "TLS": remote.secure,
        "MayReceive": directory.may_receive(&remote.id),
        "Fixed": directory.is_fixed(&remote.id),
    })
}

/// Lists the remote AEs.
///
/// Those of `PACS_DIMSE_REMOTES`, then those added with `PUT /modalities/{id}`: the AEs this server
/// can test, search and pull studies from, and send studies to when they may receive them.
#[utoipa::path(
    get,
    path = "/modalities",
    tag = "Remote archives",
    params(("expand" = Option<bool>, Query, description = "Answer with each AE's title, host and port, by id, instead of the ids.")),
    responses((status = 200, description = "The ids, or the AEs by id.", body = RemoteAes))
)]
async fn list(
    State(remotes): State<Arc<Remotes>>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    if query.contains_key("expand") {
        let all: serde_json::Map<String, Value> = remotes
            .config
            .directory
            .remotes()
            .iter()
            .map(|r| (r.id.clone(), describe(r, &remotes.config.directory)))
            .collect();
        Json(Value::Object(all))
    } else {
        Json(json!(
            remotes
                .config
                .directory
                .remotes()
                .into_iter()
                .map(|r| r.id)
                .collect::<Vec<_>>()
        ))
    }
}

/// Tests the link to a remote AE.
///
/// One C-ECHO from this server's AE title.
#[utoipa::path(
    post,
    path = "/modalities/{id}/echo",
    tag = "Remote archives",
    params(("id" = String, Path, description = "The remote AE's id, as `PACS_DIMSE_REMOTES` names it.")),
    responses(
        (status = 200, description = "The remote AE answered Success.", body = Echo),
        (status = 404, description = "No remote AE has this id; the body is empty."),
        (status = 502, description = "It could not be reached, refused the association, or answered otherwise; `Details` says which.", body = Error)
    )
)]
async fn echo(State(remotes): State<Arc<Remotes>>, Path(id): Path<String>) -> Response {
    let Some(remote) = remotes.config.remote(&id) else {
        return RestError::NotFound.into_response();
    };
    match pacs_dimse::echo(&remote, &remotes.config.ae_title, remotes.config.timeout).await {
        Ok(echo) => Json(json!({
            "Status": "Success",
            "AET": remote.ae_title.as_str(),
            "ElapsedMs": echo.elapsed.as_millis() as u64,
        }))
        .into_response(),
        Err(e) => {
            tracing::info!(remote = %id, error = %e, "C-ECHO failed");
            RestError::Status {
                status: StatusCode::BAD_GATEWAY,
                message: format!("C-ECHO to {id} failed"),
                details: Some(e.to_string()),
            }
            .into_response()
        }
    }
}
