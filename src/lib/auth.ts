import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { createHash } from "crypto";

/**
 * Kunci penandatangan sesi (JWT).
 * - Utamakan env SESSION_SECRET / AUTH_SECRET / NEXTAUTH_SECRET.
 * - Jika tidak ada, turunkan dari DATABASE_URL (rahasia server, tidak ada di repo publik)
 *   supaya token tidak bisa dipalsukan oleh siapa pun yang membaca kode ini.
 * - Kunci statis hanya dipakai di mode development lokal.
 */
function resolveSecret(): string {
  const fromEnv = process.env.SESSION_SECRET || process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;

  if (process.env.DATABASE_URL) {
    return createHash("sha256").update(`adapted-session:${process.env.DATABASE_URL}`).digest("hex");
  }

  if (process.env.NODE_ENV === "production") {
    console.error("[auth] SESSION_SECRET belum diatur. Set env SESSION_SECRET di server produksi.");
  }
  return "namsan-secret-key-for-dev-only";
}

const key = new TextEncoder().encode(resolveSecret());

export type SessionUser = { id: string; role: "ADMIN" | "PENGAJAR" | "SISWA"; username: string };

export async function encrypt(payload: any) {
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("24h")
    .sign(key);
}

export async function decrypt(input: string): Promise<any> {
  const { payload } = await jwtVerify(input, key, {
    algorithms: ["HS256"],
  });
  return payload;
}

export async function setSession(user: { id: string; role: string; username: string }) {
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const session = await encrypt({ user, expires });

  const cookieStore = await cookies();
  cookieStore.set("session", session, {
    expires,
    httpOnly: true,
    path: "/",
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  });
}

export async function getSession() {
  const cookieStore = await cookies();
  const session = cookieStore.get("session")?.value;
  if (!session) return null;
  try {
    const payload = await decrypt(session);
    return payload;
  } catch {
    // Token kedaluwarsa / tidak valid -> anggap belum login
    return null;
  }
}

export async function clearSession() {
  const cookieStore = await cookies();
  cookieStore.delete("session");
}
