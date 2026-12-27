//! `/ui/api/window-presets`: the viewer's window presets, kept in the index. `GET` gives the
//! server's defaults and the caller's own, `{"defaults": [...], "mine": [...]}`, each preset
//! `{"id", "label", "modality", "width", "center"}`, `modality` the one it is for (`CT`) or null
//! for every one. Under `/defaults` and `/mine`: `POST` adds one
//! (`{"label", "width", "center"}` and a `modality`, every one when left out, at the end), `PUT /{id}` changes one, `DELETE /{id}` removes
//! one, and `PUT /order` (`{"ids": [...]}`) puts the list in order. Part of the web interface:
//! off with it (`PACS_UI=false`).
//!
//! Behind the login when there is one: anyone signed in keeps their own, and the defaults are
//! changed by who manages users. Without one there is nobody to own a preset: the defaults are
//! the only list, and anyone may change them.

use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Extension, Json, Router};
use pacs_index::{Error, Index, StoredWindowPreset};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::SignedIn;

/// Presets a list may hold: a menu, not a store.
pub const MAX_PER_LIST: usize = 50;
const MAX_LABEL: usize = 64;
/// Wide enough for any image's values (a CT's are -1024 to about 3071 HU), and no wider.
const MAX_WIDTH: f64 = 1_000_000.0;
const MAX_CENTER: f64 = 1_000_000.0;

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "Message": message }))).into_response()
}

/// A request refused before the index is reached, answered as [`error`].
struct Refused(StatusCode, String);

impl IntoResponse for Refused {
    fn into_response(self) -> Response {
        error(self.0, &self.1)
    }
}

fn refused(status: StatusCode, message: &str) -> Refused {
    Refused(status, message.to_owned())
}

