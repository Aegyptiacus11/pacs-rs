-- The modality a window preset is for, a code of Modality (0008,0060) such as CT; empty for
-- every modality. The five defaults this server started with are Hounsfield units: a CT's. The
-- others say nothing of what they were made on, and stay offered everywhere.

ALTER TABLE ui_window_presets ADD COLUMN modality TEXT NOT NULL DEFAULT '';

UPDATE ui_window_presets SET modality = 'CT'
 WHERE owner_id IS NULL
   AND id IN ('default-soft-tissue', 'default-liver', 'default-lung', 'default-bone', 'default-brain');

-- a name once in a list for each modality: a CT's "Brain" is not an MR's
DROP INDEX ui_window_presets_by_label;
CREATE UNIQUE INDEX ui_window_presets_by_label
    ON ui_window_presets (COALESCE(owner_id, ''), modality, lower(label));
