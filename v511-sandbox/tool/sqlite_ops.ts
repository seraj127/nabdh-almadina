// ============================================================
// v511-sandbox/tool/sqlite_ops.ts
// العقد الموازي على SQLite: بوابة التجميد + عقد الإلغاء الذري (BEGIN IMMEDIATE)
// + سلسلة التسليم/الاستهلاك + سقالات البذر (كل شيء يعلن هويته)
// ============================================================
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

const DIR = "/home/z/my-project/v511-sandbox/sqlite";

export function createDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const f of ["00_schema.sql", "10_freeze_audit.sql", "20_gates_imm.sql"]) {
    db.exec(readFileSync(`${DIR}/${f}`, "utf8"));
  }
  return db;
}

// ---------- P0-07: بوابة الكتابة (المكافئ الدالّي للنسخة الدالية) ----------
export function gateCheck(db: Database, scope: string | null, event: string): void {
  // E-FRZ-01: NULL أولاً
  if (scope === null || scope === undefined) {
    throw new Error(`E-FRZ-01: نطاق التجميد NULL — البوابة مغلقة دوماً (${event})`);
  }
  // E-FRZ-02: فحص الوجود قبل المقارنة (ترتيب ملزم — لا تسرب NULL)
  const row = db
    .query("SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = ?")
    .get(scope) as { is_frozen: number } | undefined;
  if (!row) {
    throw new Error(
      `E-FRZ-02: النطاق ${scope} غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (${event})`
    );
  }
  // E-FRZ-03: النطاق مجمد
  if (row.is_frozen === 1) {
    throw new Error(`E-FRZ-03: النطاق ${scope} مجمد — الكتابة مرفوضة (${event})`);
  }
}

// ---------- سقالة بذر: منتج/مستودع/طلب/قرار/شحنة ----------
export interface SeedOpts {
  qty_accepted_request?: number;
  qty_accepted_line?: number;
  qty_accepted_decision?: number;
  with_decision?: boolean;
  qty?: number;
}
export function seedShipment(db: Database, tag: string, opts: SeedOpts = {}) {
  const qty = opts.qty ?? 10;
  db.run("INSERT INTO products (code, name) VALUES (?, ?)", [`${tag}-p`, `${tag} product`]);
  const productId = (db.query("SELECT last_insert_rowid() AS id").get() as any).id;
  db.run("INSERT INTO warehouses (code, name) VALUES (?, ?)", [`${tag}-w`, `${tag} wh`]);
  const warehouseId = (db.query("SELECT last_insert_rowid() AS id").get() as any).id;
  db.run("INSERT INTO requests (code, qty_accepted) VALUES (?, ?)", [
    `${tag}-r`,
    opts.qty_accepted_request ?? 100,
  ]);
  const requestId = (db.query("SELECT last_insert_rowid() AS id").get() as any).id;
  db.run("INSERT INTO request_lines (request_id, product_id, qty_requested, qty_accepted) VALUES (?, ?, ?, ?)", [
    requestId, productId, qty, opts.qty_accepted_line ?? 100,
  ]);
  const rlId = (db.query("SELECT last_insert_rowid() AS id").get() as any).id;
  let decisionId: number | null = null;
  if (opts.with_decision !== false) {
    db.run("INSERT INTO decisions (code, role, reason, request_id, qty_accepted) VALUES (?, ?, ?, ?, ?)", [
      `${tag}-d`, "supervisor", "issue", requestId, opts.qty_accepted_decision ?? 100,
    ]);
    decisionId = (db.query("SELECT last_insert_rowid() AS id").get() as any).id;
  }
  db.run("INSERT INTO shipments (code, warehouse_id) VALUES (?, ?)", [`${tag}-s`, warehouseId]);
  const shipmentId = (db.query("SELECT last_insert_rowid() AS id").get() as any).id;
  db.run("INSERT INTO shipment_lines (shipment_id, request_line_id, decision_id, product_id, qty) VALUES (?, ?, ?, ?, ?)", [
    shipmentId, rlId, decisionId, productId, qty,
  ]);
  const lineId = (db.query("SELECT last_insert_rowid() AS id").get() as any).id;
  return { productId, warehouseId, requestId, rlId, decisionId, shipmentId, lineId, qty };
}

// ---------- سقالة: تحرير كامل لأسطر الشحنة ----------
export function releaseShipment(db: Database, shipmentId: number, actor = "system") {
  db.run("BEGIN IMMEDIATE");
  try {
    gateCheck(db, "movements", "INSERT");
    const wh = (db.query("SELECT warehouse_id FROM shipments WHERE id = ?").get(shipmentId) as any)
      .warehouse_id;
    const lines = db
      .query("SELECT * FROM shipment_lines WHERE shipment_id = ? ORDER BY id")
      .all(shipmentId) as any[];
    for (const l of lines) {
      db.run(
        `INSERT INTO stock_movements
           (shipment_id, decision_id, line_id, product_id, warehouse_id, role, reason, state, qty, committed_by)
         VALUES (?, ?, ?, ?, ?, 'release', 'shipment_release', 'posted', ?, ?)`,
        [shipmentId, l.decision_id, l.id, l.product_id, wh, l.qty, actor]
      );
    }
    db.run("COMMIT");
    return { released_lines: lines.length };
  } catch (e) {
    db.run("ROLLBACK");
    throw e;
  }
}

