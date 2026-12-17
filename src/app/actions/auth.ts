"use server";

import { prisma } from "@/lib/prisma";
import { setSession, clearSession, getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { DEMO_CLASS_PREFIX, DEMO_GUEST_PREFIX, demoLoginEnabled } from "@/lib/demo";

/** Tombol "Coba Demo Cepat": buat akun tamu sementara lalu langsung masuk (tanpa username/password). */
export async function demoLoginAction() {
  if (!demoLoginEnabled()) return { error: "Mode demo sedang tidak aktif." };

  const demoClass = await prisma.class.findFirst({
    where: { name: { startsWith: DEMO_CLASS_PREFIX } },
    orderBy: { created_at: "desc" },
  });
  if (!demoClass) return { error: "Mode demo belum disiapkan. Silakan hubungi tim pembuat." };

  const suffix = crypto.randomBytes(4).toString("hex");
  // Password acak yang tidak pernah ditampilkan: akun tamu hanya bisa dipakai lewat tombol demo
  const password = await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 8);
  const guest = await prisma.user.create({
    data: {
      username: `${DEMO_GUEST_PREFIX}${suffix}`,
      nama_lengkap: "Pengunjung Demo",
      password,
      role: "SISWA",
    },
  });
  await prisma.enrollment.create({ data: { student_id: guest.id, class_id: demoClass.id, status: "APPROVED" } });
  await prisma.learningProgress.create({ data: { student_id: guest.id, class_id: demoClass.id } });

  await setSession({ id: guest.id, role: guest.role, username: guest.username });
  await prisma.studentActivityLog.create({
    data: { student_id: guest.id, action_type: "LOGIN", metadata: JSON.stringify({ targetName: "Demo Cepat" }) },
  });
  return { redirectUrl: "/siswa/kuis" };
}

export async function loginAction(formData: FormData) {
  const username = formData.get("username") as string;
  const password = formData.get("password") as string;

  if (!username || !password) {
    return { error: "Username and password are required" };
  }

  // Find user in DB
  const user = await prisma.user.findUnique({
    where: { username },
  });

  if (!user) {
    return { error: "Username tidak ditemukan" };
  }

  // Validate password
  const isValidPassword = await bcrypt.compare(password, user.password);
  
  if (!isValidPassword) {
    return { error: "Password salah" };
  }

  // Set session
  await setSession({ id: user.id, role: user.role, username: user.username });

  // Add Log for Siswa
  if (user.role === "SISWA") {
    await prisma.studentActivityLog.create({
      data: {
        student_id: user.id,
        action_type: "LOGIN",
        metadata: JSON.stringify({ targetName: "Sistem AdaptEd" })
      }
    });
  }

  // Return redirect url
  if (user.role === "ADMIN") return { redirectUrl: "/admin/dashboard" };
  if (user.role === "PENGAJAR") return { redirectUrl: "/pengajar/dashboard" };
  return { redirectUrl: "/siswa/dashboard" };
}

export async function logoutAction() {
  const session = await getSession();
  if (session?.user?.role === "SISWA") {
    await prisma.studentActivityLog.create({
      data: {
        student_id: session.user.id,
        action_type: "LOGOUT",
        metadata: JSON.stringify({ targetName: "Sistem AdaptEd" })
      }
    });
  }

  await clearSession();
  redirect("/?login=true");
}

export async function signupAction(formData: FormData) {
  const nama_lengkap = formData.get("nama_lengkap") as string;
  const username = formData.get("username") as string;
  const password = formData.get("password") as string;
  // Pendaftaran publik SELALU sebagai SISWA. Akun ADMIN/PENGAJAR hanya dibuat oleh Admin
  // lewat menu Manajemen User, supaya orang luar tidak bisa mendaftar sebagai Admin.
  const role = "SISWA" as const;

  if (!nama_lengkap?.trim() || !username?.trim() || !password) {
    return { error: "Semua kolom harus diisi" };
  }
  if (password.length < 6) {
    return { error: "Password minimal 6 karakter" };
  }

  // Check if username already exists
  const existingUser = await prisma.user.findUnique({
    where: { username: username.trim() },
  });

  if (existingUser) {
    return { error: "Username sudah digunakan" };
  }

  // Hash password
  const passwordHash = await bcrypt.hash(password, 10);

  // Create user
  const newUser = await prisma.user.create({
    data: {
      nama_lengkap: nama_lengkap.trim(),
      username: username.trim(),
      password: passwordHash,
      role,
    },
  });

  // Automatically log them in by setting session
  await setSession({ id: newUser.id, role: newUser.role, username: newUser.username });

  let redirectUrl = "/siswa/dashboard";
  if (newUser.role === "ADMIN") redirectUrl = "/admin/dashboard";
  if (newUser.role === "PENGAJAR") redirectUrl = "/pengajar/dashboard";

  return { success: true, redirectUrl };
}
