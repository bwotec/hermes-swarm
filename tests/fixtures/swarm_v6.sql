-- A schema 6 store as the last schema 6 build wrote it (SQL dump).
PRAGMA user_version = 6;
BEGIN TRANSACTION;
CREATE TABLE audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      swarm_id TEXT REFERENCES swarms(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      detail_redacted_json TEXT NOT NULL DEFAULT '{}'
    );
INSERT INTO "audit_events" VALUES(1,'sw_000000000001',1700000000,'coordinator','swarm_start','{"byte_size":118,"key_count":2,"member_count":2,"plan_sha256":"aafc7cda96ef52237241fb570f119c2f38364f52790fe07690dc4391bd85cfaa","surface":null,"task_count":1,"thread_count":1}');
INSERT INTO "audit_events" VALUES(2,'sw_000000000001',1700000007,'coordinator','member_dispatch','{"delegation_id":null,"member":"impl-1","subagent_id":"sa-1"}');
INSERT INTO "audit_events" VALUES(3,'sw_000000000001',1700000014,'impl-1','run_start','{"child_session_id":"cs-1","delegation_id":"del-1","run_id":1,"subagent_id":"sa-1"}');
INSERT INTO "audit_events" VALUES(4,'sw_000000000001',1700000028,'impl-1','run_stop','{"end_status":"completed","ended_with_unread":false,"run_id":1}');
INSERT INTO "audit_events" VALUES(5,'sw_000000000002',1700000042,'coordinator','swarm_start','{"byte_size":118,"key_count":2,"member_count":2,"plan_sha256":"aafc7cda96ef52237241fb570f119c2f38364f52790fe07690dc4391bd85cfaa","surface":null,"task_count":1,"thread_count":1}');
INSERT INTO "audit_events" VALUES(6,'sw_000000000002',1700000049,'coordinator','member_dispatch','{"delegation_id":null,"member":"impl-1","subagent_id":"sa-2"}');
INSERT INTO "audit_events" VALUES(7,'sw_000000000002',1700000056,'impl-1','run_start','{"child_session_id":"cs-2","delegation_id":"del-2","run_id":2,"subagent_id":"sa-2"}');
INSERT INTO "audit_events" VALUES(8,'sw_000000000002',1700000070,'impl-1','run_stop','{"end_status":"completed","ended_with_unread":false,"run_id":2}');
INSERT INTO "audit_events" VALUES(9,'sw_000000000002',1700000084,'coordinator','close','{"has_summary":true,"head_seq":3}');
INSERT INTO "audit_events" VALUES(10,'sw_000000000001',1700000121,'coordinator','decision_ask','{"decision":1,"rev":1,"seq":5}');
INSERT INTO "audit_events" VALUES(11,'sw_000000000001',1700000128,'coordinator','decision_ask','{"decision":2,"rev":1,"seq":6}');
INSERT INTO "audit_events" VALUES(12,'sw_000000000001',1700000135,'system','decision_answer','{"decisions":[1],"seq":7,"skipped":0}');
CREATE TABLE cursors (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      member TEXT NOT NULL,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (swarm_id, member),
      FOREIGN KEY (swarm_id, member) REFERENCES members(swarm_id, name) ON DELETE CASCADE
    );
INSERT INTO "cursors" VALUES('sw_000000000001','coordinator',2,1700000035);
INSERT INTO "cursors" VALUES('sw_000000000001','impl-1',2,1700000142);
INSERT INTO "cursors" VALUES('sw_000000000001','rev-1',0,1700000000);
INSERT INTO "cursors" VALUES('sw_000000000002','coordinator',2,1700000077);
INSERT INTO "cursors" VALUES('sw_000000000002','impl-1',0,1700000042);
INSERT INTO "cursors" VALUES('sw_000000000002','rev-1',0,1700000042);
CREATE TABLE decision_images (
      swarm_id TEXT NOT NULL,
      n INTEGER NOT NULL,
      k INTEGER NOT NULL,
      mime TEXT NOT NULL,
      caption TEXT,
      bytes BLOB NOT NULL,
      PRIMARY KEY (swarm_id, n, k),
      FOREIGN KEY (swarm_id, n) REFERENCES decisions(swarm_id, n) ON DELETE CASCADE
    );
INSERT INTO "decision_images" VALUES('sw_000000000001',1,1,'image/png','Before',X'89504E470D0A1A0A0000000D494844520000000000000000000000000000000000');
CREATE TABLE decisions (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      n INTEGER NOT NULL,
      ask_seq INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'withdrawn')),
      rev INTEGER NOT NULL,
      body_json TEXT NOT NULL,
      details_md TEXT,
      answer_json TEXT,
      answer_seq INTEGER,
      batch_key TEXT,
      answered_at INTEGER,
      withdrawn_at INTEGER,
      withdraw_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (swarm_id, n)
    );
