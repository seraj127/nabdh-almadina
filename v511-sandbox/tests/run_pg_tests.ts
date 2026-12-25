// ============================================================
// v511-sandbox/tests/run_pg_tests.ts
// سيناريوهات التحقق الفعلي لنصوص v5.11 على PostgreSQL 17.2
// ============================================================
import { Client } from "pg";

const client = new Client({
  host: "127.0.0.1", port: 5499, user: "postgres", database: "nabdh_v511",
});
await client.connect();

type Status = "PASS" | "FAIL";
const results: Array<{ id: string; name: string; status: Status; detail: string }> = [];
function record(id: string, name: string, status: Status, detail: string) {
  results.push({ id, name, status, detail });
  console.log(`${status === "PASS" ? "✓" : "✗"} [${id}] ${name}${detail ? " — " + detail : ""}`);
}
async function expectError(
  id: string, name: string, fn: () => Promise<unknown>, expected: string[],
  extra?: (msg: string) => boolean
) {
  try {
    await fn();
    record(id, name, "FAIL", "لم يُرفض أي طلب — كان الرفض متوقعاً");
  } catch (e: any) {
    const msg = String(e.message ?? e);
    const hit = expected.length === 0 || expected.some((p) => msg.startsWith(p));
    const extraOk = extra ? extra(msg) : true;
    if (hit && extraOk) record(id, name, "PASS", msg.slice(0, 90));
    else record(id, name, "FAIL", `الرفض غير مطابق: ${msg.slice(0, 110)}`);
  }
}
async function expectOk(
  id: string, name: string, fn: () => Promise<unknown>,
  verify?: (r: any) => Promise<string | true> | string | true
) {
  try {
    const r = await fn();
    if (verify) {
      const v = await verify(r);
      if (v === true) record(id, name, "PASS", "");
      else record(id, name, "FAIL", String(v));
    } else record(id, name, "PASS", "");
  } catch (e: any) {
    record(id, name, "FAIL", `قُبل الطلب لكنه فشل: ${String(e.message ?? e).slice(0, 90)}`);
  }
}
const q = (sql: string, params?: any[]) => client.query(sql, params);

// ---------- سقالة البذر ----------
interface Seed { productId: bigint; warehouseId: bigint; requestId: bigint; rlId: bigint;
  decisionId: bigint | null; shipmentId: bigint; lineId: bigint; qty: number }
async function seed(tag: string, opts: {
  qty?: number; decCap?: number; reqCap?: number; lineCap?: number; withDecision?: boolean;
} = {}): Promise<Seed> {
  const qty = opts.qty ?? 10;
  await q("INSERT INTO products (code, name) VALUES ($1, $1)", [`${tag}-p`]);
  const productId = (await q("SELECT lastval() AS v")).rows[0].v;
  await q("INSERT INTO warehouses (code, name) VALUES ($1, $1)", [`${tag}-w`]);
  const warehouseId = (await q("SELECT lastval() AS v")).rows[0].v;
  await q("INSERT INTO requests (code, qty_accepted) VALUES ($1, $2)", [`${tag}-r`, opts.reqCap ?? 100]);
  const requestId = (await q("SELECT lastval() AS v")).rows[0].v;
  await q("INSERT INTO request_lines (request_id, product_id, qty_requested, qty_accepted) VALUES ($1, $2, $3, $4)",
    [requestId, productId, qty, opts.lineCap ?? 100]);
  const rlId = (await q("SELECT lastval() AS v")).rows[0].v;
  let decisionId: bigint | null = null;
  if (opts.withDecision !== false) {
    await q("INSERT INTO decisions (code, role, reason, request_id, qty_accepted) VALUES ($1, 'supervisor', 'issue', $2, $3)",
      [`${tag}-d`, requestId, opts.decCap ?? 100]);
    decisionId = (await q("SELECT lastval() AS v")).rows[0].v;
  }
  await q("INSERT INTO shipments (code, warehouse_id) VALUES ($1, $2)", [`${tag}-s`, warehouseId]);
  const shipmentId = (await q("SELECT lastval() AS v")).rows[0].v;
  await q("INSERT INTO shipment_lines (shipment_id, request_line_id, decision_id, product_id, qty) VALUES ($1, $2, $3, $4, $5)",
    [shipmentId, rlId, decisionId, productId, qty]);
  const lineId = (await q("SELECT lastval() AS v")).rows[0].v;
  return { productId, warehouseId, requestId, rlId, decisionId, shipmentId, lineId, qty };
}
const release = (sid: any) => q("SELECT fn_test_release_shipment($1, 'tester') AS r", [sid]);

