CREATE TABLE policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  likes INTEGER NOT NULL CHECK (likes BETWEEN 1 AND 1000000),
  percent INTEGER NOT NULL CHECK (percent BETWEEN 50 AND 100)
);
INSERT INTO policy VALUES (1, 20, 80);

CREATE TABLE feature (
  key TEXT PRIMARY KEY,
  likes INTEGER NOT NULL DEFAULT 0,
  dislikes INTEGER NOT NULL DEFAULT 0,
  improve INTEGER NOT NULL DEFAULT 0,
  optional INTEGER NOT NULL DEFAULT 0,
  remove INTEGER NOT NULL DEFAULT 0,
  promoted INTEGER NOT NULL DEFAULT 0,
  decision TEXT NOT NULL DEFAULT 'auto' CHECK (decision IN ('auto','default','improve','optional','remove'))
);

-- Only the digest scoped to this feature is stored. Replacing a response replaces its private note too.
CREATE TABLE ballot (
  feature TEXT NOT NULL REFERENCES feature(key),
  voter TEXT NOT NULL,
  choice TEXT NOT NULL CHECK (choice IN ('like','improve','optional','remove','other')),
  note TEXT NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY (feature, voter)
);
CREATE INDEX recent_responses ON ballot(feature, updated DESC) WHERE choice != 'like';

CREATE TRIGGER ballot_add AFTER INSERT ON ballot BEGIN
  UPDATE feature SET
    likes = likes + (NEW.choice = 'like'),
    dislikes = dislikes + (NEW.choice != 'like'),
    improve = improve + (NEW.choice = 'improve'),
    optional = optional + (NEW.choice = 'optional'),
    remove = remove + (NEW.choice = 'remove')
  WHERE key = NEW.feature;
END;
CREATE TRIGGER ballot_delete AFTER DELETE ON ballot BEGIN
  UPDATE feature SET
    likes = likes - (OLD.choice = 'like'),
    dislikes = dislikes - (OLD.choice != 'like'),
    improve = improve - (OLD.choice = 'improve'),
    optional = optional - (OLD.choice = 'optional'),
    remove = remove - (OLD.choice = 'remove')
  WHERE key = OLD.feature;
END;
