// LinkUp Cloudflare Worker (linkup-push) - FIXED version (deploy this one)
// Based on the verbatim retrieved version in linkup-push.js, with these fixes:
// FIX 1: lastSentDate date-format bug in runMorningWeatherJob.
//   patchUserWeatherLastSent stores lastSentDate as "YYYY-MM-DD" (e.g. "2026-12-11"),
//   but the original code compared it against the dash-less ymd "20261211" and
//   computed Math.abs(ymd - "YYYY-MM-DD") = NaN, so EVERY user who had ever been
//   marked sent was skipped on every later day. The original also skipped anyone
//   whose last send was not exactly yesterday (diff !== 1), so one missed day
//   stopped all future briefings, and it contained a hard-coded "20261207" test date.
//   Fixed dedup: skip only if lastSentDate is today; the per-day message ID
//   (m_wx_daily_<uid>_<date>) already prevents same-day duplicates.
// FIX 2 (2026-12-12): uid mismatch. The Worker used the Firestore document ID
//   (e.g. "u_mx7eaxiw_34y6b") as the uid for the message ID, chatId, "to" field
//   and OneSignal target, but the app uses the account ID in the doc's "id"
//   field (e.g. "waiyinnn"). A Worker-sent briefing would land in a chat the
//   app never shows, and the push would target a non-existent external ID.
//   Fixed: use fields.id as the account ID (fallback: document ID); the
//   document ID is still used when patching weatherAlert.lastSentDate.
// FIX 3 (2026-12-12): resilience + diagnostics. A failed OneSignal push no
//   longer blocks the in-app message write; one failed HKO endpoint no longer
//   kills the whole job; lastSentDate is only marked after the message write
//   succeeds (or the message already exists), so failures retry on the next
//   Cron run inside the window; each run logs what it did (see Worker logs).
// STILL TO DO BEFORE DEPLOYING: replace GAS_MUSIC_URL (line ~2) with your real
// Google Apps Script /exec URL, and set Worker secrets ONESIGNAL_APP_ID /
// ONESIGNAL_REST_API_KEY (or ONESIGNAL_API_KEY) and Cron Trigger */5 * * * *.
// NOTE: this Worker reads/writes Firestore via the REST API with NO auth header,
// so it only works while the Firestore rules allow unauthenticated access
// (test mode). If rules are tightened, add a Firebase service-account token.

// ⚠️ 請把下方引號內換成你原本的 Google Apps Script /exec 網址（保留搜歌功能）
const GAS_MUSIC_URL = "把你原本的_Apps_Script_網址貼在這裡";

const FB_PROJECT = "linkup-2910";
const FB_BASE = `https://firestore.googleapis.com/v1/projects/${FB_PROJECT}/databases/(default)/documents`;
const APP_URL = "https://html2910.github.io/LinkUp/";
const BOT_ID = "weather_assistant";

