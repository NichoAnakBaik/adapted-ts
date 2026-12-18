import stringSimilarity from "string-similarity";

/**
 * Mode "Demo Cepat": pengunjung bisa mencoba AdaptEd tanpa login.
 * Setiap klik tombol demo membuat akun tamu sementara berawalan DEMO_GUEST_PREFIX.
 * Untuk akun tamu, penilaian dibuat ringan supaya cepat & hemat kuota AI:
 * - Pilihan ganda & Writing dinilai otomatis tanpa memanggil AI
 * - Speaking tetap memakai AI (1 panggilan, model ringan) dengan batas per tamu
 * - Rekomendasi dashboard & laporan analitik memakai teks yang sudah disiapkan
 *
 * Matikan tombol demo dengan env NEXT_PUBLIC_DEMO_LOGIN=off.
 * Hapus semua akun tamu dengan menjalankan ulang `npx tsx prisma/seed-demo.ts`.
 */
export const DEMO_GUEST_PREFIX = "demo_guest_";
export const DEMO_CLASS_PREFIX = "[DEMO]";
/** Maksimal jawaban Speaking yang dinilai AI per akun tamu. */
export const DEMO_SPEAKING_LIMIT = 6;
/** Model Gemini ringan untuk mode demo (bisa diganti lewat env GEMINI_DEMO_MODEL). */
export const DEMO_GEMINI_MODEL = process.env.GEMINI_DEMO_MODEL || "gemini-2.5-flash-lite";
/** Lokasi booth pameran (bisa diganti lewat env NEXT_PUBLIC_DEMO_BOOTH). */
export const DEMO_BOOTH_LOCATION = process.env.NEXT_PUBLIC_DEMO_BOOTH || "Lobby Gedung E";
export const DEMO_BOOTH_INVITE = `Mau coba versi lengkap dengan AI penuh? Datangi booth kami di ${DEMO_BOOTH_LOCATION}! 🎪`;

/**
 * Mode AI hemat untuk semua akun (env AI_LITE_MODE=on): penilaian & rekomendasi tanpa Gemini,
 * Speaking memakai pengenal suara browser. Dipakai saat kuota Gemini habis (mis. saat pameran).
 */
export function aiLiteMode(): boolean {
  return ["on", "1", "true", "yes"].includes((process.env.AI_LITE_MODE || "").toLowerCase());
}

export function isDemoGuest(username?: string | null): boolean {
  return !!username && username.startsWith(DEMO_GUEST_PREFIX);
}

export function demoLoginEnabled(): boolean {
  return (process.env.NEXT_PUBLIC_DEMO_LOGIN || "").toLowerCase() !== "off";
}

