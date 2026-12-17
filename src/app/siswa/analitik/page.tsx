import React from "react";
export const dynamic = 'force-dynamic';
import SiswaAnalitikClient from "./SiswaAnalitikClient";
import { getStudentAnalytics } from "@/app/actions/siswa";

import { lockForDemoGuest } from "@/lib/demoGuard";
export default async function SiswaAnalitikPage() {
  await lockForDemoGuest();
  const analytics = await getStudentAnalytics();
  return <SiswaAnalitikClient data={analytics} />;
}
