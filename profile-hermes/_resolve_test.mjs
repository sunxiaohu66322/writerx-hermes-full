import { pathToFileURL } from "node:url";
const p = "F:/Users/Administrator/AppData/Roaming/WriterX Hermes/dsh-home/profiles/hermes/node_modules/@local/dsh-style-assets/index.js";
try {
  const m = await import(pathToFileURL(p).href);
  console.log("模块解析 OK，导出数:", Object.keys(m).length);
  console.log("openStore:", typeof m.openStore);
  const s = await m.openStore({ dataRoot: "F:/Users/Administrator/AppData/Roaming/WriterX Hermes/dsh-home/writerx-style-assets" });
  await s.init();
  const reg = await s.readRegistry();
  console.log("真实数据根读取 OK");
  console.log("counts:", JSON.stringify(reg.counts));
} catch (e) {
  console.log("失败:", e.message);
}