// ---------- سقالة: عكس جزئي يدوي ----------
export function partialReversal(
  db: Database, shipmentId: number, lineId: number, qty: number, actor = "system"
): number {
  const rel = db
    .query(
      `SELECT m.* FROM stock_movements m
        WHERE m.shipment_id = ? AND m.line_id = ? AND m.role = 'release' AND m.state = 'posted'
          AND NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reversal_target_id = m.id)
        ORDER BY m.id LIMIT 1`
    )
    .get(shipmentId, lineId) as any;
  if (!rel) throw new Error(`E-LOCK-404: لا حركة تحرير قابلة للعكس للسطر ${lineId}`);
  db.run(
    `INSERT INTO stock_movements
       (shipment_id, decision_id, line_id, product_id, warehouse_id,
        role, reason, state, qty, reversal_target_id, committed_by)
     VALUES (?, ?, ?, ?, ?, 'reversal', 'manual_adjust', 'posted', ?, ?, ?)`,
    [shipmentId, rel.decision_id, lineId, rel.product_id, rel.warehouse_id, qty, rel.id, actor]
  );
  return (db.query("SELECT last_insert_rowid() AS id").get() as any).id;
}

// ---------- P1-08: سلسلة التسليم/الاستهلاك ----------
export function deliverShipment(db: Database, shipmentId: number, actor = "system") {
  db.run("BEGIN IMMEDIATE");
  try {
    gateCheck(db, "shipments", "UPDATE");
    gateCheck(db, "movements", "INSERT");
    const sh = db.query("SELECT * FROM shipments WHERE id = ?").get(shipmentId) as any;
    if (!sh) throw new Error(`E-LOCK-404: الشحنة ${shipmentId} غير موجودة`);
    if (["cancelled", "delivered"].includes(sh.status)) {
      throw new Error(`E-GUARD-3701: حالة الشحنة ${sh.status} لا تسمح بالتسليم`);
    }
    // قلب الحالة أولاً (بوابة 3707 تسمح فقط للمسلَّمة)
    db.run("UPDATE shipments SET status = 'delivered' WHERE id = ?", [shipmentId]);
    const rels = db
      .query(
        `SELECT m.* FROM stock_movements m
          WHERE m.shipment_id = ? AND m.role = 'release' AND m.state = 'posted'
          ORDER BY m.id`
      )
      .all(shipmentId) as any[];
    let count = 0, qtyTotal = 0;
    for (const rel of rels) {
      const rev = (db
        .query(
          `SELECT COALESCE(SUM(r.qty), 0) AS v FROM stock_movements r
            WHERE r.reversal_target_id = ? AND r.state = 'posted'`
        )
        .get(rel.id) as any).v;
      const net = rel.qty - rev;
      if (net > 0) {
        db.run(
          `INSERT INTO stock_movements
             (shipment_id, decision_id, line_id, product_id, warehouse_id,
              role, reason, state, qty, consume_ref, committed_by)
           VALUES (?, ?, ?, ?, ?, 'consume', 'consume_on_delivery', 'posted', ?, ?, ?)`,
          [shipmentId, rel.decision_id, rel.line_id, rel.product_id, rel.warehouse_id,
           net, `DLY-${shipmentId}-${rel.id}`, actor]
        );
        count++; qtyTotal += net;
      }
    }
    db.run("COMMIT");
    return { status: "delivered", consume_count: count, consumed_qty: qtyTotal };
  } catch (e) {
    db.run("ROLLBACK");
    throw e;
  }
}

