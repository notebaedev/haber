-- Tasks created through the admin interface keep their source text in R2.
-- source_key is NULL for tasks whose source is a file in the repo (tasks/*.json manifests).
ALTER TABLE task ADD COLUMN source_key TEXT;
