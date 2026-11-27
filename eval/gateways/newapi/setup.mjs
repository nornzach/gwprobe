// 初始化 new-api：建管理员、建两个渠道（OpenAI 兼容 / Claude 消息格式，都指向 DeepSeek）、建一个令牌，打印令牌 key。
// 管理员密码来自环境变量，不在仓库里写死
const ROOT_PASSWORD = process.env.NEWAPI_ROOT_PASSWORD;
if (!ROOT_PASSWORD) throw new Error("set NEWAPI_ROOT_PASSWORD (any value; it becomes the initial root password of the throwaway new-api container)");
// 在评测镜像里、与 gw-newapi 同一个 docker 网络下运行：  docker run -i --network gwnet -e DEEPSEEK_API_KEY=... --entrypoint node gwprobe-eval - < setup.mjs
const BASE = process.env.NEWAPI ?? "http://gw-newapi:3000";
const KEY = process.env.DEEPSEEK_API_KEY;
const OAI_BASE = process.env.OAI_BASE ?? "https://api.deepseek.com";
const ANTH_BASE = process.env.ANTH_BASE ?? "https://api.deepseek.com/anthropic";
let cookie = "";
let uid = "";
let bearer = "";
async function call(method, path, body) {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(uid ? { "New-Api-User": uid } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.getSetCookie?.() ?? [];
  if (sc.length) cookie = sc.map((c) => c.split(";")[0]).join("; ");
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { raw: t.slice(0, 300), status: r.status }; }
}
const st = await call("GET", "/api/status");
const onlyKey = process.argv.includes("--key-only");
console.error("status.setup =", st.data?.setup, "version =", st.data?.version);
if (st.data && st.data.setup === false) console.error("setup:", JSON.stringify(await call("POST", "/api/setup", { username: "root", password: ROOT_PASSWORD, confirmPassword: ROOT_PASSWORD, SelfUseModeEnabled: true, DemoSiteEnabled: false })).slice(0, 200));
const login = await call("POST", "/api/user/login", { username: "root", password: ROOT_PASSWORD });
uid = String(login.data?.user?.id ?? login.data?.id ?? "1");
bearer = login.data?.access_token ?? "";
console.error("login:", login.success, "uid", uid);
const mk = async (name, type, base_url, models, mapping) => {
  const r = await call("POST", "/api/channel/", { mode: "single", channel: { name, type, key: KEY, base_url, models, group: "default", model_mapping: JSON.stringify(mapping), priority: 0, weight: 1, status: 1 } });
  console.error("channel", name, JSON.stringify(r).slice(0, 160));
};
await mk("ds-openai", 1, OAI_BASE, "ds-oai", { "ds-oai": "deepseek-flash" });
await mk("ds-claude", 14, ANTH_BASE, "ds-anth", { "ds-anth": "deepseek-flash" });
const tk = await call("POST", "/api/token/", { name: "eval", remain_quota: 500000000, unlimited_quota: true, expired_time: -1, model_limits_enabled: false, group: "" });
console.error("token create:", JSON.stringify(tk).slice(0, 200));
const list = await call("GET", "/api/token/?p=1&size=10");
console.error("token list:", JSON.stringify(list).slice(0, 400));
const id = list.data?.items?.[0]?.id ?? 1;
const full = await call("POST", `/api/token/${id}/key`);
console.error("token key response:", JSON.stringify(full).replace(/sk-[A-Za-z0-9]{8,}/g, "sk-***").slice(0, 120));
const key = full.data?.key ?? list.data?.items?.[0]?.key;
console.log(key ? (key.startsWith("sk-") ? key : "sk-" + key) : "NO_KEY");
