import React from "react";
import SiswaKelasClient from "./SiswaKelasClient";
import { getStudentClasses } from "@/app/actions/siswa";

import { lockForDemoGuest } from "@/lib/demoGuard";
export default async function SiswaKelasPage() {
  await lockForDemoGuest();
  const classes = await getStudentClasses();
  return <SiswaKelasClient classes={classes} />;
}
