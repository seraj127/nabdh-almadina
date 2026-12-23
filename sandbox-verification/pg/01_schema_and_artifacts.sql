-- ============================================================================
-- v5.11 Sandbox Verification — PostgreSQL side
-- إعادة بناء وفق العقود الموثقة في سجل الجلسة (P0-01..P0-07 + P1-01..P1-08)
-- ليست النصوص الحرفية لـ v5.11 (انضغطت خارج السياق القابل للاسترجاع) —
-- الهدف: إثبات الآليات المعلنة في محرك PostgreSQL حقيقي (17.12).
-- المحرك: PostgreSQL 17.12 (Zonky embedded) — منفذ 5433 — schema: vp
-- ============================================================================

DROP SCHEMA IF EXISTS vp CASCADE;
CREATE SCHEMA vp;

-- ── المجال الأساسي (مرآة مختصرة لعقد v5.11) ─────────────────────────────────
CREATE TABLE vp.orders (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  total_qty numeric(12,3) NOT NULL CHECK (total_qty > 0)
);

CREATE TABLE vp.shipments (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id     bigint NOT NULL REFERENCES vp.orders(id),
  status       text   NOT NULL
    CHECK (status IN ('created','picked_up','in_transit','out_for_delivery',
                      'delivered','failed','returned','cancelled')),
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vp.shipment_lines (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id bigint NOT NULL REFERENCES vp.shipments(id),
  line_no     int    NOT NULL,
  qty         numeric(12,3) NOT NULL CHECK (qty > 0),
  CONSTRAINT uq_shipment_line_no UNIQUE (shipment_id, line_no)
);

CREATE TABLE vp.shipment_decisions (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id bigint NOT NULL REFERENCES vp.shipments(id),
  kind        text   NOT NULL CHECK (kind IN ('cancel','return')),
  state       text   NOT NULL DEFAULT 'posted' CHECK (state IN ('draft','posted')),
  qty         numeric(12,3) NOT NULL CHECK (qty > 0),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vp.stock_movements (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id        bigint NOT NULL REFERENCES vp.shipments(id),
  line_id            bigint REFERENCES vp.shipment_lines(id),
  decision_id        bigint REFERENCES vp.shipment_decisions(id),
  direction          text   NOT NULL CHECK (direction IN ('release','reversal','consume')),
  reason             text   NOT NULL,
  state              text   NOT NULL CHECK (state IN ('draft','posted')),
  qty                numeric(12,3) NOT NULL CHECK (qty > 0),
  correction_group   text,
  reversal_target_id bigint REFERENCES vp.stock_movements(id),
  consume_target_id  bigint REFERENCES vp.stock_movements(id),
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- ── الفهارس الداعمة + قيدا الفردانية الجزئيان (P1-08 + منع الاحتساب المزدوج) ──
CREATE UNIQUE INDEX uq_mov_reversal_target ON vp.stock_movements (reversal_target_id)
  WHERE reversal_target_id IS NOT NULL;
CREATE UNIQUE INDEX uq_mov_consume_once ON vp.stock_movements (consume_target_id)
  WHERE consume_target_id IS NOT NULL;
CREATE INDEX idx_mov_line_reason_state     ON vp.stock_movements (line_id, reason, state);
CREATE INDEX idx_mov_decision_reason_state ON vp.stock_movements (decision_id, reason, state);

-- ════════════════════════════════════════════════════════════════════════════
-- P0-06: سياسة NEW.state — posted إلزامياً لكل (اتجاه × سبب)
-- أكواد: E-GUARD-3523 (زوج بلا سياسة) / E-GUARD-3705 (حالة مخالفة)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE vp.movement_state_policy (
  direction      text NOT NULL,
  reason         text NOT NULL,
  required_state text NOT NULL DEFAULT 'posted',
  PRIMARY KEY (direction, reason)
);
INSERT INTO vp.movement_state_policy (direction, reason) VALUES
  ('release',  'cancel'),
  ('release',  'return'),
  ('reversal', 'correction'),
  ('consume',  'shipment'),
  ('consume',  'writeoff');

CREATE FUNCTION vp.smtg_movement_state_policy_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE v_required text;
BEGIN
  SELECT p.required_state INTO v_required
  FROM vp.movement_state_policy p
  WHERE p.direction = NEW.direction AND p.reason = NEW.reason;
  IF v_required IS NULL THEN
    RAISE EXCEPTION 'E-GUARD-3523: no state policy for direction=% reason=%', NEW.direction, NEW.reason;
  END IF;
  IF NEW.state IS DISTINCT FROM v_required THEN
    RAISE EXCEPTION 'E-GUARD-3705: state must be % for direction=% reason=% (got %)',
      v_required, NEW.direction, NEW.reason, NEW.state;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_movement_state_policy
  BEFORE INSERT OR UPDATE ON vp.stock_movements
  FOR EACH ROW EXECUTE FUNCTION vp.smtg_movement_state_policy_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- بوابة الإدراج (P1-08: 3701..3706) + E-GUARD-3503/3504 + سلسلة consume
-- + فحص نطاق العكس 3624 + العكس الكامل D-REV-1 (3520)
-- ترتيب الفحص: الوجود أولاً ثم الحالة (إصلاح تسرب NULL)
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION vp.smtg_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_status text;
  v_tgt vp.stock_movements;
  v_reversed_so_far numeric(12,3);
  v_remainder numeric(12,3);
BEGIN
  -- (1) الوجود أولاً
  SELECT s.status INTO v_status FROM vp.shipments s WHERE s.id = NEW.shipment_id;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'E-GUARD-3701: movement references unknown shipment %', NEW.shipment_id;
  END IF;

  -- (2) الانتماء ثم الحالة
  IF NEW.line_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM vp.shipment_lines l
       WHERE l.id = NEW.line_id AND l.shipment_id = NEW.shipment_id) THEN
    RAISE EXCEPTION 'E-GUARD-3706: line % does not belong to shipment %', NEW.line_id, NEW.shipment_id;
  END IF;

  -- (3) بوابات حالة الشحنة
  IF v_status = 'cancelled' THEN
    -- الاستثناء الوحيد: حركات دورة الإغلاق الخاصة بقرار الإلغاء المعلن للشحنة نفسها
    IF NEW.decision_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM vp.shipment_decisions d
         WHERE d.id = NEW.decision_id AND d.shipment_id = NEW.shipment_id
           AND d.kind = 'cancel' AND d.state = 'posted') THEN
      RAISE EXCEPTION 'E-GUARD-3503: shipment % is cancelled — only its posted cancel-cycle movements may be written', NEW.shipment_id;
    END IF;
  ELSIF v_status IN ('delivered','returned') THEN
    IF NEW.direction = 'reversal' THEN
      NULL; -- عكس التصحيح/الإرجاع مسموح
    ELSIF NEW.direction = 'release' AND NEW.reason = 'return' THEN
      NULL; -- D-RTN-1: إعادة الإتاحة بعد الإرجاع مسموحة
    ELSE
      RAISE EXCEPTION 'E-GUARD-3602: terminal state % forbids direction=% reason=%', v_status, NEW.direction, NEW.reason;
    END IF;
  END IF;

  -- (4) سلسلة consume_on_delivery (P1-08: 3703/3704 + uq_mov_consume_once)
  IF NEW.direction = 'consume' THEN
    IF NEW.consume_target_id IS NULL THEN
      RAISE EXCEPTION 'E-GUARD-3703: consume movement requires consume_target_id';
    END IF;
    SELECT * INTO v_tgt FROM vp.stock_movements t WHERE t.id = NEW.consume_target_id;
    IF NOT FOUND OR v_tgt.direction <> 'release' OR v_tgt.state <> 'posted' THEN
      RAISE EXCEPTION 'E-GUARD-3704: consume target % is not a posted release', NEW.consume_target_id;
    END IF;
  END IF;

  -- (5) العكس: نطاق 3624 + كامل D-REV-1 (3520)
  IF NEW.direction = 'reversal' THEN
    IF NEW.reversal_target_id IS NULL THEN
      RAISE EXCEPTION 'E-GUARD-3613: reversal requires reversal_target_id';
    END IF;
    SELECT * INTO v_tgt FROM vp.stock_movements t WHERE t.id = NEW.reversal_target_id;
    IF NOT FOUND OR v_tgt.direction <> 'release' OR v_tgt.state <> 'posted' THEN
      RAISE EXCEPTION 'E-GUARD-3614: reversal target % is not a posted release', NEW.reversal_target_id;
    END IF;
    SELECT COALESCE(SUM(m.qty), 0) INTO v_reversed_so_far
    FROM vp.stock_movements m WHERE m.reversal_target_id = NEW.reversal_target_id;
    v_remainder := v_tgt.qty - v_reversed_so_far;
    IF NEW.qty > v_remainder THEN
      RAISE EXCEPTION 'E-GUARD-3624: reversal % exceeds un-reversed remainder % of target %', NEW.qty, v_remainder, NEW.reversal_target_id;
    END IF;
    IF NEW.qty <> v_remainder THEN
      RAISE EXCEPTION 'E-GUARD-3520: reversal must be FULL (D-REV-1): expected %, got %', v_remainder, NEW.qty;
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER trg_insert_guard
  BEFORE INSERT ON vp.stock_movements
  FOR EACH ROW EXECUTE FUNCTION vp.smtg_insert_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- P0-05: السقوف التراكمية الثلاثة لـ accepted_qty (بالصافي وفق D-REV-1)
-- 3621 سقف القرار / 3622 سقف الطلب / 3623 سقف السطر
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION vp.smtg_release_ceiling_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_cap  numeric(12,3);
  v_net  numeric(12,3);
  v_new  numeric(12,3);
BEGIN
  IF NEW.direction <> 'release' THEN RETURN NEW; END IF; -- العكس يخفض الصافي لا يرفعه

  -- 3623: سقف السطر
  IF NEW.line_id IS NOT NULL THEN
    SELECT qty INTO v_cap FROM vp.shipment_lines WHERE id = NEW.line_id;
    SELECT COALESCE(SUM(CASE WHEN m.direction='release'  THEN m.qty ELSE 0 END)
                  - SUM(CASE WHEN m.direction='reversal' THEN m.qty ELSE 0 END), 0)
      INTO v_net
    FROM vp.stock_movements m
    WHERE m.line_id = NEW.line_id AND m.state='posted' AND m.id <> NEW.id;
    v_new := v_net + NEW.qty;
    IF v_new > v_cap THEN
      RAISE EXCEPTION 'E-GUARD-3623: line % ceiling exceeded: net % + % > %', NEW.line_id, v_net, NEW.qty, v_cap;
    END IF;
  END IF;

  -- 3621: سقف القرار — العكس يُسند إلى قرار الإتاحة المُعكوسة عبر هدفه
  -- (اكتشاف التحقق الفعلي: العكس بلا قرار خاص؛ إسناده عبر reversal_target_id)
  IF NEW.decision_id IS NOT NULL THEN
    SELECT qty INTO v_cap FROM vp.shipment_decisions WHERE id = NEW.decision_id;
    SELECT COALESCE(SUM(CASE WHEN m.direction='release'  THEN m.qty ELSE 0 END)
                  - SUM(CASE WHEN m.direction='reversal' THEN m.qty ELSE 0 END), 0)
      INTO v_net
    FROM vp.stock_movements m
    WHERE m.state='posted' AND m.id <> NEW.id
      AND ( (m.direction='release' AND m.decision_id = NEW.decision_id)
         OR (m.direction='reversal' AND EXISTS (
               SELECT 1 FROM vp.stock_movements t
               WHERE t.id = m.reversal_target_id AND t.decision_id = NEW.decision_id)) );
    v_new := v_net + NEW.qty;
    IF v_new > v_cap THEN
      RAISE EXCEPTION 'E-GUARD-3621: decision % ceiling exceeded: net % + % > %', NEW.decision_id, v_net, NEW.qty, v_cap;
    END IF;
  END IF;

  -- 3622: سقف الطلب (عبر كل شحنات الطلب)
  SELECT o.total_qty INTO v_cap
  FROM vp.orders o
  JOIN vp.shipments s ON s.order_id = o.id
  WHERE s.id = NEW.shipment_id;
  SELECT COALESCE(SUM(CASE WHEN m.direction='release'  THEN m.qty ELSE 0 END)
                - SUM(CASE WHEN m.direction='reversal' THEN m.qty ELSE 0 END), 0)
    INTO v_net
  FROM vp.stock_movements m
  WHERE m.state='posted' AND m.id <> NEW.id
    AND m.shipment_id IN (SELECT s2.id FROM vp.shipments s2
                          WHERE s2.order_id = (SELECT s3.order_id FROM vp.shipments s3 WHERE s3.id = NEW.shipment_id));
  v_new := v_net + NEW.qty;
  IF v_new > v_cap THEN
    RAISE EXCEPTION 'E-GUARD-3622: order ceiling exceeded: net % + % > %', v_net, NEW.qty, v_cap;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER trg_release_ceiling
  BEFORE INSERT OR UPDATE ON vp.stock_movements
  FOR EACH ROW EXECUTE FUNCTION vp.smtg_release_ceiling_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- P0-01: fn_cancel_shipment — العقد الذري الكامل
-- قفل shipments → shipment_lines (تصاعدياً) → القرارات → الحركات؛
-- فحص استباقي بلا قفل ثم بوابات بعد القفل؛ قرار عند D-QTY-3؛
-- قلب الحالة إلى cancelled قبل حركات التحرير (E-GUARD-3503 ذاتياً)؛
-- مصدر الكمية = الأسطر غير المفرجة فقط؛ صافي سابق D-REV-1؛
-- النجاح = اكتمال الدورة لا إنشاء القرار؛ SECURITY INVOKER عمداً.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION vp.fn_cancel_shipment(p_shipment_id bigint)
RETURNS numeric(12,3)
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_status     text;
  v_total      numeric(12,3);
  v_net_prior  numeric(12,3);
  v_expected   numeric(12,3);
  v_decision_id bigint;
  v_open       numeric(12,3);
BEGIN
  -- فحص استباقي بلا قفل (فشل سريع)
  SELECT s.status INTO v_status FROM vp.shipments s WHERE s.id = p_shipment_id;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'E-CXL-04: shipment % not found', p_shipment_id;
  END IF;
  IF v_status = 'cancelled' THEN
    RAISE EXCEPTION 'E-CXL-05: shipment % already cancelled', p_shipment_id;
  END IF;
  IF v_status IN ('delivered','returned') THEN
    RAISE EXCEPTION 'E-CXL-06: terminal state %', v_status;
  END IF;

  -- سلسلة الأقفال: shipments → lines (تصاعدياً) → القرارات → الحركات (D-LOCK-1..4)
  SELECT s.status INTO v_status FROM vp.shipments s WHERE s.id = p_shipment_id FOR UPDATE;
  PERFORM 1 FROM vp.shipment_lines l WHERE l.shipment_id = p_shipment_id ORDER BY l.id FOR UPDATE;
  PERFORM 1 FROM vp.shipment_decisions d WHERE d.shipment_id = p_shipment_id ORDER BY d.id FOR UPDATE;
  PERFORM 1 FROM vp.stock_movements m WHERE m.shipment_id = p_shipment_id ORDER BY m.id FOR UPDATE;

  -- بوابات الحالة بعد القفل (الفصيحة)
  IF v_status = 'cancelled' THEN
    RAISE EXCEPTION 'E-GUARD-3502: shipment % cancelled (detected under lock)', p_shipment_id;
  END IF;
  IF v_status IN ('delivered','returned') THEN
    RAISE EXCEPTION 'E-GUARD-3504: terminal state % (detected under lock)', v_status;
  END IF;

  SELECT COALESCE(SUM(l.qty), 0) INTO v_total
  FROM vp.shipment_lines l WHERE l.shipment_id = p_shipment_id;
  IF v_total = 0 THEN
    RAISE EXCEPTION 'E-CXL-07: shipment % has no lines', p_shipment_id;
  END IF;

  -- صافي سابق وفق D-REV-1 (تحرير − عكس؛ uq_mov_reversal_target يمنع الاحتساب المزدوج)
  SELECT COALESCE(SUM(CASE WHEN m.direction='release'  THEN m.qty ELSE 0 END)
                - SUM(CASE WHEN m.direction='reversal' THEN m.qty ELSE 0 END), 0)
    INTO v_net_prior
  FROM vp.stock_movements m
  WHERE m.shipment_id = p_shipment_id AND m.state = 'posted';

  v_expected := v_total - v_net_prior;
  IF v_expected <= 0 THEN
    RAISE EXCEPTION 'E-CXL-07: nothing remains to release for shipment %', p_shipment_id;
  END IF;

  -- نقطة تسلسل D-QTY-3: القرار قبل قلب الحالة (العلامة التي تثق بها بوابة الإدراج)
  INSERT INTO vp.shipment_decisions (shipment_id, kind, state, qty)
  VALUES (p_shipment_id, 'cancel', 'posted', v_expected)
  RETURNING id INTO v_decision_id;

  -- الترتيب الحاسم (P0-01): قلب الحالة قبل حركات التحرير —
  -- فيغدو E-GUARD-3503 مفروضاً ذاتياً على أي كاتب آخر.
  UPDATE vp.shipments SET status = 'cancelled', cancelled_at = now() WHERE id = p_shipment_id;

  -- حركات التحرير: بقايا كل سطر غير المفرجة في هذه العملية فقط
  INSERT INTO vp.stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty)
  SELECT p_shipment_id, l.id, v_decision_id, 'release', 'cancel', 'posted',
         l.qty - COALESCE(ln.net, 0)
  FROM vp.shipment_lines l
  LEFT JOIN (
    SELECT m.line_id AS lid,
           SUM(CASE WHEN m.direction='release'  THEN m.qty ELSE 0 END)
         - SUM(CASE WHEN m.direction='reversal' THEN m.qty ELSE 0 END) AS net
    FROM vp.stock_movements m
    WHERE m.state = 'posted' AND m.line_id IS NOT NULL
    GROUP BY m.line_id
  ) ln ON ln.lid = l.id
  WHERE l.shipment_id = p_shipment_id
    AND l.qty - COALESCE(ln.net, 0) > 0;

  -- تعريف النجاح = اكتمال الدورة (لا إنشاء القرار)
  SELECT COALESCE(SUM(CASE WHEN m.direction='release'  THEN m.qty ELSE 0 END)
                - SUM(CASE WHEN m.direction='reversal' THEN m.qty ELSE 0 END), 0)
    INTO v_open
  FROM vp.stock_movements m
  WHERE m.shipment_id = p_shipment_id AND m.state = 'posted';
  IF v_open <> v_total THEN
    RAISE EXCEPTION 'E-CXL-08: cycle incomplete for shipment %: remaining % of %',
      p_shipment_id, v_total - v_open, v_total;
  END IF;

  RETURN v_expected;
