import { GoogleGenerativeAI } from "@google/generative-ai";
import stringSimilarity from "string-similarity";

/**
 * Nama model Gemini yang dipakai di seluruh aplikasi.
 * Model "gemini-1.5-*" sudah dihentikan Google, jadi default memakai alias terbaru.
 * Bisa diganti lewat env GEMINI_MODEL tanpa mengubah kode.
 */
export const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-flash-latest";

export function isRateLimitError(e: any): boolean {
  const msg = String(e?.message || e || "");
  return msg.includes("429") || msg.includes("Too Many Requests") || msg.includes("quota") || msg.includes("RESOURCE_EXHAUSTED");
}

/** Jalankan panggilan Gemini dengan retry otomatis saat kena limit (429). */
export async function withGeminiRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= retries || !isRateLimitError(e)) throw e;
      attempt++;
      await new Promise((r) => setTimeout(r, 4000 * attempt));
    }
  }
}


/** Tebak mime type file dari isi base64-nya (audio/gambar), supaya Gemini membaca format yang benar. */
export function guessMimeFromBase64(b64: string, fallback = "application/octet-stream"): string {
  let head: Buffer;
  try { head = Buffer.from(b64.slice(0, 64), "base64"); } catch { return fallback; }
  const ascii = head.toString("latin1");
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WAVE") return "audio/wav";
  if (ascii.startsWith("ID3") || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return "audio/mpeg";
  if (ascii.startsWith("OggS")) return "audio/ogg";
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "audio/webm";
  if (ascii.slice(4, 8) === "ftyp") return "audio/mp4";
  if (head[0] === 0x89 && ascii.slice(1, 4) === "PNG") return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8) return "image/jpeg";
  if (ascii.startsWith("GIF8")) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "image/webp";
  return fallback;
}

function parseJsonLoose(text: string): any {
  const t = text.trim();
  try { return JSON.parse(t); } catch { /* lanjut */ }
  const m = t.match(/[\[{][\s\S]*[\]}]/);
  if (m) return JSON.parse(m[0]);
  throw new Error("Format balasan AI tidak valid JSON.");
}

function clampScore(x: any): number {
  const n = Number(x);
  if (isNaN(n)) return 0;
  return Math.max(0, Math.min(10, Math.round(n)));
}

export type BatchItem = {
  id: string;
  question: any; // baris Question dari Prisma (+ image_base64 / audio_reference_base64 opsional)
  studentAnswer: string;
  fixedScore?: number; // pilihan ganda: skor sudah ditentukan sistem
};

const STYLE_RULES = `
      GAYA BAHASA:
      - Santai, ramah, tidak kaku (seperti tutor asyik yang ngobrol dengan muridnya).
      - Singkat: 2-4 kalimat per soal.
      - Akhiri dengan 1 kalimat rekomendasi materi yang perlu di-review.`;

/** Batas waktu default satu panggilan Gemini, supaya server tidak tergantung sampai dimatikan Vercel. */
export const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 20000;

export class AdaptEdAI {
  private timeoutMs = GEMINI_TIMEOUT_MS;
  private llmModel: any;
  private visionModel: any;
  private jsonModel: any;

  constructor(geminiApiKey?: string, modelName: string = GEMINI_MODEL, timeoutMs: number = GEMINI_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
    if (geminiApiKey) {
      const genAI = new GoogleGenerativeAI(geminiApiKey);
      // Menggunakan gemini-flash-latest karena model terbaru mendukung multimodal
      this.llmModel = genAI.getGenerativeModel({ model: modelName });
      this.visionModel = genAI.getGenerativeModel({ model: modelName });
      // Model khusus penilaian: balasan dipaksa JSON supaya tidak gagal parsing
      this.jsonModel = genAI.getGenerativeModel({ model: modelName, generationConfig: { responseMimeType: "application/json" } });
    }
  }

