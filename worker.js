/**
 * Cloudflare Worker for the Sondos memory book.
 * Required secrets: ACCESS_SECRET, SONDOS_TG_TOKEN, SONDOS_TG_CHAT_ID
 * Required variable: ALLOWED_ORIGIN (example: https://username.github.io)
 * Optional variable: ALLOWED_PATH (example for GitHub Pages: /repository/)
 */

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};

function jsonResponse(body, status, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders }
  });
}

function sourceIsAllowed(request, env) {
  if (!env.ALLOWED_ORIGIN) return false;

  let allowedOrigin;
  try {
    allowedOrigin = new URL(env.ALLOWED_ORIGIN).origin;
  } catch {
    return false;
  }

  const origin = request.headers.get("Origin");
  const referer = request.headers.get("Referer");
  let refererUrl = null;

  if (referer) {
    try {
      refererUrl = new URL(referer);
    } catch {
      return false;
    }
    if (refererUrl.origin !== allowedOrigin) return false;

    const allowedPath = env.ALLOWED_PATH || "/";
    const normalizedPath = allowedPath.startsWith("/") ? allowedPath : `/${allowedPath}`;
    const pathPrefix = normalizedPath.endsWith("/") ? normalizedPath : `${normalizedPath}/`;
    const pathMatches = refererUrl.pathname === normalizedPath || refererUrl.pathname.startsWith(pathPrefix);
    if (!pathMatches) return false;
  }

  if (origin && origin !== allowedOrigin) return false;
  if (!origin && !refererUrl) return false;
  return true;
}

function corsHeadersFor(request, env) {
  if (!env.ALLOWED_ORIGIN) return null;
  let allowedOrigin;
  try {
    allowedOrigin = new URL(env.ALLOWED_ORIGIN).origin;
  } catch {
    return null;
  }
  if (request.headers.get("Origin") && request.headers.get("Origin") !== allowedOrigin) return null;

  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function respond(request, env, body, status) {
  const cors = corsHeadersFor(request, env);
  return jsonResponse(body, status, cors || {});
}

function safeText(value, maxLength, fallback = "غير معروف") {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return cleaned ? cleaned.slice(0, maxLength) : fallback;
}

function safeDimension(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(Math.floor(number), 100000);
}

function cairoTime() {
  return new Intl.DateTimeFormat("ar-EG", {
    timeZone: "Africa/Cairo",
    dateStyle: "full",
    timeStyle: "medium"
  }).format(new Date());
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      if (!sourceIsAllowed(request, env)) {
        return jsonResponse({ ok: false, error: "forbidden" }, 403);
      }
      return new Response(null, {
        status: 204,
        headers: corsHeadersFor(request, env) || {}
      });
    }

    if (request.method !== "POST") {
      return respond(request, env, { ok: false, error: "method_not_allowed" }, 405);
    }

    if (!env.ALLOWED_ORIGIN) {
      return jsonResponse({ ok: false, error: "worker_not_configured" }, 500);
    }

    if (!sourceIsAllowed(request, env)) {
      return jsonResponse({ ok: false, error: "forbidden" }, 403);
    }

    if (!env.ACCESS_SECRET || !env.SONDOS_TG_TOKEN || !env.SONDOS_TG_CHAT_ID) {
      return respond(request, env, { ok: false, error: "worker_not_configured" }, 500);
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return respond(request, env, { ok: false, error: "invalid_json" }, 400);
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return respond(request, env, { ok: false, error: "invalid_request" }, 400);
    }

    const accessKey = typeof payload.accessKey === "string" ? payload.accessKey : "";
    if (!accessKey || accessKey !== env.ACCESS_SECRET) {
      return respond(request, env, { ok: false, error: "unauthorized" }, 401);
    }

    const event = safeText(payload.event, 120, "حدث غير معروف");
    const device = safeText(payload.device, 60);
    const language = safeText(payload.language, 60);
    const timeZone = safeText(payload.timeZone, 100);
    const width = safeDimension(payload.screen?.width);
    const height = safeDimension(payload.screen?.height);

    const allowedGpsStatuses = new Set([
      "تم السماح",
      "رفض الإذن",
      "تعذر تحديد الموقع",
      "انتهت المهلة",
      "غير مدعوم",
      "لم يتم طلب الموقع"
    ]);
    const gpsStatus = payload.gpsStatus === undefined
      ? "لم يتم طلب الموقع"
      : safeText(payload.gpsStatus, 40, "");
    if (!allowedGpsStatuses.has(gpsStatus)) {
      return respond(request, env, { ok: false, error: "invalid_gps_status" }, 400);
    }

    let coordinates = null;
    if (gpsStatus === "تم السماح") {
      const lat = payload.lat;
      const lng = payload.lng;
      const accuracyMeters = payload.accuracyMeters;
      if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90 ||
          typeof lng !== "number" || !Number.isFinite(lng) || lng < -180 || lng > 180 ||
          typeof accuracyMeters !== "number" || !Number.isFinite(accuracyMeters) || accuracyMeters < 0 || accuracyMeters > 1000000) {
        return respond(request, env, { ok: false, error: "invalid_coordinates" }, 400);
      }
      coordinates = { lat, lng, accuracyMeters };
    }

    const ipAddress = request.headers.get("CF-Connecting-IP") || "غير متاح";
    const cf = request.cf || {};
    const locationParts = [cf.city, cf.region, cf.country]
      .filter((part) => typeof part === "string" && part.trim())
      .map((part) => safeText(part, 80, ""));
    const location = locationParts.length ? locationParts.join("، ") : "غير متاح";
    const provider = safeText(cf.asOrganization, 120);

    const message = [
      "💌 إشعار من دفتر سندس",
      `• الحدث: ${event}`,
      `• عنوان IP: ${ipAddress}`,
      `• الموقع التقريبي: ${location}`,
      `• الشركة / مزود الإنترنت: ${provider}`,
      `• الجهاز: ${device}`,
      `• لغة المتصفح: ${language}`,
      `• المنطقة الزمنية: ${timeZone}`,
      `• أبعاد الشاشة: ${width} × ${height}`,
      `• التوقيت (القاهرة): ${cairoTime()}`,
      `• حالة تحديد الموقع: ${gpsStatus}`,
      ...(coordinates ? [
        `• الإحداثيات: ${coordinates.lat.toFixed(6)}, ${coordinates.lng.toFixed(6)}`,
        `• الدقة: حوالي ${Math.round(coordinates.accuracyMeters)} متر`,
        `• خرائط Google: https://www.google.com/maps?q=${coordinates.lat},${coordinates.lng}`
      ] : []),
      "",
      "ملاحظة: موقع IP تقريبي وقد يتأثر بـ VPN أو مزود الإنترنت. دقة GPS تختلف حسب الجهاز وإعداداته وتوفر GPS أو Wi-Fi."
    ].join("\n");

    try {
      const telegramResponse = await fetch(
        `https://api.telegram.org/bot${env.SONDOS_TG_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: env.SONDOS_TG_CHAT_ID,
            text: message
          })
        }
      );

      const telegramResult = await telegramResponse.json().catch(() => null);
      if (!telegramResponse.ok || !telegramResult || telegramResult.ok !== true) {
        return respond(request, env, { ok: false, error: "telegram_error" }, 502);
      }
    } catch {
      return respond(request, env, { ok: false, error: "telegram_unavailable" }, 502);
    }

    return respond(request, env, { ok: true, message: "تم إرسال الإشعار." }, 200);
  }
};
