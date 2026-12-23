-- ============================================================
-- v5.11 Sandbox — 20_ops.sql
-- P0-01: fn_cancel_shipment — العقد الذري (القفل التسلسلي الملزم)
-- P1-08: سلسلة consume_on_delivery
-- سقالات اختبار معلنة صراحة: fn_test_release_shipment / fn_test_partial_reversal
--          (ليست من مخرجات v5.11 — وسيلة بذر البيانات للتحقق فقط)
-- مواضع إعادة بناء معلنة: خريطة E-CXL-01..10
-- ============================================================

-- ============ سقالة اختبار: تحرير كامل لأسطر الشحنة ============
CREATE OR REPLACE FUNCTION fn_test_release_shipment(
  p_shipment_id bigint,
  p_actor text DEFAULT 'system'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_line record;
  v_wh bigint;
  v_count int := 0;
  v_qty numeric(14,3) := 0;
BEGIN
  SELECT warehouse_id INTO v_wh FROM shipments WHERE id = p_shipment_id;
  FOR v_line IN SELECT * FROM shipment_lines WHERE shipment_id = p_shipment_id ORDER BY id LOOP
    INSERT INTO stock_movements
      (shipment_id, decision_id, line_id, product_id, warehouse_id,
       role, reason, state, qty, committed_by)
    VALUES
      (p_shipment_id, v_line.decision_id, v_line.id, v_line.product_id, v_wh,
       'release','shipment_release','posted', v_line.qty, p_actor);
    v_count := v_count + 1;
    v_qty := v_qty + v_line.qty;
  END LOOP;
  RETURN jsonb_build_object('shipment_id', p_shipment_id, 'released_lines', v_count, 'released_qty', v_qty);
END $$;

-- ============ سقالة اختبار: عكس جزئي يدوي (لتهيئة سيناريو CR) ============
CREATE OR REPLACE FUNCTION fn_test_partial_reversal(
  p_shipment_id bigint,
  p_line_id bigint,
  p_qty numeric(14,3),
  p_actor text DEFAULT 'system'
) RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_rel record;
  v_new_id bigint;
BEGIN
  SELECT m.* INTO v_rel
    FROM stock_movements m
   WHERE m.shipment_id = p_shipment_id AND m.line_id = p_line_id
     AND m.role = 'release' AND m.state = 'posted'
     AND NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reversal_target_id = m.id)
   ORDER BY m.id LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'E-LOCK-404: لا حركة تحرير قابلة للعكس للسطر %', p_line_id;
  END IF;
  INSERT INTO stock_movements
    (shipment_id, decision_id, line_id, product_id, warehouse_id,
     role, reason, state, qty, reversal_target_id, committed_by)
  VALUES
    (p_shipment_id, v_rel.decision_id, p_line_id, v_rel.product_id, v_rel.warehouse_id,
     'reversal','manual_adjust','posted', p_qty, v_rel.id, p_actor)
  RETURNING id INTO v_new_id;
  RETURN v_new_id;
END $$;

