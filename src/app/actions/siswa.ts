"use server";

import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { AdaptEdAI, GEMINI_MODEL, withGeminiRetry, isRateLimitError } from "@/lib/aiEvaluator";
import { ACTIVE_ENROLLMENT, getUserFullName } from "@/lib/access";
import { aiLiteMode, isDemoGuest, gradeTextLocally, gradeSpeakingLocally, demoRecommendation, demoAnalyticsReport, DEMO_GEMINI_MODEL, DEMO_SPEAKING_LIMIT, DEMO_BOOTH_INVITE } from "@/lib/demo";
import { redirect } from "next/navigation";
import { saveUploadedFile, saveBase64File } from "@/lib/upload";
import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import stringSimilarity from "string-similarity";
import { GoogleGenerativeAI } from "@google/generative-ai";

// Basic authorization check for Siswa
async function checkSiswaAuth() {
  const session = await getSession();
  if (!session || session.user?.role !== "SISWA") {
    redirect("/?login=true");
  }
  return session;
}

/** Siswa boleh mengerjakan: kuis yang terbit di kelas aktifnya, atau ujian akhir yang di-assign ke dia. */
async function canStudentTakeExam(studentId: string, exam: { id: string; class_id: string; is_final: boolean; is_published: boolean }) {
  if (exam.is_final) {
    const assignment = await prisma.examAssignment.findFirst({ where: { exam_id: exam.id, student_id: studentId }, select: { id: true } });
    return !!assignment;
  }
  if (!exam.is_published) return false;
  const enrolled = await prisma.enrollment.findFirst({
    where: { class_id: exam.class_id, student_id: studentId, status: ACTIVE_ENROLLMENT },
    select: { id: true },
  });
  return !!enrolled;
}

/** Jalankan tugas async dengan batas paralel, agar tidak membanjiri kuota Gemini. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Jam lokal (WIB) dari sebuah tanggal, karena server Vercel berjalan di UTC. */
function hourInJakarta(d: Date): number {
  return Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hour12: false, timeZone: "Asia/Jakarta" }).format(d)) % 24;
}

// --- STUDENT CLASSES ---

export async function getStudentClasses() {
  const session = await checkSiswaAuth();
  
  // Find all classes the student is enrolled in
  const enrollments = await prisma.enrollment.findMany({
    where: { student_id: session.user.id, status: ACTIVE_ENROLLMENT },
    include: {
      class: {
        include: {
          teacher: { select: { nama_lengkap: true } }
        }
      }
    },
    orderBy: { created_at: 'desc' }
  });

  return enrollments.map(e => e.class);
}

