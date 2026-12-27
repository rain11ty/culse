"""Offline copy checks exercise aggregate results and refusal paths."""
import hashlib
import json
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
        conn = sqlite3.connect(self.db)
        try:
            conn.executescript("""
                PRAGMA user_version=10;
                CREATE TABLE nodes(id TEXT PRIMARY KEY,quota_decimal INTEGER,full_alert INTEGER);
                INSERT INTO nodes VALUES('private-host',0,0);
                CREATE TABLE ping_targets(id INTEGER PRIMARY KEY);
                INSERT INTO ping_targets VALUES(1);
                CREATE TABLE traffic_ledger(node_id TEXT);
                INSERT INTO traffic_ledger VALUES('private-host');
                CREATE TABLE ping_members(node TEXT,target INTEGER);
                INSERT INTO ping_members VALUES('private-host',1);
                CREATE TABLE ping_1m(trace BLOB);
            """)
            for name in ("metrics_1m","metrics_10m","metrics_1h","ping_1h","traffic_1h","settings",
                         "availability","node_events","alert_events","security_events"):
                conn.execute(f"CREATE TABLE {name}(ts INTEGER,tcp_sum,udp_sum,conn_samples,attempts)")
            conn.commit()
        finally:
            conn.close()

    def check(self, ok):
        before = self.db.read_bytes()
        entry = Path(__file__).resolve().parents[1] / "scripts/check_backup.py"
        p = subprocess.run([sys.executable, str(entry), str(self.db)], capture_output=True, check=False)
        self.assertEqual(p.returncode, 0 if ok else 1)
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
        self.assertEqual(list(self.db.parent.iterdir()), [self.db])

    def test_missing_relations(self):
        db = sqlite3.connect(self.db)
        db.executescript("DELETE FROM nodes; DELETE FROM ping_targets;")
        db.close()
        self.assertEqual(sum(self.check(False)["orphans"].values()), 3)

    def test_sidecar(self):
        Path(str(self.db)+"-wal").touch()
        self.assertIn("sidecars", self.check(False)["error"])

    def test_unreadable(self):
        self.db.write_bytes(b"truncated")
        self.check(False)

    def test_version(self):
        db = sqlite3.connect(self.db)
        db.execute("PRAGMA user_version=9")
        self.check(True)
        db.execute("PRAGMA user_version=11")
        db.close()
        self.check(False)


if __name__ == "__main__":
    unittest.main()
