export function bitError(error) {
  const status = Number(error?.response?.status || error?.status || 0);
  const code = String(error?.code || "");
  const text = String(error?.message || error?.msg || "");
  let result;
  if (status === 401 || status === 403 || /(?:api.?key|token|鉴权|未授权|密钥).*(?:无效|错误|失效|失败|过期|验证|授权|invalid|required|fail)|(?:invalid|unauthorized|forbidden).*(?:api.?key|token)/i.test(text)) {
    result = new Error("比特 API 鉴权失败，请检查 API 密钥");
    result.code = "BIT_AUTH";
  } else {
    const timedOut = code === "ECONNABORTED" || code === "ETIMEDOUT" || /timeout/i.test(code);
    result = new Error(timedOut ? "比特接口响应超时，正在重试" : "比特连接暂时不可用，正在重试");
    result.code = "BIT_TRANSIENT";
  }
  return result;
}
