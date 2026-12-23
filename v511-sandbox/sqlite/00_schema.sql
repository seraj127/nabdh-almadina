-- ============================================================
-- v5.11 Sandbox — sqlite/00_schema.sql (bun:sqlite)
-- الهيكل الموازي لعقود v5.11 على SQLite
-- ============================================================

CREATE TABLE products (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);

CREATE TABLE warehouses (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);

CREATE TABLE requests (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'open',
  qty_accepted NUMERIC NOT NULL DEFAULT 0 CHECK (qty_accepted >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE request_lines (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES requests(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty_requested NUMERIC NOT NULL CHECK (qty_requested > 0),
  qty_accepted NUMERIC NOT NULL DEFAULT 0 CHECK (qty_accepted >= 0)
);

CREATE TABLE decisions (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  reason TEXT NOT NULL,
  request_id INTEGER NOT NULL REFERENCES requests(id),
  qty_accepted NUMERIC NOT NULL DEFAULT 0 CHECK (qty_accepted >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE shipments (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned','loading','in_transit','delivered','cancelled')),
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE shipment_lines (
  id INTEGER PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id),
  request_line_id INTEGER NOT NULL REFERENCES request_lines(id),
  decision_id INTEGER REFERENCES decisions(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty NUMERIC NOT NULL CHECK (qty > 0)
);

CREATE TABLE stock_movements (
  id INTEGER PRIMARY KEY,
  shipment_id INTEGER REFERENCES shipments(id),
  decision_id INTEGER REFERENCES decisions(id),
  line_id INTEGER REFERENCES shipment_lines(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  role TEXT NOT NULL CHECK (role IN ('release','reversal','consume')),
  reason TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'posted' CHECK (state IN ('draft','posted')),
  qty NUMERIC NOT NULL,
  reversal_target_id INTEGER REFERENCES stock_movements(id),
  consume_ref TEXT,
  batch_code TEXT,
  unit_cost NUMERIC,
  committed_by TEXT NOT NULL DEFAULT 'system',
  committed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  notes TEXT
);

-- منع ازدواج العكس (عقد P0-01)
CREATE UNIQUE INDEX uq_mov_reversal_target
  ON stock_movements(reversal_target_id)
  WHERE reversal_target_id IS NOT NULL;

-- منع إعادة الاستهلاك (عقد P1-08)
CREATE UNIQUE INDEX uq_mov_consume_once
  ON stock_movements(consume_ref)
  WHERE consume_ref IS NOT NULL AND role = 'consume';

CREATE TABLE correction_groups (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  parent_group_id INTEGER REFERENCES correction_groups(id),
  shipment_id INTEGER REFERENCES shipments(id),
  qty NUMERIC NOT NULL CHECK (qty > 0),
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE correction_group_items (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES correction_groups(id),
  movement_id INTEGER REFERENCES stock_movements(id),
  qty NUMERIC NOT NULL CHECK (qty > 0)
);

-- نطاقات التجميد الستة (P0-07) — Fail Closed
CREATE TABLE integrity_freeze_scopes (
  scope TEXT PRIMARY KEY,
  is_frozen INTEGER NOT NULL DEFAULT 0 CHECK (is_frozen IN (0,1)),
  frozen_at TEXT,
  frozen_by TEXT,
  CONSTRAINT chk_frz_scope_names CHECK (scope IN
    ('catalog','warehouses','requests','decisions','shipments','movements'))
);

INSERT INTO integrity_freeze_scopes (scope, is_frozen) VALUES
  ('catalog',0),('warehouses',0),('requests',0),
  ('decisions',0),('shipments',0),('movements',0);

-- سجل الأعمدة المحصّنة (P1-01): 12 صفاً
CREATE TABLE r_imm_columns (
  id INTEGER PRIMARY KEY,
  table_name TEXT NOT NULL,
  column_name TEXT NOT NULL,
  note TEXT,
  CONSTRAINT uq_r_imm UNIQUE (table_name, column_name)
);

INSERT INTO r_imm_columns (table_name, column_name, note) VALUES
  ('stock_movements','role','عقد P1-01'),
  ('stock_movements','reason','عقد P1-01'),
  ('stock_movements','state','عقد P1-01'),
  ('stock_movements','qty','عقد P1-01'),
  ('stock_movements','product_id','عقد P1-01'),
  ('stock_movements','warehouse_id','عقد P1-01'),
  ('stock_movements','shipment_id','عقد P1-01'),
  ('stock_movements','line_id','عقد P1-01'),
  ('stock_movements','decision_id','عقد P1-01'),
  ('stock_movements','reversal_target_id','عقد P1-01'),
  ('shipments','code','عقد P1-01'),
  ('decisions','code','عقد P1-01');

-- P1-04: نص موحد للمحركين (بلا FILTER/LATERAL) — مطابق نصاً لنسخة PG
CREATE VIEW v_correction_group_audit AS
SELECT
    c.id AS group_id,
    c.code AS group_code,
    c.qty AS group_qty,
    p.id AS parent_id,
    p.code AS parent_code,
    p.qty AS parent_qty,
    CASE
      WHEN c.qty = p.qty * 10 THEN 'TENFOLD_UP'
      WHEN c.qty * 10 = p.qty THEN 'TENFOLD_DOWN'
    END AS tenfold_signature,
    (c.shipment_id IS NOT p.shipment_id) AS isolation_breach
  FROM correction_groups c
  JOIN correction_groups p
    ON c.parent_group_id = p.id
 WHERE c.qty = p.qty * 10
    OR c.qty * 10 = p.qty;

-- P1-10: سجل تدقيق كتابات SQLite (كشف لا منع)
CREATE TABLE write_audit_sqlite (
  id INTEGER PRIMARY KEY,
  table_name TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('I','U','D')),
  pk INTEGER,
  at INTEGER NOT NULL,
  conn TEXT
);

-- سجل المزامنة المرجعي لاكتشاف الكتابات اليتيمة
CREATE TABLE sync_log (
  id INTEGER PRIMARY KEY,
  table_name TEXT NOT NULL,
  pk INTEGER,
  at INTEGER NOT NULL
);

-- الكتابات اليتيمة: كتابة بلا شريك مزامنة داخل نافذة ±5 ثوانٍ
-- الحدود المعلنة الستة (كشف لا منع):
--   1) نافذة ±5 ثوانٍ قسرية الخشونة (ثانية القرار بدقة الثانية)
--   2) عمود at بدقة الثانية (لا أجزاء)
--   3) لا نسبة لمستخدم/جلسة (conn اختياري)
--   4) لا نص عبارة الكتابة
--   5) كشف فقط — لا منع (الفلسفة: علم يُرفع لا معالجة تلقائية)
--   6) أثر أداء على المسار الساخن (30 مشغلاً)
CREATE VIEW v_sqlite_orphan_writes AS
SELECT a.id, a.table_name, a.op, a.pk, a.at
  FROM write_audit_sqlite a
 WHERE NOT EXISTS (
    SELECT 1 FROM sync_log s
     WHERE s.table_name = a.table_name
       AND s.pk = a.pk
       AND ABS(s.at - a.at) <= 5
 );