export async function getDashboardStats() {
  const session = await checkSiswaAuth();
  const userId = session.user.id;
  const fullName = await getUserFullName(userId, session.user.username);

  // 1. Modul Lulus
  const completedModules = await prisma.learningProgress.count({
    where: { student_id: userId, is_completed: true }
  });

  // 2. Durasi Belajar (sum of duration in activity logs)
  const activityLogs = await prisma.studentActivityLog.aggregate({
    where: { student_id: userId },
    _sum: { duration: true }
  });
  const totalDurationSeconds = activityLogs._sum.duration || 0;
  const durationMinutes = Math.floor(totalDurationSeconds / 60);

  // 3. Active Class details
  const activeEnrollment = await prisma.enrollment.findFirst({
    where: { student_id: userId, status: ACTIVE_ENROLLMENT },
    include: { class: true },
    orderBy: { created_at: 'desc' }
  });

  // Calculate Attendance Rate for diligence analysis
  const attendances = await prisma.attendance.findMany({
    where: { student_id: userId }
  });
  const presentCount = attendances.filter((a: any) => a.status === 'PRESENT' || a.status === 'LATE').length;
  const attendanceRate = attendances.length > 0 ? Math.round((presentCount / attendances.length) * 100) : 0;
  const totalAttendances = attendances.length;

  // 4. ML Engine: Calculate Mastery and Weak Points
  const attempts = await prisma.examAttempt.findMany({
    where: { student_id: userId },
    include: { question_attempts: { include: { question: true } } }
  });

  let totalScoreSum = 0;
  let totalAttempts = 0;
  const scoresByType: Record<string, { totalScore: number, count: number }> = {};

  attempts.forEach((attempt: any) => {
    totalScoreSum += (attempt.total_score || 0);
    totalAttempts += 1;

    attempt.question_attempts.forEach((qa: any) => {
      const t = qa.question.type;
      if (!scoresByType[t]) scoresByType[t] = { totalScore: 0, count: 0 };
      scoresByType[t].totalScore += (qa.score || 0);
      scoresByType[t].count += 1;
    });
  });

  const masteryPercentage = totalAttempts > 0 ? Math.round(totalScoreSum / totalAttempts) : 0;

  // Kelompokkan tipe soal ke 4 skill. Pilihan ganda dihitung sebagai Reading (pemahaman).
  const skillOf = (t: string) => (t === "MULTIPLE_CHOICE" ? "READING" : t);
  const skillTotals: Record<string, { totalScore: number; count: number }> = {};
  for (const [t, data] of Object.entries(scoresByType)) {
    const k = skillOf(t);
    if (!skillTotals[k]) skillTotals[k] = { totalScore: 0, count: 0 };
    skillTotals[k].totalScore += data.totalScore;
    skillTotals[k].count += data.count;
  }

  const masteryLevels = {
    SPEAKING: 0,
    LISTENING: 0,
    READING: 0,
    WRITING: 0
  };

  let weakType = "SPEAKING"; // fallback
  let lowestAvg = Infinity;
  for (const [k, data] of Object.entries(skillTotals)) {
    const avg = Math.round((data.totalScore / data.count) * 10); // skor per soal maks 10 -> persen
    if (k in masteryLevels) masteryLevels[k as keyof typeof masteryLevels] = avg;
    if (avg < lowestAvg) {
      lowestAvg = avg;
      weakType = k;
    }
  }

  const typeLabels: Record<string, string> = {
    "SPEAKING": "Berbicara (Speaking)",
    "LISTENING": "Mendengarkan (Listening)",
    "WRITING": "Menulis (Writing)",
    "READING": "Membaca (Reading)",
    "MULTIPLE_CHOICE": "Pilihan Ganda Dasar"
  };

  const weakPointName = typeLabels[weakType] || weakType;

  let mlRecommendation = `Sistem AI belum dapat mendeteksi pola belajar kamu karena data kuis masih kosong. Ayo kerjakan kuis pertamamu!`;
  if (totalAttempts > 0 || totalAttendances > 0) {
    
    // Fetch recent mistaken multiple choice questions to give AI context
    const recentMistakes = await prisma.questionAttempt.findMany({
      where: {
        exam_attempt: { student_id: session.user.id },
        score: 0,
        question: { type: "MULTIPLE_CHOICE" }
      },
      include: {
        question: true
      },
      orderBy: { created_at: 'desc' },
      take: 3
    });

    let mistakesContext = "";
    if (recentMistakes.length > 0) {
      mistakesContext = "\n- Analisis Kesalahan Terbaru (Pilihan Ganda):\n";
      recentMistakes.forEach((m, idx) => {
        const q = m.question;
        mistakesContext += `  ${idx+1}. Soal: ${q.question_text}\n`;
        mistakesContext += `     Pilihan: A. ${q.option_a}, B. ${q.option_b}, C. ${q.option_c}, D. ${q.option_d}\n`;
        mistakesContext += `     Jawaban Benar: ${q.answer_key}\n`;
        mistakesContext += `     Jawaban Siswa (Salah): ${m.student_answer || "Tidak menjawab"}\n`;
      });
    }

    const geminiApiKey = process.env.GEMINI_API_KEY;
    if (isDemoGuest(session.user.username) || aiLiteMode()) {
      // Mode demo / AI hemat: tanpa panggilan AI supaya dashboard cepat & hemat kuota
      mlRecommendation = demoRecommendation(masteryPercentage, weakPointName);
    } else if (geminiApiKey) {
      try {
        const genAI = new GoogleGenerativeAI(geminiApiKey);
        const model = genAI.getGenerativeModel({ model: GEMINI_MODEL });
        const prompt = `
          Kamu adalah teman belajar dan asisten AI bahasa Korea untuk siswa bernama ${fullName}.
          Berikut adalah performa terkininya:
          - Nilai Rata-rata Kuis: ${masteryPercentage}%
          - Kehadiran (Absensi): ${attendanceRate}% (dari ${totalAttendances} sesi)
          - Kelemahan Utama: ${weakPointName}
          - Total Kuis Selesai: ${totalAttempts}${mistakesContext}
          
          Buatlah 3-4 kalimat rekomendasi belajar yang SANGAT KASUAL, gaul, asyik, dan suportif (layaknya teman atau mentor gaul). 
          Instruksi Khusus:
          1. Evaluasi kerajinan siswa dari Absensi dan Total Kuis secara natural (jangan kaku). Kalau rajin puji dengan antusias, kalau jarang absen/kuis berikan semangat yang relate.
          2. Selipkan tips singkat dan fleksibel untuk mengatasi kelemahannya di ${weakPointName}. Jika ada Analisis Kesalahan Terbaru, berikan feedback spesifik kenapa jawaban siswa salah dan apa konteks materi yang benar dari soal tersebut.
          3. Gunakan bahasa Indonesia santai (aku/kamu, boleh pakai singkatan wajar) dan sertakan 1-2 emoji biar hidup! Jangan terlihat seperti robot.
        `;
        const result = await withGeminiRetry(() => model.generateContent(prompt));
        mlRecommendation = result.response.text().trim();
      } catch (e) {
        console.error("Gemini Recommendation Error:", e);
        // Fallback
        mlRecommendation = `Performa belajarmu stabil dengan nilai rata-rata ${masteryPercentage}%. AI merekomendasikan kamu untuk membaca ulang materi terkait **${weakPointName}** sebelum mengambil ujian akhir.`;
      }
    } else {
      mlRecommendation = `Performa belajarmu stabil. Sistem mendeteksi adanya kelemahan minor pada bagian **${weakPointName}**. AI merekomendasikan kamu untuk membaca ulang materi terkait sebelum mengambil ujian akhir.`;
    }
  }

  return {
    nama_lengkap: fullName,
    completedModules,
    durationMinutes,
    activeClass: activeEnrollment?.class,
    masteryPercentage,
    weakPointName,
    mlRecommendation,
    masteryLevels
  };
}