  // ==========================================
  // 0. DYNAMIC MULTI-MODAL EVALUATOR (NEW)
  // ==========================================
  async evaluateQuestionDynamic(
    questionData: any,
    studentAnswer: string
  ): Promise<{ skor: number; feedback: string }> {
    if (!this.llmModel) {
      return { skor: 0, feedback: "API Key LLM tidak dikonfigurasi." };
    }

    // Default response on error or empty
    if (!studentAnswer || studentAnswer.trim() === "") {
      return { skor: 0, feedback: "Jawaban kosong, tidak ada yang bisa dievaluasi." };
    }

    const prompt = `
      Kamu adalah pengajar bahasa Korea yang ketat, ahli, dan suportif.
      Evaluasi jawaban siswa berdasarkan detail soal berikut:
      
      - Teks Soal: ${questionData.question_text || "Tidak ada teks"}
      - Tipe Soal: ${questionData.type} (MULTIPLE_CHOICE / WRITING / READING / LISTENING / SPEAKING)
      - Kunci Jawaban Resmi: ${questionData.answer_key || "Tidak tersedia"}
      - Jawaban Siswa: "${studentAnswer}"

      Jika ada gambar yang terlampir pada konteks ini, pertimbangkan gambar tersebut sebagai bagian dari soal.
      
      Aturan Penilaian (SKOR 0-10):
      1. Jika tipe soal adalah ESSAY / WRITING, nilai berdasarkan akurasi grammar, konteks kalimat, dan ejaan.
      2. Jika tipe soal adalah Pilihan Ganda (MULTIPLE_CHOICE):
         - Jika jawaban SALAH (SKOR 0), jelaskan secara detail mengapa pilihan tersebut salah dan apa alasan dari jawaban yang benar.
         - Jika jawaban BENAR (SKOR 10), jangan hanya bilang "akurat". Jelaskan secara edukatif MENGAPA jawaban itu benar untuk menguatkan pemahaman.
      4. Jika ada file audio yang terlampir pada konteks ini (sebagai audio reference soal), DENGARKAN secara cermat dan evaluasi apakah jawaban/transkripsi siswa memiliki kemiripan arti, struktur, dan konteks dengan apa yang diucapkan dalam audio tersebut. Jika jawaban siswa melenceng jauh dari audio soal, jelaskan kesalahannya berdasarkan apa yang sebenarnya diucapkan dalam audio.
      
      GAYA BAHASA & STRUKTUR:
      - Gunakan bahasa yang santai, ramah, dan tidak kaku (seperti tutor asyik yang sedang ngobrol dengan muridnya, gunakan sapaan santai).
      - Di bagian akhir penjelasan, SELALU berikan 1-2 kalimat rekomendasi topik materi yang relevan dengan konteks soal/jawaban agar siswa tahu apa yang perlu dipelajari atau di-review selanjutnya.

      Berikan format balasan SECARA STRICT dalam bentuk JSON (tanpa tag \`\`\`json):
      {
        "skor": [angka 0-10, mewakili bobot kebenaran],
        "feedback": "[Penjelasan santai dan asyik, penjelasan mengapa benar/salah, ditutup dengan rekomendasi materi yang relevan]"
      }
    `;

    try {
      let result;
      const contentParts: any[] = [{ text: prompt }];

      // Jika ada gambar (berupa base64 string dari server)
      if (questionData.image_base64) {
        contentParts.push({
          inlineData: {
            data: questionData.image_base64,
            mimeType: guessMimeFromBase64(questionData.image_base64, "image/jpeg")
          }
        });
      }
      
      // Jika ada referensi audio soal (berupa base64 string)
      if (questionData.audio_reference_base64) {
        contentParts.push({
          inlineData: {
            data: questionData.audio_reference_base64,
            mimeType: guessMimeFromBase64(questionData.audio_reference_base64, "audio/webm")
          }
        });
      }

      result = await withGeminiRetry<any>(() => (this.jsonModel || this.llmModel).generateContent(contentParts, { timeout: this.timeoutMs }), 1);
      const response = await result.response;
      let text = response.text().trim();
      
      let parsed;
      try {
        const match = text.match(/\{[\s\S]*\}/);
        if (match) {
          parsed = JSON.parse(match[0]);
        } else {
          parsed = JSON.parse(text);
        }
      } catch (parseErr) {
        throw new Error("Format balasan AI tidak valid JSON.");
      }
      
      // Normalisasi skor (0-10) -> diubah ke basis pengali sesuai kebutuhan backend
      // Di backend biasanya per soal = 10 poin maksimum.
      let finalSkor = Number(parsed.skor);
      if (isNaN(finalSkor)) finalSkor = 0;
      if (finalSkor > 10) finalSkor = 10; // Capping
      if (finalSkor < 0) finalSkor = 0;

      return { skor: finalSkor, feedback: parsed.feedback || "Evaluasi selesai." };
    } catch (error: any) {
      console.error("AI Evaluation Error:", error);
      
      if (isRateLimitError(error)) {
        return {
          skor: 0,
          feedback: "Mohon maaf, sistem AI sedang penuh/sibuk (Limit Akses Tercapai). Harap tunggu sekitar 15-30 detik sebelum mencoba soal berikutnya.",
        };
      }

      return {
        skor: 0,
        feedback: "Gagal terhubung ke model analisis AI. Sistem sedang mengalami kendala jaringan.",
      };
    }
  }

