// 给 new-api 的 root 用户加额度（评测大量请求会耗尽默认额度，之后所有请求返回 403 "Insufficient user quota"）。
// 管理员密码来自环境变量，不在仓库里写死
const ROOT_PASSWORD = process.env.NEWAPI_ROOT_PASSWORD;
if (!ROOT_PASSWORD) throw new Error("set NEWAPI_ROOT_PASSWORD (any value; it becomes the initial root password of the throwaway new-api container)");
const BASE = process.env.NEWAPI ?? "http://gw-newapi:3000";
const call = async (method, path, body, bearer) => {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}`, "New-Api-User": "1" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
};
const login = await call("POST", "/api/user/login", { username: "root", password: ROOT_PASSWORD });
const bearer = login.data.access_token;
const me = await call("GET", "/api/user/self", undefined, bearer);
console.error("before:", JSON.stringify({ quota: me.data?.quota, used: me.data?.used_quota }));
const upd = await call("POST", "/api/user/manage", { id: 1, action: "add_quota", mode: "override", value: 900000000000 }, bearer);
console.error("update:", JSON.stringify(upd).slice(0, 160));
const me2 = await call("GET", "/api/user/self", undefined, bearer);
console.error("after:", JSON.stringify({ quota: me2.data?.quota, used: me2.data?.used_quota }));