// --- STUDENT EXAMS ---

export async function getAvailableQuizzes() {
  const session = await checkSiswaAuth();
  
  const enrollments = await prisma.enrollment.findMany({
    where: { student_id: session.user.id, status: ACTIVE_ENROLLMENT },
    select: { class_id: true }
  });

  const classIds = enrollments.map(e => e.class_id);

  return prisma.exam.findMany({
    where: {
      class_id: { in: classIds },
      is_published: true,
      is_final: false
    },
    include: {
      class: { select: { name: true, teacher: { select: { nama_lengkap: true } } } },
      _count: { select: { questions: true } },
      exam_attempts: {
        where: { student_id: session.user.id },
        orderBy: { created_at: 'desc' },
        include: { question_attempts: true }
      }
    },
    orderBy: { created_at: 'desc' }
  });
}

export async function getAvailableFinalExams() {
  const session = await checkSiswaAuth();
  
  const assignments = await prisma.examAssignment.findMany({
    where: { student_id: session.user.id },
    select: { exam_id: true }
  });

  const assignedExamIds = assignments.map(a => a.exam_id);

  return prisma.exam.findMany({
    where: {
      id: { in: assignedExamIds },
      is_final: true
      // is_published is ignored here because if it's assigned, it should be visible to that specific student.
    },
    include: {
      class: { select: { name: true, teacher: { select: { nama_lengkap: true } } } },
      _count: { select: { questions: true } },
      exam_attempts: {
        where: { student_id: session.user.id },
        orderBy: { created_at: 'desc' },
        include: { question_attempts: true }
      }
    },
    orderBy: { created_at: 'desc' }
  });
}

export async function getExamToTake(id: string) {
  const session = await checkSiswaAuth();
  
  const exam = await prisma.exam.findUnique({
    where: { id },
    include: {
      class: { select: { name: true } },
      questions: {
        select: {
          id: true,
          type: true,
          format: true,
          question_text: true,
          audio_reference: true,
          image_url: true,
          difficulty: true,
          option_a: true,
          option_b: true,
          option_c: true,
          option_d: true
          // Purposefully NOT selecting answer_key!
        },
        orderBy: { created_at: 'asc' }
      }
    }
  });

  // Hanya boleh dibuka jika kuis terbit di kelas aktif siswa, atau ujian akhir yang di-assign
  if (!exam || !(await canStudentTakeExam(session.user.id, exam))) return null;
  return exam;
}