  // ==========================================
  // 0b. PENILAIAN SEKALIGUS (1 panggilan untuk banyak soal)
  // ==========================================
  /**
   * Menilai beberapa soal teks dalam SATU panggilan Gemini (lebih cepat & hemat kuota).
   * Mengembalikan Map id -> {skor, feedback}. Melempar error kalau gagal, supaya pemanggil bisa fallback.
   */
  async evaluateBatch(items: BatchItem[]): Promise<Map<string, { skor: number; feedback: string }>> {
    const out = new Map<string, { skor: number; feedback: string }>();
    if (!items.length) return out;
    if (!this.jsonModel) throw new Error("API Key LLM tidak dikonfigurasi.");

    const media: any[] = [];
    const lines = items.map((it, i) => {
      const q = it.question;
      const parts = [
        `[Soal ${i + 1}] id: ${it.id}`,
        `Tipe: ${q.type} | Format: ${q.format}`,
        `Teks soal: ${q.question_text || "-"}`,
      ];
      if (q.format === "MULTIPLE_CHOICE" || q.type === "MULTIPLE_CHOICE") {
        parts.push(`Opsi: A) ${q.option_a ?? "-"}  B) ${q.option_b ?? "-"}  C) ${q.option_c ?? "-"}  D) ${q.option_d ?? "-"}`);
      }
      parts.push(`Kunci jawaban: ${q.answer_key || "Tidak tersedia"}`);
      parts.push(`Jawaban siswa: "${it.studentAnswer || ""}"`);
      if (it.fixedScore !== undefined) {
        parts.push(`(Pilihan ganda: sistem sudah menilai jawaban ini ${it.fixedScore === 10 ? "BENAR" : "SALAH"}; skor WAJIB ${it.fixedScore}. Jelaskan alasannya.)`);
      }
      if (q.image_base64) {
        media.push({ text: `Lampiran gambar untuk Soal ${i + 1}:` });
        media.push({ inlineData: { data: q.image_base64, mimeType: guessMimeFromBase64(q.image_base64, "image/jpeg") } });
        parts.push("(Ada lampiran gambar untuk soal ini)");
      }
      if (q.audio_reference_base64) {
        media.push({ text: `Lampiran audio untuk Soal ${i + 1}:` });
        media.push({ inlineData: { data: q.audio_reference_base64, mimeType: guessMimeFromBase64(q.audio_reference_base64, "audio/webm") } });
        parts.push("(Ada lampiran audio soal; dengarkan untuk menilai)");
      }
      return parts.join("\n");
    });

    const prompt = `
      Kamu adalah pengajar bahasa Korea yang ketat, ahli, dan suportif.
      Nilai SEMUA soal di bawah ini (skor 0-10 per soal).
      - WRITING/ESSAY: nilai grammar, konteks kalimat, dan ejaan. Jawaban kosong = 0.
      - READING/LISTENING teks: nilai kesesuaian makna dengan kunci/audio.
      - Pilihan ganda: pakai skor yang sudah ditentukan sistem, lalu jelaskan kenapa benar/salah.
      ${STYLE_RULES}

      ${lines.join("\n\n")}

      Balas HANYA JSON dengan bentuk:
      {"hasil": [{"id": "<id soal>", "skor": <0-10>, "feedback": "<teks>"}]}
      Pastikan setiap id soal di atas muncul tepat satu kali.
    `;

    const result = await withGeminiRetry<any>(() => this.jsonModel.generateContent([{ text: prompt }, ...media], { timeout: this.timeoutMs }), 1);
    const parsed = parseJsonLoose(result.response.text());
    const arr: any[] = Array.isArray(parsed) ? parsed : parsed?.hasil;
    if (!Array.isArray(arr)) throw new Error("Balasan AI tidak berisi daftar hasil.");
    for (const r of arr) {
      if (!r || typeof r.id !== "string") continue;
      out.set(r.id, { skor: clampScore(r.skor), feedback: String(r.feedback || "").trim() || "Evaluasi selesai." });
    }
    return out;
  }

