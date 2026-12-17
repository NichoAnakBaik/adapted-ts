import { prisma } from "@/lib/prisma";

type SessionLike = { user: { id: string; role: string } } | null | undefined;

/** Status enrollment yang dianggap aktif (sudah disetujui admin). */
export const ACTIVE_ENROLLMENT = "APPROVED";

/**
 * Cek apakah user boleh mengakses data sebuah kelas (forum, absensi, dll).
 * - ADMIN: semua kelas
 * - PENGAJAR: hanya kelas yang ia ajar
 * - SISWA: hanya kelas tempat ia terdaftar dengan status APPROVED
 */
export async function canAccessClass(session: SessionLike, classId: string): Promise<boolean> {
  if (!session?.user || !classId) return false;
  const { id, role } = session.user;
  if (role === "ADMIN") return true;
  if (role === "PENGAJAR") {
    const owned = await prisma.class.findFirst({ where: { id: classId, teacher_id: id }, select: { id: true } });
    return !!owned;
  }
  if (role === "SISWA") {
    const enrolled = await prisma.enrollment.findFirst({
      where: { class_id: classId, student_id: id, status: ACTIVE_ENROLLMENT },
      select: { id: true },
    });
    return !!enrolled;
  }
  return false;
}

/** Pengajar pemilik kelas, atau admin. */
export async function canManageClass(session: SessionLike, classId: string): Promise<boolean> {
  if (!session?.user || !classId) return false;
  if (session.user.role === "ADMIN") return true;
  if (session.user.role !== "PENGAJAR") return false;
  const owned = await prisma.class.findFirst({ where: { id: classId, teacher_id: session.user.id }, select: { id: true } });
  return !!owned;
}

/** Nama lengkap user (sesi hanya menyimpan id, role, username). */
export async function getUserFullName(userId: string, fallback = ""): Promise<string> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { nama_lengkap: true } });
  return u?.nama_lengkap || fallback;
}
