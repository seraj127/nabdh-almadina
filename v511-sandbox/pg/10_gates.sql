-- ============================================================
-- v5.11 Sandbox — 10_gates.sql
-- P0-07: fn_write_gate (Fail Closed) + 30 مشغل تجميد (10 جداول × 3 أحداث)
-- P0-01: بوابات إدراج الحركات (3501..3544 / 3602..3629 / 3701..3707)
-- مواضع إعادة بناء معلنة: توزيع الأكواد التفصيلي داخل كل عقد
-- ============================================================

-- ---------- P0-07: بوابة الكتابة Fail Closed ----------
-- النسخة القابلة للاستدعاء من عقود المعاملات (قبل فتح أي قفل)
CREATE OR REPLACE FUNCTION fn_write_gate_check(p_scope text, p_event text)
RETURNS void
LANGUAGE plpgsql
-- SECURITY INVOKER هو الافتراضي ويُعلن صراحة التزاماً بالعقد
SECURITY INVOKER
AS $$
DECLARE
  v_frozen boolean;
BEGIN
  -- E-FRZ-01: النطاق NULL — البوابة مغلقة دوماً (فحص NULL أولاً: ترتيب ملزم)
  IF p_scope IS NULL THEN
    RAISE EXCEPTION 'E-FRZ-01: نطاق التجميد NULL — البوابة مغلقة دوماً (الحدث %)', p_event
      USING ERRCODE = 'raise_exception';
  END IF;

  -- E-FRZ-02: النطاق غير معرف في جدول النطاقات — مغلق (فحص الوجود قبل المقارنة)
  SELECT is_frozen INTO v_frozen FROM integrity_freeze_scopes WHERE scope = p_scope;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'E-FRZ-02: النطاق % غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً', p_scope
      USING ERRCODE = 'raise_exception';
  END IF;

  -- E-FRZ-03: النطاق مجمد
  IF v_frozen IS TRUE THEN
    RAISE EXCEPTION 'E-FRZ-03: النطاق % مجمد — الكتابة مرفوضة (الحدث %)', p_scope, p_event
      USING ERRCODE = 'raise_exception';
  END IF;
END $$;

-- غلاف المشغل: يقرأ النطاق والحدث من TG_ARGV ويفوّض الفحص
-- (دوال المشغلات لا تقبل معاملات معلنة — TG_NARGS/TG_ARGV فقط)
CREATE OR REPLACE FUNCTION fn_write_gate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  PERFORM fn_write_gate_check(TG_ARGV[0], TG_ARGV[1]);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;

-- 30 مشغل تجميد: 10 جداول × (INSERT/UPDATE/DELETE) — التعيين نطاق↔جدول
DO $$
DECLARE
  m record;
BEGIN
  FOR m IN SELECT * FROM (VALUES
    ('products','catalog'),
    ('warehouses','warehouses'),
    ('requests','requests'),
    ('request_lines','requests'),
    ('decisions','decisions'),
    ('shipments','shipments'),
    ('shipment_lines','shipments'),
    ('stock_movements','movements'),
    ('correction_groups','movements'),
    ('correction_group_items','movements')
  ) AS t(tbl, sc) LOOP
    EXECUTE format(
      'CREATE TRIGGER smtg_frz_%s_bi BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION fn_write_gate(%L, %L)',
      m.tbl, m.tbl, m.sc, 'INSERT');
    EXECUTE format(
      'CREATE TRIGGER smtg_frz_%s_bu BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION fn_write_gate(%L, %L)',
      m.tbl, m.tbl, m.sc, 'UPDATE');
    EXECUTE format(
      'CREATE TRIGGER smtg_frz_%s_bd BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fn_write_gate(%L, %L)',
      m.tbl, m.tbl, m.sc, 'DELETE');
  END LOOP;
END $$;

-- ---------- P0-01: بوابة إدراج الحركات (تُطبَّق على كل إدراج بما فيه عقد الإلغاء) ----------
CREATE OR REPLACE FUNCTION smtg_mov_insert_gate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_shipment RECORD;
  v_target RECORD;
  v_net NUMERIC(14,3);
  v_request_id BIGINT;
  v_request_line_id BIGINT;
  v_rl_cap NUMERIC(14,3);
  v_req_cap NUMERIC(14,3);
  v_dec_cap NUMERIC(14,3);
