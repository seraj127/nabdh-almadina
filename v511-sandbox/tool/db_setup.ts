// إعادة إنشاء قاعدة الاختبار من الصفر قبل كل تشغيل كامل (idempotent)
import { Client } from "pg";
const admin = new Client({ host: "127.0.0.1", port: 5499, user: "postgres", database: "postgres" });
await admin.connect();
await admin.query("DROP DATABASE IF EXISTS nabdh_v511 WITH (FORCE)");
await admin.query("CREATE DATABASE nabdh_v511 ENCODING 'UTF8'");
console.log("RECREATED nabdh_v511");
await admin.end();