END $$;

-- ════════════════════════════════════════════════════════════════════════════
-- P1-03: ثبات الحركة بعد الالتزام (UPDATE وDELETE معاً — INSERT وحده لا يكفي)
-- E-MOV-IMM-01 (تحديث) / E-MOV-IMM-02 (حذف)
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION vp.smtg_movement_immutability_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state = 'posted' THEN
      RAISE EXCEPTION 'E-MOV-IMM-01: posted movement % is immutable (UPDATE)', OLD.id;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'posted' THEN
    RAISE EXCEPTION 'E-MOV-IMM-02: posted movement % is immutable (DELETE)', OLD.id;
  END IF;
  RETURN OLD;
END $$;

CREATE TRIGGER trg_movement_immutable
  BEFORE UPDATE OR DELETE ON vp.stock_movements
  FOR EACH ROW EXECUTE FUNCTION vp.smtg_movement_immutability_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- P1-03: فحص زوج التصحيح عند الالتزام المؤجل (مجموعة الخصائص 3530..3544)
-- القيد CONSTRAINT TRIGGER DEFERRABLE INITIALLY DEFERRED — يُقيَّم عند COMMIT
-- ملاحظة إعلانية: عدّ الخصائص هنا هو الجزء القابل للاستعادة من العقد؛
-- الآلية المُثبتة فعلياً هي التقييم المؤجل عند الالتزام والإفشال الجماعي.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION vp.smg_correction_pair_commit_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_grp text;
  v_rev vp.stock_movements;
  v_rel vp.stock_movements;
  v_members int;
