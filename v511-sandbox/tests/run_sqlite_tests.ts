// ============================================================
// v511-sandbox/tests/run_sqlite_tests.ts
// سيناريوهات التحقق الفعلي لنصوص v5.11 على bun:sqlite
// كل سيناريو يعلن العقد الذي يتحقق منه ورمز الرفض المتوقع
// ============================================================
import {
  createDb, gateCheck, seedShipment, releaseShipment,
  partialReversal, deliverShipment, cancelShipment,
} from "../tool/sqlite_ops";
import type { Database } from "bun:sqlite";

type Status = "PASS" | "FAIL";
const results: Array<{ id: string; name: string; status: Status; detail: string }> = [];

function record(id: string, name: string, status: Status, detail: string) {
  results.push({ id, name, status, detail });
  console.log(`${status === "PASS" ? "✓" : "✗"} [${id}] ${name}${detail ? " — " + detail : ""}`);
}

function expectError(
  id: string, name: string, fn: () => unknown,
  expected: string[], extra?: (msg: string) => boolean
) {
  try {
    fn();
    record(id, name, "FAIL", "لم يُرفض أي طلب — كان الرفض متوقعاً");
  } catch (e: any) {
    const msg = String(e.message ?? e);
    const hit = expected.some((p) => msg.startsWith(p));
    const extraOk = extra ? extra(msg) : true;
    if (hit && extraOk) record(id, name, "PASS", msg.slice(0, 90));
    else record(id, name, "FAIL", `الرفض غير مطابق: ${msg.slice(0, 90)}`);
  }
}

function expectOk(id: string, name: string, fn: () => unknown, verify?: (r: any) => string | true) {
  try {
    const r = fn();
    if (verify) {
      const v = verify(r);
      if (v === true) record(id, name, "PASS", "");
      else record(id, name, "FAIL", String(v));
    } else record(id, name, "PASS", "");
  } catch (e: any) {
    record(id, name, "FAIL", `قُبل الطلب لكنه فشل: ${String(e.message ?? e).slice(0, 90)}`);
  }
}

const db: Database = createDb();

// ===== أ. P0-01: عقد الإلغاء =====
const s1 = seedShipment(db, "T1");
releaseShipment(db, s1.shipmentId);
expectOk("T-SQ-CXL-01", "P0-01: مسار سعيد — قلب الحالة ثم عكس كامل للصافي", () =>
  cancelShipment(db, s1.shipmentId, "tester"), (r) => {
    if (r.status !== "cancelled") return `الحالة ${r.status}`;
    const net = (db.query(
      `SELECT COALESCE(SUM(CASE WHEN role='release' THEN qty WHEN role='reversal' THEN -qty ELSE 0 END),0) AS v
         FROM stock_movements WHERE line_id = ? AND state='posted'`
    ).get(s1.lineId) as any).v;
    if (Number(net) !== 0) return `الصافي بعد الإلغاء ${net} وليس 0`;
    const st = db.query("SELECT status FROM shipments WHERE id = ?").get(s1.shipmentId) as any;
    return st.status === "cancelled" && Number(r.qty_reversed) === s1.qty ? true : `qty_reversed=${r.qty_reversed}`;
  });

expectError("T-SQ-CXL-02", "P0-01: إلغاء مزدوج → E-CXL-02", () =>
  cancelShipment(db, s1.shipmentId), ["E-CXL-02"]);

const s2 = seedShipment(db, "T2");
releaseShipment(db, s2.shipmentId);
deliverShipment(db, s2.shipmentId);
expectError("T-SQ-CXL-03", "P0-01: إلغاء شحنة مسلَّمة → E-CXL-02", () =>
  cancelShipment(db, s2.shipmentId), ["E-CXL-02"]);

expectError("T-SQ-CXL-04", "P0-01: شحنة غير موجودة → E-CXL-01", () =>
  cancelShipment(db, 999999), ["E-CXL-01"]);

