-- ============================================================
-- v5.11 Sandbox — sqlite/20_gates_imm.sql (bun:sqlite)
-- P0-01: بوابة إدراج الحركات الموازية (ترتيب الفحوص ملزم)
-- P1-01: حراسة الأعمدة المحصّنة (مشغلات صريحة — IS NOT بلا تسرب NULL)
-- P1-03: عدم قابلية تعديل الحركة الملتزمة + الفحص الزوجي الفوري
-- ملاحظة: ترتيب إطلاق مشغلات SQLite غير معرف — الفحص الزوجي الفوري
--          يصح تحت تسلسل الكاتب الأحادي (BEGIN IMMEDIATE)
-- ============================================================

-- ---------- بوابة إدراج الحركات: ترتيب = NULL ثم الوجود ثم المقارنات ----------
CREATE TRIGGER smtg_mov_insert_gate BEFORE INSERT ON stock_movements
BEGIN
  -- E-GUARD-3501: الكمية موجبة (فحص NULL أولاً)
  SELECT CASE WHEN NEW.qty IS NULL OR NEW.qty <= 0
    THEN RAISE(ABORT, 'E-GUARD-3501: كمية الحركة يجب أن تكون موجبة') END;
  -- E-GUARD-3502: الدور معروف
  SELECT CASE WHEN NEW.role IS NULL OR NEW.role NOT IN ('release','reversal','consume')
    THEN RAISE(ABORT, 'E-GUARD-3502: دور الحركة غير معروف') END;
  -- سياسة NEW.state='posted': 3523 تحرير / 3625 عكس / 3705 استهلاك
  SELECT CASE WHEN NEW.role = 'release' AND NEW.state IS NOT 'posted'
    THEN RAISE(ABORT, 'E-GUARD-3523: حركة التحرير تُدرج ملتزمة فقط') END;
  SELECT CASE WHEN NEW.role = 'reversal' AND NEW.state IS NOT 'posted'
    THEN RAISE(ABORT, 'E-GUARD-3625: حركة العكس تُدرج ملتزمة فقط') END;
  SELECT CASE WHEN NEW.role = 'consume' AND NEW.state IS NOT 'posted'
    THEN RAISE(ABORT, 'E-GUARD-3705: حركة الاستهلاك تُدرج ملتزمة فقط') END;
  -- وجود الشحنة (الوجود قبل المقارنات على أعمدتها)
  SELECT CASE WHEN NEW.shipment_id IS NULL
    THEN RAISE(ABORT, 'E-LOCK-404: الحركة بلا شحنة مرجعة') END;
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM shipments s WHERE s.id = NEW.shipment_id)
    THEN RAISE(ABORT, 'E-LOCK-404: الشحنة غير موجودة') END;
  -- P1-09: منع إعادة التحرير
  SELECT CASE WHEN NEW.role = 'release' AND EXISTS (
      SELECT 1 FROM shipments s WHERE s.id = NEW.shipment_id
        AND s.status IN ('cancelled','delivered'))
    THEN RAISE(ABORT, 'E-GUARD-3706: تحرير ممنوع — الشحنة ملغاة أو مسلَّمة') END;
  -- E-GUARD-3503: قلب الحالة يسبق حركات عكس الإلغاء
  SELECT CASE WHEN NEW.role = 'reversal' AND NEW.reason = 'cancel_shipment' AND EXISTS (
      SELECT 1 FROM shipments s WHERE s.id = NEW.shipment_id AND s.status IS NOT 'cancelled')
    THEN RAISE(ABORT, 'E-GUARD-3503: قلب حالة الشحنة إلى cancelled يسبق حركات العكس') END;
  -- E-GUARD-3707: الاستهلاك على شحنة مسلَّمة فقط
  SELECT CASE WHEN NEW.role = 'consume' AND EXISTS (
      SELECT 1 FROM shipments s WHERE s.id = NEW.shipment_id AND s.status IS NOT 'delivered')
    THEN RAISE(ABORT, 'E-GUARD-3707: الاستهلاك يتطلب شحنة مسلَّمة') END;
  -- E-GUARD-3702: مرجع الاستهلاك إلزامي
  SELECT CASE WHEN NEW.role = 'consume' AND NEW.consume_ref IS NULL
    THEN RAISE(ABORT, 'E-GUARD-3702: consume_ref إلزامي لحركة الاستهلاك') END;
  -- E-GUARD-3602: هدف العكس إلزامي
  SELECT CASE WHEN NEW.role = 'reversal' AND NEW.reversal_target_id IS NULL
    THEN RAISE(ABORT, 'E-GUARD-3602: reversal_target_id إلزامي لحركة العكس') END;
  -- وجود هدف العكس
  SELECT CASE WHEN NEW.role = 'reversal' AND NOT EXISTS (
      SELECT 1 FROM stock_movements t WHERE t.id = NEW.reversal_target_id)
    THEN RAISE(ABORT, 'E-LOCK-404: حركة هدف العكس غير موجودة') END;
  -- D-RTN-1 / E-GUARD-3603: الاتجاه المعاكس
  SELECT CASE WHEN NEW.role = 'reversal' AND EXISTS (
      SELECT 1 FROM stock_movements t WHERE t.id = NEW.reversal_target_id
        AND (t.role IS NOT 'release' OR t.state IS NOT 'posted'
             OR t.shipment_id IS NOT NEW.shipment_id))
    THEN RAISE(ABORT, 'E-GUARD-3603: اتجاه العكس مخالف لـ D-RTN-1') END;
  -- E-GUARD-3624: نطاق العكس — نفس المنتج
  SELECT CASE WHEN NEW.role = 'reversal' AND EXISTS (
      SELECT 1 FROM stock_movements t WHERE t.id = NEW.reversal_target_id
        AND t.product_id IS NOT NEW.product_id)
    THEN RAISE(ABORT, 'E-GUARD-3624: العكس خارج نطاق الهدف — تضارب منتج') END;
  -- E-GUARD-3624: نطاق العكس — لا تجاوز للصافي المتبقي من الهدف
  SELECT CASE WHEN NEW.role = 'reversal' AND EXISTS (
      SELECT 1 FROM stock_movements t WHERE t.id = NEW.reversal_target_id
        AND NEW.qty > (t.qty - COALESCE(
          (SELECT SUM(r.qty) FROM stock_movements r
            WHERE r.reversal_target_id = t.id AND r.state = 'posted'), 0)))
    THEN RAISE(ABORT, 'E-GUARD-3624: العكس يتجاوز الصافي المتبقي من الهدف') END;
  -- E-GUARD-3704: الاستهلاك فوق تحرير ملتزم
  -- الصافي المتاح للاستهلاك = تحرير − عكس − استهلاك سابق (اكتشاف Sandbox: الاستهلاك يُنقص)
  SELECT CASE WHEN NEW.role = 'consume' AND COALESCE(
      (SELECT SUM(CASE WHEN m.role = 'release' THEN m.qty
                       WHEN m.role = 'reversal' THEN -m.qty
                       WHEN m.role = 'consume' THEN -m.qty ELSE 0 END)
         FROM stock_movements m
        WHERE m.line_id IS NEW.line_id AND m.state = 'posted'), 0) <= 0
    THEN RAISE(ABORT, 'E-GUARD-3704: الاستهلاك يتطلب تحريراً ملتزماً في السطر') END;
  -- E-GUARD-3703: الاستهلاك لا يتجاوز الصافي
  SELECT CASE WHEN NEW.role = 'consume' AND NEW.qty > COALESCE(
      (SELECT SUM(CASE WHEN m.role = 'release' THEN m.qty
                       WHEN m.role = 'reversal' THEN -m.qty
                       WHEN m.role = 'consume' THEN -m.qty ELSE 0 END)
         FROM stock_movements m
        WHERE m.line_id IS NEW.line_id AND m.state = 'posted'), 0)
    THEN RAISE(ABORT, 'E-GUARD-3703: الاستهلاك يتجاوز الصافي المتبقي') END;
  -- E-GUARD-3621: سقف القرار (الصافي التراكمي + الجديد > السقف)
  SELECT CASE WHEN NEW.role = 'release' AND NEW.decision_id IS NOT NULL AND (
      NEW.qty + COALESCE(
        (SELECT SUM(CASE WHEN m.role = 'release' THEN m.qty
                         WHEN m.role = 'reversal' THEN -m.qty ELSE 0 END)
           FROM stock_movements m
          WHERE m.decision_id IS NEW.decision_id AND m.state = 'posted'), 0))
      > (SELECT d.qty_accepted FROM decisions d WHERE d.id = NEW.decision_id)
    THEN RAISE(ABORT, 'E-GUARD-3621: تجاوز سقف القرار') END;
  -- E-GUARD-3622: سقف الطلب
  SELECT CASE WHEN NEW.role = 'release' AND (
      NEW.qty + COALESCE(
        (SELECT SUM(CASE WHEN m.role = 'release' THEN m.qty
                         WHEN m.role = 'reversal' THEN -m.qty ELSE 0 END)
           FROM stock_movements m
           JOIN shipment_lines sl2 ON sl2.id = m.line_id
           JOIN request_lines rl2 ON rl2.id = sl2.request_line_id
          WHERE rl2.request_id = (SELECT rl.request_id FROM request_lines rl
                                   JOIN shipment_lines sl ON sl.request_line_id = rl.id
                                  WHERE sl.id = NEW.line_id)
            AND m.state = 'posted'), 0))
      > (SELECT r.qty_accepted FROM requests r
          WHERE r.id = (SELECT rl.request_id FROM request_lines rl
                         JOIN shipment_lines sl ON sl.request_line_id = rl.id
                        WHERE sl.id = NEW.line_id))
    THEN RAISE(ABORT, 'E-GUARD-3622: تجاوز سقف الطلب') END;
  -- E-GUARD-3623: سقف سطر الطلب
  SELECT CASE WHEN NEW.role = 'release' AND (
      NEW.qty + COALESCE(
        (SELECT SUM(CASE WHEN m.role = 'release' THEN m.qty
                         WHEN m.role = 'reversal' THEN -m.qty ELSE 0 END)
           FROM stock_movements m
           JOIN shipment_lines sl2 ON sl2.id = m.line_id
          WHERE sl2.request_line_id = (SELECT sl.request_line_id FROM shipment_lines sl
                                        WHERE sl.id = NEW.line_id)
            AND m.state = 'posted'), 0))
      > (SELECT rl.qty_accepted FROM request_lines rl
          WHERE rl.id = (SELECT sl.request_line_id FROM shipment_lines sl
                          WHERE sl.id = NEW.line_id))
    THEN RAISE(ABORT, 'E-GUARD-3623: تجاوز سقف سطر الطلب') END;
