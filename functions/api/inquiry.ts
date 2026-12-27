interface Env {
  WEBHOOK_URL?: string;
  WEBHOOK_SECRET?: string;
  ALLOWED_ORIGINS?: string;
  PHOTOS_BUCKET?: R2Bucket;
}

const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ALLOWED_MUNICIPALITIES = new Set([
  "古河市",
  "筑西市",
  "常総市",
  "坂東市",
  "下妻市",
  "結城市",
  "桜川市",
  "八千代町",
  "境町",
  "五霞町",
  "その他（茨城県西部周辺）",
]);
const ALLOWED_SCHEDULES = new Set(["weekend", "night", "urgent", "budgeting"]);
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 3;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function jsonError(message: string, status: number): Response {
  return Response.json({ ok: false, error: message }, { status });
}

async function signHmacSha256(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isOriginAllowed(request: Request, env: Env): boolean {
  if (!env.ALLOWED_ORIGINS) return true;
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  const allowed = env.ALLOWED_ORIGINS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!isOriginAllowed(request, env)) {
    return jsonError("不正な送信元です。", 403);
  }

  const webhookUrl = (env.WEBHOOK_URL || "").trim();
  const webhookSecret = (env.WEBHOOK_SECRET || "").trim();
  if (!webhookUrl || !webhookSecret) {
    return jsonError("現在、受付連携の初期設定中です。時間をおいて再度お試しください。", 503);
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return jsonError("送信形式が正しくありません。", 400);
  }

  if (String(formData.get("website") || "").trim() !== "") {
    return Response.json({ ok: true, inquiry_id: "accepted" });
  }

  const municipality = String(formData.get("municipality") || "").trim();
  const schedule = String(formData.get("schedule") || "").trim();
  const companyName = String(formData.get("company_name") || "").trim();
  const email = String(formData.get("email") || "").trim();
  const notes = String(formData.get("notes") || "").trim();
  const agreePrivacy = formData.get("agree_privacy") === "yes";
  const agreeSharing = formData.get("agree_sharing") === "yes";
  const consentVersion = String(formData.get("consent_version") || "2026-v1").trim();

  if (!agreePrivacy || !agreeSharing) {
    return jsonError("プライバシーポリシーおよび協力業者への情報共有への同意が必要です。", 400);
  }

  if (!ALLOWED_MUNICIPALITIES.has(municipality) || !ALLOWED_SCHEDULES.has(schedule)) {
    return jsonError("選択項目の値が不正です。", 400);
  }

  if (
    !companyName ||
    companyName.length > 120 ||
    !email ||
    email.length > 160 ||
    !EMAIL_REGEX.test(email) ||
    notes.length > 2000
  ) {
    return jsonError("入力内容または文字数上限を確認してください。", 400);
  }

  let symptoms: string[] = [];
  try {
    const parsed = JSON.parse(String(formData.get("symptoms_json") || "[]"));
    if (Array.isArray(parsed)) {
      symptoms = parsed.map((v) => String(v).trim()).filter(Boolean).slice(0, 6);
    }
  } catch {
    symptoms = [];
  }
  if (symptoms.length === 0) {
    return jsonError("主な症状を1つ以上選択してください。", 400);
  }

  const rawFiles = formData
    .getAll("photos")
    .filter((v): v is File => v instanceof File && v.size > 0);

  if (rawFiles.length > MAX_FILES) {
    return jsonError("写真は最大3枚までです。", 400);
  }

  const inquiryId = `inq_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const receivedAt = new Date().toISOString();
  const uploadedPhotos: Array<{ key: string; type: string; size: number }> = [];

  for (const [idx, file] of rawFiles.entries()) {
    if (!ALLOWED_TYPES.has(file.type) || file.size > MAX_FILE_BYTES) {
      return jsonError("写真形式（JPG/PNG/WebP）またはサイズ（5MB以下）を確認してください。", 400);
    }
    const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
    const key = `inquiries/${inquiryId}/${idx + 1}.${ext}`;

    if (env.PHOTOS_BUCKET) {
      try {
        await env.PHOTOS_BUCKET.put(key, await file.arrayBuffer(), {
          httpMetadata: { contentType: file.type },
          customMetadata: {
            inquiryId,
            municipality,
            retentionPolicy: "review-and-purge",
          },
        });
      } catch {
        return jsonError("写真の保存処理に失敗しました。時間をおいて再度お試しください。", 502);
      }
    }
    uploadedPhotos.push({ key, type: file.type, size: file.size });
  }

  const payload = {
    inquiry_id: inquiryId,
    received_at: receivedAt,
    area_group: "ibaraki-west",
    approval_required: true,
    mask_before_partner_share: true,
    consent: {
      privacy: agreePrivacy,
      partner_sharing: agreeSharing,
      version: consentVersion,
    },
    municipality,
    symptoms,
    schedule,
    company_name: companyName,
    email,
    notes,
    photos: uploadedPhotos,
  };

  const rawBody = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = await signHmacSha256(webhookSecret, `${timestamp}.${rawBody}`);

  try {
    const webhookRes = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Inquiry-Timestamp": timestamp,
        "X-Inquiry-Signature": `sha256=${signature}`,
      },
      body: rawBody,
    });

    if (!webhookRes.ok) {
      return jsonError("受付処理の連携に失敗しました。時間をおいて再度お試しください。", 502);
    }
  } catch {
    return jsonError("受付処理の連携に失敗しました。時間をおいて再度お試しください。", 502);
  }

  return Response.json({ ok: true, inquiry_id: inquiryId });
};
