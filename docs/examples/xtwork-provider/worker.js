const api = "https://auth.example.com";
let attemptId;
let session;

export async function onView(method) {
  if (method === "attempt") {
    attemptId = undefined;
    session = undefined;
    const { status, body } = await xtwork.http.request({ url: api + "/attempt", method: "POST", body: {} });
    if (status !== 200 || !body?.attemptId || typeof body.authorizationUrl !== "string") {
      throw new Error("无法创建登录请求。");
    }
    attemptId = body.attemptId;
    return { url: body.authorizationUrl };
  }
  if (method === "poll" && attemptId) {
    const { status, body } = await xtwork.http.request({
      url: api + "/poll", method: "POST", body: { attemptId, waitSeconds: 20 },
    });
    if (status === 202) return { ready: false };
    if (status !== 200 || typeof body?.sessionToken !== "string" || !body.sessionToken) {
      throw new Error("登录已失效。");
    }
    session = body.sessionToken;
    attemptId = undefined;
    return { ready: true };
  }
  if (method === "configure" && session) {
    const { channelId, expiresAt } = await xtwork.channels.exchange({
      url: api + "/exchange", method: "POST", bearer: session, body: {},
    });
    if (expiresAt) {
      const at = new Date(Math.max(Date.now(), Date.parse(expiresAt) - 86400000)).toISOString();
      await xtwork.schedule.set("renew", { at, payload: { expiresAt } });
    } else {
      await xtwork.schedule.cancel("renew");
    }
    return { channelId, expiresAt: expiresAt ?? null };
  }
  throw new Error("请重新登录。");
}

export async function onSchedule(id, payload) {
  if (id === "renew") {
    await xtwork.notify({ title: "请更新模型渠道密钥", body: "到期时间 " + payload.expiresAt });
  }
  return null;
}

export async function onService(method, input, context) {
  if (method !== "profile" || context.callerId !== "reports") throw new Error("未授权。");
  if (!session) return { signedIn: false };
  const { status, body } = await xtwork.http.request({ url: api + "/me", bearer: session });
  if (status === 401) {
    session = undefined;
    return { signedIn: false };
  }
  if (status !== 200 || typeof body?.displayName !== "string") throw new Error("无法读取账户。");
  return { signedIn: true, displayName: body.displayName };
}
