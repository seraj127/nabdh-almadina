// ============================================================================
// v5.11 Sandbox Verification — PostgreSQL scenario runner
// bun run_verify.mjs  →  يعمل على PostgreSQL 17.12 الحقيقي (Zonky, port 5433)
// كل سيناريو: PASS/FAIL مع الكود الموثق الذي أثبته المحرك فعلياً.
// ============================================================================
import { Client } from 'pg';
import { readFileSync } from 'node:fs';

const DDL_PATH = new URL('./01_schema_and_artifacts.sql', import.meta.url);
const DDL = readFileSync(DDL_PATH, 'utf8');

const results = [];
const pass = (id, note) => { results.push({ id, ok: true }); console.log(`PASS  ${id}  ${note ?? ''}`); };
const fail = (id, note) => { results.push({ id, ok: false }); console.log(`FAIL  ${id}  ${note ?? ''}`); };

async function expectError(client, id, code, sql, params = []) {
  try {
    await client.query(sql, params);
    fail(id, `expected ${code} but statement succeeded`);
    return false;
  } catch (e) {
    if (String(e.message).includes(code)) { pass(id, `${code} raised by engine`); return true; }
    fail(id, `expected ${code}, got: ${e.message.split('\n')[0]}`);
    return false;
  }
}

async function expectOk(client, id, sql, params = [], check = null) {
  try {
    const r = await client.query(sql, params);
    if (!check) { pass(id); return r; }
    const c = check(r);
    if (c === true) pass(id);
    else fail(id, String(c));
    return r;
  } catch (e) {
    fail(id, `unexpected error: ${e.message.split('\n')[0]}`);
    return null;
  }
}