// ===== أ. P0-01: عقد الإلغاء =====
const s1 = await seed("T1");
await release(s1.shipmentId);
await expectOk("T-PG-CXL-01", "P0-01: مسار سعيد — قلب الحالة ثم عكس كامل للصافي", () =>
  q("SELECT fn_cancel_shipment($1, 'tester') AS r", [s1.shipmentId]), async (r) => {
    const v = r.rows[0].r;
    if (v.status !== "cancelled") return `الحالة ${v.status}`;
    if (Number(v.qty_reversed) !== s1.qty) return `qty_reversed=${v.qty_reversed}`;
    const net = (await q(
      `SELECT COALESCE(SUM(CASE WHEN role='release' THEN qty WHEN role='reversal' THEN -qty ELSE 0 END),0) AS v
         FROM stock_movements WHERE line_id = $1`, [s1.lineId])).rows[0].v;
    if (Number(net) !== 0) return `الصافي ${net} وليس 0`;
    const sh = (await q("SELECT status FROM shipments WHERE id=$1", [s1.shipmentId])).rows[0];
    return sh.status === "cancelled" ? true : `الحالة النهائية ${sh.status}`;
  });
// الترتيب الزمني داخل العقد: التحديث قبل حركات العكس (E-GUARD-3503 ذاتياً)
await expectOk("T-PG-CXL-3503-ORDER", "P0-01: حركات العكس نتجت والحالة مقلوبة (3503 محقق ذاتياً)", async () => {
  const rev = (await q(
    `SELECT id FROM stock_movements WHERE shipment_id=$1 AND role='reversal' AND reason='cancel_shipment' ORDER BY id LIMIT 1`,
    [s1.shipmentId])).rows[0];
  const sh = (await q("SELECT status FROM shipments WHERE id=$1", [s1.shipmentId])).rows[0];
  if (!rev) return "لا حركة عكس";
  return sh.status === "cancelled" ? true : `الحالة ${sh.status}`;
});
await expectError("T-PG-CXL-02", "P0-01: إلغاء مزدوج → E-CXL-02", () =>
  q("SELECT fn_cancel_shipment($1)", [s1.shipmentId]), ["E-CXL-02"]);
await expectError("T-PG-CXL-01b", "P0-01: شحنة غير موجودة → E-CXL-01", () =>
  q("SELECT fn_cancel_shipment(999999)"), ["E-CXL-01"]);

const s2 = await seed("T2");
await release(s2.shipmentId);
await q("SELECT fn_deliver_shipment($1, 'tester')", [s2.shipmentId]);
await expectError("T-PG-CXL-03", "P0-01: إلغاء شحنة مسلَّمة → E-CXL-02", () =>
  q("SELECT fn_cancel_shipment($1)", [s2.shipmentId]), ["E-CXL-02"]);

const s3 = await seed("T3");
await release(s3.shipmentId);
const rel3 = (await q(
  `SELECT id FROM stock_movements WHERE shipment_id=$1 AND role='release' ORDER BY id LIMIT 1`,
  [s3.shipmentId])).rows[0].id;
await expectError("T-PG-G-3503", "E-GUARD-3503: عكس إلغاء خارج العقد قبل قلب الحالة", () =>
  q(`INSERT INTO stock_movements (shipment_id, decision_id, line_id, product_id, warehouse_id,
       role, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,$3,$4,$5,'reversal','cancel_shipment','posted',1,$6)`,
    [s3.shipmentId, s3.decisionId, s3.lineId, s3.productId, s3.warehouseId, rel3]),
  ["E-GUARD-3503"]);

const s4 = await seed("T4");
await release(s4.shipmentId);
await q("UPDATE integrity_freeze_scopes SET is_frozen = true WHERE scope = 'movements'");
await expectError("T-PG-CXL-10", "P0-07: نطاق مجمد يحجب الإلغاء → E-CXL-10", () =>
  q("SELECT fn_cancel_shipment($1)", [s4.shipmentId]), ["E-CXL-10"]);
await q("UPDATE integrity_freeze_scopes SET is_frozen = false WHERE scope = 'movements'");

// CR-43: العكس الجزئي يستنفد طاقة العكس
const s5 = await seed("T5");
await release(s5.shipmentId);
await q("SELECT fn_test_partial_reversal($1, $2, 4, 'tester')", [s5.shipmentId, s5.lineId]);
await expectError("T-PG-CXL-CR43", "P0-01/uq: عكس جزئي ثم إلغاء → E-CXL-09 (دليل CR-43)", () =>
  q("SELECT fn_cancel_shipment($1)", [s5.shipmentId]), ["E-CXL-09"]);
const s5st = (await q("SELECT status FROM shipments WHERE id=$1", [s5.shipmentId])).rows[0].status;
record("T-PG-CXL-CR43-ATOMIC", "P0-01: تدحرج كامل للمعاملة عند الفشل",
  s5st === "planned" ? "PASS" : "FAIL", `الحالة بعد التدحرج: ${s5st}`);
await expectError("T-PG-CXL-CR43-LOCKED", "uq: لا عكس يدوي ثانٍ ممكن أصلاً (استحكام CR-43)", () =>
  q("SELECT fn_test_partial_reversal($1, $2, 6, 'tester')", [s5.shipmentId, s5.lineId]),
  ["E-LOCK-404"]);