-- ============ P1-08: سلسلة الاستهلاك عند التسليم ============
-- قلب الحالة إلى delivered أولاً ثم استهلاك صافي كل تحرير (بوابات 3702..3707)
CREATE OR REPLACE FUNCTION fn_deliver_shipment(
  p_shipment_id bigint,
  p_actor text DEFAULT 'system'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_shipment record;
  v_rel record;
  v_net numeric(14,3);
  v_count int := 0;
  v_qty numeric(14,3) := 0;
BEGIN
  SELECT * INTO v_shipment FROM shipments WHERE id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'E-LOCK-404: الشحنة % غير موجودة', p_shipment_id;
  END IF;
  IF v_shipment.status IN ('cancelled','delivered') THEN
    RAISE EXCEPTION 'E-GUARD-3701: حالة الشحنة % لا تسمح بالتسليم', v_shipment.status;
  END IF;

  -- قلب الحالة أولاً: بوابة 3707 تسمح بالاستهلاك فقط على شحنة مسلَّمة
  UPDATE shipments SET status = 'delivered' WHERE id = p_shipment_id;

  FOR v_rel IN
    SELECT m.* FROM stock_movements m
     WHERE m.shipment_id = p_shipment_id AND m.role = 'release' AND m.state = 'posted'
     ORDER BY m.id
  LOOP
    SELECT COALESCE(SUM(r.qty),0) INTO v_net
      FROM stock_movements r
     WHERE r.reversal_target_id = v_rel.id AND r.state = 'posted';
    v_net := v_rel.qty - v_net;
    IF v_net > 0 THEN
      INSERT INTO stock_movements
        (shipment_id, decision_id, line_id, product_id, warehouse_id,
         role, reason, state, qty, consume_ref, committed_by)
      VALUES
        (p_shipment_id, v_rel.decision_id, v_rel.line_id, v_rel.product_id, v_rel.warehouse_id,
         'consume','consume_on_delivery','posted', v_net,
         'DLY-' || p_shipment_id || '-' || v_rel.id, p_actor);
      v_count := v_count + 1;
      v_qty := v_qty + v_net;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('shipment_id', p_shipment_id, 'status','delivered',
    'consume_count', v_count, 'consumed_qty', v_qty);
END $$;

-- ============ P0-01: عقد إلغاء الشحنة الذري ============
CREATE OR REPLACE FUNCTION fn_cancel_shipment(
  p_shipment_id bigint,
  p_actor text DEFAULT 'system'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_shipment record;
  v_line record;
  v_rel record;
  v_net numeric(14,3);
  v_remaining numeric(14,3);
  v_alloc numeric(14,3);
  v_reversed_lines int := 0;
  v_reversed_qty numeric(14,3) := 0;
  v_msg text;
BEGIN
  -- بوابة التجميد عند المدخل قبل فتح أي قفل → E-CXL-10
  BEGIN
    PERFORM fn_write_gate_check('shipments','UPDATE');
    PERFORM fn_write_gate_check('movements','INSERT');
  EXCEPTION WHEN raise_exception THEN
    RAISE EXCEPTION 'E-CXL-10: الإلغاء محجوب بالتجميد — %', SQLERRM;
  END;

  -- الترتيب الملزم: shipments ثم shipment_lines (تصاعدياً) ثم decisions ثم stock_movements
  SELECT * INTO v_shipment FROM shipments WHERE id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'E-CXL-01: الشحنة % غير موجودة (E-LOCK-404)', p_shipment_id;
  END IF;

  PERFORM 1 FROM shipment_lines
   WHERE shipment_id = p_shipment_id ORDER BY id FOR UPDATE;

  PERFORM 1 FROM decisions d
   WHERE d.id IN (SELECT sl.decision_id FROM shipment_lines sl
                   WHERE sl.shipment_id = p_shipment_id AND sl.decision_id IS NOT NULL)
   ORDER BY d.id FOR UPDATE;

  PERFORM 1 FROM stock_movements m
   WHERE m.shipment_id = p_shipment_id ORDER BY id FOR UPDATE;

  -- فحص الحالة بعد القفل
  IF v_shipment.status IN ('cancelled','delivered') THEN
    RAISE EXCEPTION 'E-CXL-02: حالة الشحنة % لا تسمح بالإلغاء', v_shipment.status;
  END IF;

  -- E-CXL-03: قرار السطر مفقود أو غير متسق مع طلب سطر الطلب
  PERFORM 1 FROM shipment_lines sl
   WHERE sl.shipment_id = p_shipment_id
     AND sl.decision_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM decisions d
        WHERE d.id = sl.decision_id
          AND d.request_id = (SELECT rl.request_id FROM request_lines rl WHERE rl.id = sl.request_line_id)
     );
  IF FOUND THEN
    RAISE EXCEPTION 'E-CXL-03: قرار سطر غير متسق مع طلب سطر الطلب';
  END IF;

  -- E-CXL-04: انضباط مصدر الكمية — أسطر العملية الحالية فقط
  PERFORM 1 FROM stock_movements m
   WHERE m.line_id IN (SELECT id FROM shipment_lines WHERE shipment_id = p_shipment_id)
     AND m.shipment_id IS DISTINCT FROM p_shipment_id;
  IF FOUND THEN
    RAISE EXCEPTION 'E-CXL-04: حركات مرتبطة بأسطر العملية من شحنة أخرى — خرق مصدر الكمية';
  END IF;

  -- الخطوة الملزمة أولاً: قلب الحالة قبل أي حركة عكس (تحقيق E-GUARD-3503 ذاتياً)
  UPDATE shipments SET status = 'cancelled' WHERE id = p_shipment_id;

  -- العكس الكامل للصافي المُحرَّر (D-REV-1): لكل سطر، الصافي = تحرير − عكس
  FOR v_line IN SELECT * FROM shipment_lines WHERE shipment_id = p_shipment_id ORDER BY id LOOP
    SELECT COALESCE(SUM(CASE WHEN role = 'release' THEN qty
                             WHEN role = 'reversal' THEN -qty
                             ELSE 0 END), 0)
      INTO v_net
      FROM stock_movements
     WHERE line_id = v_line.id AND state = 'posted';
    v_remaining := v_net;

    IF v_remaining > 0 THEN
      -- تخصيص العكس على تحريرات السطر غير المعكوسة بعد (تصاعدياً)
      FOR v_rel IN
        SELECT m.* FROM stock_movements m
         WHERE m.line_id = v_line.id AND m.role = 'release' AND m.state = 'posted'
           AND NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reversal_target_id = m.id)
         ORDER BY m.id
      LOOP
        EXIT WHEN v_remaining <= 0;
        v_alloc := LEAST(v_remaining, v_rel.qty);
        BEGIN
          INSERT INTO stock_movements
            (shipment_id, decision_id, line_id, product_id, warehouse_id,
             role, reason, state, qty, reversal_target_id, committed_by)
          VALUES
            (p_shipment_id, v_line.decision_id, v_line.id, v_line.product_id, v_shipment.warehouse_id,
             'reversal','cancel_shipment','posted', v_alloc, v_rel.id, p_actor);
          v_remaining := v_remaining - v_alloc;
          v_reversed_lines := v_reversed_lines + 1;
          v_reversed_qty := v_reversed_qty + v_alloc;
        EXCEPTION
          WHEN unique_violation THEN
            RAISE EXCEPTION 'E-CXL-09: ازدواج عكس على الهدف %', v_rel.id;
          WHEN raise_exception THEN
            v_msg := SQLERRM;
            IF v_msg LIKE 'E-GUARD-3621%' THEN
              RAISE EXCEPTION 'E-CXL-05: %', v_msg;
            ELSIF v_msg LIKE 'E-GUARD-3622%' THEN
              RAISE EXCEPTION 'E-CXL-06: %', v_msg;
            ELSIF v_msg LIKE 'E-GUARD-3623%' THEN
              RAISE EXCEPTION 'E-CXL-07: %', v_msg;
            ELSIF v_msg LIKE 'E-GUARD-3624%' THEN
              RAISE EXCEPTION 'E-CXL-08: %', v_msg;
            ELSE
              RAISE;
            END IF;
        END;
      END LOOP;

      IF v_remaining > 0 THEN
        RAISE EXCEPTION 'E-CXL-09: استنفدت طاقة العكس للسطر % — المتبقي % (قيد العكس الواحد لكل هدف)',
          v_line.id, v_remaining;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'shipment_id', p_shipment_id,
    'status', 'cancelled',
    'lines_reversed', v_reversed_lines,
    'qty_reversed', v_reversed_qty,
    'actor', p_actor
  );
END $$;
