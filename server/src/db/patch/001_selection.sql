-- Patch Management 1.25.0: which of the pending updates were approved, and which packages apt keeps back.
ALTER TABLE patch_runs ADD COLUMN selected_packages TEXT;  -- JSON array of the ids approved; NULL = everything that was pending
ALTER TABLE patch_runs ADD COLUMN held_back TEXT;          -- JSON array of package names apt reported as "kept back" at check time