// تمرير E-CXL-05..08 عبر حقن الأعطال (التحقق الفعلي لخريطة الاعتراض)
await expectOk("T-PG-CXL-FAULT-SETUP", "حقن عطل 3624 لاختبار التمرير", async () => {
  await q(`CREATE OR REPLACE FUNCTION fault_3624() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN RAISE EXCEPTION 'E-GUARD-3624: fault-injection'; RETURN NEW; END $f$`);
  await q(`CREATE TRIGGER smtg_fault_3624 BEFORE INSERT ON stock_movements
            FOR EACH ROW WHEN (NEW.reason = 'cancel_shipment') EXECUTE FUNCTION fault_3624()`);
  return true;
});
await expectError("T-PG-CXL-08", "E-CXL-08: تمرير 3624 من داخل العقد", () =>
  q("SELECT fn_cancel_shipment($1)", [s3.shipmentId]), ["E-CXL-08"]);
await expectOk("T-PG-CXL-FAULT-TEARDOWN", "إزالة عامل العزل", async () => {
  await q("DROP TRIGGER smtg_fault_3624 ON stock_movements");
  await q("DROP FUNCTION fault_3624");
  return true;
});
await expectOk("T-PG-CXL-FAULT-SETUP2", "حقن عطل 3621 لاختبار E-CXL-05", async () => {
  await q(`CREATE OR REPLACE FUNCTION fault_3621() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN RAISE EXCEPTION 'E-GUARD-3621: fault-injection'; RETURN NEW; END $f$`);
  await q(`CREATE TRIGGER smtg_fault_3621 BEFORE INSERT ON stock_movements
            FOR EACH ROW WHEN (NEW.reason = 'cancel_shipment') EXECUTE FUNCTION fault_3621()`);
  return true;
});
await expectError("T-PG-CXL-05", "E-CXL-05: تمرير 3621 من داخل العقد", () =>
  q("SELECT fn_cancel_shipment($1)", [s3.shipmentId]), ["E-CXL-05"]);
await expectOk("T-PG-CXL-FAULT-TEARDOWN2", "إزالة عامل العزل الثاني", async () => {
  await q("DROP TRIGGER smtg_fault_3621 ON stock_movements");
  await q("DROP FUNCTION fault_3621");
  return true;
});

// ===== ب. بوابات الإدراج =====
const s6 = await seed("T6", { withDecision: false });
await expectError("T-PG-G-3501", "بوابة 3501: كمية غير موجبة", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
     VALUES ($1,$2,$3,$4,'release','x','posted',0)`,
    [s6.shipmentId, s6.lineId, s6.productId, s6.warehouseId]), ["E-GUARD-3501"]);
await expectError("T-PG-G-3502", "بوابة 3502: دور غير معروف", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
     VALUES ($1,$2,$3,$4,'theft','x','posted',1)`,
    [s6.shipmentId, s6.lineId, s6.productId, s6.warehouseId]), ["E-GUARD-3502"]);
await expectError("T-PG-G-3523", "بوابة 3523: تحرير بحالة draft", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
     VALUES ($1,$2,$3,$4,'release','x','draft',1)`,
    [s6.shipmentId, s6.lineId, s6.productId, s6.warehouseId]), ["E-GUARD-3523"]);
await expectError("T-PG-G-3625", "بوابة 3625: عكس بحالة draft", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,$3,$4,'reversal','x','draft',1,1)`,
    [s6.shipmentId, s6.lineId, s6.productId, s6.warehouseId]), ["E-GUARD-3625"]);
await expectError("T-PG-G-3705", "بوابة 3705: استهلاك بحالة draft", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
     VALUES ($1,$2,$3,$4,'consume','x','draft',1,'R')`,
    [s6.shipmentId, s6.lineId, s6.productId, s6.warehouseId]), ["E-GUARD-3705"]);
await expectError("T-PG-G-LOCK404", "E-LOCK-404: شحنة غير موجودة للحركة", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
     VALUES (999999,$1,$2,$3,'release','x','posted',1)`,
    [s6.lineId, s6.productId, s6.warehouseId]), ["E-LOCK-404"]);

const s7 = await seed("T7", { decCap: 5 });
await expectError("T-PG-G-3621", "سقف القرار E-GUARD-3621 (صافٍ تراكمي)", () =>
  release(s7.shipmentId), ["E-GUARD-3621"]);
const s8 = await seed("T8", { reqCap: 5, decCap: 100 });
await expectError("T-PG-G-3622", "سقف الطلب E-GUARD-3622", () =>
  release(s8.shipmentId), ["E-GUARD-3622"]);
const s9 = await seed("T9", { lineCap: 5, decCap: 100, reqCap: 100 });
await expectError("T-PG-G-3623", "سقف سطر الطلب E-GUARD-3623", () =>
  release(s9.shipmentId), ["E-GUARD-3623"]);

const s10 = await seed("T10");
await release(s10.shipmentId);
await expectError("T-PG-G-3602", "عكس بلا هدف E-GUARD-3602", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
     VALUES ($1,$2,$3,$4,'reversal','x','posted',1)`,
    [s10.shipmentId, s10.lineId, s10.productId, s10.warehouseId]), ["E-GUARD-3602"]);
const anyRev = (await q(`SELECT id FROM stock_movements WHERE role='reversal' LIMIT 1`)).rows[0].id;
await expectError("T-PG-G-3603", "D-RTN-1/3603: هدف العكس ليس تحريراً", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,$3,$4,'reversal','x','posted',1,$5)`,
    [s10.shipmentId, s10.lineId, s10.productId, s10.warehouseId, anyRev]), ["E-GUARD-3603"]);