/// The index's message as a sentence: its first letter capitalised.
fn sentence(message: &str) -> String {
    let mut chars = message.chars();
    chars
        .next()
        .map(|c| c.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

fn failed(what: &str, e: Error) -> Response {
    match e {
        Error::Conflict(message) => error(StatusCode::CONFLICT, &sentence(&message)),
        e => {
            tracing::error!("{what}: {e}");
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("Could not {what}"),
            )
        }
    }
}

fn shown(p: &StoredWindowPreset) -> Value {
    json!({ "id": p.id, "label": p.label, "modality": p.modality, "width": p.width, "center": p.center })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Written {
    label: String,
    #[serde(default)]
    modality: Option<String>,
    width: f64,
    center: f64,
}

impl Written {
    /// The name trimmed, the values in range; or why not.
    fn checked(self) -> Result<Self, &'static str> {
        let label = self.label.trim().to_owned();
        if label.is_empty() {
            return Err("A preset needs a name");
        }
        if label.chars().count() > MAX_LABEL {
            return Err("A preset's name is at most 64 characters");
        }
        if !(self.width.is_finite() && (1.0..=MAX_WIDTH).contains(&self.width)) {
            return Err("A preset's width is 1 to 1000000");
        }
        if !(self.center.is_finite() && self.center.abs() <= MAX_CENTER) {
            return Err("A preset's level is -1000000 to 1000000");
        }
        // a code of Modality (0008,0060): a Code String (PS3.5 6.2), of the characters the
        // defined terms use
        let modality = self.modality.map(|m| m.trim().to_owned());
        if modality.as_deref().is_some_and(|m| {
            m.is_empty()
                || m.len() > 16
                || !m
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        }) {
            return Err("A preset's modality is a code such as CT, or null for every one");
        }
        Ok(Self {
            label,
            modality,
            ..self
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Order {
    ids: Vec<String>,
}

/// The list `scope` names for this caller: the defaults (`None`) or their own; or why not.
fn owner(scope: &str, user: Option<&SignedIn>) -> Result<Option<String>, Refused> {
    match (scope, user) {
        ("defaults", _) => Ok(None),
        ("mine", Some(user)) => Ok(Some(user.id.clone())),
        ("mine", None) => Err(refused(
            StatusCode::BAD_REQUEST,
            "Without a login there are only the server's presets",
        )),
        _ => Err(refused(StatusCode::NOT_FOUND, "No such list of presets")),
    }
}

async fn list(State(index): State<Index>, user: Option<Extension<SignedIn>>) -> Response {
    let defaults = match index.window_presets(None).await {
        Ok(list) => list,
        Err(e) => return failed("read the presets", e),
    };
    let mine = match &user {
        Some(Extension(user)) => match index.window_presets(Some(&user.id)).await {
            Ok(list) => list,
            Err(e) => return failed("read the presets", e),
        },
        None => Vec::new(),
    };
    Json(json!({
        "defaults": defaults.iter().map(shown).collect::<Vec<_>>(),
        "mine": mine.iter().map(shown).collect::<Vec<_>>(),
    }))
    .into_response()
}

fn new_id() -> Result<String, Refused> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| {
        tracing::error!("no random bytes: {e}");
        refused(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not save the preset",
        )
    })?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The body as a preset, or the refusal: JSON that is not one, or values out of range.
fn written(
    body: Result<Json<Written>, axum::extract::rejection::JsonRejection>,
) -> Result<Written, Refused> {
    let Json(body) = body.map_err(|e| {
        refused(
            StatusCode::BAD_REQUEST,
            &format!("A preset is {{\"label\", \"modality\", \"width\", \"center\"}}: {e}"),
        )
    })?;
    body.checked()
        .map_err(|m| refused(StatusCode::BAD_REQUEST, m))
}

async fn add(
    State(index): State<Index>,
    Path(scope): Path<String>,
    user: Option<Extension<SignedIn>>,
    body: Result<Json<Written>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let owner = match owner(&scope, user.as_ref().map(|u| &u.0)) {
        Ok(owner) => owner,
        Err(no) => return no.into_response(),
    };
    let body = match written(body) {
        Ok(body) => body,
        Err(no) => return no.into_response(),
    };
    let id = match new_id() {
        Ok(id) => id,
        Err(no) => return no.into_response(),
    };
    let preset = StoredWindowPreset {
        id,
        owner,
        label: body.label,
        modality: body.modality,
        width: body.width,
        center: body.center,
    };
    match index.add_window_preset(&preset, MAX_PER_LIST).await {
        Ok(()) => (StatusCode::CREATED, Json(shown(&preset))).into_response(),
        Err(e) => failed("save the preset", e),
    }
}

async fn change(
    State(index): State<Index>,
    Path((scope, id)): Path<(String, String)>,
    user: Option<Extension<SignedIn>>,
    body: Result<Json<Written>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let owner = match owner(&scope, user.as_ref().map(|u| &u.0)) {
        Ok(owner) => owner,
        Err(no) => return no.into_response(),
    };
    let body = match written(body) {
        Ok(body) => body,
        Err(no) => return no.into_response(),
    };
    let preset = StoredWindowPreset {
        id,
        owner,
        label: body.label,
        modality: body.modality,
        width: body.width,
        center: body.center,
    };
    match index.change_window_preset(&preset).await {
        Ok(true) => Json(shown(&preset)).into_response(),
        Ok(false) => error(StatusCode::NOT_FOUND, "No such preset"),
        Err(e) => failed("save the preset", e),
    }
}

async fn remove(
    State(index): State<Index>,
    Path((scope, id)): Path<(String, String)>,
    user: Option<Extension<SignedIn>>,
) -> Response {
    let owner = match owner(&scope, user.as_ref().map(|u| &u.0)) {
        Ok(owner) => owner,
        Err(no) => return no.into_response(),
    };
    match index.delete_window_preset(owner.as_deref(), &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => error(StatusCode::NOT_FOUND, "No such preset"),
        Err(e) => failed("remove the preset", e),
    }
}

async fn order(
    State(index): State<Index>,
    Path(scope): Path<String>,
    user: Option<Extension<SignedIn>>,
    body: Result<Json<Order>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let owner = match owner(&scope, user.as_ref().map(|u| &u.0)) {
        Ok(owner) => owner,
        Err(no) => return no.into_response(),
    };
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "An order is {\"ids\": [...]}");
    };
    match index
        .order_window_presets(owner.as_deref(), &body.ids)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(Error::Conflict(message)) => error(StatusCode::BAD_REQUEST, &sentence(&message)),
        Err(e) => failed("put the presets in order", e),
    }
}

pub fn router(index: Index) -> Router {
    Router::new()
        .route("/ui/api/window-presets", get(list))
        .route("/ui/api/window-presets/{scope}", post(add))
        // a static segment wins over `{id}`, and no id is "order"
        .route("/ui/api/window-presets/{scope}/order", put(order))
        .route(
            "/ui/api/window-presets/{scope}/{id}",
            put(change).delete(remove),
        )
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(index)
}