const normalize = (t: string) =>
  t.toLowerCase().replace(/[\s.,!?~"'“”‘’()\-…]/g, "");

const hasHangul = (t: string) => /[\u3131-\uD79D]/.test(t);

/** Penilaian Writing/isian tanpa AI: dibandingkan dengan kunci jawaban. */
export function gradeTextLocally(q: { answer_key: string | null }, studentAnswer: string, note?: string): { skor: number; feedback: string } {
  const answer = (studentAnswer || "").trim();
  const keyRaw = (q.answer_key || "").trim();
  const tag = note !== undefined
    ? (note ? `\n\n${note}` : "")
    : `\n\n⚡ Mode Demo Cepat: dinilai otomatis. Di versi lengkap, AI memberi koreksi tata bahasa yang detail. ${DEMO_BOOTH_INVITE}`;
  if (!answer) return { skor: 0, feedback: "Jawaban masih kosong. Coba tulis jawabanmu dulu ya!" + tag };

  const openEnded = /^contoh\s*:/i.test(keyRaw);
  const alternatives = keyRaw
    .replace(/^contoh\s*:\s*/i, "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  const example = (alternatives[0] || keyRaw || "-").replace(/[.。]+$/, "");

  if (openEnded || !alternatives.length) {
    const ok = hasHangul(answer) && answer.replace(/\s/g, "").length >= 4;
    return ok
      ? { skor: 8, feedback: `✍️ Keren, kamu sudah menulis dalam Hangul! Sebagai perbandingan, contoh jawaban: ${example}${tag}` }
      : { skor: 3, feedback: `✍️ Coba tulis jawabanmu dengan huruf Hangul ya. Contoh jawaban: ${example}${tag}` };
  }

  const a = normalize(answer);
  const best = Math.max(...alternatives.map((alt) => {
    const b = normalize(alt);
    if (!a || !b) return 0;
    if (a === b) return 1;
    return stringSimilarity.compareTwoStrings(a, b);
  }));
  const skor = best >= 0.85 ? 10 : Math.max(0, Math.min(10, Math.round(best * 10)));

  let feedback: string;
  if (skor >= 8) feedback = `✍️ Mantap, jawabanmu sudah tepat! 화이팅! Contoh jawaban: ${example}`;
  else if (skor >= 5) feedback = `✍️ Hampir benar! Bandingkan dengan contoh jawaban: ${example}. Perhatikan partikel dan akhiran kalimatnya ya.`;
  else if (!hasHangul(answer)) feedback = `✍️ Jawabannya perlu ditulis dalam huruf Hangul ya. Contoh jawaban yang benar: ${example}`;
  else feedback = `✍️ Belum tepat, tapi gapapa! Contoh jawaban yang benar: ${example}. Coba lagi ya!`;
  return { skor, feedback: feedback + tag };
}

/** Rekomendasi dashboard untuk akun tamu (tanpa memanggil AI). */
export function demoRecommendation(masteryPercentage: number, weakPointName: string): string {
  const praise = masteryPercentage >= 80 ? "Keren banget, nilaimu sudah tinggi! 🔥" : masteryPercentage >= 60 ? "Lumayan banget untuk percobaan pertama! 👏" : "Awal yang bagus, semua orang mulai dari sini! 🌱";
  return `${praise} Rata-rata nilaimu ${masteryPercentage}% dan skill yang paling perlu dilatih adalah **${weakPointName}**. Coba kerjakan lagi kuis Coba Cepat yang lain, lalu lihat grafik mastery 4 skill kamu langsung berubah. 화이팅! 💪 ⚡ Di versi lengkap, AI membuat rekomendasi personal dari seluruh riwayat belajarmu. ${DEMO_BOOTH_INVITE}`;
}

/** Laporan analitik untuk akun tamu (tanpa memanggil AI). */
export function demoAnalyticsReport(totalQuizzes: number, recommendedModule: string): string {
  return `## Ringkasan Performa
Kamu sudah mencoba **${totalQuizzes} kuis** di AdaptEd. Setiap jawabanmu langsung masuk ke peta kemampuan 4 skill (Reading, Writing, Listening, Speaking). 🎯

## Analisis Pola Belajar
AdaptEd mencatat nilai, durasi, dan jam belajarmu untuk menemukan pola belajar yang paling cocok buatmu.

## Peta Jalan Belajar
1. Ulangi kuis dengan nilai terendah untuk memperkuat skill yang masih lemah.
2. Coba materi rekomendasi sistem: **${recommendedModule || "kuis Coba Cepat berikutnya"}**.
3. Latih Speaking 5 menit setiap hari dengan meniru (shadowing) kalimat sapaan.

_⚡ Mode Demo Cepat: laporan ini disusun otomatis. Di versi lengkap, AI menulis laporan akademik personal untukmu. ${DEMO_BOOTH_INVITE}_`;
}

/**
 * Penilaian Speaking tanpa Gemini: memakai transkrip dari pengenal suara bawaan browser (Web Speech API, ko-KR),
 * lalu dibandingkan dengan kalimat kunci.
 */
export function gradeSpeakingLocally(
  q: { answer_key: string | null },
  browserTranscript: string,
  reasonNote: string
): { skor: number; feedback: string; transcript: string } {
  const heard = (browserTranscript || "").trim();
  const transcript = `[Transkrip Browser] ${heard || "-"}`;
  const note = `\n\n🎤 ${reasonNote}`;
  if (!heard || !hasHangul(heard)) {
    return { skor: 0, transcript, feedback: "Suaramu belum terdengar sebagai bahasa Korea. Coba rekam ulang di tempat yang lebih tenang dan ucapkan kalimatnya dengan jelas ya." + note };
  }
  const alternatives = (q.answer_key || "").replace(/^contoh\s*:\s*/i, "").split("/").map((s) => s.trim()).filter(Boolean);
  const target = (alternatives[0] || "").replace(/[.。]+$/, "");
  const a = normalize(heard);
  const best = alternatives.length
    ? Math.max(...alternatives.map((alt) => {
        const b = normalize(alt);
        if (!b) return 0;
        if (a === b) return 1;
        return stringSimilarity.compareTwoStrings(a, b);
      }))
    : 0.7;
  const skor = best >= 0.85 ? 10 : Math.max(1, Math.min(10, Math.round(best * 10)));
  let feedback: string;
  if (skor >= 8) feedback = `🎤 Pelafalanmu jelas! Kalimat yang terdengar: "${heard}". Mantap, 잘했어요!`;
  else if (skor >= 5) feedback = `🎤 Sebagian besar sudah terdengar benar ("${heard}"). Coba ucapkan lebih pelan dan jelas per suku kata: ${target}.`;
  else feedback = `🎤 Yang terdengar: "${heard}". Masih cukup berbeda dari kalimat targetnya (${target}). Dengarkan contoh, lalu ulangi kata per kata ya!`;
  return { skor, transcript, feedback: feedback + note };
}