  // ==========================================
  // 0c. SPEAKING: transkripsi + penilaian dalam 1 panggilan
  // ==========================================
  async evaluateSpeakingAudio(
    questionData: any,
    audioBase64: string,
    mimeType?: string,
    retries = 1
  ): Promise<{ skor: number; feedback: string; transcript: string }> {
    if (!this.jsonModel) throw new Error("API Key LLM tidak dikonfigurasi.");
    const prompt = `
      Kamu adalah pengajar bahasa Korea yang ahli dan suportif. Audio terlampir adalah rekaman siswa.
      Soal: ${questionData.question_text || "-"}
      Kalimat yang seharusnya diucapkan / kunci: ${questionData.answer_key || "Tidak tersedia"}

      Langkah:
      1. Transkripsikan audio secara akurat dalam Hangeul (jangan diterjemahkan, jangan dikoreksi).
         Jika audio tidak berisi bahasa Korea atau tidak ada suara yang jelas, isi transcript dengan "[BUKAN_KOREA]" dan skor 0.
      2. Beri skor 0-10 berdasarkan kesesuaian dengan kunci dan kejelasan pelafalan.
      3. Beri feedback pelafalan yang spesifik (bagian mana yang kurang jelas).
      ${STYLE_RULES}

      Balas HANYA JSON: {"transcript": "<hangeul>", "skor": <0-10>, "feedback": "<teks>"}
    `;
    const result = await withGeminiRetry<any>(() =>
      this.jsonModel.generateContent([
        { inlineData: { data: audioBase64, mimeType: mimeType || guessMimeFromBase64(audioBase64, "audio/webm") } },
        { text: prompt },
      ], { timeout: this.timeoutMs }),
      retries
    );
    const parsed = parseJsonLoose(result.response.text());
    const transcript = String(parsed?.transcript || "").trim();
    if (!transcript || transcript.includes("BUKAN_KOREA")) {
      return { skor: 0, transcript: "[Bukan bahasa Korea]", feedback: "AI Speech Analysis: Suara terdeteksi bukan bahasa Korea atau tidak jelas. Coba rekam ulang di tempat yang lebih tenang dan ucapkan kalimat Koreanya dengan jelas ya." };
    }
    return { skor: clampScore(parsed?.skor), transcript: `[AI Transcript] ${transcript}`, feedback: String(parsed?.feedback || "").trim() || "Evaluasi selesai." };
  }

  // ==========================================
  // 1. READING EVALUATOR (Kecepatan & Pemahaman)
  // ==========================================
  evaluateReading(
    teksSoal: string,
    durasiDetik: number,
    jawabanBenar: string,
    jawabanSiswa: string
  ): { skor: number; feedback: string } {
    const isCorrect = jawabanBenar.toLowerCase() === jawabanSiswa.toLowerCase();
    const skorJawaban = isCorrect ? 100 : 0;

    // Menghitung WPM (Words Per Minute)
    const jumlahKata = teksSoal.trim().split(/\s+/).length;
    const wpm = (jumlahKata / Math.max(durasiDetik, 1)) * 60;

    let feedback = "";
    if (skorJawaban === 100) {
      if (wpm < 50) {
        feedback =
          "Jawaban benar, namun kecepatan membacamu masih lambat. Terus berlatih membaca Hangeul ya!";
      } else {
        feedback = "Sempurna! Pemahaman dan kecepatan membacamu sangat baik.";
      }
    } else {
      feedback = "Jawaban kurang tepat. Coba baca ulang teksnya dengan lebih teliti.";
    }

    return { skor: skorJawaban, feedback };
  }