// E-GUARD-3503: عكس سببه الإلغاء قبل قلب الحالة يُرفض خارج العقد
const s3 = seedShipment(db, "T3");
releaseShipment(db, s3.shipmentId);
const rel3 = db.query(
  `SELECT id FROM stock_movements WHERE shipment_id = ? AND role = 'release' ORDER BY id LIMIT 1`
).get(s3.shipmentId) as any;
expectError("T-SQ-G-3503", "P0-01/E-GUARD-3503: عكس إلغاء قبل قلب الحالة", () =>
  db.run(
    `INSERT INTO stock_movements
       (shipment_id, decision_id, line_id, product_id, warehouse_id,
        role, reason, state, qty, reversal_target_id)
     VALUES (?, ?, ?, ?, ?, 'reversal', 'cancel_shipment', 'posted', 1, ?)`,
    [s3.shipmentId, s3.decisionId, s3.lineId, s3.productId, s3.warehouseId, rel3.id]
  ), ["E-GUARD-3503"]);

// التجميد يحجب الإلغاء → E-CXL-10
const s4 = seedShipment(db, "T4");
releaseShipment(db, s4.shipmentId);
db.run("UPDATE integrity_freeze_scopes SET is_frozen = 1 WHERE scope = 'movements'");
expectError("T-SQ-CXL-10", "P0-07: نطاق مجمد يحجب الإلغاء → E-CXL-10", () =>
  cancelShipment(db, s4.shipmentId), ["E-CXL-10"]);
db.run("UPDATE integrity_freeze_scopes SET is_frozen = 0 WHERE scope = 'movements'");

// CR-43: عكس جزئي يستنفد طاقة العكس → الإلغاء يفشل صاخباً E-CXL-09
const s5 = seedShipment(db, "T5", { qty: 10 });
releaseShipment(db, s5.shipmentId);
partialReversal(db, s5.shipmentId, s5.lineId, 4);
expectError("T-SQ-CXL-CR43", "P0-01/uq: عكس جزئي ثم إلغاء → E-CXL-09 (دليل CR-43)", () =>
  cancelShipment(db, s5.shipmentId), ["E-CXL-09"]);
// الحالة يجب أن تكون بقيت كما كانت (المعاملة تدحرجت)
const s5st = db.query("SELECT status FROM shipments WHERE id = ?").get(s5.shipmentId) as any;
record("T-SQ-CXL-CR43-ATOMIC", "P0-01: تدحرج كامل للمعاملة عند فشل الإلغاء", 
  s5st.status === "in_transit" || s5st.status === "planned" || s5st.status === "loading" ? "PASS" : "FAIL",
  `الحالة بعد التدحرج: ${s5st.status}`);
// CR-43: حتى العكس اليدوي الثاني مستحيل (الهدف الوحيد مستهلك) — استحكام كامل
expectError("T-SQ-CXL-CR43-LOCKED", "P0-01/uq: لا عكس ثانٍ ممكن أصلاً بعد الجزئي (دليل CR-43 الحاسم)", () =>
  partialReversal(db, s5.shipmentId, s5.lineId, 6), ["E-LOCK-404"]);

// ===== ب. بوابات الإدراج =====
const s6 = seedShipment(db, "T6", { with_decision: false });
db.run("INSERT INTO shipments (code, warehouse_id) VALUES ('T6-s2', ?)", [s6.warehouseId]);
const sh62 = (db.query("SELECT id FROM shipments WHERE code = 'T6-s2'").get() as any).id;
expectError("T-SQ-G-3501", "بوابة 3501: كمية غير موجبة", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
          VALUES (?, ?, ?, ?, 'release', 'x', 'posted', 0)`,
    [sh62, s6.rlId, s6.productId, s6.warehouseId]), ["E-GUARD-3501"]);

expectError("T-SQ-G-3502", "بوابة 3502: دور غير معروف", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
          VALUES (?, ?, ?, ?, 'theft', 'x', 'posted', 1)`,
    [sh62, s6.rlId, s6.productId, s6.warehouseId]), ["E-GUARD-3502"]);