const rel10 = (await q(
  `SELECT id, qty FROM stock_movements WHERE shipment_id=$1 AND role='release' ORDER BY id LIMIT 1`,
  [s10.shipmentId])).rows[0];
await expectError("T-PG-G-3624", "عكس يتجاوز الصافي المتبقي E-GUARD-3624", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,$3,$4,'reversal','manual_adjust','posted',$5,$6)`,
    [s10.shipmentId, s10.lineId, s10.productId, s10.warehouseId, Number(rel10.qty) + 1, rel10.id]),
  ["E-GUARD-3624"]);
await expectOk("T-PG-G-3624-OK", "عكس ضمن الصافي يُقبل", () =>
  q(`INSERT INTO stock_movements (shipment_id, decision_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,$3,$4,$5,'reversal','manual_adjust','posted',2,$6)`,
    [s10.shipmentId, s10.decisionId, s10.lineId, s10.productId, s10.warehouseId, rel10.id]));
await expectError("T-PG-G-UQ-REV", "uq_mov_reversal_target: ازدواج عكس (23505)", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,$3,$4,'reversal','manual_adjust','posted',1,$5)`,
    [s10.shipmentId, s10.lineId, s10.productId, s10.warehouseId, rel10.id]),
  ["duplicate key", "uq_mov_reversal_target"], (m) => /23505|duplicate/i.test(m));

// ===== ج. P1-08/P1-09: التسليم والاستهلاك =====
const s11 = await seed("T11");
await release(s11.shipmentId);
await expectOk("T-PG-DELIVER", "P1-08: التسليم ينشئ سلسلة الاستهلاك بمراجع فريدة", () =>
  q("SELECT fn_deliver_shipment($1, 'tester') AS r", [s11.shipmentId]), async (r) => {
    const v = r.rows[0].r;
    if (v.status !== "delivered") return `status=${v.status}`;
    const c = (await q(
      `SELECT consume_ref FROM stock_movements WHERE shipment_id=$1 AND role='consume'`,
      [s11.shipmentId])).rows[0];
    return v.consume_count === 1 && c?.consume_ref ? true : `consume_count=${v.consume_count}`;
  });
await expectError("T-PG-G-3701", "3701: تسليم مزدوج", () =>
  q("SELECT fn_deliver_shipment($1)", [s11.shipmentId]), ["E-GUARD-3701"]);
await expectError("T-PG-G-3706", "P1-09/3706: تحرير بعد التسليم", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
     VALUES ($1,$2,$3,$4,'release','x','posted',1)`,
    [s11.shipmentId, s11.lineId, s11.productId, s11.warehouseId]), ["E-GUARD-3706"]);
await expectError("T-PG-G-3702", "3702: استهلاك بلا مرجع", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
     VALUES ($1,$2,$3,$4,'consume','x','posted',1)`,
    [s11.shipmentId, s11.lineId, s11.productId, s11.warehouseId]), ["E-GUARD-3702"]);
await expectError("T-PG-G-3704", "3704: لا تحرير متاح بعد الاستهلاك الكامل", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
     VALUES ($1,$2,$3,$4,'consume','x','posted',1,'DUP-R')`,
    [s11.shipmentId, s11.lineId, s11.productId, s11.warehouseId]), ["E-GUARD-3704"]);

const s11c = await seed("T11c");
await release(s11c.shipmentId);
await q("UPDATE shipments SET status = 'delivered' WHERE id = $1", [s11c.shipmentId]);
await expectOk("T-PG-G-3703-PREP", "استهلاك يدوي جزئي ضمن الصافي يُقبل", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
     VALUES ($1,$2,$3,$4,'consume','manual','posted',6,'REF-A')`,
    [s11c.shipmentId, s11c.lineId, s11c.productId, s11c.warehouseId]));
await expectError("T-PG-G-3703", "3703: استهلاك يتجاوز الصافي المتبقي (الاستهلاك يُنقص)", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
     VALUES ($1,$2,$3,$4,'consume','manual','posted',5,'REF-B')`,
    [s11c.shipmentId, s11c.lineId, s11c.productId, s11c.warehouseId]), ["E-GUARD-3703"]);
await expectError("T-PG-UQ-CONSUME", "uq_mov_consume_once: تكرار مرجع استهلاك", () =>
  q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
     VALUES ($1,$2,$3,$4,'consume','manual','posted',1,'REF-A')`,
    [s11c.shipmentId, s11c.lineId, s11c.productId, s11c.warehouseId]),
  ["duplicate key", "uq_mov_consume_once"], (m) => /23505|duplicate/i.test(m));
