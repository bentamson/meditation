import { validatePlan } from "./engine.js";

function readU16(view, offset) { return view.getUint16(offset, true); }
function readU32(view, offset) { return view.getUint32(offset, true); }

export function parseStoredZip(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let eocd = -1;
  for (let i = Math.max(0, bytes.length - 65557); i <= bytes.length - 22; i++) {
    if (readU32(view, i) === 0x06054b50) eocd = i;
  }
  if (eocd < 0) throw new Error("ساختار ZIP پیدا نشد");
  const entries = new Map();
  const count = readU16(view, eocd + 10);
  let offset = readU32(view, eocd + 16);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < count; i++) {
    if (readU32(view, offset) !== 0x02014b50) throw new Error("فهرست ZIP خراب است");
    const method = readU16(view, offset + 10);
    const size = readU32(view, offset + 24);
    const nameLength = readU16(view, offset + 28);
    const extraLength = readU16(view, offset + 30);
    const commentLength = readU16(view, offset + 32);
    const localOffset = readU32(view, offset + 42);
    if (method !== 0) throw new Error("این ZIP فشرده است؛ فقط ZIP_STORED پذیرفته می‌شود");
    const name = decoder.decode(bytes.slice(offset + 46, offset + 46 + nameLength));
    if (readU32(view, localOffset) !== 0x04034b50) throw new Error("سرآیند فایل ZIP خراب است");
    const dataStart = localOffset + 30 + readU16(view, localOffset + 26) + readU16(view, localOffset + 28);
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) throw new Error("اندازه‌ی فایل در ZIP نامعتبر است");
    entries.set(name, new Blob([bytes.slice(dataStart, dataEnd)]));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

export async function inspectPack(file, progress = () => {}) {
  const entries = parseStoredZip(await file.arrayBuffer());
  const manifestBlob = entries.get("manifest.json");
  const planBlob = entries.get("plan.json");
  if (!manifestBlob || !planBlob) throw new Error("manifest.json یا plan.json در پک نیست");
  const manifest = JSON.parse(await manifestBlob.text());
  const plan = JSON.parse(await planBlob.text());
  if (!Array.isArray(manifest.files)) throw new Error("فهرست فایل‌های پک معتبر نیست");
  if (!manifest.files.some(item => item.name === "end-bell.mp3") || !entries.has("end-bell.mp3"))
    throw new Error("زنگ پایان در پک نیست؛ نسخه‌ی ۱٫۱ یا جدیدتر را وارد کن.");
  const packedNames = new Set(entries.keys());
  const missing = [];
  for (const step of plan.steps || []) for (const event of step.events || [])
    if (event.type === "audio" && !packedNames.has("audio/" + event.file)) missing.push(event.file);
  if (!packedNames.has(manifest.bg)) missing.push(manifest.bg);
  if (missing.length) throw new Error("فایل‌های گمشده: " + missing.join("، "));
  const errors = validatePlan(plan, new Set((plan.steps || []).flatMap(s => s.events.filter(e => e.type === "audio").map(e => e.file))));
  if (errors.length) throw new Error(errors.join("؛ "));
  const stored = new Map();
  let done = 0;
  for (const item of manifest.files) {
    const blob = entries.get(item.name);
    if (!blob) throw new Error("فایل در manifest نیست: " + item.name);
    if (blob.size !== item.size) throw new Error("اندازه‌ی فایل نادرست است: " + item.name);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
    const hash = [...digest].map(x => x.toString(16).padStart(2, "0")).join("");
    if (hash !== item.sha256) throw new Error("بررسی SHA-256 ناموفق بود: " + item.name);
    stored.set(item.name, blob);
    progress(++done, manifest.files.length);
  }
  stored.set("manifest.json", manifestBlob);
  stored.set("plan.json", planBlob);
  return { plan, manifest, entries: stored };
}