END;

-- ---------- P1-01: حراسة الأعمدة المحصّنة (مشغلات صريحة) ----------
CREATE TRIGGER smtg_r_imm_stock_movements_bu BEFORE UPDATE ON stock_movements
BEGIN
  SELECT CASE WHEN NEW.role IS NOT OLD.role
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.role محصّن') END;
  SELECT CASE WHEN NEW.reason IS NOT OLD.reason
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.reason محصّن') END;
  SELECT CASE WHEN NEW.state IS NOT OLD.state
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.state محصّن') END;
  SELECT CASE WHEN NEW.qty IS NOT OLD.qty
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.qty محصّن') END;
  SELECT CASE WHEN NEW.product_id IS NOT OLD.product_id
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.product_id محصّن') END;
  SELECT CASE WHEN NEW.warehouse_id IS NOT OLD.warehouse_id
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.warehouse_id محصّن') END;
  SELECT CASE WHEN NEW.shipment_id IS NOT OLD.shipment_id
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.shipment_id محصّن') END;
  SELECT CASE WHEN NEW.line_id IS NOT OLD.line_id
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.line_id محصّن') END;
  SELECT CASE WHEN NEW.decision_id IS NOT OLD.decision_id
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.decision_id محصّن') END;
  SELECT CASE WHEN NEW.reversal_target_id IS NOT OLD.reversal_target_id
    THEN RAISE(ABORT, 'E-RIMM-01: العمود stock_movements.reversal_target_id محصّن') END;