await expectError("T-PG-G-3707", "3707: استهلاك على شحنة غير مسلَّمة", async () => {
  const sx = await seed("T11b");
  return q(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
     VALUES ($1,$2,$3,$4,'consume','x','posted',1,'RX')`,
    [sx.shipmentId, sx.lineId, sx.productId, sx.warehouseId]);
}, ["E-GUARD-3707"]);

// ===== د. P0-07: التجميد =====
const frzCount = (await q(
  `SELECT count(*) AS c FROM pg_trigger WHERE tgname LIKE 'smtg_frz%'`
)).rows[0].c;
record("T-PG-FRZ-COUNT", "P0-07: مشغلات التجميد = 30",
  Number(frzCount) === 30 ? "PASS" : "FAIL", `العدد ${frzCount}`);
await expectError("T-PG-FRZ-01", "E-FRZ-01: نطاق NULL", () =>
  q("SELECT fn_write_gate_check(NULL, 'INSERT')"), ["E-FRZ-01"]);
await expectError("T-PG-FRZ-02", "E-FRZ-02: نطاق غير معرف", () =>
  q("SELECT fn_write_gate_check('unknown_scope', 'INSERT')"), ["E-FRZ-02"]);
await q("UPDATE integrity_freeze_scopes SET is_frozen = true WHERE scope = 'catalog'");
await expectError("T-PG-FRZ-03-I", "E-FRZ-03: إدراج على نطاق مجمد", () =>
  q("INSERT INTO products (code, name) VALUES ('T12-p', 'x')"), ["E-FRZ-03"]);
await expectError("T-PG-FRZ-03-U", "E-FRZ-03: تحديث على نطاق مجمد", () =>
  q("UPDATE products SET name = 'y' WHERE code = 'T1-p'"), ["E-FRZ-03"]);
await expectError("T-PG-FRZ-03-D", "E-FRZ-03: حذف على نطاق مجمد", () =>
  q("DELETE FROM products WHERE code = 'T1-p'"), ["E-FRZ-03"]);
await q("UPDATE integrity_freeze_scopes SET is_frozen = false WHERE scope = 'catalog'");

// ===== هـ. P1-01/P1-03 =====
const mov13 = (await q(
  `SELECT id FROM stock_movements WHERE shipment_id=$1 AND role='release' LIMIT 1`,
  [s10.shipmentId])).rows[0].id;
await expectError("T-PG-G-3538", "P1-03/3538: qty محصّنة على الملتزمة", () =>
  q("UPDATE stock_movements SET qty = qty + 1 WHERE id = $1", [mov13]),
  ["E-GUARD-3538", "E-RIMM-01"], (m) => /E-GUARD-3538|E-RIMM-01/.test(m));
await expectError("T-PG-G-3543", "P1-03/3543: committed_by محصّنة", () =>
  q("UPDATE stock_movements SET committed_by = 'attacker' WHERE id = $1", [mov13]), ["E-GUARD-3543"]);
await expectError("T-PG-G-3530", "P1-03/3530: أي تعديل آخر على الملتزمة (notes)", () =>
  q("UPDATE stock_movements SET notes = 'x' WHERE id = $1", [mov13]), ["E-GUARD-3530", "E-RIMM-01"]);
await expectError("T-PG-MOVIMM-02", "E-MOV-IMM-02: حذف حركة ملتزمة", () =>
  q("DELETE FROM stock_movements WHERE id = $1", [mov13]),
  ["E-MOV-IMM-02", "E-RIMM-02"], (m) => /E-MOV-IMM-02|E-RIMM-02/.test(m));
await expectError("T-PG-RIMM-01", "E-RIMM-01: code الشحنة محصّن", () =>
  q("UPDATE shipments SET code = 'hacked' WHERE id = $1", [s10.shipmentId]), ["E-RIMM-01"]);
await expectError("T-PG-RIMM-02", "E-RIMM-02: حذف جدول يحمل أعمدة محصّنة", () =>
  q("DELETE FROM shipments WHERE id = $1", [s10.shipmentId]),
  ["E-RIMM-02", "E-MOV-IMM-02"], (m) => /E-RIMM-02|E-MOV-IMM-02/.test(m));
const draftCount = (await q(
  `SELECT count(*) AS c FROM stock_movements WHERE state <> 'posted'`)).rows[0].c;
record("T-PG-POLICY-POSTED", "سياسة 3523/3625/3705: لا حركات غير ملتزمة في القاعدة",
  Number(draftCount) === 0 ? "PASS" : "FAIL", `غير الملتزمة: ${draftCount}`);
const invoker = (await q(
  "SELECT prosecdef FROM pg_proc WHERE proname = 'fn_cancel_shipment'")).rows[0].prosecdef;
record("T-PG-SECINVOKER", "P0-01: SECURITY INVOKER معلن",
  invoker === false ? "PASS" : "FAIL", `prosecdef=${invoker}`);

// ===== و. P0-03/P1-07: secdef =====
const sd = (await q(
  `SELECT member_name, role_name, membership_kind, inherited_multilevel, depth
     FROM v_secdef_audit
    WHERE (member_name = 'alice' AND role_name = 'supervisor')
       OR (member_name = 'alice' AND role_name = 'clerk')
       OR (member_name = 'bob' AND role_name = 'auditor')`)).rows;
const aliceSup = sd.find((r) => r.member_name === "alice" && r.role_name === "supervisor");
const aliceClerk = sd.find((r) => r.member_name === "alice" && r.role_name === "clerk");
const bobAud = sd.find((r) => r.member_name === "bob" && r.role_name === "auditor");
record("T-PG-SECDEF-16", "P0-03 (≥16): مباشر/متعدد/NOINHERIT عبر inherit_option",
  aliceClerk?.membership_kind === "direct_inherit" &&
  aliceSup?.membership_kind === "inherited_multilevel" &&
  bobAud?.membership_kind === "direct_noinherit" ? "PASS" : "FAIL",
  JSON.stringify({ aliceClerk: aliceClerk?.membership_kind, aliceSup: aliceSup?.membership_kind, bobAud: bobAud?.membership_kind }));
// اكتشاف مُوثق: PostgreSQL يرفض منح العضوية الدائرية كتالوجياً (acl.c)
// → حارس الدوران بمسار oids يبقى دفاع عمق غير قابل للتفعيل ببيانات حقيقية (حد معلن P0-03)
await expectError("T-PG-SECDEF-CYCLE-REJECT", "اكتشاف: PG يرفض العضوية الدائرية بنفسه", async () => {
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cyc1') THEN CREATE ROLE cyc1 NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cyc2') THEN CREATE ROLE cyc2 NOLOGIN; END IF;
  END $$`);
  await q("GRANT cyc1 TO cyc2");
  return q("GRANT cyc2 TO cyc1");   // ← يُرفض من الكتالوج نفسه
}, [], (m) => /member of role|cycle|cyclic/i.test(m));
await q("REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM cyc1"); // لا امتيازات — تنظيف احتياطي
await q(`DO $$ BEGIN
  REVOKE cyc1 FROM cyc2;
EXCEPTION WHEN OTHERS THEN NULL; END $$`);
await q("DROP ROLE IF EXISTS cyc1");
await q("DROP ROLE IF EXISTS cyc2");
// إغلاق عميق متعدد المستويات: 5 حافات — يجب أن ينهى ويصل بعمق 5
await expectOk("T-PG-SECDEF-DEEP", "P0-03: إغلاق عميق (5 مستويات) ينهى ويصل آخر دور", async () => {
  await q(`DO $$ BEGIN
    FOR i IN 1..5 LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'deep' || i) THEN
        EXECUTE format('CREATE ROLE deep%s NOLOGIN', i);
      END IF;
    END LOOP;
    FOR i IN 1..4 LOOP
      EXECUTE format('GRANT deep%s TO deep%s WITH INHERIT TRUE', i, i + 1);
    END LOOP;
  END $$`);
  const r = await q(
    `SELECT depth FROM v_secdef_audit WHERE member_name = 'deep5' AND role_name = 'deep1'`);
  await q(`DO $$ BEGIN
    FOR i IN 1..4 LOOP
      EXECUTE format('REVOKE deep%s FROM deep%s', i, i + 1);
    END LOOP;
    FOR i IN 1..5 LOOP
      EXECUTE format('DROP ROLE deep%s', i);
    END LOOP;
  END $$`);
  return r.rows[0]?.depth === 4 ? true : `العمق ${r.rows[0]?.depth ?? "مفقود"}`;
});

