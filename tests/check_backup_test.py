"""Offline copy checks exercise aggregate results and refusal paths."""
import hashlib
import json
from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


class BackupCheck(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "sample #1.db"
        with closing(sqlite3.connect(self.db)) as conn:
            conn.executescript("""
                PRAGMA user_version=9;
                CREATE TABLE nodes(id TEXT PRIMARY KEY,mute_until,access_state,forecast_since);
                INSERT INTO nodes VALUES('private-host',0,0,0);
                CREATE TABLE ping_targets(id INTEGER PRIMARY KEY);
                INSERT INTO ping_targets VALUES(1);
                CREATE TABLE ping_members(node TEXT,target INTEGER);
                INSERT INTO ping_members VALUES('private-host',1);
                CREATE TABLE settings(key TEXT,value TEXT);
                CREATE TABLE fx_snapshot(id INTEGER PRIMARY KEY);
                CREATE TABLE alert_events(node TEXT);
                INSERT INTO alert_events VALUES('removed-node');
            """)
            for name in ("availability", "node_events", "renewal_log", "traffic_gaps", "active_outages"):
                conn.execute(f"CREATE TABLE {name}(node TEXT)")
                conn.execute(f"INSERT INTO {name} VALUES('private-host')")
            for name in ("metrics_1m", "metrics_10m", "metrics_1h", "traffic_1h", "traffic_ledger"):
                conn.execute(f"CREATE TABLE {name}(node_id TEXT)")
                conn.execute(f"INSERT INTO {name}(node_id) VALUES('private-host')")
            for name in ("ping_1m", "ping_1h"):
                conn.execute(f"CREATE TABLE {name}(node_id TEXT,target_id INTEGER,ts INTEGER)")
                conn.execute(f"INSERT INTO {name}(node_id,target_id) VALUES('private-host',1)")
            conn.commit()
        self.v9 = self.db.read_bytes()
        self.change("""
            ALTER TABLE metrics_10m ADD COLUMN tcp_sum INTEGER;
            ALTER TABLE metrics_10m ADD COLUMN udp_sum INTEGER;
            ALTER TABLE metrics_10m ADD COLUMN conn_samples INTEGER;
            ALTER TABLE metrics_1h ADD COLUMN tcp_sum INTEGER;
            ALTER TABLE metrics_1h ADD COLUMN udp_sum INTEGER;
            ALTER TABLE metrics_1h ADD COLUMN conn_samples INTEGER;
            ALTER TABLE ping_1m ADD COLUMN trace BLOB;
            CREATE INDEX trace_expiry ON ping_1m(ts) WHERE trace IS NOT NULL;
            ALTER TABLE nodes ADD COLUMN quota_decimal INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE nodes ADD COLUMN full_alert INTEGER NOT NULL DEFAULT 0;
            CREATE TABLE security_events(id INTEGER PRIMARY KEY,ts INTEGER NOT NULL,
                kind TEXT NOT NULL,device TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 1);
            CREATE TRIGGER security_retention AFTER INSERT ON security_events BEGIN
                DELETE FROM security_events WHERE id<=NEW.id-128 OR ts<NEW.ts-2592000;
            END;
            PRAGMA user_version=10;
        """)

    def change(self, sql):
        with closing(sqlite3.connect(self.db)) as conn:
            conn.executescript(sql)

    def check(self, ok):
        before = self.db.read_bytes()
        entry = Path(__file__).resolve().parents[1] / "scripts/check_backup.py"
        p = subprocess.run([sys.executable, str(entry), str(self.db)], capture_output=True, check=False)
        self.assertEqual(p.returncode, 0 if ok else 1, p.stdout)
        self.assertFalse(p.stderr)
        self.assertNotIn(b"private-host", p.stdout)
        self.assertNotIn(b"sample", p.stdout)
        result = json.loads(p.stdout)
        self.assertIs(result["ok"], ok)
        self.assertEqual(before, self.db.read_bytes())
        return result

    def test_complete(self):
        info = self.check(True)
        self.assertEqual(info["sha256"], hashlib.sha256(self.db.read_bytes()).hexdigest())
        self.assertEqual(info["counts"]["ping_members"], 1)
        for name in ("active_outages", "renewal_log", "fx_snapshot", "traffic_gaps"):
            self.assertIn(name, info["counts"])
        self.assertEqual(list(self.db.parent.iterdir()), [self.db])

    def test_missing_relations(self):
        self.change("DELETE FROM nodes; DELETE FROM ping_targets;")
        errors = self.check(False)["orphans"]
        self.assertEqual(len(errors), 16)
        self.assertTrue(all(n == 1 for n in errors.values()))
        self.assertEqual(errors["ping_1h.target_id"], 1)
        self.assertEqual(errors["availability.node"], 1)

    def test_integrity_error(self):
        # Leave one allocated page outside the schema. Older SQLite versions
        # skip CHECK constraints when inspecting an immutable database.
        self.change("""
            CREATE TABLE damaged(x INTEGER);
            PRAGMA writable_schema=ON;
            DELETE FROM sqlite_master WHERE name='damaged';
            PRAGMA writable_schema=OFF;
        """)
        self.assertIn("integrity", self.check(False)["error"])

    def test_missing_columns(self):
        self.change("ALTER TABLE metrics_10m RENAME COLUMN conn_samples TO missing")
        self.check(False)

    def test_missing_v10_objects(self):
        original = self.db.read_bytes()
        for ddl in ("DROP INDEX trace_expiry", "DROP TRIGGER security_retention"):
            with self.subTest(ddl=ddl):
                self.db.write_bytes(original)
                self.change(ddl)
                self.check(False)

    def test_sidecar(self):
        for suffix in ("-wal", "-journal", "-shm"):
            with self.subTest(suffix=suffix):
                sidecar = Path(str(self.db) + suffix)
                sidecar.touch()
                self.assertIn("sidecars", self.check(False)["error"])
                sidecar.unlink()

    def test_symlinks(self):
        original = self.db
        self.db = original.with_name("link.db")
        self.db.symlink_to(original)
        self.assertIn("regular", self.check(False)["error"])
        self.db = original
        Path(str(original) + "-wal").symlink_to(original.with_name("missing"))
        self.assertIn("sidecars", self.check(False)["error"])

    def test_unreadable(self):
        self.db.write_bytes(b"truncated")
        self.check(False)

    def test_streak_columns(self):
        self.change("ALTER TABLE nodes ADD COLUMN online_since INTEGER")
        self.check(False)
        self.change("PRAGMA user_version=11")
        self.check(False)
        self.change("ALTER TABLE nodes ADD COLUMN online_boot TEXT")
        self.assertEqual(self.check(True)["schema"], 11)
        self.change("PRAGMA user_version=12")
        self.check(False)

    def test_version(self):
        self.db.write_bytes(self.v9)
        self.assertEqual(self.check(True)["schema"], 9)
        self.change("ALTER TABLE nodes RENAME COLUMN access_state TO missing")
        self.check(False)
        self.db.write_bytes(self.v9)
        self.change("PRAGMA user_version=11")
        self.check(False)

    def test_v9_migration_conflicts(self):
        self.change("PRAGMA user_version=9; DROP TABLE security_events; DROP INDEX trace_expiry;")
        self.check(False)

    def test_v9_columns(self):
        for table, columns in (("metrics_10m", ("tcp_sum", "udp_sum", "conn_samples")),
                               ("metrics_1h", ("tcp_sum", "udp_sum", "conn_samples")),
                               ("ping_1m", ("trace",)), ("nodes", ("quota_decimal", "full_alert"))):
            for column in columns:
                with self.subTest(table=table, column=column):
                    self.db.write_bytes(self.v9)
                    self.change(f"ALTER TABLE {table} ADD COLUMN {column.upper()} INTEGER")
                    self.check(False)

    def test_v9_objects(self):
        for ddl in ("CREATE TABLE Security_Events(id)",
                    "CREATE INDEX SECURITY_EVENTS ON nodes(id)",
                    "CREATE INDEX Trace_Expiry ON nodes(id)",
                    "CREATE VIEW TRACE_EXPIRY AS SELECT id FROM nodes",
                    "CREATE TRIGGER SECURITY_RETENTION AFTER INSERT ON nodes BEGIN SELECT 1; END",
                    "ALTER TABLE metrics_1h RENAME TO old; CREATE VIEW metrics_1h AS SELECT * FROM old",
                    "ALTER TABLE ping_1m RENAME COLUMN ts TO missing"):
            with self.subTest(ddl=ddl):
                self.db.write_bytes(self.v9)
                self.change(ddl)
                self.check(False)


if __name__ == "__main__":
    unittest.main()
