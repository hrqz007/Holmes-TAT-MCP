CREATE TABLE research_choices (
  scope TEXT PRIMARY KEY NOT NULL,
  batch TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('listing','waiting','reading')),
  expires INTEGER NOT NULL
);