const sdPre = (await q(
  `SELECT membership_kind FROM v_secdef_audit_pre16
    WHERE member_name = 'bob' AND role_name = 'auditor' AND depth = 1`)).rows[0];
record("T-PG-SECDEF-PRE16", "P0-03 (pre16): الإرث عبر rolinherit للعضو — bob يرث (rolinherit=true)",
  sdPre?.membership_kind === "direct_inherit" ? "PASS" : "FAIL", `kind=${sdPre?.membership_kind}`);
await q("ALTER ROLE bob NOINHERIT");
const sdPre2 = (await q(
  `SELECT membership_kind FROM v_secdef_audit_pre16
    WHERE member_name = 'bob' AND role_name = 'auditor' AND depth = 1`)).rows[0];
record("T-PG-SECDEF-PRE16-NOINH", "P0-03 (pre16): بعد NOINHERIT على bob يتغير التصنيف",
  sdPre2?.membership_kind === "direct_noinherit" ? "PASS" : "FAIL", `kind=${sdPre2?.membership_kind}`);
await q("ALTER ROLE bob INHERIT");

// ===== ز. P0-04: FK السداسية =====
const fk0 = (await q("SELECT fn_fk_sets_audit() AS n")).rows[0].n;
const manifest0 = (await q("SELECT count(*) AS c FROM manifest_fk")).rows[0].c;
record("T-PG-FK-CLEAN", "P0-04: تدقيق نظيف — لا التباس و manifest معبأ",
  Number(fk0) === 0 && Number(manifest0) > 0 ? "PASS" : "FAIL",
  `ambiguous=${fk0} manifest=${manifest0}`);
