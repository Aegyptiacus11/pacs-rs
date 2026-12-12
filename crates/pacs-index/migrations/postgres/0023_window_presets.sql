-- The viewer's window presets (a width and a level, in the image's values: Hounsfield units
-- for a CT). A preset with no owner is one of the server's defaults, which an administrator
-- keeps and everyone sees; one with an owner is that user's own. The defaults start as the
-- five the viewer had in its code.

CREATE TABLE ui_window_presets (
    id            TEXT PRIMARY KEY,
    owner_id      TEXT,
    label         TEXT NOT NULL,
    window_width  DOUBLE PRECISION NOT NULL CHECK (window_width >= 1),
    window_center DOUBLE PRECISION NOT NULL,
    position      BIGINT NOT NULL,
    updated_ms    BIGINT NOT NULL
);

-- a name once in a list: the defaults' (no owner), or one user's
CREATE UNIQUE INDEX ui_window_presets_by_label ON ui_window_presets (COALESCE(owner_id, ''), lower(label));

INSERT INTO ui_window_presets (id, owner_id, label, window_width, window_center, position, updated_ms) VALUES
    ('default-soft-tissue', NULL, 'Soft tissue', 400, 40, 0, 0),
    ('default-liver', NULL, 'Liver', 160, 60, 1, 0),
    ('default-lung', NULL, 'Lung', 1500, -600, 2, 0),
    ('default-bone', NULL, 'Bone', 1800, 400, 3, 0),
    ('default-brain', NULL, 'Brain', 80, 40, 4, 0);