function getHktNow() {
  const hkt = new Date(Date.now() + 8 * 3600000);
  const y = hkt.getUTCFullYear();
  const m = String(hkt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(hkt.getUTCDate()).padStart(2, "0");
  const hh = hkt.getUTCHours();
  const mm = hkt.getUTCMinutes();
  return { dateStr: `${y}-${m}-${d}`, ymd: `${y}${m}${d}`, mins: hh * 60 + mm };
}

function getHktOffsetYmd(offsetDays) {
  const d = new Date(Date.now() + 8 * 3600000 + offsetDays * 86400000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function fmtYmd(ymd) {
  const s = String(ymd || "");
  return s.length === 8 ? `${Number(s.slice(4, 6))}月${Number(s.slice(6, 8))}日` : "";
}

function parseTimeToMins(hmStr) {
  const parts = String(hmStr || "07:30").split(":");
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const hh = Number.isFinite(h) && h >= 0 && h <= 23 ? h : 7;
  const mm = Number.isFinite(m) && m >= 0 && m <= 59 ? m : 30;
  return hh * 60 + mm;
}

function shortForecastPhrase(txt, maxLen) {
  const limit = Number(maxLen) || 26;
  const s = String(txt || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  const segs = s.split(/[。!？]/).map((x) => x.trim()).filter(Boolean);
  if (!segs.length) return s.length > limit ? s.slice(0, limit - 1) + "…" : s;
  let out = segs[0];
  if (segs.length > 1 && (out.length + 1 + segs[1].length) <= limit) {
    out += "。" + segs[1];
  }
  return out.length > limit ? out.slice(0, limit - 1) + "…" : out;
}

function extractTodayForecastTempRh(todayF, flw) {
  let tempStr = "";
  let rhStr = "";
  if (todayF) {
    const minT = todayF.forecastMintemp ? Number(todayF.forecastMintemp.value) : null;
    const maxT = todayF.forecastMaxtemp ? Number(todayF.forecastMaxtemp.value) : null;
    const minRh = todayF.forecastMinrh ? Number(todayF.forecastMinrh.value) : null;
    const maxRh = todayF.forecastMaxrh ? Number(todayF.forecastMaxrh.value) : null;
    if (Number.isFinite(minT) && Number.isFinite(maxT)) tempStr = `${minT}°–${maxT}°C`;
    if (Number.isFinite(minRh) && Number.isFinite(maxRh)) rhStr = `${minRh}–${maxRh}%`;
  }
  const desc = String((flw && flw.forecastDesc) || "");
  const todayPart = desc.split(/[。；;]/)[0] || "";
  if (!tempStr && todayPart) {
    const mRange = todayPart.match(/(\d+)\s*[-–—~]\s*(\d+)\s*度/);
    const mLo = todayPart.match(/最低氣溫約?\s*(\d+)\s*度/);
    const mHi = todayPart.match(/最高氣溫約?\s*(\d+)\s*度/);
    if (mRange) tempStr = `${mRange[1]}°–${mRange[2]}°C`;
    if (mLo && mHi) tempStr = `${mLo[1]}°–${mHi[1]}°C`;
    else if (mHi) tempStr = `最高約 ${mHi[1]}°C`;
    else if (mLo) tempStr = `最低約 ${mLo[1]}°C`;
  }
  if (!rhStr && todayPart) {
    const mRh = todayPart.match(/百分之\s*(\d+)\s*(?:至|–|-)\s*(\d+)/);
    if (mRh) rhStr = `${mRh[1]}–${mRh[2]}%`;
  }
  return { tempStr, rhStr };
}

function fromFsVal(v) {
  if (!v) return null;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.booleanValue !== undefined) return !!v.booleanValue;
  if (v.integerValue !== undefined) return Number(v.integerValue);
  if (v.doubleValue !== undefined) return Number(v.doubleValue);
  if (v.mapValue && v.mapValue.fields) {
    const out = {};
    for (const [k, fv] of Object.entries(v.mapValue.fields)) out[k] = fromFsVal(fv);
    return out;
  }
  return null;
}

function buildAdvice(curTemp, minT, maxT, psr, forecastText, warnings) {
  const tMin = Number.isFinite(minT) ? minT : (Number.isFinite(curTemp) ? curTemp : 22);
  const tMax = Number.isFinite(maxT) ? maxT : (Number.isFinite(curTemp) ? curTemp : 26);
  const tRef = Number.isFinite(curTemp) ? Math.min(curTemp, tMin + 2) : tMin;

  let clothTag = "👕 短袖或薄長袖";
  if (tMin <= 12 || tRef <= 12) clothTag = "🧥 保暖厚衣";
  else if (tMin <= 16 || tRef <= 16) clothTag = "🧥 長袖加外套";
  else if (tMin <= 20 || tRef <= 20) clothTag = "👕 長袖＋輕便外套";
  else if (tMax <= 25) clothTag = "👕 短袖或薄長袖";
  else if (tMax <= 28) clothTag = "👕 輕便短袖";
  else clothTag = "🩳 透氣防暑";

  const wStr = (warnings || []).join(" ");
  const fStr = String(forecastText || "");
  const hasSevere = /暴雨|熱帶氣旋|八號|三號|一號|雷暴/.test(wStr) || /狂風雷暴|大雨|暴雨/.test(fStr);
  const hasRain = /驟雨|有雨|幾陣雨|雷暴/.test(fStr);
  const hasLight = /微雨|局部地區/.test(fStr);

  let umbTag = "✅ 無需帶傘";
  if (hasSevere || psr === "高") umbTag = "☔ 必須帶傘";
  else if (psr === "中高" || psr === "中" || (hasRain && !hasLight)) umbTag = "☂️ 建議帶傘";
  else if (psr === "中低" || hasLight || hasRain) umbTag = "🌂 可備摺傘";

  return { clothTag, umbTag };
}

async function sendOneSignalPush(env, targets, title, body, launchUrl) {
  const appId = env.ONESIGNAL_APP_ID || "663f5989-964e-467e-8595-1cf72aa1c053";
  const apiKey = env.ONESIGNAL_REST_API_KEY || env.ONESIGNAL_API_KEY || "";
  if (!apiKey || !targets.length) return null;
  const authHeader = apiKey.startsWith("os_v2_") ? `Key ${apiKey}` : `Basic ${apiKey}`;
  return fetch("https://api.onesignal.com/notifications", {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Authorization": authHeader
    },
    body: JSON.stringify({
      app_id: appId,
      target_channel: "push",
      include_aliases: { external_id: targets },
      headings: { en: title, "zh-Hant": title },
      contents: { en: body, "zh-Hant": body },
      url: launchUrl || APP_URL
    })
  });
}

async function patchUserWeatherLastSent(docId, wa, dateStr, ts) {
  const res = await fetch(`${FB_BASE}/linkup_users/${encodeURIComponent(docId)}?updateMask.fieldPaths=weatherAlert`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fields: {
        weatherAlert: {
          mapValue: {
            fields: {
              enabled: { booleanValue: true },
              time: { stringValue: String(wa.time || "07:30") },
              district: { stringValue: String(wa.district || "屯門") },
              lastSentDate: { stringValue: dateStr },
              updatedAt: { integerValue: String(ts || Date.now()) }
            }
          }
        }
      }
    })
  }).catch((err) => {
    console.log(`[weather] lastSent patch fetch error doc=${docId}: ${err && err.message}`);
    return null;
  });
  if (res && !res.ok) {
    const body = await res.text().catch(() => "");
    console.log(`[weather] lastSent patch FAILED doc=${docId} status=${res.status} body=${body.slice(0, 300)}`);
  }
  return res;
}