END;

CREATE TRIGGER smtg_r_imm_stock_movements_bd BEFORE DELETE ON stock_movements
BEGIN
  SELECT RAISE(ABORT, 'E-RIMM-02: حذف ممنوع — stock_movements يحمل أعمدة محصّنة');
END;

CREATE TRIGGER smtg_r_imm_shipments_bu BEFORE UPDATE ON shipments
BEGIN
  SELECT CASE WHEN NEW.code IS NOT OLD.code
    THEN RAISE(ABORT, 'E-RIMM-01: العمود shipments.code محصّن') END;
END;

CREATE TRIGGER smtg_r_imm_shipments_bd BEFORE DELETE ON shipments
BEGIN
  SELECT RAISE(ABORT, 'E-RIMM-02: حذف ممنوع — shipments يحمل أعمدة محصّنة');
END;

CREATE TRIGGER smtg_r_imm_decisions_bu BEFORE UPDATE ON decisions
BEGIN
  SELECT CASE WHEN NEW.code IS NOT OLD.code
    THEN RAISE(ABORT, 'E-RIMM-01: العمود decisions.code محصّن') END;
END;

CREATE TRIGGER smtg_r_imm_decisions_bd BEFORE DELETE ON decisions
BEGIN
  SELECT RAISE(ABORT, 'E-RIMM-02: حذف ممنوع — decisions يحمل أعمدة محصّنة');
