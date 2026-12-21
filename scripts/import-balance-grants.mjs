import { readFile } from "node:fs/promises";
import { getPool } from "../db/pool.js";
import { ChannelHealthStore } from "../server/channel-health-store.js";

const [snapshot, approval] = process.argv.slice(2);
if (!snapshot || !approval) throw new Error("请提供签核快照与审批记录");
const pool = getPool();
try {
  const store = new ChannelHealthStore(pool);
  await store.importGrants(await readFile(snapshot, "utf8"), JSON.parse(await readFile(approval, "utf8")));
  console.log("授权基线已录入，所选渠道的两个开关均已关闭");
} catch {
  console.error("录入失败，请核对签核记录、版本和渠道占用");
  process.exitCode = 1;
} finally {
  await pool.end();
}