INSERT INTO "decisions" VALUES('sw_000000000001',1,5,'answered',1,'{"title":"Which store?","summary":"Pick where the records live.","recommendation":{"option":"B","why":"One query answers it."},"options":[{"key":"A","label":"Files","consequence":"No queries."},{"key":"B","label":"SQLite","consequence":"One more table."}],"evidence":[],"guard":null,"blocks":null}','# Longer text','{"choice":"B","followed_recommendation":true,"note":null}',7,'send-1',1700000135,NULL,NULL,1700000121,1700000135);
INSERT INTO "decisions" VALUES('sw_000000000001',2,6,'open',1,'{"title":"Which name?","summary":"Pick where the records live.","recommendation":{"option":"B","why":"One query answers it."},"options":[{"key":"A","label":"Files","consequence":"No queries."},{"key":"B","label":"SQLite","consequence":"One more table."}],"evidence":[],"guard":null,"blocks":null}',NULL,NULL,NULL,NULL,NULL,NULL,NULL,1700000128,1700000128);
CREATE TABLE member_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      member TEXT NOT NULL,
      subagent_id TEXT,
      child_session_id TEXT,
      delegation_id TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      end_status TEXT CHECK (end_status IS NULL OR end_status IN
        ('completed', 'failed', 'interrupted', 'stale', 'unknown')),
      ended_with_unread INTEGER NOT NULL DEFAULT 0,
      summary_redacted TEXT, requested_option TEXT, last_activity_at INTEGER,
      FOREIGN KEY (swarm_id, member) REFERENCES members(swarm_id, name) ON DELETE CASCADE
    );
INSERT INTO "member_runs" VALUES(1,'sw_000000000001','impl-1','sa-1','cs-1','del-1',1700000014,1700000028,'completed',0,NULL,NULL,NULL);
INSERT INTO "member_runs" VALUES(2,'sw_000000000002','impl-1','sa-2','cs-2','del-2',1700000056,1700000070,'completed',0,NULL,NULL,NULL);
CREATE TABLE members (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('coordinator', 'worker', 'verifier', 'scout')),
      option_hint TEXT,
      workspace_policy TEXT NOT NULL DEFAULT 'inherit'
        CHECK (workspace_policy IN ('inherit', 'paths', 'worktree')),
      owned_paths_json TEXT NOT NULL DEFAULT '[]',
      brief_seq INTEGER,
      run_state TEXT NOT NULL CHECK (run_state IN
        ('planned', 'starting', 'running', 'stopped', 'killed', 'unknown')),
      subagent_id TEXT,
      child_session_id TEXT,
      killed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (swarm_id, name)
    );
INSERT INTO "members" VALUES('sw_000000000001','coordinator','coordinator',NULL,'inherit','[]',NULL,'running',NULL,NULL,NULL,1700000000,1700000000);
INSERT INTO "members" VALUES('sw_000000000001','impl-1','worker',NULL,'inherit','[]',1,'stopped','sa-1','cs-1',NULL,1700000000,1700000028);
INSERT INTO "members" VALUES('sw_000000000001','rev-1','verifier',NULL,'inherit','[]',NULL,'planned',NULL,NULL,NULL,1700000000,1700000000);
INSERT INTO "members" VALUES('sw_000000000002','coordinator','coordinator',NULL,'inherit','[]',NULL,'running',NULL,NULL,NULL,1700000042,1700000042);
INSERT INTO "members" VALUES('sw_000000000002','impl-1','worker',NULL,'inherit','[]',1,'stopped','sa-2','cs-2',NULL,1700000042,1700000070);
INSERT INTO "members" VALUES('sw_000000000002','rev-1','verifier',NULL,'inherit','[]',NULL,'planned',NULL,NULL,NULL,1700000042,1700000042);
CREATE TABLE messages (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      author TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('post', 'brief', 'control', 'system')),
      text TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      mention_all INTEGER NOT NULL DEFAULT 0,
      refs_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (swarm_id, seq)
    );
INSERT INTO "messages" VALUES('sw_000000000001',1,'coordinator','brief','Build it','["impl-1"]',0,'[]',1700000000);
INSERT INTO "messages" VALUES('sw_000000000001',2,'impl-1','post','[done] feito, see #1 @rev-1','["rev-1"]',0,'[1]',1700000021);
INSERT INTO "messages" VALUES('sw_000000000002',1,'coordinator','brief','Build it','["impl-1"]',0,'[]',1700000042);
INSERT INTO "messages" VALUES('sw_000000000002',2,'impl-1','post','[done] feito, see #1 @rev-1','["rev-1"]',0,'[1]',1700000063);
INSERT INTO "messages" VALUES('sw_000000000002',3,'system','system','[done] Swarm closed: over','[]',0,'[]',1700000084);
INSERT INTO "messages" VALUES('sw_000000000001',3,'coordinator','post','@rev-1 review #2','["rev-1"]',0,'[2]',1700000107);
INSERT INTO "messages" VALUES('sw_000000000001',4,'coordinator','post','@all short break','[]',1,'[]',1700000114);
INSERT INTO "messages" VALUES('sw_000000000001',5,'coordinator','post','[decision] D1 · Which store? (recommended: B)','[]',0,'[]',1700000121);
INSERT INTO "messages" VALUES('sw_000000000001',6,'coordinator','post','[decision] D2 · Which name? (recommended: B)','[]',0,'[]',1700000128);
INSERT INTO "messages" VALUES('sw_000000000001',7,'system','system','[answer] D1 → B (recommended)','["coordinator"]',0,'[5]',1700000135);
CREATE TABLE plan_keys (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      thread_key TEXT NOT NULL,
      task_key TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL,
      thread_identity TEXT NOT NULL DEFAULT '',
      task_identity TEXT NOT NULL DEFAULT '',
      task_has_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (swarm_id, thread_key, task_key)
    );