// ---------- P0-01: عقد إلغاء الشحنة الذري (BEGIN IMMEDIATE) ----------
export function cancelShipment(db: Database, shipmentId: number, actor = "system") {
  db.run("BEGIN IMMEDIATE");
  try {
    // بوابة التجميد عند المدخل → E-CXL-10
    try {
      gateCheck(db, "shipments", "UPDATE");
      gateCheck(db, "movements", "INSERT");
    } catch (e: any) {
      throw new Error(`E-CXL-10: الإلغاء محجوب بالتجميد — ${e.message}`);
    }

    // الترتيب الملزم: shipments → shipment_lines (تصاعدياً) → decisions → stock_movements
    const shipment = db.query("SELECT * FROM shipments WHERE id = ?").get(shipmentId) as any;
    if (!shipment) {
      throw new Error(`E-CXL-01: الشحنة ${shipmentId} غير موجودة (E-LOCK-404)`);
    }
    const lines = db
      .query("SELECT * FROM shipment_lines WHERE shipment_id = ? ORDER BY id")
      .all(shipmentId) as any[];
    db.query(
      `SELECT d.id FROM decisions d WHERE d.id IN (
         SELECT sl.decision_id FROM shipment_lines sl
          WHERE sl.shipment_id = ? AND sl.decision_id IS NOT NULL) ORDER BY d.id`
    ).all(shipmentId);
    db.query("SELECT id FROM stock_movements WHERE shipment_id = ? ORDER BY id").all(shipmentId);

    // فحص الحالة بعد القفل
    if (["cancelled", "delivered"].includes(shipment.status)) {
      throw new Error(`E-CXL-02: حالة الشحنة ${shipment.status} لا تسمح بالإلغاء`);
    }

    // E-CXL-03: قرار غير متسق
    const badDecision = db
      .query(
        `SELECT sl.id FROM shipment_lines sl
          WHERE sl.shipment_id = ? AND sl.decision_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM decisions d
                             WHERE d.id = sl.decision_id
                               AND d.request_id = (SELECT rl.request_id
                                                     FROM request_lines rl
                                                    WHERE rl.id = sl.request_line_id))`
      )
      .get(shipmentId);
    if (badDecision) throw new Error("E-CXL-03: قرار سطر غير متسق مع طلب سطر الطلب");

    // E-CXL-04: انضباط مصدر الكمية — أسطر العملية الحالية فقط
    const foreign = db
      .query(
        `SELECT m.id FROM stock_movements m
          WHERE m.line_id IN (SELECT id FROM shipment_lines WHERE shipment_id = ?)
            AND m.shipment_id IS NOT ?`
      )
      .get(shipmentId, shipmentId);
    if (foreign) {
      throw new Error("E-CXL-04: حركات مرتبطة بأسطر العملية من شحنة أخرى — خرق مصدر الكمية");
    }

    // الخطوة الملزمة أولاً: قلب الحالة قبل حركات العكس (E-GUARD-3503 ذاتياً)
    db.run("UPDATE shipments SET status = 'cancelled' WHERE id = ?", [shipmentId]);

    // العكس الكامل للصافي (D-REV-1)
    let reversedLines = 0, reversedQty = 0;
    for (const line of lines) {
      const net = (db
        .query(
          `SELECT COALESCE(SUM(CASE WHEN role = 'release' THEN qty
                                    WHEN role = 'reversal' THEN -qty ELSE 0 END), 0) AS v
             FROM stock_movements WHERE line_id = ? AND state = 'posted'`
        )
        .get(line.id) as any).v;
      let remaining = net;
      if (remaining > 0) {
        const rels = db
          .query(
            `SELECT m.* FROM stock_movements m
              WHERE m.line_id = ? AND m.role = 'release' AND m.state = 'posted'
                AND NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reversal_target_id = m.id)
              ORDER BY m.id`
          )
          .all(line.id) as any[];
        for (const rel of rels) {
          if (remaining <= 0) break;
          const alloc = Math.min(remaining, rel.qty);
          try {
            db.run(
              `INSERT INTO stock_movements
                 (shipment_id, decision_id, line_id, product_id, warehouse_id,
                  role, reason, state, qty, reversal_target_id, committed_by)
               VALUES (?, ?, ?, ?, ?, 'reversal', 'cancel_shipment', 'posted', ?, ?, ?)`,
              [shipmentId, line.decision_id, line.id, line.product_id, shipment.warehouse_id,
               alloc, rel.id, actor]
            );
            remaining -= alloc;
            reversedLines++;
            reversedQty += alloc;
          } catch (e: any) {
            const msg = String(e.message);
            if (/UNIQUE constraint failed/.test(msg)) {
              throw new Error(`E-CXL-09: ازدواج عكس على الهدف ${rel.id}`);
            }
            if (msg.startsWith("E-GUARD-3621")) throw new Error(`E-CXL-05: ${msg}`);
            if (msg.startsWith("E-GUARD-3622")) throw new Error(`E-CXL-06: ${msg}`);
            if (msg.startsWith("E-GUARD-3623")) throw new Error(`E-CXL-07: ${msg}`);
            if (msg.startsWith("E-GUARD-3624")) throw new Error(`E-CXL-08: ${msg}`);
            throw e;
          }
        }
        if (remaining > 0) {
          throw new Error(
            `E-CXL-09: استنفدت طاقة العكس للسطر ${line.id} — المتبقي ${remaining} (قيد العكس الواحد لكل هدف)`
          );
        }
      }
    }

    db.run("COMMIT");
    return {
      shipment_id: shipmentId, status: "cancelled",
      lines_reversed: reversedLines, qty_reversed: reversedQty, actor,
    };
  } catch (e) {
    db.run("ROLLBACK");
    throw e;
  }
}
