// ============================================================================
// v5.11 Sandbox Verification — SQLite side (bun:sqlite)
// يولّد 30 مشغل تجميد (10 جداول × 3 أحداث) + 30 مشغل تدقيق، ثم يشغّل السيناريوهات
// ============================================================================
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';

const DDL = readFileSync(new URL('./01_schema_and_triggers.sql', import.meta.url), 'utf8');
const results = [];
const pass = (id, note) => { results.push({ id, ok: true }); console.log(`PASS  ${id}  ${note ?? ''}`); };
const fail = (id, note) => { results.push({ id, ok: false }); console.log(`FAIL  ${id}  ${note ?? ''}`); };

const db = new Database(':memory:');
db.exec(DDL);

// ── توليد 30 مشغل تجميد + 30 مشغل تدقيق (10 جداول × 3 أحداث) ────────────────
const GUARDED = [
  ['orders', 'orders'], ['shipments', 'orders'], ['shipment_lines', 'orders'],
  ['shipment_decisions', 'orders'], ['stock_movements', 'orders'],
  ['payments', 'payments'], ['wallet_transactions', 'payments'],
  ['products', 'master_data'], ['inventory', 'inventory'], ['coupons', 'pricing'],
];
let gen = '';
for (const [table, scope] of GUARDED) {
  for (const ev of ['INSERT', 'UPDATE', 'DELETE']) {
    const ref = ev === 'DELETE' ? 'OLD' : 'NEW';
    gen += `
CREATE TRIGGER frz_${table}_${ev.toLowerCase()} BEFORE ${ev} ON ${table} BEGIN
  SELECT CASE
    WHEN (SELECT COUNT(*) FROM integrity_freeze_scopes WHERE scope='${scope}') <> 1
      THEN RAISE(ABORT, 'E-FRZ-02: scope ${scope} not registered (fail closed)')
    WHEN (SELECT COUNT(*) FROM integrity_freeze_flags WHERE scope='${scope}' AND frozen=1) > 0
      THEN RAISE(ABORT, 'E-FRZ-03: scope ${scope} is frozen (fail closed)')
  END;
END;`;
  }
  gen += `
CREATE TRIGGER audit_${table}_insert AFTER INSERT ON ${table} BEGIN
  INSERT INTO smtg_write_audit (table_name, op, row_key) VALUES ('${table}','INSERT', CAST(NEW.id AS TEXT));
END;
CREATE TRIGGER audit_${table}_update AFTER UPDATE ON ${table} BEGIN
  INSERT INTO smtg_write_audit (table_name, op, row_key) VALUES ('${table}','UPDATE', CAST(NEW.id AS TEXT));
END;
CREATE TRIGGER audit_${table}_delete AFTER DELETE ON ${table} BEGIN
  INSERT INTO smtg_write_audit (table_name, op, row_key) VALUES ('${table}','DELETE', CAST(OLD.id AS TEXT));
END;`;
}
db.exec(gen);

const expectAbort = (id, code, fn) => {
  try { fn(); fail(id, `expected ${code} but succeeded`); }
  catch (e) {
    if (String(e.message).includes(code)) pass(id, `${code} raised by engine`);
    else fail(id, `expected ${code}, got: ${e.message}`);
  }
};
const expectOk = (id, fn, check) => {
  try { const r = fn(); if (!check || check(r) === true) pass(id); else fail(id, String(check(r))); }
  catch (e) { fail(id, `unexpected error: ${e.message}`); }
};

console.log('── S-01: عدّ المشغلات المولدة ──');
const frzCnt = db.prepare(`SELECT COUNT(*) c FROM sqlite_master WHERE type='trigger' AND name LIKE 'frz_%'`).get().c;
const audCnt = db.prepare(`SELECT COUNT(*) c FROM sqlite_master WHERE type='trigger' AND name LIKE 'audit_%'`).get().c;
const tables = db.prepare(`SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name IN ('orders','shipments','shipment_lines','shipment_decisions','stock_movements','payments','wallet_transactions','products','inventory','coupons')`).get().c;
if (Number(frzCnt) === 30 && Number(audCnt) === 30 && Number(tables) === 10)
  pass('S-01 30 freeze triggers + 30 audit triggers over exactly 10 guarded tables (10×3)', `frz=${frzCnt} aud=${audCnt} tables=${tables}`);
else fail('S-01', `frz=${frzCnt} aud=${audCnt} tables=${tables}`);