expectError("T-SQ-G-3523", "بوابة 3523: تحرير بحالة draft", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
          VALUES (?, ?, ?, ?, 'release', 'x', 'draft', 1)`,
    [sh62, s6.rlId, s6.productId, s6.warehouseId]), ["E-GUARD-3523"]);

expectError("T-SQ-G-3625", "بوابة 3625: عكس بحالة draft", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
          VALUES (?, ?, ?, ?, 'reversal', 'x', 'draft', 1, 1)`,
    [sh62, s6.rlId, s6.productId, s6.warehouseId]), ["E-GUARD-3625"]);

expectError("T-SQ-G-3705", "بوابة 3705: استهلاك بحالة draft", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
          VALUES (?, ?, ?, ?, 'consume', 'x', 'draft', 1, 'R')`,
    [sh62, s6.rlId, s6.productId, s6.warehouseId]), ["E-GUARD-3705"]);

expectError("T-SQ-G-LOCK404", "E-LOCK-404: شحنة غير موجودة للحركة", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
          VALUES (999999, ?, ?, ?, 'release', 'x', 'posted', 1)`,
    [s6.rlId, s6.productId, s6.warehouseId]), ["E-LOCK-404"]);

// السقوف الثلاثة
const s7 = seedShipment(db, "T7", { qty_accepted_decision: 5, qty_accepted_request: 100, qty_accepted_line: 100, qty: 10 });
expectError("T-SQ-G-3621", "سقف القرار E-GUARD-3621 (صافٍ تراكمي)", () =>
  releaseShipment(db, s7.shipmentId), ["E-GUARD-3621"]);

const s8 = seedShipment(db, "T8", { qty_accepted_request: 5, qty_accepted_decision: 100, qty_accepted_line: 100, qty: 10 });
expectError("T-SQ-G-3622", "سقف الطلب E-GUARD-3622", () =>
  releaseShipment(db, s8.shipmentId), ["E-GUARD-3622"]);

const s9 = seedShipment(db, "T9", { qty_accepted_line: 5, qty_accepted_decision: 100, qty_accepted_request: 100, qty: 10 });
expectError("T-SQ-G-3623", "سقف سطر الطلب E-GUARD-3623", () =>
  releaseShipment(db, s9.shipmentId), ["E-GUARD-3623"]);

// فحوص العكس
const s10 = seedShipment(db, "T10");
releaseShipment(db, s10.shipmentId);
expectError("T-SQ-G-3602", "عكس بلا هدف E-GUARD-3602", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
          VALUES (?, ?, ?, ?, 'reversal', 'x', 'posted', 1)`,
    [s10.shipmentId, s10.lineId, s10.productId, s10.warehouseId]), ["E-GUARD-3602"]);

// هدف العكس من دور آخر (عكس موجود من إلغاء T1) وليس تحريراً → 3603
const anyReversalRow = db.query(
  `SELECT id FROM stock_movements WHERE role = 'reversal' LIMIT 1`
).get() as any;
expectError("T-SQ-G-3603", "D-RTN-1/3603: هدف العكس ليس تحريراً (دور عكس)", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
          VALUES (?, ?, ?, ?, 'reversal', 'x', 'posted', 1, ?)`,
    [s10.shipmentId, s10.lineId, s10.productId, s10.warehouseId, anyReversalRow.id]), ["E-GUARD-3603"]);

const rel10 = db.query(
  `SELECT id, qty FROM stock_movements WHERE shipment_id = ? AND role='release' ORDER BY id LIMIT 1`
).get(s10.shipmentId) as any;
expectError("T-SQ-G-3624", "عكس يتجاوز الصافي المتبقي E-GUARD-3624", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
          VALUES (?, ?, ?, ?, 'reversal', 'x', 'posted', ?, ?)`,
    [s10.shipmentId, s10.lineId, s10.productId, s10.warehouseId, Number(rel10.qty) + 1, rel10.id]),
  ["E-GUARD-3624"]);

expectOk("T-SQ-G-3624-OK", "عكس ضمن الصافي يُقبل", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
          VALUES (?, ?, ?, ?, 'reversal', 'manual_adjust', 'posted', 2, ?)`,
    [s10.shipmentId, s10.lineId, s10.productId, s10.warehouseId, rel10.id]));
