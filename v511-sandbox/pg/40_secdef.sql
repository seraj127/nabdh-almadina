-- ============================================================
-- v5.11 Sandbox — 40_secdef.sql
-- P0-03 + P1-07: v_secdef_audit (PG>=16) + v_secdef_audit_pre16
--          — اتجاه am.member → am.roleid، منع الدوران بمسار oids
--          — نموذج العضوية: مباشر/INHERIT/NOINHERIT/SET ROLE/متعدد المستويات
-- P1-06: secdef_expected_grants (7 صفوف) + CHK-SEC-10
-- مواضع إعادة بناء معلنة: تسمية أعمدة التصنيف ونموذج أدوار الاختبار
-- ============================================================

-- أدوار اختبار النموذج (متعددة المستويات + NOINHERIT)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supervisor') THEN
    CREATE ROLE supervisor NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clerk') THEN
    CREATE ROLE clerk NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auditor') THEN
    CREATE ROLE auditor NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alice') THEN
    CREATE ROLE alice LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bob') THEN
    CREATE ROLE bob LOGIN;
  END IF;
END $$;

-- منح الاختبار (idempotent عبر فحص pg_auth_members)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_auth_members am
                  JOIN pg_roles r1 ON r1.oid = am.roleid AND r1.rolname = 'clerk'
                  JOIN pg_roles r2 ON r2.oid = am.member AND r2.rolname = 'alice') THEN
    GRANT clerk TO alice WITH INHERIT TRUE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_auth_members am
                  JOIN pg_roles r1 ON r1.oid = am.roleid AND r1.rolname = 'supervisor'
                  JOIN pg_roles r2 ON r2.oid = am.member AND r2.rolname = 'clerk') THEN
    GRANT supervisor TO clerk WITH INHERIT TRUE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_auth_members am
                  JOIN pg_roles r1 ON r1.oid = am.roleid AND r1.rolname = 'auditor'
                  JOIN pg_roles r2 ON r2.oid = am.member AND r2.rolname = 'bob') THEN
    GRANT auditor TO bob WITH INHERIT FALSE, SET TRUE, ADMIN FALSE;
  END IF;
END $$;

-- ---------- P0-03 (متغير PG>=16): إغلاق عبر inherit_option على حافة التسلسل ----------
CREATE OR REPLACE VIEW v_secdef_audit AS
WITH RECURSIVE closure_all AS (
  -- الاتجاه الملزم: am.member → am.roleid (العضو يرث إلى الدور الممنوح)
  SELECT am.member, am.roleid, am.admin_option, am.inherit_option,
         ARRAY[am.member, am.roleid]::oid[] AS path, 1 AS depth
    FROM pg_auth_members am
  UNION ALL
  SELECT ca.member, am.roleid, am.admin_option, am.inherit_option,
         ca.path || am.roleid, ca.depth + 1
    FROM pg_auth_members am
    JOIN closure_all ca ON am.member = ca.roleid
   WHERE NOT (am.roleid = ANY(ca.path))          -- منع الدوران بمسار oids
),
closure_inherit AS (
  -- إغلاق الإرث فقط: يتبع حافات inherit_option=true حصراً
  SELECT am.member, am.roleid,
         ARRAY[am.member, am.roleid]::oid[] AS path, 1 AS depth
    FROM pg_auth_members am
   WHERE am.inherit_option
  UNION ALL
  SELECT ci.member, am.roleid,
         ci.path || am.roleid, ci.depth + 1
    FROM pg_auth_members am
    JOIN closure_inherit ci ON am.member = ci.roleid
   WHERE am.inherit_option AND NOT (am.roleid = ANY(ci.path))
)
SELECT DISTINCT
    ma.rolname AS member_name,
    mr.rolname AS role_name,
    ca.depth,
    ca.path AS path_oids,
    ca.admin_option,
    ca.inherit_option,
    EXISTS (SELECT 1 FROM closure_inherit ci
             WHERE ci.member = ca.member AND ci.roleid = ca.roleid AND ci.depth > 1)
      AS inherited_multilevel,
    CASE
      WHEN ca.depth = 1 AND ca.inherit_option THEN 'direct_inherit'
      WHEN ca.depth = 1 AND NOT ca.inherit_option THEN 'direct_noinherit'
      WHEN ca.depth > 1 AND EXISTS (SELECT 1 FROM closure_inherit ci
                                     WHERE ci.member = ca.member
                                       AND ci.roleid = ca.roleid
                                       AND ci.depth > 1)
        THEN 'inherited_multilevel'
      ELSE 'setrole_only'
    END AS membership_kind
  FROM closure_all ca
  JOIN pg_authid ma ON ma.oid = ca.member
  JOIN pg_authid mr ON mr.oid = ca.roleid;