console.log('── S-02: بوابة الكتابة Fail Closed ──');
// بيانات موجودة قبل التجميد — المشغلات لكل صف فلا تُطلق على جداول فارغة
expectOk('S-02-pre seed rows before freeze', () => {
  db.prepare(`INSERT INTO products (sku, qty) VALUES ('P-1', 3)`).run();
  db.prepare(`INSERT INTO inventory (sku, qty) VALUES ('INV-1', 3)`).run();
});
db.prepare(`INSERT INTO integrity_freeze_flags (scope, frozen, reason, frozen_by) VALUES ('inventory',1,'verify','sandbox')`).run();
db.prepare(`INSERT INTO integrity_freeze_flags (scope, frozen, reason, frozen_by) VALUES ('master_data',1,'verify','sandbox')`).run();
expectAbort('S-02a E-FRZ-03 frozen INSERT blocked', 'E-FRZ-03', () => db.prepare(`INSERT INTO inventory (sku, qty) VALUES ('SKU-1', 5)`).run());
expectAbort('S-02b E-FRZ-03 frozen UPDATE blocked', 'E-FRZ-03', () => db.prepare(`UPDATE products SET qty=1 WHERE id=1`).run());
expectAbort('S-02c E-FRZ-03 frozen DELETE blocked', 'E-FRZ-03', () => db.prepare(`DELETE FROM inventory WHERE id=1`).run());
// نطاق متقاعد: حذف النطاق من السجل → الفشل المغلق E-FRZ-02
expectOk('S-02-pre2 unfreeze inventory for retire test', () => {
  db.prepare(`DELETE FROM integrity_freeze_flags WHERE scope='inventory'`).run();
  db.prepare(`DELETE FROM integrity_freeze_scopes WHERE scope='inventory'`).run();
});
expectAbort('S-02d E-FRZ-02 retired/unknown scope refused (fail closed)', 'E-FRZ-02', () => db.prepare(`INSERT INTO inventory (sku, qty) VALUES ('SKU-2', 1)`).run());
db.prepare(`INSERT INTO integrity_freeze_scopes (scope) VALUES ('inventory')`).run();
db.prepare(`DELETE FROM integrity_freeze_flags WHERE scope='master_data'`).run();
expectOk('S-02e registered + unfrozen scope admits writes', () => db.prepare(`INSERT INTO inventory (sku, qty) VALUES ('SKU-2', 1)`).run());

console.log('── S-03..S-05: سياسة الحالة + ترتيب الوجود + سقوف ──');
db.prepare(`INSERT INTO orders (total_qty) VALUES (40)`).run();
db.prepare(`INSERT INTO shipments (order_id, status) VALUES (1,'created')`).run();
db.prepare(`INSERT INTO shipment_lines (shipment_id, line_no, qty) VALUES (1,1,6)`).run();
db.prepare(`INSERT INTO shipment_lines (shipment_id, line_no, qty) VALUES (1,2,10)`).run();

expectAbort('S-03a E-GUARD-3705 draft state refused', 'E-GUARD-3705',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty) VALUES (1,1,'release','cancel','draft',1)`).run());
expectAbort('S-03b E-GUARD-3523 unknown pair refused', 'E-GUARD-3523',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty) VALUES (1,1,'release','unknown','posted',1)`).run());
expectAbort('S-03c E-GUARD-3701 existence check precedes state check', 'E-GUARD-3701',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty) VALUES (999,NULL,'release','cancel','posted',1)`).run());

// سقوف: سطر → قرار (بإسناد العكس عبر الهدف) → طلب
expectAbort('S-04a E-GUARD-3623 line ceiling (7 > 6)', 'E-GUARD-3623',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty) VALUES (1,1,'release','cancel','posted',7)`).run());
db.prepare(`INSERT INTO shipment_decisions (shipment_id, kind, state, qty) VALUES (1,'cancel','posted',10)`).run();
expectOk('S-04b release 6 of decision 10 accepted',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty) VALUES (1,1,1,'release','cancel','posted',6)`).run());
expectAbort('S-04c E-GUARD-3621 decision ceiling (6+5 > 10)', 'E-GUARD-3621',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty) VALUES (1,2,1,'release','cancel','posted',5)`).run());
expectAbort('S-04d E-GUARD-3520 partial reversal refused', 'E-GUARD-3520',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty, reversal_target_id) VALUES (1,1,'reversal','correction','posted',4,1)`).run());
expectAbort('S-04e E-GUARD-3624 over-reversal refused', 'E-GUARD-3624',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty, reversal_target_id) VALUES (1,1,'reversal','correction','posted',7,1)`).run());
expectOk('S-04f FULL reversal (6) accepted — D-REV-1 preserved',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty, reversal_target_id) VALUES (1,1,'reversal','correction','posted',6,1)`).run());
expectOk('S-04g no double-count: re-release 6 passes line ceiling after full reversal',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty) VALUES (1,1,1,'release','return','posted',6)`).run());