expectError("T-SQ-G-UQ-REV", "uq_mov_reversal_target: ازدواج عكس على نفس الهدف", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, reversal_target_id)
          VALUES (?, ?, ?, ?, 'reversal', 'manual_adjust', 'posted', 1, ?)`,
    [s10.shipmentId, s10.lineId, s10.productId, s10.warehouseId, rel10.id]),
  ["E-CXL-09", "UNIQUE"], (msg) => /UNIQUE|E-CXL-09/.test(msg));

// ===== ج. P1-08/P1-09: التسليم والاستهلاك =====
const s11 = seedShipment(db, "T11");
releaseShipment(db, s11.shipmentId);
expectOk("T-SQ-DELIVER", "P1-08: التسليم ينشئ سلسلة استهلاك بمراجع فريدة", () =>
  deliverShipment(db, s11.shipmentId), (r) => {
    if (r.consume_count !== 1) return `consume_count=${r.consume_count}`;
    const c = db.query(
      `SELECT consume_ref FROM stock_movements WHERE shipment_id = ? AND role = 'consume'`
    ).get(s11.shipmentId) as any;
    return c?.consume_ref ? true : "لا consume_ref";
  });

expectError("T-SQ-G-3701", "3701: تسليم مزدوج مرفوض", () =>
  deliverShipment(db, s11.shipmentId), ["E-GUARD-3701"]);

expectError("T-SQ-G-3706", "P1-09/3706: تحرير بعد التسليم ممنوع", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
          VALUES (?, ?, ?, ?, 'release', 'x', 'posted', 1)`,
    [s11.shipmentId, s11.lineId, s11.productId, s11.warehouseId]), ["E-GUARD-3706"]);

expectError("T-SQ-G-3702", "3702: استهلاك بلا مرجع", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty)
          VALUES (?, ?, ?, ?, 'consume', 'x', 'posted', 1)`,
    [s11.shipmentId, s11.lineId, s11.productId, s11.warehouseId]), ["E-GUARD-3702"]);

expectError("T-SQ-G-3704", "3704: لا تحرير متاح بعد الاستهلاك الكامل عبر السلسلة", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
          VALUES (?, ?, ?, ?, 'consume', 'x', 'posted', 1, 'DUP-R')`,
    [s11.shipmentId, s11.lineId, s11.productId, s11.warehouseId]), ["E-GUARD-3704"]);

// سيناريو الاستهلاك اليدوي الجزئي: صافٍ متبقٍ موجب يفرّق 3703 عن 3704
const s11c = seedShipment(db, "T11c");
releaseShipment(db, s11c.shipmentId);
db.run("UPDATE shipments SET status = 'delivered' WHERE id = ?", [s11c.shipmentId]);
expectOk("T-SQ-G-3703-PREP", "استهلاك يدوي جزئي ضمن الصافي يُقبل", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
          VALUES (?, ?, ?, ?, 'consume', 'manual', 'posted', 6, 'REF-A')`,
    [s11c.shipmentId, s11c.lineId, s11c.productId, s11c.warehouseId]));
expectError("T-SQ-G-3703", "3703: استهلاك يتجاوز الصافي المتبقي (6 من 10 مستهلكة)", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
          VALUES (?, ?, ?, ?, 'consume', 'manual', 'posted', 5, 'REF-B')`,
    [s11c.shipmentId, s11c.lineId, s11c.productId, s11c.warehouseId]), ["E-GUARD-3703"]);

