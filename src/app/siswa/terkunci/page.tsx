import React from "react";
import Link from "next/link";
import { Lock, PenTool, LayoutDashboard } from "lucide-react";
import { DEMO_BOOTH_LOCATION } from "@/lib/demo";

export default function SiswaTerkunciPage() {
  return (
    <div className="max-w-2xl mx-auto mt-6 md:mt-12">
      <div className="bg-white rounded-3xl border border-gray-100 shadow-sm p-8 md:p-12 text-center">
        <div className="mx-auto mb-6 w-20 h-20 rounded-full bg-yellow-50 border-4 border-namsan-primary flex items-center justify-center">
          <Lock className="w-9 h-9 text-namsan-text" aria-hidden="true" />
        </div>
        <h1 className="text-2xl md:text-3xl font-bold text-namsan-text mb-3">Fitur ini terkunci di Demo Cepat 🔒</h1>
        <p className="text-gray-600 mb-6 leading-relaxed">
          Kelas, ujian akhir, forum, absensi, sertifikat, dan analitik AI hanya tersedia di versi lengkap AdaptEd.
        </p>
        <div className="rounded-2xl border-2 border-dashed border-namsan-primary bg-yellow-50 px-6 py-5 mb-8">
          <p className="text-lg font-bold text-namsan-text">🎪 Datangi booth kami di {DEMO_BOOTH_LOCATION}!</p>
          <p className="text-sm text-gray-600 mt-1">Coba semua fitur dengan AI penuh, dipandu langsung oleh tim kami.</p>
        </div>
        <div className="flex flex-col sm:flex-row gap-3 justify-center">
          <Link href="/siswa/kuis" className="inline-flex items-center justify-center gap-2 bg-namsan-text hover:bg-black text-white font-bold py-3 px-6 rounded-xl transition-colors">
            <PenTool className="w-5 h-5" aria-hidden="true" /> Coba Kuis Lagi
          </Link>
          <Link href="/siswa/dashboard" className="inline-flex items-center justify-center gap-2 bg-white hover:bg-gray-50 text-gray-700 font-bold py-3 px-6 rounded-xl border border-gray-200 transition-colors">
            <LayoutDashboard className="w-5 h-5" aria-hidden="true" /> Lihat Dashboard
          </Link>
        </div>
      </div>
    </div>
  );
}
