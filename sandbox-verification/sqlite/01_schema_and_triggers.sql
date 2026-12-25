-- ============================================================================
-- v5.11 Sandbox Verification — SQLite side (bun:sqlite)
-- عقد SQLite في v5.11: بديل فوري بأحكام مطابقة تحت تسلسل الكاتب الأحادي
-- (BEGIN IMMEDIATE) — لا «تكافؤ» إلا بشرطه المعلن.
-- المشغلات المتكررة (30 تجميد + 30 تدقيق: 10 جداول × 3 أحداث) تُولَّد
-- برمجياً في run_sqlite_verify.mjs ويُتحقق عدّها واثرها فعلياً.
-- ============================================================================

PRAGMA foreign_keys = ON;

CREATE TABLE orders (id INTEGER PRIMARY KEY, total_qty REAL NOT NULL CHECK(total_qty > 0));
CREATE TABLE shipments (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  status TEXT NOT NULL CHECK (status IN ('created','picked_up','in_transit','out_for_delivery','delivered','failed','returned','cancelled')),
  cancelled_at TEXT
);
CREATE TABLE shipment_lines (
  id INTEGER PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id),
  line_no INTEGER NOT NULL,
  qty REAL NOT NULL CHECK(qty > 0),
  UNIQUE(shipment_id, line_no)
);
CREATE TABLE shipment_decisions (
  id INTEGER PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id),
  kind TEXT NOT NULL CHECK (kind IN ('cancel','return')),
  state TEXT NOT NULL DEFAULT 'posted' CHECK (state IN ('draft','posted')),
  qty REAL NOT NULL CHECK(qty > 0)
);
CREATE TABLE stock_movements (
  id INTEGER PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id),
  line_id INTEGER REFERENCES shipment_lines(id),
  decision_id INTEGER REFERENCES shipment_decisions(id),
  direction TEXT NOT NULL CHECK (direction IN ('release','reversal','consume')),
  reason TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('draft','posted')),
  qty REAL NOT NULL CHECK(qty > 0),
  correction_group TEXT,
  reversal_target_id INTEGER REFERENCES stock_movements(id),
  consume_target_id INTEGER REFERENCES stock_movements(id),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE payments (id INTEGER PRIMARY KEY, order_id INTEGER, amount REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
CREATE TABLE wallet_transactions (id INTEGER PRIMARY KEY, user_id INTEGER, type TEXT, amount REAL NOT NULL);
CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, qty REAL NOT NULL DEFAULT 0);
CREATE TABLE inventory (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, qty REAL NOT NULL DEFAULT 0);
CREATE TABLE coupons (id INTEGER PRIMARY KEY, code TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);

CREATE UNIQUE INDEX uq_mov_reversal_target ON stock_movements(reversal_target_id) WHERE reversal_target_id IS NOT NULL;
CREATE UNIQUE INDEX uq_mov_consume_once ON stock_movements(consume_target_id) WHERE consume_target_id IS NOT NULL;
CREATE INDEX idx_mov_line_reason_state ON stock_movements(line_id, reason, state);
CREATE INDEX idx_mov_decision_reason_state ON stock_movements(decision_id, reason, state);

-- ── P0-07: النطاقات الستة + الأعلام ──
CREATE TABLE integrity_freeze_scopes (scope TEXT PRIMARY KEY);
INSERT INTO integrity_freeze_scopes (scope) VALUES ('master_data'),('inventory'),('pricing'),('orders'),('payments'),('audit_trail');
CREATE TABLE integrity_freeze_flags (
  scope TEXT PRIMARY KEY REFERENCES integrity_freeze_scopes(scope),
  frozen INTEGER NOT NULL DEFAULT 0, reason TEXT, frozen_by TEXT
);

-- ── P0-06: سياسة (اتجاه × سبب) ──
CREATE TABLE movement_state_policy (
  direction TEXT NOT NULL, reason TEXT NOT NULL, required_state TEXT NOT NULL DEFAULT 'posted',
  PRIMARY KEY(direction, reason)
);
INSERT INTO movement_state_policy (direction, reason) VALUES
  ('release','cancel'),('release','return'),('reversal','correction'),('consume','shipment'),('consume','writeoff');

