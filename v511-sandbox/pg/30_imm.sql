-- ============================================================
-- v5.11 Sandbox — 30_imm.sql
-- P1-01: المشغل المركزي smtg_r_imm_guard (12 صفاً) + إبطال صلاحيات الأعمدة
-- P1-03: زوج عدم قابلية التعديل — الخصائص الـ14 عند الالتزام (3530..3544)
--        + smtg_movement_immutability_guard
-- مواضع إعادة بناء معلنة: خريطة الخاصية→الكود 3531..3544
-- ============================================================

-- ---------- P1-01: الحارس المركزي للأعمدة المحصّنة ----------
CREATE OR REPLACE FUNCTION smtg_r_imm_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  r record;
  old_j jsonb;
  new_j jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- E-RIMM-02: حذف صف في جدول يحمل أعمدة محصّنة
    IF EXISTS (SELECT 1 FROM r_imm_columns WHERE table_name = TG_TABLE_NAME) THEN
      RAISE EXCEPTION 'E-RIMM-02: حذف ممنوع — الجدول % يحمل أعمدة محصّنة', TG_TABLE_NAME
        USING ERRCODE = 'raise_exception';
    END IF;
    RETURN OLD;
  END IF;

  old_j := to_jsonb(OLD);
  new_j := to_jsonb(NEW);
  FOR r IN SELECT column_name FROM r_imm_columns WHERE table_name = TG_TABLE_NAME LOOP
    -- IS DISTINCT FROM: مقارنة لا تتسرب منها NULL (درس الجودة الملزم)
    IF new_j -> r.column_name IS DISTINCT FROM old_j -> r.column_name THEN
      RAISE EXCEPTION 'E-RIMM-01: العمود %.% محصّن ضد التعديل',
        TG_TABLE_NAME, r.column_name USING ERRCODE = 'raise_exception';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

-- ربط الحارس على الجداول الثلاثة الحاملة لأعمدة محصّنة (UPDATE + DELETE)
CREATE TRIGGER smtg_r_imm_stock_movements_bu
BEFORE UPDATE ON stock_movements
FOR EACH ROW EXECUTE FUNCTION smtg_r_imm_guard();
CREATE TRIGGER smtg_r_imm_stock_movements_bd
BEFORE DELETE ON stock_movements
FOR EACH ROW EXECUTE FUNCTION smtg_r_imm_guard();

CREATE TRIGGER smtg_r_imm_shipments_bu
BEFORE UPDATE ON shipments
FOR EACH ROW EXECUTE FUNCTION smtg_r_imm_guard();
CREATE TRIGGER smtg_r_imm_shipments_bd
BEFORE DELETE ON shipments
FOR EACH ROW EXECUTE FUNCTION smtg_r_imm_guard();

CREATE TRIGGER smtg_r_imm_decisions_bu
BEFORE UPDATE ON decisions
FOR EACH ROW EXECUTE FUNCTION smtg_r_imm_guard();
CREATE TRIGGER smtg_r_imm_decisions_bd
BEFORE DELETE ON decisions
FOR EACH ROW EXECUTE FUNCTION smtg_r_imm_guard();

-- إبطال صلاحيات أعمدة PG (طبقة الامتيازات): لا UPDATE مباشرة على الأعمدة المحصنة
-- دور الاختبار يُمنح صلاحيات انتقائية في 40_secdef.sql
REVOKE UPDATE ON stock_movements FROM PUBLIC;
REVOKE UPDATE (role, reason, state, qty, product_id, warehouse_id,
               shipment_id, line_id, decision_id, reversal_target_id)
  ON stock_movements FROM PUBLIC;
REVOKE UPDATE (code) ON shipments FROM PUBLIC;
REVOKE UPDATE (code) ON decisions FROM PUBLIC;

-- ---------- P1-03: عدم قابلية تعديل الحركة الملتزمة ----------
-- الخصائص الـ14 الملتزمة عند الإدراج الملتزم: 3531..3544
-- 3530: أي محاولة تعديل أخرى على حركة ملتزمة (ومنها إعادة الحالة إلى draft)
CREATE OR REPLACE FUNCTION smtg_movement_immutability_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  old_j jsonb;
  new_j jsonb;
  v_prop text;
  v_code text;
  v_map text[][] := ARRAY[
    ['shipment_id','3531'],['decision_id','3532'],['line_id','3533'],
    ['product_id','3534'],['warehouse_id','3535'],['role','3536'],
    ['reason','3537'],['qty','3538'],['reversal_target_id','3539'],
    ['consume_ref','3540'],['batch_code','3541'],['unit_cost','3542'],
    ['committed_by','3543'],['committed_at','3544']
  ];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'posted' THEN
      RAISE EXCEPTION 'E-MOV-IMM-02: حذف حركة ملتزمة ممنوع — الحركة %', OLD.id
        USING ERRCODE = 'raise_exception';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.state = 'posted' THEN
    old_j := to_jsonb(OLD);
    new_j := to_jsonb(NEW);
    -- فحص الخصائص الـ14 بالأكواد الفردية أولاً
    FOR i IN 1..array_length(v_map, 1) LOOP
      v_prop := v_map[i][1];
      v_code := v_map[i][2];
      IF new_j -> v_prop IS DISTINCT FROM old_j -> v_prop THEN
        RAISE EXCEPTION 'E-GUARD-%: الخاصية الملتزمة % محصّنة على الحركة الملتزمة %',
          v_code, v_prop, OLD.id USING ERRCODE = 'raise_exception';
      END IF;
    END LOOP;
    -- E-GUARD-3530: أي تعديل آخر على حركة ملتزمة (يشمل قلب الحالة)
    IF new_j IS DISTINCT FROM old_j THEN
      RAISE EXCEPTION 'E-GUARD-3530: الحركة الملتزمة % غير قابلة للتعديل', OLD.id
        USING ERRCODE = 'raise_exception';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER smtg_movement_immutability_bu
BEFORE UPDATE ON stock_movements
FOR EACH ROW EXECUTE FUNCTION smtg_movement_immutability_guard();
CREATE TRIGGER smtg_movement_immutability_bd
BEFORE DELETE ON stock_movements
FOR EACH ROW EXECUTE FUNCTION smtg_movement_immutability_guard();
