// SMS.ru integration (auth via SMS)
// Module is dormant by default — only used when SMS_AUTH_ENABLED=true.
// Docs: https://sms.ru/api/send

const axios = require("axios");

const API_BASE = "https://sms.ru";

function isEnabled() {
  return String(process.env.SMS_AUTH_ENABLED || "").toLowerCase() === "true";
}

function getApiId() {
  return process.env.SMS_RU_API_ID || "";
}

function getSender() {
  return process.env.SMS_RU_SENDER || "";
}

function isTestMode() {
  return String(process.env.SMS_RU_TEST_MODE || "").toLowerCase() === "true";
}

function normalizePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 11 && digits.startsWith("8")) return "7" + digits.slice(1);
  if (digits.length === 10) return "7" + digits;
  return digits;
}

function generateCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

// Журнал отправленных смс: номер, id у оператора и статус. Без этого нельзя
// ответить на простой вопрос «дошла ли смс клиенту» (25.09.2026). Коды из смс
// авторизации не пишем — только сам факт отправки.
const SMS_LOG = require("path").join(__dirname, ".esim", "smslog.json");
function logSms(phone, message, smsId, status) {
  try {
    const fs = require("fs");
    const txt = /\b\d{4}\b/.test(String(message)) && String(message).length < 90
      ? "(код авторизации)" : String(message || "").slice(0, 160);
    let all = [];
    try { all = JSON.parse(fs.readFileSync(SMS_LOG, "utf8")); } catch (_) { all = []; }
    all.unshift({ ts: Date.now(), phone, text: txt, smsId: smsId || null, status: status || null });
    fs.mkdirSync(require("path").dirname(SMS_LOG), { recursive: true });
    fs.writeFileSync(SMS_LOG, JSON.stringify(all.slice(0, 2000), null, 1), "utf8");
  } catch (e) { console.error("sms log:", e.message); }
}

function publicIp(raw) {
  let ip = String(raw || "").trim().replace(/^::ffff:/i, "");
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [+v4[1], +v4[2]];
    if (v4.slice(1).some((x) => +x > 255)) return "";
    if (a === 10 || a === 127 || a === 0 || a >= 224) return "";
    if (a === 172 && b >= 16 && b <= 31) return "";
    if (a === 192 && b === 168) return "";
    if (a === 169 && b === 254) return "";
    if (a === 100 && b >= 64 && b <= 127) return "";
    return ip;
  }
  if (/^[23][0-9a-f]{3}:[0-9a-f:]+$/i.test(ip)) return ip; // глобальный IPv6
  return "";
}

async function sendMessage(phone, message, userIp) {
  const apiId = getApiId();
  if (!apiId) {
    throw new Error("SMS_RU_API_ID is not set");
  }

  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) {
    throw new Error("Invalid phone number");
  }

  const params = {
    api_id: apiId,
    to: normalizedPhone,
    msg: String(message || ""),
    json: 1,
  };

  if (getSender()) params.from = getSender();
  // IP клиента для антифрода SMS.RU (кабинет просит передавать его с кодами входа).
  // Только публичный адрес: на локальный SMS.RU отвечает ошибкой 507 и код не уходит.
  const pubIp = publicIp(userIp);
  if (pubIp) params.ip = pubIp;
  if (isTestMode()) params.test = 1;

  try {
    const response = await axios.get(`${API_BASE}/sms/send`, { params, timeout: 10000 });
    const data = response.data || {};

    if (data.status === "OK") {
      const smsObj = data.sms && data.sms[normalizedPhone];
      const smsStatus = smsObj ? smsObj.status : "UNKNOWN";
      const smsCode = smsObj ? smsObj.status_code : null;
      const ok = smsStatus === "OK";
      logSms(normalizedPhone, message, smsObj && smsObj.sms_id, smsStatus);
      return {
        ok,
        smsStatus,
        smsCode,
        balance: data.balance,
        testMode: isTestMode(),
        raw: data,
      };
    }

    return {
      ok: false,
      error: data.status_text || "SMS.ru error",
      raw: data,
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message || "Network error",
    };
  }
}

async function sendCode(phone, code, userIp) {
  return sendMessage(phone, `Код для входа в личный кабинет VOYO: ${code}`, userIp);
}

async function sendQuestionnaireLink(phone, link) {
  return sendMessage(phone, `Заполните опросный лист VOYO: ${link}`);
}

async function sendFeedbackLink(phone, link) {
  return sendMessage(phone, `Поделитесь вашим опытом использования личного кабинета VOYO: ${link}`);
}

async function getBalance() {
  const apiId = getApiId();
  if (!apiId) return null;
  try {
    const r = await axios.get(`${API_BASE}/my/balance`, {
      params: { api_id: apiId, json: 1 },
      timeout: 5000,
    });
    return r.data;
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = {
  isEnabled,
  isTestMode,
  normalizePhone,
  generateCode,
  sendCode,
  sendMessage,
  sendQuestionnaireLink,
  sendFeedbackLink,
  getBalance,
};