BEGIN
  v_grp := NEW.correction_group;
  IF v_grp IS NULL THEN RETURN NEW; END IF;

  SELECT COUNT(*) INTO v_members
  FROM vp.stock_movements m WHERE m.correction_group = v_grp;

  SELECT * INTO v_rev FROM vp.stock_movements m
  WHERE m.correction_group = v_grp AND m.direction = 'reversal'
  ORDER BY m.id DESC LIMIT 1;
  SELECT * INTO v_rel FROM vp.stock_movements m
  WHERE m.correction_group = v_grp AND m.direction = 'release'
  ORDER BY m.id DESC LIMIT 1;

  -- P3530: رجل العكس موجودة عند الالتزام
  IF v_rev.id IS NULL THEN
    RAISE EXCEPTION 'E-GUARD-3530: correction group % missing reversal leg at commit', v_grp;
  END IF;
  -- P3531: رجل إعادة الإتاحة موجودة عند الالتزام
  IF v_rel.id IS NULL THEN
    RAISE EXCEPTION 'E-GUARD-3531: correction group % missing re-release leg at commit', v_grp;
  END IF;
  -- P3532: السطر نفسه
  IF v_rev.line_id IS DISTINCT FROM v_rel.line_id THEN
    RAISE EXCEPTION 'E-GUARD-3532: correction group % legs on different lines', v_grp;
  END IF;
  -- P3533: الشحنة نفسها
  IF v_rev.shipment_id IS DISTINCT FROM v_rel.shipment_id THEN
    RAISE EXCEPTION 'E-GUARD-3533: correction group % legs on different shipments', v_grp;
  END IF;
  -- P3535: العكس كامل وفق D-REV-1 (كمية العكس = كمية الهدف)
  IF v_rev.qty <> (SELECT t.qty FROM vp.stock_movements t WHERE t.id = v_rev.reversal_target_id) THEN
    RAISE EXCEPTION 'E-GUARD-3535: correction group % reversal is not FULL (D-REV-1)', v_grp;
  END IF;
  -- P3536: تعادل الكميتين بين الرجلين
  IF v_rev.qty <> v_rel.qty THEN
    RAISE EXCEPTION 'E-GUARD-3536: correction group % legs qty mismatch', v_grp;
  END IF;
  -- P3537: الرجلان معلنتان
  IF v_rev.state <> 'posted' OR v_rel.state <> 'posted' THEN
    RAISE EXCEPTION 'E-GUARD-3537: correction group % legs must both be posted', v_grp;
  END IF;
  -- P3538: العكس يشير إلى إتاحة أصلية
  IF v_rev.reversal_target_id IS NULL OR
     NOT EXISTS (SELECT 1 FROM vp.stock_movements t
                 WHERE t.id = v_rev.reversal_target_id AND t.direction='release') THEN
    RAISE EXCEPTION 'E-GUARD-3538: correction group % reversal target invalid', v_grp;
  END IF;
  -- P3542: المجموعة زوج واحد تماماً (عضوان)
  IF v_members <> 2 THEN
    RAISE EXCEPTION 'E-GUARD-3542: correction group % has % members — pair must be exactly 2', v_grp, v_members;
  END IF;

  RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER trg_correction_pair_commit
  AFTER INSERT ON vp.stock_movements
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION vp.smg_correction_pair_commit_check();