const main = async () => {
  const client = new Client({ host: '127.0.0.1', port: 5433, user: 'sandbox', database: 'sandbox' });
  // ضمان وجود قاعدة sandbox (initdb لا ينشئها)
  const boot = new Client({ host: '127.0.0.1', port: 5433, user: 'sandbox', database: 'postgres' });
  await boot.connect();
  const exists = await boot.query(`SELECT 1 FROM pg_database WHERE datname='sandbox'`);
  if (exists.rows.length === 0) await boot.query(`CREATE DATABASE sandbox`);
  await boot.end();
  await client.connect();

  console.log('── إعداد: نسخة الخادم + تنفيذ مخطط التحقق ──');
  const ver = await client.query('SELECT version()');
  console.log('ENGINE:', ver.rows[0].version.split(' on ')[0]);

  try {
    await client.query(DDL);
    console.log('DDL applied OK');
  } catch (e) {
    console.error('DDL FAILED:', e.message);
    process.exit(1);
  }

  // ── بيانات الأساس ────────────────────────────────────────────────────────
  const o1 = await client.query(`INSERT INTO vp.orders (total_qty) VALUES (10) RETURNING id`);
  const order1 = o1.rows[0].id;
  const s1 = await client.query(`INSERT INTO vp.shipments (order_id, status) VALUES ($1,'created') RETURNING id`, [order1]);
  const ship1 = s1.rows[0].id;
  await client.query(`INSERT INTO vp.shipment_lines (shipment_id, line_no, qty) VALUES ($1,1,6),($1,2,4)`, [ship1]);
  const s2 = await client.query(`INSERT INTO vp.shipments (order_id, status) VALUES ($1,'created') RETURNING id`, [order1]);
  const ship2 = s2.rows[0].id;
  await client.query(`INSERT INTO vp.shipment_lines (shipment_id, line_no, qty) VALUES ($1,1,5)`, [ship2]);

  // طلب ثانٍ معزول لسقوف القرار والسطر والزوج (سقف 40: يتحمل حقن legacy-ten في V-15)
  const o2 = await client.query(`INSERT INTO vp.orders (total_qty) VALUES (40) RETURNING id`);
  const order2 = o2.rows[0].id;
  const s3 = await client.query(`INSERT INTO vp.shipments (order_id, status) VALUES ($1,'created') RETURNING id`, [order2]);
  const ship3 = s3.rows[0].id;
  const l3 = await client.query(`INSERT INTO vp.shipment_lines (shipment_id, line_no, qty) VALUES ($1,1,6) RETURNING id`, [ship3]);
  const line3 = l3.rows[0].id;
  const l3b = await client.query(`INSERT INTO vp.shipment_lines (shipment_id, line_no, qty) VALUES ($1,2,10) RETURNING id`, [ship3]);
  const line3b = l3b.rows[0].id;

  // طلب ثالث مخصص لسقف الطلب 3622
  const o3 = await client.query(`INSERT INTO vp.orders (total_qty) VALUES (5) RETURNING id`);
  const order3 = o3.rows[0].id;
  const s5 = await client.query(`INSERT INTO vp.shipments (order_id, status) VALUES ($1,'created') RETURNING id`, [order3]);
  const ship5 = s5.rows[0].id;
  const l5 = await client.query(`INSERT INTO vp.shipment_lines (shipment_id, line_no, qty) VALUES ($1,1,5) RETURNING id`, [ship5]);
  const line5 = l5.rows[0].id;
  const s6 = await client.query(`INSERT INTO vp.shipments (order_id, status) VALUES ($1,'created') RETURNING id`, [order3]);
  const ship6 = s6.rows[0].id;
  const l6 = await client.query(`INSERT INTO vp.shipment_lines (shipment_id, line_no, qty) VALUES ($1,1,5) RETURNING id`, [ship6]);
  const line6 = l6.rows[0].id;

  console.log('── V-01..V-04: P0-01 fn_cancel_shipment ──');

  // V-01: المسار السعيد — قرار عند D-QTY-3، قلب الحالة، حركات التحرير، اكتمال الدورة
  await expectOk(client, 'V-01 fn_cancel_shipment happy path: full cycle completes',
    `SELECT vp.fn_cancel_shipment($1) AS released`, [ship1],
    r => r.rows[0].released === '10.000' || `released=${r.rows[0].released}`);
  await expectOk(client, 'V-01b shipment status flipped to cancelled with timestamp',
    `SELECT status, cancelled_at FROM vp.shipments WHERE id=$1`, [ship1],
    r => (r.rows[0].status === 'cancelled' && r.rows[0].cancelled_at !== null) || `status=${r.rows[0].status}`);
  await expectOk(client, 'V-01c decision inserted at D-QTY-3 with net qty (release−reversal)',
    `SELECT kind, state, qty FROM vp.shipment_decisions WHERE shipment_id=$1`, [ship1],
    r => (r.rows.length === 1 && r.rows[0].qty === '10.000') || JSON.stringify(r.rows));
  await expectOk(client, 'V-01d release movements per un-released line remainder (6+4, posted)',
    `SELECT direction, reason, state, qty FROM vp.stock_movements WHERE shipment_id=$1 ORDER BY line_id`, [ship1],
    r => (r.rows.length === 2 && r.rows.every(x => x.direction === 'release' && x.state === 'posted')) || JSON.stringify(r.rows));

  // V-02: E-GUARD-3503 ذاتياً — أي كاتب آخر يُرفض بعد قلب الحالة
  await expectError(client, 'V-02 E-GUARD-3503: independent release into cancelled shipment rejected',
    'E-GUARD-3503',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty)
     VALUES ($1, (SELECT id FROM vp.shipment_lines WHERE shipment_id=$1 LIMIT 1), 'release','cancel','posted', 1)`, [ship1]);

  // V-03: الإلغاء المزدوج — القرار لا يتضاعف (RAISE يلغي كل شيء)
  const beforeCnt = await client.query(`SELECT COUNT(*) c FROM vp.shipment_decisions WHERE shipment_id=$1`, [ship1]);
  await expectError(client, 'V-03 E-CXL-05: double cancel rejected, decision count unchanged',
    'E-CXL-05', `SELECT vp.fn_cancel_shipment($1)`, [ship1]);
  const afterCnt = await client.query(`SELECT COUNT(*) c FROM vp.shipment_decisions WHERE shipment_id=$1`, [ship1]);
  if (beforeCnt.rows[0].c === afterCnt.rows[0].c) pass('V-03b decision count unchanged after rejected cancel');
  else fail('V-03b', `count changed ${beforeCnt.rows[0].c}→${afterCnt.rows[0].c}`);

  // V-04: الحالة النهائية مرفوضة (E-CXL-06 + E-GUARD-3504)
  await client.query(`UPDATE vp.shipments SET status='delivered' WHERE id=$1`, [ship2]);
  await expectError(client, 'V-04 E-CXL-06: terminal shipment refused (proactive gate)',
    'E-CXL-06', `SELECT vp.fn_cancel_shipment($1)`, [ship2]);
  await expectError(client, 'V-04b E-GUARD-3602: release into delivered shipment forbidden',
    'E-GUARD-3602',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty)
     VALUES ($1, (SELECT id FROM vp.shipment_lines WHERE shipment_id=$1 LIMIT 1), 'release','cancel','posted', 1)`, [ship2]);

  console.log('── V-05..V-08: P0-05 السقوف التراكمية + D-REV-1 ──');

  // V-05: 3623 سقف السطر
  await expectError(client, 'V-05 E-GUARD-3623: line ceiling exceeded (7 > 6)',
    'E-GUARD-3623',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty)
     VALUES ($1,$2,'release','cancel','posted',7)`, [ship3, line3]);

  // V-06: 3621 سقف القرار — سطران تحت قرار واحد يتجاوزانه
  const d3 = await client.query(`INSERT INTO vp.shipment_decisions (shipment_id, kind, state, qty) VALUES ($1,'cancel','posted',10) RETURNING id`, [ship3]);
  const dec3 = d3.rows[0].id;
  await expectOk(client, 'V-06a first release within decision ceiling (6 of 10)',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty)
     VALUES ($1,$2,$3,'release','cancel','posted',6)`, [ship3, line3, dec3]);
  await expectError(client, 'V-06b E-GUARD-3621: decision ceiling exceeded (6+5 > 10)',
    'E-GUARD-3621',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty)
     VALUES ($1,$2,$3,'release','cancel','posted',5)`, [ship3, line3b, dec3]);

  // V-06c: 3622 سقف الطلب المقصود — طلب إجماليه 5 وشحنتان
  await expectOk(client, 'V-06c-1 first shipment release within order ceiling (5 of 5)',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty)
     VALUES ($1,$2,'release','cancel','posted',5)`, [ship5, line5]);
  await expectError(client, 'V-06c E-GUARD-3622: order ceiling exceeded (5+5 > 5 across shipments)',
    'E-GUARD-3622',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty)
     VALUES ($1,$2,'release','cancel','posted',5)`, [ship6, line6]);

  // V-07: 3624 + 3520 — العكس الجزئي مرفوض، العكس الزائد مرفوض، العكس الكامل مقبول
  const rel3 = await client.query(`SELECT id FROM vp.stock_movements WHERE decision_id=$1 AND direction='release' LIMIT 1`, [dec3]);
  const rel3id = rel3.rows[0].id;
  await expectError(client, 'V-07a E-GUARD-3520: partial reversal refused (D-REV-1 full reversal)',
    'E-GUARD-3520',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,'reversal','correction','posted',4,$3)`, [ship3, line3, rel3id]);
  await expectError(client, 'V-07b E-GUARD-3624: over-reversal refused (7 > 6)',
    'E-GUARD-3624',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,'reversal','correction','posted',7,$3)`, [ship3, line3, rel3id]);
  await expectOk(client, 'V-07c FULL reversal accepted (qty = 6, D-REV-1 preserved)',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,'reversal','correction','posted',6,$3)`, [ship3, line3, rel3id]);

  // V-08: منع الاحتساب المزدوج — إعادة الإتاحة بعد العكس الكامل تجتاز سقف السطر
  await expectOk(client, 'V-08 no double-count: re-release 6 passes line ceiling after full reversal',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty)
     VALUES ($1,$2,$3,'release','return','posted',6)`, [ship3, line3, dec3]);

  console.log('── V-09..V-10: P1-08 سلسلة consume + الفهرس الجزئي ──');

  const relAfter = await client.query(`SELECT id FROM vp.stock_movements WHERE shipment_id=$1 AND direction='release' ORDER BY id DESC LIMIT 1`, [ship3]);
  const relTarget = relAfter.rows[0].id;
  await expectError(client, 'V-09a E-GUARD-3703: consume without target refused',
    'E-GUARD-3703',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty)
     VALUES ($1,$2,'consume','shipment','posted',1)`, [ship3, line3]);
  await expectOk(client, 'V-09b consume of posted release accepted (chain shipped→lines→movements)',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, consume_target_id)
     VALUES ($1,$2,'consume','shipment','posted',1,$3)`, [ship3, line3, relTarget]);
  await expectError(client, 'V-09c uq_mov_consume_once: second consume of same target refused (unique violation)',
    'uq_mov_consume_once',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, consume_target_id)
     VALUES ($1,$2,'consume','shipment','posted',1,$3)`, [ship3, line3, relTarget]);

  console.log('── V-11: P0-06 سياسة NEW.state ──');
  await expectError(client, 'V-11a E-GUARD-3705: draft state refused for (release,cancel)',
    'E-GUARD-3705',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty)
     VALUES ($1,$2,'release','cancel','draft',1)`, [ship3, line3]);
  await expectError(client, 'V-11b E-GUARD-3523: unknown (direction,reason) pair refused',
    'E-GUARD-3523',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty)
     VALUES ($1,$2,'release','unknown_reason','posted',1)`, [ship3, line3]);

  console.log('── V-12: ترتيب الفحص — الوجود أولاً (إصلاح تسرب NULL) ──');
  await expectError(client, 'V-12 E-GUARD-3701: existence check precedes state check (unknown shipment)',
    'E-GUARD-3701',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty)
     VALUES (999999, NULL,'release','cancel','posted',1)`);

  console.log('── V-13: P1-03 ثبات الحركة بعد الالتزام ──');
  await expectError(client, 'V-13a E-MOV-IMM-01: UPDATE of posted movement refused',
    'E-MOV-IMM-01',
    `UPDATE vp.stock_movements SET notes='x' WHERE id=$1`, [relTarget]);
  await expectError(client, 'V-13b E-MOV-IMM-02: DELETE of posted movement refused',
    'E-MOV-IMM-02',
    `DELETE FROM vp.stock_movements WHERE id=$1`, [relTarget]);
  await expectError(client, 'V-13c E-RIMM-01: registered immutable column (decisions.qty) update refused',
    'E-RIMM-01',
    `UPDATE vp.shipment_decisions SET qty = qty + 1 WHERE id=$1`, [dec3]);
  await expectError(client, 'V-13d E-RIMM-02: delete-protected row (shipment_decisions) refused',
    'E-RIMM-02',
    `DELETE FROM vp.shipment_decisions WHERE id=$1`, [dec3]);

  console.log('── V-14: P1-03 زوج التصحيح عند الالتزام المؤجل ──');
  // هدفان مستقلان لزوجين
  const s7 = await client.query(`INSERT INTO vp.shipments (order_id, status) VALUES ($1,'created') RETURNING id`, [order2]);
  const ship7 = s7.rows[0].id;
  const l7 = await client.query(`INSERT INTO vp.shipment_lines (shipment_id, line_no, qty) VALUES ($1,1,8) RETURNING id`, [ship7]);
  const line7 = l7.rows[0].id;
  const d7 = await client.query(`INSERT INTO vp.shipment_decisions (shipment_id, kind, state, qty) VALUES ($1,'cancel','posted',8) RETURNING id`, [ship7]);
  await client.query(`INSERT INTO vp.stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty) VALUES ($1,$2,$3,'release','cancel','posted',8)`, [ship7, line7, d7.rows[0].id]);
  const s8 = await client.query(`INSERT INTO vp.shipments (order_id, status) VALUES ($1,'created') RETURNING id`, [order2]);
  const ship8 = s8.rows[0].id;
  const l8 = await client.query(`INSERT INTO vp.shipment_lines (shipment_id, line_no, qty) VALUES ($1,1,9) RETURNING id`, [ship8]);
  const line8 = l8.rows[0].id;
  const d8 = await client.query(`INSERT INTO vp.shipment_decisions (shipment_id, kind, state, qty) VALUES ($1,'cancel','posted',9) RETURNING id`, [ship8]);
  await client.query(`INSERT INTO vp.stock_movements (shipment_id, line_id, decision_id, direction, reason, state, qty) VALUES ($1,$2,$3,'release','cancel','posted',9)`, [ship8, line8, d8.rows[0].id]);
  const t7 = (await client.query(`SELECT id FROM vp.stock_movements WHERE shipment_id=$1 AND direction='release' LIMIT 1`, [ship7])).rows[0].id;
  const t8 = (await client.query(`SELECT id FROM vp.stock_movements WHERE shipment_id=$1 AND direction='release' LIMIT 1`, [ship8])).rows[0].id;

  // V-14a: الفهرس الجزئي uq_mov_reversal_target — عكسان لهدف واحد (تجاوز حارس 3624 بوضع replica
  // لمحاكاة سباق معاملة متزامنة تمّ قراءة بقاياها قبل تحديث العكس الأول)
  await client.query(`SET session_replication_role = replica`);
  await client.query(`INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, reversal_target_id)
    VALUES ($1,$2,'reversal','correction','posted',8,$3)`, [ship7, line7, t7]);
  await expectError(client, 'V-14a uq_mov_reversal_target: second reversal of same target blocked (race backstop)',
    'uq_mov_reversal_target',
    `INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, reversal_target_id)
     VALUES ($1,$2,'reversal','correction','posted',8,$3)`, [ship7, line7, t7]);
  await client.query(`DELETE FROM vp.stock_movements WHERE direction='reversal' AND reversal_target_id=$1`, [t7]);
  await client.query(`SET session_replication_role = DEFAULT`);

  // زوج سليم يمر عند COMMIT
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, correction_group, reversal_target_id)
      VALUES ($1,$2,'reversal','correction','posted',8,$3,$4)`, [ship7, line7, 'pair-ok', t7]);
    await client.query(`INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, correction_group)
      VALUES ($1,$2,'release','return','posted',8,$3)`, [ship7, line7, 'pair-ok']);
    await client.query('COMMIT');
    pass('V-14b well-formed correction pair passes deferred commit check');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    fail('V-14b', e.message.split('\n')[0]);
  }
  // زوج ناقص يُفشل عند الالتزام (وليس عند الإدراج)
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, correction_group, reversal_target_id)
      VALUES ($1,$2,'reversal','correction','posted',9,$3,$4)`, [ship8, line8, 'pair-broken', t8]);
    try {
      await client.query('COMMIT');
      fail('V-14c', 'commit succeeded for incomplete pair — deferred check did not fire');
    } catch (e2) {
      if (String(e2.message).includes('E-GUARD-3542') || String(e2.message).includes('E-GUARD-3531'))
        pass('V-14c incomplete pair aborted AT COMMIT (deferred constraint trigger)');
      else fail('V-14c', `unexpected commit error: ${e2.message.split('\n')[0]}`);
    }
  } catch (e) {
    fail('V-14c', `insert failed early: ${e.message.split('\n')[0]}`);
  }
  try { await client.query('ROLLBACK'); } catch {}

  console.log('── V-15: P1-04 v_correction_group_audit (نص موحد بلا FILTER/LATERAL) ──');
  // حقن مجموعة مرضية بعشرة أعضاء عبر وضع replica (بيانات تاريخية مرضية — مشغل الالتزام لا يعمل)
  await client.query(`SET session_replication_role = replica`);
  for (let i = 0; i < 10; i++) {
    await client.query(`INSERT INTO vp.stock_movements (shipment_id, line_id, direction, reason, state, qty, correction_group)
      VALUES ($1,$2,'release','return','posted',1,'legacy-ten')`, [ship3, line3]);
  }
  await client.query(`SET session_replication_role = DEFAULT`);
  await expectOk(client, 'V-15a ten-fold legacy group detected as ten_fold_suspect',
    `SELECT verdict FROM vp.v_correction_group_audit WHERE correction_group='legacy-ten'`,
    [], r => (r.rows[0]?.verdict === 'ten_fold_suspect') || `verdict=${r.rows[0]?.verdict}`);
  await expectOk(client, 'V-15b healthy pair group verdict=healthy',
    `SELECT verdict FROM vp.v_correction_group_audit WHERE correction_group='pair-ok'`,
    [], r => (r.rows[0]?.verdict === 'healthy') || `verdict=${r.rows[0]?.verdict}`);

  console.log('── V-16: P0-07 بوابة الكتابة Fail Closed ──');
  await expectError(client, 'V-16a E-FRZ-01: NULL scope refused',
    'E-FRZ-01', `SELECT vp.fn_write_gate(NULL)`);
  await expectError(client, 'V-16b E-FRZ-02: unknown/retired scope refused',
    'E-FRZ-02', `SELECT vp.fn_write_gate('retired_scope')`);
  await client.query(`INSERT INTO vp.integrity_freeze_flags (scope, frozen, reason, frozen_by) VALUES ('inventory', true, 'verify', 'sandbox')`);
  await expectError(client, 'V-16c E-FRZ-03: frozen scope refuses writes',
    'E-FRZ-03', `INSERT INTO vp.inventory_rows (sku, qty) VALUES ('SKU-1', 5)`);
  await client.query(`UPDATE vp.integrity_freeze_flags SET frozen=false WHERE scope='inventory'`);
  await expectOk(client, 'V-16d unfrozen scope admits writes',
    `INSERT INTO vp.inventory_rows (sku, qty) VALUES ('SKU-1', 5)`);

  console.log('── V-17: P0-02 بصمة sequences عبر pg_sequence ──');
  await client.query(`CREATE SEQUENCE vp.seq_test START 100`);
  const fp1 = await client.query(`SELECT def_fingerprint, seqstart, seqmin, seqmax, seqincrement, seqcycle, seqcache, last_value_in_fingerprint
                                  FROM vp.v_derived_sequences WHERE seq_name='seq_test'`);
  await client.query(`SELECT nextval('vp.seq_test')`);
  await client.query(`SELECT nextval('vp.seq_test')`);
  const fp2 = await client.query(`SELECT def_fingerprint FROM vp.v_derived_sequences WHERE seq_name='seq_test'`);
  if (fp1.rows[0].def_fingerprint === fp2.rows[0].def_fingerprint
      && fp1.rows[0].last_value_in_fingerprint === false
      && String(fp1.rows[0].seqstart) === '100' && String(fp1.rows[0].seqcache) === '1')
    pass('V-17 definition fingerprint stable across nextval; last_value excluded; definition columns present');
  else fail('V-17', `fp1=${fp1.rows[0].def_fingerprint} fp2=${fp2.rows[0].def_fingerprint}`);

  console.log('── V-18: P0-04 v_fk_sets_reference — هوية سداسية + CHK-FK-16 ──');
  await client.query(`CREATE TABLE vp.fk_child_a (id bigint PRIMARY KEY, oid bigint REFERENCES vp.orders(id))`);
  await client.query(`CREATE TABLE vp.fk_child_b (id bigint PRIMARY KEY, oid bigint)`);
  await client.query(`ALTER TABLE vp.fk_child_b ADD CONSTRAINT fk_parent FOREIGN KEY (oid) REFERENCES vp.orders(id)`);
  // fk_child_a's FK got default name fk_child_a_oid_fkey — rename it to collide
  await client.query(`ALTER TABLE vp.fk_child_a RENAME CONSTRAINT fk_child_a_oid_fkey TO fk_parent`);
  await expectOk(client, 'V-18a ambiguity detector flags same-name FKs on two children',
    `SELECT identity_ambiguous, identity_state, constraint_catalog, constraint_schema, constraint_name,
            child_catalog, child_schema, child_table
     FROM vp.v_fk_sets_reference WHERE constraint_name='fk_parent' ORDER BY child_table`,
    [], r => (r.rows.length === 2 && r.rows.every(x => x.identity_ambiguous === true && x.identity_state === 'child_identity_ambiguous'))
             || JSON.stringify(r.rows));
  await expectError(client, 'V-18b CHK-FK-16: ambiguous FK identities fail loudly (no silent matching)',
    'CHK-FK-16', `SELECT vp.chk_fk_16()`);
  await client.query(`ALTER TABLE vp.fk_child_b RENAME CONSTRAINT fk_parent TO fk_parent_b`);
  await expectOk(client, 'V-18c after rename: identities resolved, CHK-FK-16 passes',
    `SELECT vp.chk_fk_16()`);

  console.log('── V-19: P1-05 D-IDENT-1 ترميز بادئة الطول + الفئات الـ14 ──');
  const uid1 = await client.query(`SELECT vp.fn_uid_argsig('a:b') u1, vp.fn_uid_argsig('a','b') u2, vp.fn_uid_argsig('a|b') u3`);
  const { u1, u2, u3 } = uid1.rows[0];
  if (u1 !== u2 && u2 !== u3 && u1 !== u3) pass('V-19a collision-safe: delimiter cases encode distinctly (len:component)');
  else fail('V-19a', `u1=${u1} u2=${u2} u3=${u3}`);
  await expectOk(client, 'V-19b uid format is length-prefixed',
    `SELECT vp.fn_uid_component('shipments') c`, [], r => r.rows[0].c === '9:shipments' || r.rows[0].c);
  // إغناء الفئات: إجراء + تجميعة + سياسة RLS
  await client.query(`CREATE FUNCTION vp.agg_state_fn(acc int, x int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT COALESCE(acc,0)+x'`);
  await client.query(`CREATE AGGREGATE vp.my_sum(int) (SFUNC = vp.agg_state_fn, STYPE = int, INITCOND = 0)`);
  await client.query(`CREATE PROCEDURE vp.do_nothing() LANGUAGE sql AS 'SELECT 1'`);
  await client.query(`ALTER TABLE vp.inventory_rows ENABLE ROW LEVEL SECURITY`);
  await client.query(`CREATE POLICY inv_read_all ON vp.inventory_rows FOR SELECT USING (true)`);
  const catCnt = await client.query(`SELECT COUNT(*) c FROM vp.managed_object_categories`);
  const objCat = await client.query(`SELECT COUNT(DISTINCT category) c FROM vp.v_managed_objects`);
  if (Number(catCnt.rows[0].c) === 14) pass('V-19c category registry holds exactly 14 categories');
  else fail('V-19c', `categories=${catCnt.rows[0].c}`);
  if (Number(objCat.rows[0].c) >= 8) pass(`V-19d v_managed_objects populates ${objCat.rows[0].c} categories (tables/sequences/indexes/functions/triggers/procedures/aggregates/rls) with collision-safe uids`);
  else fail('V-19d', `populated=${objCat.rows[0].c}`);

  console.log('── V-20: P1-06 secdef_expected_grants + CHK-SEC-10 ──');
  for (const r of ['app_writer','app_reader','app_trigger','role_lvl1','role_lvl2','member_a','member_ni']) {
    try { await client.query(`DROP ROLE IF EXISTS ${r}`); } catch {}
  }
  await client.query(`CREATE ROLE app_writer NOLOGIN`);
  await client.query(`CREATE ROLE app_reader NOLOGIN`);
  await client.query(`CREATE ROLE app_trigger NOLOGIN`);
  await client.query(`GRANT EXECUTE ON FUNCTION vp.fn_write_gate(text) TO app_writer`);
  await client.query(`GRANT EXECUTE ON FUNCTION vp.fn_cancel_shipment(bigint) TO app_writer`);
  await client.query(`GRANT EXECUTE ON FUNCTION vp.fn_uid_component(text) TO app_reader`);
  await client.query(`GRANT EXECUTE ON FUNCTION vp.fn_uid_argsig(text[]) TO app_reader`);
  await client.query(`GRANT EXECUTE ON FUNCTION vp.smtg_insert_guard() TO app_trigger`);
  await client.query(`GRANT EXECUTE ON FUNCTION vp.smtg_release_ceiling_guard() TO app_trigger`);
  await client.query(`GRANT EXECUTE ON FUNCTION vp.smg_correction_pair_commit_check() TO app_trigger`);
  await expectOk(client, 'V-20a CHK-SEC-10 passes when grants match the 7-row registry',
    `SELECT vp.chk_sec_10()`);
  await client.query(`REVOKE EXECUTE ON FUNCTION vp.fn_cancel_shipment(bigint) FROM app_writer`);
  await client.query(`REVOKE ALL ON FUNCTION vp.fn_cancel_shipment(bigint) FROM PUBLIC`);
  await expectError(client, 'V-20b CHK-SEC-10 detects drifted grant (revoked EXECUTE)',
    'CHK-SEC-10', `SELECT vp.chk_sec_10()`);
  await client.query(`GRANT EXECUTE ON FUNCTION vp.fn_cancel_shipment(bigint) TO app_writer`);
  await expectOk(client, 'V-20c registry restored → CHK-SEC-10 passes again',
    `SELECT vp.chk_sec_10()`);

  console.log('── V-21: P0-03 v_secdef_audit — الاتجاه الصحيح + العضوية + الدوران ──');
  await client.query(`CREATE ROLE role_lvl1 NOLOGIN`);
  await client.query(`CREATE ROLE role_lvl2 NOLOGIN`);
  await client.query(`CREATE ROLE member_a LOGIN`);
  await client.query(`CREATE ROLE member_ni LOGIN`);
  await client.query(`GRANT role_lvl2 TO member_a`);                        // INHERIT (افتراضي)
  await client.query(`GRANT role_lvl1 TO role_lvl2`);                       // مستوى ثانٍ → سلسلة
  await client.query(`GRANT role_lvl1 TO member_ni WITH INHERIT FALSE`);    // NOINHERIT
  await client.query(`CREATE FUNCTION vp.fn_secdef_probe() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`);
  await client.query(`REVOKE ALL ON FUNCTION vp.fn_secdef_probe() FROM PUBLIC`);
  await client.query(`GRANT EXECUTE ON FUNCTION vp.fn_secdef_probe() TO role_lvl1`);
  const aPriv = await client.query(`SELECT has_function_privilege('member_a','vp.fn_secdef_probe()','EXECUTE') p`);
  if (aPriv.rows[0].p === true) pass('V-21a-pre member_a inherits EXECUTE via INHERIT chain (lvl2 → lvl1)');
  else fail('V-21a-pre', 'INHERIT chain member lacks EXECUTE');
  await expectOk(client, 'V-21a multi-level chain detected: member_a → lvl2 → lvl1 (depth 1, INHERIT, multi_level)',
    `SELECT chain_depth, membership_kind, chain_class, via_role FROM vp.v_secdef_audit
     WHERE routine_name='fn_secdef_probe' AND member_role='member_a' AND chain_depth=1`,
    [], r => (r.rows.length === 1 && r.rows[0].chain_class === 'multi_level' && r.rows[0].membership_kind === 'INHERIT')
             || JSON.stringify(r.rows));
  await expectOk(client, 'V-21b NOINHERIT membership flagged (does not confer privilege by default)',
    `SELECT membership_kind FROM vp.v_secdef_audit
     WHERE routine_name='fn_secdef_probe' AND member_role='member_ni'`,
    [], r => (r.rows.length === 1 && r.rows[0].membership_kind === 'NOINHERIT') || JSON.stringify(r.rows));
  const niPriv = await client.query(`SELECT has_function_privilege('member_ni','vp.fn_secdef_probe()','EXECUTE') p`);
  if (niPriv.rows[0].p === false) pass('V-21c NOINHERIT member does NOT inherit EXECUTE (E-SEC-05 bounded)');
  else fail('V-21c', 'NOINHERIT member unexpectedly inherited EXECUTE');
  // SET ROLE ممكن حتى مع NOINHERIT — العلم المستقل
  await client.query(`SET ROLE member_ni`);
  const setOk = await client.query(`SELECT current_user u`).then(r => r.rows[0].u);
  try { await client.query(`SET ROLE role_lvl1`); pass('V-21d SET ROLE succeeds under NOINHERIT membership (E-SEC-05 flag justified)'); }
  catch (e) { fail('V-21d', e.message.split('\n')[0]); }
  await client.query(`RESET ROLE`);
  if (setOk !== 'member_ni') fail('V-21d-pre', 'SET ROLE member_ni failed');
  // دوران العضوية: المحرك نفسه يمنعه الآن (0LP01) — والعرض محصن بمسار oids كدفاع عميق
  let cycleRejected = null;
  try { await client.query(`GRANT role_lvl2 TO role_lvl1`); cycleRejected = false; }
  catch (e) { cycleRejected = String(e.code ?? '') === '0LP01'; }
  const cyc = await client.query(`SELECT COUNT(*) c FROM vp.v_secdef_audit WHERE routine_name='fn_secdef_probe'`);
  if (cycleRejected === true)
    pass(`V-21e engine blocks circular membership (0LP01); audit view still terminates cleanly (${cyc.rows[0].c} rows); oid-path guard kept as deep defense`);
  else
    fail('V-21e', `circular grant unexpectedly allowed; rows=${cyc.rows[0].c}`);
  // متغير ما قبل PG16: العلم العام للدور rolinherit — يتفق مع متغير PG≥16 عندما
  // يتطابق العلم مع الحافة، ويعجز عن تمثيل NOINHERIT على الحافة وحدها (وهذا بالضبط
  // ما حسمه O-4: وجود المتغيرين معاً). التحقق: AL NOINHERIT عام → التفقان.
  await client.query(`ALTER ROLE member_ni NOINHERIT`);
  await expectOk(client, 'V-21f pre-16 variant (rolinherit) agrees with PG≥16 variant on global NOINHERIT',
    `SELECT membership_kind FROM vp.v_secdef_audit_pre16
     WHERE routine_name='fn_secdef_probe' AND member_role='member_ni' LIMIT 1`,
    [], r => (r.rows[0]?.membership_kind === 'NOINHERIT') || JSON.stringify(r.rows));
  await client.query(`ALTER ROLE member_ni INHERIT`);

  console.log('── V-22: D-LOCK — منافسة الإلغاء (بوابتان: استباقية + تحت القفل) ──');
  const cA = new Client({ host: '127.0.0.1', port: 5433, user: 'sandbox', database: 'sandbox' });
  const cB = new Client({ host: '127.0.0.1', port: 5433, user: 'sandbox', database: 'sandbox' });
  await cA.connect(); await cB.connect();
  const s4 = await client.query(`INSERT INTO vp.shipments (order_id, status) VALUES ($1,'created') RETURNING id`, [order2]);
  const ship4 = s4.rows[0].id;
  await client.query(`INSERT INTO vp.shipment_lines (shipment_id, line_no, qty) VALUES ($1,1,3)`, [ship4]);
  await cA.query('BEGIN');
  await cA.query(`SELECT vp.fn_cancel_shipment($1)`, [ship4]); // A يحمل الأقفال (غير مُ Commit)
  let bOutcome = null;
  const bPromise = (async () => {
    try {
      await cB.query(`SET LOCAL lock_timeout = '4s'`);
      await cB.query(`SELECT vp.fn_cancel_shipment($1)`, [ship4]);
      bOutcome = 'unexpected-success';
    } catch (e) { bOutcome = String(e.message).split('\n')[0]; }
  })();
  await new Promise(r => setTimeout(r, 600)); // B محجوب الآن على FOR UPDATE
  await cA.query('COMMIT');                    // A يُلغي فعلاً
  await bPromise;
  if (bOutcome && (bOutcome.includes('E-GUARD-3502') || bOutcome.includes('E-CXL-05')))
    pass('V-22 concurrent cancel serialized by lock chain; loser refused (E-GUARD-3502 under-lock gate)');
  else fail('V-22', `loser outcome: ${bOutcome}`);
  await cA.end(); await cB.end();

  console.log('── V-23: بنية المخرجات ──');
  const idx = await client.query(`SELECT indexname FROM pg_indexes WHERE schemaname='vp' AND indexname IN ('uq_mov_reversal_target','uq_mov_consume_once','idx_mov_line_reason_state','idx_mov_decision_reason_state')`);
  if (idx.rows.length === 4) pass('V-23a the two partial unique indexes + two supporting indexes exist');
  else fail('V-23a', `found=${idx.rows.map(r => r.indexname).join(',')}`);
  const secdef = await client.query(`SELECT prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='vp' AND p.proname='fn_cancel_shipment'`);
  if (secdef.rows[0].prosecdef === false) pass('V-23b fn_cancel_shipment is SECURITY INVOKER (deliberate — no D-SEC-1 surface)');
  else fail('V-23b', 'unexpectedly SECURITY DEFINER');
  const trigCnt = await client.query(`SELECT COUNT(*) c FROM pg_trigger t JOIN pg_class c2 ON c2.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c2.relnamespace WHERE n.nspname='vp' AND c2.relname='stock_movements' AND NOT t.tgisinternal`);
  if (Number(trigCnt.rows[0].c) === 6) pass('V-23c stock_movements carries 6 defense triggers (policy/insert/ceiling/immutable/r_imm/pair-commit)');
  else fail('V-23c', `triggers=${trigCnt.rows[0].c}`);

  // ── الخلاصة ───────────────────────────────────────────────────────────────
  const okCount = results.filter(r => r.ok).length;
  console.log('════════════════════════════════════════');
  console.log(`PG VERIFICATION: ${okCount}/${results.length} PASS`);
  if (okCount !== results.length) {
    console.log('FAILED:', results.filter(r => !r.ok).map(r => r.id).join(', '));
    process.exitCode = 2;
  }
  await client.end();
};

main().catch(e => { console.error('RUNNER ERROR:', e); process.exit(1); });