-- ---------- P0-03 (متغير ما قبل 16): الإرث عبر rolinherit للعضو ----------
-- ما قبل PG16: خاصية الإرث على الدور العضو نفسه (pg_authid.rolinherit)
CREATE OR REPLACE VIEW v_secdef_audit_pre16 AS
WITH RECURSIVE closure_all AS (
  SELECT am.member, am.roleid, am.admin_option,
         ARRAY[am.member, am.roleid]::oid[] AS path, 1 AS depth
    FROM pg_auth_members am
  UNION ALL
  SELECT ca.member, am.roleid, am.admin_option,
         ca.path || am.roleid, ca.depth + 1
    FROM pg_auth_members am
    JOIN closure_all ca ON am.member = ca.roleid
   WHERE NOT (am.roleid = ANY(ca.path))
),
closure_inherit_pre16 AS (
  SELECT am.member, am.roleid,
         ARRAY[am.member, am.roleid]::oid[] AS path, 1 AS depth
    FROM pg_auth_members am
    JOIN pg_authid mb ON mb.oid = am.member
   WHERE mb.rolinherit
  UNION ALL
  SELECT ci.member, am.roleid,
         ci.path || am.roleid, ci.depth + 1
    FROM pg_auth_members am
    JOIN closure_inherit_pre16 ci ON am.member = ci.roleid
    JOIN pg_authid mb ON mb.oid = am.member
   WHERE mb.rolinherit AND NOT (am.roleid = ANY(ci.path))
)
SELECT DISTINCT
    ma.rolname AS member_name,
    mr.rolname AS role_name,
    ca.depth,
    ca.path AS path_oids,
    ca.admin_option,
    EXISTS (SELECT 1 FROM closure_inherit_pre16 ci
             WHERE ci.member = ca.member AND ci.roleid = ca.roleid AND ci.depth > 1)
      AS inherited_multilevel,
    CASE
      WHEN ca.depth = 1 AND EXISTS (SELECT 1 FROM closure_inherit_pre16 ci
                                      WHERE ci.member = ca.member
                                        AND ci.roleid = ca.roleid AND ci.depth = 1)
        THEN 'direct_inherit'
      WHEN ca.depth = 1 THEN 'direct_noinherit'
      WHEN ca.depth > 1 AND EXISTS (SELECT 1 FROM closure_inherit_pre16 ci
                                      WHERE ci.member = ca.member
                                        AND ci.roleid = ca.roleid AND ci.depth > 1)
        THEN 'inherited_multilevel'
      ELSE 'setrole_only'
    END AS membership_kind
  FROM closure_all ca
  JOIN pg_authid ma ON ma.oid = ca.member
  JOIN pg_authid mr ON mr.oid = ca.roleid;

-- ---------- P1-06: المنح الأمنية المتوقعة (7 صفوف) + CHK-SEC-10 ----------
CREATE TABLE secdef_expected_grants (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  grantee TEXT NOT NULL,
  object_schema TEXT NOT NULL DEFAULT 'public',
  object_name TEXT NOT NULL,
  privilege TEXT NOT NULL,
  note TEXT,
  CONSTRAINT "CHK-SEC-10" CHECK (
    privilege IN ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE',
                  'REFERENCES','TRIGGER','EXECUTE','USAGE','CREATE')
    AND grantee <> 'postgres'
    AND grantee NOT LIKE 'pg\_%'
    AND object_name <> ''
  )
);

INSERT INTO secdef_expected_grants (grantee, object_schema, object_name, privilege, note) VALUES
  ('app_read', 'public', 'products', 'SELECT', 'عقد P1-06'),
  ('app_read', 'public', 'shipments', 'SELECT', 'عقد P1-06'),
  ('app_read', 'public', 'stock_movements', 'SELECT', 'عقد P1-06'),
  ('app_ops',  'public', 'shipments', 'UPDATE', 'عقد P1-06'),
  ('app_ops',  'public', 'stock_movements', 'INSERT', 'عقد P1-06'),
  ('app_ops',  'public', 'fn_cancel_shipment', 'EXECUTE', 'عقد P1-06'),
  ('app_admin','public', 'integrity_freeze_scopes', 'SELECT', 'عقد P1-06');
