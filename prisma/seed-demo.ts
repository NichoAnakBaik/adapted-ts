/**
 * Seed data DEMO AdaptEd (terpisah dari data asli).
 *
 * Jalankan dari folder project:
 *   npx tsx prisma/seed-demo.ts
 *
 * Yang dibuat (semua bisa dihapus & dibuat ulang dengan menjalankan script ini lagi):
 * - Akun demo (username diawali "demo_"): admin, pengajar, 1 siswa utama + 6 siswa pembanding
 * - Kelas "[DEMO] Bahasa Korea Level 1" + enrollment APPROVED
 * - 2 kuis riwayat (sudah dikerjakan) + 2 kuis baru (untuk dicoba live) + 1 ujian akhir
 *   mencakup Reading, Writing, Listening (audio Korea via Gemini TTS) dan Speaking
 * - Riwayat nilai & feedback AI -> dashboard mastery 4 skill, rekomendasi AI,
 *   analitik siswa, dan K-Means pengajar langsung terisi
 * - Absensi (4 sesi lalu + 1 sesi hari ini), forum kelas, notifikasi, sertifikat contoh
 *
 * Env yang dipakai (dibaca dari .env / .env.local):
 *   DATABASE_URL (wajib), GEMINI_API_KEY (untuk audio listening),
 *   NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY / NEXT_PUBLIC_SUPABASE_ANON_KEY (upload audio & sertifikat)
 *   Opsional: DEMO_PASSWORD, DEMO_TEACHER_PASSWORD, DEMO_ADMIN_PASSWORD, GEMINI_TTS_MODEL
 */
import { PrismaClient, QuestionType, AttendanceStatus } from "@prisma/client";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import fs from "fs";
import path from "path";

// ---------- env ----------
for (const file of [".env.local", ".env"]) {
  const p = path.join(process.cwd(), file);
  if (!fs.existsSync(p)) continue;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}

const prisma = new PrismaClient();

const DEMO_PREFIX = "demo_";
const DEMO_CLASS_PREFIX = "[DEMO]";
const STUDENT_PASSWORD = process.env.DEMO_PASSWORD || "belajar123";
const TEACHER_PASSWORD = process.env.DEMO_TEACHER_PASSWORD || "ajar2026";
const ADMIN_PASSWORD = process.env.DEMO_ADMIN_PASSWORD || crypto.randomBytes(9).toString("base64url");

// ---------- helpers ----------
let seed = 20261218;
function rand() {
  // mulberry32: angka acak yang sama setiap kali dijalankan
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));

/** Tanggal n hari lalu pada jam WIB tertentu. */
function daysAgo(n: number, hourWIB = 19, minute = 0): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(hourWIB - 7, minute, 0, 0);
  return d;
}

function pcmToWav(pcm: Buffer, sampleRate = 24000): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Audio bahasa Korea dari Gemini TTS (pakai GEMINI_API_KEY milik project). */
async function koreanTTS(text: string): Promise<Buffer | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  const models = [process.env.GEMINI_TTS_MODEL, "gemini-2.5-flash-preview-tts", "gemini-3.1-flash-tts-preview"].filter(Boolean) as string[];
  for (const model of models) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{ parts: [{ text }] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
            },
          }),
        });
        if (res.status === 429) { await sleep(20000); continue; }
        if (!res.ok) break; // coba model berikutnya
        const data: any = await res.json();
        const part = data?.candidates?.[0]?.content?.parts?.find((p: any) => p.inlineData?.data);
        if (!part) break;
        const rate = Number(String(part.inlineData.mimeType || "").match(/rate=(\d+)/)?.[1] || 24000);
        return pcmToWav(Buffer.from(part.inlineData.data, "base64"), rate);
      } catch {
        await sleep(3000);
      }
    }
  }
  return null;
}