async function runMorningWeatherJob(env) {
  const hkt = getHktNow();
  const { dateStr, mins } = hkt;
  const dateYmd = hkt.ymd;
  const usersRes = await fetch(`${FB_BASE}/linkup_users?pageSize=100`, {
    method: "GET",
    headers: { "Content-Type": "application/json" }
  }).catch((err) => {
    console.log(`[weather] users fetch error: ${err && err.message}`);
    return null;
  });
  if (usersRes && !usersRes.ok) {
    const body = await usersRes.text().catch(() => "");
    console.log(`[weather] users fetch FAILED status=${usersRes.status} body=${body.slice(0, 300)}`);
  }
  const usersJson = usersRes ? await usersRes.json().catch(() => ({})) : {};
  const docs = Array.isArray(usersJson.documents) ? usersJson.documents : [];
  const dueUsers = [];

  for (const doc of docs) {
    const fields = doc.fields || {};
    const wa = fromFsVal(fields.weatherAlert);
    if (!wa || wa.enabled === false) continue;
    const docId = String(doc.name || "").split("/").pop();
    // FIX 2: the app identifies users by the account ID in the doc's "id"
    // field (e.g. "waiyinnn"), NOT by the Firestore document ID
    // (e.g. "u_mx7eaxiw_34y6b"). Message ID, chatId, "to" and the OneSignal
    // target must all use the account ID; only the lastSentDate patch uses
    // the document ID.
    const uid = String(fromFsVal(fields.id) || docId).replace(/^@+/, "");
    const targetMins = parseTimeToMins(wa.time || "07:30");
    // FIXED dedup: lastSentDate is stored as "YYYY-MM-DD" (see patchUserWeatherLastSent),
    // so compare it against dateStr, not the dash-less ymd. Skip only if already sent today.
    // (Original: compared against ymd and computed Math.abs(ymd - "YYYY-MM-DD") = NaN,
    // which skipped every user who had ever been sent once.)
    if (String(wa.lastSentDate || "") === dateStr) continue;
    // 嚴格只於指定時間起 10 分鐘內觸發 (配合 */5 * * * * Cron)
    if (hkt.mins >= targetMins && hkt.mins < targetMins + 10) {
      dueUsers.push({ uid, docId, wa });
    }
  }
  console.log(`[weather] run date=${dateStr} mins=${mins} users=${docs.length} due=${dueUsers.length}` +
    (dueUsers.length ? ` dueIds=${dueUsers.map((u) => u.uid).join(",")}` : ""));
  if (!dueUsers.length) return;

  const hkoBase = "https://data.weather.gov.hk/weatherAPI/opendata/weather.php";
  const hkoResults = await Promise.allSettled([
    fetch(`${hkoBase}?dataType=rhrread&lang=tc`).then((r) => r.json()),
    fetch(`${hkoBase}?dataType=flw&lang=tc`).then((r) => r.json()),
    fetch(`${hkoBase}?dataType=fnd&lang=tc`).then((r) => r.json()),
    fetch(`${hkoBase}?dataType=warnsum&lang=tc`).then((r) => r.json())
  ]);
  const [rhr, flw, fnd, warn] = hkoResults.map((r, i) => {
    if (r.status === "fulfilled") return r.value;
    console.log(`[weather] HKO fetch ${i} failed: ${r.reason && r.reason.message}`);
    return {};
  });
  const warnings = Object.values(warn || {}).map((w) => w && w.name).filter(Boolean);
  const fList = (fnd && Array.isArray(fnd.weatherForecast)) ? fnd.weatherForecast : [];
  const todayYmd = hkt.ymd;
  const tmrYmd = getHktOffsetYmd(1);
  const todayF = fList.find((x) => x && String(x.forecastDate) === todayYmd) || null;
  const nextF = fList.find((x) => x && String(x.forecastDate) === tmrYmd)
    || fList.find((x) => x && String(x.forecastDate) > todayYmd)
    || fList[0] || null;
  const minT = todayF && todayF.forecastMintemp ? Number(todayF.forecastMintemp.value) : null;
  const maxT = todayF && todayF.forecastMaxtemp ? Number(todayF.forecastMaxtemp.value) : null;
  const psr = todayF ? (todayF.PSR || "") : "";
  const fDesc = (flw && flw.forecastDesc) || (todayF && todayF.forecastWeather) || "";
  const { tempStr: todayTempFc, rhStr: todayRhFc } = extractTodayForecastTempRh(todayF, flw);
  const todayShort = shortForecastPhrase(fDesc, 46);
  const todayFcParts = [];
  if (todayTempFc) todayFcParts.push(todayTempFc);
  if (todayRhFc) todayFcParts.push(`濕度 ${todayRhFc}`);
  const temps = (rhr && rhr.temperature && Array.isArray(rhr.temperature.data)) ? rhr.temperature.data : [];
  const rh = (rhr && rhr.humidity && Array.isArray(rhr.humidity.data) && rhr.humidity.data[0]) ? rhr.humidity.data[0].value : null;

  for (const u of dueUsers) {
    // 每日唯一訊息 ID，杜絕跨裝置或 Cron 重複發送
    const mid = `m_wx_daily_${u.uid}_${hkt.dateStr}`;
    const checkRes = await fetch(`${FB_BASE}/linkup_messages/${encodeURIComponent(mid)}`);
    if (checkRes.ok) {
      await patchUserWeatherLastSent(u.docId, u.wa, hkt.dateStr, Date.now());
      continue;
    }

    const dist = u.wa.district || "屯門";
    const tObj = temps.find((x) => x.place === dist)
      || temps.find((x) => x.place === "香港天文台")
      || temps[0] || {};
    const curT = Number.isFinite(Number(tObj.value)) ? Number(tObj.value) : null;
    const adv = buildAdvice(curT, minT, maxT, psr, fDesc, warnings);

    const lines = [
      `🌤️ 天氣簡報 (${fmtYmd(todayYmd)})`,
      `📍 ${tObj.place || dist} 現時 ${curT !== null ? curT + "°C" : "--"}${rh !== null ? `｜濕度 ${rh}%` : ""}`,
    ];
    if (warnings.length) lines.push(`⚠️ ${warnings.join("、")}`);
    if (todayFcParts.length) lines.push(`📅 今日預報：${todayFcParts.join(" | ")}`);
    if (todayShort) lines.push(`📝 今日預報：${todayShort}`);
    lines.push(`${adv.clothTag} · ${adv.umbTag}`);
    if (nextF) {
      const nMin = nextF.forecastMintemp ? nextF.forecastMintemp.value : "--";
      const nMax = nextF.forecastMaxtemp ? nextF.forecastMaxtemp.value : "--";
      const nMinRh = nextF.forecastMinrh ? nextF.forecastMinrh.value : null;
      const nMaxRh = nextF.forecastMaxrh ? nextF.forecastMaxrh.value : null;
      const nRhStr = (nMinRh !== null && nMaxRh !== null) ? `｜濕度 ${nMinRh}–${nMaxRh}%` : "";
      const shortNext = shortForecastPhrase(nextF.forecastWeather, 26);
      lines.push(`📅 明日（${fmtYmd(nextF.forecastDate)}）：${nMin}°–${nMax}°C${nRhStr}｜降雨${nextF.PSR || "--"}${shortNext ? "｜" + shortNext : ""}`);
    }

    const pushTitle = `🌤️ ${tObj.place || dist} ${curT !== null ? curT + "°C" : ""} · ${adv.umbTag}`;
    const pushBody = `${todayFcParts.length ? todayFcParts.join(" ") + "｜" : ""}${todayShort ? todayShort + "｜" : ""}${adv.clothTag}`;
    // A push failure must not block the in-app message write below.
    try {
      const pushRes = await sendOneSignalPush(env, [u.uid], pushTitle, pushBody, `${APP_URL}?chat=${BOT_ID}`);
      console.log(`[weather] push uid=${u.uid} status=${pushRes ? pushRes.status : "no-key-or-target"}`);
    } catch (err) {
      console.log(`[weather] push error uid=${u.uid}: ${err && err.message}`);
    }

    const ts = Date.now();
    const cid = [u.uid, BOT_ID].sort().join("__");
    const msgRes = await fetch(`${FB_BASE}/linkup_messages/${encodeURIComponent(mid)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fields: {
          id: { stringValue: mid },
          chatId: { stringValue: cid },
          _canonChatId: { stringValue: cid },
          from: { stringValue: BOT_ID },
          to: { stringValue: u.uid },
          text: { stringValue: lines.join("\n") },
          read: { booleanValue: false },
          deleted: { booleanValue: false },
          ts: { integerValue: String(ts) },
          seq: { integerValue: "1" }
        }
      })
    }).catch((err) => {
      console.log(`[weather] message write fetch error uid=${u.uid}: ${err && err.message}`);
      return null;
    });

    if (msgRes && msgRes.ok) {
      console.log(`[weather] message written uid=${u.uid} mid=${mid}`);
      await patchUserWeatherLastSent(u.docId, u.wa, hkt.dateStr, ts);
    } else {
      // Do NOT mark sent: the next Cron run inside the window will retry.
      const body = msgRes ? await msgRes.text().catch(() => "") : "";
      console.log(`[weather] message write FAILED uid=${u.uid} status=${msgRes ? msgRes.status : "fetch-error"} body=${body.slice(0, 300)}`);
    }
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runMorningWeatherJob(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 1. Apple Music 搜歌代理 (/music?term=...)
    if (request.method === "GET" && url.pathname === "/music") {
      const term = (url.searchParams.get("term") || "").trim();
      if (!term) {
        return new Response(JSON.stringify({ results: [] }), {
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      try {
        const res = await fetch(`${GAS_MUSIC_URL}?term=${encodeURIComponent(term)}`, {
          redirect: "follow",
          signal: AbortSignal.timeout(6000)
        });
        const txt = await res.text();
        return new Response(txt, {
          status: res.ok ? 200 : res.status,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=600"
          }
        });
      } catch (err) {
        return new Response(JSON.stringify({ results: [], error: err.message }), {
          status: 502,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
    }

    // 2. OneSignal 鎖屏推播轉發 (POST)
    if (request.method === "POST") {
      try {
        const { to, title, body, url: launchUrl } = await request.json();
        const targets = (Array.isArray(to) ? to : [to])
          .map((x) => String(x || "").trim().replace(/^@+/, "").toLowerCase())
          .filter(Boolean);
        if (!targets.length || !body) {
          return new Response(JSON.stringify({ error: "Missing 'to' or 'body'" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const osRes = await sendOneSignalPush(env, targets, title || "LinkUp", String(body), launchUrl || APP_URL);
        if (!osRes) {
          return new Response(JSON.stringify({ error: "Missing OneSignal API key" }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const osData = await osRes.text();
        return new Response(osData, {
          status: osRes.status,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
    }

    return new Response("LinkUp Worker OK", { status: 200, headers: corsHeaders });
  }
};
