-- ============================================================
-- v5.11 Sandbox — sqlite/10_freeze_audit.sql (مولَّد)
-- P0-07: 30 مشغل تجميد (10 جداول × 3 أحداث) — التكافؤ مع نسخة PG
-- P1-10: 30 مشغل تدقيق AFTER (كشف لا منع)
-- الترتيب الملزم: E-FRZ-02 (فحص الوجود/NULL) قبل E-FRZ-03 (مقارنة القيمة)
-- ============================================================

CREATE TRIGGER smtg_frz_products_bi BEFORE INSERT ON products
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'catalog') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق catalog غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'catalog') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق catalog مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_products_bu BEFORE UPDATE ON products
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'catalog') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق catalog غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'catalog') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق catalog مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_products_bd BEFORE DELETE ON products
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'catalog') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق catalog غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'catalog') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق catalog مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_frz_warehouses_bi BEFORE INSERT ON warehouses
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'warehouses') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق warehouses غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'warehouses') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق warehouses مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_warehouses_bu BEFORE UPDATE ON warehouses
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'warehouses') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق warehouses غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'warehouses') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق warehouses مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_warehouses_bd BEFORE DELETE ON warehouses
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'warehouses') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق warehouses غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'warehouses') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق warehouses مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_frz_requests_bi BEFORE INSERT ON requests
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق requests غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق requests مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_requests_bu BEFORE UPDATE ON requests
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق requests غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق requests مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_requests_bd BEFORE DELETE ON requests
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق requests غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق requests مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_frz_request_lines_bi BEFORE INSERT ON request_lines
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق requests غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق requests مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_request_lines_bu BEFORE UPDATE ON request_lines
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق requests غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق requests مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_request_lines_bd BEFORE DELETE ON request_lines
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق requests غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'requests') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق requests مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_frz_decisions_bi BEFORE INSERT ON decisions
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'decisions') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق decisions غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'decisions') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق decisions مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_decisions_bu BEFORE UPDATE ON decisions
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'decisions') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق decisions غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'decisions') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق decisions مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_decisions_bd BEFORE DELETE ON decisions
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'decisions') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق decisions غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'decisions') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق decisions مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_frz_shipments_bi BEFORE INSERT ON shipments
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق shipments غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق shipments مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_shipments_bu BEFORE UPDATE ON shipments
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق shipments غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق shipments مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_shipments_bd BEFORE DELETE ON shipments
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق shipments غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق shipments مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_frz_shipment_lines_bi BEFORE INSERT ON shipment_lines
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق shipments غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق shipments مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_shipment_lines_bu BEFORE UPDATE ON shipment_lines
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق shipments غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق shipments مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_shipment_lines_bd BEFORE DELETE ON shipment_lines
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق shipments غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'shipments') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق shipments مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_frz_stock_movements_bi BEFORE INSERT ON stock_movements
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق movements غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق movements مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_stock_movements_bu BEFORE UPDATE ON stock_movements
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق movements غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق movements مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_stock_movements_bd BEFORE DELETE ON stock_movements
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق movements غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق movements مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_frz_correction_groups_bi BEFORE INSERT ON correction_groups
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق movements غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق movements مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_correction_groups_bu BEFORE UPDATE ON correction_groups
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق movements غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق movements مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_correction_groups_bd BEFORE DELETE ON correction_groups
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق movements غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق movements مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_frz_correction_group_items_bi BEFORE INSERT ON correction_group_items
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق movements غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (INSERT)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق movements مجمد — الكتابة مرفوضة (INSERT)') END;
END;

CREATE TRIGGER smtg_frz_correction_group_items_bu BEFORE UPDATE ON correction_group_items
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق movements غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (UPDATE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق movements مجمد — الكتابة مرفوضة (UPDATE)') END;
END;

CREATE TRIGGER smtg_frz_correction_group_items_bd BEFORE DELETE ON correction_group_items
BEGIN
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') IS NULL
    THEN RAISE(ABORT, 'E-FRZ-02: النطاق movements غير معرف في integrity_freeze_scopes — البوابة مغلقة دوماً (DELETE)') END;
  SELECT CASE WHEN (SELECT is_frozen FROM integrity_freeze_scopes WHERE scope = 'movements') = 1
    THEN RAISE(ABORT, 'E-FRZ-03: النطاق movements مجمد — الكتابة مرفوضة (DELETE)') END;
END;

CREATE TRIGGER smtg_audit_products_ai AFTER INSERT ON products
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('products', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_products_au AFTER UPDATE ON products
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('products', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_products_ad AFTER DELETE ON products
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('products', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_warehouses_ai AFTER INSERT ON warehouses
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('warehouses', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_warehouses_au AFTER UPDATE ON warehouses
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('warehouses', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_warehouses_ad AFTER DELETE ON warehouses
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('warehouses', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_requests_ai AFTER INSERT ON requests
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('requests', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_requests_au AFTER UPDATE ON requests
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('requests', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_requests_ad AFTER DELETE ON requests
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('requests', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_request_lines_ai AFTER INSERT ON request_lines
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('request_lines', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_request_lines_au AFTER UPDATE ON request_lines
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('request_lines', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_request_lines_ad AFTER DELETE ON request_lines
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('request_lines', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_decisions_ai AFTER INSERT ON decisions
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('decisions', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_decisions_au AFTER UPDATE ON decisions
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('decisions', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_decisions_ad AFTER DELETE ON decisions
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('decisions', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_shipments_ai AFTER INSERT ON shipments
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('shipments', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_shipments_au AFTER UPDATE ON shipments
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('shipments', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_shipments_ad AFTER DELETE ON shipments
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('shipments', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_shipment_lines_ai AFTER INSERT ON shipment_lines
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('shipment_lines', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_shipment_lines_au AFTER UPDATE ON shipment_lines
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('shipment_lines', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_shipment_lines_ad AFTER DELETE ON shipment_lines
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('shipment_lines', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_stock_movements_ai AFTER INSERT ON stock_movements
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('stock_movements', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_stock_movements_au AFTER UPDATE ON stock_movements
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('stock_movements', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_stock_movements_ad AFTER DELETE ON stock_movements
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('stock_movements', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_correction_groups_ai AFTER INSERT ON correction_groups
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('correction_groups', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_correction_groups_au AFTER UPDATE ON correction_groups
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('correction_groups', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_correction_groups_ad AFTER DELETE ON correction_groups
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('correction_groups', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_correction_group_items_ai AFTER INSERT ON correction_group_items
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('correction_group_items', 'I', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_correction_group_items_au AFTER UPDATE ON correction_group_items
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('correction_group_items', 'U', NEW.id, CAST(strftime('%s','now') AS INTEGER));
END;

CREATE TRIGGER smtg_audit_correction_group_items_ad AFTER DELETE ON correction_group_items
BEGIN
  INSERT INTO write_audit_sqlite (table_name, op, pk, at) VALUES ('correction_group_items', 'D', OLD.id, CAST(strftime('%s','now') AS INTEGER));
END;

