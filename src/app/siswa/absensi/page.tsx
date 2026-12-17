import React from "react";
import SiswaAbsensiClient from "./SiswaAbsensiClient";
import { getStudentClasses } from "@/app/actions/absensi";

import { lockForDemoGuest } from "@/lib/demoGuard";
export default async function SiswaAbsensiPage() {
  await lockForDemoGuest();
  const classes = await getStudentClasses();
  return <SiswaAbsensiClient classes={classes} />;
}
