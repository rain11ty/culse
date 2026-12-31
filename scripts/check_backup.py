"""Verify a detached Culse 9/10/11/12 database without modifying it or printing private fields."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
from contextlib import closing


class InvalidCopy(Exception):
    pass


def detached(path):
    if path.is_symlink() or not path.is_file():
        raise InvalidCopy("expected a regular offline copy")
    for suffix in ("-wal", "-shm", "-journal"):
        if os.path.lexists(str(path) + suffix):
            raise InvalidCopy("database has sidecars; use a completed dashboard export")
    st = path.stat()
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)


def check_v9(db):
    # migrate_v10 adds these columns unconditionally. Include generated columns
    # and use SQLite's own ASCII case folding for identifier comparisons.
    sums = {"tcp_sum", "udp_sum", "conn_samples"}
    for table, added in (("metrics_10m", sums), ("metrics_1h", sums),
                         ("ping_1m", {"trace"}), ("nodes", {"quota_decimal", "full_alert"})):
        columns = {row[0] for row in db.execute("""
            SELECT lower(c.name) FROM sqlite_master AS t JOIN pragma_table_xinfo(t.name) AS c
            WHERE t.type='table' AND lower(t.name)=?
        """, (table,))}
        if not columns or columns & added:
            raise InvalidCopy("schema conflicts with version 10 migration")
    db.execute("SELECT ts FROM ping_1m LIMIT 0")  # trace_expiry index key
    # Tables, views and indexes share a namespace. Triggers have their own.
    if db.execute("""
        SELECT 1 FROM sqlite_master
        WHERE (type IN ('table','view','index') AND lower(name) IN ('security_events','trace_expiry'))
           OR (type='trigger' AND lower(name)='security_retention')
    """).fetchone():
        raise InvalidCopy("schema conflicts with version 10 migration")


def inspect(path):
    initial = detached(path)
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for data in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(data)
    uri = path.resolve().as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version not in (9, 10, 11, 12):
            raise InvalidCopy("unsupported Culse schema; no migration was attempted")
        if db.execute("PRAGMA integrity_check(1)").fetchone() != ("ok",):
            raise InvalidCopy("integrity check failed")
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise InvalidCopy("foreign key check failed")
        db.execute("SELECT mute_until,access_state,forecast_since FROM nodes LIMIT 0")
        # Culse enforces these relationships in its own deletion transactions.
        # Alert history can outlive a node, or describe a Hub-wide event.
        node = ("ping_members", "availability", "node_events", "renewal_log",
                "traffic_gaps", "active_outages")
        node_id = ("traffic_ledger", "traffic_1h", "metrics_1m", "metrics_10m",
                   "metrics_1h", "ping_1m", "ping_1h")
        tables = ("nodes", "settings", "ping_targets", "alert_events", "fx_snapshot") + node + node_id
        streak = {"online_since", "online_boot"}
        columns = {col[1].lower() for col in db.execute("PRAGMA table_xinfo(nodes)")}
        if version < 11 and columns & streak:
            raise InvalidCopy("schema conflicts with version 11 migration")
        if version >= 11 and not streak <= columns:
            raise InvalidCopy("incomplete schema for version 11")
        perf = set(("steal_sum steal_n load_one load_five load_fifteen load_n read_sum write_sum disk_n "
                    "read_ops write_ops ops_ms cpu_us cpu_ms mem_us mem_ms io_us io_ms sent resent").split())
        for table in ("metrics_1m", "metrics_10m", "metrics_1h"):
            present = {r[1].lower() for r in db.execute(f"PRAGMA table_xinfo({table})")} & perf
            if present != (perf if version >= 12 else set()):
                raise InvalidCopy("performance columns conflict with schema")
        if version == 9:
            check_v9(db)
        else:
            tables += ("security_events",)
            db.execute("SELECT trace FROM ping_1m LIMIT 0")
            db.execute("SELECT tcp_sum,udp_sum,conn_samples FROM metrics_10m LIMIT 0")
            db.execute("SELECT tcp_sum,udp_sum,conn_samples FROM metrics_1h LIMIT 0")
            db.execute("SELECT attempts FROM security_events LIMIT 0")
            db.execute("SELECT quota_decimal,full_alert FROM nodes LIMIT 0")
            for obj in (("index", "trace_expiry", "ping_1m"),
                        ("trigger", "security_retention", "security_events")):
                if not db.execute("SELECT 1 FROM sqlite_master WHERE type=? AND lower(name)=? AND lower(tbl_name)=?",
                                  obj).fetchone():
                    raise InvalidCopy("incomplete schema for version 10")
        # Names below are constants. Never include IDs, labels, addresses or settings.
        counts = {t: db.execute("SELECT count(*) FROM " + t).fetchone()[0] for t in tables}
        errors = {}
        for group, key, parent in ((node, "node", "nodes"), (node_id, "node_id", "nodes"),
                                   (("ping_members",), "target", "ping_targets"),
                                   (("ping_1m", "ping_1h"), "target_id", "ping_targets")):
            for table in group:
                sql = (f"SELECT count(*) FROM {table} AS child LEFT JOIN {parent} AS parent "
                       f"ON child.{key}=parent.id WHERE parent.id IS NULL")
                errors[f"{table}.{key}"] = db.execute(sql).fetchone()[0]
    if detached(path) != initial:
        raise InvalidCopy("database changed while checking")
    return {"ok": not any(errors.values()), "schema": version, "bytes": initial[2],
            "sha256": digest.hexdigest(), "integrity": "ok", "counts": counts, "orphans": errors,
            "separate_files_required": ["hub configuration", "matching private secrets file"]}


def main():
    if len(sys.argv) != 2:
        print("usage: python3 scripts/check_backup.py EXPORTED.db", file=sys.stderr)
        return 2
    try:
        result = inspect(Path(sys.argv[1]))
    except InvalidCopy as problem:
        result = {"ok": False, "error": str(problem)}
    except (OSError, sqlite3.Error, ValueError):
        result = {"ok": False, "error": "unreadable, inconsistent or incomplete copy"}
    print(json.dumps(result, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
