import React from "react";
import { getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import { SiswaSidebar } from "./SiswaSidebar";
import { SiswaTopbar } from "./SiswaTopbar";
import DashboardLayoutClient from "@/components/DashboardLayoutClient";
import { isDemoGuest, DEMO_BOOTH_LOCATION } from "@/lib/demo";

export default async function SiswaLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  
  if (!session || session.user.role !== "SISWA") {
    redirect("/?login=true");
  }

  return (
    <DashboardLayoutClient
      sidebar={<SiswaSidebar user={session.user} demoBooth={isDemoGuest(session.user.username) ? DEMO_BOOTH_LOCATION : null} />}
      topbar={<SiswaTopbar />}
    >
      {isDemoGuest(session.user.username) && (
        <div className="mb-4 sm:mb-6 rounded-2xl border border-yellow-200 bg-yellow-50 px-4 py-3 sm:px-5 sm:py-4 text-xs sm:text-sm text-gray-700">
          <b className="text-gray-900">⚡ Mode Demo Cepat</b>
          <span className="hidden sm:inline"> — kamu sedang mencoba AdaptEd tanpa akun. Penilaian AI dibuat ringkas supaya cepat. Mulai dari kuis <b>Coba Cepat</b>, lalu lihat dashboard-mu langsung berubah!</span>
          <span className="sm:hidden"> · AI versi ringkas</span>
          <div className="mt-1 sm:mt-2 font-bold text-gray-900">🎪 Versi lengkap? Datangi booth kami di {DEMO_BOOTH_LOCATION}!</div>
        </div>
      )}
      {children}
    </DashboardLayoutClient>
  );
}