END;

-- ---------- P1-03: عدم قابلية تعديل الحركة الملتزمة (فحص زوج فوري) ----------
-- الخصائص الـ14: 3531..3544 (خريطة مطابقة لنسخة PG)
CREATE TRIGGER smtg_movement_immutability_bu BEFORE UPDATE ON stock_movements
BEGIN
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.shipment_id IS NOT OLD.shipment_id
    THEN RAISE(ABORT, 'E-GUARD-3531: الخاصية الملتزمة shipment_id محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.decision_id IS NOT OLD.decision_id
    THEN RAISE(ABORT, 'E-GUARD-3532: الخاصية الملتزمة decision_id محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.line_id IS NOT OLD.line_id
    THEN RAISE(ABORT, 'E-GUARD-3533: الخاصية الملتزمة line_id محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.product_id IS NOT OLD.product_id
    THEN RAISE(ABORT, 'E-GUARD-3534: الخاصية الملتزمة product_id محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.warehouse_id IS NOT OLD.warehouse_id
    THEN RAISE(ABORT, 'E-GUARD-3535: الخاصية الملتزمة warehouse_id محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.role IS NOT OLD.role
    THEN RAISE(ABORT, 'E-GUARD-3536: الخاصية الملتزمة role محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.reason IS NOT OLD.reason
    THEN RAISE(ABORT, 'E-GUARD-3537: الخاصية الملتزمة reason محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.qty IS NOT OLD.qty
    THEN RAISE(ABORT, 'E-GUARD-3538: الخاصية الملتزمة qty محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.reversal_target_id IS NOT OLD.reversal_target_id
    THEN RAISE(ABORT, 'E-GUARD-3539: الخاصية الملتزمة reversal_target_id محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.consume_ref IS NOT OLD.consume_ref
    THEN RAISE(ABORT, 'E-GUARD-3540: الخاصية الملتزمة consume_ref محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.batch_code IS NOT OLD.batch_code
    THEN RAISE(ABORT, 'E-GUARD-3541: الخاصية الملتزمة batch_code محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.unit_cost IS NOT OLD.unit_cost
    THEN RAISE(ABORT, 'E-GUARD-3542: الخاصية الملتزمة unit_cost محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.committed_by IS NOT OLD.committed_by
    THEN RAISE(ABORT, 'E-GUARD-3543: الخاصية الملتزمة committed_by محصّنة') END;
  SELECT CASE WHEN OLD.state = 'posted' AND NEW.committed_at IS NOT OLD.committed_at
    THEN RAISE(ABORT, 'E-GUARD-3544: الخاصية الملتزمة committed_at محصّنة') END;
  -- E-GUARD-3530: أي تعديل آخر على الحركة الملتزمة (يشمل قلب الحالة)
  SELECT CASE WHEN OLD.state = 'posted' AND (
       NEW.id IS NOT OLD.id OR NEW.state IS NOT OLD.state OR NEW.notes IS NOT OLD.notes)
    THEN RAISE(ABORT, 'E-GUARD-3530: الحركة الملتزمة غير قابلة للتعديل') END;
END;

CREATE TRIGGER smtg_movement_immutability_bd BEFORE DELETE ON stock_movements
BEGIN
  SELECT CASE WHEN OLD.state = 'posted'
    THEN RAISE(ABORT, 'E-MOV-IMM-02: حذف حركة ملتزمة ممنوع') END;
END;
