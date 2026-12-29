import { appendFileSync } from "node:fs";
const t0 = Date.now(); const log = (m) => appendFileSync(process.env.PROBE_LOG, `${Date.now() - t0} ${m}\n`);
const i = process.stdin; const raw = i.setRawMode.bind(i);
i.setRawMode = (on) => { log(`setRawMode(${on}) paused=${i.isPaused()}`); return raw(on); };
const on = i.on.bind(i);
let hooked = false;
i.on = (ev, fn) => { if (ev === "data" && !hooked) { hooked = true; on("data", (d) => log(`data ${JSON.stringify(String(d))}`)); } return on(ev, fn); };
on("end", () => log("END")); on("close", () => log("CLOSE")); on("pause", () => log("pause")); on("error", (e) => log(`error ${e.message}`));
process.on("exit", (c) => log(`exit ${c}`)); process.on("SIGINT", () => log("SIGINT"));