// 3622: طلب مخصص إجماليه 5
db.prepare(`INSERT INTO orders (total_qty) VALUES (5)`).run();               // order 2
db.prepare(`INSERT INTO shipments (order_id, status) VALUES (2,'created')`).run(); // ship 2
db.prepare(`INSERT INTO shipment_lines (shipment_id, line_no, qty) VALUES (2,1,5)`).run(); // line 3
db.prepare(`INSERT INTO shipments (order_id, status) VALUES (2,'created')`).run(); // ship 3
db.prepare(`INSERT INTO shipment_lines (shipment_id, line_no, qty) VALUES (3,1,5)`).run(); // line 4
expectOk('S-04h first shipment within order ceiling (5 of 5)',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty) VALUES (2,3,'release','cancel','posted',5)`).run());
expectAbort('S-04i E-GUARD-3622 order ceiling across shipments (5+5 > 5)', 'E-GUARD-3622',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty) VALUES (3,4,'release','cancel','posted',5)`).run());

console.log('── S-06: سلسلة consume + الفهرس الجزئي ──');
expectAbort('S-06a E-GUARD-3703 consume without target', 'E-GUARD-3703',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty) VALUES (1,1,'consume','shipment','posted',1)`).run());
expectAbort('S-06b E-GUARD-3704 consume of non-release target', 'E-GUARD-3704',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty, consume_target_id) VALUES (1,1,'consume','shipment','posted',1,2)`).run());
expectOk('S-06c consume of posted release accepted',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty, consume_target_id) VALUES (1,1,'consume','shipment','posted',1,3)`).run());
expectAbort('S-06d uq_mov_consume_once: second consume refused', 'consume_target_id',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty, consume_target_id) VALUES (1,1,'consume','shipment','posted',1,3)`).run());

console.log('── S-07: ثبات الحركة + الأعمدة الصحيحة ──');
expectAbort('S-07a E-MOV-IMM-01 posted UPDATE refused', 'E-MOV-IMM-01',
  () => db.prepare(`UPDATE stock_movements SET notes='x' WHERE id=3`).run());
// SQLite لا يضمن ترتيب إطلاق المشغلات المتزامنة على الحدث ذاته — الطبقتان ترفضان بأي ترتيب (حد معلن)
let deleteRefusal = null;
try { db.prepare(`DELETE FROM stock_movements WHERE id=3`).run(); }
catch (e) { deleteRefusal = String(e.message).includes('E-MOV-IMM-02') ? 'E-MOV-IMM-02' : String(e.message).includes('E-RIMM-02') ? 'E-RIMM-02' : null; }
if (deleteRefusal) pass(`S-07b posted DELETE refused by layered defense (${deleteRefusal} fired first — order is engine-defined)`);
else fail('S-07b', 'posted DELETE unexpectedly allowed');
// عزل الطبقة: إسقاط حارس r_imm لإثبات E-MOV-IMM-02 بنفسها
try {
  db.exec(`DROP TRIGGER r_imm_mov_del`);
  try { db.prepare(`DELETE FROM stock_movements WHERE id=3`).run(); fail('S-07b2', 'expected E-MOV-IMM-02'); }
  catch (e) { if (String(e.message).includes('E-MOV-IMM-02')) pass('S-07b2 E-MOV-IMM-02 verified in isolation'); else fail('S-07b2', e.message); }
} finally {
  db.exec(`CREATE TRIGGER r_imm_mov_del BEFORE DELETE ON stock_movements BEGIN SELECT RAISE(ABORT, 'E-RIMM-02: registered columns are delete-protected'); END;`);
}
expectAbort('S-07c E-RIMM-01 registered column (decisions.qty) UPDATE refused', 'E-RIMM-01',
  () => db.prepare(`UPDATE shipment_decisions SET qty=qty+1 WHERE id=1`).run());
expectAbort('S-07d E-RIMM-02 decisions DELETE refused', 'E-RIMM-02',
  () => db.prepare(`DELETE FROM shipment_decisions WHERE id=1`).run());