export async function submitExam(formData: FormData) {
  const session = await checkSiswaAuth();
  
  const examId = formData.get("exam_id") as string;
  const answersJsonString = formData.get("answers_json") as string;
  if (!examId || !answersJsonString) return { error: "Data tidak lengkap." };

  let answersData: Record<string, { student_answer: string, time_spent_seconds: number, has_audio?: boolean, browser_transcript?: string }>;
  try {
    answersData = JSON.parse(answersJsonString);
  } catch {
    return { error: "Format jawaban tidak valid." };
  }

  const exam = await prisma.exam.findUnique({ 
    where: { id: examId },
    include: { class: true }
  });
  if (!exam || !(await canStudentTakeExam(session.user.id, exam))) {
    return { error: "Kuis/ujian ini tidak tersedia untuk akun Anda." };
  }

  // Fetch actual questions with answer_key to grade
  const questions = await prisma.question.findMany({
    where: { exam_id: examId },
    orderBy: { created_at: "asc" }
  });

  const ai = new AdaptEdAI(process.env.GEMINI_API_KEY || "");
  const isDemo = isDemoGuest(session.user.username);
  // Penilaian tanpa Gemini: akun tamu demo, atau semua akun saat AI_LITE_MODE=on
  const liteAi = isDemo || aiLiteMode();
  // Batas waktu total penilaian (Vercel memotong di 60 detik): sisakan waktu untuk simpan ke database
  const gradingDeadline = Date.now() + 45000;
  const timeLeft = () => gradingDeadline - Date.now();

  // 1) Siapkan data tiap soal: simpan rekaman, unduh gambar/audio soal (paralel, tanpa AI)
  const prepared = await mapWithConcurrency(questions, 4, async (q) => {
    const data = answersData[q.id] || { student_answer: "", time_spent_seconds: 0, has_audio: false };
    const studentAnswer = String(data.student_answer ?? "");
    const timeSpent = Math.max(0, Math.floor(Number(data.time_spent_seconds) || 0));
    const audioB64 = formData.get(`audio_b64_${q.id}`) as string | null;
    const isMC = q.type === "MULTIPLE_CHOICE" || q.format === "MULTIPLE_CHOICE";

    let audio_url: string | null = null;
    if (audioB64) {
      try {
        audio_url = (await saveBase64File(audioB64, "student_speaking")) || null;
      } catch (err) {
        console.error("Failed to decode and save base64 audio to Supabase:", err);
      }
    }

    let image_base64: string | undefined;
    if (q.image_url) {
      try {
        const response = await fetch(q.image_url);
        image_base64 = Buffer.from(await response.arrayBuffer()).toString("base64");
      } catch (e) {
        console.error("Gagal mendownload gambar untuk evaluasi AI:", e);
      }
    }

    // Audio soal hanya dikirim ke AI untuk soal isian; pilihan ganda dinilai otomatis dari kunci
    let audio_reference_base64: string | undefined;
    if (q.audio_reference && !isMC && q.type !== "SPEAKING") {
      try {
        let buf: Buffer;
        if (q.audio_reference.startsWith("/uploads/")) {
          buf = await fs.readFile(path.join(process.cwd(), "public", q.audio_reference));
        } else {
          const fullAudioUrl = q.audio_reference.startsWith("http")
            ? q.audio_reference
            : (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000") + q.audio_reference;
          buf = Buffer.from(await (await fetch(fullAudioUrl)).arrayBuffer());
        }
        audio_reference_base64 = buf.toString("base64");
      } catch (e) {
        console.error("Gagal mendownload audio soal untuk evaluasi AI:", e);
      }
    }

    return { q, data, studentAnswer, timeSpent, audioB64, audio_url, isMC, image_base64, audio_reference_base64 };
  });

  const results = new Map<string, { score: number; ai_feedback: string; transcript: string | null }>();

  // Feedback cadangan pilihan ganda kalau AI sedang sibuk, supaya siswa tetap dapat penjelasan
  const mcFallback = (q: any, answer: string, correct: boolean) => {
    const opt = (k: string) => (q as any)[`option_${k.toLowerCase()}`] as string | null;
    const key = String(q.answer_key || "").trim().toUpperCase();
    return correct
      ? `✅ Jawaban kamu benar: ${key}${opt(key) ? ` (${opt(key)})` : ""}. Mantap, pertahankan ya!`
      : `❌ Jawaban kamu ${answer ? `${answer.toUpperCase()}${opt(answer) ? ` (${opt(answer)})` : ""}` : "kosong"}, yang benar ${key}${opt(key) ? ` (${opt(key)})` : ""}. Coba review lagi materi ini ya.`;
  };

  // 2) Soal teks & pilihan ganda: dinilai SEKALIGUS dalam 1 panggilan AI
  const textItems = prepared.filter((p) => p.q.type !== "SPEAKING");
  const gradeText = async () => {
    const batch = textItems.map((p) => {
      const correct = p.isMC && !!p.q.answer_key && p.studentAnswer.trim().toLowerCase() === p.q.answer_key.trim().toLowerCase();
      return {
        id: p.q.id,
        question: { ...p.q, image_base64: p.image_base64, audio_reference_base64: p.audio_reference_base64 },
        studentAnswer: p.studentAnswer,
        fixedScore: p.isMC ? (correct ? 10 : 0) : undefined,
        correct,
      };
    });
    let graded = new Map<string, { skor: number; feedback: string }>();
    if (liteAi) {
      // Mode Demo Cepat / AI hemat: semua soal teks dinilai tanpa AI (instan & tanpa kuota)
      for (const b of batch) {
        const r = b.fixedScore !== undefined
          ? { skor: b.fixedScore, feedback: mcFallback(b.question, b.studentAnswer, b.correct) }
          : gradeTextLocally(b.question, b.studentAnswer, isDemo ? undefined : "");
        results.set(b.id, { score: r.skor, ai_feedback: r.feedback, transcript: null });
      }
      return;
    }
    // Mode cepat (env AI_MC_FEEDBACK=off): pilihan ganda langsung dinilai dari kunci tanpa AI
    const skipMcAi = (process.env.AI_MC_FEEDBACK || "").toLowerCase() === "off";
    const forAi = skipMcAi ? batch.filter((b) => b.fixedScore === undefined) : batch;
    try {
      if (forAi.length) graded = await ai.evaluateBatch(forAi);
    } catch (err) {
      console.error("Penilaian sekaligus gagal, beralih ke per soal:", err);
    }
    // Soal yang belum dapat hasil (batch gagal / terlewat) dinilai satu per satu
    const missing = batch.filter((b) => !graded.has(b.id));
    await mapWithConcurrency(missing, 2, async (b) => {
      if (b.fixedScore !== undefined) {
        // pilihan ganda tidak perlu AI untuk skor; cukup feedback cadangan agar cepat
        graded.set(b.id, { skor: b.fixedScore, feedback: mcFallback(b.question, b.studentAnswer, b.correct) });
        return;
      }
      // Waktu hampir habis -> nilai otomatis dari kunci supaya siswa tetap dapat hasil
      if (timeLeft() < 22000) {
        graded.set(b.id, gradeTextLocally(b.question, b.studentAnswer, isDemo ? undefined : "(Dinilai otomatis karena AI sedang lambat.)"));
        return;
      }
      const r = await ai.evaluateQuestionDynamic(b.question, b.studentAnswer);
      graded.set(b.id, r);
    });
    for (const b of batch) {
      const r = graded.get(b.id)!;
      results.set(b.id, {
        score: b.fixedScore !== undefined ? b.fixedScore : r.skor,
        ai_feedback: r.feedback,
        transcript: null,
      });
    }
  };

  // 3) Soal Speaking: transkripsi + penilaian dalam 1 panggilan, berjalan BERSAMAAN dengan soal teks
  const speakingItems = prepared.filter((p) => p.q.type === "SPEAKING");
  // Mode demo: model ringan + batas jumlah penilaian Speaking per akun tamu
  const speakingAi = isDemo ? new AdaptEdAI(process.env.GEMINI_API_KEY || "", DEMO_GEMINI_MODEL, 18000) : new AdaptEdAI(process.env.GEMINI_API_KEY || "", undefined, 20000);
  const speakingFallbackAi = new AdaptEdAI(process.env.GEMINI_API_KEY || "", undefined, 18000);
  let demoSpeakingLeft = Infinity;
  if (isDemo && speakingItems.length) {
    const used = await prisma.questionAttempt.count({
      where: { exam_attempt: { student_id: session.user.id }, question: { type: "SPEAKING" }, transcript: { startsWith: "[AI Transcript]" } },
    });
    demoSpeakingLeft = Math.max(0, DEMO_SPEAKING_LIMIT - used);
  }
  const gradeSpeaking = () =>
    mapWithConcurrency(speakingItems, 2, async (p) => {
      if (!p.audioB64 && !p.data.has_audio) {
        results.set(p.q.id, { score: 0, transcript: null, ai_feedback: "AI Error: Suara tidak terdeteksi. Pastikan mikrofon Anda berfungsi dengan baik." });
        return;
      }
      if (!p.audioB64) {
        results.set(p.q.id, { score: 0, transcript: "[Transkripsi gagal]", ai_feedback: "AI Error: Rekaman suara tidak terkirim. Coba rekam ulang ya." });
        return;
      }
      // Transkrip dari pengenal suara browser (Chrome/Edge/Safari), dipakai tanpa Gemini di mode demo
      const browserText = String(p.data.browser_transcript || "").trim().slice(0, 500);
      if (liteAi && browserText) {
        const r = gradeSpeakingLocally(p.q, browserText, isDemo
          ? `Mode Demo Cepat: dinilai dari pengenal suara browser. ${DEMO_BOOTH_INVITE}`
          : "Dinilai dari pengenal suara browser.");
        results.set(p.q.id, { score: r.skor, transcript: r.transcript, ai_feedback: r.feedback });
        return;
      }
      const b64Index = p.audioB64.indexOf(";base64,");
      const raw = b64Index !== -1 ? p.audioB64.substring(b64Index + 8) : p.audioB64;
      const mime = p.audioB64.match(/^data:([^;]+);/)?.[1]?.split(";")[0];
      if (isDemo && demoSpeakingLeft <= 0) {
        results.set(p.q.id, {
          score: 0,
          transcript: "[Batas demo tercapai]",
          ai_feedback: `⚡ Mode Demo Cepat dibatasi ${DEMO_SPEAKING_LIMIT} penilaian Speaking per pengunjung agar semua orang kebagian. ${DEMO_BOOTH_INVITE}`,
        });
        return;
      }
      demoSpeakingLeft--;
      try {
        let r;
        try {
          // Mode demo: 1 percobaan model ringan; akun biasa: model utama + 1 kali ulang bila limit
          r = await speakingAi.evaluateSpeakingAudio(p.q, raw, mime, isDemo ? 0 : 1);
        } catch (e) {
          // Model demo gagal/lambat/tidak tersedia -> coba sekali dengan model utama bila waktu masih cukup
          if (!isDemo || DEMO_GEMINI_MODEL === GEMINI_MODEL || timeLeft() < 20000) throw e;
          console.warn("Model demo gagal, mencoba model utama:", e);
          r = await speakingFallbackAi.evaluateSpeakingAudio(p.q, raw, mime, 0);
        }
        results.set(p.q.id, { score: r.skor, transcript: r.transcript, ai_feedback: r.feedback });
      } catch (err: any) {
        console.error("Penilaian speaking gagal:", err);
        const busy = isRateLimitError(err);
        // AI gagal/sibuk tapi browser sempat menangkap ucapan -> tetap beri nilai & feedback
        if (browserText) {
          const r = gradeSpeakingLocally(p.q, browserText, busy
            ? "AI sedang sibuk, jadi penilaian memakai pengenal suara browser."
            : "AI sedang bermasalah, jadi penilaian memakai pengenal suara browser.");
          results.set(p.q.id, { score: r.skor, transcript: r.transcript, ai_feedback: r.feedback });
          return;
        }
        const msg = String(err?.message || err || "");
        // Alasan singkat supaya penyebab gagal bisa diketahui tanpa membuka log server
        const reason = /API key|API_KEY|PERMISSION_DENIED|403/i.test(msg) ? "API key Gemini tidak valid / tidak punya akses"
          : /not found|404|is not supported for/i.test(msg) ? "model AI tidak tersedia untuk API key ini"
          : /mime|unsupported|invalid argument|400/i.test(msg) ? "format audio tidak bisa dibaca AI"
          : /blocked|SAFETY/i.test(msg) ? "respons AI diblokir filter keamanan"
          : /JSON/i.test(msg) ? "balasan AI tidak sesuai format"
          : /timeout|timed out|ETIMEDOUT|abort/i.test(msg) ? "AI terlalu lama merespons"
          : /fetch failed|ECONNRESET|ENOTFOUND|network/i.test(msg) ? "koneksi ke AI terputus"
          : "kendala tidak dikenal";
        results.set(p.q.id, {
          score: 0,
          transcript: busy ? "[Gagal: Limit AI Tercapai]" : "[Transkripsi gagal]",
          ai_feedback: busy
            ? "Mohon maaf, sistem AI sedang penuh/sibuk. Tunggu sekitar 30 detik lalu kerjakan ulang kuis ini ya."
            : `AI Error: Gagal memproses rekaman suara (${reason}). Coba rekam ulang ya.`,
        });
      }
    });

  await Promise.all([gradeText(), gradeSpeaking()]);

  const questionAttemptData = prepared.map((p) => {
    const r = results.get(p.q.id) || { score: 0, ai_feedback: "Evaluasi tidak tersedia.", transcript: null };
    let { score, ai_feedback } = r;
    if (p.audio_url === null && p.data.has_audio && p.q.type !== "SPEAKING") {
      ai_feedback = "AI Error: Gagal menyimpan rekaman suara ke server.";
      score = 0;
    }
    return {
      question_id: p.q.id,
      student_answer: p.studentAnswer,
      transcript: r.transcript,
      time_spent_seconds: p.timeSpent,
      audio_url: p.audio_url,
      score,
      ai_feedback,
    };
  });

  const totalScore = questionAttemptData.reduce((sum, a) => sum + (a.score || 0), 0);
  const maxScore = questions.length * 10;
  const finalScorePercentage = maxScore > 0 ? Math.round((totalScore / maxScore) * 100) : 0;
  const resultScore = finalScorePercentage;

  const createdAttempt = await prisma.examAttempt.create({
    data: {
      exam_id: examId,
      student_id: session.user.id,
      total_score: finalScorePercentage,
      end_time: new Date(),
      question_attempts: {
        create: questionAttemptData
      }
    },
  });

  // Record Activity Log
  try {
    const isQuiz = !exam?.is_final;
    let durationSeconds = 0;
    
    // Calculate total time spent from answers
    Object.values(answersData).forEach(ans => {
      if (ans.time_spent_seconds) durationSeconds += ans.time_spent_seconds;
    });

    if (durationSeconds === 0) {
      durationSeconds = Math.floor((new Date().getTime() - new Date(createdAttempt.start_time).getTime()) / 1000) || 60;
    }

    await prisma.studentActivityLog.create({
      data: {
        student_id: session.user.id,
        action_type: isQuiz ? "QUIZ_ATTEMPT" : "EXAM_ATTEMPT",
        duration: durationSeconds > 0 ? durationSeconds : null,
        metadata: JSON.stringify({
          examId: examId,
          examTitle: exam?.title,
          classId: exam?.class_id,
          className: exam?.class?.name,
          score: resultScore
        })
      }
    });
  } catch (logErr) {
    console.error("Failed to log activity:", logErr);
  }

  // Auto Enrollment Logic & Certificate Generation
  if (exam && exam.is_final) {
    const currentClass = await prisma.class.findUnique({ where: { id: exam.class_id } });
    if (currentClass) {
      // 1. Next Level Auto-Enrollment
      const nextLevel = currentClass.level + 1;
      const nextClass = await prisma.class.findFirst({
        where: { level: nextLevel, type: currentClass.type },
        orderBy: { created_at: "desc" }
      }) || await prisma.class.findFirst({ where: { level: nextLevel }, orderBy: { created_at: "desc" } });
      if (nextClass) {
        try {
          await prisma.enrollment.create({
            data: { student_id: session.user.id, class_id: nextClass.id, status: "PENDING" }
          });
        } catch {
          // sudah terdaftar di kelas level berikutnya
        }
      }

      // 2. Generate Pending Certificate (Available H+3)
      const availableAt = new Date();
      availableAt.setDate(availableAt.getDate() + 3); // H+3

      try {
        // Jangan buat sertifikat ganda bila siswa mengulang ujian akhir
        const existingCert = await prisma.certificate.findFirst({
          where: { student_id: session.user.id, class_id: currentClass.id }
        });
        if (!existingCert) {
          await prisma.certificate.create({
            data: {
              student_id: session.user.id,
              class_id: currentClass.id,
              status: "PENDING",
              available_at: availableAt,
            }
          });
        }
      } catch (e) {
        console.error("Failed to generate certificate:", e);
      }
    }
  }

  return { success: true, score: resultScore };
}

export async function getExamAttemptDetails(examId: string, attemptId?: string) {
  const session = await checkSiswaAuth();
  
  const attempt = await prisma.examAttempt.findFirst({
    where: { 
      exam_id: examId, 
      student_id: session.user.id,
      ...(attemptId ? { id: attemptId } : {})
    },
    orderBy: { created_at: 'desc' },
    include: {
      exam: {
        include: {
          class: true,
          questions: { orderBy: { created_at: 'asc' } }
        }
      },
      question_attempts: {
        include: { question: true }
      }
    }
  });

  if (!attempt) return null;
  return attempt;
}
export async function getStudentCertificates() {
  const session = await checkSiswaAuth();
  
  return prisma.certificate.findMany({
    where: { 
      student_id: session.user.id,
      status: { in: ['APPROVED', 'PENDING'] }
    },
    include: {
      class: { select: { name: true, type: true, teacher: { select: { nama_lengkap: true } } } }
    },
    orderBy: { created_at: 'desc' }
  });
}

export async function getStudentAnalytics() {
  const session = await checkSiswaAuth();
  
  const attempts = await prisma.examAttempt.findMany({
    where: { student_id: session.user.id },
    include: { exam: { select: { title: true, is_final: true } } },
    orderBy: { end_time: 'asc' }
  });

  const recommendations = await prisma.recommendationHistory.findMany({
    where: { student_id: session.user.id },
    orderBy: { created_at: 'desc' },
    take: 5
  });

  // Fetch Attendance for Attendance Rate
  const attendances = await prisma.attendance.findMany({
    where: { student_id: session.user.id }
  });
  
  // Fetch Activity Logs for study patterns
  const activities = await prisma.studentActivityLog.findMany({
    where: { student_id: session.user.id },
    orderBy: { created_at: 'desc' }
  });

  // Calculate learning patterns
  const presentCount = attendances.filter(a => a.status === 'PRESENT' || a.status === 'LATE').length;
  const attendanceRate = attendances.length > 0 ? Math.round((presentCount / attendances.length) * 100) : 0;

  // Total Study Duration (from MODULE_ACCESS activities)
  const totalDurationSeconds = activities.reduce((acc, curr) => acc + (curr.duration || 0), 0);
  const totalDurationHours = (totalDurationSeconds / 3600).toFixed(1);

  // Preferred Study Time
  let timePreference = "Belum terdeteksi";
  if (activities.length > 0) {
    let morning = 0; // 5-12
    let afternoon = 0; // 12-18
    let evening = 0; // 18-24
    let night = 0; // 0-5

    activities.forEach(act => {
      const hour = hourInJakarta(new Date(act.created_at));
      if (hour >= 5 && hour < 12) morning++;
      else if (hour >= 12 && hour < 18) afternoon++;
      else if (hour >= 18 && hour <= 23) evening++;
      else night++;
    });

    const max = Math.max(morning, afternoon, evening, night);
    if (max === evening) timePreference = "Malam Hari (18:00 - 23:59)";
    else if (max === morning) timePreference = "Pagi Hari (05:00 - 11:59)";
    else if (max === afternoon) timePreference = "Siang/Sore (12:00 - 17:59)";
    else if (max === night) timePreference = "Dini Hari (00:00 - 04:59)";
  }

  const patterns = {
    attendanceRate,
    totalDurationHours,
    timePreference
  };

  // --- USER-BASED COLLABORATIVE FILTERING ---
  // Find similar students to recommend modules they succeeded in
  let recommendedModule = "Lanjutkan modul reguler Anda";
  if (attempts.length > 0) {
    const studentAvgScore = attempts.reduce((acc, curr) => acc + (curr.total_score || 0), 0) / attempts.length;
    
    // Find all other students' attempts
    const allOtherAttempts = await prisma.examAttempt.findMany({
      where: { student_id: { not: session.user.id } },
      include: { exam: { select: { title: true } } }
    });

    // Group by student to find their average
    const otherStudentStats: Record<string, { totalScore: number, count: number, exams: Set<string> }> = {};
    allOtherAttempts.forEach(a => {
      if (!otherStudentStats[a.student_id]) otherStudentStats[a.student_id] = { totalScore: 0, count: 0, exams: new Set() };
      otherStudentStats[a.student_id].totalScore += (a.total_score || 0);
      otherStudentStats[a.student_id].count += 1;
      otherStudentStats[a.student_id].exams.add(a.exam.title);
    });

    // Find the most similar student (Euclidean distance on average score)
    let mostSimilarStudentId = null;
    let minDiff = Infinity;
    for (const [sid, stat] of Object.entries(otherStudentStats)) {
      const avg = stat.totalScore / stat.count;
      const diff = Math.abs(avg - studentAvgScore);
      if (diff < minDiff) {
        minDiff = diff;
        mostSimilarStudentId = sid;
      }
    }

    // Recommend an exam taken by the similar student that the current student hasn't taken
    if (mostSimilarStudentId) {
      const similarStudentExams = Array.from(otherStudentStats[mostSimilarStudentId].exams);
      const myExams = new Set(attempts.map(a => a.exam.title));
      const newExams = similarStudentExams.filter(e => !myExams.has(e));
      if (newExams.length > 0) {
        recommendedModule = newExams[0]; // Recommend the first one found
      }
    }
  }

  let aiReport = "";
  if (attempts.length > 0 && (isDemoGuest(session.user.username) || aiLiteMode())) {
    aiReport = demoAnalyticsReport(attempts.length, recommendedModule);
  } else if (attempts.length > 0) {
    const geminiApiKey = process.env.GEMINI_API_KEY;
    if (geminiApiKey) {
      try {
        const genAI = new GoogleGenerativeAI(geminiApiKey);
        const model = genAI.getGenerativeModel({ model: GEMINI_MODEL });
        const prompt = `
          Kamu adalah AI Penasihat Akademik (Mentor) Namsan Korean Course untuk siswa bernama ${await getUserFullName(session.user.id, session.user.username)}.
          Tugasmu adalah menganalisis data belajarnya dan menyajikan laporan akademik dalam format Markdown yang indah, rapi, dan mudah dibaca.
          
          Data Siswa:
          - Total Kuis Dikerjakan: ${attempts.length}
          - Tingkat Kehadiran: ${attendanceRate}%
          - Total Waktu Belajar: ${totalDurationHours} Jam
          - Waktu Belajar Favorit: ${timePreference}
          - Rekomendasi Collaborative Filtering: "${recommendedModule}"

          Buatlah laporan komprehensif dengan struktur berikut:
          1. **Ringkasan Performa**: Paragraf pembuka yang hangat dan memotivasi.
          2. **Analisis Pola Belajar**: Evaluasi dedikasi belajar mereka berdasarkan kehadiran dan durasi.
          3. **Peta Jalan Belajar (Roadmap)**: Berikan 3 langkah konkret apa yang harus mereka pelajari selanjutnya. (Sebutkan rekomendasi modul dari sistem Collaborative Filtering kami: ${recommendedModule}).
          
          Gunakan bahasa Indonesia yang profesional namun tetap asyik dan tidak kaku. Gunakan emoji secukupnya. Jangan gunakan heading 1 (#), maksimal heading 2 (##) atau 3 (###).
        `;
        const result = await withGeminiRetry(() => model.generateContent(prompt));
        aiReport = result.response.text();
      } catch (e) {
        console.error("AI Analytics Error:", e);
        aiReport = "Gagal memuat analisis AI saat ini. Silakan coba beberapa saat lagi.";
      }
    }
  }

  return { attempts, recommendations, patterns, aiReport };
}

// Background Task for Audio Transcription