-- ── P1-01: سجل الأعمدة الصحيحة (12 صفاً) ──
CREATE TABLE r_imm_columns (
  engine TEXT NOT NULL, table_name TEXT NOT NULL, column_name TEXT NOT NULL,
  reason TEXT NOT NULL, enforcement TEXT NOT NULL, update_policy TEXT NOT NULL,
  delete_policy TEXT NOT NULL, rebind_policy TEXT NOT NULL, test_ref TEXT,
  PRIMARY KEY(engine, table_name, column_name)
);
INSERT INTO r_imm_columns
  (engine, table_name, column_name, reason, enforcement, update_policy, delete_policy, rebind_policy, test_ref) VALUES
  ('sqlite','stock_movements','id',                'identity anchor','trigger','forbidden','forbidden','n/a','V-RIMM-01'),
  ('sqlite','stock_movements','shipment_id',       'cycle ownership','trigger','forbidden','forbidden','n/a','V-RIMM-02'),
  ('sqlite','stock_movements','line_id',           'line correspondence','trigger','forbidden','forbidden','n/a','V-RIMM-03'),
  ('sqlite','stock_movements','direction',         'D-RTN-1 semantics','trigger','forbidden','forbidden','n/a','V-RIMM-04'),
  ('sqlite','stock_movements','reason',            'audit trail','trigger','forbidden','forbidden','n/a','V-RIMM-05'),
  ('sqlite','stock_movements','qty',               'net math D-REV-1','trigger+ceiling','forbidden','forbidden','n/a','V-RIMM-06'),
  ('sqlite','stock_movements','reversal_target_id','double-count guard','trigger+uq','forbidden','forbidden','n/a','V-RIMM-07'),
  ('sqlite','stock_movements','consume_target_id', 'consume chain','trigger+uq','forbidden','forbidden','n/a','V-RIMM-08'),
  ('sqlite','stock_movements','created_at',        'temporal audit','trigger','forbidden','forbidden','n/a','V-RIMM-09'),
  ('sqlite','shipment_decisions','id',             'identity anchor','trigger','forbidden','forbidden','n/a','V-RIMM-10'),
  ('sqlite','shipment_decisions','shipment_id',    'cycle ownership','trigger','forbidden','forbidden','n/a','V-RIMM-11'),
  ('sqlite','shipment_decisions','qty',            'D-QTY-3 ceiling','trigger+ceiling','forbidden','forbidden','n/a','V-RIMM-12');