-- ════════════════════════════════════════════════════════════════════════════
-- P1-04: v_correction_group_audit — نص موحد يعمل حرفياً بالمحركين
-- (بلا FILTER / بلا LATERAL) يكشف العشرة أضعاف وعدم اكتمال الأزواج
-- ════════════════════════════════════════════════════════════════════════════
CREATE VIEW vp.v_correction_group_audit AS
SELECT
  m.correction_group,
  COUNT(*)                                                        AS members,
  SUM(CASE WHEN m.direction = 'reversal' THEN 1   ELSE 0 END)     AS reversal_legs,
  SUM(CASE WHEN m.direction = 'release'  THEN 1   ELSE 0 END)     AS rerelease_legs,
  SUM(CASE WHEN m.direction = 'reversal' THEN m.qty ELSE 0 END)   AS reversed_qty,
  SUM(CASE WHEN m.direction = 'release'  THEN m.qty ELSE 0 END)   AS rereleased_qty,
  CASE
    WHEN COUNT(*) >= 10 THEN 'ten_fold_suspect'
    WHEN COUNT(*) <> 2  THEN 'incomplete_pair'
    WHEN SUM(CASE WHEN m.direction='reversal' THEN m.qty ELSE 0 END)
      <> SUM(CASE WHEN m.direction='release' THEN m.qty ELSE 0 END) THEN 'qty_mismatch'
    ELSE 'healthy'
  END AS verdict