  // ==========================================
  // 2. LISTENING EVALUATOR (Fuzzy Semantic Match)
  // ==========================================
  evaluateListening(
    transkripAsli: string,
    jawabanSiswa: string
  ): { skor: number; feedback: string } {
    // Menggunakan stringSimilarity untuk menilai kemiripan teks
    const similarity = stringSimilarity.compareTwoStrings(
      transkripAsli.toLowerCase(),
      jawabanSiswa.toLowerCase()
    );
    const skorAi = Math.floor(similarity * 100);

    let feedback = "";
    if (skorAi >= 90) {
      feedback = "Luar biasa! Pendengaranmu sangat tajam.";
    } else if (skorAi >= 70) {
      feedback = "Cukup baik, ada sedikit typo/kesalahan ejaan dari yang kamu dengar.";
    } else {
      feedback = `Masih kurang tepat. Transkrip aslinya adalah: '${transkripAsli}'`;
    }

    return { skor: skorAi, feedback };
  }

  // ==========================================
  // 3. SPEAKING EVALUATOR (Dipindahkan ke Frontend Web Speech API)
  // ==========================================
  evaluateSpeaking(
    teksTerdeteksi: string,
    teksTarget: string
  ): { skor: number; feedback: string } {
    // Pada arsitektur web modern, Web Speech API berjalan di browser, 
    // lalu mengirim hasil deteksi teks ke backend. Kita bandingkan di sini.
    const similarity = stringSimilarity.compareTwoStrings(
      teksTarget.toLowerCase(),
      teksTerdeteksi.toLowerCase()
    );
    const skorAi = Math.floor(similarity * 100);

    let feedback = `AI mendeteksi kamu mengucapkan: '${teksTerdeteksi}'.`;
    if (skorAi >= 85) {
      feedback += " Pelafalan (Pronunciation) kamu sangat natural!";
    } else {
      feedback += " Perhatikan lagi intonasi dan pelafalan suku katanya.";
    }

    return { skor: skorAi, feedback };
  }

  // ==========================================
  // 4. WRITING EVALUATOR (LLM Grammar Check)
  // ==========================================
  async evaluateWriting(
    jawabanSiswa: string,
    topik: string = "Membahas kegiatan sehari-hari"
  ): Promise<{ skor: number; feedback: string }> {
    if (!this.llmModel) {
      return { skor: 0, feedback: "API Key LLM tidak dikonfigurasi." };
    }

    const prompt = `
      Kamu adalah pengajar bahasa Korea yang ketat namun suportif.
      Evaluasi tulisan bahasa Korea siswa ini dengan topik: ${topik}.
      Jawaban siswa: "${jawabanSiswa}"
      
      Berikan format balasan secara strictly seperti ini:
      SKOR: [berikan nilai 0-100 berdasarkan grammar, kosakata, dan relevansi]
      FEEDBACK: [Berikan penjelasan singkat dalam bahasa Indonesia letak kesalahannya dan bagaimana kalimat yang benarnya]
    `;

    try {
      const result = await this.llmModel.generateContent(prompt);
      const response = await result.response;
      const text = response.text();

      // Parsing sederhana untuk memisahkan SKOR dan FEEDBACK
      const lines = text.split("\n");
      let skor = 0;
      let feedback = "Koreksi AI belum tersedia.";

      for (const line of lines) {
        if (line.startsWith("SKOR:")) {
          // Ekstrak angka saja
          const matches = line.match(/\d+/);
          if (matches) {
            skor = parseInt(matches[0], 10);
          }
        } else if (line.startsWith("FEEDBACK:")) {
          feedback = line.replace("FEEDBACK:", "").trim();
        }
      }

      return { skor: Math.min(skor, 100), feedback };
    } catch (e: any) {
      return { skor: 0, feedback: `Gagal terhubung ke model analisis bahasa: ${e.message}` };
    }
  }
}