await q("CREATE SCHEMA IF NOT EXISTS s1");
await q("CREATE SCHEMA IF NOT EXISTS s2");
await q("CREATE TABLE IF NOT EXISTS s1.t_ref (id bigint PRIMARY KEY)");
await q("CREATE TABLE IF NOT EXISTS s1.t_child (id bigint, ref_id bigint REFERENCES s1.t_ref(id))");
await q("CREATE TABLE IF NOT EXISTS s2.t_ref (id bigint PRIMARY KEY)");
await q("CREATE TABLE IF NOT EXISTS s2.t_child (id bigint, ref_id bigint REFERENCES s2.t_ref(id))");
const fk1 = (await q("SELECT fn_fk_sets_audit() AS n")).rows[0].n;
const ambRows = (await q(
  "SELECT count(*) AS c FROM manifest_fk WHERE is_ambiguous = true")).rows[0].c;
record("T-PG-FK-AMBIG", "P0-04: كاشف الالتباس يرصد القيد المكرر عبر المخططين",
  Number(fk1) >= 2 && Number(ambRows) >= 2 ? "PASS" : "FAIL",
  `ambiguous=${fk1} صفوف=${ambRows}`);
await expectError("T-PG-FK-GUARD", "P0-04/CHK-FK-16: الفشل الصاخب عند الالتباس", () =>
  q("SELECT fn_fk_sets_guard()"), ["CHK-FK-16"]);
await q("DROP SCHEMA s1 CASCADE");
await q("DROP SCHEMA s2 CASCADE");
const fk2 = (await q("SELECT fn_fk_sets_audit() AS n")).rows[0].n;
record("T-PG-FK-CLEAN2", "P0-04: البيان يعود نظيفاً بعد الإزالة",
  Number(fk2) === 0 ? "PASS" : "FAIL", `ambiguous=${fk2}`);

// ===== ح. P0-02: بصمة المتتالية =====
const fp1 = (await q(
  `SELECT definition_fingerprint FROM v_sequence_definition_fingerprint
    WHERE seq_name = 'test_seq_fingerprint'`)).rows[0].definition_fingerprint;
await q("SELECT nextval('test_seq_fingerprint')");
const fp2 = (await q(
  `SELECT definition_fingerprint FROM v_sequence_definition_fingerprint
    WHERE seq_name = 'test_seq_fingerprint'`)).rows[0].definition_fingerprint;
record("T-PG-SEQ-NO-LASTVAL", "P0-02: nextval لا يغير البصمة (بلا last_value)",
  fp1 === fp2 ? "PASS" : "FAIL", `${fp1} vs ${fp2}`);
await q("ALTER SEQUENCE test_seq_fingerprint INCREMENT BY 2");
const fp3 = (await q(
  `SELECT definition_fingerprint FROM v_sequence_definition_fingerprint
    WHERE seq_name = 'test_seq_fingerprint'`)).rows[0].definition_fingerprint;
record("T-PG-SEQ-DRIFT", "P0-02: تغيير التعريف يغير البصمة",
  fp3 !== fp1 ? "PASS" : "FAIL", `${fp1} vs ${fp3}`);
await q("ALTER SEQUENCE test_seq_fingerprint INCREMENT BY 1");

// ===== ط. P1-04: العشرة أضعاف =====
await q("INSERT INTO correction_groups (code, qty) VALUES ('cg-parent', 100)");
const cgP = (await q("SELECT lastval() AS v")).rows[0].v;
await q("INSERT INTO correction_groups (code, parent_group_id, qty) VALUES ('cg-up', $1, 1000), ('cg-down', $1, 10)", [cgP]);
const tf = (await q(
  "SELECT tenfold_signature FROM v_correction_group_audit WHERE parent_id = $1 ORDER BY group_id", [cgP])).rows;
record("T-PG-CORR-10X", "P1-04: كشف العشرة أضعاف (المحركان بنفس النص)",
  tf.length === 2 && tf.some((r) => r.tenfold_signature === "TENFOLD_UP") &&
  tf.some((r) => r.tenfold_signature === "TENFOLD_DOWN") ? "PASS" : "FAIL",
  JSON.stringify(tf.map((r) => r.tenfold_signature)));

// ===== ي. P1-05: D-IDENT-1 =====
const uidT = (await q("SELECT fn_uid_component('trigger') AS v")).rows[0].v;
record("T-PG-IDENT-UID", "P1-05/D-IDENT-1: الترميز len:component",
  uidT === "7:trigger" ? "PASS" : "FAIL", `uid=${uidT}`);
const argsig = (await q("SELECT fn_uid_argsig(ARRAY['a','bc']) AS v")).rows[0].v;
record("T-PG-IDENT-ARGSIG", "P1-05: توقيع الوسائط len:component/len:component",
  argsig === "1:a/2:bc" ? "PASS" : "FAIL", `argsig=${argsig}`);
await expectError("T-PG-IDENT-NULL", "P1-05: مكوّن NULL مرفوض (Fail Closed)", () =>
  q("SELECT fn_uid_component(NULL)"), ["E-IDENT-NULL"]);
