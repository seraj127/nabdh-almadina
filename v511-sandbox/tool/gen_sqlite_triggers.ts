// مولد مشغلات SQLite: 30 تجميد + 30 تدقيق (10 جداول × 3 أحداث)
// يكتب الملف النهائي sqlite/10_freeze_audit.sql — مع الترتيب الملزم:
// فحص الوجود (NULL → E-FRZ-02) قبل أي مقارنة على قيمة النطاق (درس الجودة)
import { mkdirSync, writeFileSync } from "node:fs";

const TABLES: Array<[string, string, string]> = [
  // [جدول، نطاق، عمود المفتاح]
  ["products", "catalog", "id"],
  ["warehouses", "warehouses", "id"],
  ["requests", "requests", "id"],
  ["request_lines", "requests", "id"],
  ["decisions", "decisions", "id"],
  ["shipments", "shipments", "id"],
  ["shipment_lines", "shipments", "id"],
  ["stock_movements", "movements", "id"],
  ["correction_groups", "movements", "id"],
  ["correction_group_items", "movements", "id"],
];

const EVENT_OP: Record<string, string> = { bi: "INSERT", bu: "UPDATE", bd: "DELETE" };
const AUDIT_OP: Record<string, string> = { ai: "I", au: "U", ad: "D" };

let out = `-- ============================================================
-- v5.11 Sandbox — sqlite/10_freeze_audit.sql (مولَّد)
-- P0-07: 30 مشغل تجميد (10 جداول × 3 أحداث) — التكافؤ مع نسخة PG
-- P1-10: 30 مشغل تدقيق AFTER (كشف لا منع)
-- الترتيب الملزم: E-FRZ-02 (فحص الوجود/NULL) قبل E-FRZ-03 (مقارنة القيمة)
-- ============================================================

`;

for (const [tbl, scope, pk] of TABLES) {
  for (const [sfx, op] of Object.entries(EVENT_OP)) {
    out += `CREATE TRIGGER smtg_frz_${tbl}_${sfx} BEFORE ${op} ON ${tbl}
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = '${scope}') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق ${scope} غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (${op})') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = '${scope}') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق ${scope} مجمد — الكتابة مرفوضة (${op})') END;
END;

`;
  }
}

for (const [tbl, scope, pk] of TABLES) {
  const rowSrc = (e: string) => (e === "ad" ? `OLD.${pk}` : `NEW.${pk}`);
  out += `CREATE TRIGGER smtg_audit_${tbl}_ai AFTER INSERT ON ${tbl}
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('${tbl}', 'I', NEW.${pk}, CAST(strftime('%s','now') AS INTEGER));
END;

`;
  out += `CREATE TRIGGER smtg_audit_${tbl}_au AFTER UPDATE ON ${tbl}
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('${tbl}', 'U', NEW.${pk}, CAST(strftime('%s','now') AS INTEGER));
END;

`;
  out += `CREATE TRIGGER smtg_audit_${tbl}_ad AFTER DELETE ON ${tbl}
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('${tbl}', 'D', OLD.${pk}, CAST(strftime('%s','now') AS INTEGER));
END;

`;
}

mkdirSync("/home/z/my-project/v511-sandbox/sqlite", { recursive: true });
writeFileSync("/home/z/my-project/v511-sandbox/sqlite/10_freeze_audit.sql", out);
console.log(`generated: ${out.length} bytes, ${TABLES.length * 6} triggers`);