expectError("T-SQ-UQ-CONSUME", "uq_mov_consume_once: تكرار مرجع استهلاك فوق نطاق متبقٍ موجب", () =>
  db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
          VALUES (?, ?, ?, ?, 'consume', 'manual', 'posted', 1, 'REF-A')`,
    [s11c.shipmentId, s11c.lineId, s11c.productId, s11c.warehouseId]),
  ["UNIQUE", "constraint"], (msg) => /UNIQUE/.test(msg));

expectError("T-SQ-G-3707", "3707: استهلاك على شحنة غير مسلَّمة", () => {
  const s = seedShipment(db, "T11b");
  return db.run(`INSERT INTO stock_movements (shipment_id, line_id, product_id, warehouse_id, role, reason, state, qty, consume_ref)
          VALUES (?, ?, ?, ?, 'consume', 'x', 'posted', 1, 'RX')`,
    [s.shipmentId, s.lineId, s.productId, s.warehouseId]);
}, ["E-GUARD-3707"]);

// ===== د. P0-07: مشغلات التجميد الثلاثون + ترتيب NULL =====
const frzCount = (db.query(
  `SELECT COUNT(*) AS c FROM sqlite_master WHERE type='trigger' AND name LIKE 'smtg_frz_%'`
).get() as any).c;
record("T-SQ-FRZ-COUNT", "P0-07: عدد مشغلات التجميد = 30",
  frzCount === 30 ? "PASS" : "FAIL", `العدد ${frzCount}`);

db.run("UPDATE integrity_freeze_scopes SET is_frozen = 1 WHERE scope = 'catalog'");
expectError("T-SQ-FRZ-03", "E-FRZ-03: كتابة على نطاق مجمد", () =>
  db.run("INSERT INTO products (code, name) VALUES ('T12-p', 'x')"), ["E-FRZ-03"]);
db.run("UPDATE integrity_freeze_scopes SET is_frozen = 0 WHERE scope = 'catalog'");

// اختبار E-FRZ-02 عبر حذف صف النطاق (حراسة أخطاء SQL قابلة للتراجع)
db.run("DELETE FROM integrity_freeze_scopes WHERE scope = 'warehouses'");
expectError("T-SQ-FRZ-02", "E-FRZ-02: نطاق غير معرف (ترتيب NULL قبل المقارنة)", () =>
  db.run("INSERT INTO warehouses (code, name) VALUES ('T12-w', 'x')"), ["E-FRZ-02"]);
db.run("INSERT INTO integrity_freeze_scopes (scope, is_frozen) VALUES ('warehouses', 0)");

expectError("T-SQ-FRZ-01", "E-FRZ-01: نطاق NULL يغلق البوابة دوماً", () =>
  gateCheck(db, null, "INSERT"), ["E-FRZ-01"]);

// ===== هـ. P1-01/P1-03: الحصانة =====
const s13 = seedShipment(db, "T13");
releaseShipment(db, s13.shipmentId);
const mov13 = db.query(
  `SELECT id FROM stock_movements WHERE shipment_id = ? AND role='release' LIMIT 1`
).get(s13.shipmentId) as any;
expectError("T-SQ-G-3543", "P1-03/3543: committed_by محصّن على الملتزمة", () =>
  db.run("UPDATE stock_movements SET committed_by = 'attacker' WHERE id = ?", [mov13.id]),
  ["E-GUARD-3543"]);

expectError("T-SQ-G-3530-STATE", "P1-03/3530: قلب حالة الملتزمة ممنوع", () =>
  db.run("UPDATE stock_movements SET state = 'draft' WHERE id = ?", [mov13.id]),
  ["E-GUARD-3530", "E-RIMM-01"]);

expectError("T-SQ-RIMM-01", "P1-01/E-RIMM-01: code الشحنة محصّن", () =>
  db.run("UPDATE shipments SET code = 'hacked' WHERE id = ?", [s13.shipmentId]),
  ["E-RIMM-01"]);

expectError("T-SQ-MOVIMM-02", "P1-03/E-MOV-IMM-02: حذف حركة ملتزمة", () =>
  db.run("DELETE FROM stock_movements WHERE id = ?", [mov13.id]),
  ["E-MOV-IMM-02", "E-RIMM-02"]);

expectError("T-SQ-RIMM-02", "P1-01/E-RIMM-02: حذف جدول يحمل أعمدة محصّنة", () =>
  db.run("DELETE FROM shipments WHERE id = ?", [s13.shipmentId]),
  ["E-RIMM-02", "E-MOV-IMM-02"]);

// ===== و. P1-10: التدقيق والكتابات اليتيمة =====
const audCount = (db.query(
  `SELECT COUNT(*) AS c FROM sqlite_master WHERE type='trigger' AND name LIKE 'smtg_audit_%'`
).get() as any).c;
record("T-SQ-AUD-COUNT", "P1-10: عدد مشغلات التدقيق = 30",
  audCount === 30 ? "PASS" : "FAIL", `العدد ${audCount}`);

const wCount = (db.query("SELECT COUNT(*) AS c FROM write_audit_sqlite").get() as any).c;
record("T-SQ-AUD-ROWS", "P1-10: عمليات الكتابة الموثقة > 0",
  wCount > 0 ? "PASS" : "FAIL", `الصفوف ${wCount}`);

// كتابة يتيمة بلا شريك مزامنة داخل النافذة
db.run("INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('products', 'I', 777, CAST(strftime('%s','now') AS INTEGER))");
const orphans = db.query(
  "SELECT COUNT(*) AS c FROM v_sqlite_orphan_writes WHERE table_name = 'products' AND pk = 777"
).get() as any;
record("T-SQ-ORPHAN-DETECT", "P1-10: v_sqlite_orphan_writes يكشف الكتابة اليتيمة",
  orphans.c === 1 ? "PASS" : "FAIL", `المكتشفة ${orphans.c}`);
// شريك مزامنة داخل ±5 ثوانٍ يرفع العلم عنها
db.run("INSERT INTO sync_log (table_name, pk, at) VALUES ('products', 777, CAST(strftime('%s','now') AS INTEGER))");
const orphans2 = db.query(
  "SELECT COUNT(*) AS c FROM v_sqlite_orphan_writes WHERE table_name = 'products' AND pk = 777"
).get() as any;
record("T-SQ-ORPHAN-CLEAR", "P1-10: الشريك داخل النافذة يزيل صف اليتيم",
  orphans2.c === 0 ? "PASS" : "FAIL", `المتبقية ${orphans2.c}`);

// ===== ز. P1-04: تدقيق مجموعات التصحيح =====
db.run("INSERT INTO correction_groups (code, qty) VALUES ('cg-parent', 100)");
const cgP = (db.query("SELECT last_insert_rowid() AS id").get() as any).id;
db.run("INSERT INTO correction_groups (code, parent_group_id, qty) VALUES ('cg-child-up', ?, 1000)", [cgP]);
db.run("INSERT INTO correction_groups (code, parent_group_id, qty) VALUES ('cg-child-down', ?, 10)", [cgP]);
const tenfold = db.query(
  "SELECT group_code, tenfold_signature FROM v_correction_group_audit WHERE parent_id = ?"
).all(cgP) as any[];
const ok10 = tenfold.length === 2 &&
  tenfold.some((r) => r.tenfold_signature === "TENFOLD_UP") &&
  tenfold.some((r) => r.tenfold_signature === "TENFOLD_DOWN");
record("T-SQ-CORR-10X", "P1-04: كشف العشرة أضعاف (نص موحد للمحركين)",
  ok10 ? "PASS" : "FAIL", JSON.stringify(tenfold));

// ===== الحصيلة =====
const pass = results.filter((r) => r.status === "PASS").length;
const fail = results.filter((r) => r.status === "FAIL").length;
console.log(`\n=== SQLITE RESULT: ${pass} PASS / ${fail} FAIL / ${results.length} TOTAL ===`);
await Bun.write("/home/z/my-project/v511-sandbox/reports/sqlite_tests.txt",
  results.map((r) => `${r.status} [${r.id}] ${r.name} — ${r.detail}`).join("\n") +
  `\nTOTAL: ${pass} PASS / ${fail} FAIL\n`);
process.exit(fail > 0 ? 1 : 0);