FROM vp.stock_movements m
WHERE m.correction_group IS NOT NULL
GROUP BY m.correction_group;

-- ════════════════════════════════════════════════════════════════════════════
-- P0-07: بوابة الكتابة Fail Closed
-- E-FRZ-01 (NULL) / E-FRZ-02 (نطاق غير معرف أو متقاعد) / E-FRZ-03 (مجمد)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE vp.integrity_freeze_scopes (
  scope text PRIMARY KEY
);
INSERT INTO vp.integrity_freeze_scopes (scope) VALUES
  ('master_data'), ('inventory'), ('pricing'),
  ('orders'), ('payments'), ('audit_trail');

CREATE TABLE vp.integrity_freeze_flags (
  scope     text PRIMARY KEY REFERENCES vp.integrity_freeze_scopes(scope),
  frozen    boolean NOT NULL DEFAULT false,
  reason    text,
  frozen_by text,
  frozen_at timestamptz
);

CREATE FUNCTION vp.fn_write_gate(p_scope text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_scope IS NULL THEN
    RAISE EXCEPTION 'E-FRZ-01: NULL scope refused (fail closed)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vp.integrity_freeze_scopes s WHERE s.scope = p_scope) THEN
    RAISE EXCEPTION 'E-FRZ-02: unknown or retired scope "%" (fail closed)', p_scope;
  END IF;
  IF EXISTS (SELECT 1 FROM vp.integrity_freeze_flags f
             WHERE f.scope = p_scope AND f.frozen = true) THEN
    RAISE EXCEPTION 'E-FRZ-03: scope "%" is frozen (fail closed)', p_scope;
  END IF;
END $$;

-- بوابة تطبيقية نموذجية: جدول المخزون خاضع لنطاق inventory
CREATE TABLE vp.inventory_rows (
  id  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku text NOT NULL,
  qty numeric(12,3) NOT NULL DEFAULT 0
);
CREATE FUNCTION vp.smtg_write_gate_inventory() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM vp.fn_write_gate('inventory');
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER trg_write_gate_inventory
  BEFORE INSERT OR UPDATE OR DELETE ON vp.inventory_rows
  FOR EACH ROW EXECUTE FUNCTION vp.smtg_write_gate_inventory();

-- ════════════════════════════════════════════════════════════════════════════
-- P1-01: سجل الأعمدة الصحيحة r_imm_columns (12 صفاً) + الحارس المركزي
-- E-RIMM-01 (تحديث) / E-RIMM-02 (حذف)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE vp.r_imm_columns (
  engine        text NOT NULL,
  table_name    text NOT NULL,
  column_name   text NOT NULL,
  reason        text NOT NULL,
  enforcement   text NOT NULL,
  update_policy text NOT NULL,
  delete_policy text NOT NULL,
  rebind_policy text NOT NULL,
  test_ref      text,
  PRIMARY KEY (engine, table_name, column_name)
);
INSERT INTO vp.r_imm_columns
  (engine, table_name, column_name, reason, enforcement, update_policy, delete_policy, rebind_policy, test_ref) VALUES
  ('postgresql','stock_movements','id',                'identity anchor','trigger','forbidden','forbidden','n/a','V-RIMM-01'),
  ('postgresql','stock_movements','shipment_id',       'cycle ownership','trigger','forbidden','forbidden','n/a','V-RIMM-02'),
  ('postgresql','stock_movements','line_id',           'line correspondence','trigger','forbidden','forbidden','n/a','V-RIMM-03'),
  ('postgresql','stock_movements','direction',         'D-RTN-1 semantics','trigger','forbidden','forbidden','n/a','V-RIMM-04'),
  ('postgresql','stock_movements','reason',            'audit trail','trigger','forbidden','forbidden','n/a','V-RIMM-05'),
  ('postgresql','stock_movements','qty',               'net math D-REV-1','trigger+ceiling','forbidden','forbidden','n/a','V-RIMM-06'),
  ('postgresql','stock_movements','reversal_target_id','double-count guard','trigger+uq','forbidden','forbidden','n/a','V-RIMM-07'),
  ('postgresql','stock_movements','consume_target_id', 'consume chain','trigger+uq','forbidden','forbidden','n/a','V-RIMM-08'),
  ('postgresql','stock_movements','created_at',        'temporal audit','trigger','forbidden','forbidden','n/a','V-RIMM-09'),
  ('postgresql','shipment_decisions','id',             'identity anchor','trigger','forbidden','forbidden','n/a','V-RIMM-10'),
  ('postgresql','shipment_decisions','shipment_id',    'cycle ownership','trigger','forbidden','forbidden','n/a','V-RIMM-11'),
  ('postgresql','shipment_decisions','qty',            'D-QTY-3 ceiling','trigger+ceiling','forbidden','forbidden','n/a','V-RIMM-12');

CREATE FUNCTION vp.smtg_r_imm_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE v_bad text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'E-RIMM-02: registered columns of %.% are delete-protected (row %)',
      TG_TABLE_SCHEMA, TG_TABLE_NAME, OLD.id;
  END IF;
  SELECT string_agg(x.col, ', ') INTO v_bad
  FROM vp.r_imm_columns r
  CROSS JOIN LATERAL (
    SELECT r.column_name AS col
    WHERE r.engine = 'postgresql'
      AND r.table_name = TG_TABLE_NAME
      AND to_jsonb(OLD) ->> r.column_name IS DISTINCT FROM to_jsonb(NEW) ->> r.column_name
  ) x(col);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'E-RIMM-01: immutable columns changed: % (table %)', v_bad, TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_r_imm_movements
  BEFORE UPDATE OR DELETE ON vp.stock_movements
  FOR EACH ROW EXECUTE FUNCTION vp.smtg_r_imm_guard();
CREATE TRIGGER trg_r_imm_decisions
  BEFORE UPDATE OR DELETE ON vp.shipment_decisions
  FOR EACH ROW EXECUTE FUNCTION vp.smtg_r_imm_guard();

-- دفاع ثانٍ (PG فقط، معلن): لا صلاحية UPDATE لأي دور عام على الجداول المسجلة أعمدتها
REVOKE UPDATE ON vp.stock_movements FROM PUBLIC;
REVOKE UPDATE ON vp.shipment_decisions FROM PUBLIC;

-- ════════════════════════════════════════════════════════════════════════════
-- P0-02: v_derived_sequences — بصمة التعريف عبر pg_sequence
-- last_value مستبعدة عمداً عن بصمة التعريف
-- ════════════════════════════════════════════════════════════════════════════
CREATE VIEW vp.v_derived_sequences AS
SELECT
  current_database()              AS catalog,
  n.nspname                       AS schema_name,
  c.relname                       AS seq_name,
  s.seqtypid::regtype::text       AS seq_type,
  s.seqstart, s.seqmin, s.seqmax, s.seqincrement, s.seqcycle, s.seqcache,
  md5(concat_ws('|',
    s.seqtypid::text, s.seqstart::text, s.seqmin::text, s.seqmax::text,
    s.seqincrement::text, s.seqcycle::text, s.seqcache::text)) AS def_fingerprint,
  false AS last_value_in_fingerprint
FROM pg_sequence s
JOIN pg_class c     ON c.oid = s.seqrelid
JOIN pg_namespace n ON n.oid = c.relnamespace;

-- ════════════════════════════════════════════════════════════════════════════
-- P0-04: v_fk_sets_reference — هوية سداسية + كاشف التباس → فشل صاخب CHK-FK-16
-- ════════════════════════════════════════════════════════════════════════════
CREATE VIEW vp.v_fk_sets_reference AS
SELECT
  current_database()          AS constraint_catalog,
  cn.nspname                  AS constraint_schema,
  con.conname                 AS constraint_name,
  current_database()          AS child_catalog,
  ct.nspname                  AS child_schema,
  child_tbl.relname           AS child_table,
  pt.nspname                  AS parent_schema,
  parent_tbl.relname          AS parent_table,
  con.oid::text               AS constraint_oid,
  (SELECT COUNT(*)
   FROM pg_constraint c2
   JOIN pg_class t2 ON t2.oid = c2.conrelid
   JOIN pg_namespace n2 ON n2.oid = t2.relnamespace
   WHERE c2.contype = 'f'
     AND c2.conname = con.conname
     AND n2.nspname = ct.nspname) > 1 AS identity_ambiguous,
  CASE WHEN (SELECT COUNT(*)
             FROM pg_constraint c2
             JOIN pg_class t2 ON t2.oid = c2.conrelid
             JOIN pg_namespace n2 ON n2.oid = t2.relnamespace
             WHERE c2.contype = 'f'
               AND c2.conname = con.conname
               AND n2.nspname = ct.nspname) > 1
       THEN 'child_identity_ambiguous' ELSE 'resolved' END AS identity_state
FROM pg_constraint con
JOIN pg_class child_tbl  ON child_tbl.oid  = con.conrelid
JOIN pg_namespace ct     ON ct.oid         = child_tbl.relnamespace
JOIN pg_class parent_tbl ON parent_tbl.oid = con.confrelid
JOIN pg_namespace pt     ON pt.oid         = parent_tbl.relnamespace
JOIN pg_namespace cn     ON cn.oid         = con.connamespace
WHERE con.contype = 'f';

CREATE FUNCTION vp.chk_fk_16() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v int;
BEGIN
  SELECT COUNT(*) INTO v FROM vp.v_fk_sets_reference WHERE identity_ambiguous;
  IF v > 0 THEN
    RAISE EXCEPTION 'CHK-FK-16: % foreign-key identities are ambiguous — routed to manifest_fk, no silent matching', v;
  END IF;
END $$;

-- ════════════════════════════════════════════════════════════════════════════
-- P1-05: D-IDENT-1 — ترميز بادئة الطول len:component (collision-safe)
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION vp.fn_uid_component(p text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT length(p)::text || ':' || p
$$;

CREATE FUNCTION vp.fn_uid_argsig(VARIADIC args text[]) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT string_agg(vp.fn_uid_component(a), '|') FROM unnest(args) AS a
$$;

-- فئات الكائنات الإدارية الـ14 (سجل الفئات الكامل)
CREATE TABLE vp.managed_object_categories (
  category text PRIMARY KEY
);
INSERT INTO vp.managed_object_categories (category) VALUES
  ('tables'),('columns'),('enums'),('domains'),('composite_types'),
  ('sequences'),('indexes'),('triggers'),('rls_policies'),
  ('functions'),('procedures'),('aggregates'),('window_functions'),
  ('security_properties');

CREATE VIEW vp.v_managed_objects AS
SELECT 'tables' AS category,
       n.nspname AS schema_name, c.relname AS object_name,
       vp.fn_uid_argsig('tables', n.nspname, c.relname) AS uid
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'vp' AND c.relkind = 'r'
UNION ALL
SELECT 'sequences', n.nspname, c.relname,
       vp.fn_uid_argsig('sequences', n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'vp' AND c.relkind = 'S'
UNION ALL
SELECT 'indexes', n.nspname, c.relname,
       vp.fn_uid_argsig('indexes', n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'vp' AND c.relkind IN ('i','I')
UNION ALL
SELECT 'functions', n.nspname, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
       vp.fn_uid_argsig('functions', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'vp' AND p.prokind = 'f'
UNION ALL
SELECT 'procedures', n.nspname, p.proname,
       vp.fn_uid_argsig('procedures', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'vp' AND p.prokind = 'p'
UNION ALL
SELECT 'aggregates', n.nspname, p.proname,
       vp.fn_uid_argsig('aggregates', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'vp' AND p.prokind = 'a'
UNION ALL
SELECT 'triggers', n.nspname, t.tgname,
       vp.fn_uid_argsig('triggers', n.nspname, c.relname, t.tgname)
FROM pg_trigger t
JOIN pg_class c     ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'vp' AND NOT t.tgisinternal
UNION ALL
SELECT 'rls_policies', n.nspname, COALESCE(pol.polname, '(unnamed)'),
       vp.fn_uid_argsig('rls_policies', n.nspname, c.relname, COALESCE(pol.polname,'(unnamed)'))
FROM pg_policy pol
JOIN pg_class c     ON c.oid = pol.polrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'vp';

-- ════════════════════════════════════════════════════════════════════════════
-- P1-06: secdef_expected_grants — 7 INSERT حقيقية + فحص CHK-SEC-10
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE vp.secdef_expected_grants (
  routine_uid     text PRIMARY KEY,
  routine_schema  text NOT NULL,
  routine_name    text NOT NULL,
  owner_role      text NOT NULL,
  expected_grantee text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
INSERT INTO vp.secdef_expected_grants
  (routine_uid, routine_schema, routine_name, owner_role, expected_grantee) VALUES
  -- الأدلة بالصيغة الكنونية لـ pg_get_function_identity_arguments (بأسماء المعاملات)
  -- اكتشاف التحقق الفعلي: أي صيغة غير كنونية تمسكها CHK-SEC-10 فوراً (أمسكتها فعلاً)
  ('vp.fn_write_gate(p_scope text)',                'vp','fn_write_gate',                  'sandbox','app_writer'),
  ('vp.fn_cancel_shipment(p_shipment_id bigint)',   'vp','fn_cancel_shipment',             'sandbox','app_writer'),
  ('vp.fn_uid_component(p text)',                   'vp','fn_uid_component',               'sandbox','app_reader'),
  ('vp.fn_uid_argsig(VARIADIC args text[])',        'vp','fn_uid_argsig',                  'sandbox','app_reader'),
  ('vp.smtg_insert_guard()',                        'vp','smtg_insert_guard',              'sandbox','app_trigger'),
  ('vp.smtg_release_ceiling_guard()',               'vp','smtg_release_ceiling_guard',     'sandbox','app_trigger'),
  ('vp.smg_correction_pair_commit_check()',         'vp','smg_correction_pair_commit_check','sandbox','app_trigger');

CREATE VIEW vp.v_secdef_grant_drift AS
SELECT e.routine_uid, e.expected_grantee,
       p.oid AS proc_oid,
       CASE
         WHEN p.oid IS NULL THEN 'missing_routine'
         WHEN EXISTS (
           SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
           WHERE a.grantee = 0
              OR a.grantee = (SELECT oid FROM pg_roles WHERE rolname = e.expected_grantee)
         ) THEN 'granted'
         ELSE 'missing_grant'
       END AS grant_state
FROM vp.secdef_expected_grants e
LEFT JOIN pg_proc p
  ON  p.pronamespace = (SELECT oid FROM pg_namespace WHERE nspname = e.routine_schema)
  AND p.proname      = e.routine_name
  AND 'vp.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' = e.routine_uid; -- CHK-SEC-10: مطابقة حرفية لـ routine_uid

CREATE FUNCTION vp.chk_sec_10() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v int;
BEGIN
  SELECT COUNT(*) INTO v FROM vp.v_secdef_grant_drift WHERE grant_state <> 'granted';
  IF v > 0 THEN
    RAISE EXCEPTION 'CHK-SEC-10: % SECURITY DEFINER grant(s) drifted from expected registry', v;
  END IF;
END $$;

-- ════════════════════════════════════════════════════════════════════════════
-- P0-03: v_secdef_audit — WITH RECURSIVE بالاتجاه الصحيح member → roleid
-- نموذج عضوية P1-07: EXECUTE مباشر / INHERIT / NOINHERIT / SET ROLE / متعدد المستويات
-- متغير PG≥16: inherit_option على الحافة (PG16 أضافها إلى pg_auth_members)
-- ════════════════════════════════════════════════════════════════════════════
CREATE VIEW vp.v_secdef_audit AS
WITH RECURSIVE membership AS (
  SELECT m.member AS member_oid,
         mem.rolname AS member_name,
         m.roleid AS via_oid,
         tgt.rolname AS via_name,
         COALESCE(m.inherit_option, true) AS edge_inherit,
         COALESCE(m.set_option, true) AS edge_set,
         0 AS depth,
         ARRAY[m.member] AS path
  FROM pg_auth_members m
  JOIN pg_roles mem ON mem.oid = m.member
  JOIN pg_roles tgt ON tgt.oid = m.roleid
  UNION ALL
  SELECT mc.member_oid,
         mc.member_name,
         m.roleid,
         tgt.rolname,
         mc.edge_inherit AND COALESCE(m.inherit_option, true),
         mc.edge_set OR COALESCE(m.set_option, true),
         mc.depth + 1,
         mc.path || m.roleid
  FROM pg_auth_members m
  JOIN membership mc ON m.member = mc.via_oid
  JOIN pg_roles tgt ON tgt.oid = m.roleid
  WHERE NOT (m.roleid = ANY(mc.path))   -- منع الدوران بمسار oids
)
SELECT
  n.nspname AS routine_schema,
  p.proname AS routine_name,
  'vp.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS routine_uid,
  pg_get_userbyid(p.proowner) AS owner_role,
  mc.member_name AS member_role,
  mc.via_name AS via_role,
  mc.depth AS chain_depth,
  mc.edge_inherit AS inherit_chain,
  CASE WHEN mc.edge_inherit THEN 'INHERIT' ELSE 'NOINHERIT' END AS membership_kind,
  CASE WHEN mc.edge_set THEN 'E-SEC-05: member can SET ROLE' ELSE 'no_set' END AS set_role_flag,
  CASE WHEN mc.depth >= 1 THEN 'multi_level' ELSE 'direct' END AS chain_class,
  EXISTS (
    SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
    WHERE a.grantee = mc.member_oid
       OR a.grantee = 0
  ) AS has_direct_or_public_grant
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN membership mc
WHERE n.nspname = 'vp'
  AND p.prosecdef = true;

-- متغير ما قبل PG16: rolinherit على العضو (يعمل أيضاً على PG17 لفحص التكافؤ)
CREATE VIEW vp.v_secdef_audit_pre16 AS
WITH RECURSIVE membership AS (
  SELECT m.member AS member_oid,
         mem.rolname AS member_name,
         m.roleid AS via_oid,
         tgt.rolname AS via_name,
         mem.rolinherit AS edge_inherit,
         0 AS depth,
         ARRAY[m.member] AS path
  FROM pg_auth_members m
  JOIN pg_roles mem ON mem.oid = m.member
  JOIN pg_roles tgt ON tgt.oid = m.roleid
  UNION ALL
  SELECT mc.member_oid, mc.member_name, m.roleid, tgt.rolname,
         mc.edge_inherit AND mem2.rolinherit,
         mc.depth + 1,
         mc.path || m.roleid
  FROM pg_auth_members m
  JOIN membership mc ON m.member = mc.via_oid
  JOIN pg_roles mem2 ON mem2.oid = m.member
  JOIN pg_roles tgt ON tgt.oid = m.roleid
  WHERE NOT (m.roleid = ANY(mc.path))
)
SELECT
  n.nspname AS routine_schema,
  p.proname AS routine_name,
  mc.member_name AS member_role,
  mc.depth AS chain_depth,
  mc.edge_inherit AS inherit_chain,
  CASE WHEN mc.edge_inherit THEN 'INHERIT' ELSE 'NOINHERIT' END AS membership_kind
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN membership mc
WHERE n.nspname = 'vp' AND p.prosecdef = true;