BEGIN
  -- E-GUARD-3501: الكمية موجبة (فحص NULL أولاً)
  IF NEW.qty IS NULL OR NEW.qty <= 0 THEN
    RAISE EXCEPTION 'E-GUARD-3501: كمية الحركة يجب أن تكون موجبة — وُجد %', NEW.qty;
  END IF;

  -- E-GUARD-3502: الدور ضمن المجموعة المسموحة
  IF NEW.role IS NULL OR NEW.role NOT IN ('release','reversal','consume') THEN
    RAISE EXCEPTION 'E-GUARD-3502: دور الحركة غير معروف — وُجد %', NEW.role;
  END IF;

  -- سياسة NEW.state='posted' لكل (دور×سبب): 3523 تحرير / 3625 عكس / 3705 استهلاك
  IF NEW.state IS DISTINCT FROM 'posted' THEN
    IF NEW.role = 'release' THEN
      RAISE EXCEPTION 'E-GUARD-3523: حركة التحرير تُدرج ملتزمة فقط — NEW.state=% مرفوض', NEW.state;
    ELSIF NEW.role = 'reversal' THEN
      RAISE EXCEPTION 'E-GUARD-3625: حركة العكس تُدرج ملتزمة فقط — NEW.state=% مرفوض', NEW.state;
    ELSE
      RAISE EXCEPTION 'E-GUARD-3705: حركة الاستهلاك تُدرج ملتزمة فقط — NEW.state=% مرفوض', NEW.state;
    END IF;
  END IF;

  -- وجود الشحنة: E-LOCK-404 (فحص الوجود قبل أي مقارنة على أعمدتها)
  IF NEW.shipment_id IS NULL THEN
    RAISE EXCEPTION 'E-LOCK-404: الحركة بلا شحنة مرجعة';
  END IF;
  SELECT * INTO v_shipment FROM shipments WHERE id = NEW.shipment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'E-LOCK-404: الشحنة % غير موجودة', NEW.shipment_id;
  END IF;

  -- P1-09: منع إعادة التحرير بعد التسليم/الإلغاء
  IF NEW.role = 'release' AND v_shipment.status IN ('cancelled','delivered') THEN
    RAISE EXCEPTION 'E-GUARD-3706: تحرير ممنوع — حالة الشحنة %', v_shipment.status;
  END IF;

  -- E-GUARD-3503: عكس سببه إلغاء الشحنة لا يصدر إلا بعد قلب الحالة إلى cancelled
  IF NEW.role = 'reversal' AND NEW.reason = 'cancel_shipment'
     AND v_shipment.status IS DISTINCT FROM 'cancelled' THEN
    RAISE EXCEPTION 'E-GUARD-3503: قلب حالة الشحنة إلى cancelled يسبق حركات العكس — الحالة الحالية %', v_shipment.status;
  END IF;

  -- E-GUARD-3707: الاستهلاك لا يكون إلا على شحنة مسلَّمة
  IF NEW.role = 'consume' AND v_shipment.status IS DISTINCT FROM 'delivered' THEN
    RAISE EXCEPTION 'E-GUARD-3707: الاستهلاك يتطلب شحنة مسلَّمة — الحالة %', v_shipment.status;
  END IF;

  -- E-GUARD-3702: مرجع الاستهلاك إلزامي لدور consume
  IF NEW.role = 'consume' AND NEW.consume_ref IS NULL THEN
    RAISE EXCEPTION 'E-GUARD-3702: consume_ref إلزامي لحركة الاستهلاك';
  END IF;

  -- E-GUARD-3602: هدف العكس إلزامي لدور reversal
  IF NEW.role = 'reversal' AND NEW.reversal_target_id IS NULL THEN
    RAISE EXCEPTION 'E-GUARD-3602: reversal_target_id إلزامي لحركة العكس';
  END IF;

  -- فحوص هدف العكس: الوجود ثم الاتجاه ثم النطاق (D-RTN-1 + 3624)
  IF NEW.role = 'reversal' THEN
    SELECT * INTO v_target FROM stock_movements WHERE id = NEW.reversal_target_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'E-LOCK-404: حركة هدف العكس % غير موجودة', NEW.reversal_target_id;
    END IF;
    -- D-RTN-1 / E-GUARD-3603: الاتجاه المعاكس — الهدف تحرير ملتزم من نفس الشحنة
    IF v_target.role IS DISTINCT FROM 'release' OR v_target.state IS DISTINCT FROM 'posted'
       OR v_target.shipment_id IS DISTINCT FROM NEW.shipment_id THEN
      RAISE EXCEPTION 'E-GUARD-3603: اتجاه العكس مخالف لـ D-RTN-1 — الهدف دور=% حالة=% شحنة=%',
        v_target.role, v_target.state, v_target.shipment_id;
    END IF;
    -- E-GUARD-3624: نطاق العكس — نفس المنتج ولا يتجاوز الصافي المتبقي من الهدف
    IF v_target.product_id IS DISTINCT FROM NEW.product_id THEN
      RAISE EXCEPTION 'E-GUARD-3624: العكس خارج نطاق الهدف — تضارب منتج';
    END IF;
    SELECT COALESCE(SUM(r.qty),0) INTO v_net
      FROM stock_movements r
     WHERE r.reversal_target_id = v_target.id AND r.state = 'posted';
    IF NEW.qty > (v_target.qty - v_net) THEN
      RAISE EXCEPTION 'E-GUARD-3624: العكس يتجاوز الصافي المتبقي من الهدف — المطلوب % والمتبقي %',
        NEW.qty, (v_target.qty - v_net);
    END IF;
    -- ازدواج العكس تمنعه uq_mov_reversal_target (تُرصد كـ E-CXL-09 في عقد الإلغاء)
  END IF;

  -- E-GUARD-3703/3704: الاستهلاك فوق صافي تحرير ملتزم في السطر
  -- الصافي المتاح للاستهلاك = تحرير − عكس − استهلاك سابق (اكتشاف Sandbox: الاستهلاك يُنقص)
  IF NEW.role = 'consume' THEN
    SELECT COALESCE(SUM(CASE WHEN m.role = 'release' THEN m.qty
                             WHEN m.role = 'reversal' THEN -m.qty
                             WHEN m.role = 'consume' THEN -m.qty
                             ELSE 0 END), 0)
      INTO v_net
      FROM stock_movements m
     WHERE m.line_id = NEW.line_id AND m.state = 'posted';
    IF v_net IS NULL OR v_net <= 0 THEN
      RAISE EXCEPTION 'E-GUARD-3704: الاستهلاك يتطلب تحريراً ملتزماً في السطر %', NEW.line_id;
    END IF;
    IF NEW.qty > v_net THEN
      RAISE EXCEPTION 'E-GUARD-3703: الاستهلاك يتجاوز الصافي المتبقي — المطلوب % والمتبقي %', NEW.qty, v_net;
    END IF;
  END IF;

  -- السقوف التراكمية الثلاثة على الصافي (تحرير − عكس) لدور التحرير فقط
  IF NEW.role = 'release' THEN
    -- E-GUARD-3621: سقف القرار
    IF NEW.decision_id IS NOT NULL THEN
      SELECT d.qty_accepted INTO v_dec_cap FROM decisions d WHERE d.id = NEW.decision_id;
      SELECT COALESCE(SUM(CASE WHEN m.role = 'release' THEN m.qty
                               WHEN m.role = 'reversal' THEN -m.qty
                               ELSE 0 END), 0)
        INTO v_net
        FROM stock_movements m
       WHERE m.decision_id = NEW.decision_id AND m.state = 'posted';
      IF (v_net + NEW.qty) > v_dec_cap THEN
        RAISE EXCEPTION 'E-GUARD-3621: تجاوز سقف القرار % — الصافي المتراكم % والمطلوب % والسقف %',
          NEW.decision_id, v_net, NEW.qty, v_dec_cap;
      END IF;
    END IF;

    -- E-GUARD-3622: سقف الطلب
    SELECT sl.request_line_id INTO v_request_line_id
      FROM shipment_lines sl WHERE sl.id = NEW.line_id;
    SELECT rl.request_id INTO v_request_id
      FROM request_lines rl WHERE rl.id = v_request_line_id;
    SELECT r.qty_accepted INTO v_req_cap FROM requests r WHERE r.id = v_request_id;
    SELECT COALESCE(SUM(CASE WHEN m.role = 'release' THEN m.qty
                             WHEN m.role = 'reversal' THEN -m.qty
                             ELSE 0 END), 0)
      INTO v_net
      FROM stock_movements m
      JOIN shipment_lines sl2 ON sl2.id = m.line_id
      JOIN request_lines rl2 ON rl2.id = sl2.request_line_id
     WHERE rl2.request_id = v_request_id AND m.state = 'posted';
    IF (v_net + NEW.qty) > v_req_cap THEN
      RAISE EXCEPTION 'E-GUARD-3622: تجاوز سقف الطلب % — الصافي المتراكم % والمطلوب % والسقف %',
        v_request_id, v_net, NEW.qty, v_req_cap;
    END IF;

    -- E-GUARD-3623: سقف سطر الطلب
    SELECT rl.qty_accepted INTO v_rl_cap FROM request_lines rl WHERE rl.id = v_request_line_id;
    SELECT COALESCE(SUM(CASE WHEN m.role = 'release' THEN m.qty
                             WHEN m.role = 'reversal' THEN -m.qty
                             ELSE 0 END), 0)
      INTO v_net
      FROM stock_movements m
      JOIN shipment_lines sl2 ON sl2.id = m.line_id
     WHERE sl2.request_line_id = v_request_line_id AND m.state = 'posted';
    IF (v_net + NEW.qty) > v_rl_cap THEN
      RAISE EXCEPTION 'E-GUARD-3623: تجاوز سقف سطر الطلب % — الصافي المتراكم % والمطلوب % والسقف %',
        v_request_line_id, v_net, NEW.qty, v_rl_cap;
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER smtg_mov_insert_gate
BEFORE INSERT ON stock_movements
FOR EACH ROW EXECUTE FUNCTION smtg_mov_insert_gate();