-- ── تدقيق الكتابات (P1-10) ──
CREATE TABLE smtg_write_audit (
  id INTEGER PRIMARY KEY,
  table_name TEXT NOT NULL, op TEXT NOT NULL, row_key TEXT,
  at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ════════════════════════════════════════════════════════════════════════════
-- الحارسان المركزيان على stock_movements
-- ════════════════════════════════════════════════════════════════════════════

-- P0-06: سياسة الحالة (3523/3705)
CREATE TRIGGER mov_state_policy BEFORE INSERT ON stock_movements BEGIN
  SELECT CASE
    WHEN (SELECT required_state FROM movement_state_policy
          WHERE direction = NEW.direction AND reason = NEW.reason) IS NULL
      THEN RAISE(ABORT, 'E-GUARD-3523: no state policy for (direction,reason) pair')
    WHEN (SELECT required_state FROM movement_state_policy
          WHERE direction = NEW.direction AND reason = NEW.reason) <> NEW.state
      THEN RAISE(ABORT, 'E-GUARD-3705: state must be posted for (direction,reason) pair')
  END;
END;

-- بوابة الإدراج: الوجود أولاً ثم الحالة (إصلاح تسرب NULL) + consume + العكس
CREATE TRIGGER mov_insert_guard BEFORE INSERT ON stock_movements BEGIN
  -- (1) الوجود أولاً
  SELECT CASE WHEN (SELECT COUNT(*) FROM shipments WHERE id = NEW.shipment_id) = 0
    THEN RAISE(ABORT, 'E-GUARD-3701: movement references unknown shipment') END;
  -- (2) الشحنة الملغاة: فقط حركات دورة الإغلاق بقرارها المعلن
  SELECT CASE
    WHEN (SELECT status FROM shipments WHERE id = NEW.shipment_id) = 'cancelled'
     AND (NEW.decision_id IS NULL OR (SELECT COUNT(*) FROM shipment_decisions
          WHERE id = NEW.decision_id AND shipment_id = NEW.shipment_id
            AND kind='cancel' AND state='posted') = 0)
      THEN RAISE(ABORT, 'E-GUARD-3503: cancelled shipment admits only its posted cancel-cycle movements') END;
  -- (3) الحالة النهائية: عكس/إعادة إتاحة فقط
  SELECT CASE
    WHEN (SELECT status FROM shipments WHERE id = NEW.shipment_id) IN ('delivered','returned')
     AND NOT (NEW.direction = 'reversal'
              OR (NEW.direction = 'release' AND NEW.reason = 'return'))
      THEN RAISE(ABORT, 'E-GUARD-3602: terminal state forbids this movement') END;
  -- (4) سلسلة consume
  SELECT CASE WHEN NEW.direction = 'consume' AND NEW.consume_target_id IS NULL
    THEN RAISE(ABORT, 'E-GUARD-3703: consume requires consume_target_id') END;
  SELECT CASE WHEN NEW.direction = 'consume' AND (SELECT COUNT(*) FROM stock_movements t
          WHERE t.id = NEW.consume_target_id AND t.direction='release' AND t.state='posted') = 0
    THEN RAISE(ABORT, 'E-GUARD-3704: consume target is not a posted release') END;
  -- (5) العكس: كامل D-REV-1 + نطاق 3624
  SELECT CASE WHEN NEW.direction = 'reversal' AND NEW.reversal_target_id IS NULL
    THEN RAISE(ABORT, 'E-GUARD-3613: reversal requires reversal_target_id') END;
  SELECT CASE WHEN NEW.direction = 'reversal' AND (SELECT COUNT(*) FROM stock_movements t
          WHERE t.id = NEW.reversal_target_id AND t.direction='release' AND t.state='posted') = 0
    THEN RAISE(ABORT, 'E-GUARD-3614: reversal target is not a posted release') END;
  SELECT CASE WHEN NEW.direction = 'reversal' AND NEW.qty >
      (SELECT t.qty - COALESCE((SELECT SUM(m.qty) FROM stock_movements m
                                WHERE m.reversal_target_id = NEW.reversal_target_id), 0)
       FROM stock_movements t WHERE t.id = NEW.reversal_target_id)
    THEN RAISE(ABORT, 'E-GUARD-3624: reversal exceeds un-reversed remainder') END;
  SELECT CASE WHEN NEW.direction = 'reversal' AND NEW.qty <>
      (SELECT t.qty - COALESCE((SELECT SUM(m.qty) FROM stock_movements m
                                WHERE m.reversal_target_id = NEW.reversal_target_id), 0)
       FROM stock_movements t WHERE t.id = NEW.reversal_target_id)
    THEN RAISE(ABORT, 'E-GUARD-3520: reversal must be FULL (D-REV-1)') END;
END;

-- P0-05: السقوف الثلاثة (3623 سطر / 3621 قرار بإسناد العكس عبر هدفه / 3622 طلب)
CREATE TRIGGER mov_release_ceiling BEFORE INSERT ON stock_movements BEGIN
  -- 3623 سقف السطر
  SELECT CASE WHEN NEW.direction = 'release' AND NEW.line_id IS NOT NULL AND NEW.qty >
      (SELECT l.qty FROM shipment_lines l WHERE l.id = NEW.line_id)
      - COALESCE((SELECT SUM(qty) FROM stock_movements WHERE line_id = NEW.line_id AND direction='release'  AND state='posted'), 0)
      + COALESCE((SELECT SUM(qty) FROM stock_movements WHERE line_id = NEW.line_id AND direction='reversal' AND state='posted'), 0)
    THEN RAISE(ABORT, 'E-GUARD-3623: line ceiling exceeded') END;
  -- 3621 سقف القرار — العكس يُسند عبر هدفه (اكتشاف التحقق الفعلي على PG)
  SELECT CASE WHEN NEW.direction = 'release' AND NEW.decision_id IS NOT NULL AND NEW.qty >
      (SELECT d.qty FROM shipment_decisions d WHERE d.id = NEW.decision_id)
      - COALESCE((SELECT SUM(m.qty) FROM stock_movements m
                  WHERE m.direction='release' AND m.state='posted' AND m.decision_id = NEW.decision_id), 0)
      + COALESCE((SELECT SUM(r.qty) FROM stock_movements r
                  WHERE r.direction='reversal' AND r.state='posted'
                    AND r.reversal_target_id IN (SELECT t.id FROM stock_movements t
                                                 WHERE t.decision_id = NEW.decision_id)), 0)
    THEN RAISE(ABORT, 'E-GUARD-3621: decision ceiling exceeded') END;
  -- 3622 سقف الطلب
  SELECT CASE WHEN NEW.direction = 'release' AND NEW.qty >
      (SELECT o.total_qty FROM orders o WHERE o.id =
        (SELECT s.order_id FROM shipments s WHERE s.id = NEW.shipment_id))
      - COALESCE((SELECT SUM(m.qty) FROM stock_movements m JOIN shipments s ON s.id = m.shipment_id
                  WHERE m.direction='release' AND m.state='posted'
                    AND s.order_id = (SELECT order_id FROM shipments WHERE id = NEW.shipment_id)), 0)
      + COALESCE((SELECT SUM(m.qty) FROM stock_movements m JOIN shipments s ON s.id = m.shipment_id
                  WHERE m.direction='reversal' AND m.state='posted'
                    AND s.order_id = (SELECT order_id FROM shipments WHERE id = NEW.shipment_id)), 0)
    THEN RAISE(ABORT, 'E-GUARD-3622: order ceiling exceeded') END;
END;

-- P1-03: ثبات الحركة (UPDATE وDELETE معاً) — مقارنات IS NOT (آمنة ضد NULL)
CREATE TRIGGER mov_immutable_upd BEFORE UPDATE ON stock_movements
  WHEN OLD.state = 'posted'
BEGIN SELECT RAISE(ABORT, 'E-MOV-IMM-01: posted movement is immutable (UPDATE)'); END;
CREATE TRIGGER mov_immutable_del BEFORE DELETE ON stock_movements
  WHEN OLD.state = 'posted'
BEGIN SELECT RAISE(ABORT, 'E-MOV-IMM-02: posted movement is immutable (DELETE)'); END;

-- P1-01: حارس الأعمدة الصحيحة (UPDATE) + حماية الحذف
CREATE TRIGGER r_imm_mov_upd BEFORE UPDATE ON stock_movements
  WHEN OLD.id IS NOT NEW.id
    OR OLD.shipment_id IS NOT NEW.shipment_id
    OR OLD.line_id IS NOT NEW.line_id
    OR OLD.direction IS NOT NEW.direction
    OR OLD.reason IS NOT NEW.reason
    OR OLD.qty IS NOT NEW.qty
    OR OLD.reversal_target_id IS NOT NEW.reversal_target_id
    OR OLD.consume_target_id IS NOT NEW.consume_target_id
    OR OLD.created_at IS NOT NEW.created_at
BEGIN SELECT RAISE(ABORT, 'E-RIMM-01: registered immutable columns changed'); END;
CREATE TRIGGER r_imm_mov_del BEFORE DELETE ON stock_movements
BEGIN SELECT RAISE(ABORT, 'E-RIMM-02: registered columns are delete-protected'); END;

CREATE TRIGGER r_imm_dec_upd BEFORE UPDATE ON shipment_decisions
  WHEN OLD.id IS NOT NEW.id OR OLD.shipment_id IS NOT NEW.shipment_id OR OLD.qty IS NOT NEW.qty
BEGIN SELECT RAISE(ABORT, 'E-RIMM-01: registered immutable columns changed'); END;
CREATE TRIGGER r_imm_dec_del BEFORE DELETE ON shipment_decisions
BEGIN SELECT RAISE(ABORT, 'E-RIMM-02: registered columns are delete-protected'); END;

-- P1-03 (بديل SQLite الفوري): فحص الزوج وقت الكتابة — رجل العكس تهبط أولاً
-- (توافق السقوف: العكس يخفض الصافي قبل إعادة الإتاحة)، ورجل الإتاحة تغلق
-- المجموعة فيتحقق الزوج. الشق اليتيم (عكس بلا إتاحة) مكشوف بالتدقيق لا ممنوع
-- (كشف لا منع — حد معلن) تحت تسلسل الكاتب الأحادي (BEGIN IMMEDIATE).
CREATE TRIGGER mov_pair_immediate AFTER INSERT ON stock_movements
  WHEN NEW.correction_group IS NOT NULL AND NEW.direction = 'release'
BEGIN
  SELECT CASE WHEN
    (SELECT COUNT(*) FROM stock_movements WHERE correction_group = NEW.correction_group) <> 2
    OR NOT EXISTS (SELECT 1 FROM stock_movements WHERE correction_group = NEW.correction_group AND direction='reversal')
    OR NEW.qty <> (SELECT qty FROM stock_movements WHERE correction_group = NEW.correction_group AND direction='reversal')
    THEN RAISE(ABORT, 'E-GUARD-3542: release leg must CLOSE a group whose reversal leg already landed (reversal first, release closes)')
  END;
END;

-- ════════════════════════════════════════════════════════════════════════════
-- P1-10: عرض الكتابات اليتيمة (نافذة ±5 ثوانٍ) — يُنشأ بعد توليد مشغلات التدقيق
-- ════════════════════════════════════════════════════════════════════════════
CREATE VIEW v_sqlite_orphan_writes AS
SELECT a.id, a.table_name, a.op, a.row_key, a.at
FROM smtg_write_audit a
WHERE a.table_name IN ('shipments','shipment_lines','shipment_decisions','stock_movements')
  AND NOT EXISTS (
    SELECT 1 FROM stock_movements m
    WHERE ABS(julianday(m.created_at) - julianday(a.at)) * 86400.0 <= 5.0
  );