INSERT INTO "plan_keys" VALUES('sw_000000000001','th_715e78ed988e3336','',0,'build','',0);
INSERT INTO "plan_keys" VALUES('sw_000000000001','th_715e78ed988e3336','tk_91884768ba6cd3b4',0,'build','t1',1);
INSERT INTO "plan_keys" VALUES('sw_000000000002','th_1d5767e07a973e8c','',0,'build','',0);
INSERT INTO "plan_keys" VALUES('sw_000000000002','th_1d5767e07a973e8c','tk_30dc5a16f454326c',0,'build','t1',1);
CREATE TABLE swarms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      goal TEXT,
      plan_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL CHECK (state IN ('active', 'closed', 'abandoned')),
      lead_session_id TEXT NOT NULL,
      lead_conversation_id TEXT NOT NULL,
      surface TEXT,
      profile TEXT NOT NULL,
      head_seq INTEGER NOT NULL DEFAULT 0,
      rev INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    , thread_times_enabled INTEGER NOT NULL DEFAULT 0);
INSERT INTO "swarms" VALUES('sw_000000000001','Release 1','Ship it','{"goal":"Ship it","threads":[{"id":"build","title":"Build","tasks":[{"id":"t1","title":"Código","owner":"impl-1"}]}]}','active','lead-1','conv-1',NULL,'default',7,12,1700000000,1700000142,NULL,1);
INSERT INTO "swarms" VALUES('sw_000000000002','Release 2','Ship it','{"goal":"Ship it","threads":[{"id":"build","title":"Build","tasks":[{"id":"t1","title":"Código","owner":"impl-1"}]}]}','closed','lead-2','conv-2',NULL,'default',3,7,1700000042,1700000084,1700000084,1);
CREATE TABLE thread_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      thread_key TEXT NOT NULL,
      task_key TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK (kind IN ('start', 'end', 'reopen')),
      at INTEGER NOT NULL
    );
INSERT INTO "thread_events" VALUES(1,'sw_000000000001','th_715e78ed988e3336','','start',1700000014);
INSERT INTO "thread_events" VALUES(2,'sw_000000000001','th_715e78ed988e3336','tk_91884768ba6cd3b4','start',1700000014);
INSERT INTO "thread_events" VALUES(3,'sw_000000000001','th_715e78ed988e3336','','end',1700000021);
INSERT INTO "thread_events" VALUES(4,'sw_000000000001','th_715e78ed988e3336','tk_91884768ba6cd3b4','end',1700000021);
INSERT INTO "thread_events" VALUES(5,'sw_000000000002','th_1d5767e07a973e8c','','start',1700000056);
INSERT INTO "thread_events" VALUES(6,'sw_000000000002','th_1d5767e07a973e8c','tk_30dc5a16f454326c','start',1700000056);
INSERT INTO "thread_events" VALUES(7,'sw_000000000002','th_1d5767e07a973e8c','','end',1700000063);
INSERT INTO "thread_events" VALUES(8,'sw_000000000002','th_1d5767e07a973e8c','tk_30dc5a16f454326c','end',1700000063);
CREATE UNIQUE INDEX idx_swarms_one_active_per_lead
      ON swarms(lead_session_id) WHERE state = 'active'
    ;
CREATE INDEX idx_swarms_active_conversation
      ON swarms(lead_conversation_id) WHERE state = 'active'
    ;
CREATE UNIQUE INDEX idx_members_subagent
      ON members(swarm_id, subagent_id) WHERE subagent_id IS NOT NULL
    ;
CREATE INDEX idx_member_runs_child_session
      ON member_runs(child_session_id)
    ;
CREATE INDEX idx_audit_events_swarm_at
      ON audit_events(swarm_id, at)
    ;
CREATE INDEX idx_member_runs_swarm_subagent ON member_runs(swarm_id, subagent_id, id);
CREATE INDEX idx_thread_events_swarm
      ON thread_events(swarm_id, id)
    ;
CREATE INDEX idx_decisions_open
      ON decisions(swarm_id) WHERE status = 'open'
    ;
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('audit_events',12);
INSERT INTO "sqlite_sequence" VALUES('member_runs',2);
INSERT INTO "sqlite_sequence" VALUES('thread_events',8);
COMMIT;
