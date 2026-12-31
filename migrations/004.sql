-- A direct payment can remain pending for minutes. Persist its polling deadline
-- across restarts and worker replicas. Existing attempts retain their prior schedule.
ALTER TABLE attempts ADD COLUMN next_check_at timestamptz, ADD COLUMN next_action text;
