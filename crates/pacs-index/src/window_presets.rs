//! The viewer's window presets: a name, a width and a level, for the
//! images of one modality or of every one. A preset with no owner is one of
//! the server's defaults; one with an owner is that user's own. Each list (the defaults, or one
//! user's) is kept in its order, and holds a name once for each modality, whatever its case. Who may change which
//! list is the server's business.

use sqlx::Row;
use sqlx::any::AnyRow;

use crate::{Error, Index, now_ms};

/// One stored preset.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredWindowPreset {
    pub id: String,
    /// The user it belongs to; `None` for a default.
    pub owner: Option<String>,
    pub label: String,
    /// The modality it is for (`CT`); `None` for every one.
    pub modality: Option<String>,
    pub width: f64,
    pub center: f64,
}

fn preset(row: &AnyRow) -> Result<StoredWindowPreset, Error> {
    Ok(StoredWindowPreset {
        id: row.try_get("id")?,
        owner: row.try_get("owner_id")?,
        label: row.try_get("label")?,
        modality: Some(row.try_get::<String, _>("modality")?).filter(|m| !m.is_empty()),
        width: row.try_get("window_width")?,
        center: row.try_get("window_center")?,
    })
}

const COLUMNS: &str = "id, owner_id, label, modality, window_width, window_center";

/// `owner` as the lists are matched on: a user's id, or the empty string for the defaults
/// (no user has an empty id).
fn key(owner: Option<&str>) -> &str {
    owner.unwrap_or("")
}

/// The condition that picks one list, with `$1` its [`key`].
const IN_LIST: &str = "COALESCE(owner_id, '') = $1";

impl Index {
    /// The presets of one list, in their order: the defaults (`None`), or a user's.
    pub async fn window_presets(
        &self,
        owner: Option<&str>,
    ) -> Result<Vec<StoredWindowPreset>, Error> {
        let sql = format!(
            "SELECT {COLUMNS} FROM ui_window_presets WHERE {IN_LIST} ORDER BY position, id"
        );
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(key(owner))
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(preset)
            .collect()
    }

    /// Whether `label` is taken in `owner`'s list, for `modality`, by another preset than
    /// `except`.
    async fn window_label_taken(
        tx: &mut sqlx::Transaction<'_, sqlx::Any>,
        owner: Option<&str>,
        label: &str,
        modality: Option<&str>,
        except: &str,
    ) -> Result<bool, Error> {
        let sql = format!(
            "SELECT id FROM ui_window_presets WHERE {IN_LIST} AND lower(label) = lower($2) AND id <> $3
               AND modality = $4"
        );
        let taken: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .bind(key(owner))
            .bind(label)
            .bind(except)
            .bind(modality.unwrap_or(""))
            .fetch_optional(&mut **tx)
            .await?;
        Ok(taken.is_some())
    }

    /// Adds `preset` at the end of its list, unless the list already holds `limit` presets
    /// or one of its name for its modality ([`Error::Conflict`] either way).
    pub async fn add_window_preset(
        &self,
        preset: &StoredWindowPreset,
        limit: usize,
    ) -> Result<(), Error> {
        let owner = preset.owner.as_deref();
        let modality = preset.modality.as_deref();
        let mut tx = self.begin_write().await?;
        let sql = format!("SELECT COUNT(*), MAX(position) FROM ui_window_presets WHERE {IN_LIST}");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(key(owner))
            .fetch_one(&mut *tx)
            .await?;
        let count: i64 = row.try_get(0)?;
        let last: Option<i64> = row.try_get(1)?;
        if usize::try_from(count).unwrap_or(usize::MAX) >= limit {
            return Err(Error::Conflict(format!(
                "a list keeps at most {limit} presets"
            )));
        }
        if Self::window_label_taken(&mut tx, owner, &preset.label, modality, &preset.id).await? {
            return Err(Error::Conflict(format!(
                "the list already has a preset named {}",
                preset.label
            )));
        }
        sqlx::query(
            "INSERT INTO ui_window_presets
               (id, owner_id, label, window_width, window_center, position, updated_ms, modality)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(&preset.id)
        .bind(owner)
        .bind(&preset.label)
        .bind(preset.width)
        .bind(preset.center)
        .bind(last.map_or(0, |p| p + 1))
        .bind(now_ms())
        .bind(modality.unwrap_or(""))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Changes the name, modality and values of preset `preset.id` in `preset.owner`'s list; whether it
    /// was there. A name another preset of the list has is an [`Error::Conflict`].
    pub async fn change_window_preset(&self, preset: &StoredWindowPreset) -> Result<bool, Error> {
        let owner = preset.owner.as_deref();
        let modality = preset.modality.as_deref();
        let mut tx = self.begin_write().await?;
        if Self::window_label_taken(&mut tx, owner, &preset.label, modality, &preset.id).await? {
            return Err(Error::Conflict(format!(
                "the list already has a preset named {}",
                preset.label
            )));
        }
        let sql = format!(
            "UPDATE ui_window_presets SET label = $2, window_width = $3, window_center = $4,
               updated_ms = $5, modality = $7 WHERE id = $6 AND {IN_LIST}"
        );
        let done = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(key(owner))
            .bind(&preset.label)
            .bind(preset.width)
            .bind(preset.center)
            .bind(now_ms())
            .bind(&preset.id)
            .bind(modality.unwrap_or(""))
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(done.rows_affected() > 0)
    }

    /// Removes preset `id` from `owner`'s list; whether it was there.
    pub async fn delete_window_preset(&self, owner: Option<&str>, id: &str) -> Result<bool, Error> {
        let sql = format!("DELETE FROM ui_window_presets WHERE id = $2 AND {IN_LIST}");
        let done = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(key(owner))
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(done.rows_affected() > 0)
    }

    /// Puts `owner`'s list in the order of `ids`, which must name each of its presets once
    /// and no other ([`Error::Conflict`] if not).
    pub async fn order_window_presets(
        &self,
        owner: Option<&str>,
        ids: &[String],
    ) -> Result<(), Error> {
        let mut tx = self.begin_write().await?;
        let sql = format!("SELECT id FROM ui_window_presets WHERE {IN_LIST}");
        let mut held: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .bind(key(owner))
            .fetch_all(&mut *tx)
            .await?;
        held.sort();
        let mut asked = ids.to_vec();
        asked.sort();
        if held != asked {
            return Err(Error::Conflict(
                "the order names each preset of the list once, and no other".into(),
            ));
        }
        for (position, id) in ids.iter().enumerate() {
            sqlx::query("UPDATE ui_window_presets SET position = $1 WHERE id = $2")
                .bind(i64::try_from(position).unwrap_or(i64::MAX))
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