console.log('── S-08: عقد SQLite الفوري لزوج التصحيح (عبارة واحدة تحت BEGIN IMMEDIATE) ──');
// شحنة جديدة بهدف عكس
db.prepare(`INSERT INTO orders (total_qty) VALUES (20)`).run();               // order 3
db.prepare(`INSERT INTO shipments (order_id, status) VALUES (3,'created')`).run(); // ship 4
db.prepare(`INSERT INTO shipment_lines (shipment_id, line_no, qty) VALUES (4,1,8)`).run(); // line 5
db.prepare(`INSERT INTO shipment_decisions (shipment_id, kind, state, qty) VALUES (4,'cancel','posted',8)`).run();
db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty) VALUES (4,5,2,'release','cancel','posted',8)`).run(); // الحركة رقم 6 = هدف العكس
expectOk('S-08a well-formed pair closes correctly (reversal first, release closes) in one statement',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty, correction_group, reversal_target_id) VALUES (4,5,'reversal','correction','posted',8,'pair-2',6), (4,5,'release','return','posted',8,'pair-2',NULL)`).run());
db.prepare(`INSERT INTO shipment_lines (shipment_id, line_no, qty) VALUES (4,2,5)`).run(); // line 6: هامش سقف لعزل 3542
expectAbort('S-08b release leg cannot OPEN a group (reversal must land first)', 'E-GUARD-3542',
  () => db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty, correction_group) VALUES (4,6,'release','return','posted',1,'pair-3')`).run());

console.log('── S-09: تدقيق الكتابات + الكتابات اليتيمة (نافذة ±5 ثوانٍ) ──');
const audAll = db.prepare(`SELECT COUNT(*) c FROM smtg_write_audit`).get().c;
if (Number(audAll) > 0) pass('S-09a audit trail populated by AFTER triggers', `rows=${audAll}`);
else fail('S-09a', 'audit empty');
// كتابة يتيمة: تحديث shipment بلا حركة قريبة
await new Promise(r => setTimeout(r, 5100)); // خارج نافذة حركات السابق
db.prepare(`UPDATE shipments SET cancelled_at='2026-01-01T00:00:00Z' WHERE id=4`).run();
let orphans = db.prepare(`SELECT COUNT(*) c FROM v_sqlite_orphan_writes WHERE table_name='shipments' AND op='UPDATE' AND row_key='4'`).get().c;
if (Number(orphans) === 1) pass('S-09b orphan write detected: shipment UPDATE with no movement in ±5s window');
else fail('S-09b', `orphans=${orphans}`);
// كتابة مرافقة لحركة: داخل النافذة
db.prepare(`INSERT INTO shipments (order_id, status) VALUES (3,'created')`).run(); // ship 5 (audit row)
db.prepare(`INSERT INTO stock_movements (shipment_id, line_id, direction, reason, state, qty, consume_target_id) VALUES (5,NULL,'consume','shipment','posted',1,1)`).run();
orphans = db.prepare(`SELECT COUNT(*) c FROM v_sqlite_orphan_writes WHERE table_name='shipments' AND row_key='5'`).get().c;
if (Number(orphans) === 0) pass('S-09c companion write cleared: movement within window → not orphan');
else fail('S-09c', `orphans=${orphans}`);

console.log('── S-10: تسلسل الكاتب الأحادي (BEGIN IMMEDIATE) ──');
// اتصالان على قاعدة ملف مشتركة (الذاكرة المعزولة لا تشارك الأقفال)
const sharedPath = `/tmp/pg-verify/sq-shared-${Date.now()}.db`;
const dbA = new Database(sharedPath);
dbA.exec(DDL); dbA.exec(gen);
dbA.exec('PRAGMA busy_timeout = 800');
const dbB = new Database(sharedPath);
dbB.exec('PRAGMA busy_timeout = 800');
let busy = false;
dbA.exec('BEGIN IMMEDIATE');
try { dbB.exec('BEGIN IMMEDIATE'); } catch { busy = true; }
dbA.exec('COMMIT');
let secondOk = false;
try { dbB.exec('BEGIN IMMEDIATE'); dbB.exec('COMMIT'); secondOk = true; } catch {}
if (busy && secondOk) pass('S-10 writer serialization: concurrent BEGIN IMMEDIATE blocked (SQLITE_BUSY), admitted after release — the declared equivalence condition');
else fail('S-10', `busy=${busy} second=${secondOk}`);
dbA.close(); dbB.close();

const okCount = results.filter(r => r.ok).length;
console.log('════════════════════════════════════════');
console.log(`SQLITE VERIFICATION: ${okCount}/${results.length} PASS`);
if (okCount !== results.length) {
  console.log('FAILED:', results.filter(r => !r.ok).map(r => r.id).join(', '));
  process.exitCode = 2;
}
db.close();
