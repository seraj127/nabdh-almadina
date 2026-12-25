// أداة تنفيذ نصوص SQL على PG الاختباري مع تتبع أخطاء دقيق
import { Client } from "pg";

const args = process.argv.slice(2);
const mode = args[0]; // "exec" | "query"
const file = args[1];

const client = new Client({ host: "127.0.0.1", port: 5499, user: "postgres", database: "nabdh_v511" });
const notices: string[] = [];
client.on("notice", (n) => notices.push(String(n.message ?? n)));

await client.connect();
const sql = await Bun.file(file).text();

try {
  if (mode === "query") {
    const r = await client.query(sql);
    if (r.rows && r.rows.length > 0) {
      for (const row of r.rows.slice(0, 200)) console.log(JSON.stringify(row));
      console.log(`-- rows: ${r.rowCount}`);
    } else {
      console.log(`-- ok, rows: ${r.rowCount ?? 0}`);
    }
  } else {
    await client.query(sql);
    console.log(`-- executed OK: ${file}`);
  }
} catch (e: any) {
  console.error(`-- FAILED: ${file}`);
  console.error(`-- code=${e.code ?? "?"} message=${e.message}`);
  if (e.where) console.error(`-- where=${e.where}`);
  if (e.hint) console.error(`-- hint=${e.hint}`);
  process.exitCode = 1;
} finally {
  for (const n of notices) console.log(`NOTICE: ${n}`);
  await client.end();
}
