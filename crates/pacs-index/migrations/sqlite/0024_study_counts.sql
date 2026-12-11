-- What a study holds, kept on its row as instances arrive and leave: the study list sorts
-- and pages on these with an index instead of counting every study's instances first.
-- Modalities are the distinct ones of its series, sorted, separated by a backslash.

ALTER TABLE studies ADD COLUMN series_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE studies ADD COLUMN instance_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE studies ADD COLUMN last_ms INTEGER;
ALTER TABLE studies ADD COLUMN modalities TEXT;

UPDATE studies SET
    series_count = (SELECT count(*) FROM series se
                     WHERE se.study_instance_uid = studies.study_instance_uid),
    instance_count = (SELECT count(*) FROM instances i JOIN series se USING (series_instance_uid)
                       WHERE se.study_instance_uid = studies.study_instance_uid),
    last_ms = (SELECT max(i.received_ms) FROM instances i JOIN series se USING (series_instance_uid)
                WHERE se.study_instance_uid = studies.study_instance_uid),
    modalities = (SELECT group_concat(modality, char(92)) FROM
                   (SELECT DISTINCT modality FROM series se
                     WHERE se.study_instance_uid = studies.study_instance_uid
                       AND modality IS NOT NULL ORDER BY modality));

CREATE INDEX studies_by_series_count ON studies (series_count);
CREATE INDEX studies_by_instance_count ON studies (instance_count);
CREATE INDEX studies_by_last_ms ON studies (last_ms);
CREATE INDEX studies_by_modalities ON studies (modalities);
