import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { isDemoGuest } from "@/lib/demo";

/** Panggil di awal halaman yang dikunci untuk akun Demo Cepat: tamu diarahkan ke halaman "terkunci". */
export async function lockForDemoGuest() {
  const session = await getSession();
  if (isDemoGuest(session?.user?.username)) redirect("/siswa/terkunci");
}