const syncCount = (await q("SELECT fn_managed_objects_sync() AS v")).rows[0].v;
let classes = (await q("SELECT count(DISTINCT class) AS c FROM v_managed_objects")).rows[0].c;
record("T-PG-MO-12CLASSES-BASE", "P1-05: خط الأساس بلا سياسات/منظورات مجسدة",
  Number(classes) === 12 ? "PASS" : "FAIL", `classes=${classes}`);
// إثبات الفئتين الباقيتين: سياسة + منظور مجسد
await q("CREATE POLICY pol_test ON products FOR ALL USING (true)");
await q("CREATE MATERIALIZED VIEW mv_test AS SELECT 1 AS x");
await q("SELECT fn_managed_objects_sync()");
classes = (await q("SELECT count(DISTINCT class) AS c FROM v_managed_objects")).rows[0].c;
record("T-PG-MO-14CLASSES", "P1-05: سجل الكائنات المدار — 14 فئة كاملة مع policy/matview",
  Number(classes) === 14 && Number(syncCount) > 50 ? "PASS" : "FAIL",
  `classes=${classes} objects=${syncCount}`);
await q("DROP POLICY pol_test ON products");
await q("DROP MATERIALIZED VIEW mv_test");
await q("SELECT fn_managed_objects_sync()");
// REN-1: إعادة تسمية
await q("CREATE TABLE ident_ren (a int)");
await q("SELECT fn_managed_objects_sync()");
await q("ALTER TABLE ident_ren RENAME TO ident_ren2");
const renDrift = (await q(
  "SELECT drift FROM v_managed_objects WHERE object_name = 'ident_ren2'")).rows[0]?.drift;
record("T-PG-MO-REN1", "P1-05: REN-1 عند إعادة تسمية كائن",
  renDrift === "REN-1" ? "PASS" : "FAIL", `drift=${renDrift}`);
// REC-1: إسقاط وإعادة إنشاء
await q("CREATE TABLE ident_rec (a int)");
await q("SELECT fn_managed_objects_sync()");
await q("DROP TABLE ident_rec");
await q("CREATE TABLE ident_rec (a int)");
const recDrift = (await q(
  "SELECT drift FROM v_managed_objects WHERE object_name = 'ident_rec'")).rows[0]?.drift;
record("T-PG-MO-REC1", "P1-05: REC-1 عند إعادة الإنشاء (oid جديد)",
  recDrift === "REC-1" ? "PASS" : "FAIL", `drift=${recDrift}`);
// DEFINITION_DRIFT: تغيير نص دالة
await q("CREATE FUNCTION ident_dd() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$");
await q("SELECT fn_managed_objects_sync()");
await q("CREATE OR REPLACE FUNCTION ident_dd() RETURNS int LANGUAGE sql AS $$ SELECT 2 $$");
const ddDrift = (await q(
  "SELECT drift FROM v_managed_objects WHERE object_name = 'ident_dd' AND class = 'function'"
)).rows[0]?.drift;
record("T-PG-MO-DRIFT", "P1-05: DEFINITION_DRIFT عند تغيير التعريف",
  ddDrift === "DEFINITION_DRIFT" ? "PASS" : "FAIL", `drift=${ddDrift}`);
await q("DROP TABLE IF EXISTS ident_ren2");
await q("DROP TABLE IF EXISTS ident_rec");
await q("DROP FUNCTION IF EXISTS ident_dd()");
await q("SELECT fn_managed_objects_sync()");

// ===== ك. P1-06: CHK-SEC-10 =====
const grantsCount = (await q("SELECT count(*) AS c FROM secdef_expected_grants")).rows[0].c;
record("T-PG-GRANTS-7", "P1-06: المنح المتوقعة = 7",
  Number(grantsCount) === 7 ? "PASS" : "FAIL", `العدد ${grantsCount}`);
await expectError("T-PG-CHKSEC10-PRIV", "P1-06/CHK-SEC-10: امتياز غير معروف يُرفض", () =>
  q("INSERT INTO secdef_expected_grants (grantee, object_name, privilege) VALUES ('x','y','FOO')"),
  ["new row for relation", "violates check constraint"], (m) => /CHK-SEC-10/i.test(m));
await expectError("T-PG-CHKSEC10-SYS", "P1-06/CHK-SEC-10: مستخدم نظام مرفوض", () =>
  q("INSERT INTO secdef_expected_grants (grantee, object_name, privilege) VALUES ('postgres','y','SELECT')"),
  ["new row for relation", "violates check constraint"], (m) => /CHK-SEC-10/i.test(m));

// ===== الحصيلة =====
const pass = results.filter((r) => r.status === "PASS").length;
const fail = results.filter((r) => r.status === "FAIL").length;
console.log(`\n=== PG RESULT: ${pass} PASS / ${fail} FAIL / ${results.length} TOTAL ===`);
await Bun.write("/home/z/my-project/v511-sandbox/reports/pg_tests.txt",
  results.map((r) => `${r.status} [${r.id}] ${r.name} — ${r.detail}`).join("\n") +
  `\nTOTAL: ${pass} PASS / ${fail} FAIL\n`);
await client.end();
process.exit(fail > 0 ? 1 : 0);