let supabaseWarned = false;
/** Upload ke bucket Supabase "uploads" (sama seperti aplikasi). Fallback: public/uploads/demo (hanya jalan di lokal). */
async function uploadFile(buf: Buffer, name: string, contentType: string): Promise<string> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const bucketPath = `demo/${name}`;
  if (url && key) {
    // Langsung ke REST API Storage (tanpa supabase-js, supaya jalan di Node 18/20/22)
    const base = url.replace(/\/+$/, "");
    try {
      const res = await fetch(`${base}/storage/v1/object/uploads/${bucketPath}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": contentType, "x-upsert": "true" },
        body: new Uint8Array(buf),
      });
      if (res.ok) return `${base}/storage/v1/object/public/uploads/${bucketPath}`;
      if (!supabaseWarned) console.warn(`  ! Upload Supabase gagal (${res.status}):`, (await res.text()).slice(0, 200));
    } catch (e: any) {
      if (!supabaseWarned) console.warn("  ! Upload Supabase gagal:", e?.message || e);
    }
  } else if (!supabaseWarned) {
    console.warn("  ! Env Supabase tidak ditemukan.");
  }
  if (!supabaseWarned) {
    console.warn("    File disimpan di public/uploads/demo (hanya terbaca saat dijalankan di lokal, tidak di Vercel).");
    supabaseWarned = true;
  }
  const dir = path.join(process.cwd(), "public", "uploads", "demo");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), buf);
  return `/uploads/demo/${name}`;
}

// ---------- konten soal ----------
type Q = {
  type: QuestionType;
  format: "MULTIPLE_CHOICE" | "ESSAY";
  text: string;
  key: string;
  options?: [string, string, string, string];
  audioText?: string; // teks Korea untuk audio listening
  difficulty?: number;
};

const QUIZ_HANGUL: Q[] = [
  { type: "READING", format: "MULTIPLE_CHOICE", text: "Apa arti dari '감사합니다'?", key: "A", options: ["Terima kasih", "Selamat pagi", "Maaf", "Sampai jumpa"] },
  { type: "READING", format: "MULTIPLE_CHOICE", text: "Huruf Hangul 'ㅂ' dibaca seperti…", key: "B", options: ["g / k", "b / p", "m", "s"] },
  { type: "LISTENING", format: "MULTIPLE_CHOICE", text: "Dengarkan audio. Siapa nama orang yang memperkenalkan diri?", key: "B", options: ["Jisoo", "Minsu", "Hana", "Taeyang"], audioText: "안녕하세요. 저는 민수예요. 만나서 반갑습니다." },
  { type: "WRITING", format: "ESSAY", text: "Tulis kalimat perkenalan 'Nama saya Andi' dalam bahasa Korea (Hangul).", key: "저는 안디입니다. / 제 이름은 안디예요.", difficulty: 2 },
  { type: "SPEAKING", format: "ESSAY", text: "Ucapkan dengan jelas: 안녕하세요, 만나서 반갑습니다.", key: "안녕하세요, 만나서 반갑습니다.", difficulty: 2 },
];

const QUIZ_KELUARGA: Q[] = [
  { type: "READING", format: "MULTIPLE_CHOICE", text: "Apa arti dari '어머니'?", key: "C", options: ["Ayah", "Kakak", "Ibu", "Adik"] },
  { type: "LISTENING", format: "MULTIPLE_CHOICE", text: "Dengarkan audio. Berapa jumlah anggota keluarganya?", key: "D", options: ["2 orang", "3 orang", "5 orang", "4 orang"], audioText: "우리 가족은 네 명이에요. 아버지, 어머니, 언니 그리고 저예요." },
  { type: "WRITING", format: "ESSAY", text: "Tulis dalam bahasa Korea: 'Ini ayah saya.'", key: "이분은 제 아버지예요.", difficulty: 2 },
  { type: "READING", format: "ESSAY", text: "Baca teks berikut lalu jawab dalam bahasa Indonesia: '제 동생은 학생이에요. 동생은 열다섯 살이에요.' Berapa umur adiknya?", key: "Adiknya berumur 15 tahun dan seorang pelajar.", difficulty: 2 },
  { type: "SPEAKING", format: "ESSAY", text: "Ucapkan: 우리 가족을 소개할게요.", key: "우리 가족을 소개할게요.", difficulty: 2 },
];

const QUIZ_BELANJA: Q[] = [
  { type: "READING", format: "MULTIPLE_CHOICE", text: "'오천 원' artinya…", key: "B", options: ["500 won", "5.000 won", "50.000 won", "5 won"] },
  { type: "LISTENING", format: "MULTIPLE_CHOICE", text: "Dengarkan audio. Berapa harga apel tersebut?", key: "B", options: ["2.000 won", "3.000 won", "4.000 won", "30.000 won"], audioText: "이 사과는 삼천 원이에요." },
  { type: "READING", format: "ESSAY", text: "Baca teks berikut lalu jawab dalam bahasa Indonesia: '저는 시장에 갔어요. 사과 두 개와 우유 한 개를 샀어요.' Apa saja yang dibeli?", key: "Dua buah apel dan satu susu.", difficulty: 2 },
  { type: "WRITING", format: "ESSAY", text: "Terjemahkan ke bahasa Korea: 'Ini berapa harganya?'", key: "이거 얼마예요?", difficulty: 2 },
  { type: "SPEAKING", format: "ESSAY", text: "Ucapkan dengan jelas: 이거 얼마예요?", key: "이거 얼마예요?" },
];

const QUIZ_HARIAN: Q[] = [
  { type: "READING", format: "MULTIPLE_CHOICE", text: "Apa arti dari '학교에 가요'?", key: "A", options: ["Saya pergi ke sekolah", "Saya makan di sekolah", "Saya pulang ke rumah", "Saya belajar di rumah"] },
  { type: "LISTENING", format: "MULTIPLE_CHOICE", text: "Dengarkan audio. Jam berapa dia bangun setiap pagi?", key: "B", options: ["Jam 6", "Jam 7", "Jam 8", "Jam 9"], audioText: "저는 매일 아침 일곱 시에 일어나요." },
  { type: "WRITING", format: "ESSAY", text: "Tulis 2 kalimat tentang kegiatanmu hari ini dalam bahasa Korea.", key: "Contoh: 저는 오늘 학교에 가요. 그리고 친구를 만나요.", difficulty: 3 },
  { type: "SPEAKING", format: "ESSAY", text: "Ucapkan dengan jelas: 저는 한국어를 공부해요.", key: "저는 한국어를 공부해요.", difficulty: 2 },
];

const FINAL_EXAM: Q[] = [
  { type: "READING", format: "MULTIPLE_CHOICE", text: "Pilih arti yang tepat untuk '죄송합니다'.", key: "C", options: ["Selamat datang", "Terima kasih", "Mohon maaf", "Selamat tinggal"] },
  { type: "LISTENING", format: "MULTIPLE_CHOICE", text: "Dengarkan audio. Apa maksud kalimat tersebut?", key: "A", options: ["Sampai jumpa minggu depan", "Selamat ulang tahun", "Ayo makan bersama", "Saya sedang sibuk"], audioText: "다음 주에 만나요." },
  { type: "WRITING", format: "ESSAY", text: "Tulis perkenalan singkat (nama, asal, dan hobi) dalam bahasa Korea, minimal 2 kalimat.", key: "Contoh: 안녕하세요. 저는 안디예요. 인도네시아 사람이에요. 제 취미는 음악 듣기예요.", difficulty: 3 },
  { type: "SPEAKING", format: "ESSAY", text: "Ucapkan dengan jelas: 저는 인도네시아 사람이에요.", key: "저는 인도네시아 사람이에요.", difficulty: 2 },
];

// Kuis singkat per keterampilan untuk pameran (cepat dicoba pengunjung)
const QUICK_READING: Q[] = [
  { type: "READING", format: "MULTIPLE_CHOICE", text: "Apa arti dari '사랑해요'?", key: "A", options: ["Aku sayang kamu", "Aku lapar", "Ayo pergi", "Terima kasih"] },
  { type: "READING", format: "MULTIPLE_CHOICE", text: "Makanan '김치' dibaca…", key: "A", options: ["kimchi", "gimbap", "bibimbap", "tteokbokki"] },
];
const QUICK_LISTENING: Q[] = [
  { type: "LISTENING", format: "MULTIPLE_CHOICE", text: "Dengarkan audio. Apa yang dipesan?", key: "B", options: ["Teh", "Satu gelas kopi", "Dua roti", "Air putih"], audioText: "커피 한 잔 주세요." },
  { type: "LISTENING", format: "MULTIPLE_CHOICE", text: "Dengarkan audio. Jam berapa sekarang?", key: "C", options: ["Jam 1", "Jam 2", "Jam 3", "Jam 4"], audioText: "지금 몇 시예요? 세 시예요." },
];
const QUICK_WRITING: Q[] = [
  { type: "WRITING", format: "ESSAY", text: "Tulis 'Terima kasih' dalam Hangul.", key: "감사합니다 / 고맙습니다 / 감사해요 / 고마워요" },
  { type: "WRITING", format: "ESSAY", text: "Tulis dalam bahasa Korea: 'Saya suka K-pop.'", key: "저는 케이팝을 좋아해요.", difficulty: 2 },
];
const QUICK_SPEAKING: Q[] = [
  { type: "SPEAKING", format: "ESSAY", text: "Tekan rekam, lalu ucapkan: 안녕하세요! 만나서 반갑습니다.", key: "안녕하세요! 만나서 반갑습니다." },
];

// Akun pengunjung pameran: masih kosong, dashboard terisi setelah mencoba kuis
const GUEST_COUNT = 5;

// ---------- siswa demo ----------
type Student = { username: string; name: string; level: number; speakingGap: number; diligence: number };
const STUDENTS: Student[] = [
  { username: "demo_siswa", name: "Siswa Demo", level: 76, speakingGap: 28, diligence: 0.85 },
  { username: "demo_ana", name: "Ana Pratiwi", level: 94, speakingGap: 4, diligence: 1 },
  { username: "demo_budi", name: "Budi Santoso", level: 88, speakingGap: 8, diligence: 0.9 },
  { username: "demo_citra", name: "Citra Lestari", level: 74, speakingGap: 12, diligence: 0.8 },
  { username: "demo_dimas", name: "Dimas Saputro", level: 66, speakingGap: 14, diligence: 0.7 },
  { username: "demo_eka", name: "Eka Wulandari", level: 46, speakingGap: 15, diligence: 0.55 },
  { username: "demo_fajar", name: "Fajar Nugroho", level: 38, speakingGap: 18, diligence: 0.4 },
];

function feedbackFor(q: Q, score: number, correct?: boolean): string {
  if (q.format === "MULTIPLE_CHOICE") {
    return correct
      ? `✅ Jawaban kamu tepat! ${q.type === "LISTENING" ? "Kamu berhasil menangkap informasi penting dari audio." : "Pemahaman kosakatamu sudah bagus."} Pertahankan ya!`
      : `❌ Belum tepat. Jawaban yang benar adalah ${q.key}. ${q.type === "LISTENING" ? "Coba dengarkan lagi bagian angka/nama dengan pelan, lalu ulangi kalimatnya." : "Coba ulang kosakata ini dengan flashcard 5 menit setiap hari."}`;
  }
  if (q.type === "SPEAKING") {
    if (score >= 8) return "🎤 Pelafalan sudah jelas dan intonasi natural. Mantap!";
    if (score >= 5) return "🎤 Sebagian besar kata sudah benar, tapi beberapa suku kata masih kurang jelas (perhatikan bunyi 'ㅂ' dan akhiran '-니다'). Coba latihan shadowing pelan-pelan.";
    return "🎤 Pelafalan masih banyak yang belum tertangkap AI. Dengarkan contoh pengucapan, lalu ucapkan per kata sebelum satu kalimat penuh.";
  }
  if (score >= 8) return "✍️ Kalimatmu sudah benar secara tata bahasa dan pilihan kata. Kerja bagus!";
  if (score >= 5) return `✍️ Maksudnya sudah tersampaikan, tapi ada partikel/akhiran yang kurang tepat. Contoh jawaban: ${q.key}`;
  return `✍️ Jawaban belum sesuai. Pelajari lagi pola kalimatnya. Contoh jawaban: ${q.key}`;
}

function answerFor(q: Q, score: number, correct?: boolean): { answer: string; transcript: string | null } {
  if (q.format === "MULTIPLE_CHOICE") {
    const wrong = ["A", "B", "C", "D"].filter((x) => x !== q.key);
    return { answer: correct ? q.key : wrong[Math.floor(rand() * wrong.length)], transcript: null };
  }
  const ideal = q.key.replace(/^Contoh:\s*/, "").split(" / ")[0];
  if (q.type === "SPEAKING") {
    const t = score >= 8 ? ideal : score >= 5 ? ideal.slice(0, Math.ceil(ideal.length * 0.65)) + "…" : ideal.slice(0, 4) + "…";
    return { answer: "", transcript: t };
  }
  return { answer: score >= 8 ? ideal : score >= 5 ? ideal.replace(/[은는이가]\s/, " ") : "잘 모르겠어요", transcript: null };
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL tidak ditemukan. Jalankan script dari folder project yang berisi file .env");
  console.log("🌱 Membuat data demo AdaptEd…\n");

  // 1. Bersihkan data demo lama (hanya yang berawalan demo_ / [DEMO])
  const oldClasses = await prisma.class.deleteMany({ where: { name: { startsWith: DEMO_CLASS_PREFIX } } });
  const oldUsers = await prisma.user.deleteMany({ where: { username: { startsWith: DEMO_PREFIX } } });
  if (oldClasses.count || oldUsers.count) console.log(`🧹 Data demo lama dihapus: ${oldUsers.count} user, ${oldClasses.count} kelas`);

  // 2. Akun
  const [studentHash, teacherHash, adminHash] = await Promise.all([
    bcrypt.hash(STUDENT_PASSWORD, 10), bcrypt.hash(TEACHER_PASSWORD, 10), bcrypt.hash(ADMIN_PASSWORD, 10),
  ]);
  await prisma.user.create({ data: { username: "demo_admin", nama_lengkap: "Admin Demo", password: adminHash, role: "ADMIN" } });
  const teacher = await prisma.user.create({ data: { username: "demo_pengajar", nama_lengkap: "Pengajar Demo", password: teacherHash, role: "PENGAJAR" } });
  const students: Record<string, { id: string } & Student> = {};
  for (const s of STUDENTS) {
    const u = await prisma.user.create({
      data: { username: s.username, nama_lengkap: s.name, password: studentHash, role: "SISWA", created_at: daysAgo(30) },
    });
    students[s.username] = { ...s, id: u.id };
  }
  const guests: { id: string }[] = [];
  for (let i = 1; i <= GUEST_COUNT; i++) {
    guests.push(await prisma.user.create({
      data: { username: `demo_tamu${i}`, nama_lengkap: `Tamu Pameran ${i}`, password: studentHash, role: "SISWA" },
    }));
  }
  console.log(`👤 ${STUDENTS.length + GUEST_COUNT + 2} akun demo dibuat`);

  // 3. Kelas + enrollment
  const kelas = await prisma.class.create({
    data: {
      name: `${DEMO_CLASS_PREFIX} Bahasa Korea Level 1`,
      type: "ONLINE",
      level: 1,
      schedule: "Sabtu, 10.00–12.00 WIB",
      teacher_id: teacher.id,
      created_at: daysAgo(30),
    },
  });
  for (const s of Object.values(students)) {
    await prisma.enrollment.create({ data: { student_id: s.id, class_id: kelas.id, status: "APPROVED", created_at: daysAgo(28) } });
    await prisma.learningProgress.create({
      data: { student_id: s.id, class_id: kelas.id, is_completed: s.level >= 90, last_accessed: daysAgo(1) },
    });
  }
  for (const g of guests) {
    await prisma.enrollment.create({ data: { student_id: g.id, class_id: kelas.id, status: "APPROVED" } });
    await prisma.learningProgress.create({ data: { student_id: g.id, class_id: kelas.id } });
  }
  console.log(`🏫 Kelas "${kelas.name}" dibuat`);

  // 4. Audio listening (Gemini TTS -> Supabase)
  const allQuizzes = [QUIZ_HANGUL, QUIZ_KELUARGA, QUIZ_BELANJA, QUIZ_HARIAN, FINAL_EXAM, QUICK_READING, QUICK_LISTENING, QUICK_WRITING, QUICK_SPEAKING];
  const audioUrls = new Map<string, string>();
  const listening = allQuizzes.flat().filter((q) => q.audioText);
  console.log(`🔊 Membuat ${listening.length} audio listening bahasa Korea…`);
  for (const q of listening) {
    const wav = await koreanTTS(q.audioText!);
    if (!wav) {
      console.warn(`  ! Gagal membuat audio untuk "${q.audioText}". Tambahkan audio manual lewat menu pengajar.`);
      continue;
    }
    const name = `listening-${crypto.createHash("md5").update(q.audioText!).digest("hex").slice(0, 10)}.wav`;
    audioUrls.set(q.audioText!, await uploadFile(wav, name, "audio/wav"));
    await sleep(1500);
  }

  // 5. Kuis & ujian
  async function createExam(title: string, description: string, qs: Q[], opts: { final?: boolean; createdDaysAgo: number; timeLimit?: number; createdAt?: Date }) {
    const created = opts.createdAt ?? daysAgo(opts.createdDaysAgo, 9);
    const exam = await prisma.exam.create({
      data: {
        class_id: kelas.id, title, description, time_limit: opts.timeLimit ?? 15,
        is_published: true, is_final: !!opts.final, created_at: created,
      },
    });
    const questions = [];
    for (let i = 0; i < qs.length; i++) {
      const q = qs[i];
      questions.push(await prisma.question.create({
        data: {
          exam_id: exam.id, type: q.type, format: q.format, question_text: q.text, answer_key: q.key,
          option_a: q.options?.[0], option_b: q.options?.[1], option_c: q.options?.[2], option_d: q.options?.[3],
          audio_reference: q.audioText ? audioUrls.get(q.audioText) ?? null : null,
          difficulty: q.difficulty ?? 1,
          created_at: new Date(created.getTime() + i * 1000), // urutan soal tetap
        },
      }));
    }
    return { exam, questions };
  }

  const kuisHangul = await createExam("Kuis 1: Hangul & Sapaan (인사)", "Mengenal huruf Hangul dan salam dasar.", QUIZ_HANGUL, { createdDaysAgo: 21 });
  const kuisKeluarga = await createExam("Kuis 2: Keluarga (가족)", "Kosakata anggota keluarga dan perkenalan keluarga.", QUIZ_KELUARGA, { createdDaysAgo: 12 });
  await createExam("Kuis 3: Angka & Belanja (숫자와 쇼핑)", "Angka Sino-Korea, harga, dan percakapan di toko.", QUIZ_BELANJA, { createdDaysAgo: 3 });
  await createExam("Kuis 4: Kegiatan Sehari-hari (일상생활)", "Menceritakan rutinitas harian dalam bahasa Korea.", QUIZ_HARIAN, { createdDaysAgo: 1 });
  const ujian = await createExam("Ujian Akhir Level 1", "Ujian kenaikan level. Lulus = sertifikat Level 1.", FINAL_EXAM, { final: true, createdDaysAgo: 0, timeLimit: 20 });
  await prisma.examAssignment.create({ data: { exam_id: ujian.exam.id, student_id: students["demo_siswa"].id, assigned_by: teacher.id } });
  // Kuis "Coba Cepat" dibuat paling baru supaya tampil paling atas di daftar kuis
  const quick: [string, string, Q[]][] = [
    ["Coba Cepat: Reading (읽기)", "2 soal • tebak arti kata Korea.", QUICK_READING],
    ["Coba Cepat: Listening (듣기)", "2 soal • dengarkan audio bahasa Korea.", QUICK_LISTENING],
    ["Coba Cepat: Writing (쓰기)", "2 soal • tulis dalam Hangul, AI mengoreksi.", QUICK_WRITING],
    ["Coba Cepat: Speaking (말하기)", "1 soal • rekam suaramu, AI menilai pelafalan.", QUICK_SPEAKING],
  ];
  const now = Date.now();
  for (let i = 0; i < quick.length; i++) {
    const [title, desc, qs] = quick[i];
    await createExam(title, desc, qs, { createdDaysAgo: 0, timeLimit: 5, createdAt: new Date(now - i * 60000) });
  }
  console.log("📝 4 kuis + 1 ujian akhir + 4 kuis Coba Cepat (per skill) dibuat");

  // 6. Riwayat pengerjaan (untuk dashboard, analitik & K-Means)
  const history: { exam: typeof kuisHangul; qs: Q[]; daysAgo: number; boost: number }[] = [
    { exam: kuisHangul, qs: QUIZ_HANGUL, daysAgo: 18, boost: -6 },
    { exam: kuisKeluarga, qs: QUIZ_KELUARGA, daysAgo: 9, boost: 0 },
  ];
  let attemptCount = 0;
  for (const s of Object.values(students)) {
    const runs = [...history];
    if (s.username === "demo_siswa") runs.push({ exam: kuisHangul, qs: QUIZ_HANGUL, daysAgo: 5, boost: 6 }); // mengulang & naik
    for (const run of runs) {
      const end = daysAgo(run.daysAgo, 19 + Math.floor(rand() * 3), Math.floor(rand() * 60));
      const qaData = run.exam.questions.map((question, i) => {
        const q = run.qs[i];
        const target = clamp(s.level + run.boost - (q.type === "SPEAKING" ? s.speakingGap : 0) + (rand() - 0.5) * 8, 0, 100);
        let score: number;
        let correct: boolean | undefined;
        // pilihan ganda: makin tinggi level makin sering benar, dengan sedikit variasi per soal
        if (q.format === "MULTIPLE_CHOICE") { correct = target + (rand() - 0.5) * 60 >= 60; score = correct ? 10 : 0; }
        else score = Math.round(clamp(target / 10 + (rand() - 0.5), 0, 10));
        const { answer, transcript } = answerFor(q, score, correct);
        return {
          question_id: question.id, student_answer: answer, transcript,
          time_spent_seconds: 30 + Math.floor(rand() * 90), score, ai_feedback: feedbackFor(q, score, correct),
          created_at: end,
        };
      });
      const total = Math.round((qaData.reduce((a, b) => a + b.score, 0) / (qaData.length * 10)) * 100);
      const duration = qaData.reduce((a, b) => a + b.time_spent_seconds, 0);
      await prisma.examAttempt.create({
        data: {
          exam_id: run.exam.exam.id, student_id: s.id, total_score: total,
          start_time: new Date(end.getTime() - duration * 1000), end_time: end, created_at: end,
          question_attempts: { create: qaData },
        },
      });
      await prisma.studentActivityLog.create({
        data: {
          student_id: s.id, action_type: "QUIZ_ATTEMPT", duration, created_at: end,
          metadata: JSON.stringify({ examId: run.exam.exam.id, examTitle: run.exam.exam.title, classId: kelas.id, className: kelas.name, score: total }),
        },
      });
      attemptCount++;
    }
    // aktivitas belajar (akses modul & login), kebanyakan malam hari
    const sessions = Math.round(4 + s.diligence * 8);
    for (let i = 0; i < sessions; i++) {
      const when = daysAgo(1 + Math.floor(rand() * 25), rand() < 0.7 ? 19 + Math.floor(rand() * 3) : 9 + Math.floor(rand() * 6), Math.floor(rand() * 60));
      await prisma.studentActivityLog.create({ data: { student_id: s.id, action_type: "LOGIN", duration: 0, created_at: when } });
      await prisma.studentActivityLog.create({
        data: { student_id: s.id, action_type: "MODULE_ACCESS", duration: 600 + Math.floor(rand() * 1500), created_at: new Date(when.getTime() + 60000), metadata: JSON.stringify({ classId: kelas.id, className: kelas.name }) },
      });
    }
  }
  console.log(`📊 ${attemptCount} riwayat pengerjaan kuis dibuat`);

  // 7. Absensi: 4 sesi lalu + 1 sesi hari ini (untuk demo absen langsung)
  const sessionTitles = ["Pertemuan 1: Hangul Dasar", "Pertemuan 2: Sapaan & Perkenalan", "Pertemuan 3: Keluarga", "Pertemuan 4: Angka"];
  const sessionDays = [24, 17, 10, 3];
  for (let i = 0; i < sessionTitles.length; i++) {
    const date = daysAgo(sessionDays[i], 10);
    const sess = await prisma.attendanceSession.create({ data: { class_id: kelas.id, title: sessionTitles[i], description: "Kelas online via Zoom", date } });
    for (const s of Object.values(students)) {
      const r = rand();
      const status: AttendanceStatus = r < s.diligence ? "PRESENT" : r < s.diligence + 0.08 ? "LATE" : r < s.diligence + 0.15 ? "EXCUSED" : "ABSENT";
      await prisma.attendance.create({
        data: {
          student_id: s.id, session_id: sess.id, status,
          check_in_time: status === "PRESENT" || status === "LATE" ? new Date(date.getTime() + (status === "LATE" ? 20 : 2) * 60000) : null,
          notes: status === "EXCUSED" ? "Izin sakit" : status === "ABSENT" ? null : "Hadir",
        },
      });
    }
  }
  await prisma.attendanceSession.create({ data: { class_id: kelas.id, title: "Pertemuan 5: Belanja & Harga", description: "Sesi hari ini, silakan isi absensi.", date: daysAgo(0, 10) } });
  console.log("🗓️  5 sesi absensi dibuat");

  // 8. Forum kelas
  const forum = await prisma.forum.create({ data: { class_id: kelas.id, title: "Diskusi Kelas Level 1" } });
  const t1 = await prisma.forumMessage.create({ data: { forum_id: forum.id, user_id: teacher.id, message: "안녕하세요 여러분! Selamat datang di kelas Level 1 👋 Jangan lupa kerjakan Kuis 3 sebelum pertemuan berikutnya ya.", created_at: daysAgo(3, 12) } });
  await prisma.forumMessage.create({ data: { forum_id: forum.id, user_id: students["demo_ana"].id, message: "네, 선생님! Kuis 3 sudah saya kerjakan 😊", parent_id: t1.id, created_at: daysAgo(3, 20) } });
  const t2 = await prisma.forumMessage.create({ data: { forum_id: forum.id, user_id: students["demo_siswa"].id, message: "Kak, bedanya 은/는 dan 이/가 apa ya? Saya masih suka ketuker 😅", created_at: daysAgo(2, 19) } });
  await prisma.forumMessage.create({ data: { forum_id: forum.id, user_id: teacher.id, message: "Pertanyaan bagus! 은/는 untuk topik/kontras, 이/가 untuk subjek yang baru disebut atau ditekankan. Contoh: 저는 학생이에요 vs 누가 왔어요? 민수가 왔어요.", parent_id: t2.id, created_at: daysAgo(2, 21) } });

  // 9. Rekomendasi & notifikasi
  const recs: [string, string, string][] = [
    ["demo_siswa", "Fokus latihan Speaking: shadowing 10 menit per hari dengan kalimat perkenalan.", "SPEAKING"],
    ["demo_eka", "Ulangi materi kosakata keluarga dan kerjakan ulang Kuis 2.", "MODULE"],
    ["demo_fajar", "Perlu bimbingan tambahan untuk membaca Hangul dasar sebelum lanjut materi angka.", "READING"],
    ["demo_ana", "Siap ke materi lanjutan: coba latihan percakapan belanja tanpa teks bantuan.", "ADVANCED"],
  ];
  for (const [u, text, type] of recs) {
    await prisma.recommendationHistory.create({ data: { student_id: students[u].id, recommendation_text: text, recommendation_type: type, created_at: daysAgo(2) } });
  }
  await prisma.notification.create({ data: { user_id: students["demo_siswa"].id, title: "Kuis baru tersedia", message: "Kuis 4: Kegiatan Sehari-hari sudah bisa dikerjakan.", link: "/siswa/kuis", created_at: daysAgo(1, 9) } });
  await prisma.notification.create({ data: { user_id: students["demo_siswa"].id, title: "Ujian Akhir Level 1", message: "Kamu sudah bisa mengikuti Ujian Akhir Level 1. Semangat! 화이팅!", link: "/siswa/ujian" } });

  // 10. Sertifikat contoh (APPROVED, bisa diunduh)
  const certPath = path.join(process.cwd(), "prisma", "demo-assets", "sertifikat-demo.png");
  if (fs.existsSync(certPath)) {
    const certUrl = await uploadFile(fs.readFileSync(certPath), "sertifikat-demo.png", "image/png");
    await prisma.certificate.create({
      data: { student_id: students["demo_siswa"].id, class_id: kelas.id, status: "APPROVED", file_url: certUrl, available_at: daysAgo(1, 9) },
    });
    console.log("🏅 Sertifikat contoh dibuat");
  }

  console.log("\n✅ Data demo siap!\n");
  console.log("  Role      Username        Password");
  console.log(`  Siswa     demo_siswa      ${STUDENT_PASSWORD}   (akun utama untuk demo)`);
  console.log(`  Pengajar  demo_pengajar   ${TEACHER_PASSWORD}`);
  console.log(`  Admin     demo_admin      ${ADMIN_PASSWORD}   (simpan, jangan dibagikan ke pengunjung)`);
  console.log(`  Pengunjung demo_tamu1 … demo_tamu${GUEST_COUNT}  ${STUDENT_PASSWORD}   (akun kosong, untuk dicoba pengunjung)`);
  console.log(`  Siswa lain (demo_ana, demo_budi, demo_citra, demo_dimas, demo_eka, demo_fajar) pakai password ${STUDENT_PASSWORD}`);
  if (audioUrls.size < listening.length) console.log(`\n⚠️  ${listening.length - audioUrls.size} audio listening gagal dibuat. Cek GEMINI_API_KEY lalu jalankan ulang script ini.`);
}

main()
  .catch((e) => {
    console.error("❌ Gagal membuat data demo:", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
